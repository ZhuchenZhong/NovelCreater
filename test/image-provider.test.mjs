import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import sharp from 'sharp';
import { ImageProviderClient, IMAGE_PROVIDER_LIMITS, freezeImageRequest, validateImageEndpoint,
  validateImageParameters, normalizeImageBaseUrl } from '../dist/agent/image-provider.js';

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const secret = 'synthetic-image-api-key';
const code = expected => error => error.code === expected && !String(error).includes(secret);
const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const capabilities = (extra = {}) => ({ n: { type: 'range', min: 1, max: 1 }, input_references: { type: 'range', min: 0, max: 4 },
  output_format: { type: 'enum', values: ['png', 'jpeg', 'webp'] }, quality: { type: 'enum', values: ['auto', 'high'] }, ...extra });
const endpoint = (extra = {}) => ({ version: 'image-endpoint-v1', protocol: 'openai-images', modelId: 'fixture-image', source: 'custom-declared',
  fetchedAt: 1000, providerTag: null, providerName: '自定义图片服务', operations: ['generate', 'reference-edit'],
  parameters: capabilities(), supportsStreaming: false, pricing: [], ...extra });
const routerEndpoint = (extra = {}) => endpoint({ protocol: 'openrouter-images', modelId: 'fixture/image', source: 'openrouter-image-endpoints',
  providerTag: 'fixture', providerName: 'Fixture', ...extra });
const request = (extra = {}) => {
  const selected = extra.endpoint ?? endpoint();
  return freezeImageRequest({ connectionId: 'image-connection', connectionRevision: 1, protocol: selected.protocol,
    ...(selected.protocol === 'openai-images' ? { baseUrl: 'http://127.0.0.1:8080/v1' } : {}), briefHash: 'a'.repeat(64),
    modelId: selected.modelId, endpoint: selected, prompt: '为山中的书院画一张插图。', ...extra });
};
function hooks(extra = {}) {
  const events = [], observations = [], outcomes = [];
  return { events, observations, outcomes, host: {
    reserve: async () => { events.push('reserve'); return 'image-request'; },
    getApiKey: () => { events.push('key'); return secret; },
    observe: async (id, value) => { assert.equal(id, 'image-request'); events.push('observe'); observations.push(value); },
    settle: async (id, outcome) => { assert.equal(id, 'image-request'); events.push('settle'); outcomes.push(outcome); }, ...extra,
  } };
}
const images = new Map();
async function picture(format = 'png') {
  if (!images.has(format)) images.set(format, await sharp({ create: { width: 18, height: 12, channels: 4, background: '#347ac0aa' } })[format]().toBuffer());
  return Buffer.from(images.get(format));
}
async function payload(format = 'png', extra = {}) {
  return { data: [{ b64_json: (await picture(format)).toString('base64'), media_type: `image/${format}` }], ...extra };
}
async function server(handler) {
  const calls = [], errors = [], http = createServer(async (req, res) => {
    try { const chunks = []; for await (const chunk of req) chunks.push(chunk); const body = Buffer.concat(chunks).toString();
      calls.push({ url: req.url, method: req.method, headers: req.headers, body }); await handler(req, res, body);
    } catch (error) { errors.push(error); res.writeHead(500).end(); }
  });
  http.listen(0, '127.0.0.1'); await once(http, 'listening');
  return { baseUrl: `http://127.0.0.1:${http.address().port}/v1`, calls, errors,
    close: async () => { http.closeAllConnections(); await new Promise(resolve => http.close(resolve)); assert.deepEqual(errors, []); } };
}

