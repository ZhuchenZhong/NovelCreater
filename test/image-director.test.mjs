import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import sharp from 'sharp';
import { PiImageDirector } from '../dist/agent/pi-image-director.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { imageBytesHash, imageTaskHash } from '../dist/images/domain.js';
import { imageReviewDelivery } from '../dist/images/admission.js';
import { validateImageWire } from '../dist/agent/image-wire.js';

const signal = () => new AbortController().signal;
const key = 'image-director-fixture-not-a-real-key';
const code = expected => error => error?.code === expected;
const success = { status: 'succeeded', usage: { status: 'known', inputTokens: 11, outputTokens: 7, cachedInputTokens: 2, reasoningTokens: null }, errorCode: null };

function context() {
  const title = '雨窗', target = { kind: 'cover', projectId: 'image-project', title, titleHash: imageBytesHash(title), creationRef: { revision: 1, hash: 'a'.repeat(64), inputHash: 'b'.repeat(64) } };
  return { version: 'image-task-context-v1', target, text: '公开设计：窗边的蓝色信封。', sources: [{ id: 'public-design', kind: 'design', hash: 'c'.repeat(64), purpose: '公开的设计要求' }],
    requirements: ['不得绘制书名文字'], intent: '保留安静的氛围', references: [] };
}
function brief(c) {
  return { version: 'image-brief-v1', purpose: '机制测试的绘图方案', composition: '窗台下方有蓝色信封，顶部留白。', prompt: 'Blue envelope on a rainy window ledge, no text.',
    required: c.requirements, excluded: ['书名'], sourceUses: c.sources.map(s => ({ id: s.id, hash: s.hash, rationale: s.purpose })),
    references: c.sources.filter(s => s.kind.endsWith('image')).map(s => ({ id: s.id, hash: s.hash, purpose: s.purpose })),
    scene: null, output: { aspectRatio: '2:3', leaveTitleSpace: true } };
}
const report = status => ({ version: 'image-review-v1', status, summary: status === 'unavailable' ? '当前连接无法接收图像。' : '本地夹具验证确切图片交付，不评价真实视觉理解质量。', issues: [] });
function storedBrief(c, payload = brief(c)) { return { id: 'brief-1', projectId: c.target.projectId, taskId: 'task-1', requestId: 'brief-request', hash: imageTaskHash(payload), payload, createdAt: 1 }; }
async function preview(large = false) {
  return large ? sharp(randomBytes(600 * 600 * 4), { raw: { width: 600, height: 600, channels: 4 } }).png().toBuffer()
    : sharp({ create: { width: 4, height: 5, channels: 4, background: '#28557f' } }).png().toBuffer();
}
function reviewInput(c, bytes) {
  const b = storedBrief(c), viewHash = imageBytesHash(bytes);
  return { taskId: 'task-1', context: c, brief: b,
    output: { id: 'output-1', projectId: c.target.projectId, requestId: 'generated-1', targetKey: 'cover', target: c.target, contextHash: imageTaskHash(c),
      briefId: b.id, briefHash: b.hash, brief: b.payload, artifactHash: 'd'.repeat(64), createdAt: 2,
      artifact: { version: 'image-preparation-v1', status: 'prepared', format: 'png', recipe: 'image-sharp-0.35.5-png-srgb-v1', rawHash: viewHash, rawBytes: bytes.length,
        source: { width: 4, height: 5, orientation: 1, hasAlpha: true }, view: { hash: viewHash, bytes: bytes.length, mimeType: 'image/png', width: 4, height: 5, colourSpace: 'srgb', bitDepth: 8 } } },
    view: { outputId: 'output-1', role: 'view', hash: viewHash, mimeType: 'image/png', data: bytes } };
}
function repairInput(c, bytes, references = []) {
  const original = reviewInput(c, bytes), previousBrief = original.brief;
  return { taskId: 'task-1', context: c, references, repair: { view: original.view, context: {
    version: 'image-repair-v1', revision: 1, previousBrief,
    output: { id: original.output.id, requestId: original.output.id, artifactHash: original.output.artifactHash, view: original.output.artifact.view },
    review: { id: 'failed-review', projectId: c.target.projectId, taskId: 'task-1', requestId: 'failed-review-request',
      outputId: original.output.id, briefHash: previousBrief.hash, createdAt: 3,
      payload: { version: 'image-review-v1', status: 'fail', summary: 'REPAIR_FEEDBACK: 信封主体位置需要修正',
        issues: [{ code: 'WRONG_POSITION', severity: 'major', message: '把蓝色信封移到窗台右侧，保持原参考要求' }] } },
  } } };
}
async function reference(c, n) {
  const bytes = await sharp({ create: { width: 4, height: 5, channels: 4, background: n === 1 ? '#28557f' : '#569f35' } }).png().toBuffer();
  const selection = { kind: 'material-image', source: { materialId: `reference-${n}`, version: n, hash: String(n).repeat(64) } };
  const source = { id: `material:${imageTaskHash(selection.source)}`, hash: imageBytesHash(bytes), kind: 'material-image', purpose: `历史版本参考${n}` };
  c.references.push(selection); c.sources.push(source);
  return { selection, source, intent: { target: n === 1 ? 'character' : 'scene', description: `版本${n}说明`, focus: ['只参考服饰', '不采用图片中文字'] }, bytes, mimeType: 'image/png' };
}

