import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { intentStoreFixture, intentSubmission } from './helpers/book-intent-store-fixture.mjs';

const limits = usage => ({ compressedBytes: usage.frameBytes, expandedBytes: usage.logicalBytes, totalRows: usage.rows,
  stagePages: usage.stagePages, recordBytes: usage.maxRecordBytes, tableRows: Math.max(...Object.values(usage.tableRows)) });
const usage = f => f.store.getProjectCapacityUsage(f.project.id);
function reopen(f, capacityLimits) { f.store.close(); f.store = f.open({ capacityLimits }); }
function inspect(f, run) { const db = new DatabaseSync(f.filename, { readOnly: true }); try { return run(db); } finally { db.close(); } }
const controls = f => inspect(f, db => db.prepare('SELECT scope_id,owner_token,owner_fence FROM capacity_book_intent_controls WHERE project_id=? ORDER BY scope_id').all(f.project.id));
const counts = f => inspect(f, db => Object.fromEntries(['book_intent_scopes', 'book_intent_results', 'model_requests', 'billing_requests', 'received_model_submissions', 'events']
  .map(table => [table, Number(db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE project_id=?`).get(f.project.id).n)])));
function resume(f) { f.store.resumeJob(f.project.id, f.child.id); f.lease = f.store.claimJob(f.project.id, f.child.id); }
function onlyIntentResult(cost) {
  assert.equal(cost.tableRows.book_intent_results, 1); assert.equal(cost.tableRows.events, 1);
  assert.equal(cost.tableRows.model_requests ?? 0, 0); assert.equal(cost.tableRows.billing_requests ?? 0, 0);
}

test('intent preparation rejects insufficient result capacity atomically before any paid request', async t => {
  const f = await intentStoreFixture(t);
  f.store.pauseJob(f.project.id, f.child.id); resume(f);
  assert.equal(usage(f).intentReserved.rows, 0); const before = usage(f), original = counts(f);
  assert.equal(original.model_requests, 0);
  reopen(f, limits(before.usage));
  assert.throws(() => f.store.prepareBookIntent(f.lease), { code: 'PROJECT_CAPACITY_EXCEEDED' });
  assert.deepEqual(counts(f), original); assert.deepEqual(usage(f).usage, before.usage); assert.deepEqual(controls(f), []);
  assert.throws(() => f.begin(), { code: 'CAPACITY_RESERVATION_NOT_FOUND' }); assert.deepEqual(counts(f), original);
  reopen(f); f.context = f.store.prepareBookIntent(f.lease); onlyIntentResult(usage(f).intentReserved);
  assert.equal(f.begin().phase, 'intent');
});

test('intent result reservation survives paid raw, both closes and reopen then permits adoption at exact capacity', async t => {
  const f = await intentStoreFixture(t), prepared = usage(f).intentReserved, owner = controls(f);
  onlyIntentResult(prepared); assert.equal(owner.length, 1);
  const request = f.begin(), admitted = usage(f); assert.deepEqual(admitted.intentReserved, prepared);
  reopen(f, limits(admitted.usage));
  const submission = intentSubmission(f.context); submission.reason = '雨𠮷'.repeat(1000);
  f.receive(request, submission);
  assert.deepEqual(usage(f).intentReserved, prepared); assert.deepEqual(controls(f), owner);
  const settled = usage(f); assert.equal(settled.reserved.rows, 0);
  reopen(f, limits(settled.usage)); assert.deepEqual(usage(f).intentReserved, prepared);
  const done = f.store.submitBookIntent(f.lease, f.context.intent.scopeId, submission);
  assert.equal(done.status, 'completed'); assert.equal(done.phase, 'done');
  assert.equal(usage(f).intentReserved.rows, 0); assert.deepEqual(controls(f), []);
  assert.deepEqual(f.store.getBookIntentResult(f.project.id, f.child.id).submission, submission);
  for (const key of ['frameBytes', 'logicalBytes', 'rows', 'stagePages']) assert(usage(f).usage[key] <= settled.usage[key], key);
  assert.equal(f.refresh().usage.totalRequests, 1);
});

test('pausing removes only intent adoption allowance while paid late raw remains and a new owner must reserve again', async t => {
  const f = await intentStoreFixture(t), oldLease = f.lease, request = f.begin(), before = usage(f), submission = intentSubmission(f.context);
  reopen(f, limits(before.usage)); f.store.pauseJob(f.project.id, f.child.id);
  assert.equal(usage(f).intentReserved.rows, 0); assert.deepEqual(controls(f), []); assert(usage(f).reserved.rows > 0);
  f.receive(request, submission); assert.equal(usage(f).reserved.rows, 0);
  assert.throws(() => f.store.submitBookIntent(oldLease, f.context.intent.scopeId, submission), { code: 'LEASE_LOST' });
  reopen(f); resume(f); assert.notEqual(f.lease.token, oldLease.token); assert(f.lease.fence > oldLease.fence);
  assert.throws(() => f.begin(), { code: 'CAPACITY_RESERVATION_NOT_FOUND' });
  f.context = f.store.prepareBookIntent(f.lease); onlyIntentResult(usage(f).intentReserved);
  assert.equal(controls(f)[0].owner_token, f.lease.token);
  assert.throws(() => f.store.submitBookIntent(f.lease, f.context.intent.scopeId, submission), { code: 'BOOK_INTENT_RAW_REQUIRED' });
  f.finish(); assert.equal(f.refresh().usage.totalRequests, 2); assert.equal(usage(f).intentReserved.rows, 0);
  assert.equal(f.store.listReceivedModelSubmissions(f.project.id).total, 2);
});

test('an unavailable intent consumes its prepaid result slot and a later attempt needs a distinct scope reservation', async t => {
  const f = await intentStoreFixture(t), firstScope = f.context.intent.scopeId, request = f.begin(), reserved = usage(f);
  reopen(f, limits(reserved.usage)); const submission = f.receive(request, intentSubmission(f.context, 'unavailable'));
  const blocked = f.store.submitBookIntent(f.lease, firstScope, submission);
  assert.equal(blocked.status, 'blocked'); assert.equal(blocked.phase, 'intent'); assert.equal(usage(f).intentReserved.rows, 0);
  const result = f.store.getBookIntentResult(f.project.id, f.child.id); assert.equal(result.submission.action, 'unavailable');
  reopen(f); resume(f); const before = usage(f), original = counts(f); reopen(f, limits(before.usage));
  assert.throws(() => f.store.prepareBookIntent(f.lease), { code: 'PROJECT_CAPACITY_EXCEEDED' }); assert.deepEqual(counts(f), original);
  reopen(f); f.context = f.store.prepareBookIntent(f.lease);
  assert.notEqual(f.context.intent.scopeId, firstScope); assert.equal(f.context.intent.previous.id, result.id); onlyIntentResult(usage(f).intentReserved);
  f.finish(); assert.equal(f.refresh().usage.totalRequests, 2); assert.equal(counts(f).book_intent_results, 2);
});
