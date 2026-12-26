import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { randomBytes } from 'node:crypto';
import { CopilotImageDirector } from '../dist/agent/copilot-image-director.js';
import { stopCopilotRuntime } from '../dist/agent/copilot-runtime-compat.js';
import { createImageDirectorTransport } from '../dist/agent/image-director-transport.js';
import { CopilotHttpHandler } from '../dist/agent/copilot-request-handler.js';
import { imageBytesHash, imageTaskHash } from '../dist/images/domain.js';
import { normalizeImage } from '../dist/materials/image-normalize.js';
import { imageReviewDelivery } from '../dist/images/admission.js';
const signal = () => new AbortController().signal;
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
async function prepared(bytes) { const value = await normalizeImage(bytes, 'png'); assert.equal(value.status, 'prepared'); return Buffer.from(value.dataBase64, 'base64'); }
async function preview(large = false) {
  return prepared(await (large ? sharp(randomBytes(600 * 600 * 4), { raw: { width: 600, height: 600, channels: 4 } }).png().toBuffer()
    : sharp({ create: { width: 4, height: 5, channels: 4, background: '#28557f' } }).png().toBuffer()));
}
function reviewInput(c, bytes) {
  const b = storedBrief(c), viewHash = imageBytesHash(bytes);
  return { taskId: 'task-1', context: c, brief: b,
    output: { id: 'output-1', projectId: c.target.projectId, requestId: 'generated-1', targetKey: 'cover', target: c.target, contextHash: imageTaskHash(c),
      briefId: b.id, briefHash: b.hash, brief: b.payload, artifactHash: 'd'.repeat(64), createdAt: 2,
      artifact: { version: 'image-preparation-v1', status: 'prepared', format: 'png', recipe: 'image-sharp-0.35.5-png-srgb-v1', rawHash: viewHash, rawBytes: bytes.length,
        source: { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), orientation: 1, hasAlpha: true }, view: { hash: viewHash, bytes: bytes.length, mimeType: 'image/png', width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20), colourSpace: 'srgb', bitDepth: 8 } } },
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
  const bytes = await prepared(await sharp({ create: { width: 4, height: 5, channels: 4, background: n === 1 ? '#28557f' : '#569f35' } }).png().toBuffer());
  const selection = { kind: 'material-image', source: { materialId: `reference-${n}`, version: n, hash: String(n).repeat(64) } };
  const source = { id: `material:${imageTaskHash(selection.source)}`, hash: imageBytesHash(bytes), kind: 'material-image', purpose: `历史版本参考${n}` };
  c.references.push(selection); c.sources.push(source);
  return { selection, source, intent: { target: n === 1 ? 'character' : 'scene', description: `版本${n}说明`, focus: ['只参考服饰', '不采用图片中文字'] }, bytes, mimeType: 'image/png' };
}

function imageUris(body) {
  const found = [];
  const visit = value => { if (Array.isArray(value)) return value.forEach(visit); if (!value || typeof value !== 'object') return;
    if (value.type === 'image_url') found.push(value.image_url.url);
    else if (value.type === 'input_image') found.push(value.image_url);
    Object.values(value).forEach(visit); };
  visit(body); return found;
}

