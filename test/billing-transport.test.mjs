import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readOpenRouterBillingEvent, observeOpenRouterResponse } from '../dist/agent/billing-stream.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { NovelStore } from '../dist/core/store.js';
import { ModelInvocationObserver } from '../dist/agent/model-invocation-observer.js';

const tiny = '0.000000000000000000123456789';
const chunk = (usage = '', content = '岸灯亮了。', finish = 'stop') =>
  `{"id":"gen-test-1","object":"chat.completion.chunk","created":1,"model":"actual/model","provider":"Upstream","choices":[{"index":0,"delta":{"role":"assistant","content":${JSON.stringify(content)}},"finish_reason":${JSON.stringify(finish)}}]${usage ? `,"usage":${usage}` : ''}}`;
const usage = cost => `{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15,"prompt_tokens_details":{"cached_tokens":4,"cache_write_tokens":2},"completion_tokens_details":{"reasoning_tokens":1},"cost":${cost},"cost_details":{"upstream_inference_cost":999}}`;
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }

test('late fee evidence waits for an asynchronous terminal commit and an ambiguous close is never replayed', async () => {
  const entered = deferred(), release = deferred(), calls = [];
  const invocation = new ModelInvocationObserver({
    async beforeRequest() { return 'paid-request'; },
    async afterRequest() { calls.push('settle:start'); entered.resolve(); await release.promise; calls.push('settle:committed'); },
    async observeBilling(_id, value) { calls.push(`fee:${value.cost.amount}`); },
    async closeRequestAccounting() { calls.push('close:committed'); throw Error('ambiguous-close'); },
  });
  await invocation.reserve();
  const settling = invocation.settle({ status: 'succeeded', usage: { status: 'unknown' }, errorCode: null });
  await entered.promise;
  const evidence = { source: 'response-usage', cost: { amount: '0.01', currency: 'USD' } };
  const observing = invocation.observe(evidence); evidence.cost.amount = '999';
  await new Promise(resolve => setImmediate(resolve));
  const beforeCommit = [...calls]; release.resolve();
  await Promise.all([settling, observing]);
  assert.deepEqual(beforeCommit, ['settle:start']);
  assert.deepEqual(calls, ['settle:start', 'settle:committed', 'fee:0.01']);
  const closing = invocation.closeAccounting();
  await assert.rejects(closing, /ambiguous-close/u);
  assert.equal(invocation.closeAccounting(), closing);
  await assert.rejects(invocation.closeAccounting(), /ambiguous-close/u);
  assert.equal(calls.filter(call => call === 'close:committed').length, 1);
  await assert.rejects(invocation.observe(evidence), /MODEL_OBSERVATION_CLOSED/u);
});

test('raw billing parser preserves precise decimal lexemes and excludes upstream charge and generated text', () => {
  const result = readOpenRouterBillingEvent(chunk(usage(tiny)));
  assert.equal(result.cost.amount, tiny);
  assert.equal(result.cachedWriteTokens, 2);
  assert.equal(JSON.stringify(result).includes('岸灯'), false);
  assert.equal(JSON.stringify(result).includes('999'), false);
  assert.equal(readOpenRouterBillingEvent(chunk(usage('0'))).cost.amount, '0');
  assert.equal(readOpenRouterBillingEvent(chunk(usage('-1'))).costError, 'invalid');
  assert.equal(readOpenRouterBillingEvent(chunk(usage('"bad"'))).costError, 'invalid');
  assert.equal(readOpenRouterBillingEvent(chunk(usage('1e-9'))).cost.amount, '0.000000001');
  assert.equal(readOpenRouterBillingEvent('not json'), undefined);
  assert.equal(readOpenRouterBillingEvent('[DONE]'), undefined);
});

