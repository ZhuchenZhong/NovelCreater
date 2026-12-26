import assert from 'node:assert/strict';
import test from 'node:test';
import { MaterialApplicationRunner } from '../dist/app/material-application-runner.js';
import { materialUpdateApi } from '../dist/app/material-update-api.js';
import { DomainError } from '../dist/core/domain.js';

const clone = value => structuredClone(value);
const owner = value => ({ fence: value.fence, restorationGeneration: value.restorationGeneration });
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
const turn = () => new Promise(resolve => setImmediate(resolve));
const connectionId = 'chatgpt-00000000-0000-4000-8000-000000000001';

/** Scheduler-only state harness. Child completion and publication below are
 * controlled events, never evidence of valid plans, paid requests or manuscript
 * publication. Real Store/provider/adoption coverage lives in the domain and
 * loopback tests; this file isolates ownership and transport-join ordering. */
function harness(t, { phase = 'planning', application = true, existing = true, drainFails = false, holdFactory = false, reviewStopFails = false } = {}) {
  const pid = 'scheduler-project', tid = 'scheduler-material-task', aid = 'scheduler-application';
  const budget = { maxRequests: 40, maxTotalTokens: 10000, unknownUsagePolicy: 'stop' };
  const input = { requestId: 'scheduler-start', input: { marker: 'scheduler-only' }, connectionId, budget: clone(budget) };
  const connection = { kind: 'chatgpt', id: connectionId, displayName: 'Frozen local connection',
    profile: { id: connectionId, registrationId: 'oaiapp_scheduler', modelId: 'scheduler-model' }, createdAt: 1, updatedAt: 1 };
  const task = () => ({ id: tid, projectId: pid, requestId: input.requestId, input: clone(input.input), connectionId,
    policy: { version: 'material-update-policy-v1', budget: clone(budget) }, status: 'ready', fence: 2, restorationGeneration: 0 });
  const app = () => ({ id: aid, projectId: pid, parentTaskId: tid, status: 'running', reason: null, phase,
    fence: 5, restorationGeneration: 0, header: { parent: { connectionId, policy: { budget: clone(budget) } } },
    step: phase === 'impact-review' ? { kind: 'review', childId: 'review-child' } : phase === 'writing' ? { kind: 'write', childId: 'writer-child' } : null,
    publication: null, usage: { totalRequests: 9, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 900, knownOutputTokens: 90 } });
  const state = { task: existing ? task() : null, app: application ? app() : null,
    review: { id: 'review-child', status: 'queued', reason: null }, job: { id: 'writer-child', status: 'queued' } };
  const calls = { createTask: 0, createApplication: 0, seal: 0, apply: 0, plan: 0, drain: 0, factory: 0,
    taskPauses: [], appPauses: [], taskCancels: [], appCancels: [], candidateResume: [], reviewResume: [], writerResume: [], stops: [] };
  const check = (value, expected, code) => {
    if (!expected || JSON.stringify(owner(value)) !== JSON.stringify(owner(expected))) throw new DomainError(code, code);
  };
  const store = {
    findMaterialUpdateTask(_pid, candidate) {
      if (state.task && JSON.stringify(candidate) !== JSON.stringify(input)) throw new DomainError('MATERIAL_UPDATE_REQUEST_CONFLICT', 'Settings changed');
      return clone(state.task);
    },
    createMaterialUpdateTask() { calls.createTask++; state.task = { ...task(), status: 'queued', fence: 0 }; return clone(state.task); },
    getMaterialUpdateTask() { return clone(state.task); }, findMaterialApplication() { return clone(state.app); },
    getMaterialUpdateCandidate() { return { hash: 'candidate-hash', inputHash: 'candidate-input-hash' }; },
    createMaterialApplication(_pid, value) {
      calls.createApplication++; assert.equal(value.requestId, `material-apply:${tid}`);
      assert.deepEqual(value.candidateRef, { version: 'creation-updated-design-ref-v1', taskId: tid, hash: 'candidate-hash', inputHash: 'candidate-input-hash' });
      state.app ??= app(); return clone(state.app);
    },
    getMaterialApplication() { return clone(state.app); },
    getMaterialApplicationVerificationRetry() { return null; },
    resumeMaterialApplication(_pid, _aid, expected) {
      check(state.app, expected, 'MATERIAL_APPLICATION_OWNER_CHANGED');
      if (state.app.status !== 'running') { state.app.status = 'running'; state.app.fence++; }
      if (state.app.phase === 'writing') state.job.status = 'queued'; return clone(state.app);
    },
    pauseMaterialUpdateTask(_pid, _tid, reason, expected) {
      check(state.task, expected, 'MATERIAL_UPDATE_LEASE_LOST'); calls.taskPauses.push({ reason, owner: owner(state.task) });
      state.task.status = 'paused'; state.task.fence++; return clone(state.task);
    },
    pauseMaterialApplication(_pid, _aid, reason, expected) {
      check(state.app, expected, 'MATERIAL_APPLICATION_OWNER_CHANGED'); calls.appPauses.push({ reason, owner: owner(state.app) });
      state.app.status = 'paused'; state.app.reason = reason; state.app.fence++;
      if (state.app.step?.kind === 'write') state.job.status = 'paused'; return clone(state.app);
    },
    cancelMaterialUpdateTask(_pid, _tid, expected) {
      check(state.task, expected, 'MATERIAL_UPDATE_LEASE_LOST'); calls.taskCancels.push(clone(expected));
      state.task.status = 'cancelled'; state.task.fence++; return clone(state.task);
    },
    cancelMaterialApplication(_pid, _aid, expected) {
      check(state.app, expected, 'MATERIAL_APPLICATION_OWNER_CHANGED'); calls.appCancels.push(clone(expected));
      if (!['cancelled', 'applied'].includes(state.app.status)) { state.app.status = 'cancelled'; state.app.fence++; }
      return clone(state.app);
    },
    getBookReviewTask() { return clone(state.review); },
    sealMaterialApplicationImpact(_pid, _aid, expected) {
      check(state.app, expected, 'MATERIAL_APPLICATION_OWNER_CHANGED'); assert.equal(state.review.reason, 'material-impact-evidence-ready');
      calls.seal++; state.app.phase = 'planning'; state.app.fence++; return clone(state.app);
    },
    applyMaterialApplication(_pid, _aid, expected) {
      check(state.app, expected, 'MATERIAL_APPLICATION_OWNER_CHANGED'); calls.apply++;
      state.app.phase = 'writing'; state.app.step = { kind: 'write', childId: state.job.id }; return { job: clone(state.job) };
    },
    getJobRecovery() { return null; }, getJob() { return clone(state.job); },
  };
  const idle = active => () => { if (active()) throw new DomainError('CHILD_BUSY', 'Still draining'); };
  let candidateActive = false, reviewActive = false, writerActive = false;
  let candidateDone = deferred(), reviewDone = deferred(), writerDone = deferred();
  const planEntered = deferred(), planRelease = deferred(), factoryEntered = deferred(), factoryRelease = deferred();
  const candidates = { chatgpt: {}, assertProjectIdle: idle(() => candidateActive),
    resume(...args) { check(state.task, args[2].expected, 'MATERIAL_UPDATE_LEASE_LOST'); calls.candidateResume.push(clone(args)); candidateActive = true; state.task.status = 'running'; state.task.fence++; },
    async wait() { return candidateDone.promise; },
    async stopProjectRuns() { calls.stops.push('candidate'); candidateActive = false; candidateDone.resolve({ task: clone(state.task) }); },
  };
  const reviews = { chatgpt: {}, assertProjectIdle: idle(() => reviewActive),
    resume(...args) { calls.reviewResume.push(clone(args)); reviewActive = true; state.review.status = 'running'; },
    async wait() { await reviewDone.promise; reviewActive = false; },
    async stopProjectRuns() {
      calls.stops.push('review'); await reviewDone.promise; reviewActive = false;
      if (reviewStopFails) throw new DomainError('PERSISTENCE_ERROR', 'Synthetic review stop persistence failure');
    },
  };
  const writing = { assertProjectIdle: idle(() => writerActive),
    resume(...args) { calls.writerResume.push(clone(args)); writerActive = true; writerDone = deferred(); state.job.status = 'running'; },
    async wait() { await writerDone.promise; writerActive = false; },
    async stopProjectRuns() { calls.stops.push('writer'); await writerDone.promise; writerActive = false; },
  };
  const subscription = { get(id) { assert.equal(id, connectionId); return clone(connection); },
    async createSession(expected) {
      calls.factory++; assert.deepEqual(expected, connection); factoryEntered.resolve(); if (holdFactory) await factoryRelease.promise;
      return { worker: { async run(_pid, _aid, _signal, assertCurrent, control) {
        assert.deepEqual(Object.keys(control.expected).sort(), ['fence', 'restorationGeneration'], 'Planner persistence accepts only its exact two-field expectation');
        calls.plan++; check(state.app, control.expected, 'MATERIAL_APPLICATION_PLAN_LEASE_LOST');
        state.app.fence++; control.onClaim(owner(state.app)); planEntered.resolve(); await planRelease.promise;
        return { application: clone(state.app), progress: { checkpoint: { status: 'prepared' } } };
      } }, async drain() { calls.drain++; if (drainFails) throw new Error('Synthetic cleanup uncertainty'); } };
    },
  };
  const runner = new MaterialApplicationRunner(store, { get() { assert.fail('No API credentials in scheduler harness'); } }, candidates, writing, reviews, subscription);
  t.after(async () => {
    planRelease.resolve(); factoryRelease.resolve(); candidateDone.resolve({ task: clone(state.task) }); reviewDone.resolve(); writerDone.resolve();
    await runner.close().catch(() => {});
  });
  return { pid, tid, aid, input, budget, state, calls, store, connection, runner, planEntered, planRelease, factoryEntered, factoryRelease,
    expectation: () => runner.view(pid, tid).expectation,
    finishCandidate() { state.task.status = 'ready'; state.task.fence++; candidateActive = false; candidateDone.resolve({ task: clone(state.task) }); },
    finishReview() { state.review.status = 'paused'; state.review.reason = 'material-impact-evidence-ready'; reviewDone.resolve(); },
    finishWriter(publish = false) { if (publish) { state.app.status = 'applied'; state.app.fence++; state.app.publication = { hash: 'controlled-publication-event' }; state.job.status = 'completed'; } writerDone.resolve(); },
  };
}

