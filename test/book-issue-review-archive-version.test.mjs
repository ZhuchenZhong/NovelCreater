import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import { omitEmptyMaterialUpdateTables } from './helpers/backup-schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { createBackupBlockWriter, BACKUP_BLOCK_FORMAT } from '../dist/backup/block-codec.js';
import { bookIssueReviewOperation, bookIssueReviewV2Operation, bookIssueReviewOperationFor } from '../dist/agent/book-issue-review-operation.js';
import { issueFixture, assessment, rawIssue, finishIssue } from './helpers/book-issue-review-fixture.mjs';
import { drainSources } from './helpers/book-source-review-fixture.mjs';
import { seal as sealBackup, code, deliver, outcome, metadata } from './helpers/book-review-execution-fixture.mjs';
const seal = value => { const copy = structuredClone(value); omitEmptyMaterialUpdateTables(copy); return sealBackup(copy); };

const provenance = JSON.parse(readFileSync(new URL('./helpers/book-issue-review-v1-golden-provenance.json', import.meta.url), 'utf8'));
const selected = archive => Object.fromEntries(['book_review_work_scopes', 'book_review_work_results',
  'book_review_ledger_rounds', 'book_review_issue_versions', 'book_review_requests', 'book_review_deliveries',
  'book_review_received_outputs', 'billing_requests', 'billing_observations'].map(table => [table, archive.rows[table]]));