async function loopback(t, handler) {
  const requests = [], errors = [];
  const server = createServer((request, response) => { void (async () => {
    try { const chunks = []; for await (const chunk of request) chunks.push(chunk); const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push(body); await handler(body, response, requests.length - 1);
    } catch (e) { errors.push(e); if (!response.headersSent) response.writeHead(500); if (!response.writableEnded) response.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests, verify: () => { if (errors.length) throw errors[0]; } };
}
function tool(protocol, response, name, args, raw = undefined, explicitCallId = undefined) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const callId = explicitCallId ?? `call-${name}-${randomBytes(6).toString('hex')}`;
  const event = value => response.write(`data: ${JSON.stringify(value)}\n\n`), serialized = raw ?? JSON.stringify(args);
  if (protocol === 'openai-completions') {
    const base = { id: 'response-image', object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
    event({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: callId, type: 'function', function: { name, arguments: serialized } }] }, finish_reason: null }] });
    event({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
    event({ ...base, choices: [], usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18, prompt_tokens_details: { cached_tokens: 2 } } });
    response.end('data: [DONE]\n\n');
  } else {
    const item = { id: 'function-image', call_id: callId, type: 'function_call', name, arguments: '', status: 'in_progress' };
    event({ type: 'response.created', response: { id: 'response-image', object: 'response', status: 'in_progress', output: [] } });
    event({ type: 'response.output_item.added', output_index: 0, item });
    event({ type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: serialized });
    const finished = { ...item, arguments: serialized, status: 'completed' };
    event({ type: 'response.function_call_arguments.done', item_id: item.id, output_index: 0, arguments: serialized });
    event({ type: 'response.output_item.done', output_index: 0, item: finished });
    event({ type: 'response.completed', response: { id: 'response-image', object: 'response', status: 'completed', output: [finished],
      usage: { input_tokens: 11, output_tokens: 7, total_tokens: 18, input_tokens_details: { cached_tokens: 2 } } } });
    response.end();
  }
}
function imageUris(body) {
  const found = [];
  const visit = value => { if (Array.isArray(value)) return value.forEach(visit); if (!value || typeof value !== 'object') return;
    if (value.type === 'image_url') found.push(value.image_url.url);
    else if (value.type === 'input_image') found.push(value.image_url);
    Object.values(value).forEach(visit); };
  visit(body); return found;
}
function harness(c, service, { protocol = 'openai-completions', vision = true, changes = {}, connectChange, limits = {} } = {}) {
  const events = [], requests = new Map(), saved = [], deliveries = [], repairDeliveries = []; let count = 0, open = null;
  const hooks = {
    async beforeRequest(stage, preparation) { assert.equal(open, null, 'previous request must close before next reservation'); const id = `request-${++count}`;
      open = id; requests.set(id, { stage, preparation }); events.push(['reserve', id]); return id; },
    async afterRequest(id, outcome) { events.push(['settle', id]); requests.get(id).outcome = outcome; },
    async recordReviewDelivery(id, cap) { const delivery = imageReviewDelivery(cap, c.target.projectId, id); deliveries.push(delivery); events.push(['delivery', id]); },
    async recordRepairDelivery(id, cap) { repairDeliveries.push(imageReviewDelivery(cap, c.target.projectId, id)); events.push(['repair-delivery', id]); },
    async saveBrief(id, payload) { events.push(['brief', id]); const b = { ...storedBrief(c, payload), requestId: id }; saved.push(b); return b; },
    async saveReview(id, payload) { events.push(['review', id]); const r = { id: 'review-1', projectId: c.target.projectId, taskId: 'task-1', requestId: id,
      outputId: 'output-1', briefHash: storedBrief(c).hash, payload, createdAt: 3 }; saved.push(r); return r; },
    async closeRequest(id) { assert.equal(id, open); events.push(['close', id]); open = null; }, ...changes,
  };
  const director = new PiImageDirector({ hooks, ...limits, connect(input) {
    const opts = { hooks: input.hooks, imageTransport: input.imageTransport, timeoutMs: 5000 };
    connectChange?.(opts);
    return createApiConnection({ id: 'fixture-connection', protocol, baseUrl: service.baseUrl, modelId: 'fixture-model', imageInput: vision },
      async () => { assert.notEqual(open, null, 'credential must follow reservation'); events.push(['credential', open]); return key; }, opts);
  } });
  return { director, hooks, events, requests, saved, deliveries, repairDeliveries, get open() { return open; } };
}