test('material history-only runner and API views omit unavailable retry and planning reads after restore', async t => {
  const f = harness(t, { phase: 'writing' });
  Object.assign(f.state.app, { status: 'paused', reason: 'material-application-restored', historyComplete: false, current: false });
  let retryReads = 0, planningReads = 0, jobReads = 0;
  f.store.getMaterialApplicationVerificationRetry = () => { retryReads++; throw new DomainError('MATERIAL_APPLICATION_HISTORY_MISSING', 'Retained handoff has no current writer.'); };
  f.store.getMaterialApplicationPlanProgress = () => { planningReads++; throw new DomainError('MATERIAL_APPLICATION_HISTORY_MISSING', 'Retained handoff has no complete planning prefix.'); };
  f.store.getJob = () => { jobReads++; assert.fail('A history-only view must not open the missing writer.'); };
  f.store.getProject = pid => { assert.equal(pid, f.pid); return { id: pid }; };
  f.store.getMaterialUpdateProgress = () => ({ completedWork: 5, pendingScopeId: null, candidate: { privateOriginal: 'DO_NOT_PROJECT' } });
  let reply;
  // Exercise the real route projection with the existing scheduler harness;
  // this is not a new paid history or a restored Store integration fixture.
  const api = materialUpdateApi({ store: f.store, runner: f.runner,
    assertOtherWorkIdle() { assert.fail('Reads cannot start work.'); }, async body() { assert.fail('No request body for a read.'); },
    shape() { assert.fail('No mutation validation for a read.'); }, json(_response, status, value) { reply = { status, value }; } });
  for (const step of [null, { kind: 'write', childId: 'missing-retained-writer' }]) {
    f.state.app.step = step; const before = clone(f.state);
    const view = f.runner.view(f.pid, f.tid);
    assert.equal(view.verificationRetry, null); assert.deepEqual(view.application, before.app);
    assert.equal(view.active, false);
    const path = `material-updates/${f.tid}`;
    assert.equal(await api({ method: 'GET', url: `/${path}` }, {}, f.pid, path), true);
    assert.equal(reply.status, 200); assert.equal(reply.value.application.historyComplete, false);
    assert.equal(reply.value.application.current, false); assert.equal(reply.value.verificationRetry, null);
    assert.deepEqual(reply.value.application.usage, before.app.usage);
    assert.equal(await api({ method: 'GET', url: `/${path}/progress` }, {}, f.pid, `${path}/progress`), true);
    assert.equal(reply.status, 200); assert.equal(reply.value.planning, null);
    assert.deepEqual(reply.value.candidate, { completedWork: 5, pendingScopeId: null, ready: true });
    assert.equal(JSON.stringify(reply).includes('DO_NOT_PROJECT'), false);
    assert.deepEqual(f.state, before);
  }
  assert.equal(retryReads, 0); assert.equal(planningReads, 0); assert.equal(jobReads, 0);
  assert.equal(f.calls.factory, 0); assert.equal(f.calls.apply, 0); assert.equal(f.calls.writerResume.length, 0);
});

