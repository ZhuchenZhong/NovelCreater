import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import { omitBookCompletionTables } from './helpers/backup-schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { sourceV1Fixture, sourceSubmission, finishSource } from './helpers/book-source-review-fixture.mjs';
import { aggregateFixture, aggregateSubmission, rawAggregate, finishAggregate } from './helpers/book-aggregate-review-fixture.mjs';
import { seal, code, deliver, outcome } from './helpers/book-review-execution-fixture.mjs';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { decodeBackupBlockFile } from '../dist/backup/block-codec.js';
import { BOOK_REVIEW_SYNTHESIS_TABLES } from '../dist/book-closure/synthesis-schema.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';

test('schema27 source history restores without manufacturing aggregate scopes or final results', t => {
  const f = sourceV1Fixture(t);
  for (let count = 0; count < 100; count++) {
    const input = f.prepareSource(); assert(input); assert.equal(input.scope.version, 'book-source-review-scope-v1');
    const submission = sourceSubmission(input); assert.equal(submission.version, 'book-source-review-v1');
    finishSource(f, f.beginSource(input), submission);
    if (input.scope.purpose === 'source-classify') break;
    assert(count < 99);
  }
  const current = f.assertOriginalHistory(); assert.equal(current.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  const legacy = structuredClone(current); legacy.schema = 27; omitBookCompletionTables(legacy);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(legacy)));
  const target = f.open(); target.restoreProjectBackup(seal(legacy), { mode: 'import' });
  assert.deepEqual(target.getBookSourceReviewProgress(f.project.id, f.run.id), f.store.getBookSourceReviewProgress(f.project.id, f.run.id));
  const restored = JSON.parse(target.exportProjectBackup(f.project.id)); assert.equal(restored.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  assert.equal(restored.rows.book_review_work_scopes.filter(row => row.stage === 'final-review' || row.purpose.startsWith('book-')).length, 0);
  assert.equal(restored.rows.book_review_requests.filter(row => JSON.parse(row.binding).version === 'book-review-request-v3').length, 0);
  assert.deepEqual(restored.rows.book_review_work_results, current.rows.book_review_work_results);
});

test('aggregate results and final needs-revision judgement round-trip through JSON, gzip and block archives', async t => {
  const f = aggregateFixture(t);
  for (let count = 0; count < 100; count++) {
    const input = f.prepareAggregate(); if (!input) break;
    finishAggregate(f, f.beginAggregate(input), aggregateSubmission(input, count === 0 ? {
      verdict: 'needs-revision', concerns: [{ title: '整体衔接需要修订', detail: '受控机制输出，保留整体判断直到新稿复评。', repair: 'revise', evidence: [] }],
    } : {})); assert(count < 99);
  }
  const progress = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id);
  assert(progress.finalResultId); assert.equal(progress.finalVerdict, 'needs-revision'); assert.equal(progress.gateAllowed, false);
  const serialized = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(serialized); assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  const selected = value => Object.fromEntries(BOOK_REVIEW_SYNTHESIS_TABLES.map(table => [table, value.rows[table]])), expected = selected(archive);
  const scratchDirectory = join(f.directory, 'aggregate-backup'); mkdirSync(scratchDirectory);
  const options = { scratchDirectory }, spool = join(f.directory, 'aggregate.jsonl'), gzip = join(f.directory, 'aggregate.gz'), block = join(f.directory, 'aggregate.novelbackup');
  const { schema, backupId, createdAt, projectId, archived } = archive;
  const writer = createBackupSpool(spool, { type: 'header', format: 'novelcreater-project-v2', schema, backupId, createdAt, projectId, archived, tables: Object.keys(archive.rows) });
  for (const [table, records] of Object.entries(archive.rows)) for (const row of records) writer.write(table, row);
  writer.finish(); await encodeBackupFile(spool, gzip); await f.store.exportProjectBackupFile(f.project.id, block, options);
  let header; await decodeBackupBlockFile(block, { onHeader: value => { header = value; } });
  assert.equal(header.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(header.tables.length, 128);
  const target = f.open(); target.restoreProjectBackup(serialized, { mode: 'import' });
  assert.deepEqual(selected(JSON.parse(target.exportProjectBackup(f.project.id))), expected);
  assert.deepEqual(target.getBookAggregateReviewProgress(f.project.id, f.run.id), progress);
  for (const path of [gzip, block]) {
    const restored = f.open(); await restored.inspectProjectBackupFile(path, options);
    await restored.restoreProjectBackupFile(path, { mode: 'import' }, options);
    assert.deepEqual(selected(JSON.parse(restored.exportProjectBackup(f.project.id))), expected);
    assert.deepEqual(restored.getBookAggregateReviewProgress(f.project.id, f.run.id), progress);
  }
  const downgraded = structuredClone(archive); downgraded.schema = 27; omitBookCompletionTables(downgraded);
  assert.throws(() => f.store.inspectProjectBackup(seal(downgraded)), code('INVALID_BACKUP'));
  const changed = structuredClone(archive), final = changed.rows.book_review_work_results.find(row => row.id === progress.finalResultId);
  final.payload = JSON.stringify({ ...JSON.parse(final.payload), verdict: 'complete' });
  final.hash = hashNarrativeValue(JSON.parse(final.payload));
  assert.throws(() => f.store.inspectProjectBackup(seal(changed)), code('INVALID_BACKUP'));
});

