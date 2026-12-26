import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { intentStoreFixture, intentSubmission, intentMetadata } from './helpers/book-intent-store-fixture.mjs';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { decodeBackupBlockFile } from '../dist/backup/block-codec.js';
import { omitBookIntentTables } from './helpers/backup-schema.mjs';
import { seal } from './helpers/book-review-execution-fixture.mjs';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { loadCreativeDesign } from '../dist/creation/persistence.js';
import { PlanningCoveragePersistence } from '../dist/narrative/planning-coverage-persistence.js';
import { evaluatePlanningCoverage } from '../dist/narrative/planning-coverage-domain.js';
import { bookIntentContextHash } from '../dist/book-closure/intent-domain.js';
import { submissionBinding } from '../dist/agent/submission-capture.js';
import { canonicalSubmissionJson, normalizeReceivedCalls } from '../dist/submissions/domain.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';

/** Rewrite every dependent commitment, while leaving the authoritative source
 * receipt and its event history unchanged. Hash agreement alone is not proof. */
function rewriteSingleIntentContext(archive, context) {
  assert.equal(archive.rows.book_intent_scopes.length, 1); assert.equal(archive.rows.book_intent_results.length, 1);
  const scope = archive.rows.book_intent_scopes[0], result = archive.rows.book_intent_results[0];
  context.intent.scopeHash = bookIntentContextHash(context); context.intent.scopeId = `intent-${context.intent.scopeHash}`;
  scope.id = context.intent.scopeId; scope.scope_hash = context.intent.scopeHash; scope.context = JSON.stringify(context);
  scope.context_hash = submissionBinding('book-intent', [context]).contextHash;
  const submission = { ...JSON.parse(result.payload), scopeId: scope.id, scopeHash: scope.scope_hash };
  result.scope_id = scope.id; result.payload = JSON.stringify(submission);
  result.hash = hash({ id: result.id, projectId: result.project_id, jobId: result.job_id, scopeId: result.scope_id,
    requestId: result.request_id, receivedSubmissionId: result.received_submission_id, contextHash: scope.context_hash, submission, createdAt: result.created_at });
  const raw = archive.rows.received_model_submissions.find(row => row.request_id === result.request_id), calls = JSON.parse(raw.payload);
  calls[0].payload = submission; const normalized = normalizeReceivedCalls(calls);
  raw.binding = canonicalSubmissionJson(submissionBinding('book-intent', [context])); raw.payload = normalized.payload;
  raw.payload_hash = normalized.payloadHash; raw.code_points = normalized.codePoints; raw.bytes = normalized.bytes;
}

function eraseLatestCoverage(f, context) {
  const db = new DatabaseSync(f.filename, { readOnly: true });
  try {
    const design = loadCreativeDesign(db, context.project, context.intent.basis.creationRef);
    const plan = JSON.parse(db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(f.project.id, context.intent.basis.planRevision).payload);
    const persistence = new PlanningCoveragePersistence(db, { now: () => 0, assertLease: () => { throw new Error('Read-only test replay'); },
      project: () => context.project, plan: () => plan, design: () => design, generation: () => context.intent.basis.restorationGeneration });
    const state = persistence.state(context.project, '', plan, design, null, context.intent.basis.restorationGeneration);
    context.intent.coverage = { ...context.intent.coverage, latest: null, usable: false, due: evaluatePlanningCoverage(state, design, plan) };
  } finally { db.close(); }
}

const coverageEvent = row => ['planning.coverage-recorded', 'plan.amendment-applied', 'plan.amendment-unavailable'].includes(row.type);
function resequenceEvents(archive, events) {
  archive.rows.events = events.map((event, index) => ({ ...event, sequence: index + 1 }));
}

