import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import { omitEmptyMaterialUpdateTables, omitBookCompletionTables } from './helpers/backup-schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { issueV1Fixture } from './helpers/book-issue-review-fixture.mjs';
import { code, seal as sealBackup, deliver, outcome, metadata } from './helpers/book-review-execution-fixture.mjs';
import { sourceFixture, sourceSubmission, rawSource, finishSource, registerSourceCandidates } from './helpers/book-source-review-fixture.mjs';
import { NovelStore } from '../dist/core/store.js';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { decodeBackupBlockFile } from '../dist/backup/block-codec.js';
import { BOOK_REVIEW_SYNTHESIS_TABLES } from '../dist/book-closure/synthesis-schema.js';
const seal = value => { const copy = structuredClone(value); omitEmptyMaterialUpdateTables(copy); return sealBackup(copy); };

test('schema26 issue history still restores without inventing source-stage scopes or decisions', t => {
  const f = issueV1Fixture(t);
  const current = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.equal(current.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  const legacy = structuredClone(current); legacy.schema = 26; omitBookCompletionTables(legacy);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(legacy)));
  const target = f.open(); target.restoreProjectBackup(seal(legacy), { mode: 'import' });
  assert.equal(target.getBookIssueReviewProgress(f.project.id, f.run.id).assessedIssues, 1);
  const restored = JSON.parse(target.exportProjectBackup(f.project.id)); assert.equal(restored.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  assert.deepEqual(restored.rows.book_review_source_decisions, []);
  assert.equal(restored.rows.book_review_work_scopes.filter(row => row.stage === 'synthesis').length, 0);
});