for (const protocol of ['openai-completions', 'openai-responses']) test(`${protocol}: repair brief sees the failed image and preserves its observation while reading the original reference`, async t => {
  const c = context(), refs = [await reference(c, 2)], bytes = await preview(), input = repairInput(c, bytes, refs);
  const observation = 'FAILED_IMAGE_OBSERVATION: 旧图主体偏左，需按失败报告调整；这不是小说正史。';
  const revised = { ...brief(c), prompt: 'Move the blue envelope to the right; preserve the original visual reference.' };
  const api = await loopback(t, (body, response, n) => {
    const wire = JSON.stringify(body); assert.ok(wire.includes('REPAIR_FEEDBACK')); assert.equal(imageUris(body).length, 1);
    if (!n) {
      assert.deepEqual(Buffer.from(imageUris(body)[0].split(',')[1], 'base64'), bytes);
      tool(protocol, response, 'read_reference', { id: refs[0].source.id, previousObservation: { sourceId: input.repair.context.output.id, observation } });
    } else {
      assert.deepEqual(Buffer.from(imageUris(body)[0].split(',')[1], 'base64'), refs[0].bytes);
      assert.ok(wire.includes(observation)); assert.ok(!wire.includes(bytes.toString('base64')));
      tool(protocol, response, 'submit_image_brief', revised);
    }
  });
  const h = harness(c, api, { protocol }), actual = await h.director.brief(input, signal()); api.verify();
  assert.deepEqual(actual.payload, revised); assert.equal(api.requests.length, 2); assert.equal(h.open, null);
  assert.equal(h.repairDeliveries.length, 1); assert.equal(h.repairDeliveries[0].outputId, input.repair.context.output.id);
  assert.equal(h.repairDeliveries[0].wireHash, imageBytesHash(bytes)); assert.equal(h.deliveries.length, 0);
  assert.deepEqual(actual.payload.references, brief(c).references);
  assert.equal(h.events.filter(([kind]) => kind === 'settle').length, 2);
});

test('repair brief cannot save without actual failed-image acknowledgement', async t => {
  const c = context(), input = repairInput(c, await preview());
  const api = await loopback(t, (_body, response) => tool('openai-completions', response, 'submit_image_brief', brief(c)));
  const h = harness(c, api, { connectChange: opts => { opts.imageTransport = { ...opts.imageTransport, acknowledge: async () => {} }; } });
  await assert.rejects(h.director.brief(input, signal()), code('IMAGE_REVIEW_UNSEEN')); api.verify();
  assert.equal(api.requests.length, 1); assert.equal(h.saved.length, 0); assert.equal(h.repairDeliveries.length, 0); assert.equal(h.open, null);
});

test('repair pixel substitution and missing vision reject before reserving or sending a request', async t => {
  const c = context(), input = repairInput(c, await preview()), api = await loopback(t, () => { throw new Error('unexpected paid request'); });
  const wrong = structuredClone(input); wrong.repair.view.data = Uint8Array.of(1, 2, 3);
  const a = harness(c, api); await assert.rejects(a.director.brief(wrong, signal()), code('INVALID_INPUT')); assert.deepEqual(a.events, []);
  const b = harness(c, api, { vision: false }); await assert.rejects(b.director.brief(input, signal()), code('IMAGE_INPUT_UNAVAILABLE')); assert.deepEqual(b.events, []);
  assert.equal(api.requests.length, 0);
});