test('image directories use image-only paths, preserve decimal quotes and ignore catalog-provided URLs', async () => {
  const paths = [], c = new ImageProviderClient({ now: () => 1000, fetch: async (url, init) => {
    assert.equal(init.redirect, 'manual'); assert.equal(init.headers.Authorization, `Bearer ${secret}`); paths.push(url);
    if (paths.length === 1) return Response.json({ data: [{ id: 'fixture/image', name: '图像模型', architecture: { input_modalities: ['text', 'image'], output_modalities: ['image'] },
      supported_parameters: capabilities({ size: { type: 'enum', values: ['1024x1024'] } }), supports_streaming: false, endpoints: 'https://bad.invalid/steal' }] });
    return new Response('{"id":"fixture/image","endpoints":[{"provider_name":"Fixture","provider_tag":"fixture","supported_parameters":{"n":{"type":"range","min":1,"max":1},"input_references":{"type":"range","min":0,"max":3}},"supports_streaming":false,"pricing":[{"billable":"output_image","unit":"token","cost_usd":0.123456789012345678901234567890123456,"variant":"4k"}]}]}');
  } });
  const models = await c.models(secret), endpoints = await c.endpoints(secret, models.models[0].id);
  assert.deepEqual(paths, ['https://openrouter.ai/api/v1/images/models', 'https://openrouter.ai/api/v1/images/models/fixture/image/endpoints']);
  assert.ok(models.models[0].parameters.size); assert.equal(endpoints.endpoints[0].parameters.size, undefined);
  assert.equal(endpoints.endpoints[0].pricing[0].costUsd, '0.123456789012345678901234567890123456');
  assert.equal(endpoints.endpoints[0].pricing[0].rawCostUsd, '0.123456789012345678901234567890123456');
  assert.throws(() => request({ endpoint: endpoints.endpoints[0], parameters: { size: '1024x1024' } }), code('IMAGE_PROVIDER_CAPABILITY'));
});

test('image directory rejects model mismatch, duplicate provider pin and malformed capabilities', async () => {
  const row = { provider_name: 'Fixture', provider_tag: 'fixture', supported_parameters: capabilities(), supports_streaming: false, pricing: [] };
  for (const raw of [{ id: 'wrong/image', endpoints: [row] }, { id: 'fixture/image', endpoints: [row, row] },
    { id: 'fixture/image', endpoints: [{ ...row, supported_parameters: { input_references: { type: 'boolean' } } }] },
    { id: 'fixture/image', endpoints: [{ ...row, pricing: [{ billable: 'image', unit: 'image', cost_usd: -1 }] }] }]) {
    const c = new ImageProviderClient({ fetch: async () => Response.json(raw) });
    await assert.rejects(c.endpoints(secret, 'fixture/image'), code('IMAGE_PROVIDER_INVALID_RESPONSE'));
  }
  const c = new ImageProviderClient({ fetch: async () => { throw Error('must not fetch'); } });
  await assert.rejects(c.endpoints(secret, 'fixture/../image'), code('IMAGE_PROVIDER_INVALID_REQUEST'));
});

test('image endpoint is separate from writing profiles and cannot claim custom actual-price authority', () => {
  assert.equal(validateImageEndpoint(endpoint()).source, 'custom-declared');
  for (const raw of [endpoint({ source: 'openrouter-image-endpoints' }), endpoint({ providerTag: 'openai' }),
    endpoint({ pricing: [{ billable: 'image', unit: 'image', costUsd: '1', rawCostUsd: '1' }] }), endpoint({ modelId: '' }),
    endpoint({ parameters: { input_references: { type: 'range', min: 1, max: 2 } }, operations: ['generate'] })])
    assert.throws(() => validateImageEndpoint(raw), code('IMAGE_PROVIDER_INVALID_REQUEST'));
  assert.throws(() => request({ endpoint: routerEndpoint({ providerTag: null }) }), code('IMAGE_PROVIDER_CAPABILITY'));
  assert.equal(normalizeImageBaseUrl('https://example.invalid/v1///'), 'https://example.invalid/v1');
  for (const raw of ['http://example.invalid/v1', 'https://user:secret@example.invalid/v1', 'https://example.invalid/v1?q=1', 'file:///v1'])
    assert.throws(() => normalizeImageBaseUrl(raw), code('IMAGE_PROVIDER_INVALID_REQUEST'));
});

