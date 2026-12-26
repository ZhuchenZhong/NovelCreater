import assert from 'node:assert/strict';
import test from 'node:test';
import { NovelStore } from '../dist/core/store.js';
import { structurePlanSubmissionSchema } from '../dist/agent/structure-plan-schema.js';
import { structurePlanOperation } from '../dist/agent/structure-plan-provider.js';
import { compileStructurePlanScope, buildStructurePlanPacket } from '../dist/narrative/structure-plan-domain.js';
import { validateStructurePlanWire, inspectStructurePlanDelivery } from '../dist/agent/structure-plan-wire.js';
import { buildChatGptRequest } from '../dist/agent/chatgpt-request-policy.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { Value } from 'typebox/value';
import { seedStructurePlanManuscript, structurePlanResponder, structurePlanTransport } from './helpers/structure-plan-transport.mjs';

const owner = task => ({ fence: task.fence, restorationGeneration: task.restorationGeneration });
const usage = { status: 'known', inputTokens: 100, outputTokens: 30, cachedInputTokens: null, reasoningTokens: null };
const failCode = code => Object.assign(new Error(code), { code });

async function setup(t, connectionId) {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = await seedStructurePlanManuscript(store);
  const task = store.createStructurePlan(project.id, { requestId: 'split-one', instruction: '把首章拆成连续两章，第二章另起稿，旧文仅为编辑素材。',
    connectionId, budget: { maxRequests: 40, maxTotalTokens: 20000, unknownUsagePolicy: 'stop' } });
  return { store, project, task };
}