function countControls(filename) {
  const db = new DatabaseSync(filename, { readOnly: true });
  try { return Number(db.prepare('SELECT COUNT(*) n FROM capacity_book_intent_controls').get().n); } finally { db.close(); }
}
async function archives(f, serialized) {
  const archive = JSON.parse(serialized), gzip = join(f.directory, 'intent.jsonl.gz'), spoolPath = join(f.directory, 'intent.jsonl');
  const { schema, backupId, createdAt, projectId, archived } = archive;
  const spool = createBackupSpool(spoolPath, { type: 'header', format: 'novelcreater-project-v2', schema, backupId, createdAt, projectId, archived, tables: Object.keys(archive.rows) });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) spool.write(table, row);
  spool.finish(); await encodeBackupFile(spoolPath, gzip);
  const block = join(f.directory, 'intent.novelbackup'), scratchDirectory = join(f.directory, 'export-scratch'); mkdirSync(scratchDirectory);
  await f.store.exportProjectBackupFile(f.project.id, block, { scratchDirectory });
  let header; await decodeBackupBlockFile(block, { onHeader: value => { header = value; } });
  assert.equal(header.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(header.tables.length, 128);
  return [null, gzip, block];
}
const portableIntent = archive => Object.fromEntries(['book_intent_scopes', 'book_intent_results', 'received_model_submissions', 'billing_requests', 'billing_observations']
  .map(table => [table, archive.rows[table]]));