test('the fixed schema33 partial source V1 archive resumes its exact pending scope and keeps V1 for subsequent sources', t => {
  const original = readFileSync(new URL('./helpers/book-source-v1-partial-golden.json', import.meta.url), 'utf8');
  const provenance = JSON.parse(readFileSync(new URL('./helpers/book-source-v1-partial-golden-provenance.json', import.meta.url), 'utf8'));
  assert.equal(provenance.sourceCommit, 'a50cc796b82a5d190227c5969c2e06fed112523f');
  assert.equal(createHash('sha256').update(original).digest('hex'), provenance.archiveFileSha256);
  const before = JSON.parse(original); assert.equal(before.schema, 33); assert.equal(before.hash, provenance.archiveHash);
  const open = () => { const store = new NovelStore(':memory:', { now: () => 10000 }); t.after(() => store.close()); return store; };
  const store = open(), { projectId, taskId, runId } = provenance;
  store.restoreProjectBackup(original, { mode: 'import' });
  assert.deepEqual(store.getBookSourceReviewProgress(projectId, runId), provenance.restoredProgress);
  const task = store.getBookReviewTask(projectId, taskId), runtime = store.getBookReviewRuntime(projectId, taskId);
  store.configureBookReviewExecution(projectId, taskId, { connectionId: metadata.connectionId, budget: runtime.policy.budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  store.resumeBookReviewTask(projectId, taskId);
  const lease = store.claimBookReviewTask(projectId, taskId), f = { store, lease, run: { id: runId } };
  let continued = 0;
  for (;;) {
    registerSourceCandidates(f);
    const input = store.prepareNextBookSourceReview(lease, runId); if (!input) break;
    assert(continued < 100); assert.equal(input.scope.version, 'book-source-review-scope-v1');
    assert.equal(Object.hasOwn(input.scope, 'candidateSet'), false);
    if (!continued) { assert.equal(input.scopeId, provenance.pendingScopeId); assert.equal(input.scopeHash, provenance.pendingScopeHash); }
    const submission = sourceSubmission(input); assert.equal(submission.version, 'book-source-review-v1');
    assert.equal(Object.hasOwn(submission, 'candidateSet'), false);
    const started = store.beginBookSourceReviewRequest(lease, { scopeId: input.scopeId, metadata });
    finishSource(f, started, submission); continued++;
  }
  assert(continued > 1);
  const progress = store.getBookSourceReviewProgress(projectId, runId);
  assert.equal(progress.classifiedSources, progress.sourceCount); assert.equal(progress.pendingScopeId, null);
  const after = JSON.parse(store.exportProjectBackup(projectId)); assert.equal(after.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  for (const table of ['book_review_work_scopes', 'book_review_work_results', 'book_review_received_outputs', 'billing_requests']) {
    const key = table === 'billing_requests' || table === 'book_review_received_outputs' ? 'request_id' : 'id';
    for (const row of before.rows[table]) assert.deepEqual(after.rows[table].find(value => value[key] === row[key]), row);
  }
  assert.equal(after.rows.book_review_work_scopes.filter(row => row.purpose === 'source-register').length, 0);
  assert(after.rows.book_review_work_scopes.filter(row => row.purpose.startsWith('source-')).every(row => JSON.parse(row.payload).version === 'book-source-review-scope-v1'));
  const historical = { ...after, schema: 33 };
  assert.doesNotThrow(() => store.inspectProjectBackup(seal(historical)));
  const target = open(); target.restoreProjectBackup(seal(historical), { mode: 'import' });
  assert.deepEqual(target.getBookSourceReviewProgress(projectId, runId), progress);
  assert.deepEqual(target.getReceivedBookReviewOutput(projectId, provenance.adoptedRequestId).raw,
    store.getReceivedBookReviewOutput(projectId, provenance.adoptedRequestId).raw);
});

test('source decisions, candidates and exact provenance round-trip through JSON, gzip and block archives', async t => {
  const f = sourceFixture(t);
  for (let count = 0; count < 100; count++) {
    const input = f.prepareSource(); assert(input); assert.equal(input.scope.version, 'book-source-review-scope-v2');
    finishSource(f, f.beginSource(input), sourceSubmission(input, { propose: true }));
    if (input.scope.purpose === 'source-classify') { registerSourceCandidates(f); break; }
    assert(count < 99);
  }
  const serialized = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(serialized); assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  assert.equal(archive.rows.book_review_source_decisions.length, 1);
  assert.equal(JSON.parse(archive.rows.book_review_source_decisions[0].payload).version, 'book-source-decision-v2');
  const registrations = archive.rows.book_review_work_scopes.filter(row => row.purpose === 'source-register');
  assert(registrations.length > 0);
  for (const scope of registrations) {
    assert.equal(scope.stage, 'host-import'); assert.equal(JSON.parse(scope.payload).version, 'book-source-registration-scope-v1');
    assert(archive.rows.book_review_ledger_rounds.some(row => row.scope_id === scope.id));
    assert.equal(archive.rows.book_review_work_results.filter(row => row.scope_id === scope.id).length, 0);
    assert.equal(archive.rows.book_review_requests.filter(row => JSON.parse(row.binding).input?.scopeId === scope.id).length, 0);
  }
  const selected = value => Object.fromEntries(BOOK_REVIEW_SYNTHESIS_TABLES.map(table => [table, value.rows[table]])), expected = selected(archive);
  const scratchDirectory = join(f.directory, 'source-backup'); mkdirSync(scratchDirectory);
  const options = { scratchDirectory }, spool = join(f.directory, 'source.jsonl'), gzip = join(f.directory, 'source.gz'), block = join(f.directory, 'source.novelbackup');
  const { schema, backupId, createdAt, projectId, archived } = archive;
  const writer = createBackupSpool(spool, { type: 'header', format: 'novelcreater-project-v2', schema, backupId, createdAt, projectId, archived, tables: Object.keys(archive.rows) });
  for (const [table, records] of Object.entries(archive.rows)) for (const row of records) writer.write(table, row);
  writer.finish(); await encodeBackupFile(spool, gzip); await f.store.exportProjectBackupFile(f.project.id, block, options);
  let header; await decodeBackupBlockFile(block, { onHeader: value => { header = value; } });
  assert.equal(header.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(header.tables.length, 128);
  const target = f.open(); target.restoreProjectBackup(serialized, { mode: 'import' });
  assert.deepEqual(selected(JSON.parse(target.exportProjectBackup(f.project.id))), expected);
  for (const path of [gzip, block]) {
    const restored = f.open(); await restored.inspectProjectBackupFile(path, options);
    await restored.restoreProjectBackupFile(path, { mode: 'import' }, options);
    assert.deepEqual(selected(JSON.parse(restored.exportProjectBackup(f.project.id))), expected);
    assert.equal(restored.getBookSourceReviewProgress(f.project.id, f.run.id).classifiedSources, 1);
  }
  const oldSource = { ...structuredClone(archive), schema: 33 };
  assert.throws(() => f.store.inspectProjectBackup(seal(oldSource)), code('INVALID_BACKUP'));
  const downgraded = structuredClone(archive); downgraded.schema = 26; omitBookCompletionTables(downgraded);
  assert.throws(() => f.store.inspectProjectBackup(seal(downgraded)), code('INVALID_BACKUP'));
});

test('schema33 cannot carry a pending V2 source scope before any model request or result, or its later trusted request binding', t => {
  const f = sourceFixture(t), input = f.prepareSource(); assert.equal(input.scope.version, 'book-source-review-scope-v2');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(archive.rows.book_review_work_results.length, 0);
  assert.equal(archive.rows.book_review_requests.filter(row => JSON.parse(row.binding).input?.scopeId === input.scopeId).length, 0);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(archive)));
  assert.throws(() => f.store.inspectProjectBackup(seal({ ...archive, schema: 33 })), code('INVALID_BACKUP'));
  archive.schema = 26; omitBookCompletionTables(archive); assert.throws(() => f.store.inspectProjectBackup(seal(archive)), code('INVALID_BACKUP'));
  const started = f.beginSource(input); deliver(f, started);
  const requested = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(JSON.parse(requested.rows.book_review_requests.find(row => row.id === started.request.id).binding).input.scope.version, 'book-source-review-scope-v2');
  assert.equal(requested.rows.book_review_received_outputs.filter(row => row.request_id === started.request.id).length, 0);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(requested)));
  assert.throws(() => f.store.inspectProjectBackup(seal({ ...requested, schema: 33 })), code('INVALID_BACKUP'));
});

