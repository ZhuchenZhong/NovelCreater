import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { createBackupSpool, encodeBackupFile, decodeBackupFile } from '../dist/backup/file-codec.js';
import { createBackupBlockWriter, decodeBackupBlockFile, BACKUP_BLOCK_FORMAT } from '../dist/backup/block-codec.js';
import { aggregateSubmission, rawAggregate, finishAggregate } from './helpers/book-aggregate-review-fixture.mjs';
import { documentFixture, finishDocument } from './helpers/book-review-document-fixture.mjs';
import { drainSources } from './helpers/book-source-review-fixture.mjs';
import { issueV1Fixture } from './helpers/book-issue-review-fixture.mjs';
import { seal as sealBackup, code, deliver, outcome, metadata } from './helpers/book-review-execution-fixture.mjs';
import { omitEmptyMaterialUpdateTables, omitEmptyBookRepairWorkTables } from './helpers/backup-schema.mjs';
const seal = value => { const copy = structuredClone(value); omitEmptyMaterialUpdateTables(copy); return sealBackup(copy); };

const V2 = 'book-aggregate-review-scope-v2';
const V5 = 'book-aggregate-review-scope-v5';
const selected = archive => Object.fromEntries(['book_review_work_scopes', 'book_review_work_results',
  'book_review_received_outputs', 'billing_requests', 'billing_observations'].map(table => [table, archive.rows[table]]));
const downgrade = (archive, schema = 30) => {
  const legacy = { ...structuredClone(archive), schema };
  if (schema < 33) omitEmptyBookRepairWorkTables(legacy);
  return seal(legacy);
};

function assertAggregateV5Floor(store, archive) {
  assert.throws(() => store.inspectProjectBackup(downgrade(archive, 55)), code('INVALID_BACKUP'));
  assert.doesNotThrow(() => store.inspectProjectBackup(downgrade(archive, 56)));
}

function issueV1AggregateFixture(t) {
  const f = issueV1Fixture(t); drainSources(f, { propose: false });
  assert.equal(f.store.prepareNextBookIssueReview(f.lease, f.run.id), null);
  f.prepareAggregate = () => f.store.prepareNextBookAggregateReview(f.lease, f.run.id);
  f.beginAggregate = input => f.store.beginBookAggregateReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
  return f;
}

async function writeCodecs(f, archive, prefix) {
  const { schema, backupId, createdAt, projectId, archived } = archive;
  const header = { type: 'header', schema, backupId, createdAt, projectId, archived, tables: Object.keys(archive.rows) };
  const spool = join(f.directory, `${prefix}.jsonl`), gzip = join(f.directory, `${prefix}.gz`), block = join(f.directory, `${prefix}.novelbackup`);
  const gzipWriter = createBackupSpool(spool, { ...header, format: 'novelcreater-project-v2' });
  const blockWriter = createBackupBlockWriter(block, { ...header, format: BACKUP_BLOCK_FORMAT });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) { gzipWriter.write(table, row); blockWriter.write(table, row); }
  gzipWriter.finish(); blockWriter.finish(); await encodeBackupFile(spool, gzip);
  return [gzip, block];
}

