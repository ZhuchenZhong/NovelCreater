import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createCompletionFixture, completionFixture, completionResponse, completionReviewWorker } from './helpers/book-completion-fixture.mjs';
import { writingTransport } from './helpers/writing-session-transport.mjs';
import { workSubmission } from './helpers/book-repair-work-fixture.mjs';
import { BookCompletionRunner } from '../dist/app/book-completion-runner.js';
import { BookReviewRunner } from '../dist/app/book-review-runner.js';
import { JobRunner } from '../dist/app/job-runner.js';
import { createChatGptBookReviewSession } from '../dist/agent/book-review-session.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';

const text = '她站在渡板前把旧信读给弟弟听，承认自己瞒了十年。弟弟把信叠好，替她提起行李，她这才走上船。';
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
const auth = { async useAccessToken(_id, operation, signal) { return operation('synthetic-completion-runner-token', signal ?? new AbortController().signal); } };
async function runnerFixture(t, options = {}) {
  const connectionId = `chatgpt-${randomUUID()}`, f = createCompletionFixture(t, { connectionId }), initial = f.store.listAccepted(f.project.id);
  const reviewInputs = [], writingRemotes = [], failures = [];
  const server = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()), user = body.input.find(item => item.role === 'user');
      const content = typeof user.content === 'string' ? user.content : user.content.find(part => part.type === 'input_text' || part.type === 'text').text;
      const input = JSON.parse(content.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''));
      const first = (input.taskId ?? input.scope.taskId) === f.reviewId;
      if (!first) {
        const writer = f.store.listJobs(f.project.id).find(job => job.kind === 'revision'); assert(writer);
        assert.equal(writer.status, 'completed'); assert.equal(writer.revision.status, 'published');
        assert.equal(f.store.listAccepted(f.project.id)[0].text, text);
        assert.notEqual(f.store.listAccepted(f.project.id)[0].candidateId, initial[0].candidateId);
      }
      const { toolName, submission } = completionResponse(input, { action: 'revision', createConcern: first,
        changeSubmission: options.changeSubmission, changePlanningSubmission: options.changePlanningSubmission });
      reviewInputs.push(input); response.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`), args = JSON.stringify(submission);
      const item = { id: 'fc-review', call_id: 'call-review', type: 'function_call', name: toolName, namespace: 'novel', arguments: '', status: 'in_progress' };
      emit({ type: 'response.created', response: { id: 'review', status: 'in_progress', output: [] } });
      emit({ type: 'response.output_item.added', output_index: 0, item });
      emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args });
      emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args });
      const final = { ...item, arguments: args, status: 'completed' }; emit({ type: 'response.output_item.done', output_index: 0, item: final });
      emit({ type: 'response.completed', response: { id: 'review', status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 30 } } }); response.end();
    } catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`, connections = { get() { assert.fail('Only the injected production subscription factories are used.'); } };
  const reviews = new BookReviewRunner(f.store, connections, { get(id) { assert.equal(id, connectionId); },
    async createSession(id) {
      try {
        const session = createChatGptBookReviewSession(f.store, { id, registrationId: 'oaiapp_fixture', modelId: 'fixture-model' }, auth,
          { displayName: '本机闭环会话夹具', timeoutMs: 10000, createTransport: (profile, token, settings) => createApiConnection({ ...profile, baseUrl }, token, settings) });
        const run = session.worker.run.bind(session.worker);
        session.worker.run = async (...args) => { try { return await run(...args); } catch (error) { failures.push(error); throw error; } };
        return session;
      } catch (error) { failures.push(error); throw error; }
    } });
  const fixture = new FixtureProvider();
  const writing = new JobRunner(f.store, connections, false, { get(id) { assert.equal(id, connectionId); }, async createSession(id) {
    const remote = await writingTransport(t, 'chatgpt', f.store, async payload => {
      const parent = f.refresh(), writer = f.store.getJob(f.project.id, parent.step.childId);
      assert.equal(parent.step.kind, 'write'); assert.equal(writer.revision.status, 'staging');
      assert.deepEqual(f.store.listAccepted(f.project.id), initial, 'No staged revision becomes review input');
      assert.deepEqual(payload.context.bookRepair, f.store.getJobRepairContext(f.project.id, writer.id));
      await options.beforeWriting?.(payload, f);
      if (payload.operation === 'replan') return { name: 'submit_replan', args: await fixture.replan(payload.context, new AbortController().signal) };
      if (payload.operation === 'draft' || payload.operation === 'revise') return { name: 'submit_text', args: { text } };
      assert.equal(payload.operation, 'review'); return { name: 'submit_review', args: { status: 'pass', issues: [], summary: '仅验证本机整链机制。',
        ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) } };
    }, { connectionId: id, async repairWork(input) {
      const parent = f.refresh(), writer = f.store.getJob(f.project.id, parent.step.childId);
      assert.equal(parent.step.kind, 'write'); assert.equal(writer.revision.status, 'staging');
      assert.deepEqual(f.store.listAccepted(f.project.id), initial, 'repair scratch is not the official manuscript');
      assert.equal(input.scope.jobId, writer.id);
      assert.deepEqual(input.scope.parent, f.store.getJobRepairContext(f.project.id, writer.id));
      await options.beforeRepairWork?.(input, f);
      if (input.scope.stage === 'verify') assert.equal(input.scope.scratch.text, text);
      return workSubmission(input, input.scope.stage === 'apply' && input.scope.scratch.text !== text ? { status: 'changed', revisedText: text } : {});
    }, ...(options.extensions ? { extensions: options.extensions } : {}) });
    writingRemotes.push(remote); return remote.session;
  } });
  const runner = new BookCompletionRunner(f.store, writing, reviews);
  return { ...f, initial, connectionId, reviews, writing, runner, reviewInputs, writingRemotes,
    verify() { assert.deepEqual(failures, []); writingRemotes.forEach(remote => remote.verify()); } };
}

