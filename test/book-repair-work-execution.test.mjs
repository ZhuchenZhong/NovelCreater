import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkFixture, receiveWork, runControlledWriter } from './helpers/book-repair-work-fixture.mjs';
import { seal, code, outcome } from './helpers/book-review-execution-fixture.mjs';

const tables = ['book_repair_work_passes', 'book_repair_work_scopes', 'book_repair_work_results',
  'book_repair_work_materializations', 'book_repair_work_requests', 'book_repair_work_deliveries', 'book_repair_work_received_outputs'];
const evidence = archive => Object.fromEntries(tables.map(table => [table, archive.rows[table]]));

test('repair replay expiry pauses its parent and bounded page work renews while yielding between requests', { timeout: 120000 }, async t => {
  const f = await createWorkFixture(t), prepare = f.store.prepareNextBookRepairWork.bind(f.store);
  let expire = true;
  f.store.prepareNextBookRepairWork = (...args) => {
    const input = prepare(...args);
    if (expire && input) { expire = false; f.now += 1001; }
    return input;
  };
  const settings = { leaseMs: 1000, heartbeatMs: 900, providerTimeoutMs: 10000 };
  const interrupted = await runControlledWriter(f, { workerOptions: settings });
  assert.equal(interrupted.result.status, 'paused'); assert.equal(interrupted.result.reason, 'worker-lease-expired');
  assert.equal(interrupted.sent.length, 0, 'no request is sent after synchronous replay exhausted its lease');
  assert.equal(f.advance().status, 'paused'); assert.equal(f.refresh().reason, 'worker-lease-expired');
  f.store.resumeBookCompletion(f.project.id, f.completion.id);
  let entered = 0, serviced = 0;
  const resumed = await runControlledWriter(f, { workerOptions: settings, before() {
    assert.equal(serviced, entered, 'a page boundary must service the event loop, not only Promise microtasks');
    entered++; setImmediate(() => { serviced++; }); f.now += 600;
  } });
  assert.equal(resumed.result.status, 'completed', resumed.result.reason); assert(entered >= 4);
  assert.equal(new Set(resumed.sent.map(item => item.input.scopeId)).size, entered);
  assert.equal(f.store.getModelUsage(f.project.id, f.child.id).totalRequests, entered);
});

