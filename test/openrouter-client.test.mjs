import assert from 'node:assert/strict';
import test from 'node:test';
import { OpenRouterClient, OPENROUTER_BASE_URL } from '../dist/agent/openrouter.js';
const secret = 'synthetic-openrouter-key';
const row = (id = 'fiction/model', extra = {}) => ({ id, name: '写作模型', context_length: 128000,
  architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, supported_parameters: ['tools', 'temperature'],
  top_provider: { context_length: 100000, max_completion_tokens: 12000 }, pricing: { prompt: '0.000001', completion: '0.000003' }, ...extra });
const client = (value, options = {}) => new OpenRouterClient({ now: () => 1000, fetch: async (url, init) => {
  assert.ok(url.startsWith(OPENROUTER_BASE_URL + '/')); assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'manual');
  assert.equal(init.headers.Authorization, 'Bearer ' + secret); return value instanceof Response ? value : Response.json(value);
}, ...options });
const code = expected => error => error.code === expected && !error.message.includes(secret);

test('OpenRouter account directory retains quote snapshots and only synchronous text tool models', async () => {
  const result = await client({ data: [row(), row('fiction/model:batch'), row('fiction/image', { architecture: { input_modalities: ['text'], output_modalities: ['image'] } }),
    row('fiction/no-tools', { supported_parameters: [] }), row('fiction/default', { top_provider: { max_completion_tokens: null } }),
    row('fiction/conditions', { pricing: { prompt: '0.000001', completion: '0.000003', tiers: [{ threshold: '10000', prompt: '0.000002' }] } })] }).models(secret);
  assert.equal(result.source, 'user'); assert.equal(result.fetchedAt, 1000); assert.equal(result.models.length, 3);
  const model = result.models.find(item => item.id === 'fiction/model');
  assert.equal(model.contextWindow, 100000); assert.equal(model.maxOutputTokens, 12000); assert.equal(model.outputLimitSource, 'catalog');
  assert.deepEqual(model.pricing, { source: 'openrouter-models', modelId: model.id, fetchedAt: 1000, pricing: row().pricing });
  assert.equal(result.models.find(item => item.id === 'fiction/default').maxOutputTokens, 8192);
  assert.equal(result.models.find(item => item.id === 'fiction/default').outputLimitSource, 'conservative-default');
  assert.ok(result.models.find(item => item.id === 'fiction/conditions').pricing.pricing.tiers);
});

test('OpenRouter rejects truncated, duplicate, oversized or invalid directories', async () => {
  for (const value of [{ data: [row(), row()] }, { data: [row()], links: { next: 'https://elsewhere.invalid' } }, { data: [{}] },
    new Response('invalid'), new Response('{}', { headers: { 'content-length': String(8 * 1024 * 1024 + 1) } }),
    new Response(' '.repeat(8 * 1024 * 1024 + 1)), new Response(new Uint8Array([0xff, 0xfe]))])
    await assert.rejects(client(value).models(secret), code('OPENROUTER_INVALID_RESPONSE'));
});

test('OpenRouter read failures are sanitized and never follow redirect or fall back to a public catalog', async () => {
  for (const [status, expected] of [[302, 'OPENROUTER_UNAVAILABLE'], [401, 'OPENROUTER_AUTH_REQUIRED'], [403, 'OPENROUTER_PERMISSION_DENIED'], [429, 'OPENROUTER_RATE_LIMITED'], [500, 'OPENROUTER_UNAVAILABLE']]) {
    let calls = 0; const c = new OpenRouterClient({ fetch: async (_url, init) => { calls++; assert.equal(init.redirect, 'manual'); return new Response(secret, { status, headers: { location: 'https://elsewhere.invalid' } }); } });
    await assert.rejects(c.models(secret), code(expected)); assert.equal(calls, 1);
  }
  await assert.rejects(client({}).models('bad key'), code('OPENROUTER_AUTH_REQUIRED'));
});