test('SSE observer supports split UTF8, CRLF, comments and multiline data while preserving original bytes', async () => {
  const text = `: keepalive\r\ndata: ${chunk(usage(tiny)).replace(',"object"', ',\r\ndata: "object"')}\r\n\r\ndata: [DONE]\r\n\r\n`;
  const bytes = Buffer.from(text), records = [];
  const body = new ReadableStream({ start(controller) { for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.subarray(i, i + 3)); controller.close(); } });
  const response = observeOpenRouterResponse(new Response(body, { headers: { 'x-generation-id': 'gen-test-1' } }), value => records.push(value));
  assert.equal(await response.text(), text);
  assert.equal(records.length, 2);
  assert.equal(records[0].source, 'response-header');
  assert.equal(records[1].cost.amount, tiny);
});

test('duplicate terminal usage emits one cost observation; incomplete and oversized frames are not invented evidence', async () => {
  const records = [], frame = `data: ${chunk(usage(tiny))}\n\n`;
  const text = `data: ${'x'.repeat(1_048_580)}\n\n${frame}${frame}data: ${chunk(usage('9'))}`;
  const result = observeOpenRouterResponse(new Response(text), value => records.push(value));
  assert.equal((await result.text()).length, text.length);
  assert.equal(records.length, 1);
  assert.equal(records[0].cost.amount, tiny);
});