test('closed paid repair raw survives expiry before save and the next worker adopts it without another provider call', { timeout: 120000 }, async t => {
  const f = await createWorkFixture(t, { multiPage: false }), before = f.refresh().usage.totalRequests;
  const close = f.store.closeBookRepairWorkOutput.bind(f.store); let expire = true;
  f.store.closeBookRepairWorkOutput = (...args) => { close(...args); if (expire) { expire = false; f.now += 1001; } };
  const stopped = await runControlledWriter(f, { workerOptions: { leaseMs: 1000, heartbeatMs: 900, providerTimeoutMs: 10000 } });
  assert.equal(stopped.result.status, 'paused'); assert.equal(stopped.result.reason, 'worker-lease-expired'); assert.equal(stopped.sent.length, 1);
  assert.equal(f.advance().status, 'paused', 'the real parent observes its interrupted writer before it is resumed');
  const paid = stopped.sent[0], oldLease = f.lease;
  assert.equal(f.store.getBookRepairWorkProgress(f.project.id, f.pass.id).adoptedWorkCount, 0);
  assert.equal(f.store.getProjectCapacityUsage(f.project.id).repairWorkReserved.tableRows.book_repair_work_results, 1);
  assert.equal(f.store.getBillingRequest(paid.requestId).status, 'succeeded');
  const saved = f.store.exportProjectBackup(f.project.id), original = JSON.parse(saved);
  assert.equal(original.rows.book_repair_work_received_outputs.length, 1);

  // The same raw is historical data after import, not a portable recovery ticket.
  const imported = f.open(); imported.restoreProjectBackup(saved, { mode: 'import' });
  imported.configureRestoredJob(f.project.id, f.child.id, { expectedFence: imported.getJob(f.project.id, f.child.id).fence,
    connectionId: f.workMetadata.connectionId, mcpBindings: [] });
  imported.resumeBookCompletion(f.project.id, f.completion.id); imported.resumeJob(f.project.id, f.child.id);
  const importedLease = imported.claimJob(f.project.id, f.child.id);
  assert.throws(() => imported.getBookRepairWorkRecoverableResult(importedLease, paid.input.scopeId), code('BOOK_REPAIR_WORK_RECOVERY_UNAVAILABLE'));
  assert.throws(() => imported.beginBookRepairWorkRequest(importedLease, { scopeId: paid.input.scopeId, metadata: f.workMetadata }), code('BOOK_REPAIR_WORK_RECOVERY_UNAVAILABLE'));
  let attempted = 0;
  const blocked = await runControlledWriter({ ...f, store: imported }, { before() { attempted++; } });
  assert.equal(blocked.result.status, 'blocked'); assert.equal(blocked.result.reason, 'book-repair-work-recovery-unavailable');
  assert.equal(attempted, 0); assert.equal(blocked.sent.length, 0);
  assert.equal(imported.getModelUsage(f.project.id, f.child.id).totalRequests, 1);
  assert.equal(imported.getProjectCapacityUsage(f.project.id).repairWorkReserved.rows, 0);

  f.store.resumeBookCompletion(f.project.id, f.completion.id); f.store.resumeJob(f.project.id, f.child.id); f.lease = f.store.claimJob(f.project.id, f.child.id);
  assert.throws(() => f.store.heartbeat(oldLease), code('LEASE_LOST'));
  assert.deepEqual(f.store.getBookRepairWorkRecoverableResult(f.lease, paid.input.scopeId), { requestId: paid.requestId, submission: paid.submission });
  assert.throws(() => f.store.saveBookRepairWork(f.lease, paid.requestId, paid.submission), code('BOOK_REPAIR_WORK_LEASE_LOST'), 'ordinary save keeps the exact original fence rule');
  assert.throws(() => f.store.beginBookRepairWorkRequest(f.lease, { scopeId: paid.input.scopeId, metadata: f.workMetadata }), code('BOOK_REPAIR_WORK_ADOPTION_REQUIRED'));
  const resumed = await runControlledWriter(f);
  assert.equal(resumed.result.status, 'completed', resumed.result.reason); assert.equal(resumed.sent.length, 1);
  assert(resumed.sent.every(item => item.input.scope.stage === 'verify'));
  assert.equal(f.store.getModelUsage(f.project.id, f.child.id).totalRequests, 2); assert.equal(f.refresh().usage.totalRequests, before + 2);
  assert.equal(f.store.getProjectCapacityUsage(f.project.id).repairWorkReserved.rows, 0);
  const final = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert(final.rows.book_repair_work_results.some(row => row.request_id === paid.requestId));
  for (const table of ['book_repair_work_requests', 'book_repair_work_deliveries', 'book_repair_work_received_outputs'])
    assert.deepEqual(final.rows[table].find(row => (row.request_id ?? row.id) === paid.requestId), original.rows[table][0]);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(JSON.stringify(final)));
});