test('material scheduler repeats start without rebuilding children, and ready candidate is not publication', async t => {
  const f = harness(t, { application: false, existing: false });
  f.runner.start(f.pid, f.input); f.runner.start(f.pid, clone(f.input));
  assert.equal(f.calls.createTask, 1); assert.equal(f.calls.candidateResume.length, 1);
  assert.throws(() => f.runner.start(f.pid, { ...f.input, budget: { ...f.budget, maxRequests: 41 } }), { code: 'MATERIAL_UPDATE_REQUEST_CONFLICT' });
  f.finishCandidate(); await f.planEntered.promise;
  assert.equal(f.state.task.status, 'ready'); assert.equal(f.state.app.status, 'running'); assert.equal(f.state.app.publication, null);
  assert.equal(f.calls.apply, 0); assert.equal(f.calls.writerResume.length, 0);
  f.runner.start(f.pid, clone(f.input)); assert.equal(f.calls.createApplication, 1); assert.equal(f.calls.candidateResume.length, 1);
  const paused = f.runner.pause(f.pid, f.tid, f.expectation()); f.planRelease.resolve(); await paused;
});

test('material scheduler does not apply after planning drain failure and retains local connection ownership', async t => {
  const f = harness(t, { drainFails: true }); f.runner.resume(f.pid, f.tid, f.expectation());
  await f.planEntered.promise; f.planRelease.resolve();
  await assert.rejects(f.runner.wait(f.tid), { code: 'SESSION_DRAIN_FAILED' });
  assert.equal(f.calls.apply, 0); assert.equal(f.calls.writerResume.length, 0); assert.equal(f.state.app.status, 'paused');
  assert.equal(f.runner.isActive(f.tid), true); assert.equal(f.runner.connectionInUse(connectionId), true);
  assert.throws(() => f.runner.resume(f.pid, f.tid, f.expectation()), { code: 'MATERIAL_WORKFLOW_BUSY' });
  await assert.rejects(f.runner.close(), { code: 'SESSION_DRAIN_FAILED' });
});