test('image parameters enforce endpoint subsets, required reference lower bound, one-image and known safe fields', () => {
  const onlyEdit = endpoint({ parameters: capabilities({ input_references: { type: 'range', min: 2, max: 4 } }), operations: ['reference-edit'] });
  assert.throws(() => validateImageParameters(onlyEdit, {}, 1), code('IMAGE_PROVIDER_CAPABILITY'));
  assert.deepEqual(validateImageParameters(onlyEdit, {}, 2), {});
  for (const parameters of [{ n: 2 }, { stream: true }, { user: 'secret-user' }, { output_format: 'svg' }, { size: '1024x1024' }, { quality: 'max' }])
    assert.throws(() => validateImageParameters(endpoint(), parameters), code('IMAGE_PROVIDER_CAPABILITY'));
  assert.throws(() => request({ endpoint: endpoint({ parameters: capabilities({ n: { type: 'range', min: 2, max: 3 } }) }) }), code('IMAGE_PROVIDER_CAPABILITY'));
  const transparent = endpoint({ parameters: capabilities({ background: { type: 'enum', values: ['transparent'] } }) });
  assert.throws(() => validateImageParameters(transparent, { background: 'transparent', output_format: 'jpeg' }), code('IMAGE_PROVIDER_CAPABILITY'));
  assert.deepEqual(validateImageParameters(transparent, { background: 'transparent', output_format: 'png' }), { background: 'transparent', output_format: 'png' });
  assert.throws(() => validateImageParameters(endpoint({ parameters: capabilities({ quality: { type: 'boolean' } }) }), { quality: 'high' }), code('IMAGE_PROVIDER_CAPABILITY'));
  assert.deepEqual(validateImageParameters(routerEndpoint({ parameters: capabilities({ seed: { type: 'boolean' }, size: { type: 'boolean' } }) }), { seed: 0, size: '1024x1024' }), { seed: 0, size: '1024x1024' });
});

test('frozen reference bytes, order and body hashes survive caller mutation; copied JSON cannot execute', async () => {
  const png = await picture(), webp = await picture('webp'), pngHash = digest(png), refs = [
    { id: 'character-v1', bytes: png, mimeType: 'image/png', expectedHash: pngHash },
    { id: 'scene-v3', bytes: webp, mimeType: 'image/webp', expectedHash: digest(webp) },
  ];
  const frozen = request({ references: refs }); png.fill(0); refs.reverse();
  assert.equal(frozen.references[0].hash, pngHash); assert.equal(frozen.operation, 'reference-edit'); assert.ok(Object.isFrozen(frozen.endpoint.parameters.n));
  let sent; const c = new ImageProviderClient({ fetch: async (url, init) => { sent = { url, body: init.body }; return Response.json(await payload()); } });
  const h = hooks(); await c.generate(frozen, h.host);
  assert.match(sent.url, /\/images\/edits$/u); assert.equal(digest(sent.body), frozen.bodyHash); assert.equal(Buffer.byteLength(sent.body), frozen.bodyBytes);
  const wire = JSON.parse(sent.body); assert.equal(wire.images.length, 2); assert.equal(digest(Buffer.from(wire.images[0].image_url.split(',')[1], 'base64')), pngHash);
  assert.equal(wire.n, 1); assert.equal(wire.stream, false); assert.equal(Object.hasOwn(frozen, 'body'), false);
  await assert.rejects(c.generate(JSON.parse(JSON.stringify(frozen)), h.host), code('IMAGE_PROVIDER_INVALID_REQUEST'));
  assert.equal(h.events.filter(e => e === 'reserve').length, 1);
});