test('repair recovery requires closed accounting and output channels, and a revoked lease never adopts the retained raw', { timeout: 120000 }, async t => {
  const f = await createWorkFixture(t, { multiPage: false }), oldLease = f.lease, paid = receiveWork(f, f.input, { close: false });
  f.store.pauseJob(f.project.id, f.child.id, 'Stop after settlement but before closing retained channels.');
  f.store.resumeJob(f.project.id, f.child.id); f.lease = f.store.claimJob(f.project.id, f.child.id);
  assert.throws(() => f.store.getBookRepairWorkRecoverableResult(f.lease, f.input.scopeId), code('BOOK_REPAIR_WORK_RECOVERY_UNAVAILABLE'));
  f.store.closeModelRequestAccounting(oldLease, paid.requestId);
  assert.throws(() => f.store.getBookRepairWorkRecoverableResult(f.lease, f.input.scopeId), code('BOOK_REPAIR_WORK_RECOVERY_UNAVAILABLE'));
  f.store.closeBookRepairWorkOutput(oldLease, paid.requestId);
  assert.equal(f.store.getBookRepairWorkRecoverableResult(f.lease, f.input.scopeId).requestId, paid.requestId);
  assert.throws(() => f.store.adoptRecoveredBookRepairWork(oldLease, f.input.scopeId, paid.requestId), code('LEASE_LOST'));
  assert.throws(() => f.store.adoptRecoveredBookRepairWork(f.lease, f.input.scopeId, 'different-request'), code('BOOK_REPAIR_WORK_RECOVERY_UNAVAILABLE'));
  const result = f.store.adoptRecoveredBookRepairWork(f.lease, f.input.scopeId, paid.requestId);
  assert.equal(result.requestId, paid.requestId); assert.equal(f.store.getModelUsage(f.project.id, f.child.id).totalRequests, 1);
  assert.equal(f.store.getProjectCapacityUsage(f.project.id).repairWorkReserved.rows, 0);
});

test('adopted repair pages survive reopening and import into a nonempty event log, then resume without duplicate work', { timeout: 120000 }, async t => {
  const f = await createWorkFixture(t), paid = receiveWork(f, f.input);
  f.store.saveBookRepairWork(f.lease, paid.requestId, paid.submission);
  const next = f.store.prepareNextBookRepairWork(f.lease, f.pass.id); assert(next); assert.notEqual(next.scopeId, f.input.scopeId);
  f.store.pauseJob(f.project.id, f.child.id, 'Controlled stop after the first adopted page.');
  const saved = f.store.exportProjectBackup(f.project.id), before = JSON.parse(saved);
  assert.equal(before.rows.book_repair_work_results.length, 1);
  f.store.close(); f.store = f.open({ filename: f.filename });
  assert.equal(f.store.getBookRepairWorkProgress(f.project.id, f.pass.id).adoptedWorkCount, 1);
  assert.equal(f.store.getBookRepairWorkProgress(f.project.id, f.pass.id).pendingScopeId, next.scopeId);
  const target = f.open(), other = target.createProject({ title: '独立事件日志', genres: ['现实'], brief: '导入前已有其他项目事件。' });
  const unrelated = target.createJob(other.id, 1, { inceptionMode: 'legacy' }); target.claimJob(other.id, unrelated.id); target.pauseJob(other.id, unrelated.id);
  target.restoreProjectBackup(saved, { mode: 'import' });
  assert.deepEqual(evidence(JSON.parse(target.exportProjectBackup(f.project.id))), evidence(before));
  target.configureRestoredJob(f.project.id, f.child.id, { expectedFence: target.getJob(f.project.id, f.child.id).fence,
    connectionId: f.workMetadata.connectionId, mcpBindings: [] });
  target.resumeBookCompletion(f.project.id, f.completion.id);
  f.store = target;
  const { result, sent } = await runControlledWriter(f);
  assert.equal(result.status, 'completed', result.reason); assert.equal(result.revision.status, 'published');
  assert(!sent.some(item => item.input.scopeId === f.input.scopeId), 'an already adopted page must not be requested again');
  assert.equal(sent.filter(item => item.input.scope.stage === 'apply').length, 1);
  assert.equal(sent.filter(item => item.input.scope.stage === 'verify').length, 2);
  const final = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(final.rows.book_repair_work_results.length, 4);
  for (const table of ['book_repair_work_requests', 'book_repair_work_deliveries', 'book_repair_work_received_outputs'])
    assert.deepEqual(final.rows[table].find(row => (row.request_id ?? row.id) === paid.requestId), before.rows[table][0]);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(JSON.stringify(final)));
});

