import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { CopilotClient, RuntimeConnection } from '@github/copilot-sdk';
import { CopilotLiteraryProvider } from '../dist/agent/copilot-literary-provider.js';
import { createCopilotWritingSession, validateCopilotConnectionProfile } from '../dist/agent/copilot-writing-session.js';
import { listCopilotModels } from '../dist/agent/copilot-models.js';
import { createCopilotTokenProvider, COPILOT_TOKEN_MINIMUM_MS } from '../dist/agent/copilot-token-provider.js';
import { CopilotCleanupError, copilotBundledRuntimePath, retainCopilotProcess, discardCopilotStderr, stopCopilotRuntime } from '../dist/agent/copilot-runtime-compat.js';
import { planningContext, mergePlanExpansion } from '../dist/agent/literary-planning.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';

const modelId = 'gpt-4.1', secret = 'gho_synthetic_only_no_account';
const manuscript = '𠮷宁将铜钥匙收入袖中，推开旧屋的门。';
const signal = () => new AbortController().signal;
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
function authorization() {
  const controller = new AbortController();
  return { logout() { controller.abort(); }, async useAccessToken(_id, operation, caller) {
    const current = AbortSignal.any([controller.signal, ...(caller ? [caller] : [])]);
    current.throwIfAborted(); const value = await operation(secret, current, { expiresAt: null }); current.throwIfAborted(); return value;
  } };
}
function completion(name, args) {
  return Response.json({ id: 'synthetic-response', model: modelId, object: 'chat.completion', created: 1,
    choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
      tool_calls: [{ id: 'call-1', type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }],
    usage: { prompt_tokens: 120, completion_tokens: 37, prompt_tokens_details: { cached_tokens: 41 }, completion_tokens_details: { reasoning_tokens: 9 } } });
}
function readPayload(body) {
  const tool = body.messages.find(message => message.role === 'tool');
  return tool ? JSON.parse(typeof tool.content === 'string' ? tool.content : tool.content.map(item => item.text).join('')) : undefined;
}
function offline(fetcher) { return { experimental: true, timeoutMs: 10_000, testOnly: {
  provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic' }, fetch: fetcher,
} }; }
async function temporary(t) {
  const directory = await mkdtemp(join(tmpdir(), 'novelcreater-copilot-integration-'));
  t.after(async () => {
    const scope = relative(tmpdir(), directory); assert.ok(scope.startsWith('novelcreater-copilot-integration-') && !isAbsolute(scope) && !scope.startsWith('..'));
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  return directory;
}

test('native Copilot plans a required job and completes writing through the production session and durable SQLite ledger', async t => {
  let store; t.after(() => store?.close());
  const directory = await temporary(t), path = join(directory, 'novel.sqlite');
  store = new NovelStore(path);
  const project = store.createProject({ title: '规划闭环', brief: '离线夹具，不评估文学质量。', genres: ['悬疑'] });
  const profile = { id: 'copilot-connection', accountId: 'fixture-account', modelId };
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', connectionId: profile.id });
  let calls = 0, namespace; const operations = [];
  const options = offline(async (_url, init) => {
    calls++; const body = JSON.parse(init.body); assert.equal(body.model, modelId);
    const payload = readPayload(body);
    if (!payload) return completion('read_context', {});
    assert.equal(payload.context.project.id, project.id); operations.push(payload.operation);
    if (payload.operation === 'plan') {
      assert.deepEqual(body.tools.map(tool => tool.function.name).sort(), ['read_canon_source', 'read_context', 'search_canon', 'search_network', 'search_plan', 'submit_plan']);
      namespace = payload.context.planning.nodeNamespace;
      return completion('submit_plan', await new FixtureProvider().plan(payload.context, signal()));
    }
    assert.ok(payload.context.narrative.text); assert.ok(payload.context.narrative.contextId);
    if (payload.operation === 'draft') return completion('submit_text', { text: manuscript });
    return completion('submit_review', { status: 'pass', issues: [], summary: '离线验收',
      ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) });
  });
  const session = createCopilotWritingSession(store, profile, authorization(), options);
  profile.id = 'mutated'; profile.modelId = 'mutated'; options.testOnly.provider.baseUrl = 'http://127.0.0.1:8/v1';
  const result = await session.worker.run(project.id, job.id); await session.drain();
  assert.equal(result.status, 'completed', `Job blocked: ${result.reason ?? 'no reason'}`); assert.equal(calls, 8);
  assert.deepEqual(operations, ['plan', 'draft', 'review', 'review']);
  assert.ok(store.getActivePlan(project.id).nodes.every(node => node.id.startsWith(namespace)));
  assert.equal(store.getActivePlan(project.id).nodes.filter(node => node.kind === 'chapter').length, 8);
  assert.equal(store.listAccepted(project.id)[0].text, manuscript);
  const requests = store.listModelRequests(project.id, job.id);
  assert.equal(requests.length, 8); assert.ok(requests.every(request => request.protocol === 'copilot-sdk' && request.connectionId === 'copilot-connection' && request.modelId === modelId && request.status === 'settled'));
  const bills = requests.map(request => store.getBillingRequest(request.id));
  assert.ok(bills.every(row => row.source === 'copilot' && row.mode === 'subscription' && row.cost.amount === null));
  assert.deepEqual(bills.map(row => row.activity.operation), ['plan', 'plan', 'draft', 'draft', 'review', 'review', 'review', 'review']);
  assert.equal(store.listBillingRequests().summary.subscriptionRequests, 8);
  assert.deepEqual(store.getModelUsage(project.id, job.id), { totalRequests: 8, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 960, knownOutputTokens: 296 });
  assert.equal(JSON.stringify(requests).includes(secret), false);
  store.close(); store = new NovelStore(path);
  assert.equal(store.getJob(project.id, job.id).status, 'completed'); assert.equal(store.listAccepted(project.id)[0].text, manuscript);
  assert.equal(store.getCandidateContext(project.id, store.listAccepted(project.id)[0].candidateId).ready, true);
  const received = store.listReceivedModelSubmissions(project.id, { jobId: job.id });
  assert.equal(received.total, 4, 'Native SDK creative receipts survive reopening the database');
  const draftReceipt = received.items.find(item => item.operation === 'draft');
  assert.equal(store.getReceivedModelSubmission(project.id, draftReceipt.id).calls[0].payload.text, manuscript);
  assert.ok(received.items.every(item => item.status === 'received' && !Object.hasOwn(item, 'calls')));
});

test('native Copilot replans a staged suffix through the production session, with every HTTP attempt durably counted', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '修订原生循环', brief: '离线脚本证明隔离和预算，不评价文学质量。', genres: ['悬疑'] });
  const first = store.createJob(project.id, 2, { inceptionMode: 'legacy' });
  assert.equal((await new ChapterWorker(store, new FixtureProvider()).run(project.id, first.id)).status, 'completed');
  const originals = store.listAccepted(project.id), oldPlan = store.getActivePlan(project.id);
  const job = store.createRevisionJob(project.id, { chapter: 1, expectedCandidateId: originals[0].candidateId, instruction: '将第一章改为铜钥匙的短场景。', replacementText: manuscript });
  const operations = []; let calls = 0;
  const session = createCopilotWritingSession(store, { id: 'copilot-revision', accountId: 'fixture', modelId }, authorization(), offline(async (_url, init) => {
    calls++; const body = JSON.parse(init.body), payload = readPayload(body);
    if (!payload) return completion('read_context', {});
    assert.deepEqual(store.listAccepted(project.id), originals); assert.deepEqual(store.getActivePlan(project.id), oldPlan);
    assert.equal(payload.context.revision.requestId, job.id); operations.push([payload.operation, payload.context.chapter]);
    if (payload.operation === 'replan') {
      assert.deepEqual(body.tools.map(tool => tool.function.name).sort(), ['read_canon_source', 'read_context', 'search_canon', 'search_network', 'submit_replan']);
      return completion('submit_replan', await new FixtureProvider().replan(payload.context, signal()));
    }
    assert.equal(payload.operation, 'review');
    assert.equal(payload.candidate.text, payload.context.chapter === 1 ? manuscript : originals[1].text);
    return completion('submit_review', { status: 'pass', issues: [], summary: '离线复核', ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) });
  }));
  const result = await session.worker.run(project.id, job.id); await session.drain();
  assert.equal(result.status, 'completed'); assert.equal(calls, 12);
  assert.deepEqual(operations, [['replan', 1], ['review', 1], ['review', 1], ['replan', 2], ['review', 2], ['review', 2]]);
  assert.equal(store.listAccepted(project.id)[0].text, manuscript);
  assert.ok(store.listAccepted(project.id).every((chapter, index) => chapter.candidateId !== originals[index].candidateId));
  assert.deepEqual(store.getModelUsage(project.id, job.id), { totalRequests: 12, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 1440, knownOutputTokens: 444 });
  assert.ok(store.listModelRequests(project.id, job.id).every(request => request.status === 'settled' && request.protocol === 'copilot-sdk'));
});