function response(wireApi, name, args, n, overrides = {}) {
  const id = `native-image-call-${n}`;
  if (wireApi === 'responses') return Response.json({ id: `response-${n}`, object: 'response', created_at: 1, status: 'completed', model: 'gpt-4.1',
    output: [{ type: 'function_call', id: `fc-${n}`, call_id: id, name, arguments: JSON.stringify(args), status: 'completed' }],
    usage: { input_tokens: 120, output_tokens: 37, input_tokens_details: { cached_tokens: 41 } }, ...overrides });
  return Response.json({ id: `response-${n}`, object: 'chat.completion', created: 1, model: 'gpt-4.1',
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }],
    usage: { prompt_tokens: 120, completion_tokens: 37, prompt_tokens_details: { cached_tokens: 41 } }, ...overrides });
}
function harness(c, choose, options = {}) {
  const requests = [], outcomes = new Map(), events = [], saved = [], deliveries = [], errors = []; let open = null, reserved = 0, authCalls = 0;
  const hooks = {
    async beforeRequest(stage, preparation) { assert.equal(open, null); const id = `image-request-${++reserved}`; open = id; events.push(['reserve', id, stage, preparation]); return id; },
    async afterRequest(id, outcome) { assert.ok(!outcomes.has(id)); outcomes.set(id, outcome); events.push(['settle', id]); await options.after?.(id, outcome); },
    async recordReviewDelivery(id, capability) { deliveries.push(imageReviewDelivery(capability, c.target.projectId, id)); events.push(['delivery', id]); },
    async recordRepairDelivery(id, capability) { deliveries.push(imageReviewDelivery(capability, c.target.projectId, id)); events.push(['repair-delivery', id]); },
    async saveBrief(id, payload) { assert.equal(open, id); const value = { ...storedBrief(c, payload), id: `brief-${saved.length}`, requestId: id }; saved.push(value); events.push(['brief', id]); return value; },
    async saveReview(id, payload) { assert.equal(open, id); const value = { id: `review-${saved.length}`, projectId: c.target.projectId, taskId: 'task-1', requestId: id,
      outputId: deliveries.at(-1).outputId, briefHash: storedBrief(c).hash, payload, createdAt: 3 }; saved.push(value); events.push(['review', id]); return value; },
    async closeRequest(id) { assert.equal(open, id); open = null; events.push(['close', id]); },
  };
  const wireApi = options.wireApi ?? 'completions';
  const director = new CopilotImageDirector({ accountId: 'copilot-image-fixture', modelId: 'gpt-4.1',
    authorization: { async useAccessToken(_id, operation, caller) { authCalls++; return operation('synthetic-copilot-image', caller ?? signal(), { expiresAt: null }); } },
    hooks, experimental: true, supportsVision: true, timeoutMs: 15000, ...options.director,
    testOnly: { provider: { type: 'openai', wireApi, baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-native-image' },
      ...options.testOnly,
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body); requests.push(body);
        try { const selection = await choose(body, requests.length - 1, init); return response(wireApi, selection.name, selection.args, requests.length, selection.overrides); }
        catch (error) { errors.push(error); throw error; }
      },
    },
  });
  return { director, requests, outcomes, events, saved, deliveries, get reserved() { return reserved; }, get authCalls() { return authCalls; }, get open() { return open; }, verify() { if (errors.length) throw errors[0]; } };
}
for (const wireApi of ['completions', 'responses']) {
  test(`native ${wireApi}: two references are actually read, previous pixels become source-bound observations`, async () => {
    const c = context(), refs = [await reference(c, 1), await reference(c, 2)], marker = 'FIRST_IMAGE_OBSERVATION: 蓝色画面，无文字';
    const f = harness(c, (body, n) => {
      const images = imageUris(body), wire = JSON.stringify(body); assert.equal(images.length, n ? 1 : 0);
      if (n) assert.deepEqual(Buffer.from(images[0].split(',')[1], 'base64'), refs[n - 1].bytes);
      if (n === 2) { assert.ok(wire.includes(marker)); assert.ok(!wire.includes(refs[0].bytes.toString('base64'))); return { name: 'submit_image_brief', args: brief(c) }; }
      return { name: 'read_reference', args: { id: refs[n].source.id, ...(n ? { previousObservation: { sourceId: refs[0].source.id, observation: marker } } : {}) } };
    }, { wireApi });
    const result = await f.director.brief({ taskId: 'task-1', context: c, references: refs }); f.verify();
    assert.deepEqual(result.payload, brief(c)); assert.equal(f.requests.length, 3); assert.equal(f.open, null);
    assert.equal(f.outcomes.size, 3); assert.ok([...f.outcomes.values()].every(x => x.status === 'succeeded' && x.usage.inputTokens === 120 && x.usage.outputTokens === 37));
    assert.equal(f.events.filter(e => e[0] === 'close').length, 3);
  });
  test(`native ${wireApi}: actual failed preview and report guide repair, then exact new preview can pass`, async () => {
    const c = context(), refs = [await reference(c, 2)], oldBytes = await preview(), input = repairInput(c, oldBytes, refs);
    const marker = 'FAILED_IMAGE_OBSERVATION: 主体偏左，要移到右侧'; let phase = 'review-fail', local = 0;
    const f = harness(c, (body) => {
      const images = imageUris(body); assert.equal(images.length, 1);
      const expected = phase === 'repair' && local > 0 ? refs[0].bytes : oldBytes;
      assert.deepEqual(Buffer.from(images[0].split(',')[1], 'base64'), expected);
      if (phase === 'repair') {
        assert.ok(JSON.stringify(body).includes('REPAIR_FEEDBACK'));
        if (!local++) return { name: 'read_reference', args: { id: refs[0].source.id, previousObservation: { sourceId: input.repair.context.output.id, observation: marker } } };
        assert.ok(JSON.stringify(body).includes(marker)); return { name: 'submit_image_brief', args: brief(c) };
      }
      return { name: 'submit_image_review', args: report(phase === 'review-fail' ? 'fail' : 'pass') };
    }, { wireApi });
    assert.equal((await f.director.review(reviewInput(c, oldBytes))).payload.status, 'fail');
    phase = 'repair'; const repaired = await f.director.brief(input); assert.deepEqual(repaired.payload.references, brief(c).references);
    phase = 'review-pass'; assert.equal((await f.director.review(reviewInput(c, oldBytes))).payload.status, 'pass'); f.verify();
    assert.equal(f.requests.length, 4); assert.equal(f.outcomes.size, 4); assert.equal(f.open, null);
    assert.deepEqual(f.events.filter(e => e[0].endsWith('delivery')).map(e => e[0]), ['delivery', 'repair-delivery', 'delivery']);
    for (const delivery of f.deliveries) assert.equal(delivery.wireHash, imageBytesHash(oldBytes));
  });
}