for (const protocol of ['openai-completions', 'openai-responses']) {
  test(`${protocol}: real Pi brief reserves before credential and persists before close`, async t => {
    const c = context(), api = await loopback(t, (body, response) => { assert.match(JSON.stringify(body), /公开设计/); assert.deepEqual(imageUris(body), []); tool(protocol, response, 'submit_image_brief', brief(c)); });
    const h = harness(c, api, { protocol }), actual = await h.director.brief({ taskId: 'task-1', context: c, references: [], outputOptions: { aspectRatios: ['2:3'] } }, signal());
    api.verify(); assert.equal(actual.hash, imageTaskHash(brief(c))); assert.deepEqual(h.events.map(e => e[0]), ['reserve','credential','settle','brief','close']);
    assert.deepEqual(h.requests.get('request-1').outcome, success); assert.equal(api.requests.length, 1);
  });
  test(`${protocol}: review passes only after exact preview delivery was persisted`, async t => {
    const c = context(), bytes = await preview(), input = reviewInput(c, bytes);
    const api = await loopback(t, (body, response) => { const uris = imageUris(body); assert.equal(uris.length, 1); assert.deepEqual(Buffer.from(uris[0].split(',')[1], 'base64'), bytes); tool(protocol, response, 'submit_image_review', report('pass')); });
    const h = harness(c, api, { protocol }), actual = await h.director.review(input, signal()); api.verify();
    assert.equal(actual.payload.status, 'pass'); assert.deepEqual(h.events.map(e => e[0]), ['reserve','credential','settle','delivery','review','close']);
    assert.equal(h.deliveries[0].viewHash, input.view.hash); assert.equal(h.deliveries[0].wireHash, input.view.hash);
  });
  test(`${protocol}: malformed raw image submit cannot be repaired into accepted JSON by SDK`, async t => {
    const c = context(), api = await loopback(t, (_body, response) => tool(protocol, response, 'submit_image_brief', null, JSON.stringify(brief(c)).slice(0, -1)));
    const h = harness(c, api, { protocol }); await assert.rejects(h.director.brief({ taskId: 'task-1', context: c, references: [] }, signal()), code('PROVIDER_ERROR'));
    api.verify(); assert.equal(h.saved.length, 0); assert.equal(h.requests.get('request-1').outcome.status, 'failed'); assert.equal(h.open, null);
  });
}

for (const protocol of ['openai-completions', 'openai-responses']) test(`${protocol}: two fixed references preserve visual observations when pruning earlier pixels`, async t => {
  const c = context(), refs = [await reference(c, 1), await reference(c, 2)];
  const observation = 'REFERENCE_ONE_VISUAL: 深蓝色平面，画面没有可辨识人物，不把参考说明误当成可见服饰。';
  const api = await loopback(t, (body, response, n) => {
    const wire = JSON.stringify(body); assert.match(wire, /只参考服饰/); assert.match(wire, /不采用图片中文字/); assert.match(wire, /character/); assert.match(wire, /scene/);
    assert.equal(imageUris(body).length, n ? 1 : 0);
    if (n < 2) tool(protocol, response, 'read_reference', { id: refs[n].source.id,
      ...(n ? { previousObservation: { sourceId: refs[0].source.id, observation } } : {}) });
    else {
      assert.match(wire, /此前参考图像/); assert.ok(wire.includes(observation), 'pruned first image must leave an explicit visual observation');
      assert.ok(wire.includes(refs[0].source.id)); assert.deepEqual(Buffer.from(imageUris(body)[0].split(',')[1], 'base64'), refs[1].bytes);
      assert.ok(!wire.includes(refs[0].bytes.toString('base64')), 'old pixels are not silently relied upon');
      tool(protocol, response, 'submit_image_brief', brief(c));
    }
  });
  const h = harness(c, api, { protocol }), actual = await h.director.brief({ taskId: 'task-1', context: c, references: refs }, signal()); api.verify();
  assert.equal(actual.payload.references.length, 2); assert.equal(api.requests.length, 3);
  assert.deepEqual(h.events.filter(e => e[0] === 'close').map(e => e[1]), ['request-1','request-2','request-3']);
});