test('the original schema30 V1 aggregate result and pending scope restore without acquiring document semantics', t => {
  const original = readFileSync(new URL('./helpers/book-review-document-v1-golden.json', import.meta.url), 'utf8');
  const provenance = JSON.parse(readFileSync(new URL('./helpers/book-review-document-v1-golden-provenance.json', import.meta.url), 'utf8'));
  assert.equal(createHash('sha256').update(original).digest('hex'), provenance.archiveFileSha256);
  const before = JSON.parse(original); assert.equal(before.schema, 30);
  const pending = before.rows.book_review_work_scopes.find(row => row.id === provenance.pendingScopeId);
  assert(pending); assert.equal(JSON.parse(pending.payload).version, 'book-aggregate-review-scope-v1');
  assert.equal(Object.hasOwn(JSON.parse(pending.payload), 'documentPage'), false);
  assert(before.rows.book_review_work_results.some(row => row.id === provenance.adoptedResultId));
  const target = new NovelStore(':memory:', { now: () => 10000 }); t.after(() => target.close());
  assert.doesNotThrow(() => target.inspectProjectBackup(original)); target.restoreProjectBackup(original, { mode: 'import' });
  const restored = JSON.parse(target.exportProjectBackup(provenance.projectId));
  assert.equal(restored.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(Object.keys(restored.rows).length, 128);
  assert.deepEqual(selected(restored), selected(before));
  assert.doesNotThrow(() => target.inspectProjectBackup(downgrade(restored)));
});

test('paid invalid V1 model arguments cannot upgrade schema30 or acquire adoption authority by claiming document fields', t => {
  const original = readFileSync(new URL('./helpers/book-review-document-v1-golden.json', import.meta.url), 'utf8');
  const provenance = JSON.parse(readFileSync(new URL('./helpers/book-review-document-v1-golden-provenance.json', import.meta.url), 'utf8'));
  const before = JSON.parse(original), { projectId, taskId, runId, pendingScopeId } = provenance;
  const budget = JSON.parse(before.rows.book_review_runtime.find(row => row.task_id === taskId).policy).budget;
  const open = () => { const store = new NovelStore(':memory:', { now: () => 10000 }); t.after(() => store.close()); return store; };
  const resume = store => {
    const task = store.getBookReviewTask(projectId, taskId);
    store.configureBookReviewExecution(projectId, taskId, { connectionId: metadata.connectionId, budget,
      expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
    store.resumeBookReviewTask(projectId, taskId); return store.claimBookReviewTask(projectId, taskId);
  };
  // A paid but unusable output blocks another request for that scope. Start
  // each malformed response from the same genuine V1 archive.
  for (const extra of [{ documentPage: null }, { version: V2 }, { nested: { version: 'book-review-document-projection-v1' } },
    { nested: { version: V5 } }]) {
    const store = open(); store.restoreProjectBackup(original, { mode: 'import' });
    const lease = resume(store), input = store.prepareNextBookAggregateReview(lease, runId);
    assert.equal(input.scope.version, 'book-aggregate-review-scope-v1'); assert.equal(input.scopeId, pendingScopeId);
    const valid = aggregateSubmission(input);
    const started = store.beginBookAggregateReviewRequest(lease, { scopeId: input.scopeId, metadata });
    assert.equal(started.request.binding.input.scope.version, 'book-aggregate-review-scope-v1');
    const malformed = { ...valid, ...extra }, raw = rawAggregate(malformed);
    deliver({ store }, started); store.recordReceivedBookReviewOutput(started.ticket, raw);
    store.observeBookReviewRequest(started.ticket, { source: 'response-usage', usage: outcome.usage, cost: { currency: 'USD', amount: '0.0001' } });
    store.settleBookReviewRequest(started.ticket, outcome); store.closeBookReviewRequest(started.ticket);
    assert.throws(() => store.saveBookAggregateReview(lease, started.request.id, malformed), code('BOOK_AGGREGATE_REVIEW_INVALID'));
    assert.throws(() => store.saveBookAggregateReview(lease, started.request.id, valid), code('BOOK_REVIEW_ASSESSMENT_REQUIRED'));
    assert.throws(() => store.beginBookAggregateReviewRequest(lease, { scopeId: input.scopeId, metadata }), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
    const progress = store.getBookAggregateReviewProgress(projectId, runId);
    assert.equal(progress.finalResultId, null); assert.equal(progress.pendingScopeId, pendingScopeId);
    const current = JSON.parse(store.exportProjectBackup(projectId)), archive = downgrade(current);
    assert.equal(current.rows.book_review_work_results.length, before.rows.book_review_work_results.length);
    assert.doesNotThrow(() => store.inspectProjectBackup(archive));
    const target = open(); target.restoreProjectBackup(archive, { mode: 'import' });
    assert.deepEqual(selected(JSON.parse(target.exportProjectBackup(projectId))), selected(current));
    assert.deepEqual(target.getBookAggregateReviewProgress(projectId, runId), progress);
    const restoredLease = resume(target), requestId = started.request.id;
    assert.throws(() => target.adoptRecoveredBookReviewResult(restoredLease, { scopeId: input.scopeId }), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
    const retained = target.getReceivedBookReviewOutput(projectId, requestId);
    assert.deepEqual(retained.raw, raw); assert.equal(retained.binding.input.scope.version, 'book-aggregate-review-scope-v1');
    assert.equal(target.getBillingRequest(requestId).cost.amount, '0.0001');
    assert.equal(target.getBillingRequest(requestId).outcome.status, 'succeeded');
    assert.throws(() => target.saveBookAggregateReview(restoredLease, requestId, malformed), code('BOOK_AGGREGATE_REVIEW_INVALID'));
    assert.throws(() => target.saveBookAggregateReview(restoredLease, requestId, valid), code('BOOK_REVIEW_ASSESSMENT_REQUIRED'));
  }
});

test('schema34 accepts genuine V1 issues and V2 sources while a pending aggregate V5 scope and its request binding require schema56', t => {
  const f = issueV1AggregateFixture(t);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(downgrade(JSON.parse(f.store.exportProjectBackup(f.project.id)), 34)));
  const input = f.prepareAggregate(); assert(input); assert.equal(input.scope.version, V5);
  assert(Object.hasOwn(input.scope, 'documentPage'));
  const pending = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.equal(pending.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  assert(pending.rows.book_review_work_scopes.some(row => row.id === input.scopeId));
  assert.equal(pending.rows.book_review_requests.filter(row => JSON.parse(row.binding).input?.scopeId === input.scopeId).length, 0);
  assert.equal(pending.rows.book_review_work_results.filter(row => row.scope_id === input.scopeId).length, 0);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(pending)));
  assertAggregateV5Floor(f.store, pending);
  assert.throws(() => f.store.inspectProjectBackup(downgrade(pending, 34)), code('INVALID_BACKUP'));
  assert.throws(() => f.store.inspectProjectBackup(downgrade(pending, 32)), code('INVALID_BACKUP'));
  assert.throws(() => f.store.inspectProjectBackup(downgrade(pending, 31)), code('INVALID_BACKUP'));
  assert.throws(() => f.store.inspectProjectBackup(downgrade(pending)), code('INVALID_BACKUP'));
  const started = f.beginAggregate(input); deliver(f, started);
  const requested = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const binding = JSON.parse(requested.rows.book_review_requests.find(row => row.id === started.request.id).binding);
  assert.equal(binding.version, 'book-review-request-v3'); assert.equal(binding.input.scope.version, V5);
  assert.equal(requested.rows.book_review_received_outputs.filter(row => row.request_id === started.request.id).length, 0);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(requested)));
  assertAggregateV5Floor(f.store, requested);
  assert.throws(() => f.store.inspectProjectBackup(downgrade(requested, 34)), code('INVALID_BACKUP'));
  assert.throws(() => f.store.inspectProjectBackup(downgrade(requested, 31)), code('INVALID_BACKUP'));
  assert.throws(() => f.store.inspectProjectBackup(downgrade(requested)), code('INVALID_BACKUP'));
});

test('large original pages and projections retain aggregate V5 scopes, V3 submissions and exact accounting in all three archive formats', { timeout: 180000 }, async t => {
  const f = documentFixture(t);
  for (let count = 0; count < 100; count++) {
    const input = f.prepareAggregate(); if (!input) break;
    assert.equal(input.scope.version, V5);
    finishDocument(f, input); assert(count < 99);
  }
  const progress = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id); assert(progress.finalResultId);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  assert.equal(Object.keys(archive.rows).length, 128);
  const results = archive.rows.book_review_work_results.filter(row => JSON.parse(row.payload).version === 'book-aggregate-review-v3');
  assert(results.some(row => row.id === progress.finalResultId));
  assertAggregateV5Floor(f.store, archive);
  const scopes = archive.rows.book_review_work_scopes.map(row => JSON.parse(row.payload));
  assert(scopes.some(scope => scope.documentPage?.manifest.source.sourceId === f.largeOriginal.id && scope.documentPage.page.index > 0));
  assert(scopes.some(scope => scope.version === V5 && scope.dependencies.some(dependency => dependency.assessment.version === 'book-review-document-projection-v1'
    && dependency.assessment.manifest.source.sourceId === f.largeOriginal.id)));
  assert(archive.rows.book_review_requests.some(row => JSON.parse(row.binding).input?.scope?.version === V5));
  const expected = selected(archive), scratchDirectory = join(f.directory, 'document-archive-scratch'); mkdirSync(scratchDirectory);
  const options = { scratchDirectory }, files = await writeCodecs(f, archive, 'document-current');
  for (const [index, file] of files.entries()) {
    let header; await (index === 0 ? decodeBackupFile : decodeBackupBlockFile)(file, { onHeader: value => { header = value; } });
    assert.equal(header.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(header.tables.length, 128);
  }
  for (const file of [null, ...files]) {
    const target = f.open();
    if (file) {
      await target.inspectProjectBackupFile(file, options); await target.restoreProjectBackupFile(file, { mode: 'import' }, options);
    } else { target.inspectProjectBackup(seal(archive)); target.restoreProjectBackup(seal(archive), { mode: 'import' }); }
    assert.deepEqual(selected(JSON.parse(target.exportProjectBackup(f.project.id))), expected);
    assert.deepEqual(target.getBookAggregateReviewProgress(f.project.id, f.run.id), progress);
  }
  const old = { ...structuredClone(archive), schema: 30 };
  omitEmptyBookRepairWorkTables(old);
  assert.throws(() => f.store.inspectProjectBackup(seal(old)), code('INVALID_BACKUP'));
  for (const file of await writeCodecs(f, old, 'document-downgraded'))
    await assert.rejects(f.store.inspectProjectBackupFile(file, options), code('INVALID_BACKUP'));
});

test('orphan billing V5 remains readable at schema34 while an independent raw output bound to aggregate V5 requires schema56', t => {
  const f = issueV1AggregateFixture(t), before = f.store.exportProjectBackup(f.project.id), input = f.prepareAggregate();
  assert.equal(input.scope.version, V5);
  const submission = aggregateSubmission(input), started = f.beginAggregate(input); deliver(f, started);
  f.store.pauseBookReviewLease(f.lease, 'restore-before-document-scope');
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  const accountingOnly = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(accountingOnly.rows.book_review_requests.filter(row => row.id === started.request.id).length, 0);
  assert.equal(accountingOnly.rows.book_review_received_outputs.filter(row => row.request_id === started.request.id).length, 0);
  assert.equal(accountingOnly.rows.book_review_work_scopes.filter(row => row.id === input.scopeId).length, 0);
  const bill = JSON.parse(accountingOnly.rows.billing_requests.find(row => row.request_id === started.request.id).snapshot);
  assert.equal(bill.version, 'billing-request-v5'); assert.equal(bill.subject.scopePurpose, input.scope.purpose);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(downgrade(accountingOnly, 34)));
  const oldTarget = f.open(); oldTarget.restoreProjectBackup(downgrade(accountingOnly, 34), { mode: 'import' });
  assert.equal(oldTarget.getBillingRequest(started.request.id).subject.scopePurpose, input.scope.purpose);

  const raw = rawAggregate(submission);
  f.store.recordReceivedBookReviewOutput(started.ticket, raw); f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  const retained = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(retained.rows.book_review_requests.filter(row => row.id === started.request.id).length, 0);
  assert.equal(retained.rows.book_review_work_scopes.filter(row => row.id === input.scopeId).length, 0);
  const retainedRow = retained.rows.book_review_received_outputs.find(row => row.request_id === started.request.id);
  assert(retainedRow); assert.equal(JSON.parse(retainedRow.binding).input.scope.version, V5);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(retained)));
  assertAggregateV5Floor(f.store, retained);
  assert.throws(() => f.store.inspectProjectBackup(downgrade(retained, 34)), code('INVALID_BACKUP'));
  assert.throws(() => f.store.inspectProjectBackup(downgrade(retained, 32)), code('INVALID_BACKUP'));
  assert.throws(() => f.store.inspectProjectBackup(downgrade(retained, 31)), code('INVALID_BACKUP'));
  assert.throws(() => f.store.inspectProjectBackup(downgrade(retained)), code('INVALID_BACKUP'));
  const target = f.open(); target.restoreProjectBackup(seal(retained), { mode: 'import' });
  assert.deepEqual(target.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, raw);
  assert.equal(target.getBillingRequest(started.request.id).subject.scopePurpose, input.scope.purpose);
  assert.throws(() => target.saveBookAggregateReview(f.lease, started.request.id, submission), code('BOOK_REVIEW_LEASE_LOST'));
});