test('orphan retained V2 source raw requires schema34 after restoring before the source scope', t => {
  const f = sourceFixture(t), before = f.store.exportProjectBackup(f.project.id), input = f.prepareSource(), submission = sourceSubmission(input), started = f.beginSource(input);
  deliver(f, started); f.store.pauseBookReviewLease(f.lease, 'restore-before-source');
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  f.store.recordReceivedBookReviewOutput(started.ticket, rawSource(submission));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(archive.rows.book_review_work_scopes.filter(row => row.stage === 'synthesis').length, 0);
  assert.equal(archive.rows.book_review_requests.filter(row => row.id === started.request.id).length, 0);
  assert.equal(archive.rows.book_review_received_outputs.filter(row => row.request_id === started.request.id).length, 1);
  assert.equal(JSON.parse(archive.rows.book_review_received_outputs.find(row => row.request_id === started.request.id).binding).input.scope.version, 'book-source-review-scope-v2');
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(archive)));
  const target = f.open(); target.restoreProjectBackup(seal(archive), { mode: 'import' });
  assert.deepEqual(target.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, rawSource(submission));
  assert.equal(target.getBillingRequest(started.request.id).subject.stage, 'synthesis');
  assert.throws(() => target.saveBookSourceReview(f.lease, started.request.id, submission), code('BOOK_REVIEW_LEASE_LOST'));
  assert.throws(() => f.store.inspectProjectBackup(seal({ ...archive, schema: 33 })), code('INVALID_BACKUP'));
  archive.schema = 26; omitBookCompletionTables(archive); assert.throws(() => f.store.inspectProjectBackup(seal(archive)), code('INVALID_BACKUP'));
});

test('unchanged isolated source billing V4 remains schema33-compatible and grants no source execution or adoption authority', t => {
  const f = sourceFixture(t), before = f.store.exportProjectBackup(f.project.id), input = f.prepareSource(), started = f.beginSource(input);
  assert.equal(input.scope.version, 'book-source-review-scope-v2');
  deliver(f, started); f.store.pauseBookReviewLease(f.lease, 'restore-before-source-bill');
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', usage: outcome.usage, cost: { currency: 'USD', amount: '0.0001' } });
  f.store.settleBookReviewRequest(started.ticket, { ...outcome, status: 'failed', errorCode: 'TIMEOUT' });
  f.store.closeBookReviewRequest(started.ticket);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(archive.rows.book_review_requests.filter(row => row.id === started.request.id).length, 0);
  assert.equal(archive.rows.book_review_received_outputs.filter(row => row.request_id === started.request.id).length, 0);
  assert.equal(archive.rows.book_review_work_scopes.filter(row => row.id === input.scopeId).length, 0);
  const bill = JSON.parse(archive.rows.billing_requests.find(row => row.request_id === started.request.id).snapshot);
  assert.equal(bill.version, 'billing-request-v4'); assert.equal(bill.subject.stage, 'synthesis');
  const historical = seal({ ...archive, schema: 33 }); assert.doesNotThrow(() => f.store.inspectProjectBackup(historical));
  const target = f.open(); target.restoreProjectBackup(historical, { mode: 'import' });
  const restored = target.getBillingRequest(started.request.id);
  assert.equal(restored.outcome.status, 'failed'); assert.equal(restored.outcome.errorCode, 'TIMEOUT');
  assert.deepEqual(restored.outcome.usage, outcome.usage); assert.equal(restored.cost.amount, '0.0001');
  assert.equal(target.getReceivedBookReviewOutput(f.project.id, started.request.id), null);
  assert.equal(target.getBookSourceReviewProgress(f.project.id, f.run.id).pendingScopeId, null);
  assert.throws(() => target.saveBookSourceReview(f.lease, started.request.id, sourceSubmission(input)), code('BOOK_REVIEW_LEASE_LOST'));
});