for (const invalid of ['missing', 'wrong-source', 'blank']) test(`reference swapping rejects ${invalid} prior visual observation before another request`, async t => {
  const c = context(), refs = [await reference(c, 1), await reference(c, 2)];
  const api = await loopback(t, (_body, response, n) => {
    assert.ok(n < 2, 'invalid swap cannot buy a third request');
    tool('openai-completions', response, 'read_reference', { id: refs[n].source.id,
      ...(n && invalid !== 'missing' ? { previousObservation: { sourceId: refs[invalid === 'wrong-source' ? 1 : 0].source.id,
        observation: invalid === 'blank' ? '  ' : '蓝色画面' } } : {}) });
  });
  const h = harness(c, api);
  await assert.rejects(h.director.brief({ taskId: 'task-1', context: c, references: refs }, signal()), code('INVALID_INPUT'));
  api.verify(); assert.equal(api.requests.length, 2); assert.equal(h.saved.length, 0); assert.equal(h.open, null);
});

test('a reused reference tool call id stops immediately instead of buying a recovery request', async t => {
  const c = context(), refs = [await reference(c, 1), await reference(c, 2)];
  const api = await loopback(t, (_body, response, n) => {
    assert.ok(n < 2);
    tool('openai-completions', response, 'read_reference', { id: refs[n].source.id,
      ...(n ? { previousObservation: { sourceId: refs[0].source.id, observation: '蓝色平面，未见人物。' } } : {}) }, undefined, 'same-call-id');
  });
  const h = harness(c, api);
  await assert.rejects(h.director.brief({ taskId: 'task-1', context: c, references: refs }, signal()), code('INVALID_INPUT'));
  api.verify(); assert.equal(api.requests.length, 2); assert.equal(h.saved.length, 0); assert.equal(h.open, null);
});

test('Unicode chapter select_scene returns exact source and hash without asking a model to calculate it', async t => {
  const c = context(), prose = '𠮷把🗝️放在窗台。'; c.target = { kind: 'chapter', projectId: c.target.projectId, visibility: 'official', chapter: 2, candidateId: 'candidate-2', textHash: imageBytesHash(prose), contextId: null, contextHash: null, revisionJobId: null };
  c.text = JSON.stringify({ chapter: 2, prose: { id: 'text-source', text: prose } }); c.sources = [{ id: 'text-source', kind: 'text', hash: c.target.textHash, purpose: '本章正文' }];
  const chosen = { candidateId: c.target.candidateId, textHash: c.target.textHash, start: 0, end: 4, quoteHash: imageBytesHash([...prose].slice(0, 4).join('')) };
  const api = await loopback(t, (body, response, n) => {
    if (!n) tool('openai-completions', response, 'select_scene', { start: 0, end: 4 });
    else { assert.match(JSON.stringify(body), new RegExp(chosen.quoteHash)); tool('openai-completions', response, 'submit_image_brief', { ...brief(c), scene: chosen }); }
  });
  const h = harness(c, api), actual = await h.director.brief({ taskId: 'task-1', context: c, references: [] }, signal()); api.verify(); assert.deepEqual(actual.payload.scene, chosen); assert.equal(api.requests.length, 2);
});

test('a reference cannot be cited without actual image delivery', async t => {
  const c = context(), refs = [await reference(c, 1)], api = await loopback(t, (_b, r) => tool('openai-completions', r, 'submit_image_brief', brief(c)));
  const h = harness(c, api); await assert.rejects(h.director.brief({ taskId: 'task-1', context: c, references: refs }, signal()), code('INVALID_INPUT')); assert.equal(h.saved.length, 0); assert.equal(h.open, null);
});

test('a connection without vision can report unavailable, never pass or fail', async t => {
  const c = context(), input = reviewInput(c, await preview()); let status = 'pass';
  const api = await loopback(t, (body, response) => { assert.deepEqual(imageUris(body), []); assert.match(JSON.stringify(body), /unavailable/); tool('openai-completions', response, 'submit_image_review', report(status)); });
  const rejected = harness(c, api, { vision: false }); await assert.rejects(rejected.director.review(input, signal()), code('IMAGE_REVIEW_UNSEEN')); assert.equal(rejected.saved.length, 0);
  status = 'unavailable'; const h = harness(c, api, { vision: false }), actual = await h.director.review(input, signal()); api.verify(); assert.equal(actual.payload.status, 'unavailable'); assert.equal(h.deliveries.length, 0);
});