const downgrade = archive => seal({ ...structuredClone(archive), schema: 34 });
function golden(state) {
  const entry = provenance.archives.find(item => item.state === state);
  const text = readFileSync(new URL(`../${entry.file}`, import.meta.url), 'utf8');
  assert.equal(createHash('sha256').update(text).digest('hex'), entry.archiveFileSha256);
  const archive = JSON.parse(text); assert.equal(archive.schema, 34);
  return { text, archive, entry };
}
function open(t) { const store = new NovelStore(':memory:', { now: () => 10000 }); t.after(() => store.close()); return store; }
function resume(store) {
  const { projectId, taskId } = provenance, task = store.getBookReviewTask(projectId, taskId);
  const budget = store.getBookReviewRuntime(projectId, taskId).policy.budget;
  store.configureBookReviewExecution(projectId, taskId, { connectionId: metadata.connectionId, budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  store.resumeBookReviewTask(projectId, taskId); return store.claimBookReviewTask(projectId, taskId);
}
async function codecs(f, archive, prefix) {
  const { schema, backupId, createdAt, projectId, archived } = archive;
  const header = { type: 'header', schema, backupId, createdAt, projectId, archived, tables: Object.keys(archive.rows) };
  const spool = join(f.directory, `${prefix}.jsonl`), gzip = join(f.directory, `${prefix}.gz`), block = join(f.directory, `${prefix}.novelbackup`);
  const gzipWriter = createBackupSpool(spool, { ...header, format: 'novelcreater-project-v2' });
  const blockWriter = createBackupBlockWriter(block, { ...header, format: BACKUP_BLOCK_FORMAT });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) { gzipWriter.write(table, row); blockWriter.write(table, row); }
  gzipWriter.finish(); blockWriter.finish(); await encodeBackupFile(spool, gzip); return [gzip, block];
}

test('original schema34 V1 issue navigation and final ledger restore without acquiring page semantics', t => {
  for (const state of ['partial', 'completed']) {
    const { text, archive, entry } = golden(state), store = open(t);
    store.inspectProjectBackup(text); store.restoreProjectBackup(text, { mode: 'import' });
    const restored = JSON.parse(store.exportProjectBackup(provenance.projectId));
    assert.equal(restored.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.deepEqual(selected(restored), selected(archive));
    assert.doesNotThrow(() => store.inspectProjectBackup(downgrade(restored)));
    const progress = store.getBookIssueReviewProgress(provenance.projectId, provenance.runId);
    for (const [key, value] of Object.entries(entry.restoredProgress)) assert.deepEqual(progress[key], value);
    const lease = resume(store), input = store.prepareNextBookIssueReview(lease, provenance.runId);
    if (state === 'completed') { assert.equal(input, null); continue; }
    const scope = archive.rows.book_review_work_scopes.find(row => row.id === provenance.pendingScopeId);
    assert.deepEqual(input, { scopeId: scope.id, scopeHash: scope.hash, scope: JSON.parse(scope.payload) });
    assert.equal(input.scope.version, 'book-issue-review-scope-v1');
    assert.equal(bookIssueReviewOperationFor(input), bookIssueReviewOperation);
    const started = store.beginBookIssueReviewRequest(lease, { scopeId: input.scopeId, metadata });
    finishIssue({ store, lease }, started, assessment(input));
    assert.equal(store.getBookIssueReviewProgress(provenance.projectId, provenance.runId).assessedIssues, 1);
    assert.doesNotThrow(() => store.inspectProjectBackup(downgrade(JSON.parse(store.exportProjectBackup(provenance.projectId)))));
  }
});

test('paid invalid V1 arguments naming issue V2 or aggregate V4 cannot upgrade a trusted schema34 history', t => {
  for (const extra of [{ version: 'book-issue-review-v2' }, { phase: 'original-page' },
    { nested: { version: 'book-aggregate-review-scope-v4' } }]) {
    const { text, archive } = golden('partial'), store = open(t); store.restoreProjectBackup(text, { mode: 'import' });
    const lease = resume(store), input = store.prepareNextBookIssueReview(lease, provenance.runId), valid = assessment(input);
    const started = store.beginBookIssueReviewRequest(lease, { scopeId: input.scopeId, metadata });
    const malformed = { ...valid, ...extra }, raw = rawIssue(malformed);
    deliver({ store }, started); store.recordReceivedBookReviewOutput(started.ticket, raw);
    store.observeBookReviewRequest(started.ticket, { source: 'response-usage', usage: outcome.usage, cost: { currency: 'USD', amount: '0.0001' } });
    store.settleBookReviewRequest(started.ticket, outcome); store.closeBookReviewRequest(started.ticket);
    assert.throws(() => store.saveBookIssueReview(lease, started.request.id, malformed));
    assert.throws(() => store.saveBookIssueReview(lease, started.request.id, valid), code('BOOK_REVIEW_ASSESSMENT_REQUIRED'));
    assert.throws(() => store.getBookReviewRecoverableResult(lease, { scopeId: input.scopeId }), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
    assert.throws(() => store.adoptRecoveredBookReviewResult(lease, { scopeId: input.scopeId }), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
    assert.throws(() => store.beginBookIssueReviewRequest(lease, { scopeId: input.scopeId, metadata }), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
    const current = JSON.parse(store.exportProjectBackup(provenance.projectId));
    assert.equal(current.rows.book_review_requests.length, archive.rows.book_review_requests.length + 1);
    assert.equal(current.rows.book_review_work_results.length, archive.rows.book_review_work_results.length);
    const legacy = downgrade(current); store.inspectProjectBackup(legacy);
    const target = open(t); target.restoreProjectBackup(legacy, { mode: 'import' });
    assert.deepEqual(selected(JSON.parse(target.exportProjectBackup(provenance.projectId))), selected(current));
    const retained = target.getReceivedBookReviewOutput(provenance.projectId, started.request.id);
    assert.deepEqual(retained.raw, raw); assert.equal(retained.binding.input.scope.version, 'book-issue-review-scope-v1');
    assert.equal(target.getBillingRequest(started.request.id).cost.amount, '0.0001');
  }
});

test('new pending issue V2 scopes and request bindings require schema35 in all archive formats', async t => {
  const f = issueFixture(t), input = f.preparePage(); assert.equal(input.scope.version, 'book-issue-review-scope-v2');
  assert.equal(bookIssueReviewOperationFor(input), bookIssueReviewV2Operation);
  assert.equal(input.scope.phase, 'original-page');
  const pending = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.equal(pending.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  assert.equal(pending.rows.book_review_requests.filter(row => JSON.parse(row.binding).scopeId === input.scopeId).length, 0);
  f.store.inspectProjectBackup(seal(pending)); assert.throws(() => f.store.inspectProjectBackup(downgrade(pending)), code('INVALID_BACKUP'));
  const started = f.beginIssue(input); deliver(f, started);
  assert.equal(started.request.binding.version, 'book-review-request-v2');
  assert.equal(f.store.getBillingRequest(started.request.id).snapshot.version, 'billing-request-v4');
  // The work scope remains pending. Close this failed transport before taking
  // an immutable-history snapshot; restoring an in-flight request correctly
  // closes its local execution outcome and is not byte-for-byte preservation.
  f.store.settleBookReviewRequest(started.ticket, { status: 'failed', usage: { status: 'unknown' }, errorCode: 'PROVIDER_ERROR' });
  f.store.closeBookReviewRequest(started.ticket);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const options = { scratchDirectory: join(f.directory, 'issue-version-scratch') }; mkdirSync(options.scratchDirectory);
  for (const path of await codecs(f, archive, 'issue-v2')) {
    const target = f.open(); await target.inspectProjectBackupFile(path, options);
    await target.restoreProjectBackupFile(path, { mode: 'import' }, options);
    assert.deepEqual(selected(JSON.parse(target.exportProjectBackup(f.project.id))), selected(archive));
  }
  const old = JSON.parse(downgrade(archive));
  for (const path of await codecs(f, old, 'issue-v2-downgraded'))
    await assert.rejects(f.store.inspectProjectBackupFile(path, options), code('INVALID_BACKUP'));
});

test('orphan billing-v4 stays portable while an independently retained issue V2 binding still requires schema35', t => {
  const f = issueFixture(t), before = f.store.exportProjectBackup(f.project.id), input = f.preparePage(), started = f.beginIssue(input);
  assert.equal(input.scope.version, 'book-issue-review-scope-v2'); deliver(f, started);
  f.store.pauseBookReviewLease(f.lease, 'restore-before-issue-page');
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  const accounting = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(accounting.rows.book_review_work_scopes.filter(row => row.id === input.scopeId).length, 0);
  assert.equal(accounting.rows.book_review_requests.filter(row => row.id === started.request.id).length, 0);
  assert.equal(accounting.rows.book_review_received_outputs.filter(row => row.request_id === started.request.id).length, 0);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(downgrade(accounting)));
  const oldTarget = f.open(); oldTarget.restoreProjectBackup(downgrade(accounting), { mode: 'import' });
  assert.equal(oldTarget.getBillingRequest(started.request.id).snapshot.version, 'billing-request-v4');
  const raw = { protocol: 'openai-completions', terminal: 'tool_calls', text: '', toolCalls: [
    { id: 'late-issue-page', name: 'submit_book_issue_review', arguments: '{"version":"book-issue-review-v2","unfinished":' }] };
  f.store.recordReceivedBookReviewOutput(started.ticket, raw); f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  const retained = JSON.parse(f.store.exportProjectBackup(f.project.id));
  f.store.inspectProjectBackup(seal(retained)); assert.throws(() => f.store.inspectProjectBackup(downgrade(retained)), code('INVALID_BACKUP'));
  const target = f.open(); target.restoreProjectBackup(seal(retained), { mode: 'import' });
  const saved = target.getReceivedBookReviewOutput(f.project.id, started.request.id);
  assert.deepEqual(saved.raw, raw); assert.equal(saved.binding.input.scope.version, 'book-issue-review-scope-v2');
});

test('a new aggregate V5 scope after real legacy V1 issue history independently requires schema56', t => {
  const { text } = golden('completed'), store = open(t); store.restoreProjectBackup(text, { mode: 'import' });
  const lease = resume(store), f = { store, lease, project: { id: provenance.projectId }, task: { id: provenance.taskId }, run: { id: provenance.runId } };
  drainSources(f);
  for (;;) {
    const input = store.prepareNextBookIssueReview(lease, provenance.runId); if (!input) break;
    assert.equal(input.scope.version, 'book-issue-review-scope-v1');
    finishIssue(f, store.beginBookIssueReviewRequest(lease, { scopeId: input.scopeId, metadata }), assessment(input));
  }
  const before = JSON.parse(store.exportProjectBackup(provenance.projectId));
  assert.doesNotThrow(() => store.inspectProjectBackup(downgrade(before)));
  const input = store.prepareNextBookAggregateReview(lease, provenance.runId); assert(input);
  assert.equal(input.scope.version, 'book-aggregate-review-scope-v5');
  const pending = JSON.parse(store.exportProjectBackup(provenance.projectId));
  assert(!pending.rows.book_review_work_scopes.some(row => JSON.parse(row.payload).version === 'book-issue-review-scope-v2'));
  assert.throws(() => store.inspectProjectBackup(downgrade(pending)), code('INVALID_BACKUP'));
  const started = store.beginBookAggregateReviewRequest(lease, { scopeId: input.scopeId, metadata });
  assert.equal(started.request.binding.version, 'book-review-request-v3');
  assert.equal(store.getBillingRequest(started.request.id).snapshot.version, 'billing-request-v5');
  const requested = JSON.parse(store.exportProjectBackup(provenance.projectId));
  assert.throws(() => store.inspectProjectBackup(downgrade(requested)), code('INVALID_BACKUP'));
  for (const archive of [pending, requested]) {
    assert.throws(() => store.inspectProjectBackup(seal({ ...structuredClone(archive), schema: 55 })), code('INVALID_BACKUP'));
    assert.doesNotThrow(() => store.inspectProjectBackup(seal({ ...structuredClone(archive), schema: 56 })));
  }
});
