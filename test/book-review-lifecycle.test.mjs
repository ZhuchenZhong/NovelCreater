import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { BookReviewWorker } from '../dist/book-closure/worker.js';
import { BookReviewRunner } from '../dist/app/book-review-runner.js';
import { code, metadata, budget, fixture, leaf, rawFor, outcome, finish } from './helpers/book-review-execution-fixture.mjs';

function queued(f) {
  f.store.pauseBookReviewLease(f.lease, 'prepare-lifecycle-check');
  return f.store.resumeBookReviewTask(f.project.id, f.task.id);
}
const expected = task => ({ fence: task.fence, restorationGeneration: task.restorationGeneration });
const events = f => f.store.listBookReviewEvents(f.project.id, f.task.id, { limit: 100 });
const replace = (f, archive) => f.store.restoreProjectBackup(archive,
  { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });

test('claim compares the captured task epoch atomically and rejected preflight writes no event or lease', t => {
  const f = fixture(t), task = queued(f), before = events(f);
  for (const invalid of [
    { ...expected(task), fence: task.fence - 1 },
    { ...expected(task), restorationGeneration: task.restorationGeneration + 1 },
  ]) {
    assert.throws(() => f.store.claimBookReviewTask(f.project.id, f.task.id, 30000, invalid), code('BOOK_REVIEW_LEASE_LOST'));
    assert.deepEqual(f.store.getBookReviewTask(f.project.id, f.task.id), task);
    assert.deepEqual(events(f), before);
  }
  for (const invalid of [null, {}, { ...expected(task), fence: -1 }, { ...expected(task), fence: 1.5 }, { ...expected(task), extra: true }]) {
    assert.throws(() => f.store.claimBookReviewTask(f.project.id, f.task.id, 30000, invalid), code('INVALID_INPUT'));
    assert.deepEqual(events(f), before);
  }
  const lease = f.store.claimBookReviewTask(f.project.id, f.task.id, 30000, expected(task));
  assert.equal(lease.fence, task.fence + 1); assert.equal(lease.restorationGeneration, task.restorationGeneration);
  assert.equal(f.store.getBookReviewTask(f.project.id, f.task.id).status, 'running');
});

test('restored task with the same ID rejects both old fence and old restoration generation independently', t => {
  const f = fixture(t), old = queued(f), archive = f.store.exportProjectBackup(f.project.id);
  replace(f, archive);
  const task = f.store.resumeBookReviewTask(f.project.id, f.task.id), before = events(f);
  assert.notEqual(task.restorationGeneration, old.restorationGeneration);
  for (const stale of [expected(old), { fence: task.fence, restorationGeneration: old.restorationGeneration },
    { fence: old.fence, restorationGeneration: task.restorationGeneration }]) {
    assert.throws(() => f.store.claimBookReviewTask(f.project.id, f.task.id, undefined, stale), code('BOOK_REVIEW_LEASE_LOST'));
    assert.deepEqual(f.store.getBookReviewTask(f.project.id, f.task.id), task); assert.deepEqual(events(f), before);
  }
  assert.equal(f.store.claimBookReviewTask(f.project.id, f.task.id, undefined, expected(task)).restorationGeneration, task.restorationGeneration);
});