function planningEvidence(f) {
  const rows = JSON.parse(f.store.exportProjectBackup(f.project.id)).rows;
  const scopes = rows.book_review_work_scopes.filter(row => row.task_id === f.reviewId && row.purpose === 'book-repair-plan');
  const ids = new Set(scopes.map(row => row.id));
  const requests = rows.book_review_requests.filter(row => ids.has(JSON.parse(row.binding).scopeId));
  const requestIds = new Set(requests.map(row => row.id));
  return { scopes, results: rows.book_review_work_results.filter(row => ids.has(row.scope_id)), requests,
    deliveries: rows.book_review_deliveries.filter(row => requestIds.has(row.request_id)),
    outputs: rows.book_review_received_outputs.filter(row => requestIds.has(row.request_id)),
    bills: rows.billing_requests.filter(row => requestIds.has(row.request_id)) };
}

test('parent resume after an adopted planning page completes the remaining pages and fresh manuscript review without replaying paid history', { timeout: 60000 }, async t => {
  const entered = deferred(); let stopping;
  const f = await runnerFixture(t, {
    changeSubmission(submission, input) {
      if (input.scope.purpose === 'book-final' && submission.concerns.length)
        submission.concerns[0].detail = `保留原始分行要求：${'\n'.repeat(3950)}登船前应明确人物如何承担旧信后果。`;
    },
  });
  // Pause through the real parent only after the first page's actual adoption.
  // The next scope does not exist yet, so pendingScopeId alone cannot identify this work.
  const adopt = f.store.saveBookRepairPlanning.bind(f.store);
  f.store.saveBookRepairPlanning = (...args) => {
    const saved = adopt(...args);
    if (!stopping) { stopping = f.runner.pause(f.project.id, f.completion.id); entered.resolve(); }
    return saved;
  };
  t.after(async () => { await f.runner.close(); await f.writing.close(); await f.reviews.close(); });
  f.runner.resume(f.project.id, f.completion.id);
  await Promise.race([entered.promise, f.runner.wait(f.completion.id).then(() => { f.verify(); assert.fail(`First planning page was not adopted: ${f.refresh().reason}`); })]);
  const run = f.store.getBookReviewSynthesis(f.project.id, f.reviewId);
  const final = f.store.getBookAggregateReviewProgress(f.project.id, run.id); assert(final.finalResultId);
  await stopping; f.store.saveBookRepairPlanning = adopt; f.verify();
  const paused = f.refresh(), previous = planningEvidence(f);
  assert.equal(paused.status, 'paused'); assert.equal(paused.step.childId, f.reviewId);
  assert.equal(previous.results.length, 1); assert.equal(previous.scopes.length, 1);
  const first = previous.scopes.find(row => JSON.parse(row.payload).document.page.index === 0);
  const firstResult = previous.results[0]; assert.equal(firstResult.scope_id, first.id);
  const firstRequest = previous.requests.find(row => row.id === firstResult.request_id); assert(firstRequest);
  assert.equal(f.store.getBillingRequest(firstRequest.id).status, 'succeeded');
  const planning = f.store.getBookRepairPlanningProgress(f.project.id, run.id);
  assert.equal(planning.required, true); assert.equal(planning.ready, false);
  assert.equal(planning.pendingScopeId, null); assert.equal(planning.resultSetHash, null);
  assert.deepEqual(f.store.listAccepted(f.project.id), f.initial); assert.equal(f.writingRemotes.length, 0);
  f.runner.resume(f.project.id, f.completion.id); await f.runner.wait(f.completion.id); f.verify();
  const done = f.refresh(); assert.equal(done.status, 'completed', done.reason);
  assert.equal(done.reason, 'current-manuscript-review-passed'); assert.equal(done.repairRounds, 1);
  assert.notEqual(done.step.childId, f.reviewId); assert.equal(f.writingRemotes.length, 1);
  const completed = planningEvidence(f);
  for (const key of Object.keys(previous)) for (const row of previous[key]) {
    const identity = Object.hasOwn(row, 'id') ? 'id' : 'request_id';
    assert.deepEqual(completed[key].find(saved => saved[identity] === row[identity]), row, key);
  }
  assert.equal(completed.scopes.length, 2); assert.equal(completed.results.length, 2);
  assert.equal(completed.requests.filter(row => JSON.parse(row.binding).scopeId === first.id).length, 1);
  assert.equal(f.store.getBookAggregateReviewProgress(f.project.id, run.id).finalResultId, final.finalResultId);
  const freshRun = f.store.getBookReviewSynthesis(f.project.id, done.step.childId);
  const fresh = f.store.getBookAggregateReviewProgress(f.project.id, freshRun.id);
  assert.equal(fresh.gateAllowed, true); assert.equal(fresh.finalVerdict, 'complete');
  assert.equal(done.usage.totalRequests, f.reviewInputs.length + f.writingRemotes.reduce((sum, remote) => sum + remote.requests.length, 0));
  t.diagnostic(JSON.stringify({ initialFinal: final.finalResultId, planningPages: completed.results.length,
    planningAttempts: completed.requests.length, adoptedFirstPageAttempts: 1, parentStatus: done.status }));
});