test('material scheduler ignores a replacement planner owner returned in a late worker snapshot', async t => {
  const f = harness(t); f.runner.resume(f.pid, f.tid, f.expectation()); await f.planEntered.promise;
  f.state.app.fence += 10; f.state.app.restorationGeneration++; const replacement = clone(f.state.app);
  f.planRelease.resolve(); await f.runner.wait(f.tid);
  assert.deepEqual(f.state.app, replacement); assert.equal(f.calls.apply, 0); assert.equal(f.calls.appPauses.length, 0);
  assert.equal(f.calls.drain, 1); assert.equal(f.runner.isActive(f.tid), false);
});

test('material scheduler shutdown joins its old candidate without pausing a replacement owner', async t => {
  const f = harness(t, { application: false, existing: false }); f.runner.start(f.pid, f.input);
  f.state.task.fence += 10; f.state.task.restorationGeneration++; const replacement = clone(f.state.task);
  await f.runner.close();
  assert.deepEqual(f.state.task, replacement); assert.equal(f.calls.taskPauses.length, 0);
  assert.equal(f.calls.createApplication, 0); assert.deepEqual(f.calls.stops, ['candidate']);
});

test('material scheduler rejects stale pause, joins the real child lifetime, and resumes the same writer with the fixed budget', async t => {
  const f = harness(t, { phase: 'impact-review' }), initialBudget = clone(f.state.app.header.parent.policy.budget), usage = clone(f.state.app.usage);
  f.runner.resume(f.pid, f.tid, f.expectation());
  assert.deepEqual(f.calls.reviewResume[0], [f.pid, 'review-child', { connectionId, budget: initialBudget }]);
  f.finishReview(); await f.planEntered.promise; f.planRelease.resolve();
  for (let n = 0; n < 20 && !f.calls.writerResume.length; n++) await turn();
  assert.deepEqual(f.calls.writerResume, [[f.pid, 'writer-child']]);
  const stale = f.expectation(); stale.application.fence--;
  await assert.rejects(f.runner.pause(f.pid, f.tid, stale), { code: 'MATERIAL_WORKFLOW_OWNER_CHANGED' });
  assert.equal(f.state.app.status, 'running'); assert.deepEqual(f.calls.stops, []);
  let settled = false; const pause = f.runner.pause(f.pid, f.tid, f.expectation()).then(value => { settled = true; return value; });
  await turn(); assert.equal(f.state.app.status, 'paused'); assert.equal(settled, false);
  assert.equal(f.runner.isActive(f.tid), true); assert.equal(f.runner.connectionInUse(connectionId), true);
  f.finishWriter(); const paused = await pause; assert.equal(paused.active, false);
  f.runner.resume(f.pid, f.tid, paused.expectation);
  assert.deepEqual(f.calls.writerResume, [[f.pid, 'writer-child'], [f.pid, 'writer-child']]);
  assert.equal(f.calls.reviewResume.length, 1); assert.equal(f.calls.plan, 1); assert.equal(f.calls.apply, 1);
  f.finishWriter(true); await f.runner.wait(f.tid);
  assert.equal(f.state.app.status, 'applied'); assert.deepEqual(f.state.app.header.parent.policy.budget, initialBudget); assert.deepEqual(f.state.app.usage, usage);
});

