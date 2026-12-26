import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { decodeBackupBlockFile } from '../dist/backup/block-codec.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { code, metadata, outcome, fixture, leaf, rawFor, deliver, seal } from './helpers/book-review-execution-fixture.mjs';

const limits = u => ({ compressedBytes: u.frameBytes, expandedBytes: u.logicalBytes, totalRows: u.rows, stagePages: u.stagePages,
  recordBytes: u.maxRecordBytes, tableRows: Math.max(...Object.values(u.tableRows)) });
function inspect(f, run) { const db = new DatabaseSync(f.filename); try { return run(db); } finally { db.close(); } }
const channel = (f, id) => inspect(f, db => db.prepare('SELECT * FROM capacity_book_review_channels WHERE request_id=?').get(id));
const material = { filename: 'extra.txt', title: '挤占测试', sourceNote: '', format: 'txt', encoding: 'utf-8', purpose: 'research',
  selected: false, hidden: false, rawBase64: Buffer.from('新资料不能占用已经发出的请求回包空间。').toString('base64') };

test('book paid request admission is atomic and ordinary material cannot consume the reserved terminal output', t => {
  const f = fixture(t, undefined, true), read = f.read(f.units[0]), before = f.usage(); f.tight(limits(before.usage));
  assert.throws(() => f.store.beginBookReviewRequest(f.lease, { readId: read.receipt.id, metadata }), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.equal(f.store.listBillingRequests().summary.totalRequests, 0);
  inspect(f, db => { for (const table of ['book_review_requests', 'book_review_request_authorities', 'capacity_book_review_channels']) assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0); });
  assert.deepEqual(f.usage().usage, before.usage);
  f.tight(undefined); const started = f.store.beginBookReviewRequest(f.lease, { readId: read.receipt.id, metadata }), reserved = f.usage();
  assert(reserved.bookReviewReserved.rows > before.bookReviewReserved.rows); f.tight(limits(reserved.usage));
  assert.throws(() => f.store.saveMaterial(f.project.id, material), code('PROJECT_CAPACITY_EXCEEDED'));
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, rawFor(leaf(started.request)));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.saveBookReviewAssessment(f.lease, started.request.id, leaf(started.request));
  f.store.closeBookReviewRequest(started.ticket); f.store.pauseBookReviewLease(f.lease, 'done'); assert.equal(f.usage().bookReviewReserved.rows, 0);
  for (const key of ['frameBytes', 'logicalBytes', 'rows', 'stagePages']) assert(f.usage().usage[key] <= reserved.usage[key], key);
});

test('accounting close keeps the exact successful assessment slot until admission, then releases it', t => {
  const f = fixture(t, undefined, true), started = f.begin(f.units[0]); f.tight(limits(f.usage().usage)); deliver(f, started);
  f.store.recordReceivedBookReviewOutput(started.ticket, rawFor(leaf(started.request))); f.store.settleBookReviewRequest(started.ticket, outcome);
  f.store.closeBookReviewRequest(started.ticket); const closed = channel(f, started.request.id), reserve = JSON.parse(closed.cost);
  assert.notEqual(closed.closed_at, null); assert.equal(reserve.rows, 1); assert(reserve.logicalBytes >= 200000);
  f.store.pauseBookReviewLease(f.lease, 'paid-before-adoption'); assert.deepEqual(JSON.parse(channel(f, started.request.id).cost), reserve);
  f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  assert.deepEqual(JSON.parse(channel(f, started.request.id).cost), reserve);
  const recovered = f.store.getBookReviewRecoverableResult(f.lease, { unitId: f.units[0].id }); assert.equal(recovered.requestId, started.request.id);
  assert.throws(() => f.store.saveBookReviewAssessment(f.lease, recovered.requestId, recovered.submission), code('BOOK_REVIEW_LEASE_LOST'));
  f.store.adoptRecoveredBookReviewResult(f.lease, { unitId: f.units[0].id }); assert.equal(JSON.parse(channel(f, started.request.id).cost).rows, 0);
});