test('parent ordinary resume preserves an unavailable completed planner without another model request or writer', { timeout: 60000 }, async t => {
  const f = await runnerFixture(t, { changePlanningSubmission(submission) { submission.status = 'unavailable'; submission.actions = []; } });
  t.after(async () => { await f.runner.close(); await f.writing.close(); await f.reviews.close(); });
  f.runner.resume(f.project.id, f.completion.id); await f.runner.wait(f.completion.id); f.verify();
  const before = f.refresh(), previous = planningEvidence(f), requests = f.reviewInputs.length;
  assert.equal(before.status, 'paused'); assert.equal(before.reason, 'book-repair-planning-unavailable');
  assert.equal(previous.results.length, 1); assert.equal(JSON.parse(previous.results[0].payload).status, 'unavailable');
  f.runner.resume(f.project.id, f.completion.id); await f.runner.wait(f.completion.id); f.verify();
  const after = f.refresh(); assert.equal(after.status, 'paused'); assert.equal(after.reason, before.reason);
  assert.equal(after.step.childId, f.reviewId); assert.equal(after.repairRounds, 0);
  assert.deepEqual(after.usage, before.usage); assert.equal(f.reviewInputs.length, requests);
  assert.deepEqual(planningEvidence(f), previous); assert.equal(f.writingRemotes.length, 0);
  assert.deepEqual(f.store.listAccepted(f.project.id), f.initial);
});