test('native replan obeys the persistent request cap without changing the published book', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '修订预算', brief: '离线', genres: ['悬疑'] });
  const first = store.createJob(project.id, 1, { inceptionMode: 'legacy' });
  assert.equal((await new ChapterWorker(store, new FixtureProvider()).run(project.id, first.id)).status, 'completed');
  const original = store.listAccepted(project.id)[0], plan = store.getActivePlan(project.id);
  const job = store.createRevisionJob(project.id, { chapter: 1, expectedCandidateId: original.candidateId, instruction: '调整开头', budget: { maxRequests: 1, unknownUsagePolicy: 'stop' } });
  let calls = 0;
  const session = createCopilotWritingSession(store, { id: 'c', accountId: 'a', modelId }, authorization(), offline(async () => { calls++; return completion('read_context', {}); }));
  const result = await session.worker.run(project.id, job.id); await session.drain();
  assert.equal(result.reason, 'model-request-limit'); assert.equal(calls, 1); assert.equal(store.hasChapterReplan(project.id, job.id, 1), false);
  assert.deepEqual(store.listAccepted(project.id), [original]); assert.deepEqual(store.getActivePlan(project.id), plan);
});

test('native planner corrects an incomplete append and never returns host-renamed IDs as model symbols', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '规划纠错', brief: '夹具', genres: ['悬疑'] });
  const context = planningContext(project, store.getCanon(project.id), [], 1, null); let calls = 0;
  const provider = new CopilotLiteraryProvider({ ...offline(async () => {
    calls++;
    if (calls === 1) return completion('read_context', {});
    const plan = await new FixtureProvider().plan(context, signal());
    if (calls === 2) plan.nodes = plan.nodes.filter(node => node.kind !== 'scene');
    return completion('submit_plan', plan);
  }), modelId, accountId: 'fixture', authorization: authorization(), hooks: { beforeRequest: async () => `r-${calls}`, afterRequest: async () => {} } });
  const expansion = await provider.plan(context, signal()); await provider.drain();
  assert.equal(calls, 3); assert.ok(expansion.nodes.every(node => !node.id.startsWith(context.planning.nodeNamespace)));
  assert.ok(mergePlanExpansion(context, expansion, null).nodes.every(node => node.id.startsWith(context.planning.nodeNamespace)));
});