test('pause fences only adoption while complete late raw and all billing observations remain reserved', t => {
  const f = fixture(t, undefined, true), started = f.begin(f.units[0]), before = f.usage(); f.tight(limits(before.usage));
  const original = JSON.parse(channel(f, started.request.id).cost), raw = { protocol: 'openai-completions', terminal: 'stop', text: '\u0001'.repeat(8100), toolCalls: [] };
  f.store.pauseBookReviewLease(f.lease, 'cancel transport'); const paused = JSON.parse(channel(f, started.request.id).cost);
  assert.equal(paused.rows, original.rows); assert(paused.rows >= 130);
  f.store.recordReceivedBookReviewOutput(started.ticket, raw);
  for (let i = 0; i < 128; i++) f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', actualModel: `模型${i}`, usage: outcome.usage });
  assert.equal(f.store.getBillingRequest(started.request.id).observationCount, 128);
  assert.throws(() => f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', actualModel: 'one-too-many', usage: outcome.usage }), code('BILLING_OBSERVATION_LIMIT'));
  f.store.settleBookReviewRequest(started.ticket, { status: 'cancelled', usage: outcome.usage, errorCode: 'CANCELLED' }); f.store.closeBookReviewRequest(started.ticket);
  assert.equal(f.usage().bookReviewReserved.rows, 0); assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, raw);
});

test('OpenRouter reconciliation transfers one book observation slot and failure returns it without spending raw capacity', t => {
  const f = fixture(t, undefined, true), started = f.begin(f.units[0]); f.store.observeBookReviewRequest(started.ticket, { source: 'response-header', generationId: 'gen-book-test' });
  assert.equal(channel(f, started.request.id).observation_slots, 127); f.tight(limits(f.usage().usage));
  const ticket = f.store.beginBillingReconciliation(started.request.id, 1); assert.equal(channel(f, started.request.id).observation_slots, 126);
  assert.equal(inspect(f, db => db.prepare('SELECT slot_from_model FROM capacity_reconciliation_channels WHERE request_id=?').get(started.request.id).slot_from_model), 1);
  assert.throws(() => f.store.finishBillingReconciliation(ticket, { source: 'generation', generationId: 'gen-another', cost: { currency: 'USD', amount: '0.01' } }), code('BILLING_GENERATION_MISMATCH'));
  assert.equal(channel(f, started.request.id).observation_slots, 126); f.store.closeBillingReconciliation(ticket); assert.equal(channel(f, started.request.id).observation_slots, 127);
  const second = f.store.beginBillingReconciliation(started.request.id, 1); f.store.finishBillingReconciliation(second, { source: 'generation', generationId: 'gen-book-test', cost: { currency: 'USD', amount: '0.0002' }, usage: outcome.usage });
  assert.equal(channel(f, started.request.id).observation_slots, 126); assert.equal(f.store.getBillingRequest(started.request.id).cost.amount, '0.0002');
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, rawFor(leaf(started.request))); f.store.settleBookReviewRequest(started.ticket, outcome);
  f.store.closeBookReviewRequest(started.ticket); f.store.saveBookReviewAssessment(f.lease, started.request.id, leaf(started.request));
});

test('retained orphan raw survives schema24 block roundtrip and immutable replacement conflicts rollback', async t => {
  const f = fixture(t, undefined, true), before = f.store.exportProjectBackup(f.project.id), started = f.begin(f.units[0]); deliver(f, started);
  const raw = rawFor(leaf(started.request)); f.store.recordReceivedBookReviewOutput(started.ticket, raw); f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  f.store.pauseBookReviewLease(f.lease, 'restore'); f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  assert.throws(() => f.store.getBookReviewRequest(f.project.id, started.request.id), code('BOOK_REVIEW_REQUEST_NOT_FOUND'));
  const options = { scratchDirectory: join(f.directory, 'scratch') }; mkdirSync(options.scratchDirectory); const path = join(f.directory, 'review.novelbackup');
  await f.store.exportProjectBackupFile(f.project.id, path, options); let header; await decodeBackupBlockFile(path, { onHeader: value => { header = value; } }); assert.equal(header.schema, 57);
  const target = f.open(); await target.restoreProjectBackupFile(path, { mode: 'import' }, options); assert.deepEqual(target.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, raw);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), changed = structuredClone(archive), row = changed.rows.book_review_received_outputs[0];
  const altered = JSON.parse(row.payload); altered.text = 'another terminal body'; row.payload = JSON.stringify(altered); row.payload_hash = hashNarrativeValue(altered); row.code_points = [...row.payload].length; row.bytes = Buffer.byteLength(row.payload);
  assert.throws(() => f.store.restoreProjectBackup(seal(changed), { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint }));
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, raw);
});