function deferred() {
  let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function appFixture(t, createSession) {
  const f = fixture(t); f.store.pauseBookReviewLease(f.lease, 'before-session-preflight');
  const connectionId = `chatgpt-${randomUUID()}`;
  const runner = new BookReviewRunner(f.store, { get() { assert.fail('Subscription setup must not use the API-key store.'); } }, {
    get(id) { assert.equal(id, connectionId); return { id }; },
    createSession(id, signal) { assert.equal(id, connectionId); return createSession(f, signal); },
  });
  return { ...f, runner, settings: { connectionId, budget } };
}
function unusedWorker(f, connectionId, onProvider) {
  return new BookReviewWorker(f.store, { metadata: { ...metadata, connectionId },
    createProvider() { onProvider(); throw new Error('This test must not issue model requests.'); } });
}

test('delayed app connection setup cannot claim or pause a task restored and reconfigured during preflight', async t => {
  const gate = deferred(); let drains = 0, providerStarts = 0;
  const f = appFixture(t, () => gate.promise);
  const running = f.runner.resume(f.project.id, f.task.id, f.settings);
  assert.equal(running.status, 'queued'); assert.equal(f.runner.isActive(f.task.id), true);
  const archive = f.store.exportProjectBackup(f.project.id); replace(f, archive);
  const restored = f.store.getBookReviewTask(f.project.id, f.task.id);
  f.store.configureBookReviewExecution(f.project.id, f.task.id, { ...f.settings,
    expectedFence: restored.fence, restorationGeneration: restored.restorationGeneration });
  const successor = f.store.resumeBookReviewTask(f.project.id, f.task.id), before = events(f);
  gate.resolve({ worker: unusedWorker(f, f.settings.connectionId, () => { providerStarts++; }), async drain() { drains++; } });
  await f.runner.wait(f.task.id);
  assert.equal(providerStarts, 0); assert.equal(drains, 1); assert.equal(f.runner.isActive(f.task.id), false);
  assert.deepEqual(f.store.getBookReviewTask(f.project.id, f.task.id), successor); assert.deepEqual(events(f), before);
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, 0);
  await f.runner.close();
});

test('preflight rejection and explicit stop cannot pause a successor that resumed while setup was pending', async t => {
  const gate = deferred(); const f = appFixture(t, () => gate.promise);
  f.runner.resume(f.project.id, f.task.id, f.settings);
  f.store.pauseBookReviewTask(f.project.id, f.task.id, 'new-local-decision');
  const successor = f.store.resumeBookReviewTask(f.project.id, f.task.id), before = events(f);
  const stopped = f.runner.stopProjectRuns(f.project.id); gate.reject(new Error('Preflight no longer authorized.'));
  await stopped; assert.deepEqual(f.store.getBookReviewTask(f.project.id, f.task.id), successor); assert.deepEqual(events(f), before);
  assert.equal(f.runner.isActive(f.task.id), false); await f.runner.close();
});

test('app drain failure stays sticky for wait, project replacement, connection logout and repeated shutdown', async t => {
  let drains = 0, providerStarts = 0;
  let connectionId;
  const f = appFixture(t, current => Promise.resolve({
    worker: unusedWorker(current, connectionId, () => { providerStarts++; }),
    async drain() { drains++; throw new Error('Accounting join remains unconfirmed.'); },
  })); connectionId = f.settings.connectionId;
  f.runner.resume(f.project.id, f.task.id, f.settings);
  await assert.rejects(f.runner.wait(f.task.id), code('SESSION_DRAIN_FAILED'));
  const task = f.store.getBookReviewTask(f.project.id, f.task.id), before = events(f);
  assert.equal(task.status, 'paused'); assert.equal(task.reason, 'review-provider-failed');
  assert.equal(providerStarts, 1); assert.equal(drains, 1);
  assert.equal(f.runner.isActive(f.task.id), true); assert.equal(f.runner.connectionInUse(connectionId), true);
  assert.throws(() => f.runner.assertProjectIdle(f.project.id), code('BOOK_REVIEW_BUSY'));
  assert.doesNotThrow(() => f.runner.assertProjectIdle('another-project'));
  assert.throws(() => f.runner.resume(f.project.id, f.task.id, f.settings), code('BOOK_REVIEW_BUSY'));
  for (const operation of [() => f.runner.wait(f.task.id), () => f.runner.stopProjectRuns(f.project.id),
    () => f.runner.pauseConnections([connectionId]), () => f.runner.close(), () => f.runner.close()]) {
    await assert.rejects(operation(), code('SESSION_DRAIN_FAILED'));
    assert.equal(f.runner.isActive(f.task.id), true); assert.equal(f.runner.connectionInUse(connectionId), true);
    assert.deepEqual(f.store.getBookReviewTask(f.project.id, f.task.id), task); assert.deepEqual(events(f), before);
  }
  assert.equal(drains, 1, 'A remembered rejected join cannot silently become a new successful wait.');
});