test('production Copilot session preserves the durable request-cap reason before the second planning HTTP', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '预算', brief: '夹具', genres: ['悬疑'] });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', budget: { maxRequests: 1, unknownUsagePolicy: 'stop' } }); let calls = 0;
  const session = createCopilotWritingSession(store, { id: 'c', accountId: 'a', modelId }, authorization(), offline(async () => { calls++; return completion('read_context', {}); }));
  const result = await session.worker.run(project.id, job.id); await session.drain();
  assert.equal(result.status, 'blocked'); assert.equal(result.reason, 'model-request-limit'); assert.equal(calls, 1);
  assert.equal(store.getActivePlan(project.id), null); assert.equal(store.listAccepted(project.id).length, 0);
  assert.equal(store.listModelRequests(project.id, job.id).length, 1);
});

test('cancel during native planning drains a reserved request and a late model result cannot persist a plan', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '取消', brief: '夹具', genres: ['悬疑'] }), job = store.createJob(project.id, 1, { inceptionMode: 'legacy' });
  const arrived = deferred(), late = deferred(), stop = new AbortController();
  const session = createCopilotWritingSession(store, { id: 'c', accountId: 'a', modelId }, authorization(), offline(async () => { arrived.resolve(); return late.promise; }));
  const run = session.worker.run(project.id, job.id, { signal: stop.signal });
  await arrived.promise; stop.abort(); assert.equal((await run).status, 'paused'); await session.drain();
  late.resolve(completion('submit_text', { text: 'late' }));
  assert.equal(store.getActivePlan(project.id), null); assert.equal(store.listAccepted(project.id).length, 0);
  assert.deepEqual(store.listModelRequests(project.id, job.id)[0].outcome, { status: 'cancelled', usage: { status: 'unknown' }, errorCode: 'CANCELLED' });
});

test('production Copilot session keeps reported usage for malformed tool arguments without adopting a draft', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '畸形结果计费', brief: '完整用量与业务结果采用独立。', genres: ['悬疑'] });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' }); let calls = 0;
  const session = createCopilotWritingSession(store, { id: 'c', accountId: 'a', modelId }, authorization(), offline(async () => {
    calls++; if (calls === 1) return completion('read_context', {});
    const body = await completion('submit_text', { text: manuscript }).json();
    body.choices[0].message.tool_calls[0].function.arguments = '{"text":"unterminated';
    return Response.json(body);
  }));
  const result = await session.worker.run(project.id, job.id); await session.drain();
  assert.equal(result.status, 'blocked'); assert.equal(calls, 2); assert.deepEqual(store.listAccepted(project.id), []);
  assert.equal(store.listReceivedModelSubmissions(project.id, { jobId: job.id }).total, 0);
  const requests = store.listModelRequests(project.id, job.id), failed = requests.find(row => row.outcome.status === 'failed');
  assert.equal(requests.length, 2); assert(failed);
  assert.deepEqual(failed.outcome, { status: 'failed', errorCode: 'PROTOCOL_ERROR',
    usage: { status: 'known', inputTokens: 120, outputTokens: 37, cachedInputTokens: 41, reasoningTokens: 9 } });
  const bill = store.getBillingRequest(failed.id);
  assert.equal(bill.status, 'failed'); assert.deepEqual(bill.usage, failed.outcome.usage); assert.equal(bill.cost.amount, null);
  assert.deepEqual(store.getModelUsage(project.id, job.id), { totalRequests: 2, pendingRequests: 0, unknownRequests: 0,
    knownInputTokens: 240, knownOutputTokens: 74 });
});