test('a claimed pass with no final-wire acknowledgement cannot save a review', async t => {
  const c = context(), input = reviewInput(c, await preview()), api = await loopback(t, (_b, r) => tool('openai-completions', r, 'submit_image_review', report('pass')));
  const h = harness(c, api, { connectChange: opts => { opts.imageTransport = { ...opts.imageTransport, acknowledge: async () => {} }; } });
  await assert.rejects(h.director.review(input, signal()), code('IMAGE_REVIEW_UNSEEN')); assert.equal(h.saved.length, 0); assert.equal(h.deliveries.length, 0);
});

test('image task supports actual preview over1MiB while legacy material wire still rejects it', async t => {
  const c = context(), bytes = await preview(true); assert.ok(bytes.length > 1048576); const input = reviewInput(c, bytes);
  const api = await loopback(t, (body, response) => { assert.deepEqual(Buffer.from(imageUris(body)[0].split(',')[1], 'base64'), bytes); tool('openai-completions', response, 'submit_image_review', report('pass')); });
  const h = harness(c, api); await h.director.review(input, signal()); api.verify();
  assert.throws(() => validateImageWire(api.requests[0], 'openai-completions', [{ scopeId: 'legacy-scope', readId: 'r', toolCallId: 'c', source: { materialId: 'm', version: 1, hash: 'a'.repeat(64) }, artifactHash: 'b'.repeat(64), viewHash: input.view.hash, bytes: bytes.length, mimeType: 'image/png' }]), code('INVALID_REQUEST'));
});

test('budget rejection happens before lazy secret or HTTP and no output is saved', async t => {
  const c = context(), api = await loopback(t, () => { throw new Error('unexpected request'); });
  const h = harness(c, api, { changes: { async beforeRequest() { throw Object.assign(new Error('cap'), { code: 'MODEL_REQUEST_LIMIT' }); } } });
  await assert.rejects(h.director.brief({ taskId: 'task-1', context: c, references: [] }, signal()));
  assert.equal(api.requests.length, 0); assert.deepEqual(h.events, []); assert.equal(h.saved.length, 0);
});

test('save-then-throw ambiguity retains reservation and never retries persistence', async t => {
  const c = context(), api = await loopback(t, (_b, r) => tool('openai-completions', r, 'submit_image_brief', brief(c))); let saves = 0;
  const h = harness(c, api, { changes: { async saveBrief() { saves++; throw new Error('ambiguous commit'); } } });
  await assert.rejects(h.director.brief({ taskId: 'task-1', context: c, references: [] }, signal()), code('PERSISTENCE_ERROR'));
  assert.equal(saves, 1); assert.equal(api.requests.length, 1); assert.equal(h.open, 'request-1'); assert.equal(h.events.some(e => e[0] === 'close'), false);
});

test('settlement failure retains request and cannot dispatch the model submit tool', async t => {
  const c = context(), api = await loopback(t, (_b, r) => tool('openai-completions', r, 'submit_image_brief', brief(c))); let calls = 0;
  const h = harness(c, api, { changes: { async afterRequest() { calls++; throw new Error('disk commit uncertain'); } } });
  await assert.rejects(h.director.brief({ taskId: 'task-1', context: c, references: [] }, signal()));
  assert.equal(calls, 1); assert.equal(h.saved.length, 0); assert.equal(h.open, 'request-1');
});

test('cancellation immediately after successful response settlement prevents delivery and tool save', async t => {
  const c = context(), input = reviewInput(c, await preview()), cancel = new AbortController(), api = await loopback(t, (_b, r) => tool('openai-completions', r, 'submit_image_review', report('pass')));
  let settled;
  const h = harness(c, api, { changes: { async afterRequest(_id, outcome) { settled = outcome; cancel.abort(); } } });
  await assert.rejects(h.director.review(input, cancel.signal), code('ABORTED')); assert.equal(settled.status, 'succeeded'); assert.equal(h.saved.length, 0); assert.equal(h.deliveries.length, 0); assert.equal(h.open, null);
});