test('an accepted repair candidate cannot be restored with missing verification coverage or a forged independent paid binding', { timeout: 120000 }, async t => {
  const f = await createWorkFixture(t, { multiPage: false }), { result } = await runControlledWriter(f);
  assert.equal(result.status, 'completed', result.reason);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.doesNotThrow(() => f.store.inspectProjectBackup(JSON.stringify(archive)));
  const missing = structuredClone(archive), verify = missing.rows.book_repair_work_results.find(row => JSON.parse(row.payload).stage === 'verify'); assert(verify);
  missing.rows.book_repair_work_results = missing.rows.book_repair_work_results.filter(row => row.id !== verify.id);
  assert.throws(() => f.store.inspectProjectBackup(seal(missing)), code('INVALID_BACKUP'), 'paid responses alone cannot substitute for complete adopted verification');
  const forged = structuredClone(archive), row = forged.rows.book_repair_work_received_outputs[0], binding = JSON.parse(row.binding);
  binding.ownerFence += 1; row.binding = JSON.stringify(binding);
  assert.throws(() => f.store.inspectProjectBackup(seal(forged)), code('INVALID_BACKUP'), 'raw binding cannot override the independent billing-v7 commitment');
  const restored = f.open(); restored.restoreProjectBackup(JSON.stringify(archive), { mode: 'import' });
  assert.deepEqual(evidence(JSON.parse(restored.exportProjectBackup(f.project.id))), evidence(archive));
});

test('paid undelivered and malformed repair replies remain intact through backup without adoption authority', { timeout: 120000 }, async t => {
  const raw = { protocol: 'openai-completions', terminal: 'tool_calls', text: '',
    toolCalls: [{ id: 'malformed-paid-work', name: 'submit_book_repair_work', arguments: '{"documentPage":null,"version":"book-repair-work-v1",BROKEN' }] };
  for (const [name, options] of [['undelivered', { delivery: false }], ['malformed', { raw }]]) await t.test(name, async t => {
    const f = await createWorkFixture(t, { multiPage: false }), paid = receiveWork(f, f.input, options);
    assert.throws(() => f.store.saveBookRepairWork(f.lease, paid.requestId, paid.submission));
    assert.throws(() => f.store.beginBookRepairWorkRequest(f.lease, { scopeId: f.input.scopeId, metadata: f.workMetadata }), code('BOOK_REPAIR_WORK_RECOVERY_UNAVAILABLE'));
    f.store.pauseJob(f.project.id, f.child.id, 'Retain the paid invalid reply without implicit repurchase.');
    const saved = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(saved);
    assert.equal(archive.rows.book_repair_work_results.length, 0); assert.equal(archive.rows.book_repair_work_received_outputs.length, 1);
    assert.deepEqual(JSON.parse(archive.rows.book_repair_work_received_outputs[0].payload), paid.raw);
    assert.equal(f.store.getBillingRequest(paid.requestId).status, 'succeeded');
    assert.doesNotThrow(() => f.store.inspectProjectBackup(saved));
    const restored = f.open(); restored.restoreProjectBackup(saved, { mode: 'import' });
    assert.deepEqual(evidence(JSON.parse(restored.exportProjectBackup(f.project.id))), evidence(archive));
    restored.configureRestoredJob(f.project.id, f.child.id, { expectedFence: restored.getJob(f.project.id, f.child.id).fence,
      connectionId: f.workMetadata.connectionId, mcpBindings: [] });
    restored.resumeBookCompletion(f.project.id, f.completion.id);
    restored.resumeJob(f.project.id, f.child.id); const lease = restored.claimJob(f.project.id, f.child.id);
    assert.throws(() => restored.saveBookRepairWork(lease, paid.requestId, paid.submission));
    assert.throws(() => restored.getBookRepairWorkRecoverableResult(lease, f.input.scopeId), code('BOOK_REPAIR_WORK_RECOVERY_UNAVAILABLE'));
    assert.equal(restored.getBookRepairWorkProgress(f.project.id, f.pass.id).adoptedWorkCount, 0);
  });
});