test('schema27 rejects a pending aggregate scope before any V3 request or result exists', t => {
  const f = aggregateFixture(t), input = f.prepareAggregate(), archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(archive.rows.book_review_requests.filter(row => JSON.parse(row.binding).version === 'book-review-request-v3').length, 0);
  assert.equal(archive.rows.book_review_work_results.filter(row => row.scope_id === input.scopeId).length, 0);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(archive)));
  archive.schema = 27; omitBookCompletionTables(archive); assert.throws(() => f.store.inspectProjectBackup(seal(archive)), code('INVALID_BACKUP'));
});

test('orphan V5 accounting alone requires schema28 and later raw never restores aggregate-adoption permission', t => {
  const f = aggregateFixture(t), before = f.store.exportProjectBackup(f.project.id), input = f.prepareAggregate(), submission = aggregateSubmission(input), started = f.beginAggregate(input);
  deliver(f, started); f.store.pauseBookReviewLease(f.lease, 'restore-before-aggregate');
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  const accountingOnly = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(accountingOnly.rows.book_review_requests.filter(row => row.id === started.request.id).length, 0);
  assert.equal(accountingOnly.rows.book_review_received_outputs.filter(row => row.request_id === started.request.id).length, 0);
  assert.equal(accountingOnly.rows.book_review_work_scopes.filter(row => row.id === input.scopeId).length, 0);
  assert.equal(JSON.parse(accountingOnly.rows.billing_requests.find(row => row.request_id === started.request.id).snapshot).version, 'billing-request-v5');
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(accountingOnly)));
  const target = f.open(); target.restoreProjectBackup(seal(accountingOnly), { mode: 'import' });
  assert.equal(target.getBillingRequest(started.request.id).subject.scopePurpose, input.scope.purpose);
  accountingOnly.schema = 27; omitBookCompletionTables(accountingOnly); assert.throws(() => f.store.inspectProjectBackup(seal(accountingOnly)), code('INVALID_BACKUP'));

  f.store.recordReceivedBookReviewOutput(started.ticket, rawAggregate(submission));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(archive)));
  const restored = f.open(); restored.restoreProjectBackup(seal(archive), { mode: 'import' });
  assert.deepEqual(restored.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, rawAggregate(submission));
  assert.equal(restored.getBillingRequest(started.request.id).subject.scopePurpose, input.scope.purpose);
  assert.throws(() => restored.saveBookAggregateReview(f.lease, started.request.id, submission), code('BOOK_REVIEW_LEASE_LOST'));
  archive.schema = 27; omitBookCompletionTables(archive); assert.throws(() => f.store.inspectProjectBackup(seal(archive)), code('INVALID_BACKUP'));
});