test('reference hash mismatch, MIME mismatch and duplicate IDs fail before any reservation', async () => {
  const png = await picture(), reference = { id: 'ref', bytes: png, mimeType: 'image/png', expectedHash: digest(png) };
  for (const references of [[{ ...reference, expectedHash: 'f'.repeat(64) }], [{ ...reference, mimeType: 'image/jpeg' }], [reference, reference]])
    assert.throws(() => request({ references }), code('IMAGE_PROVIDER_INVALID_REQUEST'));
});

test('custom Images API loopback generates and decodes PNG, JPEG and WebP, preserving full originals', async () => {
  for (const format of ['png', 'jpeg', 'webp']) {
    const expected = await picture(format), fixture = await server(async (_req, res) => {
      res.setHeader('Content-Type', 'application/json'); res.setHeader('x-request-id', 'req-local');
      res.end(JSON.stringify(await payload(format, { usage: { input_tokens: 7, output_tokens: 13, total_tokens: 20,
        input_tokens_details: { image_tokens: 0, text_tokens: 7 }, output_tokens_details: { image_tokens: 13, text_tokens: 0 }, cost: '0.75' } })));
    });
    try {
      const h = hooks(), reply = await new ImageProviderClient().generate(request({ baseUrl: fixture.baseUrl, parameters: { output_format: format } }), h.host);
      assert.deepEqual(h.events, ['reserve', 'key', 'observe', 'observe', 'settle']); assert.equal(fixture.calls.length, 1);
      assert.equal(fixture.calls[0].url, '/v1/images/generations'); assert.equal(fixture.calls[0].headers.authorization, `Bearer ${secret}`);
      assert.equal(reply.mimeType, `image/${format}`); assert.equal(reply.rawHash, digest(expected)); assert.deepEqual(Buffer.from(reply.raw), expected);
      assert.equal(reply.preparation.source.width, 18); assert.equal(reply.preparation.source.height, 12);
      assert.equal(reply.evidence.usage.status, 'known'); assert.equal(reply.evidence.usage.inputTokens, 7);
      assert.equal(reply.evidence.usage.outputImageTokens, 13); assert.equal(reply.evidence.providerRequestId, 'req-local');
      assert.equal(reply.evidence.cost, undefined); assert.equal(reply.evidence.costError, 'unsupported'); assert.equal(reply.evidence.rawCost, '0.75');
      assert.equal(h.outcomes[0].reply, reply); assert.equal(h.outcomes[0].status, 'succeeded');
    } finally { await fixture.close(); }
  }
});

test('OpenRouter pins the selected endpoint and observes exact decimal cost with independent token details', async () => {
  const image = (await picture()).toString('base64'); let wire;
  const c = new ImageProviderClient({ fetch: async (url, init) => {
    assert.equal(url, 'https://openrouter.ai/api/v1/images'); wire = JSON.parse(init.body);
    return new Response(`{"id":"gen-images-fixture","model":"actual/image","provider":"Fixture","data":[{"b64_json":"${image}"}],"usage":{"cost":0.123456789012345678901234567890123456,"prompt_tokens":5,"completion_tokens":9,"total_tokens":14,"prompt_tokens_details":{"cached_tokens":2}}}`);
  } });
  const h = hooks(), reply = await c.generate(request({ endpoint: routerEndpoint({ parameters: { n: { type: 'range', min: 1, max: 1 } }, operations: ['generate'] }) }), h.host);
  assert.deepEqual(wire.provider, { only: ['fixture'], allow_fallbacks: false }); assert.equal(wire.output_format, undefined); assert.equal(wire.size, undefined);
  assert.equal(reply.evidence.cost.amount, '0.123456789012345678901234567890123456'); assert.equal(reply.evidence.cost.raw, reply.evidence.cost.amount);
  assert.equal(reply.evidence.generationId, 'gen-images-fixture'); assert.equal(reply.evidence.usage.cachedInputTokens, 2);
});