for (const status of ['queued', 'running', 'cancelled'])
test(`parent runner does not reactivate an inactive ${status} review with stale or cancelled ownership`, async t => {
  const f = createCompletionFixture(t); let calls = 0;
  if (status === 'running') {
    const child = f.store.getBookReviewTask(f.project.id, f.reviewId);
    f.store.configureBookReviewExecution(f.project.id, f.reviewId, { connectionId: f.completion.settings.connectionId,
      budget: f.budget, expectedFence: child.fence, restorationGeneration: child.restorationGeneration });
    f.store.claimBookReviewTask(f.project.id, f.reviewId);
  }
  if (status === 'cancelled') f.store.cancelBookReviewTask(f.project.id, f.reviewId);
  else {
    const project = f.store.getProject(f.project.id);
    f.store.updatePolicy(f.project.id, { ...project.policy, maxRevisions: project.policy.maxRevisions + 1 });
  }
  const child = f.store.getBookReviewTask(f.project.id, f.reviewId), before = f.refresh();
  assert.equal(child.status, status); assert.equal(child.current, status === 'cancelled');
  const idle = { assertProjectIdle() {}, isActive() { return false; }, resume() { calls++; }, async wait() {} };
  const runner = new BookCompletionRunner(f.store, idle, idle);
  runner.resume(f.project.id, f.completion.id); await runner.wait(f.completion.id);
  const after = f.refresh();
  assert.equal(after.status, 'paused'); assert.equal(after.reason, status === 'cancelled' ? child.reason : 'book-review-source-changed');
  assert.equal(calls, 0); assert.deepEqual(after.usage, before.usage);
  assert.deepEqual(f.store.getBookReviewTask(f.project.id, f.reviewId), status === 'cancelled' ? child
    : { ...child, status: 'paused', reason: 'book-completion-stopped', fence: child.fence + 1, updatedAt: f.now },
  'The existing parent pause fences its stale child; it does not change the frozen review basis or grant new execution');
  await runner.close();
});

for (const verdict of ['needs-revision', 'complete'])
test(`parent recovers an expired running ${verdict} review without stealing a live lease or repeating completed model work`, { timeout: 60000 }, async t => {
  const repair = verdict === 'needs-revision', connectionId = `chatgpt-${randomUUID()}`;
  const f = await completionFixture(t, { advance: false, connectionId, createConcern: repair });
  const planning = f.store.getBookRepairPlanningProgress(f.project.id, f.run.id);
  assert.equal(planning.required, repair); assert.equal(planning.ready, repair); assert.equal(f.aggregate.finalVerdict, verdict);
  const finalId = f.aggregate.finalResultId, previous = planningEvidence(f), before = f.refresh().usage, calls = f.actual.length;
  f.store.resumeBookReviewTask(f.project.id, f.reviewId);
  const oldLease = f.store.claimBookReviewTask(f.project.id, f.reviewId), child = f.store.getBookReviewTask(f.project.id, f.reviewId);
  assert.equal(child.status, 'running'); assert.equal(child.current, true);
  const reviews = new BookReviewRunner(f.store, { get() { assert.fail('No connection lookup is needed'); } }, {
    get(id) { assert.equal(id, connectionId); },
    async createSession(id) { assert.equal(id, connectionId); return { worker: completionReviewWorker(f, { connectionId }), async drain() {} }; },
  });
  let writers = 0;
  const writing = { assertProjectIdle() {}, isActive() { return false; },
    resume(projectId, jobId) { writers++; f.store.pauseJob(projectId, jobId); }, async wait() {} };
  const runner = new BookCompletionRunner(f.store, writing, reviews);
  t.after(async () => { await runner.close(); await reviews.close(); });
  runner.resume(f.project.id, f.completion.id); await runner.wait(f.completion.id);
  assert.deepEqual(f.store.getBookReviewTask(f.project.id, f.reviewId), child, 'Another live owner cannot be paused or reclaimed');
  assert.equal(f.refresh().step.childId, f.reviewId); assert.equal(writers, 0); assert.equal(f.actual.length, calls);
  assert.deepEqual(f.refresh().usage, before); assert.deepEqual(planningEvidence(f), previous);
  f.now += 30001;
  runner.resume(f.project.id, f.completion.id); await runner.wait(f.completion.id);
  const resumed = f.refresh(), finished = f.store.getBookReviewTask(f.project.id, f.reviewId);
  assert.equal(finished.status, 'paused'); assert.equal(finished.reason, repair ? 'book-needs-revision' : 'book-review-passed'); assert(finished.fence > child.fence);
  assert.throws(() => f.store.heartbeatBookReviewTask(oldLease), { code: 'BOOK_REVIEW_LEASE_LOST' });
  if (repair) {
    assert.equal(resumed.step.kind, 'write'); assert.equal(resumed.repairRounds, 1); assert.equal(writers, 1);
    assert.equal(f.store.getJobRepairContext(f.project.id, resumed.step.childId).source.resultId, finalId);
  } else {
    assert.equal(resumed.status, 'completed'); assert.equal(resumed.reason, 'current-manuscript-review-passed');
    assert.equal(resumed.step.childId, f.reviewId); assert.equal(resumed.repairRounds, 0); assert.equal(writers, 0);
  }
  assert.equal(f.actual.length, calls); assert.deepEqual(resumed.usage, before); assert.deepEqual(planningEvidence(f), previous);
  assert.equal(f.store.getBookAggregateReviewProgress(f.project.id, f.run.id).finalResultId, finalId);
});