for (const terminal of ['failed', 'incomplete'])
test(`production Copilot Responses preserves usage from ${terminal} terminal without adopting output`, async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '失败终态计量', brief: '已返回用量独立于结果采用。', genres: ['悬疑'] });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' }); let calls = 0;
  const known = { input_tokens: 120, output_tokens: 37,
    input_tokens_details: { cached_tokens: 41 }, output_tokens_details: { reasoning_tokens: 9 } };
  const options = offline(async () => {
    calls++;
    if (calls === 1) return Response.json({ id: 'context-response', object: 'response', status: 'completed', model: modelId,
      output: [{ type: 'function_call', call_id: 'context-call', name: 'read_context', arguments: '{}' }], usage: known });
    const frame = { type: `response.${terminal}`, response: { status: terminal, usage: known,
      output: [{ type: 'function_call', call_id: 'rejected-draft', name: 'submit_text', arguments: JSON.stringify({ text: manuscript }) }] } };
    const unknown = { type: `response.${terminal}`, response: { status: terminal, output: [] } };
    const invalid = { type: `response.${terminal}`, response: { status: terminal, output: [], usage: { input_tokens: 'invalid', output_tokens: 37 } } };
    // Repeated snapshots are one request; missing or invalid later counts must not erase its measured usage.
    return new Response([frame, frame, unknown, invalid].map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } });
  });
  options.testOnly.provider.wireApi = 'responses';
  const session = createCopilotWritingSession(store, { id: 'c', accountId: 'a', modelId }, authorization(), options);
  const result = await session.worker.run(project.id, job.id); await session.drain();
  assert.equal(result.status, 'blocked'); assert.equal(calls, 2);
  assert.deepEqual(store.listAccepted(project.id), []); assert.equal(store.getJob(project.id, job.id).candidateId, null);
  assert.equal(store.listReceivedModelSubmissions(project.id, { jobId: job.id }).total, 0);
  const requests = store.listModelRequests(project.id, job.id), failed = requests.find(row => row.outcome.status === 'failed');
  assert.equal(requests.length, 2); assert(failed);
  assert.deepEqual(failed.outcome, { status: 'failed', errorCode: 'PROTOCOL_ERROR',
    usage: { status: 'known', inputTokens: 120, outputTokens: 37, cachedInputTokens: 41, reasoningTokens: 9 } });
  const bill = store.getBillingRequest(failed.id);
  assert.equal(bill.status, 'failed'); assert.equal(bill.mode, 'subscription');
  assert.deepEqual(bill.usage, failed.outcome.usage); assert.equal(bill.cost.status, 'unknown'); assert.equal(bill.cost.amount, null);
  assert.deepEqual(store.getModelUsage(project.id, job.id), { totalRequests: 2, pendingRequests: 0, unknownRequests: 0,
    knownInputTokens: 240, knownOutputTokens: 74 });
});

for (const protocol of ['completions', 'responses']) for (const corruption of ['usage', 'json'])
test(`production Copilot ${protocol} retains earlier known usage before malformed ${corruption} without adopting output`, async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '连续回复用量', brief: '本机原生运行时，错误结果不能抹除先前计量。', genres: ['悬疑'] });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' }); let calls = 0;
  const known = protocol === 'responses'
    ? { input_tokens: 120, output_tokens: 37, input_tokens_details: { cached_tokens: 41 }, output_tokens_details: { reasoning_tokens: 9 } }
    : { prompt_tokens: 120, completion_tokens: 37, prompt_tokens_details: { cached_tokens: 41 }, completion_tokens_details: { reasoning_tokens: 9 } };
  const options = offline(async () => {
    calls++;
    if (calls === 1) return protocol === 'completions' ? completion('read_context', {}) : Response.json({
      id: 'context-response', object: 'response', status: 'completed', model: modelId,
      output: [{ type: 'function_call', call_id: 'context-call', name: 'read_context', arguments: '{}' }], usage: known });
    const args = '{"text":"unterminated';
    const frame = protocol === 'responses'
      ? { type: 'response.completed', response: { status: 'completed', usage: known,
        output: [{ type: 'function_call', call_id: 'broken-call', name: 'submit_text', arguments: args }] } }
      : { choices: [{ index: 0, finish_reason: 'tool_calls', delta: { role: 'assistant', content: null,
        tool_calls: [{ index: 0, id: 'broken-call', type: 'function', function: { name: 'submit_text', arguments: args } }] } }], usage: known };
    const invalid = protocol === 'responses'
      ? { type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 'invalid', output_tokens: 37 } } }
      : { choices: [], usage: { prompt_tokens: 'invalid', completion_tokens: 37 } };
    const tail = corruption === 'usage' ? JSON.stringify(invalid) : '{"broken-json":';
    // A duplicate measured frame is still one request, not another charge.
    return new Response(`data: ${JSON.stringify(frame)}\n\ndata: ${JSON.stringify(frame)}\n\ndata: ${tail}\n\ndata: [DONE]\n\n`,
      { headers: { 'content-type': 'text/event-stream' } });
  });
  options.testOnly.provider.wireApi = protocol;
  const session = createCopilotWritingSession(store, { id: 'c', accountId: 'a', modelId }, authorization(), options);
  const result = await session.worker.run(project.id, job.id); await session.drain();
  assert.equal(result.status, 'blocked'); assert.equal(calls, 2); assert.deepEqual(store.listAccepted(project.id), []);
  assert.equal(store.listReceivedModelSubmissions(project.id, { jobId: job.id }).total, 0);
  const requests = store.listModelRequests(project.id, job.id), failed = requests.find(row => row.outcome.status === 'failed');
  assert.equal(requests.length, 2); assert(failed);
  assert.deepEqual(failed.outcome, { status: 'failed', errorCode: 'PROTOCOL_ERROR',
    usage: { status: 'known', inputTokens: 120, outputTokens: 37, cachedInputTokens: 41, reasoningTokens: 9 } });
  const bill = store.getBillingRequest(failed.id);
  assert.equal(bill.status, 'failed'); assert.deepEqual(bill.usage, failed.outcome.usage); assert.equal(bill.cost.amount, null);
  assert.deepEqual(store.getModelUsage(project.id, job.id), { totalRequests: 2, pendingRequests: 0, unknownRequests: 0,
    knownInputTokens: 240, knownOutputTokens: 74 });
});