test('unsupported ratio and wrong preview bytes are rejected without persistence', async t => {
  const c = context(), api = await loopback(t, (_b, r) => tool('openai-completions', r, 'submit_image_brief', brief(c))), h = harness(c, api);
  await assert.rejects(h.director.brief({ taskId: 'task-1', context: c, references: [], outputOptions: { aspectRatios: ['1:1'] } }, signal()), code('INVALID_INPUT'));
  assert.equal(h.saved.length, 0); const input = reviewInput(c, await preview()); input.view.data = Buffer.from('another-picture');
  await assert.rejects(h.director.review(input, signal()), code('INVALID_INPUT')); assert.equal(api.requests.length, 1);
});

test('close failure is invoked once and prevents the next otherwise valid Pi request', async t => {
  const c = context(), refs = [await reference(c, 1)], api = await loopback(t, (_b, r) => tool('openai-completions', r, 'read_reference', { id: refs[0].source.id })); let closes = 0;
  const h = harness(c, api, { changes: { async closeRequest() { closes++; throw new Error('close commit ambiguous'); } } });
  await assert.rejects(h.director.brief({ taskId: 'task-1', context: c, references: refs }, signal()));
  assert.equal(closes, 1); assert.equal(api.requests.length, 1); assert.equal(h.saved.length, 0); assert.equal(h.open, 'request-1');
});

test('explicit turn cap stops reference tool loop without an extra paid request', async t => {
  const c = context(), refs = [await reference(c, 1)], api = await loopback(t, (_b, r) => tool('openai-completions', r, 'read_reference', { id: refs[0].source.id }));
  const h = harness(c, api, { limits: { maxModelTurns: 1 } });
  await assert.rejects(h.director.brief({ taskId: 'task-1', context: c, references: refs }, signal()), code('MODEL_TURN_LIMIT'));
  assert.equal(api.requests.length, 1); assert.equal(h.saved.length, 0); assert.equal(h.open, null);
});

test('missing vision for a required reference is detected before any reservation or credential access', async t => {
  const c = context(), refs = [await reference(c, 1)], api = await loopback(t, () => { throw new Error('unexpected'); }), h = harness(c, api, { vision: false });
  await assert.rejects(h.director.brief({ taskId: 'task-1', context: c, references: refs }, signal()), code('IMAGE_INPUT_UNAVAILABLE'));
  assert.deepEqual(h.events, []); assert.equal(api.requests.length, 0);
});

test('lazy credential failure settles the reserved request with known zero usage and sends no HTTP', async t => {
  const api = await loopback(t, () => { throw new Error('unexpected'); }), events = [];
  const connection = createApiConnection({ id: 'fixture', baseUrl: api.baseUrl, protocol: 'openai-completions', modelId: 'fixture' },
    async () => { events.push('credential'); throw new Error('secret error must not escape'); }, { hooks: {
      async beforeRequest() { events.push('reserve'); return 'r'; }, async afterRequest(id, outcome) { events.push(outcome); }, async closeRequestAccounting() { events.push('close'); },
    } });
  const stream = await connection.streamFn(connection.model, { messages: [{ role: 'user', content: 'fixture', timestamp: 1 }] }, {});
  await stream.result(); await connection.drain();
  assert.deepEqual(events, ['reserve','credential', { status: 'failed', usage: { status: 'known', inputTokens: 0, outputTokens: 0, cachedInputTokens: null, reasoningTokens: null }, errorCode: 'AUTH_REQUIRED' }, 'close']); assert.equal(api.requests.length, 0);
});

test('a successful save followed by cancellation preserves the saved brief but cannot cause another request', async t => {
  const c = context(), cancel = new AbortController(), api = await loopback(t, (_b, r) => tool('openai-completions', r, 'submit_image_brief', brief(c))); let saved;
  const h = harness(c, api, { changes: { async saveBrief(id, payload) { saved = { ...storedBrief(c, payload), requestId: id }; cancel.abort(); return saved; } } });
  await assert.rejects(h.director.brief({ taskId: 'task-1', context: c, references: [] }, cancel.signal), code('ABORTED'));
  assert.equal(saved.payload.prompt, brief(c).prompt); assert.equal(api.requests.length, 1); assert.equal(h.open, null);
});