test('actual parent runner reviews, publishes a complete revision, re-reviews a fresh basis and finishes only after the new final gate', { timeout: 60000 }, async t => {
  const f = await runnerFixture(t); f.runner.resume(f.project.id, f.completion.id); await f.runner.wait(f.completion.id); f.verify();
  const done = f.refresh(); assert.equal(done.status, 'completed', done.reason); assert.equal(done.reason, 'current-manuscript-review-passed');
  assert.equal(done.repairRounds, 1); assert.equal(done.step.kind, 'review'); assert.notEqual(done.step.childId, f.reviewId);
  const originalReview = f.store.getBookReviewTask(f.project.id, f.reviewId), fresh = f.store.getBookReviewTask(f.project.id, done.step.childId);
  assert.notEqual(fresh.basis.basisHash, originalReview.basis.basisHash); assert.equal(originalReview.current, false); assert.equal(fresh.current, true);
  const synthesis = f.store.getBookReviewSynthesis(f.project.id, fresh.id), final = f.store.getBookAggregateReviewProgress(f.project.id, synthesis.id);
  assert.equal(final.finalVerdict, 'complete'); assert.equal(final.gateAllowed, true);
  assert.equal(f.writingRemotes.length, 1);
  const work = f.writingRemotes[0].workPayloads;
  assert(work.some(input => input.scope.stage === 'apply')); assert(work.some(input => input.scope.stage === 'verify'));
  const rows = JSON.parse(f.store.exportProjectBackup(f.project.id)).rows;
  assert.equal(rows.book_repair_work_requests.length, work.length);
  for (const input of work) {
    const request = rows.book_repair_work_requests.find(row => JSON.parse(row.binding).scopeId === input.scopeId); assert(request);
    assert.deepEqual(JSON.parse(request.binding).input, input);
    const raw = JSON.parse(rows.book_repair_work_received_outputs.find(row => row.request_id === request.id).payload);
    const adopted = rows.book_repair_work_results.find(row => row.request_id === request.id); assert(adopted);
    assert.deepEqual(JSON.parse(raw.toolCalls[0].arguments), JSON.parse(adopted.payload));
    assert(rows.book_repair_work_deliveries.some(row => row.request_id === request.id));
    assert.equal(f.store.getBillingRequest(request.id).snapshot.version, 'billing-request-v7');
    assert.equal(f.store.getBillingRequest(request.id).status, 'succeeded');
  }
  assert.equal(done.usage.totalRequests, f.reviewInputs.length + f.writingRemotes.reduce((sum, remote) => sum + remote.requests.length, 0));
  assert.equal(f.runner.isActive(done.id), false); await f.runner.close(); await f.writing.close(); await f.reviews.close();
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('parent stop during actual repair application keeps the old official book and resumes the same child before fresh full review', { timeout: 60000 }, async t => {
  const entered = deferred(), gate = deferred(); let held = false;
  const f = await runnerFixture(t, { async beforeRepairWork(input) { if (input.scope.stage === 'apply' && !held) { held = true; entered.resolve(); await gate.promise; } } });
  f.runner.resume(f.project.id, f.completion.id); await Promise.race([entered.promise, f.runner.wait(f.completion.id).then(() => { f.verify(); assert.fail(`Writer was not reached: ${f.refresh().reason}`); })]);
  const childId = f.refresh().step.childId, stopping = f.runner.pause(f.project.id, f.completion.id); gate.resolve(); await stopping; f.verify();
  const paused = f.refresh(); assert.equal(paused.status, 'paused'); assert.equal(paused.step.childId, childId);
  assert.deepEqual(f.store.listAccepted(f.project.id), f.initial); assert.equal(f.store.getJob(f.project.id, childId).revision.status, 'staging');
  assert.equal(new Set(f.reviewInputs.map(input => input.taskId ?? input.scope.taskId)).size, 1);
  const historicalRequests = paused.usage.totalRequests, completedPlanning = planningEvidence(f);
  assert.equal(completedPlanning.results.length, 1);
  f.runner.resume(f.project.id, f.completion.id); await f.runner.wait(f.completion.id); f.verify();
  assert.equal(f.refresh().status, 'completed', f.refresh().reason); assert.equal(f.refresh().repairRounds, 1);
  assert.equal(f.store.getJob(f.project.id, childId).revision.status, 'published'); assert(f.refresh().usage.totalRequests > historicalRequests);
  assert.deepEqual(planningEvidence(f), completedPlanning, 'A completed planner never opens another paid page when its writer resumes');
  await f.runner.close(); await f.writing.close(); await f.reviews.close();
});

test('actual completed revision with failed session settlement cannot advance to a fresh review or complete the parent', { timeout: 60000 }, async t => {
  let drains = 0;
  const f = await runnerFixture(t, { extensions: () => ({ catalog() { return { skills: [], tools: [] }; }, async execute() { assert.fail('No extension use'); },
    async drain() { drains++; throw Error('SENSITIVE cleanup uncertainty'); } }) });
  f.runner.resume(f.project.id, f.completion.id); await assert.rejects(f.runner.wait(f.completion.id), { code: 'SESSION_DRAIN_FAILED' }); f.verify();
  const parent = f.refresh(); assert.equal(parent.status, 'paused'); assert.equal(parent.reason, 'SESSION_DRAIN_FAILED'); assert.equal(parent.step.kind, 'write');
  const child = f.store.getJob(f.project.id, parent.step.childId); assert.equal(child.status, 'completed'); assert.equal(child.revision.status, 'published');
  assert.equal(new Set(f.reviewInputs.map(input => input.taskId ?? input.scope.taskId)).size, 1);
  assert.equal(f.runner.isActive(parent.id), true); assert.equal(f.writing.isActive(child.id), true);
  const retry = { requestId: parent.requestId, connectionId: parent.settings.connectionId, budget: parent.settings.budget,
    maxRepairRounds: parent.settings.maxRepairRounds, maxNoProgressRounds: parent.settings.maxNoProgressRounds };
  assert.deepEqual(f.runner.start(f.project.id, retry), parent, 'Retry preserves the durable pause and cannot relaunch the failed join');
  assert.throws(() => f.runner.resume(f.project.id, parent.id), { code: 'BOOK_COMPLETION_BUSY' });
  for (const stop of [() => f.runner.wait(parent.id), () => f.runner.pauseConnections([f.connectionId]), () => f.runner.close(), () => f.runner.close(), () => f.writing.close()])
    await assert.rejects(stop(), error => error.code === 'SESSION_DRAIN_FAILED' && !error.message.includes('SENSITIVE'));
  assert.equal(f.refresh().status, 'paused'); assert.equal(f.refresh().reason, 'SESSION_DRAIN_FAILED'); assert.equal(f.refresh().step.childId, child.id); assert.equal(drains, 1);
  await f.reviews.close();
});

test('repeating start after a lost response reuses the active parent and child while conflicting settings still fail', { timeout: 60000 }, async t => {
  const entered = deferred(), gate = deferred();
  const f = await runnerFixture(t, { async beforeRepairWork(input) { if (input.scope.stage === 'apply') { entered.resolve(); await gate.promise; } } });
  const task = f.refresh(), input = { requestId: task.requestId, connectionId: task.settings.connectionId, budget: task.settings.budget,
    maxRepairRounds: task.settings.maxRepairRounds, maxNoProgressRounds: task.settings.maxNoProgressRounds };
  const first = f.runner.start(f.project.id, input), immediate = f.runner.start(f.project.id, structuredClone(input));
  assert.equal(immediate.id, first.id); assert.equal(immediate.step.childId, first.step.childId);
  await Promise.race([entered.promise, f.runner.wait(first.id).then(() => { f.verify(); assert.fail(`Writer was not reached: ${f.refresh().reason}`); })]);
  const writing = f.refresh(), requestCount = writing.usage.totalRequests;
  assert.deepEqual(f.runner.start(f.project.id, input), writing);
  assert.throws(() => f.runner.start(f.project.id, { ...input, budget: { ...input.budget, maxRequests: input.budget.maxRequests + 1 } }), { code: 'BOOK_COMPLETION_REQUEST_CONFLICT' });
  assert.throws(() => f.runner.start(f.project.id, { ...input, requestId: 'different-request' }), { code: 'BOOK_COMPLETION_BUSY' });
  assert.equal(f.refresh().usage.totalRequests, requestCount); assert.equal(f.writingRemotes.length, 1); assert.equal(f.store.listBookCompletions(f.project.id).length, 1);
  const stopping = f.runner.pause(f.project.id, first.id); gate.resolve(); await stopping; f.verify();
  assert.equal(f.refresh().step.childId, writing.step.childId); assert.deepEqual(f.store.listAccepted(f.project.id), f.initial);
  await f.runner.close(); await f.writing.close(); await f.reviews.close();
});

test('an old failed cleanup cannot pause a parent whose ownership epoch changed during settlement', { timeout: 60000 }, async t => {
  let newer, f;
  f = await runnerFixture(t, { extensions: () => ({ catalog() { return { skills: [], tools: [] }; }, async execute() { assert.fail('No extension use'); },
    async drain() {
      const current = f.refresh(); f.store.pauseBookCompletion(f.project.id, current.id, 'another-owner-pause');
      newer = f.store.resumeBookCompletion(f.project.id, current.id); throw Error('Synthetic late join failure');
    } }) });
  f.runner.resume(f.project.id, f.completion.id); await assert.rejects(f.runner.wait(f.completion.id), { code: 'SESSION_DRAIN_FAILED' }); f.verify();
  assert.equal(newer.status, 'running'); assert.deepEqual(f.refresh(), newer, 'Old expected fence must not overwrite the new owner');
  assert.equal(f.runner.isActive(newer.id), true); assert.equal(f.writing.isActive(newer.step.childId), true);
  await assert.rejects(f.runner.close(), { code: 'SESSION_DRAIN_FAILED' }); await assert.rejects(f.writing.close(), { code: 'SESSION_DRAIN_FAILED' }); await f.reviews.close();
});

test('archival fences the active child and parent runner still joins real writing transports without attempting another parent mutation', { timeout: 60000 }, async t => {
  const entered = deferred(), gate = deferred();
  const f = await runnerFixture(t, { async beforeRepairWork(input) { if (input.scope.stage === 'apply') { entered.resolve(); await gate.promise; } } });
  f.runner.resume(f.project.id, f.completion.id);
  await Promise.race([entered.promise, f.runner.wait(f.completion.id).then(() => { f.verify(); assert.fail(`Writer was not reached: ${f.refresh().reason}`); })]);
  const childId = f.refresh().step.childId;
  f.store.setProjectArchived(f.project.id, true, f.store.getRestoration(f.project.id).fingerprint);
  const archived = f.refresh(); assert.equal(archived.status, 'paused'); assert.equal(archived.reason, 'project-archived');
  const stopped = f.runner.stopProjectRuns(f.project.id); gate.resolve(); await stopped; f.verify();
  const stoppedTask = f.refresh();
  assert.deepEqual({ ...stoppedTask, usage: archived.usage }, archived);
  assert.equal(stoppedTask.usage.totalRequests, archived.usage.totalRequests); assert.equal(stoppedTask.usage.pendingRequests, 0);
  assert.equal(f.runner.isActive(archived.id), false); assert.equal(f.writing.isActive(childId), false);
  assert.deepEqual(f.store.listAccepted(f.project.id), f.initial);
  await f.runner.close(); await f.writing.close(); await f.reviews.close();
});