test('known late V7 billing retains the interrupted model record and blocks implicit repurchase after restore', { timeout: 120000 }, async t => {
  const f = await createWorkFixture(t, { multiPage: false, budget: { maxRequests: 200, unknownUsagePolicy: 'stop' } });
  const childBefore = f.store.getModelUsage(f.project.id, f.child.id), parentBefore = f.refresh().usage;
  const oldLease = f.lease, pending = receiveWork(f, f.input, { settle: false });
  assert.equal(f.store.getBillingRequest(pending.requestId).status, 'pending');
  f.store.pauseJob(f.project.id, f.child.id, 'Controlled interruption with a retained pending V7 request.');
  const saved = f.store.exportProjectBackup(f.project.id), archived = JSON.parse(saved);
  assert.equal(archived.rows.model_requests.find(row => row.id === pending.requestId).outcome, null);
  assert(archived.rows.book_repair_work_requests.some(row => row.id === pending.requestId));
  f.store.restoreProjectBackup(saved, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  const interrupted = f.store.listModelRequests(f.project.id, f.child.id).find(row => row.id === pending.requestId);
  assert.deepEqual(interrupted.outcome, { status: 'failed', usage: { status: 'unknown' }, errorCode: 'PROVIDER_ERROR' });
  f.store.finishModelRequest(oldLease, pending.requestId, outcome);
  f.store.closeModelRequestAccounting(oldLease, pending.requestId); f.store.closeBookRepairWorkOutput(oldLease, pending.requestId);
  assert.equal(f.store.getBillingRequest(pending.requestId).status, 'succeeded');
  assert.deepEqual(f.store.getBillingRequest(pending.requestId).outcome, outcome);
  assert.deepEqual(f.store.listModelRequests(f.project.id, f.child.id).find(row => row.id === pending.requestId), interrupted,
    'late accounting must leave the historical execution interruption intact');
  f.store.configureRestoredJob(f.project.id, f.child.id, { expectedFence: f.store.getJob(f.project.id, f.child.id).fence,
    connectionId: f.workMetadata.connectionId, mcpBindings: [] });
  f.store.resumeBookCompletion(f.project.id, f.completion.id); f.store.resumeJob(f.project.id, f.child.id);
  f.lease = f.store.claimJob(f.project.id, f.child.id);
  assert.throws(() => f.store.saveBookRepairWork(f.lease, pending.requestId, pending.submission), code('BOOK_REPAIR_WORK_REQUEST_UNSETTLED'));
  const input = f.store.prepareNextBookRepairWork(f.lease, f.pass.id); assert.deepEqual(input, f.input);
  assert.throws(() => f.store.getBookRepairWorkRecoverableResult(f.lease, input.scopeId), code('BOOK_REPAIR_WORK_RECOVERY_UNAVAILABLE'));
  assert.throws(() => f.store.beginBookRepairWorkRequest(f.lease, { scopeId: input.scopeId, metadata: f.workMetadata }), code('BOOK_REPAIR_WORK_RECOVERY_UNAVAILABLE'));
  const childAfter = f.store.getModelUsage(f.project.id, f.child.id), parentAfter = f.refresh().usage;
  assert.equal(childAfter.totalRequests, childBefore.totalRequests + 1); assert.equal(childAfter.pendingRequests, 0); assert.equal(childAfter.unknownRequests, 0);
  assert.equal(childAfter.knownInputTokens, childBefore.knownInputTokens + outcome.usage.inputTokens);
  assert.equal(childAfter.knownOutputTokens, childBefore.knownOutputTokens + outcome.usage.outputTokens);
  assert.equal(parentAfter.totalRequests, parentBefore.totalRequests + 1);
  assert.equal(parentAfter.knownInputTokens, parentBefore.knownInputTokens + outcome.usage.inputTokens);
  assert.equal(f.store.getBookRepairWorkProgress(f.project.id, f.pass.id).adoptedWorkCount, 0);
  const final = JSON.parse(f.store.exportProjectBackup(f.project.id));
  for (const id of [pending.requestId]) {
    assert.equal(final.rows.billing_requests.filter(row => row.request_id === id).length, 1);
    assert.equal(final.rows.model_requests.filter(row => row.id === id).length, 1);
  }
  assert(!final.rows.book_repair_work_results.some(row => row.request_id === pending.requestId));
  assert.doesNotThrow(() => f.store.inspectProjectBackup(JSON.stringify(final)));
});