for (const protocol of ['completions', 'responses']) for (const tail of ['eof', 'cancel', 'corrupt-metered-frame'])
test(`production Copilot ${protocol} preserves complete usage before UTF-8 ${tail} without receipts`, async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '损坏字节后的真实计量', brief: '完整帧用量与损坏输出独立。', genres: ['悬疑'] });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' });
  const stop = new AbortController(); let calls = 0;
  const known = protocol === 'responses'
    ? { input_tokens: 120, output_tokens: 37, input_tokens_details: { cached_tokens: 41 }, output_tokens_details: { reasoning_tokens: 9 } }
    : { prompt_tokens: 120, completion_tokens: 37, prompt_tokens_details: { cached_tokens: 41 }, completion_tokens_details: { reasoning_tokens: 9 } };
  const frame = usage => protocol === 'responses'
    ? { type: 'response.completed', response: { status: 'completed', usage,
      output: [{ type: 'function_call', call_id: 'unused-draft', name: 'submit_text', arguments: JSON.stringify({ text: manuscript }) }] } }
    : { choices: [{ index: 0, finish_reason: 'tool_calls', delta: { role: 'assistant', content: null,
      tool_calls: [{ index: 0, id: 'unused-draft', type: 'function', function: { name: 'submit_text', arguments: JSON.stringify({ text: manuscript }) } }] } }], usage };
  const newline = tail === 'cancel' ? '\n' : '\r\n', separator = newline + newline;
  const options = offline(async () => {
    calls++;
    if (calls === 1) return protocol === 'completions' ? completion('read_context', {}) : Response.json({
      id: 'context-response', object: 'response', status: 'completed', model: modelId,
      output: [{ type: 'function_call', call_id: 'context-call', name: 'read_context', arguments: '{}' }], usage: known });
    // Two equal complete snapshots remain one measured request. The next frame
    // is invalid bytes, not a valid response containing a replacement character.
    const prefix = Buffer.from('\ufeff' + (`data: ${JSON.stringify(frame(known))}${separator}`).repeat(2));
    let bytes;
    if (tail === 'corrupt-metered-frame') {
      const falseUsage = protocol === 'responses' ? { input_tokens: 999, output_tokens: 888 } : { prompt_tokens: 999, completion_tokens: 888 };
      const invalid = { ...frame(falseUsage), diagnostic: 'BYTE_MARKER' }, encoded = JSON.stringify(invalid).split('BYTE_MARKER');
      // A midstream BOM is not a new stream prefix and cannot make this line
      // a data field. A decoder recreated per frame must preserve that fact.
      bytes = Buffer.concat([prefix, Buffer.from(`\ufeffdata: ${JSON.stringify(frame(falseUsage))}${separator}`),
        Buffer.from('data: ' + encoded[0]), Buffer.from([0xff]), Buffer.from(encoded[1] + separator),
        Buffer.from(`data: ${JSON.stringify(frame(falseUsage))}${separator}data: [DONE]${separator}`)]);
    } else bytes = Buffer.concat([prefix, Buffer.from('data: {"note":"'), Buffer.from([0xe4])]);
    if (tail !== 'cancel') return new Response(bytes, { headers: { 'content-type': 'text/event-stream' } });
    let sent = false;
    return new Response(new ReadableStream({ pull(controller) {
      if (!sent) { sent = true; controller.enqueue(bytes); return; }
      // The first chunk has reached the handler before aborting its next read.
      setImmediate(() => stop.abort()); return new Promise(() => {});
    } }, { highWaterMark: 0 }), { headers: { 'content-type': 'text/event-stream' } });
  });
  options.testOnly.provider.wireApi = protocol;
  const session = createCopilotWritingSession(store, { id: 'c', accountId: 'a', modelId }, authorization(), options);
  const result = await session.worker.run(project.id, job.id, { signal: stop.signal }); await session.drain();
  assert.equal(result.status, tail === 'cancel' ? 'paused' : 'blocked'); assert.equal(calls, 2);
  assert.deepEqual(store.listAccepted(project.id), []); assert.equal(store.getJob(project.id, job.id).candidateId, null);
  assert.equal(store.listReceivedModelSubmissions(project.id, { jobId: job.id }).total, 0);
  const requests = store.listModelRequests(project.id, job.id), failed = requests.find(row => row.outcome.status !== 'succeeded');
  assert.equal(requests.length, 2); assert(failed);
  assert.deepEqual(failed.outcome, { status: tail === 'cancel' ? 'cancelled' : 'failed', errorCode: tail === 'cancel' ? 'CANCELLED' : 'PROTOCOL_ERROR',
    usage: { status: 'known', inputTokens: 120, outputTokens: 37, cachedInputTokens: 41, reasoningTokens: 9 } });
  const bill = store.getBillingRequest(failed.id);
  assert.deepEqual(bill.usage, failed.outcome.usage); assert.equal(bill.cost.amount, null);
  assert.deepEqual(store.getModelUsage(project.id, job.id), { totalRequests: 2, pendingRequests: 0, unknownRequests: 0,
    knownInputTokens: 240, knownOutputTokens: 74 });
});