test('the original schema34 aggregate V3 partial history resumes with unchanged versions and exact prior records', { timeout: 60000 }, t => {
  const original = readFileSync(new URL('./helpers/book-aggregate-review-v3-partial-golden.json', import.meta.url), 'utf8');
  const p = JSON.parse(readFileSync(new URL('./helpers/book-aggregate-review-v3-golden-provenance.json', import.meta.url), 'utf8'));
  assert.equal(createHash('sha256').update(original).digest('hex'), p.fileSha256);
  const before = JSON.parse(original); assert.equal(before.schema, 34);
  const store = new NovelStore(':memory:', { now: () => 10000 }); t.after(() => store.close());
  store.restoreProjectBackup(original, { mode: 'import' });
  assert.deepEqual(selected(JSON.parse(store.exportProjectBackup(p.projectId))), selected(before));
  const task = store.getBookReviewTask(p.projectId, p.taskId);
  const budget = JSON.parse(before.rows.book_review_runtime.find(row => row.task_id === p.taskId).policy).budget;
  store.configureBookReviewExecution(p.projectId, p.taskId, { connectionId: metadata.connectionId, budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  store.resumeBookReviewTask(p.projectId, p.taskId); const lease = store.claimBookReviewTask(p.projectId, p.taskId);
  const f = { store, lease, project: { id: p.projectId }, task: { id: p.taskId }, run: { id: p.runId } };
  const pending = store.prepareNextBookAggregateReview(lease, p.runId);
  assert.equal(pending.scopeId, p.pendingScopeId); assert.equal(pending.scopeHash, p.pendingScopeHash);
  for (let count = 0; count < 100; count++) {
    const input = store.prepareNextBookAggregateReview(lease, p.runId); if (!input) break;
    assert.equal(input.scope.version, 'book-aggregate-review-scope-v3'); assert.equal(Object.hasOwn(input.scope, 'issueDocumentPage'), false);
    finishAggregate(f, store.beginBookAggregateReviewRequest(lease, { scopeId: input.scopeId, metadata }), aggregateSubmission(input));
    assert(count < 99);
  }
  const progress = store.getBookAggregateReviewProgress(p.projectId, p.runId); assert(progress.finalResultId);
  assert.equal(progress.finalVerdict, 'needs-revision'); assert.equal(progress.gateAllowed, false);
  const after = JSON.parse(store.exportProjectBackup(p.projectId));
  for (const [table, rows] of Object.entries(selected(before))) for (const row of rows)
    assert(after.rows[table].some(saved => JSON.stringify(saved) === JSON.stringify(row)), 'each original record is retained');
  assert.doesNotThrow(() => store.inspectProjectBackup(seal({ ...after, schema: 34 })));
});