test('native registered history beyond the old 4MiB wire cap is projected to one exact current reference', async t => {
  const c = context(), refs = [await reference(c, 1), await reference(c, 2)];
  for (const ref of refs) {
    ref.bytes = await prepared(await sharp(randomBytes(700 * 700 * 4), { raw: { width: 700, height: 700, channels: 4 } }).png().toBuffer());
    assert.ok(ref.bytes.length > 1_700_000 && ref.bytes.length < 3_000_000); ref.source.hash = imageBytesHash(ref.bytes);
  }
  const send = CopilotHttpHandler.prototype.sendRequest, rawSizes = [], rawCounts = [];
  CopilotHttpHandler.prototype.sendRequest = async function(request, context) {
    const text = await request.clone().text(); rawSizes.push(Buffer.byteLength(text)); rawCounts.push(imageUris(JSON.parse(text)).length);
    return send.call(this, request, context);
  };
  t.after(() => { CopilotHttpHandler.prototype.sendRequest = send; });
  const f = harness(c, (body, n) => {
    assert.ok(Buffer.byteLength(JSON.stringify(body)) < 4_194_304);
    const images = imageUris(body); assert.equal(images.length, n ? 1 : 0);
    if (n) assert.deepEqual(Buffer.from(images[0].split(',')[1], 'base64'), refs[n - 1].bytes);
    return n === 2 ? { name: 'submit_image_brief', args: brief(c) } : { name: 'read_reference', args: { id: refs[n].source.id,
      ...(n ? { previousObservation: { sourceId: refs[0].source.id, observation: '第一张参考图的完整视觉观察。' } } : {}) } };
  });
  assert.deepEqual((await f.director.brief({ taskId: 'task-1', context: c, references: refs })).payload, brief(c)); f.verify();
  assert.ok(rawSizes[2] > 4_194_304); assert.deepEqual(rawCounts, [0, 1, 2]);
  assert.equal(f.reserved, 3); assert.equal(f.outcomes.size, 3); assert.equal(f.open, null);
});

test('native preflight rejects resized or substituted views and missing vision before a reservation', async () => {
  const c = context(), bytes = await prepared(await sharp({ create: { width: 2001, height: 2, channels: 4, background: 'blue' } }).png().toBuffer());
  const f = harness(c, () => { throw Error('must not send'); });
  await assert.rejects(f.director.review(reviewInput(c, bytes)), { code: 'IMAGE_DIRECTOR_IMAGE_SIZE_UNSUPPORTED' });
  const large = await prepared(await sharp(randomBytes(885 * 885 * 4), { raw: { width: 885, height: 885, channels: 4 } }).png().toBuffer());
  assert.ok(large.length > 3_000_000);
  await assert.rejects(f.director.review(reviewInput(c, large)), { code: 'IMAGE_DIRECTOR_IMAGE_SIZE_UNSUPPORTED' });
  const input = reviewInput(c, await preview()); input.view.data[0] ^= 1;
  await assert.rejects(f.director.review(input), { code: 'INVALID_INPUT' });
  assert.throws(() => harness(c, () => {}, { director: { supportsVision: false } }), { code: 'IMAGE_INPUT_UNAVAILABLE' });
  assert.equal(f.authCalls, 0); assert.equal(f.reserved, 0); assert.equal(f.requests.length, 0);
});

test('native settlement failure preserves paid usage but blocks image delivery, tool save and later calls', async () => {
  const c = context(), f = harness(c, () => ({ name: 'submit_image_review', args: report('pass') }), { after: async () => { throw Error('settlement write failed'); } });
  await assert.rejects(f.director.review(reviewInput(c, await preview())), { code: 'PERSISTENCE_ERROR' });
  assert.equal(f.requests.length, 1); assert.equal(f.outcomes.size, 1); assert.equal(f.outcomes.values().next().value.usage.inputTokens, 120);
  assert.equal(f.deliveries.length, 0); assert.equal(f.saved.length, 0); assert.notEqual(f.open, null);
  await assert.rejects(f.director.review(reviewInput(c, await preview())), { code: 'PERSISTENCE_ERROR' }); assert.equal(f.requests.length, 1);
});

