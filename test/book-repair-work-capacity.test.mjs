import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createWorkFixture, workSubmission } from './helpers/book-repair-work-fixture.mjs';
import { outcome, metadata } from './helpers/book-review-execution-fixture.mjs';
import { buildBookRepairWorkPacket } from '../dist/agent/book-repair-work-wire.js';

const reserved = f => f.store.getProjectCapacityUsage(f.project.id).repairWorkReserved;
const rows = (cost, table) => cost.tableRows[table] ?? 0;
const rawFor = submission => ({ protocol: 'openai-completions', terminal: 'tool_calls', text: '',
  toolCalls: [{ id: 'capacity-work-call', name: 'submit_book_repair_work', arguments: JSON.stringify(submission) }] });
function delivery(f, id) {
  const packet = buildBookRepairWorkPacket(f.input);
  f.store.recordBookRepairWorkDelivery(f.lease, id, { protocol: 'openai-completions',
    body: JSON.stringify({ messages: [{ role: 'user', content: packet.text }] }) });
}
function read(f, sql, ...values) {
  const db = new DatabaseSync(f.filename, { readOnly: true });
  try { return db.prepare(sql).get(...values); } finally { db.close(); }
}

test('actual repair page independently prepays near-limit raw, delivery and adoption; closed billing does not release the adopted-result slot', { timeout: 120000 }, async t => {
  const f = await createWorkFixture(t), submission = workSubmission(f.input), raw = rawFor(submission);
  raw.text = '𠮷'.repeat(200000 - [...JSON.stringify(raw)].length);
  assert.equal([...JSON.stringify(raw)].length, 200000);
  assert(Buffer.byteLength(JSON.stringify(raw)) > 790000);
  const id = f.store.beginBookRepairWorkRequest(f.lease, { scopeId: f.input.scopeId, metadata: f.workMetadata }).id;
  const before = reserved(f);
  for (const table of ['book_repair_work_received_outputs', 'book_repair_work_deliveries', 'book_repair_work_results'])
    assert.equal(rows(before, table), 1, table);
  const admitted = f.store.getProjectCapacityUsage(f.project.id).usage;
  // Reopen with all six dimensions tightened to the actual admitted envelope.
  // The same real lease/request continues; no capacity/cache rows are edited.
  f.tight({ compressedBytes: admitted.frameBytes, expandedBytes: admitted.logicalBytes,
    recordBytes: admitted.maxRecordBytes, totalRows: admitted.rows, stagePages: admitted.stagePages,
    tableRows: Math.max(...Object.values(admitted.tableRows)) });
  delivery(f, id); assert.equal(rows(reserved(f), 'book_repair_work_deliveries'), 0);
  f.store.recordBookRepairWorkRaw(f.lease, id, raw);
  assert.equal(rows(reserved(f), 'book_repair_work_received_outputs'), 0);
  f.store.finishModelRequest(f.lease, id, outcome);
  f.store.closeModelRequestAccounting(f.lease, id); f.store.closeBookRepairWorkOutput(f.lease, id);
  assert.equal(reserved(f).rows, 1); assert.equal(rows(reserved(f), 'book_repair_work_results'), 1);
  const saved = f.store.saveBookRepairWork(f.lease, id, submission);
  assert.equal(saved.requestId, id); assert.equal(reserved(f).rows, 0);
  assert.equal(f.store.getBookRepairWorkProgress(f.project.id, f.pass.id).adoptedWorkCount, 1);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const original = archive.rows.book_repair_work_received_outputs.find(row => row.request_id === id);
  assert.deepEqual(JSON.parse(original.payload), raw); assert.equal(original.code_points, 200000);
  assert(archive.rows.book_repair_work_deliveries.some(row => row.request_id === id));
  assert(archive.rows.book_repair_work_results.some(row => row.request_id === id));
  const after = f.store.getProjectCapacityUsage(f.project.id).usage;
  for (const key of ['frameBytes', 'logicalBytes', 'rows', 'stagePages', 'maxRecordBytes']) assert(after[key] <= admitted[key], key);
  t.diagnostic(JSON.stringify({ actualRawCodePoints: original.code_points, actualRawBytes: original.bytes,
    closedBeforeAdoption: true, actualResultId: saved.id, sixDimensionsTightened: true }));
});

test('restoring before a live repair request transfers billing reservations and retains its late paid raw without restoring adoption authority', { timeout: 120000 }, async t => {
  const f = await createWorkFixture(t), before = f.store.exportProjectBackup(f.project.id), submission = workSubmission(f.input), raw = rawFor(submission);
  const id = f.store.beginBookRepairWorkRequest(f.lease, { scopeId: f.input.scopeId,
    metadata: { ...f.workMetadata, billing: { ...metadata.billing, activity: { operation: 'revise' } } } }).id;
  delivery(f, id);
  f.store.pauseJob(f.project.id, f.child.id, 'Restore while paid repair request is draining.');
  assert.equal(rows(reserved(f), 'book_repair_work_results'), 0);
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  assert.equal(read(f, 'SELECT COUNT(*) n FROM capacity_model_channels WHERE request_id=?', id).n, 0);
  assert.equal(read(f, 'SELECT COUNT(*) n FROM book_repair_work_request_authorities WHERE request_id=? AND closed_at IS NULL', id).n, 1);
  const transferred = reserved(f);
  assert.equal(rows(transferred, 'book_repair_work_received_outputs'), 1);
  assert.equal(rows(transferred, 'billing_observations'), 128);
  assert.equal(rows(transferred, 'book_repair_work_results'), 0);
  assert(transferred.logicalBytes > 0);
  f.store.recordBookRepairWorkRaw(f.lease, id, raw);
  assert.equal(rows(reserved(f), 'book_repair_work_received_outputs'), 0);
  f.store.recordModelBillingObservation(f.lease, id, { source: 'response-usage', usage: outcome.usage,
    cost: { currency: 'USD', amount: '0.0003' } });
  assert.equal(rows(reserved(f), 'billing_observations'), 127);
  f.store.finishModelRequest(f.lease, id, outcome);
  f.store.closeModelRequestAccounting(f.lease, id); f.store.closeBookRepairWorkOutput(f.lease, id);
  assert.equal(reserved(f).rows, 0);
  assert.equal(f.store.getBillingRequest(id).status, 'succeeded');
  assert.equal(f.store.getBillingRequest(id).cost.amount, '0.0003');
  assert.throws(() => f.store.saveBookRepairWork(f.lease, id, submission));
  const after = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(after);
  assert.equal(archive.rows.book_repair_work_requests.some(row => row.id === id), false);
  assert.equal(archive.rows.book_repair_work_results.some(row => row.request_id === id), false);
  assert.deepEqual(JSON.parse(archive.rows.book_repair_work_received_outputs.find(row => row.request_id === id).payload), raw);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(after));
  const imported = f.open(); imported.restoreProjectBackup(after, { mode: 'import' });
  assert.equal(imported.getBillingRequest(id).status, 'succeeded');
  assert.equal(imported.getProjectCapacityUsage(f.project.id).repairWorkReserved.rows, 0);
  assert.throws(() => imported.recordBookRepairWorkRaw(f.lease, id, raw));
  assert.equal(imported.getBookRepairWorkProgress(f.project.id, f.pass.id).adoptedWorkCount, 0);
  t.diagnostic(JSON.stringify({ retainedLateRequestId: id, displacedOrdinaryChannel: true,
    restoredExecutionAuthority: false, lateBillingObservations: 1 }));
});