function configureRunning(f, connectionId) {
  const paused = f.store.pauseBookReviewLease(f.lease, 'prepare-restart-check');
  f.store.configureBookReviewExecution(f.project.id, f.task.id, { connectionId, budget: f.config.budget,
    expectedFence: paused.fence, restorationGeneration: paused.restorationGeneration });
  const task = f.store.resumeBookReviewTask(f.project.id, f.task.id);
  f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id, 30000, expected(task));
}
function subscriptionRunner(f, connectionId, worker, drain = async () => {}) {
  return new BookReviewRunner(f.store, { get() { assert.fail('This lifecycle fixture uses its explicit session factory.'); } }, {
    get(id) { assert.equal(id, connectionId); return { id }; },
    async createSession(id) { assert.equal(id, connectionId); return { worker, drain }; },
  });
}

test('a reopened app resumes expired running review, skips adopted leaves and preserves the fixed cumulative budget', async t => {
  const fixedBudget = { maxRequests: 2, unknownUsagePolicy: 'allow-with-request-cap' };
  const f = fixture(t, fixedBudget, true), connectionId = `chatgpt-${randomUUID()}`;
  configureRunning(f, connectionId);
  const descriptor = { ...metadata, connectionId }, read = f.read(f.units[0]);
  const oldRequest = f.store.beginBookReviewRequest(f.lease, { readId: read.receipt.id, metadata: descriptor });
  const first = finish(f, oldRequest), oldTask = f.store.getBookReviewTask(f.project.id, f.task.id);
  // Close just the data store: an abrupt process exit has no runner shutdown to
  // pause its row. Reopen the actual database rather than rebuilding fixtures.
  f.store.close(); f.now += 30001; f.store = f.open({ filename: f.filename });
  assert.equal(f.store.getBookReviewTask(f.project.id, f.task.id).status, 'running');
  const admitted = [];
  const worker = new BookReviewWorker(f.store, { metadata: descriptor, createProvider(input, hooks) {
    return { async assess() {
      const id = await hooks.beforeRequest(), request = f.store.getBookReviewRequest(f.project.id, id);
      admitted.push(input); const assessment = leaf(request), packet = request.binding.packet;
      await hooks.recordDelivery(id, packet, { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: packet.text }] }) });
      await hooks.receiveRaw(id, rawFor(assessment)); await hooks.afterRequest(id, outcome);
      await hooks.closeRequestAccounting(id); await hooks.closeRequestOutput(id);
      return { requestId: id, submission: assessment };
    } };
  } });
  const runner = subscriptionRunner(f, connectionId, worker);
  runner.resume(f.project.id, f.task.id, { connectionId, budget: fixedBudget }); await runner.wait(f.task.id);
  const task = f.store.getBookReviewTask(f.project.id, f.task.id), progress = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id);
  assert.equal(task.status, 'paused'); assert.equal(task.reason, 'review-budget-reached');
  assert.equal(task.restorationGeneration, oldTask.restorationGeneration); assert.equal(task.fence, oldTask.fence + 2);
  assert.equal(admitted.length, 1); assert.equal(admitted[0].unit.id, f.units[1].id);
  assert.equal(admitted[0].previousReaderNote.assessmentId, first.id);
  assert.deepEqual(f.store.getBookReviewAssessment(f.project.id, first.id), first);
  assert.equal(progress.assessedUnits, 2); assert.equal(progress.usage.totalRequests, 2); assert.ok(progress.nextUnitId);
  assert.deepEqual(f.store.getBookReviewRuntime(f.project.id, f.task.id).policy.budget, fixedBudget);
  assert.equal(runner.isActive(f.task.id), false); await runner.close();
});

test('a second app cannot reclaim or pause a still-valid running owner', async t => {
  const f = fixture(t), connectionId = `chatgpt-${randomUUID()}`; configureRunning(f, connectionId);
  const task = f.store.getBookReviewTask(f.project.id, f.task.id), before = events(f);
  let providerStarts = 0, drains = 0;
  const runner = subscriptionRunner(f, connectionId,
    unusedWorker(f, connectionId, () => { providerStarts++; }), async () => { drains++; });
  runner.resume(f.project.id, f.task.id, { connectionId, budget }); await runner.wait(f.task.id);
  assert.equal(providerStarts, 0); assert.equal(drains, 1);
  assert.deepEqual(f.store.getBookReviewTask(f.project.id, f.task.id), task); assert.deepEqual(events(f), before);
  assert.doesNotThrow(() => f.store.heartbeatBookReviewTask(f.lease));
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, 0);
  assert.equal(runner.isActive(f.task.id), false); await runner.close();
});
