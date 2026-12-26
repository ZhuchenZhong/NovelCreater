import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { decodeBackupBlockFile } from '../dist/backup/block-codec.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { code, metadata, outcome, fixture, deliver, seal } from './helpers/book-review-execution-fixture.mjs';

const limits = u => ({ compressedBytes: u.frameBytes, expandedBytes: u.logicalBytes, totalRows: u.rows,
  stagePages: u.stagePages, recordBytes: u.maxRecordBytes, tableRows: Math.max(...Object.values(u.tableRows)) });
function inspect(f, run) { const db = new DatabaseSync(f.filename); try { return run(db); } finally { db.close(); } }
const reserve = (f, id) => inspect(f, db => JSON.parse(db.prepare('SELECT cost FROM capacity_book_review_channels WHERE request_id=?').get(id).cost));
function prepare(f) {
  const read = f.read(f.units[0]), input = f.store.prepareBookReader(f.lease, read.receipt.id);
  return { read, input };
}
const search = input => ({ version: 'book-reader-action-v1', scopeId: input.scopeId, scopeHash: input.scopeHash,
  action: 'search', summary: '回查信件。', query: { query: '信' } });
const assess = input => ({ version: 'book-reader-action-v1', scopeId: input.scopeId, scopeHash: input.scopeHash,
  action: 'assess', assessment: { version: 'book-review-leaf-v1', unitId: input.scope.unitId, unitHash: input.scope.unitHash,
    view: 'reader-sequential', status: 'assessed', summary: '信件随人物登船。', findings: [], sourceAssessments: [] } });
function paid(f, started, command) {
  deliver(f, started);
  f.store.recordReceivedBookReviewOutput(started.ticket, { protocol: 'openai-completions', terminal: 'tool_calls', text: '',
    toolCalls: [{ id: 'reader-command', name: 'submit_book_reader', arguments: JSON.stringify(command) }] });
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
}

test('reader admission is atomic and closed accounting keeps both result and final assessment across recovery', t => {
  const f = fixture(t, undefined, true), { input } = prepare(f), before = f.usage();
  f.tight(limits(before.usage));
  assert.throws(() => f.store.beginBookReaderRequest(f.lease, { scopeId: input.scopeId, metadata }), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.equal(f.store.listBillingRequests().summary.totalRequests, 0);
  inspect(f, db => { for (const table of ['book_review_requests', 'book_review_request_authorities', 'capacity_book_review_channels'])
    assert.equal(db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n, 0); });
  f.tight(undefined);
  const started = f.store.beginBookReaderRequest(f.lease, { scopeId: input.scopeId, metadata }), admitted = f.usage();
  f.tight(limits(admitted.usage)); paid(f, started, assess(input));
  const held = reserve(f, started.request.id); assert.equal(held.rows, 2); assert(held.logicalBytes >= 400000);
  f.store.pauseBookReviewLease(f.lease, 'paid-reader-result'); assert.deepEqual(reserve(f, started.request.id), held);
  f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  assert.deepEqual(reserve(f, started.request.id), held);
  f.store.adoptRecoveredBookReviewResult(f.lease, { readerScopeId: input.scopeId });
  assert.equal(reserve(f, started.request.id).rows, 0);
  inspect(f, db => { assert.equal(db.prepare('SELECT COUNT(*) n FROM book_reader_results').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM book_review_assessments').get().n, 1); });
  for (const key of ['frameBytes', 'logicalBytes', 'rows', 'stagePages']) assert(f.usage().usage[key] <= admitted.usage[key], key);
});

test('search adoption does not spend paid reserve on a new scope; next host scope requires its own capacity', t => {
  const f = fixture(t, undefined, true), { read, input } = prepare(f);
  const started = f.store.beginBookReaderRequest(f.lease, { scopeId: input.scopeId, metadata }), admitted = f.usage();
  f.tight(limits(admitted.usage)); const command = search(input); paid(f, started, command);
  assert.equal(reserve(f, started.request.id).rows, 2);
  f.store.saveBookReaderResult(f.lease, started.request.id, command);
  assert.equal(reserve(f, started.request.id).rows, 0);
  inspect(f, db => { assert.equal(db.prepare('SELECT COUNT(*) n FROM book_reader_scopes').get().n, 1);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM book_review_assessments').get().n, 0); });
  const adopted = f.usage(); f.tight(limits(adopted.usage));
  assert.throws(() => f.store.prepareBookReader(f.lease, read.receipt.id), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.deepEqual(f.usage().usage, adopted.usage);
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw.toolCalls[0].arguments, JSON.stringify(command));
  f.tight(undefined); const next = f.store.prepareBookReader(f.lease, read.receipt.id);
  assert.equal(next.scope.round, 1); assert.equal(next.scope.recall.version, 'book-reader-evidence-search-v1');
  assert.equal(f.store.listBillingRequests().summary.totalRequests, 1);
});

test('archive52 block roundtrip preserves reader scopes and results; old formats reject portable and orphan v5 capability', async t => {
  const f = fixture(t, undefined, true), before = f.store.exportProjectBackup(f.project.id), { input } = prepare(f);
  const started = f.store.beginBookReaderRequest(f.lease, { scopeId: input.scopeId, metadata }), command = search(input);
  paid(f, started, command); f.store.saveBookReaderResult(f.lease, started.request.id, command);
  f.store.pauseBookReviewLease(f.lease, 'backup-reader');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.equal(archive.schema, 57);
  const options = { scratchDirectory: join(f.directory, 'scratch') }; mkdirSync(options.scratchDirectory);
  const path = join(f.directory, 'reader.novelbackup'); await f.store.exportProjectBackupFile(f.project.id, path, options);
  let header; await decodeBackupBlockFile(path, { onHeader: value => { header = value; } });
  assert.equal(header.schema, 57); assert(header.tables.includes('book_reader_scopes')); assert(header.tables.includes('book_reader_results'));
  const target = f.open(); await target.restoreProjectBackupFile(path, { mode: 'import' }, options);
  const imported = JSON.parse(target.exportProjectBackup(f.project.id));
  for (const table of ['book_reader_scopes', 'book_reader_results']) assert.deepEqual(imported.rows[table], archive.rows[table]);
  const old = structuredClone(archive); old.schema = 48;
  const { hash: oldHash, ...oldBody } = old;
  assert.throws(() => f.store.inspectProjectBackup(JSON.stringify({ ...oldBody, hash: hashNarrativeValue(oldBody) })), code('INVALID_BACKUP'));
  delete old.rows.book_reader_scopes; delete old.rows.book_reader_results;
  assert.throws(() => f.store.inspectProjectBackup(seal(old)), code('INVALID_BACKUP'));
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  const orphan = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(orphan.rows.book_review_requests.length, 0); assert.equal(orphan.rows.book_review_received_outputs.length, 1);
  assert.deepEqual(orphan.rows.book_reader_scopes, []); assert.deepEqual(orphan.rows.book_reader_results, []);
  f.store.inspectProjectBackup(JSON.stringify(orphan)); orphan.schema = 48;
  assert.throws(() => f.store.inspectProjectBackup(seal(orphan)), code('INVALID_BACKUP'));
});