test('OpenRouter generation preserves decimal precision, counts native tokens once and ignores upstream inference cost', async () => {
  const value = new Response('{"data":{"id":"gen-fixture","model":"actual/model","provider_name":"fixture-provider","total_cost":0.123456789012345678901234567890123456,"upstream_inference_cost":999,"native_tokens_prompt":40,"native_tokens_completion":15,"native_tokens_cached":10,"native_tokens_reasoning":5}}');
  const observed = await client(value).generation(secret, 'gen-fixture');
  assert.deepEqual(observed.cost, { currency: 'USD', amount: '0.123456789012345678901234567890123456' });
  assert.equal(observed.actualModel, 'actual/model'); assert.equal(observed.upstreamProvider, 'fixture-provider');
  assert.deepEqual(observed.usage, { status: 'known', inputTokens: 40, outputTokens: 15, cachedInputTokens: 10, reasoningTokens: 5 });
  assert.equal(Object.hasOwn(observed, 'upstream_inference_cost'), false);
  assert.equal((await client(new Response('{"data":{"id":"gen-fixture","total_cost":1e-8}}')).generation(secret, 'gen-fixture')).cost.amount, '0.00000001');
});

test('OpenRouter missing, invalid and zero cost stay distinct without discarding valid native tokens', async () => {
  for (const [total_cost, expected] of [[undefined, 'not-reported'], [null, 'not-reported'], ['-1', 'invalid'], ['1e-99', 'invalid']]) {
    const observed = await client({ data: { id: 'gen-fixture', total_cost, native_tokens_prompt: 0, native_tokens_completion: 0 } }).generation(secret, 'gen-fixture');
    assert.equal(observed.costError, expected); assert.equal(observed.cost, undefined); assert.equal(observed.usage.inputTokens, 0);
  }
  assert.equal((await client({ data: { id: 'gen-fixture', total_cost: 0 } }).generation(secret, 'gen-fixture')).cost.amount, '0');
  await assert.rejects(client({ data: { id: 'gen-other', total_cost: 0 } }).generation(secret, 'gen-fixture'), code('OPENROUTER_INVALID_RESPONSE'));
  await assert.rejects(client({}).generation(secret, 'https://elsewhere.invalid'), code('OPENROUTER_INVALID_RESPONSE'));
  await assert.rejects(client(new Response('', { status: 404 })).generation(secret, 'gen-fixture'), code('OPENROUTER_GENERATION_MISSING'));
});

test('OpenRouter timeout and cancellation bound fetch and body reads independently', async () => {
  // Keep the event loop active because AbortSignal.timeout uses an unref timer.
  const keeper = setInterval(() => {}, 1000);
  try {
    await assert.rejects(new OpenRouterClient({ timeoutMs: 15, fetch: () => new Promise(() => {}) }).models(secret), code('OPENROUTER_TIMEOUT'));
    let cancelled = false;
    await assert.rejects(client(new Response(new ReadableStream({ pull() { return new Promise(() => {}); }, cancel() { cancelled = true; } })), { timeoutMs: 15 }).models(secret), code('OPENROUTER_TIMEOUT'));
    assert.equal(cancelled, true);
    const controller = new AbortController(); controller.abort();
    await assert.rejects(client({}).models(secret, controller.signal), code('OPENROUTER_CANCELLED'));
  } finally { clearInterval(keeper); }
});

test('generation cancellation owns a just-arrived response before the await continuation and joins its body', async t => {
  const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
  const pulled = deferred(), close = deferred(), controller = new AbortController(); let cancelling = false, settled = false;
  const response = new Response(new ReadableStream({ pull() { pulled.resolve(); return new Promise(() => {}); }, cancel() { cancelling = true; return close.promise; } }));
  const client = new OpenRouterClient({ fetch: async () => response });
  const promise = client.generation(secret, 'gen-race', controller.signal); promise.then(() => { settled = true; }, () => { settled = true; });
  t.after(() => close.resolve());
  await pulled.promise; controller.abort(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(cancelling, true, 'The arriving response body must be owned even if the abort wins the await');
  assert.equal(settled, false, 'Capacity cannot be released while asynchronous body cancellation is still pending');
  close.resolve(); await assert.rejects(promise, code('OPENROUTER_CANCELLED')); assert.equal(settled, true);
});