test('Copilot profile rejects credentials and invalid Unicode; writing requires explicit opt-in', () => {
  for (const value of [{ id: 'c', accountId: 'a', modelId, token: secret }, { id: 'c', accountId: 'a', modelId: '\ud800' }]) assert.throws(() => validateCopilotConnectionProfile(value), { code: 'INVALID_REQUEST' });
  assert.throws(() => createCopilotWritingSession({}, { id: 'c', accountId: 'a', modelId }, authorization(), {}), { code: 'EXPERIMENTAL_REQUIRED' });
});

const catalog = [{ id: 'model-b', name: '模型乙', capabilities: { supports: { vision: true } }, secret }, { id: 'model-a', name: '模型甲', capabilities: { supports: {} } }];
test('official SDK listModels with a native runtime projects the injected offline catalog in server order', async () => {
  const result = await listCopilotModels('a', authorization(), { timeoutMs: 5000, testOnly: { onListModels: async () => [...catalog, { ...catalog[0], id: 'disabled-model', policy: { state: 'disabled', terms: 'fixture' } }] } });
  assert.deepEqual(result, [{ id: 'model-b', name: '模型乙', supportsVision: true }, { id: 'model-a', name: '模型甲', supportsVision: null }]);
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test('account logout cancels an ignored SDK model catalog callback and waits for runtime cleanup', async () => {
  const arrived = deferred(), late = deferred(), auth = authorization();
  const pending = listCopilotModels('a', auth, { timeoutMs: 5000, testOnly: { onListModels: async () => { arrived.resolve(); return late.promise; } } });
  const rejected = assert.rejects(pending, { code: 'CANCELLED' }); await arrived.promise; auth.logout(); await rejected; late.resolve(catalog);
});

test('catalog deadline and malformed or duplicate models fail closed without exposing raw diagnostics', async () => {
  await assert.rejects(listCopilotModels('a', authorization(), { timeoutMs: 100, testOnly: { onListModels: async () => new Promise(() => {}) } }), { code: 'TIMEOUT' });
  await assert.rejects(listCopilotModels('a', authorization(), { timeoutMs: 5000, testOnly: { onListModels: async () => [catalog[0], catalog[0]] } }), { code: 'PROTOCOL_ERROR' });
  await assert.rejects(listCopilotModels('a', authorization(), { timeoutMs: 5000, testOnly: { onListModels: async () => { throw Error(secret); } } }), error => error.code === 'PROVIDER_ERROR' && !(error instanceof CopilotCleanupError) && !error.message.includes(secret));
});

async function peer(t, methodBody) {
  const directory = await temporary(t), runtimePath = join(directory, 'peer.js'), auditPath = join(directory, 'audit.json');
  const rpc = pathToFileURL(createRequire(import.meta.url).resolve('vscode-jsonrpc/node.js')).href;
  await writeFile(runtimePath, `import {createMessageConnection,StreamMessageReader,StreamMessageWriter} from ${JSON.stringify(rpc)};
import {writeFileSync} from 'node:fs';
const audit={calls:[]},save=()=>writeFileSync(${JSON.stringify(auditPath)},JSON.stringify(audit));
const c=createMessageConnection(new StreamMessageReader(process.stdin),new StreamMessageWriter(process.stdout));
c.onRequest(async(method,params)=>{audit.calls.push(method);save();if(method==='connect')return {protocolVersion:3};${methodBody}return {};});
c.onClose(()=>process.exit(0));c.listen();`);
  return { runtimePath, auditPath, directory };
}
test('real SDK sends models.list to a local stdio RPC peer without creating a session', async t => {
  const p = await peer(t, `if(method==='models.list')return {models:${JSON.stringify(catalog)}};`);
  const result = await listCopilotModels('a', authorization(), { timeoutMs: 3000, testOnly: { runtimePath: p.runtimePath } });
  assert.equal(result[0].id, 'model-b');
  const audit = JSON.parse(await readFile(p.auditPath, 'utf8'));
  assert.equal(audit.calls.filter(method => method === 'models.list').length, 1); assert.equal(audit.calls.includes('session.create'), false);
});

test('token callback returns actual rotated lifetimes and rejects wrong scope, short or unknown expiry', async () => {
  const now = 1_000_000; let turn = 0; const minimums = [];
  const auth = { async useAccessToken(id, operation, s, options) { assert.equal(id, 'a'); minimums.push(options.minimumValidityMs); turn++; return operation(`synthetic-${turn}`, s, { expiresAt: now + 7_200_999 }); } };
  const callback = createCopilotTokenProvider('a', 's', auth, signal(), () => now);
  assert.deepEqual(await callback({ host: 'https://github.com', sessionId: 's', reason: 'initial' }), { kind: 'token', accessToken: 'synthetic-1', expiresIn: 7200 });
  assert.deepEqual(await callback({ host: 'https://github.com', sessionId: 's', reason: 'refresh' }), { kind: 'token', accessToken: 'synthetic-2', expiresIn: 7200 });
  assert.deepEqual(minimums, [COPILOT_TOKEN_MINIMUM_MS, COPILOT_TOKEN_MINIMUM_MS]);
  for (const request of [{ host: 'foreign.invalid', sessionId: 's', reason: 'initial' }, { host: 'https://github.com', sessionId: 'foreign', reason: 'refresh' }]) await assert.rejects(callback(request), { code: 'PROTOCOL_ERROR' });
  for (const expiresAt of [null, now + 3_600_999, now - 1]) {
    const bad = createCopilotTokenProvider('a', 's', { async useAccessToken(_id, operation, s) { return operation(secret, s, { expiresAt }); } }, signal(), () => now);
    await assert.rejects(bad({ host: 'https://github.com', sessionId: 's', reason: 'initial' }), { code: 'AUTH_REQUIRED' });
  }
  const stop = new AbortController(); stop.abort();
  assert.deepEqual(await createCopilotTokenProvider('a', 's', auth, stop.signal)({ host: 'https://github.com', sessionId: 's', reason: 'initial' }), { kind: 'cancelled' });
});

test('actual SDK registration dispatches initial and refresh token callbacks scoped to a session', async t => {
  const p = await peer(t, `if(method==='session.create'){
const registrationId=params.gitHubTokenProviderRegistrationId;
audit.initial=await c.sendRequest('gitHubToken.getToken',{registrationId,host:'https://github.com',sessionId:params.sessionId,reason:'initial'});
audit.refresh=await c.sendRequest('gitHubToken.getToken',{registrationId,host:'https://github.com',sessionId:params.sessionId,reason:'refresh'});
save();return {sessionId:params.sessionId};}`);
  let count = 0; const auth = { async useAccessToken(_id, operation, s) { count++; return operation(`synthetic-rotated-${count}`, s, { expiresAt: Date.now() + 7_200_000 }); } };
  const client = new CopilotClient({ mode: 'empty', connection: RuntimeConnection.forStdio({ path: p.runtimePath, env: { HOME: p.directory, USERPROFILE: p.directory, SystemRoot: process.env.SystemRoot ?? 'C:\\Windows' } }),
    useLoggedInUser: false, baseDirectory: p.directory, workingDirectory: p.directory, logLevel: 'none' });
  const starting = client.start(); void starting.catch(() => {}); const child = retainCopilotProcess(client); discardCopilotStderr(child);
  try {
    await starting;
    await client.createSession({ sessionId: 's', tools: [], availableTools: [], gitHubTokenProvider: createCopilotTokenProvider('a', 's', auth, signal()), onPermissionRequest: () => ({ kind: 'denied-no-approval-rule-and-could-not-request-from-user' }) });
  } finally { await stopCopilotRuntime(client, child); }
  const audit = JSON.parse(await readFile(p.auditPath, 'utf8'));
  assert.equal(count, 2); assert.equal(audit.initial.accessToken, 'synthetic-rotated-1'); assert.equal(audit.refresh.accessToken, 'synthetic-rotated-2');
  assert.ok(audit.initial.expiresIn > 3600 && audit.initial.expiresIn <= 7200);
});

for (const finite of [true, false]) test(`production literary session uses ${finite ? 'SDK token-provider callbacks' : 'static explicit token for unknown expiry'} with the real SDK and local RPC peer`, async t => {
  const p = await peer(t, `if(method==='session.create'){
audit.hasStatic=typeof params.gitHubToken==='string';audit.hasCallback=typeof params.gitHubTokenProviderRegistrationId==='string';
if(audit.hasCallback){const registrationId=params.gitHubTokenProviderRegistrationId;
audit.initial=await c.sendRequest('gitHubToken.getToken',{registrationId,host:'https://github.com',sessionId:params.sessionId,reason:'initial'});
audit.refresh=await c.sendRequest('gitHubToken.getToken',{registrationId,host:'https://github.com',sessionId:params.sessionId,reason:'refresh'});}
save();return {sessionId:params.sessionId};}
if(method==='session.send'){setTimeout(()=>c.sendNotification('session.event',{sessionId:params.sessionId,event:{id:'e',parentId:null,timestamp:new Date().toISOString(),type:'session.error',data:{message:'synthetic-stop-before-inference'}}}),5);return {messageId:'m'};}`);
  let calls = 0;
  const auth = { async useAccessToken(_id, operation, s, options) { calls++; assert.equal(options.minimumValidityMs, COPILOT_TOKEN_MINIMUM_MS); return operation(`synthetic-token-${calls}`, s, { expiresAt: finite ? Date.now() + 7_200_000 : null }); } };
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '生产装配', brief: 'local peer only', genres: ['悬疑'] });
  const provider = new CopilotLiteraryProvider({ modelId, accountId: 'a', authorization: auth, experimental: true, timeoutMs: 3000,
    hooks: { beforeRequest: async () => { assert.fail('No model call permitted'); }, afterRequest: async () => { assert.fail('No model call permitted'); } }, testOnly: { runtimePath: p.runtimePath } });
  await assert.rejects(provider.draft({ project, chapter: 1, canon: store.getCanon(project.id), previousChapters: [] }, signal()), { code: 'PROVIDER_ERROR' }); await provider.drain();
  const audit = JSON.parse(await readFile(p.auditPath, 'utf8'));
  assert.equal(audit.hasCallback, finite); assert.equal(audit.hasStatic, !finite); assert.equal(calls, finite ? 3 : 1);
  if (finite) { assert.equal(audit.initial.accessToken, 'synthetic-token-2'); assert.equal(audit.refresh.accessToken, 'synthetic-token-3'); }
});