async function wire(t, handler) {
  const server = createServer((request, response) => { request.resume(); handler(response); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}/v1`;
}
function setup(t, baseUrl, extra = {}) {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '计费传输夹具', genres: ['机制'], brief: '只验证真实本机传输，不验证文学。' });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy' });
  const lease = store.claimJob(project.id, job.id, 60000); store.setPhase(lease, 'draft');
  let requestId;
  const connection = createApiConnection({ id: 'loopback', protocol: 'openai-completions', baseUrl, modelId: 'configured/model' }, 'synthetic-key', {
    timeoutMs: 4000, testOnly: { openRouterBilling: true }, hooks: {
      async beforeRequest() {
        requestId = store.beginModelRequest(lease, { connectionId: 'loopback', protocol: 'openai-completions', modelId: 'configured/model',
          billing: { source: 'openrouter', mode: 'api', displayName: 'OpenRouter fixture', revision: 1, activity: { operation: 'draft' } } }).id;
        return requestId;
      },
      async observeBilling(id, observation) { store.recordModelBillingObservation(lease, id, observation); extra.observed?.(observation); },
      async afterRequest(id, outcome) { store.finishModelRequest(lease, id, outcome); },
    },
  });
  return { store, project, job, connection, request: () => store.getBillingRequest(requestId) };
}
async function consume(connection, signal) {
  const stream = await connection.streamFn(connection.model, { messages: [{ role: 'user', content: '本机夹具。', timestamp: 1 }] }, { signal });
  const events = []; for await (const event of stream) events.push(event);
  await connection.drain(); return events.at(-1);
}

test('real worker HTTP preserves exact reported money, tokens and routed model and deduplicates repeated finish frame', async t => {
  const base = await wire(t, response => {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'x-generation-id': 'gen-test-1' });
    response.write(`data: ${chunk()}\n\n`);
    const frame = `data: ${chunk(usage(tiny), '')}\n\n`;
    response.end(frame + frame + 'data: [DONE]\n\n');
  });
  const f = setup(t, base);
  assert.equal((await consume(f.connection)).type, 'done');
  const bill = f.request();
  assert.equal(bill.cost.status, 'actual'); assert.equal(bill.cost.amount, tiny);
  assert.equal(bill.modelId, 'configured/model'); assert.equal(bill.actualModel, 'actual/model');
  assert.equal(bill.upstreamProvider, 'Upstream'); assert.equal(bill.usage.inputTokens, 12);
  assert.equal(bill.usage.cachedInputTokens, 4); assert.equal(bill.usage.outputTokens, 3);
  assert.equal(bill.cachedWriteTokens, 2); assert.equal(bill.observations.filter(item => item.cost).length, 1);
  assert.equal(f.store.listBillingRequests().summary.actualUSD, tiny);
});

test('reported money remains actual when token counts are missing; invalid money does not discard known tokens', async t => {
  for (const [reported, costStatus, tokenStatus] of [
    ['{"cost":0}', 'actual', 'unknown'], [usage('"broken"'), 'unknown', 'known'],
  ]) await t.test(`${costStatus}/${tokenStatus}`, async t => {
    const base = await wire(t, response => { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.end(`data: ${chunk(reported)}\n\ndata: [DONE]\n\n`); });
    const f = setup(t, base); await consume(f.connection);
    assert.equal(f.request().cost.status, costStatus); assert.equal(f.request().usage.status, tokenStatus);
    if (costStatus === 'actual') assert.equal(f.request().cost.amount, '0');
  });
});

test('generation header and reported cost are durable before cancellation and remain after aborted stream', async t => {
  const header = deferred(), paid = deferred(), controller = new AbortController(); let sendUsage;
  const base = await wire(t, response => {
    response.writeHead(200, { 'content-type': 'text/event-stream', 'x-generation-id': 'gen-test-1' }); response.flushHeaders();
    sendUsage = () => response.write(`data: ${chunk(usage('0.01'), '未完成正文', null)}\n\n`);
  });
  const f = setup(t, base, { observed(value) { if (value.source === 'response-header') header.resolve(); if (value.cost) paid.resolve(); } });
  const running = consume(f.connection, controller.signal);
  await header.promise;
  assert.equal(f.request().generationId, 'gen-test-1'); assert.equal(f.request().status, 'pending');
  sendUsage(); await paid.promise;
  assert.equal(f.request().cost.amount, '0.01');
  controller.abort(); await running;
  assert.equal(f.request().status, 'cancelled'); assert.equal(f.request().cost.amount, '0.01');
});

test('HTTP 402 settles as quota failure with unknown cost, never fabricated zero', async t => {
  const base = await wire(t, response => { response.writeHead(402, { 'content-type': 'application/json' }); response.end('{}'); });
  const f = setup(t, base); await consume(f.connection);
  assert.equal(f.request().outcome.errorCode, 'QUOTA_EXCEEDED'); assert.equal(f.request().cost.status, 'unknown');
  assert.equal(f.request().cost.amount, null);
});

test('failed HTTP retains its generation header without treating its error body as a bill', async t => {
  const base = await wire(t, response => {
    response.writeHead(500, { 'content-type': 'application/json', 'x-generation-id': 'gen-failed-1' });
    response.end('{"error":{"message":"private"},"usage":{"cost":999}}');
  });
  const f = setup(t, base); await consume(f.connection);
  assert.equal(f.request().status, 'failed'); assert.equal(f.request().generationId, 'gen-failed-1');
  assert.equal(f.request().cost.status, 'unknown'); assert.equal(f.request().cost.amount, null);
  assert.equal(JSON.stringify(f.request()).includes('private'), false);
});

test('failed durable observation prevents a successful result and is surfaced by drain without retry', async t => {
  let calls = 0, observations = 0, settlements = 0;
  const baseUrl = await wire(t, response => {
    calls++; response.writeHead(200, { 'content-type': 'text/event-stream', 'x-generation-id': 'gen-test-1' });
    response.end(`data: ${chunk(usage('0.01'))}\n\ndata: [DONE]\n\n`);
  });
  const connection = createApiConnection({ id: 'bad-durable-hook', protocol: 'openai-completions', baseUrl, modelId: 'fixture' }, 'synthetic', {
    timeoutMs: 4000, testOnly: { openRouterBilling: true }, hooks: {
      async beforeRequest() { return 'durable-request'; }, async afterRequest() { settlements++; },
      async observeBilling() { observations++; throw new Error('private storage failure must not be exposed'); },
    },
  });
  const stream = await connection.streamFn(connection.model, { messages: [{ role: 'user', content: 'fixture', timestamp: 1 }] });
  const events = []; for await (const value of stream) events.push(value);
  assert.equal(events.at(-1).type, 'error');
  await assert.rejects(connection.drain(), error => error.code === 'PROVIDER_ERROR');
  assert.equal(calls, 1); assert.equal(settlements, 1); assert.ok(observations >= 1);
  assert.equal(JSON.stringify(events).includes('private storage'), false);
});
