import assert from 'node:assert/strict';
import test from 'node:test';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { seedStructurePlanManuscript, structurePlanResponder, structurePlanTransport } from './helpers/structure-plan-transport.mjs';

function assertPublic(value) {
  const inspect = item => {
    if (!item || typeof item !== 'object') return;
    for (const [key, child] of Object.entries(item)) {
      assert(!['input', 'raw', 'token', 'binding', 'ticket', 'leaseToken', 'text', 'originals'].includes(key), `Private field: ${key}`); inspect(child);
    }
  };
  inspect(value);
}

test('HTTP structural instruction automatically plans and publishes zero chapters, preserves old history and bills once', { timeout: 240000 }, async t => {
  const wire = await structurePlanTransport(t, 'api', structurePlanResponder('delete'));
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:', { vault: {
    async protect(value) { return `synthetic:${value}`; }, async unprotect(value) { return value.slice('synthetic:'.length); },
  } });
  const project = await seedStructurePlanManuscript(store), pid = project.id, before = store.listAccepted(pid);
  const originalJobs = store.listJobs(pid), app = await startWorkbench({ store, connections, port: 0 });
  t.after(async () => { await app.close(); connections.close(); store.close(); });
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  const api = async (path, method = 'GET', value) => {
    const response = await fetch(app.url + '/api' + path, { method, headers: { 'X-Novel-Session': token,
      ...(value === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
    return { status: response.status, value: await response.json() };
  };
  const connection = await api('/connections', 'POST', { displayName: '结构改稿本地验证', profile: {
    protocol: 'openai-completions', modelId: 'fixture-model', baseUrl: wire.baseUrl }, apiKey: 'synthetic-http-structure-key' });
  assert.equal(connection.status, 200, JSON.stringify(connection.value));
  const route = `/projects/${pid}/structure-plans`, input = { requestId: 'http-delete-all', instruction: '删除这部小说已经写好的全部章节，保留历史，不编造替代章节。',
    connectionId: connection.value.connection.id, budget: { maxRequests: 30, maxTotalTokens: 10000, unknownUsagePolicy: 'stop' } };
  const started = await api(route, 'POST', input); assert.equal(started.status, 200, JSON.stringify(started.value)); assertPublic(started.value);
  const taskId = started.value.task.id, detail = `${route}/${taskId}`;
  assert.equal((await fetch(app.url + '/api' + detail)).status, 403);
  await app.structurePlanRunner.wait(taskId);
  assert.deepEqual(wire.errors, []);
  const result = await api(detail); assert.equal(result.status, 200, JSON.stringify(result.value)); assertPublic(result.value);
  assert.equal(result.value.task.status, 'completed', result.value.task.reason); assert.equal(result.value.active, false);
  assert.ok(result.value.adoption.publicationId); assert.equal(result.value.adoption.writerJobId, null);
  assert.deepEqual(store.listAccepted(pid), []); assert.equal(store.getProject(pid).canonRevision, 0);
  assert.deepEqual(store.listJobs(pid), originalJobs, 'Zero output publication never invents a one-chapter writer');
  const proposal = await api(`${detail}/proposal?offset=0&limit=1`); assert.equal(proposal.status, 200); assertPublic(proposal.value);
  assert.equal(proposal.value.finalChapterCount, 0); assert.equal(proposal.value.deletedChapterCount, 1); assert.deepEqual(proposal.value.items, []);
  const versions = await api(`/projects/${pid}/chapters/1/versions`); assert.equal(versions.status, 200, JSON.stringify(versions.value));
  assert.equal(versions.value.currentCandidateId, null); assert.equal(versions.value.versions[0].candidateId, before[0].candidateId);
  const billing = await api(`/billing?projectId=${pid}&structurePlanTaskId=${taskId}&limit=50`); assert.equal(billing.status, 200, JSON.stringify(billing.value));
  assert.equal(billing.value.rows.length, wire.actual.length);
  assert.equal(result.value.usage.totalRequests, wire.actual.length); assert.equal(result.value.usage.knownInputTokens, wire.actual.length * 100);
  assert.equal(result.value.usage.knownOutputTokens, wire.actual.length * 30); assert.equal(result.value.usage.pendingRequests, 0);
  for (const bill of billing.value.rows) {
    assert.equal(bill.subject.kind, 'structure-plan'); assert.equal(bill.subject.taskId, taskId);
    assert.equal(bill.status, 'succeeded'); assert.equal(bill.usage.status, 'known');
  }
  const count = wire.actual.length, again = await api(route, 'POST', input);
  assert.equal(again.status, 200); assert.deepEqual(again.value, result.value); assert.equal(wire.actual.length, count);
  const conflict = await api(route, 'POST', { ...input, instruction: '另一项改稿要求' }); assert.equal(conflict.value.error.code, 'STRUCTURE_PLAN_REQUEST_CONFLICT');
  const stale = await api(`${detail}/resume`, 'POST', { expected: { ...result.value.expectation, fence: result.value.expectation.fence + 1 } });
  assert.equal(stale.value.error.code, 'STRUCTURE_PLAN_OWNER_CHANGED'); assert.equal(wire.actual.length, count);
  const listed = await api(`${route}?offset=0&limit=5`); assert.equal(listed.status, 200); assert.equal(listed.value.items.length, 1); assertPublic(listed.value);
  const archive = store.exportProjectBackup(pid); assert.equal(store.inspectProjectBackup(archive).project.id, pid);
});

test('HTTP split instruction runs the real parent planner and two-chapter writer through one-budget publication', { timeout: 300000 }, async t => {
  const fixture = new FixtureProvider(), contexts = new Map(), phases = [], pages = [];
  const written = ['第一章。雨停后，修伞人站到门外。', '第二章。灯亮了，他把伞递还给老顾。'];
  const writer = async payload => {
    if (payload.version === 'structure-source-page-v1') {
      const context = contexts.get(payload.scopeId); assert.ok(context); assert.ok([...payload.text].length <= 4000);
      const source = context.revision.output.sources.find(item => item.revisionId === payload.revisionId);
      assert.ok(payload.start >= source.start && payload.end <= source.end); pages.push({ chapter: context.chapter, start: payload.start, end: payload.end });
      return payload.nextStart === null ? { name: 'submit_text', args: { text: written[context.chapter - 1] } }
        : { name: 'read_structure_source', args: { revisionId: payload.revisionId, start: payload.nextStart, limit: 4000 } };
    }
    assert.equal(payload.context.revision.version, 'structure-revision-run-v1'); assert.equal('original' in payload.context.revision, false);
    assert.equal(payload.context.revision.output.seed, 'draft'); phases.push([payload.operation, payload.context.chapter, payload.kind ?? null]);
    if (payload.operation === 'replan') return { name: 'submit_replan', args: await fixture.replan(payload.context, new AbortController().signal) };
    if (payload.operation === 'draft') {
      assert.ok(payload.context.structureSource); contexts.set(payload.context.structureSource.id, payload.context);
      assert.equal(payload.context.revision.output.sources.length, 1);
      const source = payload.context.revision.output.sources[0];
      return { name: 'read_structure_source', args: { revisionId: source.revisionId, start: source.start, limit: 4000 } };
    }
    if (payload.operation === 'review') return { name: 'submit_review', args: { status: 'pass', issues: [], summary: '离线机制验收，不评价真实文学质量。',
      ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) } };
    throw Error(`Unexpected writer operation ${payload.operation}`);
  };
  const wire = await structurePlanTransport(t, 'api', structurePlanResponder('split'), { writing: writer });
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:', { vault: {
    async protect(value) { return `synthetic:${value}`; }, async unprotect(value) { return value.slice('synthetic:'.length); },
  } });
  const project = await seedStructurePlanManuscript(store), pid = project.id, original = store.listAccepted(pid)[0];
  const app = await startWorkbench({ store, connections, port: 0 });
  t.after(async () => { await app.close(); connections.close(); store.close(); });
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  const api = async (path, method = 'GET', value) => {
    const response = await fetch(app.url + '/api' + path, { method, headers: { 'X-Novel-Session': token,
      ...(value === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
    return { status: response.status, value: await response.json() };
  };
  const connection = await api('/connections', 'POST', { displayName: '结构父任务和正文同预算', profile: {
    protocol: 'openai-completions', modelId: 'fixture-model', baseUrl: wire.baseUrl }, apiKey: 'synthetic-http-split-key' });
  assert.equal(connection.status, 200, JSON.stringify(connection.value));
  const route = `/projects/${pid}/structure-plans`, input = { requestId: 'http-split-two', instruction: '把已经写好的第一章拆成两章并重新写作，完整保留旧稿历史。',
    connectionId: connection.value.connection.id, budget: { maxRequests: 80, maxTotalTokens: 20000, unknownUsagePolicy: 'stop' } };
  const started = await api(route, 'POST', input); assert.equal(started.status, 200, JSON.stringify(started.value)); assertPublic(started.value);
  const taskId = started.value.task.id;
  await app.structurePlanRunner.wait(taskId);
  assert.deepEqual(wire.errors, []);
  const result = await api(`${route}/${taskId}`); assert.equal(result.status, 200); assertPublic(result.value);
  const writerId = result.value.adoption?.writerJobId;
  const writerState = writerId ? store.getJob(pid, writerId) : null;
  t.diagnostic(`parent=${result.value.task.status}/${result.value.task.reason}; writer=${writerState?.status ?? 'not-started'}/${writerState?.reason ?? ''}; planner=${wire.actual.length}; all=${wire.requests.length}`);
  assert.equal(result.value.task.status, 'completed', result.value.task.reason); assert.ok(writerId); assert.equal(result.value.active, false);
  const job = store.getJob(pid, writerId); assert.equal(job.status, 'completed', job.reason); assert.equal(job.completedChapters, 2);
  assert.equal(app.runner.isActive(writerId), false); assert.equal(app.structurePlanRunner.isActive(taskId), false);
  assert.deepEqual(store.listAccepted(pid).map(chapter => chapter.text), written);
  assert.notEqual(store.listAccepted(pid)[0].candidateId, original.candidateId);
  assert.equal(store.getCandidate(pid, original.candidateId).text, original.text);
  assert.ok(store.listChapterVersions(pid, 1).some(version => version.candidateId === original.candidateId && version.text === original.text));
  assert.deepEqual(phases.filter(([phase]) => phase === 'draft').map(([, chapter]) => chapter), [1, 2]);
  assert.deepEqual(phases.filter(([phase]) => phase === 'review').map(([, chapter, kind]) => [chapter, kind]), [[1, 'continuity'], [1, 'state'], [2, 'continuity'], [2, 'state']]);
  assert.deepEqual(pages, [{ chapter: 1, start: 0, end: 4000 }, { chapter: 2, start: 4000, end: 8000 }, { chapter: 2, start: 8000, end: 8004 }]);
  assert.deepEqual(store.getModelBudget(pid, writerId), input.budget);
  assert.throws(() => store.setModelBudget(pid, writerId, { ...input.budget, maxRequests: 81 }), error => error.code === 'STRUCTURE_PLAN_BUDGET_FIXED');
  const billing = await api(`/billing?projectId=${pid}&structurePlanTaskId=${taskId}&limit=50`); assert.equal(billing.status, 200, JSON.stringify(billing.value));
  assert.equal(billing.value.rows.length, wire.requests.length); assert.equal(billing.value.summary.totalRequests, wire.requests.length);
  assert.equal(billing.value.rows.filter(row => row.subject.kind === 'structure-plan').length, wire.actual.length);
  assert.ok(billing.value.rows.some(row => row.subject.kind === 'writing-job' && row.jobId === writerId));
  assert.ok(billing.value.rows.every(row => row.status === 'succeeded' && row.usage.status === 'known'));
  assert.equal(result.value.usage.totalRequests, wire.requests.length); assert.equal(result.value.usage.knownInputTokens, wire.requests.length * 100);
  assert.equal(result.value.usage.knownOutputTokens, wire.requests.length * 30); assert.equal(result.value.usage.pendingRequests, 0);
  const reservations = store.getProjectCapacityReservations(pid); assert.equal(reservations.openOutputChannels, 0); assert.equal(reservations.openModelChannels, 0);
  const archive = JSON.parse(store.exportProjectBackup(pid));
  const publication = archive.rows.structure_revision_publications.map(row => JSON.parse(row.payload)).find(item => item.writerJobId === writerId);
  assert.ok(publication); assert.equal(publication.outputs.length, 2); assert.equal(publication.manifestHash, result.value.adoption.manifestHash);
  assert.equal(archive.rows.structure_writing_adoptions.filter(row => row.job_id === writerId).length, 2);
  assert.equal(store.inspectProjectBackup(JSON.stringify(archive)).project.chapters, 2);
  const total = wire.requests.length, replay = await api(route, 'POST', input); assert.equal(replay.status, 200); assert.deepEqual(replay.value, result.value);
  assert.equal(wire.requests.length, total, 'The same parent request cannot start another plan or writer');
});

async function startSwapWorkbench(t, mode) {
  const fixture = new FixtureProvider(), phases = [], validationErrors = [];
  const wire = await structurePlanTransport(t, 'api', structurePlanResponder(mode), { writing: async payload => {
    assert.equal(payload.context.revision.version, 'structure-revision-run-v1');
    assert.equal(payload.context.revision.output.seed, 'reuse'); phases.push([payload.operation, payload.context.chapter, payload.kind ?? null]);
    if (payload.operation === 'replan') return { name: 'submit_replan', args: await fixture.replan(payload.context, new AbortController().signal) };
    if (payload.operation === 'review') return { name: 'submit_review', args: { status: 'pass', issues: [], summary: '离线交换章位与发布验收，不评价文学质量。',
      ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) } };
    throw Error(`Reuse must not purchase a draft: ${payload.operation}`);
  } });
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:', { vault: {
    async protect(value) { return `synthetic:${value}`; }, async unprotect(value) { return value.slice('synthetic:'.length); },
  } });
  const project = await seedStructurePlanManuscript(store, { chapters: 2 }), pid = project.id;
  const before = { accepted: store.listAccepted(pid), plan: store.getActivePlan(pid), jobs: store.listJobs(pid) };
  const checked = new Proxy(store, { get(target, name) {
    if (name === 'validateStructurePlanSubmission') return (...args) => {
      try { return target.validateStructurePlanSubmission(...args); }
      catch (error) { validationErrors.push({ action: args[2]?.action, code: error.code }); throw error; }
    };
    const value = Reflect.get(target, name); return typeof value === 'function' ? value.bind(target) : value;
  } });
  const app = await startWorkbench({ store: checked, connections, port: 0 });
  t.after(async () => { await app.close(); connections.close(); store.close(); });
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  const api = async (path, method = 'GET', value) => {
    const response = await fetch(app.url + '/api' + path, { method, headers: { 'X-Novel-Session': token,
      ...(value === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(value === undefined ? {} : { body: JSON.stringify(value) }) });
    return { status: response.status, value: await response.json() };
  };
  const connection = await api('/connections', 'POST', { displayName: '多批换序本地验证', profile: {
    protocol: 'openai-completions', modelId: 'fixture-model', baseUrl: wire.baseUrl }, apiKey: 'synthetic-http-swap-key' });
  assert.equal(connection.status, 200, JSON.stringify(connection.value));
  const route = `/projects/${pid}/structure-plans`, input = { requestId: `http-${mode}`, instruction: '分两批交换前两章章位；复用原文并重新审稿。未闭合提案不得发布。',
    connectionId: connection.value.connection.id, budget: { maxRequests: 80, maxTotalTokens: 20000, unknownUsagePolicy: 'stop' } };
  const started = await api(route, 'POST', input); assert.equal(started.status, 200, JSON.stringify(started.value)); assertPublic(started.value);
  const taskId = started.value.task.id;
  await app.structurePlanRunner.wait(taskId); assert.deepEqual(wire.errors, []);
  const result = await api(`${route}/${taskId}`); assert.equal(result.status, 200, JSON.stringify(result.value)); assertPublic(result.value);
  return { wire, store, app, api, pid, before, phases, validationErrors, route, input, taskId, result: result.value };
}

test('HTTP v2 stages two incomplete swap batches then publishes the real reused writer only after complete mapping', { timeout: 300000 }, async t => {
  const { wire, store, app, api, pid, before, phases, validationErrors, route, input, taskId, result } = await startSwapWorkbench(t, 'swap');
  const writerId = result.adoption?.writerJobId;
  t.diagnostic(`swap parent=${result.task.status}/${result.task.reason}; planner=${wire.actual.length}; requests=${wire.requests.length}`);
  assert.equal(result.task.status, 'completed', `${result.task.reason}; ${JSON.stringify(validationErrors)}`); assert.ok(writerId); assert.equal(result.active, false);
  assert.equal(store.getStructurePlan(pid, taskId).input.version, 'structure-plan-input-v2');
  assert.ok(wire.actual.every(item => item.scope.input.version === 'structure-plan-work-input-v2'));
  const operations = wire.actual.filter(item => item.submission.action === 'operations');
  assert.deepEqual(operations.map(item => item.submission.patch.upsertNodes.find(change => change.node.kind === 'chapter').node.chapter), [2, 1]);
  assert.equal(operations[1].scope.input.progress.patches, 1, 'The first incomplete batch was durably adopted before the second request');
  assert.deepEqual(wire.actual.filter(item => item.submission.action === 'map-output').map(item => item.scope.input.progress.patches), [2, 2]);
  assert.equal(store.getJob(pid, writerId).status, 'completed'); assert.equal(app.runner.isActive(writerId), false);
  assert.deepEqual(store.listAccepted(pid).map(chapter => chapter.text), before.accepted.toReversed().map(chapter => chapter.text));
  for (const original of before.accepted) assert.equal(store.getCandidate(pid, original.candidateId).text, original.text);
  assert.equal(phases.some(([phase]) => phase === 'draft'), false);
  assert.deepEqual(phases.filter(([phase]) => phase === 'review').map(([, chapter, kind]) => [chapter, kind]), [[1, 'continuity'], [1, 'state'], [2, 'continuity'], [2, 'state']]);
  assert.equal(result.usage.totalRequests, wire.requests.length); assert.equal(result.usage.pendingRequests, 0);
  const billing = await api(`/billing?projectId=${pid}&structurePlanTaskId=${taskId}&limit=50`); assert.equal(billing.status, 200);
  assert.equal(billing.value.summary.totalRequests, wire.requests.length);
  assert.ok(billing.value.rows.some(row => row.subject.kind === 'writing-job' && row.jobId === writerId));
  const total = wire.requests.length, replay = await api(route, 'POST', input); assert.equal(replay.status, 200); assert.deepEqual(replay.value, result); assert.equal(wire.requests.length, total);
  assert.equal(store.inspectProjectBackup(store.exportProjectBackup(pid)).project.chapters, 2);
});

test('HTTP v2 keeps the paid invalid final graph without handoff or publication', { timeout: 240000 }, async t => {
  const { wire, store, pid, before, phases, validationErrors, taskId, result } = await startSwapWorkbench(t, 'incomplete-swap');
  assert.equal(result.task.status, 'paused'); assert.equal(result.task.reason, 'structure-plan-provider-failed'); assert.equal(result.active, false);
  assert.ok(validationErrors.some(error => error.action === 'finish' && error.code === 'INVALID_NARRATIVE_PLAN'), JSON.stringify(validationErrors));
  assert.equal(result.adoption, null); assert.deepEqual(phases, []);
  assert.deepEqual(store.listAccepted(pid), before.accepted); assert.deepEqual(store.getActivePlan(pid), before.plan); assert.deepEqual(store.listJobs(pid), before.jobs);
  const history = store.getStructurePlanHistory(pid, taskId), pending = history.at(-1);
  assert.equal(history.filter(work => work.result?.submission.action === 'operations').length, 1);
  assert.equal(pending.scope.input.progress.patches, 1); assert.equal(pending.result, null);
  assert.equal(wire.actual.at(-1).submission.action, 'finish');
  const bills = store.listBillingRequests({ projectId: pid, structurePlanTaskId: taskId, limit: 50 });
  const paid = bills.rows.find(row => store.getStructurePlanRequest(pid, row.id).binding.scopeId === pending.scope.id);
  assert.ok(paid); assert.equal(paid.status, 'succeeded'); assert.equal(paid.usage.status, 'known');
  const raw = store.getStructurePlanReceivedOutput(pid, paid.id); assert.equal(JSON.parse(raw.raw.toolCalls[0].arguments).action, 'finish');
  assert.throws(() => store.applyStructurePlan(pid, taskId, result.expectation), error => error.code === 'STRUCTURE_PLAN_NOT_READY');
  assert.equal(result.usage.totalRequests, wire.requests.length); assert.equal(result.usage.pendingRequests, 0);
  assert.equal(store.inspectProjectBackup(store.exportProjectBackup(pid)).project.chapters, 2);
});