for (const source of ['api', 'chatgpt', 'copilot']) test(`structure planner ${source}: actual bounded pages produce a private split plan with durable paid evidence`, { timeout: 240000 }, async t => {
  const wire = await structurePlanTransport(t, source, structurePlanResponder()), { store, project, task } = await setup(t, wire.connectionId), pid = project.id;
  const official = () => ({ canon: store.getCanon(pid), chapters: store.listAccepted(pid), plan: store.getActivePlan(pid) });
  const before = official(), controlCapacity = store.getProjectCapacityUsage(pid).structurePlanReserved.frameBytes, sessions = [];
  t.after(async () => { for (const session of sessions) await session.drain(); });
  const start = (host = store, options) => {
    const checked = new Proxy(host, { get(target, name) {
      if (name === 'validateStructurePlanSubmission') return (...args) => {
        try { return target.validateStructurePlanSubmission(...args); }
        catch (error) { t.diagnostic(`Rejected planning action ${args[2]?.action}: ${error.code ?? error.message}\n${error.stack}`); throw error; }
      };
      const value = Reflect.get(target, name); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const session = wire.start(checked, options); sessions.push(session); return session;
  };
  if (source === 'api') {
    const interrupted = new AbortController(); let closed;
    const host = new Proxy(store, { get(target, name) {
      if (name === 'closeStructurePlanRequest') return ticket => {
        target.closeStructurePlanRequest(ticket);
        const request = target.getStructurePlanRequest(pid, ticket.requestId);
        if (JSON.parse(request.binding.packet.text).scope.input.page?.kind === 'source' && !closed) { closed = ticket; interrupted.abort(); }
      };
      const value = Reflect.get(target, name); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const first = start(host), stopped = await first.worker.run(pid, task.id, { signal: interrupted.signal, expected: owner(task) }); await first.drain();
    assert.deepEqual(wire.errors, []); assert.equal(stopped.task.status, 'paused'); assert.ok(closed);
    const pending = store.getStructurePlanHistory(pid, task.id).at(-1); assert.equal(pending.result, null); assert.equal(pending.scope.input.page.kind, 'source');
    const paid = store.getBillingRequest(closed.requestId), raw = store.getStructurePlanReceivedOutput(pid, closed.requestId), total = wire.actual.length;
    assert.equal(paid.status, 'succeeded'); assert.deepEqual(paid.usage, usage); assert.ok(raw.raw.toolCalls.length);
    const retainedCapacity = store.getProjectCapacityUsage(pid).structurePlanReserved;
    assert.ok(retainedCapacity.frameBytes > controlCapacity, 'Closed paid output retains adoption space beyond the task control allowance');
    let credentials = 0, preparations = 0;
    const offline = start(store, { apiKey: async () => { credentials++; throw failCode('SECRET_UNAVAILABLE'); }, prepareRequest: async () => {
      preparations++; assert.equal(store.getStructurePlanHistory(pid, task.id).find(work => work.scope.id === pending.scope.id).result?.requestId, closed.requestId);
      throw failCode('FIXTURE_ELIGIBILITY_UNAVAILABLE');
    } });
    const resumed = store.resumeStructurePlan(pid, task.id, owner(stopped.task));
    const recovered = await offline.worker.run(pid, task.id, { signal: AbortSignal.timeout(30000), expected: owner(resumed) }); await offline.drain();
    assert.equal(recovered.task.status, 'paused'); assert.equal(recovered.task.reason, 'FIXTURE_ELIGIBILITY_UNAVAILABLE');
    assert.equal(credentials, 0); assert.equal(preparations, 1); assert.equal(wire.actual.length, total);
    assert.ok(store.getProjectCapacityUsage(pid).structurePlanReserved.frameBytes < retainedCapacity.frameBytes,
      'Adopted work releases its own allowance; bounded task stop-control space remains reserved');
    assert.equal(recovered.progress.usage.totalRequests, total); assert.deepEqual(store.getBillingRequest(closed.requestId), paid);
    assert.deepEqual(store.getStructurePlanReceivedOutput(pid, closed.requestId), raw); assert.deepEqual(official(), before);
    store.resumeStructurePlan(pid, task.id, owner(recovered.task));
  }
  const current = store.getStructurePlan(pid, task.id), session = start();
  const result = await session.worker.run(pid, task.id, { signal: AbortSignal.timeout(180000), expected: owner(current) }); await session.drain();
  assert.deepEqual(wire.errors, []); assert.equal(result.task.status, 'ready', result.task.reason);
  assert.equal(result.progress.checkpoint.status, 'prepared'); assert.equal(result.progress.pendingScopeId, null);
  assert.equal(result.progress.checkpoint.manifest.outputs.length, 2); assert.deepEqual(result.progress.checkpoint.manifest.outputs.map(output => output.seed), ['draft', 'draft']);
  assert.deepEqual(official(), before, 'Paid planning only creates a private checkpoint; no manuscript publication occurs in the worker');
  const history = store.getStructurePlanHistory(pid, task.id);
  assert.equal(history.length, wire.actual.length); assert.equal(new Set(wire.actual.map(item => item.scope.id)).size, wire.actual.length);
  assert.equal(result.progress.usage.totalRequests, wire.actual.length); assert.equal(result.progress.usage.knownInputTokens, wire.actual.length * 100);
  assert.equal(result.progress.usage.knownOutputTokens, wire.actual.length * 30); assert.equal(result.progress.usage.pendingRequests, 0);
  const pages = wire.actual.filter(item => item.scope.input.page?.kind === 'source').map(item => item.scope.input.page);
  assert.deepEqual(pages.map(page => [page.start, page.end]), [[0, 8000], [8000, 8004]]); assert.equal([...pages[0].text].at(-2), '𠮷');
  for (const work of history) {
    const request = store.getStructurePlanRequest(pid, work.result.requestId), bill = store.getBillingRequest(request.id);
    assert.ok(request.delivery); assert.equal(request.outcome.status, 'succeeded'); assert.equal(bill.snapshot.subject.kind, 'structure-plan');
    assert.deepEqual(bill.usage, usage); assert.equal(bill.snapshot.subject.scopeHash, work.scope.hash);
    const raw = store.getStructurePlanReceivedOutput(pid, request.id); assert.deepEqual(JSON.parse(raw.raw.toolCalls[0].arguments), work.result.submission);
  }
});

test('structure planning schema and ChatGPT tool gate do not accept mixed actions or forged delivery', () => {
  const scope = compileStructurePlanScope({ projectId: 'project', taskId: 'task', inputHash: hash('input') }, 0, hash('prior'), { input: {
    version: 'structure-plan-work-input-v1', instruction: '拆分首章。', basisHash: hash('basis'), minimumStartChapter: 1, sourceChapterCount: 1,
    startChapter: null, nodeNamespace: 'structure-test-', page: null, catalog: null, notes: '', progress: { patches: 0, outputs: 0, deletedSources: 0, readPages: 0 },
  } });
  const schema = structurePlanSubmissionSchema(scope), valid = { version: 'structure-plan-submission-v1', scopeHash: scope.hash, notes: '', action: 'scope', startChapter: 1 };
  assert.equal(Value.Check(schema, valid), true); assert.equal(Value.Check(schema, { ...valid, revisionId: 'secret' }), false);
  const common = { version: valid.version, scopeHash: valid.scopeHash, notes: '' };
  assert.equal(Value.Check(schema, { ...common, action: 'truncate-outputs', count: 0 }), true);
  assert.equal(Value.Check(schema, { ...common, action: 'delete-source', revisionId: 'source', deleted: false }), true);
  assert.equal(Value.Check(schema, { ...common, action: 'read', query: { kind: 'catalog', offset: 0, category: 'proposal' } }), true);
  assert.equal(Value.Check(schema, { ...common, action: 'operations', index: 0, patch: { upsertNodes: [], removeNodes: [], addLinks: [], removeLinks: [] } }), true);
  assert.equal(Value.Check(schema, { ...common, action: 'finish', deleted: false }), false);
  const packet = buildStructurePlanPacket(scope), body = { model: 'fixture-model', input: [{ role: 'user', content: packet.text }],
    tools: [{ type: 'function', name: 'submit_structure_plan', parameters: schema }] };
  const request = buildChatGptRequest(body, 'fixture-model', packet); assert.equal(request.tools[0].tools[0].name, 'submit_structure_plan');
  assert.throws(() => buildChatGptRequest({ ...body, tools: [{ ...body.tools[0], name: 'submit_text' }] }, 'fixture-model', packet));
  assert.throws(() => validateStructurePlanWire({ protocol: 'openai-responses', body: JSON.stringify({ input: [{ role: 'assistant', content: packet.text }] }) }, packet));
  assert.throws(() => inspectStructurePlanDelivery({}, { protocol: 'openai-responses', role: 'user', occurrences: 1 }), error => error.code === 'STRUCTURE_PLAN_DELIVERY_INVALID');
  const fragmentScope = compileStructurePlanScope({ projectId: 'project', taskId: 'task', inputHash: hash('input') }, 0, hash('prior'),
    { input: { ...scope.input, version: 'structure-plan-work-input-v2' } });
  const legacy = structurePlanOperation(scope, (_scope, value) => value), fragment = structurePlanOperation(fragmentScope, (_scope, value) => value);
  assert.match(legacy.instructions, /每批结束后的累计计划都须合法/u);
  assert.match(fragment.instructions, /可以分批暂存尚未完整的结构/u);
  assert.match(fragment.instructions, /首次map-output和finish前/u);
  assert.notEqual(legacy.instructions, fragment.instructions);
});

test('structure planner v2 resumes a paid incomplete swap before credentials and only hands off the complete two-batch graph', { timeout: 240000 }, async t => {
  const wire = await structurePlanTransport(t, 'api', structurePlanResponder('swap'));
  let store = new NovelStore(':memory:'); const stores = [store]; t.after(() => { for (const host of stores) host.close(); });
  const project = await seedStructurePlanManuscript(store, { chapters: 2 }), pid = project.id;
  const before = { accepted: store.listAccepted(pid), plan: store.getActivePlan(pid), jobs: store.listJobs(pid) };
  const task = store.createStructurePlan(pid, { requestId: 'paid-two-batch-swap', instruction: '分两批交换前两章的章位，完整保留旧原稿。',
    connectionId: wire.connectionId, budget: { maxRequests: 60, maxTotalTokens: 20000, unknownUsagePolicy: 'stop' } });
  assert.equal(task.input.version, 'structure-plan-input-v2');
  const sessions = [], stop = new AbortController(); let closed;
  t.after(async () => { for (const session of sessions) await session.drain(); });
  const start = (host = store, options) => {
    const checked = new Proxy(host, { get(target, name) {
      if (name === 'validateStructurePlanSubmission') return (...args) => {
        try { return target.validateStructurePlanSubmission(...args); }
        catch (error) { t.diagnostic(`Swap validation rejected ${args[2]?.action}: ${error.code ?? error.message}`); throw error; }
      };
      const value = Reflect.get(target, name); return typeof value === 'function' ? value.bind(target) : value;
    } });
    const session = wire.start(checked, options); sessions.push(session); return session;
  };
  const interruptedHost = new Proxy(store, { get(target, name) {
    if (name === 'closeStructurePlanRequest') return ticket => {
      target.closeStructurePlanRequest(ticket);
      const raw = target.getStructurePlanReceivedOutput(pid, ticket.requestId);
      const submission = JSON.parse(raw.raw.toolCalls[0].arguments);
      if (!closed && submission.action === 'operations') { closed = ticket; stop.abort(); }
    };
    const value = Reflect.get(target, name); return typeof value === 'function' ? value.bind(target) : value;
  } });
  const first = start(interruptedHost), paused = await first.worker.run(pid, task.id, { signal: stop.signal, expected: owner(task) }); await first.drain();
  assert.deepEqual(wire.errors, []); assert.equal(paused.task.status, 'paused'); assert.ok(closed);
  const pending = store.getStructurePlanHistory(pid, task.id).at(-1);
  assert.equal(pending.result, null); assert.equal(pending.scope.input.version, 'structure-plan-work-input-v2');
  const raw = store.getStructurePlanReceivedOutput(pid, closed.requestId), paid = store.getBillingRequest(closed.requestId), count = wire.requests.length;
  const patch = JSON.parse(raw.raw.toolCalls[0].arguments).patch;
  assert.equal(patch.upsertNodes.find(item => item.node.kind === 'chapter').node.chapter, 2);
  assert.equal(before.plan.nodes.find(node => node.kind === 'chapter' && node.chapter === 2).chapter, 2);
  assert.equal(paid.status, 'succeeded'); assert.deepEqual(paid.usage, usage);
  let credentials = 0;
  const offline = start(store, { apiKey: async () => { credentials++; throw failCode('SECRET_UNAVAILABLE'); }, prepareRequest: async () => {
    assert.equal(store.getStructurePlanHistory(pid, task.id).find(work => work.scope.id === pending.scope.id).result.requestId, closed.requestId);
    throw failCode('FIXTURE_OFFLINE_AFTER_ADOPTION');
  } });
  const resumed = store.resumeStructurePlan(pid, task.id, owner(paused.task));
  const recovered = await offline.worker.run(pid, task.id, { signal: AbortSignal.timeout(30000), expected: owner(resumed) }); await offline.drain();
  assert.equal(recovered.task.reason, 'FIXTURE_OFFLINE_AFTER_ADOPTION'); assert.equal(credentials, 0); assert.equal(wire.requests.length, count);
  assert.deepEqual(store.getBillingRequest(closed.requestId), paid); assert.deepEqual(store.getStructurePlanReceivedOutput(pid, closed.requestId), raw);
  const archive = store.exportProjectBackup(pid);
  store = new NovelStore(':memory:'); stores.push(store); store.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(store.listAccepted(pid), before.accepted); assert.deepEqual(store.getActivePlan(pid), before.plan);
  assert.equal(store.getStructurePlanProgress(pid, task.id).checkpoint, null);
  assert.deepEqual(store.getBillingRequest(closed.requestId), paid); assert.deepEqual(store.getStructurePlanReceivedOutput(pid, closed.requestId), raw);
  assert.equal(wire.requests.length, count, 'Archive replay of an incomplete private fragment makes no model request');
  const restart = store.resumeStructurePlan(pid, task.id, owner(store.getStructurePlan(pid, task.id))), lease = store.claimStructurePlan(pid, task.id, 300000, owner(restart));
  const next = store.prepareStructurePlan(lease); assert.equal(next.input.progress.patches, 1);
  const submission = { version: 'structure-plan-submission-v1', scopeHash: next.hash, notes: '' };
  assert.throws(() => store.validateStructurePlanSubmission(lease, next.id, { ...submission, action: 'finish' }), error => error.code === 'INVALID_NARRATIVE_PLAN');
  const second = before.accepted[1], node = before.plan.nodes.find(item => item.kind === 'chapter' && item.chapter === 2);
  assert.throws(() => store.validateStructurePlanSubmission(lease, next.id, { ...submission, action: 'map-output', output: {
    chapter: 1, nodeId: node.id, seed: 'reuse', sources: [{ revisionId: second.candidateId, textHash: second.textHash, start: 0, end: [...second.text].length }],
  } }), error => error.code === 'INVALID_NARRATIVE_PLAN');
  assert.equal(store.getStructurePlanAdoption(pid, task.id), null);
  assert.throws(() => store.applyStructurePlan(pid, task.id, owner(store.getStructurePlan(pid, task.id))), error => error.code === 'STRUCTURE_PLAN_NOT_READY');
  assert.deepEqual(store.listAccepted(pid), before.accepted); assert.deepEqual(store.getActivePlan(pid), before.plan); assert.deepEqual(store.listJobs(pid), before.jobs);
  store.pauseOwnedStructurePlan(lease, 'continue-second-batch');
  const active = store.resumeStructurePlan(pid, task.id, owner(store.getStructurePlan(pid, task.id))), finalSession = start();
  const result = await finalSession.worker.run(pid, task.id, { signal: AbortSignal.timeout(180000), expected: owner(active) }); await finalSession.drain();
  assert.deepEqual(wire.errors, []); assert.equal(result.task.status, 'ready', result.task.reason);
  assert.equal(result.progress.checkpoint.proposal.patches.length, 2);
  assert.deepEqual(result.progress.checkpoint.manifest.outputs.map(output => output.sources[0].revisionId), before.accepted.toReversed().map(chapter => chapter.candidateId));
  assert.equal(wire.actual.filter(item => item.submission.action === 'operations').length, 2, 'The paid first batch is not purchased again');
  assert.equal(new Set(wire.actual.map(item => item.scope.id)).size, wire.actual.length);
  assert.equal(result.progress.usage.totalRequests, wire.requests.length);
  const applied = store.applyStructurePlan(pid, task.id, owner(result.task));
  assert.equal(applied.task.status, 'writing'); assert.ok(applied.adoption.writerJobId);
  assert.deepEqual(store.listAccepted(pid), before.accepted, 'Handoff alone does not publish either swapped chapter');
});