test('OpenRouter loopback retains cost in a final image JSON exceeding the text observer frame limit', async () => {
  const pixels = randomBytes(640 * 640 * 3), png = await sharp(pixels, { raw: { width: 640, height: 640, channels: 3 } }).png().toBuffer();
  const body = `{"data":[{"b64_json":"${png.toString('base64')}"}],"usage":{"cost":1.234567890123456789e-12,"prompt_tokens":12,"completion_tokens":24}}`;
  assert.ok(body.length > 1024 * 1024);
  const fixture = await server(async (_req, res) => { res.setHeader('Content-Type', 'application/json'); res.write(body.slice(0, 1_100_000)); res.end(body.slice(1_100_000)); });
  try {
    const c = new ImageProviderClient({ fetch: async (url, init) => {
      assert.equal(url, 'https://openrouter.ai/api/v1/images'); return fetch(`${fixture.baseUrl}/images`, init);
    } });
    const h = hooks(), reply = await c.generate(request({ endpoint: routerEndpoint() }), h.host);
    assert.equal(fixture.calls.length, 1); assert.equal(fixture.calls[0].url, '/v1/images'); assert.equal(reply.rawHash, digest(png));
    assert.equal(reply.evidence.cost.amount, '0.000000000001234567890123456789');
    assert.equal(reply.evidence.cost.raw, '1.234567890123456789e-12'); assert.equal(reply.preparation.source.width, 640);
  } finally { await fixture.close(); }
});

