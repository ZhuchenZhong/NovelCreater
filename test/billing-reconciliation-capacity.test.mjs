import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NovelStore } from '../dist/core/store.js';

const metadata = { connectionId: 'fixture', modelId: 'fiction/model', protocol: 'openai-completions',
  billing: { source: 'openrouter', mode: 'api', displayName: '账单核对', revision: 3 } };
const outcome = { status: 'failed', errorCode: 'NETWORK', usage: { status: 'unknown' } };
const observed = (amount = '0.02') => ({ source: 'generation', generationId: 'gen-capacity', cost: { currency: 'USD', amount } });
function fixture(t) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'reconciliation-capacity-'));
  const filename = join(dir, 'novel.sqlite'), stores = [], databases = []; let now = 1000;
  const f = { filename, open(options = {}) { const s = new NovelStore(filename, { now: () => now, ...options }); stores.push(s); return s; },
    advance() { now += 100000000; }, db() { const db = new DatabaseSync(filename); databases.push(db); return db; } };
  f.store = f.open(); f.project = f.store.createProject({ title: '独立核对预约', genres: ['机制'], brief: '离线验证，不调用实际服务。' });
  f.job = f.store.createJob(f.project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' });
  f.store.setModelBudget(f.project.id, f.job.id, { maxRequests: 20, unknownUsagePolicy: 'allow-with-request-cap' }); f.lease = f.store.claimJob(f.project.id, f.job.id, 300000);
  f.request = f.store.beginModelRequest(f.lease, metadata);
  f.store.recordModelBillingObservation(f.lease, f.request.id, { source: 'response-header', generationId: 'gen-capacity' });
  f.channel = () => f.db().prepare('SELECT * FROM capacity_reconciliation_channels WHERE request_id=?').get(f.request.id);
  f.slots = () => f.db().prepare('SELECT observation_slots FROM capacity_model_channels WHERE request_id=?').get(f.request.id)?.observation_slots;
  f.begin = () => f.store.beginBillingReconciliation(f.request.id, 3);
  t.after(() => { for (const db of databases) if (db.isOpen) db.close(); for (const s of stores) s.close(); const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  return f;
}

test('reconciliation transfers one raw slot, has an unforgeable bound ticket, and atomically consumes its receipt', t => {
  const f = fixture(t), before = f.store.getProjectCapacityReservations(f.project.id), ticket = f.begin(), raw = f.channel();
  assert.match(ticket.token, /^[a-f0-9]{64}$/); assert.notEqual(raw.token_hash, ticket.token); assert.equal(raw.closed_at, null); assert.equal(raw.slot_from_model, 1);
  assert.equal(f.slots(), 126); assert.equal(JSON.parse(raw.cost).rows, 1);
  assert.deepEqual(f.store.getProjectCapacityReservations(f.project.id).cost, before.cost, 'borrowing cannot free bytes that returning the slot would need');
  for (const forged of [{ ...ticket, token: 'a'.repeat(64) }, { ...ticket, generationId: 'gen-other' }, { ...ticket, connectionRevision: 4 }, { ...ticket, projectId: 'another' }])
    assert.throws(() => f.store.finishBillingReconciliation(forged, observed()), { code: 'BILLING_RECONCILIATION_OWNER' });
  assert.throws(() => f.begin(), { code: 'BILLING_RECONCILIATION_BUSY' });
  assert.throws(() => f.store.finishBillingReconciliation(ticket, { ...observed(), generationId: 'gen-other' }), { code: 'BILLING_GENERATION_MISMATCH' });
  const bill = f.store.finishBillingReconciliation(ticket, observed()); assert.equal(bill.observationCount, 2); assert.equal(bill.cost.amount, '0.02');
  assert.equal(bill.outcome, null); assert.equal(bill.finishedAt, null); assert.equal(f.slots(), 126); assert.equal(JSON.parse(f.channel().cost).rows, 0);
  assert.deepEqual(f.store.finishBillingReconciliation(ticket, observed()), bill);
  assert.throws(() => f.store.finishBillingReconciliation(ticket, observed('0.03')), { code: 'BILLING_RECONCILIATION_CLOSED' });
  f.store.closeBillingReconciliation(ticket); assert.equal(f.slots(), 126);
});

test('reconciliation rejects source, revision and ambiguous generation before reserving', t => {
  const f = fixture(t), before = f.store.getProjectCapacityReservations(f.project.id);
  assert.throws(() => f.store.beginBillingReconciliation(f.request.id, 4), { code: 'BILLING_RECONCILIATION_UNAVAILABLE' });
  assert.deepEqual(f.store.getProjectCapacityReservations(f.project.id), before); assert.equal(f.channel(), undefined);
  f.store.recordModelBillingObservation(f.lease, f.request.id, { source: 'response-header', generationId: 'gen-contradiction' });
  assert.throws(() => f.begin(), { code: 'BILLING_RECONCILIATION_UNAVAILABLE' });
  const other = f.store.beginModelRequest(f.lease, { ...metadata, billing: { ...metadata.billing, source: 'custom-api' } });
  assert.throws(() => f.store.beginBillingReconciliation(other.id, 3), { code: 'BILLING_RECONCILIATION_UNAVAILABLE' });
});

test('raw receipts cannot steal the final reserved slot and synchronous reconciliation cannot bypass its owner', t => {
  const f = fixture(t);
  for (let i = 0; i < 126; i++) f.store.recordModelBillingObservation(f.lease, f.request.id, { source: 'response-usage', actualModel: `model-${i}` });
  const ticket = f.begin(); assert.equal(f.slots(), 0);
  assert.throws(() => f.store.recordModelBillingObservation(f.lease, f.request.id, { source: 'response-usage', actualModel: 'overflow' }), { code: 'BILLING_OBSERVATION_LIMIT' });
  assert.throws(() => f.store.reconcileBillingObservation(f.request.id, observed()), { code: 'BILLING_RECONCILIATION_BUSY' });
  assert.equal(f.store.getBillingRequest(f.request.id).observationCount, 127);
  assert.equal(f.store.finishBillingReconciliation(ticket, observed()).observationCount, 128);
  assert.throws(() => f.begin(), { code: 'BILLING_OBSERVATION_LIMIT' });
});

test('legacy untracked raw receipts also preserve the last active reconciliation slot', t => {
  const f = fixture(t); f.db().prepare('DELETE FROM capacity_model_channels WHERE request_id=?').run(f.request.id);
  for (let i = 0; i < 126; i++) f.store.recordModelBillingObservation(f.lease, f.request.id, { source: 'response-usage', actualModel: `legacy-${i}` });
  const ticket = f.begin(); assert.equal(f.channel().slot_from_model, 0);
  assert.throws(() => f.store.recordModelBillingObservation(f.lease, f.request.id, { source: 'response-usage', actualModel: 'legacy-overflow' }), { code: 'BILLING_OBSERVATION_LIMIT' });
  assert.equal(f.store.finishBillingReconciliation(ticket, observed()).observationCount, 128);
});

test('duplicates and joined failures return only the borrowed slot; accounting close never reopens', t => {
  const f = fixture(t), a = f.begin(); f.store.closeBillingReconciliation(a); f.store.closeBillingReconciliation(a); assert.equal(f.slots(), 127);
  assert.throws(() => f.store.finishBillingReconciliation(a, observed()), { code: 'BILLING_RECONCILIATION_CLOSED' });
  const b = f.begin(); f.store.finishBillingReconciliation(b, observed()); assert.equal(f.slots(), 126);
  const c = f.begin(); assert.equal(f.slots(), 125); f.store.finishBillingReconciliation(c, observed()); assert.equal(f.slots(), 126);
  const d = f.begin(); f.store.finishModelRequest(f.lease, f.request.id, outcome); f.store.closeModelRequestAccounting(f.lease, f.request.id);
  f.store.closeBillingReconciliation(d); assert.equal(f.slots(), 0); assert.equal(f.store.getProjectCapacityReservations(f.project.id).cost.rows, 0);
});

test('crash/reopen and old profile retain capability, with no time-based reclaim and no original-outcome changes', t => {
  const f = fixture(t); f.store.finishModelRequest(f.lease, f.request.id, outcome); f.store.closeModelRequestAccounting(f.lease, f.request.id);
  const before = f.store.getBillingRequest(f.request.id), ticket = f.begin(), reserved = f.store.getProjectCapacityReservations(f.project.id);
  assert.equal(reserved.cost.rows, 1); f.store.close(); f.advance();
  f.db().exec("UPDATE capacity_reconciliation_channels SET profile='old-profile',cost='{}'"); f.store = f.open();
  assert.notEqual(f.channel().profile, 'old-profile'); assert.equal(f.channel().closed_at, null);
  assert.throws(() => f.begin(), { code: 'BILLING_RECONCILIATION_BUSY' });
  const after = f.store.finishBillingReconciliation(ticket, observed()); assert.deepEqual(after.outcome, before.outcome); assert.equal(after.finishedAt, before.finishedAt);
  assert.equal(f.store.getProjectCapacityReservations(f.project.id).cost.rows, 0);
});

test('receipt insertion failure keeps both the durable reservation and raw slot unchanged', t => {
  const f = fixture(t), ticket = f.begin(), reserved = f.store.getProjectCapacityReservations(f.project.id), db = f.db();
  db.exec("CREATE TRIGGER fixture_fail_reconcile BEFORE INSERT ON billing_observations BEGIN SELECT RAISE(ABORT,'fixture receipt failure'); END");
  assert.throws(() => f.store.finishBillingReconciliation(ticket, observed()), /fixture receipt failure/);
  assert.equal(f.channel().closed_at, null); assert.equal(f.slots(), 126); assert.deepEqual(f.store.getProjectCapacityReservations(f.project.id), reserved);
  assert.equal(f.store.getBillingRequest(f.request.id).observationCount, 1);
  db.exec('DROP TRIGGER fixture_fail_reconcile'); assert.equal(f.store.finishBillingReconciliation(ticket, observed()).observationCount, 2);
});

test('an additional raw generation after I/O starts does not discard the bound complete receipt', t => {
  const f = fixture(t), ticket = f.begin();
  f.store.recordModelBillingObservation(f.lease, f.request.id, { source: 'response-header', generationId: 'gen-later' });
  const bill = f.store.finishBillingReconciliation(ticket, observed()); assert.equal(bill.observationCount, 3); assert.equal(bill.cost.status, 'conflict');
  assert.equal(bill.observations.find(o => o.source === 'generation').generationId, 'gen-capacity'); assert.notEqual(f.channel().closed_at, null);
});

test('two store instances compete for exactly one durable reconciliation owner', t => {
  const f = fixture(t), second = f.open(), first = f.begin();
  assert.throws(() => second.beginBillingReconciliation(f.request.id, 3), { code: 'BILLING_RECONCILIATION_BUSY' });
  second.closeBillingReconciliation(first); const next = second.beginBillingReconciliation(f.request.id, 3); assert.notEqual(next.token, first.token);
  assert.throws(() => f.store.finishBillingReconciliation(first, observed()), { code: 'BILLING_RECONCILIATION_OWNER' });
  assert.equal(f.store.finishBillingReconciliation(next, observed()).observationCount, 2);
});