test('native unconfirmed runtime cleanup reports SESSION_DRAIN_FAILED and keeps accounting open', async () => {
  const c = context(), f = harness(c, () => ({ name: 'submit_image_review', args: report('pass') }), {
    testOnly: { stopRuntime: async (client, child) => { await stopCopilotRuntime(client, child); throw Error('unconfirmed cleanup fixture'); } },
  });
  await assert.rejects(f.director.review(reviewInput(c, await preview())), { code: 'SESSION_DRAIN_FAILED' });
  assert.equal(f.saved.length, 1); assert.notEqual(f.open, null);
  await assert.rejects(f.director.review(reviewInput(c, await preview())), { code: 'SESSION_DRAIN_FAILED' }); assert.equal(f.requests.length, 1);
});

test('native projection binds each image to its exact source receipt before reservation', async () => {
  const a = await preview(), b = await prepared(await sharp({ create: { width: 4, height: 5, channels: 4, background: 'green' } }).png().toBuffer());
  for (const protocol of ['openai-completions', 'openai-responses']) {
    const transport = createImageDirectorTransport('task-projection', async () => {}), first = transport.register('initial-review', a, imageBytesHash(a));
    const prompt = 'Frozen exact initial task packet', receipt = JSON.stringify({ source: { id: 'second-source', hash: imageBytesHash(b) } });
    transport.bindNativePrompt(prompt);
    assert.throws(() => transport.rememberCurrentObservation('first', 'blue'));
    await transport.adapter.acknowledge('request-1', [first.spec]); transport.rememberCurrentObservation('first', 'blue'); transport.register('call-ref', b, imageBytesHash(b));
    transport.bindNativeReceipt('call-ref', receipt);
    const completion = protocol === 'openai-completions';
    const image = bytes => completion ? { type: 'image_url', image_url: { url: 'data:image/png;base64,' + bytes.toString('base64') } }
      : { type: 'input_image', image_url: 'data:image/png;base64,' + bytes.toString('base64') };
    const text = value => ({ type: completion ? 'text' : 'input_text', text: value });
    const initial = () => ({ role: 'user', content: [text(prompt), text('Frozen image task preview'), image(a)] });
    const body = () => ({ model: 'gpt-4.1', ...(completion ? { messages: [initial(),
      { role: 'tool', tool_call_id: 'call-ref', content: receipt }, { role: 'user', content: [text('Here is an image:'), image(b)] }] }
      : { input: [initial(), { type: 'function_call_output', call_id: 'call-ref', output: [text(receipt), image(b)] }] }) });
    const messages = value => completion ? value.messages : value.input;
    const attacks = [];
    const wrongReceipt = body(); messages(wrongReceipt)[1][completion ? 'tool_call_id' : 'call_id'] = 'different-source-call'; attacks.push(wrongReceipt);
    const moved = body(), movedMessages = messages(moved); movedMessages[0].content.pop();
    movedMessages.splice(1, 0, { role: 'user', content: [text('Unrelated user source'), image(a)] }); attacks.push(moved);
    const alteredReceipt = body(); messages(alteredReceipt)[1][completion ? 'content' : 'output'] = completion ? 'Another source receipt' : [text('Another source receipt'), image(b)]; attacks.push(alteredReceipt);
    const extraInitialText = body(); messages(extraInitialText)[0].content.splice(2, 0, text('Unknown native attachment modifier')); attacks.push(extraInitialText);
    // All four attacks retain identical A→B pixels and global image order.
    for (const attack of attacks) {
      assert.deepEqual(imageUris(attack), imageUris(body()));
      assert.throws(() => transport.nativeWire.project(structuredClone(attack), protocol));
    }
    for (const mutate of [value => messages(value)[0].content.pop(), value => messages(value)[0].content.push(image(a)),
      value => { messages(value)[0].content[2] = image(b); }]) {
      const invalid = body(); mutate(invalid); assert.throws(() => transport.nativeWire.project(invalid, protocol));
    }
    const correct = transport.nativeWire.project(body(), protocol); assert.equal(imageUris(correct).length, 1); assert.ok(JSON.stringify(correct).includes('blue'));
    let reserved = 0;
    const handler = new CopilotHttpHandler({ modelId: 'gpt-4.1', sessionId: 'projection-session', signal: signal(), timeoutMs: 1000, maxRequests: 1,
      hooks: { async beforeRequest() { reserved++; return 'unexpected'; }, async afterRequest() {} }, imageTransport: transport.adapter,
      imageDirectorProjection: transport.nativeWire, beforeForward: async () => {}, inspectReply() {}, fail() {}, fixtureOrigin: 'http://127.0.0.1:9', fetch: async () => { throw Error('must not forward'); } });
    for (const attack of attacks) await assert.rejects(handler.sendRequest(new Request('http://127.0.0.1:9/v1/' + (completion ? 'chat/completions' : 'responses'),
      { method: 'POST', body: JSON.stringify(attack) }), { transport: 'http', sessionId: 'projection-session', signal: signal() }));
    await handler.drain(); assert.equal(reserved, 0);
  }
});