test('invalid image, URL-only, MIME mismatch or multiple images retain already-observed charges and do not download URLs', async () => {
  const valid = await payload();
  for (const data of [[{ b64_json: 'bm90LWFuLWltYWdl' }], [{ b64_json: Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64') }], [{ url: 'https://bad.invalid/private' }],
    [{ ...valid.data[0], media_type: 'image/svg+xml' }], [valid.data[0], valid.data[0]]]) {
    let calls = 0; const c = new ImageProviderClient({ fetch: async () => { calls++; return new Response(JSON.stringify({ data, usage: { cost: '0.000002' } })); } });
    const h = hooks(); await assert.rejects(c.generate(request({ endpoint: routerEndpoint() }), h.host), error => /^IMAGE_PROVIDER_(INVALID_IMAGE|INVALID_RESPONSE)$/u.test(error.code));
    assert.equal(calls, 1); assert.equal(h.observations[0].cost.amount, '0.000002'); assert.equal(h.outcomes[0].status, 'failed');
    assert.equal(h.outcomes[0].responseComplete, true); assert.deepEqual(h.events, ['reserve', 'key', 'observe', 'settle']);
  }
});

test('invalid decimal and contradictory token usage do not discard a valid image or become zero cost', async () => {
  const h = hooks(), c = new ImageProviderClient({ fetch: async () => Response.json(await payload('png', {
    usage: { cost: '-1', input_tokens: 5, prompt_tokens: 9, output_tokens: 10, total_tokens: 15 } })) });
  const reply = await c.generate(request({ endpoint: routerEndpoint() }), h.host);
  assert.equal(reply.evidence.costError, 'invalid'); assert.equal(reply.evidence.cost, undefined);
  assert.equal(reply.evidence.usage.status, 'unknown'); assert.equal(reply.evidence.usageError, 'invalid');
  assert.equal(h.outcomes[0].status, 'succeeded');
});

test('request admission failure reads no key or HTTP; pre-cancel and reserve-time cancel send nothing', async () => {
  let secrets = 0, calls = 0;
  const c = new ImageProviderClient({ fetch: async () => { calls++; return Response.json(await payload()); } });
  const failed = hooks({ reserve: () => { throw Error('quota'); }, getApiKey: () => { secrets++; return secret; } });
  await assert.rejects(c.generate(request(), failed.host), /quota/u); assert.equal(secrets, 0); assert.equal(calls, 0); assert.equal(failed.outcomes.length, 0);
  const controller = new AbortController(); controller.abort(); const cancelled = hooks({ signal: controller.signal });
  await assert.rejects(c.generate(request(), cancelled.host), code('IMAGE_PROVIDER_CANCELLED')); assert.deepEqual(cancelled.events, []);
  const during = new AbortController(), h = hooks({ signal: during.signal, reserve: () => { during.abort(); return 'image-request'; }, getApiKey: () => { secrets++; return secret; } });
  await assert.rejects(c.generate(request(), h.host), code('IMAGE_PROVIDER_CANCELLED'));
  assert.equal(secrets, 0); assert.equal(calls, 0); assert.equal(h.outcomes[0].status, 'cancelled'); assert.equal(h.outcomes[0].dispatched, false);
});

test('failed fee persistence retains capacity and does not invoke settle; failed output persistence settles only once', async () => {
  const c = new ImageProviderClient({ fetch: async () => Response.json(await payload('png', { usage: { cost: '0.1' } })) });
  const observed = hooks({ observe: () => { throw Error('fee persistence failed'); } });
  await assert.rejects(c.generate(request({ endpoint: routerEndpoint() }), observed.host), /fee persistence failed/u); assert.equal(observed.outcomes.length, 0);
  let count = 0; const settled = hooks({ settle: () => { count++; throw Error('output persistence failed'); } });
  await assert.rejects(c.generate(request(), settled.host), /output persistence failed/u); assert.equal(count, 1);
});

test('credentials rejected after reserve settle as one sanitized undispatched failure', async () => {
  let calls = 0;
  const c = new ImageProviderClient({ fetch: async () => { calls++; throw Error('must not send'); } });
  const h = hooks({ getApiKey: () => { throw Error(`connection changed: ${secret}`); } });
  await assert.rejects(c.generate(request(), h.host), code('IMAGE_PROVIDER_AUTH_REQUIRED'));
  assert.equal(calls, 0); assert.equal(h.outcomes.length, 1); assert.equal(h.outcomes[0].dispatched, false);
  assert.equal(h.outcomes[0].status, 'failed'); assert.equal(h.outcomes[0].errorCode, 'IMAGE_PROVIDER_AUTH_REQUIRED');
  assert.ok(!JSON.stringify(h.outcomes).includes(secret));
});

test('different header/body generation IDs are preserved in distinct evidence; only usage carries cost', async () => {
  const h = hooks(), c = new ImageProviderClient({ fetch: async () => Response.json(await payload('png', {
    id: 'gen-body', usage: { cost: '0.01' } }), { headers: { 'x-generation-id': 'gen-header' } }) });
  await c.generate(request({ endpoint: routerEndpoint() }), h.host);
  assert.equal(h.observations.length, 2);
  assert.equal(h.observations[0].source, 'image-response-header'); assert.equal(h.observations[0].generationId, 'gen-header');
  assert.equal(h.observations[0].cost, undefined); assert.equal(h.observations[0].costError, undefined);
  assert.equal(h.observations[1].source, 'image-response'); assert.equal(h.observations[1].generationId, 'gen-body');
  assert.equal(h.observations[1].cost.amount, '0.01');
});

test('cancel after a complete response still observes cost and hands the validated original to host as cancelled history', async () => {
  const controller = new AbortController(), h = hooks({ signal: controller.signal, observe: () => { controller.abort(); } });
  const c = new ImageProviderClient({ fetch: async () => Response.json(await payload('png', { usage: { cost: '0.1' } })) });
  const reply = await c.generate(request({ endpoint: routerEndpoint() }), h.host);
  assert.equal(reply.cancelled, true); assert.equal(reply.rawHash, digest(await picture())); assert.equal(h.outcomes[0].status, 'cancelled');
  assert.equal(h.outcomes[0].reply, reply); assert.equal(reply.evidence.cost.amount, '0.1');
});

test('timeout waits for an uncooperative fetch and late body cancellation before releasing request lifecycle', async () => {
  const arrived = defer(), cancelled = defer(), close = defer(); let settled = false;
  const c = new ImageProviderClient({ timeoutMs: 5, fetch: () => arrived.promise });
  const h = hooks({ settle: () => { settled = true; } });
  const promise = c.generate(request(), h.host); const rejected = assert.rejects(promise, code('IMAGE_PROVIDER_TIMEOUT'));
  await delay(20); assert.equal(settled, false);
  arrived.resolve(new Response(new ReadableStream({ cancel() { cancelled.resolve(); return close.promise; } })));
  await cancelled.promise; assert.equal(settled, false); close.resolve(); await rejected; assert.equal(settled, true);
});

test('cancel joins a pending body read and asynchronous body.cancel before settling', async () => {
  const pulled = defer(), cancelling = defer(), close = defer(), controller = new AbortController();
  let settled = false;
  const c = new ImageProviderClient({ fetch: async () => new Response(new ReadableStream({
    pull() { pulled.resolve(); return new Promise(() => {}); }, cancel() { cancelling.resolve(); return close.promise; },
  })) });
  const h = hooks({ signal: controller.signal, settle: () => { settled = true; } });
  const promise = c.generate(request(), h.host), rejected = assert.rejects(promise, code('IMAGE_PROVIDER_CANCELLED'));
  await pulled.promise; controller.abort(); await cancelling.promise; assert.equal(settled, false);
  close.resolve(); await rejected; assert.equal(settled, true);
});

test('redirect, auth, throttling and server errors are sanitized without retries or forwarding secrets', async () => {
  for (const [status, expected] of [[302, 'IMAGE_PROVIDER_REDIRECT'], [401, 'IMAGE_PROVIDER_AUTH_REQUIRED'], [403, 'IMAGE_PROVIDER_PERMISSION_DENIED'],
    [429, 'IMAGE_PROVIDER_RATE_LIMITED'], [500, 'IMAGE_PROVIDER_UNAVAILABLE']]) {
    let calls = 0; const c = new ImageProviderClient({ fetch: async (_url, init) => { calls++; assert.equal(init.redirect, 'manual');
      return Response.json({ error: secret }, { status, headers: { location: 'https://bad.invalid' } }); } });
    const h = hooks(); await assert.rejects(c.generate(request(), h.host), code(expected)); assert.equal(calls, 1);
    assert.equal(h.outcomes.length, 1); assert.equal(h.outcomes[0].dispatched, true); assert.ok(!JSON.stringify(h.outcomes).includes(secret));
  }
});

test('declared and actual response byte limits stop reading and cancel the body, without parsing partial billing', async () => {
  for (const declared of [true, false]) {
    let closed = false, pulls = 0;
    const c = new ImageProviderClient({ fetch: async () => new Response(new ReadableStream({
      pull(controller) { pulls++; controller.enqueue(new Uint8Array(1024 * 1024)); }, cancel() { closed = true; },
    }), declared ? { headers: { 'content-length': String(IMAGE_PROVIDER_LIMITS.responseBytes + 1) } } : undefined) });
    const h = hooks(); await assert.rejects(c.generate(request(), h.host), code('IMAGE_PROVIDER_RESPONSE_LIMIT'));
    assert.equal(closed, true); assert.equal(h.observations.length, 0); assert.equal(h.outcomes[0].responseComplete, false);
    assert.ok(pulls <= (declared ? 1 : 26));
  }
});

test('invalid JSON preserves response header identifiers without interpreting partial cost', async () => {
  const h = hooks(), c = new ImageProviderClient({ fetch: async () => new Response('{"usage":{"cost":0.1},broken', { headers: { 'x-generation-id': 'gen-json-error', 'x-request-id': 'req-error' } }) });
  await assert.rejects(c.generate(request({ endpoint: routerEndpoint() }), h.host), code('IMAGE_PROVIDER_INVALID_RESPONSE'));
  assert.equal(h.observations[0].generationId, 'gen-json-error'); assert.equal(h.observations[0].source, 'image-response-header');
  assert.equal(h.observations[0].cost, undefined);
});