test('material scheduler rejects a changed frozen connection after session preflight and still drains the created session', async t => {
  const f = harness(t, { holdFactory: true }); f.runner.resume(f.pid, f.tid, f.expectation()); await f.factoryEntered.promise;
  f.connection.displayName = 'Replacement connection'; f.connection.updatedAt++;
  f.factoryRelease.resolve(); await f.runner.wait(f.tid);
  assert.equal(f.calls.plan, 0); assert.equal(f.calls.apply, 0); assert.equal(f.calls.drain, 1);
  assert.equal(f.state.app.status, 'paused'); assert.equal(f.state.app.reason, 'MATERIAL_UPDATE_CONNECTION_CHANGED');
});

test('material scheduler retains failed stop ownership even when the child wait and parent drive finish successfully', async t => {
  const f = harness(t, { phase: 'impact-review', reviewStopFails: true });
  f.runner.resume(f.pid, f.tid, f.expectation());
  const pausing = f.runner.pause(f.pid, f.tid, f.expectation()); f.finishReview();
  await assert.rejects(pausing, { code: 'SESSION_DRAIN_FAILED' });
  assert.equal(f.calls.seal, 0); assert.equal(f.calls.apply, 0); assert.equal(f.state.app.status, 'paused');
  assert.equal(f.runner.isActive(f.tid), true, 'Failed stop must retain the run after drive has already exited');
  assert.equal(f.runner.connectionInUse(connectionId), true);
  assert.throws(() => f.runner.resume(f.pid, f.tid, f.expectation()), { code: 'MATERIAL_WORKFLOW_BUSY' });
  await assert.rejects(f.runner.close(), { code: 'SESSION_DRAIN_FAILED' });
});

test('material scheduler cancellation also cancels its ready candidate but preserves already applied history', async t => {
  const f = harness(t); f.runner.resume(f.pid, f.tid, f.expectation()); await f.planEntered.promise;
  const expected = f.expectation(), cancelling = f.runner.cancel(f.pid, f.tid, expected);
  f.planRelease.resolve(); const cancelled = await cancelling;
  assert.equal(cancelled.application.status, 'cancelled'); assert.equal(cancelled.task.status, 'cancelled');
  assert.deepEqual(f.calls.appCancels, [owner(expected.application)]); assert.deepEqual(f.calls.taskCancels, [expected.task]);
  assert.equal(f.calls.apply, 0); assert.equal(f.calls.drain, 1); assert.equal(cancelled.active, false);

  const published = harness(t); published.state.app.status = 'applied'; published.state.app.publication = { hash: 'controlled-publication-event' };
  const history = clone({ task: published.state.task, application: published.state.app });
  const unchanged = await published.runner.cancel(published.pid, published.tid, published.expectation());
  assert.deepEqual({ task: unchanged.task, application: unchanged.application }, history);
  assert.equal(published.calls.taskCancels.length, 0, 'Applied history must not cancel its ready candidate');
});