test('production catalog and literary startup reject insufficient credential lifetime before starting a runtime', async t => {
  const auth = { async useAccessToken(_id, operation, s) { return operation(secret, s, { expiresAt: Date.now() + 100 }); } };
  const absentRuntime = join(await temporary(t), 'must-not-exist.exe');
  await assert.rejects(listCopilotModels('a', auth, { timeoutMs: 1000, testOnly: { runtimePath: absentRuntime } }), { code: 'AUTH_REQUIRED' });
  const store = new NovelStore(':memory:'); t.after(() => store.close()); const project = store.createProject({ title: '过期', brief: '夹具', genres: ['悬疑'] });
  const provider = new CopilotLiteraryProvider({ modelId, accountId: 'a', authorization: auth, experimental: true,
    hooks: { beforeRequest: async () => 'unreachable', afterRequest: async () => {} }, testOnly: { runtimePath: absentRuntime } });
  await assert.rejects(provider.draft({ project, chapter: 1, canon: store.getCanon(project.id), previousChapters: [] }, signal()), { code: 'AUTH_REQUIRED' }); await provider.drain();
});

test('real native runtime requests an initial scoped credential and accepts cancellation without receiving a token', async t => {
  const directory = await temporary(t), requests = [];
  const client = new CopilotClient({ mode: 'empty', connection: RuntimeConnection.forStdio({ path: copilotBundledRuntimePath(),
    env: { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', HOME: directory, USERPROFILE: directory, APPDATA: directory, LOCALAPPDATA: directory, TEMP: directory, TMP: directory } }),
    baseDirectory: directory, workingDirectory: directory, useLoggedInUser: false, logLevel: 'none' });
  const starting = client.start(); void starting.catch(() => {}); const child = retainCopilotProcess(client); discardCopilotStderr(child);
  let timer;
  try {
    await starting;
    const pending = client.createSession({ sessionId: 'native-cancel-credential', model: 'gpt-4.1', tools: [], availableTools: [],
      gitHubTokenProvider: async request => { requests.push(request); return { kind: 'cancelled' }; },
      onPermissionRequest: () => ({ kind: 'denied-no-approval-rule-and-could-not-request-from-user' }) });
    await assert.rejects(Promise.race([pending, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Native callback deadline')), 3000); })]));
  } finally { clearTimeout(timer); await stopCopilotRuntime(client, child); }
  assert.deepEqual(requests, [{ host: 'https://github.com', sessionId: 'native-cancel-credential', reason: 'initial' }]);
});