for (const state of ['begin-review', 'unadopted', 'unavailable']) test(`schema30 ${state} intent round-trips exact raw and cumulative costs through JSON, gzip and block without local grants`, async t => {
  const f = await intentStoreFixture(t), request = f.begin(), submission = intentSubmission(f.context, state === 'unadopted' ? 'begin-review' : state);
  f.store.recordModelBillingObservation(f.lease, request.id, { source: 'response-usage', generationId: 'gen-intent-backup', cost: { currency: 'USD', amount: '0.125' } });
  f.receive(request, submission);
  if (state !== 'unadopted') f.store.submitBookIntent(f.lease, f.context.intent.scopeId, submission);
  const serialized = f.store.exportProjectBackup(f.project.id), original = JSON.parse(serialized), result = f.store.getBookIntentResult(f.project.id, f.child.id);
  assert.equal(original.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(Object.keys(original.rows).length, 128);
  assert.equal(Object.hasOwn(original.rows, 'capacity_book_intent_controls'), false);
  assert.equal(result === null, state === 'unadopted'); const usage = f.refresh().usage;
  assert.equal(usage.totalRequests, 1); assert.equal(f.store.getBillingRequest(request.id).cost.amount, '0.125');
  for (const [index, file] of (await archives(f, serialized)).entries()) {
    const filename = join(f.directory, `target-${index}.sqlite`), target = f.open({ filename }), scratchDirectory = join(f.directory, `restore-${index}`); mkdirSync(scratchDirectory);
    if (file) await target.restoreProjectBackupFile(file, { mode: 'import' }, { scratchDirectory }); else target.restoreProjectBackup(serialized, { mode: 'import' });
    assert.deepEqual(portableIntent(JSON.parse(target.exportProjectBackup(f.project.id))), portableIntent(original));
    assert.deepEqual(target.getBookIntentResult(f.project.id, f.child.id), result); assert.deepEqual(target.getBookCompletion(f.project.id, f.completion.id).usage, usage);
    assert.equal(target.getBookCompletion(f.project.id, f.completion.id).status, 'paused');
    assert.equal(target.getBillingRequest(request.id).cost.amount, '0.125'); assert.equal(target.getProjectCapacityUsage(f.project.id).intentReserved.rows, 0);
    assert.equal(countControls(filename), 0); assert.equal(target.getProjectCapacityReservations(f.project.id).openOutputChannels, 0);
    assert.throws(() => target.submitBookIntent(f.lease, f.context.intent.scopeId, submission), { code: 'BOOK_COMPLETION_NOT_RUNNING' });
    target.inspectProjectBackup(target.exportProjectBackup(f.project.id));
  }
  const old = structuredClone(original); old.schema = 29; omitBookIntentTables(old);
  assert.throws(() => f.store.inspectProjectBackup(seal(old)), { code: 'INVALID_BACKUP' });
});

test('same-project restore discards the old intent allowance and requires new owner, current source and fresh raw without resetting cost', async t => {
  const f = await intentStoreFixture(t), oldLease = f.lease, oldContext = f.context, request = f.begin(), submission = f.receive(request);
  const before = f.store.exportProjectBackup(f.project.id), priorUsage = f.refresh().usage;
  assert.equal(countControls(f.filename), 1); f.store.pauseJob(f.project.id, f.child.id);
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  assert.equal(countControls(f.filename), 0); assert.equal(f.store.getProjectCapacityUsage(f.project.id).intentReserved.rows, 0);
  assert.deepEqual(f.refresh().usage, priorUsage); assert.equal(f.store.listReceivedModelSubmissions(f.project.id).total, 1);
  f.store.configureRestoredJob(f.project.id, f.child.id, { expectedFence: f.store.getJob(f.project.id, f.child.id).fence,
    connectionId: intentMetadata.connectionId, mcpBindings: [] });
  f.store.resumeBookCompletion(f.project.id, f.completion.id); f.store.resumeJob(f.project.id, f.child.id);
  f.lease = f.store.claimJob(f.project.id, f.child.id); assert.notEqual(f.lease.token, oldLease.token);
  assert.throws(() => f.store.submitBookIntent(oldLease, oldContext.intent.scopeId, submission), { code: 'LEASE_LOST' });
  f.context = f.store.prepareBookIntent(f.lease);
  assert.notEqual(f.context.intent.scopeId, oldContext.intent.scopeId); assert.equal(f.context.intent.basis.restorationGeneration, oldContext.intent.basis.restorationGeneration + 1);
  assert.equal(countControls(f.filename), 1);
  assert.throws(() => f.store.submitBookIntent(f.lease, oldContext.intent.scopeId, submission), { code: 'CAPACITY_RESERVATION_NOT_FOUND' });
  assert.throws(() => f.store.submitBookIntent(f.lease, f.context.intent.scopeId, intentSubmission(f.context)), { code: 'BOOK_INTENT_RAW_REQUIRED' });
  f.finish(); assert.equal(f.refresh().usage.totalRequests, 2); assert.equal(countControls(f.filename), 0);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('an orphan paid intent bill independently requires schema30 after restoration before its writer existed', async t => {
  const f = await intentStoreFixture(t), { version: _version, ...settings } = f.completion.settings;
  f.store.pauseJob(f.project.id, f.child.id);
  f.project = f.store.createProject({ title: '较早的空项目', genres: ['现实'], brief: '本地机制夹具：恢复前不存在任何写作或收束任务。' });
  const before = f.store.exportProjectBackup(f.project.id);
  f.completion = f.store.createBookCompletion(f.project.id, { ...settings, requestId: 'later-intent-writer' });
  await f.writeBatch(); const request = f.begin(); f.receive(request); f.store.pauseJob(f.project.id, f.child.id);
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(archive.rows.jobs.length, 0); assert.equal(archive.rows.model_requests.length, 0);
  assert.equal(archive.rows.book_intent_scopes.length, 0); assert.equal(archive.rows.book_completion_tasks.length, 0);
  assert.equal(archive.rows.billing_requests.length, 1); assert.equal(f.store.getBillingRequest(request.id).activity.operation, 'book-intent');
  assert.equal(countControls(f.filename), 0); f.store.inspectProjectBackup(seal(archive));
  // Independently exercise the bill guard, without a retained v2 step also
  // causing the downgrade rejection. The schema30 version remains valid.
  archive.rows.book_completion_anchors = []; f.store.inspectProjectBackup(seal(archive));
  archive.schema = 29; omitBookIntentTables(archive);
  assert.throws(() => f.store.inspectProjectBackup(seal(archive)), { code: 'INVALID_BACKUP' });
});

for (const action of ['continue-writing', 'begin-review']) test(`restoring after adopted ${action} but before parent advance continues the same parent from verified history`, async t => {
  const f = await intentStoreFixture(t); f.finish(action);
  const result = f.store.getBookIntentResult(f.project.id, f.child.id), priorUsage = f.refresh().usage;
  const target = f.open({ filename: ':memory:' }); target.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' });
  assert.equal(target.getProjectCapacityUsage(f.project.id).intentReserved.rows, 0);
  assert.equal(target.getJob(f.project.id, f.child.id).status, 'completed');
  let parent = target.resumeBookCompletion(f.project.id, f.completion.id);
  parent = target.advanceBookCompletion(f.project.id, parent.id, { fence: parent.fence, generation: parent.generation });
  assert.equal(parent.status, 'running', parent.reason); assert.notEqual(parent.step.childId, f.child.id);
  assert.equal(parent.step.payload.purpose, action === 'continue-writing' ? 'continue-write' : 'review');
  assert.deepEqual(parent.step.payload.intentSource, { jobId: f.child.id, resultId: result.id, resultHash: result.hash });
  assert.deepEqual(parent.usage, priorUsage); assert.equal(parent.repairRounds, 0);
  assert.equal(parent.writingBatches, action === 'continue-writing' ? 2 : 1);
  assert.deepEqual(target.getBookIntentResult(f.project.id, f.child.id), result);
  assert.equal(target.listReceivedModelSubmissions(f.project.id).total, 1);
  assert.equal(target.getProjectCapacityUsage(f.project.id).intentReserved.rows, 0);
  assert.equal(target.advanceBookCompletion(f.project.id, parent.id, { fence: parent.fence, generation: parent.generation }).step.childId, parent.step.childId);
  target.inspectProjectBackup(target.exportProjectBackup(f.project.id));
});

for (const changed of ['policy', 'published-prose']) test(`a restored adopted intent cannot authorize another batch after ${changed} changes`, async t => {
  const f = await intentStoreFixture(t); f.finish('continue-writing');
  const target = f.open({ filename: ':memory:' }); target.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' });
  if (changed === 'policy') {
    const project = target.getProject(f.project.id); target.updatePolicy(f.project.id, { ...project.policy, maxRevisions: project.policy.maxRevisions + 1 });
  } else {
    const original = target.getAcceptedChapter(f.project.id, 1);
    const revision = target.createRevisionJob(f.project.id, { chapter: 1, expectedCandidateId: original.candidateId,
      instruction: '替换首章，保留人物已有经历。', replacementText: '她收起旧信，转身推开渡口的门。' });
    const finished = await new ChapterWorker(target, new FixtureProvider()).run(f.project.id, revision.id);
    assert.equal(finished.status, 'completed', finished.reason); assert.notEqual(target.getAcceptedChapter(f.project.id, 1).candidateId, original.candidateId);
  }
  const before = target.getBookIntentResult(f.project.id, f.child.id);
  let parent = target.resumeBookCompletion(f.project.id, f.completion.id);
  if (changed === 'policy') {
    parent = target.advanceBookCompletion(f.project.id, parent.id, { fence: parent.fence, generation: parent.generation });
    assert.equal(parent.status, 'paused'); assert.equal(parent.reason, 'book-intent-source-changed');
  } else {
    assert.throws(() => target.advanceBookCompletion(f.project.id, parent.id, { fence: parent.fence, generation: parent.generation }), { code: 'BOOK_COMPLETION_PUBLICATION_CHANGED' });
    parent = target.getBookCompletion(f.project.id, parent.id);
  }
  assert.equal(parent.step.childId, f.child.id);
  assert.equal(parent.writingBatches, 1); assert.deepEqual(target.getBookIntentResult(f.project.id, f.child.id), before);
  target.inspectProjectBackup(target.exportProjectBackup(f.project.id));
});

for (const chronology of ['original', 'publication-before-coverage']) test(`historical intent cannot erase latest coverage with ${chronology} event chronology and fully rehashed commitments`, async t => {
  const f = await intentStoreFixture(t); f.finish('continue-writing');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), context = JSON.parse(archive.rows.book_intent_scopes[0].context);
  const latest = context.intent.coverage.latest; assert(latest);
  const events = f.store.getEvents(f.project.id, f.child.id), awaiting = events.find(event => event.type === 'job.awaiting-book-intent'); assert(awaiting);
  const recorded = events.filter(event => ['planning.coverage-recorded', 'plan.amendment-applied', 'plan.amendment-unavailable'].includes(event.type)
    && event.sequence < awaiting.sequence).at(-1);
  assert.equal(recorded.data.receiptId, latest.id);
  assert.equal(recorded.createdAt, awaiting.createdAt, 'fixture uses a tied clock; sequence supplies the actual chronology');
  eraseLatestCoverage(f, context);
  rewriteSingleIntentContext(archive, context);
  if (chronology === 'publication-before-coverage') {
    const ordered = archive.rows.events.toSorted((a, b) => a.sequence - b.sequence), index = ordered.findIndex(event => event.job_id === f.child.id && event.type === 'job.awaiting-book-intent');
    const boundary = ordered.splice(index - 1, 2);
    assert.deepEqual(boundary.map(event => event.type), ['chapter.committed', 'job.awaiting-book-intent']);
    const receiptIndex = ordered.findIndex(event => coverageEvent(event) && JSON.parse(event.data).receiptId === latest.id);
    assert(receiptIndex >= 0); ordered.splice(receiptIndex, 0, ...boundary); resequenceEvents(archive, ordered);
    const movedMarker = archive.rows.events.find(event => event.type === 'job.awaiting-book-intent');
    const movedReceipt = archive.rows.events.find(event => coverageEvent(event) && JSON.parse(event.data).receiptId === latest.id);
    assert(movedMarker.sequence < movedReceipt.sequence, 'the genuine coverage event is forged into the future while publication and marker remain adjacent');
  }
  assert(archive.rows.planning_coverage_receipts.some(row => row.id === latest.id), 'the actual source has not been deleted');
  assert.throws(() => f.store.inspectProjectBackup(seal(archive)), { code: 'INVALID_BACKUP' });
});

test('a writer without its own coverage receipt cannot move an inherited pre-parent receipt into the future and erase it', async t => {
  const f = await intentStoreFixture(t); f.store.pauseJob(f.project.id, f.child.id);
  const { version: _version, ...settings } = f.completion.settings;
  f.project = f.store.createProject({ title: '继承既有稿件', genres: ['现实'], brief: '已有首章后开始自主写作。' });
  // A normal writer can supply sufficient future planning. Place the setup in
  // its last planned scene so the next writer genuinely needs no new receipt.
  class DeferredSetupProvider extends FixtureProvider {
    async plan(context, signal) {
      const expansion = await super.plan(context, signal);
      if (expansion.coverage) {
        const lastScene = expansion.nodes.findLast(node => node.kind === 'scene').id;
        expansion.coverage.setups = expansion.coverage.setups.map(setup => ({ ...setup, sceneIds: [lastScene] }));
      }
      return expansion;
    }
  }
  const earlier = f.store.createJob(f.project.id, 1);
  const written = await new ChapterWorker(f.store, new DeferredSetupProvider()).run(f.project.id, earlier.id);
  assert.equal(written.status, 'completed');
  f.completion = f.store.createBookCompletion(f.project.id, { ...settings, requestId: 'after-existing-chapter' });
  await f.writeBatch(); f.finish('continue-writing');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), context = JSON.parse(archive.rows.book_intent_scopes[0].context);
  const latest = context.intent.coverage.latest; assert(latest); assert.equal(latest.jobId, earlier.id);
  assert.equal(archive.rows.planning_coverage_receipts.some(row => row.job_id === f.child.id), false);
  assert.equal(archive.rows.book_completion_steps.some(row => row.child_id === earlier.id), false);
  assert.equal(context.intent.basis.accepted.chapterCount, 2); assert.equal(latest.basis.accepted.chapterCount, 0);
  f.store.inspectProjectBackup(seal(archive));
  eraseLatestCoverage(f, context); rewriteSingleIntentContext(archive, context);
  const ordered = archive.rows.events.toSorted((a, b) => a.sequence - b.sequence);
  const index = ordered.findIndex(event => coverageEvent(event) && JSON.parse(event.data).receiptId === latest.id);
  assert(index >= 0); const [receiptEvent] = ordered.splice(index, 1);
  const boundaryIndex = ordered.findIndex(event => event.job_id === f.child.id && event.type === 'job.awaiting-book-intent');
  assert(boundaryIndex >= 0); ordered.splice(boundaryIndex + 1, 0, receiptEvent); resequenceEvents(archive, ordered);
  assert.throws(() => f.store.inspectProjectBackup(seal(archive)), { code: 'INVALID_BACKUP' });
});

test('JSON archive row order cannot reorder the historical events used to prove an intent source', async t => {
  const f = await intentStoreFixture(t); f.finish('continue-writing');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); archive.rows.events.reverse();
  const target = f.open({ filename: ':memory:' }); target.restoreProjectBackup(seal(archive), { mode: 'import' });
  const eventProof = event => ({ type: event.type, data: event.data, createdAt: event.createdAt });
  const original = f.store.getEvents(f.project.id, f.child.id).map(eventProof);
  const restored = target.getEvents(f.project.id, f.child.id).slice(0, original.length).map(eventProof);
  assert.deepEqual(restored, original);
  target.inspectProjectBackup(target.exportProjectBackup(f.project.id));
});
