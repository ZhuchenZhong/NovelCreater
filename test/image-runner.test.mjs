import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import sharp from 'sharp';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { ImageConnectionStore } from '../dist/app/image-connection-store.js';
import { ImageRunner } from '../dist/app/image-runner.js';
import { prepareImageMaterial } from '../dist/materials/image-admission.js';
import { materialRef } from '../dist/materials/domain.js';
import { ChatGptConnectionStore } from '../dist/app/chatgpt-connections.js';
import { createChatGptConnection } from '../dist/agent/chatgpt-connection.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { PiImageDirector } from '../dist/agent/pi-image-director.js';
import { CopilotConnectionStore } from '../dist/app/copilot-connections.js';
import { CopilotImageDirector } from '../dist/agent/copilot-image-director.js';

const root = resolve('.test-runs'), secret = 'synthetic-image-runner-api-key';
const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
const caps = { operations: ['generate', 'reference-edit'], supportsStreaming: false,
  parameters: { n: { type: 'range', min: 1, max: 1 }, size: { type: 'enum', values: ['1024x1536'] }, input_references: { type: 'range', min: 0, max: 2 } } };
function tool(response, name, args, index) {
  if (response.fixtureJson) {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify({ id: `completion-${index}`, object: 'chat.completion', created: 1, model: 'gpt-4.1',
      choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [{ id: `call-${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 21, completion_tokens: 11, total_tokens: 32 } })); return;
  }
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  if (response.fixtureResponses) {
    const event = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
    const id = `response-${index}`, item = { type: 'function_call', id: `fc-${index}`, call_id: `call-${index}`, namespace: 'novel', name, arguments: '', status: 'in_progress' };
    event({ type: 'response.created', response: { id, status: 'in_progress', output: [] } });
    event({ type: 'response.output_item.added', output_index: 0, item });
    event({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: JSON.stringify(args) });
    event({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: JSON.stringify(args) });
    const finished = { ...item, arguments: JSON.stringify(args), status: 'completed' };
    event({ type: 'response.output_item.done', output_index: 0, item: finished });
    event({ type: 'response.completed', response: { id, status: 'completed', output: [finished], usage: { input_tokens: 21, output_tokens: 11, total_tokens: 32 } } });
    response.end(); return;
  }
  const base = { id: `completion-${index}`, object: 'chat.completion.chunk', created: 1, model: 'fixture-director' };
  const event = data => response.write(`data: ${JSON.stringify(data)}\n\n`);
  event({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call-${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] });
  event({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  event({ ...base, choices: [], usage: { prompt_tokens: 21, completion_tokens: 11, total_tokens: 32 } });
  response.end('data: [DONE]\n\n');
}
const parts = message => typeof message.content === 'string' ? [{ type: 'text', text: message.content }] : message.content ?? [];
const firstMetadata = body => {
  for (const message of body.messages) for (const part of parts(message)) {
    if (part.type !== 'text' || !part.text.includes('以下是宿主冻结')) continue;
    const frozen = part.text.slice(part.text.indexOf('以下是宿主冻结'));
    return JSON.parse(frozen.split('\n')[1]);
  }
  throw Error('Frozen image director prompt is missing');
};
const resultFor = (body, key) => {
  for (const message of body.messages) if (message.role === 'tool') for (const part of parts(message)) {
    if (part.type !== 'text') continue;
    try { const value = JSON.parse(part.text); if (Object.hasOwn(value, key)) return value; } catch {}
  }
};
const allImages = body => body.messages.flatMap(parts).filter(part => part.type === 'image_url').map(part => Buffer.from(part.image_url.url.split(',')[1], 'base64'));
function responsesForSelection(body) {
  return { ...body, tools: body.tools.flatMap(item => item.type === 'namespace' ? item.tools : [item]).map(item => ({ function: { name: item.name } })),
    messages: body.input.flatMap(item => item.type === 'function_call_output' ? [{ role: 'tool', content: item.output }] : item.role ? [{ role: item.role,
      content: typeof item.content === 'string' ? item.content : item.content.map(part => part.type === 'input_image'
        ? { type: 'image_url', image_url: { url: part.image_url } } : { type: 'text', text: part.text }) }] : []) };
}
function bind(store, overrides) { return new Proxy(store, { get(target, key) { if (Object.hasOwn(overrides, key)) return overrides[key]; const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value; } }); }

async function fixture(t, options = {}) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'image-runner-'));
  const raw = await sharp({ create: { width: 12, height: 18, channels: 3, background: '#274563' } }).png().toBuffer();
  const calls = [], failures = [], imageStarted = defer(), releaseImage = defer(); let f, reviewCount = 0;
  const http = createServer((req, res) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      let body = JSON.parse(Buffer.concat(chunks).toString()); const index = calls.length;
      calls.push({ path: req.url, body, headers: req.headers }); assert.equal(req.headers.authorization, `Bearer ${secret}`);
      if (req.url.includes('/images/')) {
        imageStarted.resolve();
        await options.onImage?.(f);
        if (options.holdImage) await releaseImage.promise;
        if (res.destroyed) return;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: [{ b64_json: raw.toString('base64') }], usage: { input_tokens: 4, output_tokens: 9, total_tokens: 13 } })); return;
      }
      if (req.url === '/v1/responses') { res.fixtureResponses = true; body = responsesForSelection(body); }
      else { assert.equal(req.url, '/v1/chat/completions'); if (options.subscription === 'copilot') res.fixtureJson = true; }
      const metadata = firstMetadata(body);
      if (body.tools.some(item => item.function.name === 'submit_image_review')) {
        const images = allImages(body); assert.equal(images.length, 1); assert.deepEqual(images[0], Buffer.from(f.store.getImageOutputBytes(f.project.id, metadata.outputId, 'view').data));
        const status = options.reviewStatuses?.[reviewCount++] ?? options.reviewStatus ?? 'pass';
        tool(res, 'submit_image_review', { version: 'image-review-v1', status, summary: status === 'fail' ? 'REPAIR_FEEDBACK: 蓝色信封应在窗台右侧。' : '视觉线与账本接通机制夹具，并非质量测评。',
          issues: status === 'fail' ? [{ code: 'WRONG_OBJECT', severity: 'major', message: '夹具模拟主体错误' }] : [] }, index); return;
      }
      if (metadata.repair) {
        assert.equal(metadata.repair.review.payload.status, 'fail'); assert.match(metadata.repair.review.payload.summary, /REPAIR_FEEDBACK/);
        assert.equal(metadata.context.sources.some(source => source.id === metadata.repair.output.id), false);
        if (!resultFor(body, 'intent')) {
          const images = allImages(body); assert.equal(images.length, 1);
          assert.deepEqual(images[0], Buffer.from(f.store.getImageOutputBytes(f.project.id, metadata.repair.output.id, 'view').data));
        } else assert.match(JSON.stringify(body), /FAILED_IMAGE_OBSERVATION/);
      }
      if (metadata.references.length && !resultFor(body, 'intent')) {
        tool(res, 'read_reference', { id: metadata.references[0].source.id,
          ...(metadata.repair ? { previousObservation: { sourceId: metadata.repair.output.id, observation: 'FAILED_IMAGE_OBSERVATION: 信封偏左，下一方案向右调整；仅作图片反馈。' } } : {}) }, index); return;
      }
      if (metadata.references.length) {
        const read = resultFor(body, 'intent'); assert.deepEqual(read.intent, options.referenceIntent);
        assert.deepEqual(metadata.references[0].intent, options.referenceIntent);
        const expectedView = Buffer.from(f.store.getImageTaskReferences(f.project.id, f.task.id)[0].bytes);
        assert.ok(allImages(body).some(bytes => bytes.equals(expectedView)));
      }
      const selected = resultFor(body, 'scene');
      if (!selected) { tool(res, 'select_scene', { start: 0, end: 4 }, index); return; }
      const context = metadata.context;
      tool(res, 'submit_image_brief', { version: 'image-brief-v1', purpose: '章节插图', composition: '雨窗下的信封',
        prompt: metadata.repair ? `REVISED_${metadata.repair.revision}: 把蓝色信封移到下雨窗台右侧` : '蓝色信封与下雨的窗台',
        required: context.requirements, excluded: ['书名文字'], sourceUses: context.sources.map(source => ({ id: source.id, hash: source.hash, rationale: '确切的内容依据' })),
        references: metadata.references.map(ref => ({ id: ref.source.id, hash: ref.source.hash, purpose: ref.source.purpose })), scene: selected.scene,
        output: { aspectRatio: metadata.outputOptions.aspectRatios[0], leaveTitleSpace: false } }, index);
    } catch (error) { failures.push(error); if (!res.headersSent) res.writeHead(500); res.end('fixture assertion failed'); }
  })(); });
  http.listen(0, '127.0.0.1'); await once(http, 'listening');
  const baseUrl = `http://127.0.0.1:${http.address().port}/v1`, store = new NovelStore(join(dir, 'novel.sqlite'));
  const vault = { async protect(value) { return `fixture:${Buffer.from(value).toString('base64')}`; }, async unprotect(value) { return Buffer.from(value.slice(8), 'base64').toString(); } };
  const connections = new ConnectionStore(join(dir, 'connections.sqlite'), { vault }), images = new ImageConnectionStore(join(dir, 'image-connections.sqlite'), { vault });
  const director = await connections.upsert({ displayName: '构图与审图', apiKey: secret, profile: { protocol: 'openai-completions', baseUrl, modelId: 'fixture-director',
    contextWindow: 32768, maxOutputTokens: 4096, imageInput: options.vision ?? true } });
  const image = await images.upsertCustom({ displayName: '绘图', apiKey: secret, baseUrl, modelId: 'fixture-paint', capabilities: caps });
  const project = store.createProject({ title: '雨窗', brief: '本地图片工作流机制夹具', genres: ['悬疑'] });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  const candidate = store.saveCandidate(lease, { text: '𠮷推开木门。蓝色信封落在窗下。', baseCanonRevision: 0, policyHash: project.policyHash });
  for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: project.id, candidateId: candidate.id, kind, status: 'pass', issues: [], summary: '机制夹具',
    textHash: candidate.textHash, baseCanonRevision: 0, policyHash: project.policyHash, ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id });
  const references = [];
  if (options.referenceIntent) {
    const prepared = await prepareImageMaterial(project.id, store.getRestorationState(project.id).generation, raw, 'png');
    const original = { filename: '场景.png', title: '场景', sourceNote: '', format: 'png', encoding: 'binary', purpose: 'idea', selected: false, hidden: false, imageReference: options.referenceIntent };
    const material = store.savePreparedImageMaterial(project.id, { ...original, rawBase64: raw.toString('base64') }, prepared);
    references.push({ kind: 'material-image', source: materialRef(material) });
    store.saveMaterial(project.id, { ...original, materialId: material.materialId, expected: materialRef(material), imageReference: { target: 'other', description: '后来改的描述不能进入旧任务', focus: ['新的关注点'] } });
  }
  f = { dir, raw, store, calls, failures, project, connections, images, director, image, imageStarted, releaseImage };
  const runnerStore = options.overrides ? bind(store, options.overrides(f)) : store;
  const native = options.subscription === 'copilot', subscriptions = native ? new CopilotConnectionStore(':memory:') : new ChatGptConnectionStore(':memory:');
  if (options.subscription) f.subscription = subscriptions.upsert({ displayName: '订阅图片导演', ...(native
    ? { accountId: 'copilot-0123456789abcdef0123456789abcdef', modelId: 'gpt-4.1' }
    : { registrationId: 'oaiapp_image_runner_fixture', modelId: 'fixture-director', imageInput: options.vision ?? true }) });
  f.authCalls = 0; f.directorFactories = 0; f.subscriptions = subscriptions;
  const subscriptionFactory = options.subscription ? {
    get: id => subscriptions.get(id),
    createDirector: async (expected, hooks, signal) => {
      f.directorFactories++; assert.deepEqual(expected, f.subscription);
      if (options.directorFactory) return options.directorFactory({ f, hooks, signal });
      if (native) return new CopilotImageDirector({ accountId: expected.profile.accountId, modelId: expected.profile.modelId, hooks, experimental: true, supportsVision: true, maxModelTurns: 100, timeoutMs: 20000,
        authorization: { async useAccessToken(id, operation, requestSignal) { assert.equal(id, expected.profile.accountId); f.authCalls++; return operation(secret, requestSignal ?? signal, { expiresAt: null }); } },
        testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl, apiKey: secret } } });
      return new PiImageDirector({ hooks, connect: ({ stage, hooks: requestHooks, imageTransport }) => createChatGptConnection(expected.profile,
        { async useAccessToken(id, operation, requestSignal) { assert.equal(id, expected.profile.registrationId); f.authCalls++; return operation(secret, requestSignal); } },
        { hooks: requestHooks, imageTransport, imageDirectorStage: stage, createTransport: (profile, key, transportOptions) => createApiConnection({ ...profile, baseUrl }, key, transportOptions) }) });
    },
  } : undefined;
  f.runner = new ImageRunner(runnerStore, connections, images, native ? undefined : subscriptionFactory, native ? subscriptionFactory : undefined);
  f.input = extra => ({ target: { kind: 'chapter', projectId: project.id, visibility: 'official', chapter: 1, candidateId: candidate.id, textHash: candidate.textHash,
    contextId: null, contextHash: null, revisionJobId: null }, intent: '照着场景和指定参考图创作', references, policy: { maxBriefRequests: 5, maxGenerationRequests: 2, maxReviewRequests: 3, autoAdopt: true },
    directorConnectionId: f.subscription?.id ?? director.id, imageConnectionId: image.id, ...extra });
  f.verify = () => { if (failures.length) throw failures[0]; };
  f.history = () => store.getImageTaskHistory(project.id, f.task.id);
  f.start = extra => f.task = f.runner.start(project.id, f.input(extra));
  t.after(async () => { releaseImage.resolve(); if (options.closeError) await assert.rejects(f.runner.close(), { code: options.closeError }); else await f.runner.close(); subscriptions.close(); connections.close(); images.close(); store.close(); http.closeAllConnections(); await new Promise(r => http.close(r));
    const p = relative(root, dir); assert.ok(p && !p.startsWith('..') && !isAbsolute(p)); rmSync(dir, { recursive: true, force: true }); });
  return f;
}

test('image runner completes real Pi scene selection, generation, exact-wire review and adoption', async t => {
  const f = await fixture(t); f.start(); await f.runner.wait(f.task.id); f.verify();
  const task = f.store.getImageTask(f.project.id, f.task.id), history = f.history(), binding = f.store.getImageBinding(f.project.id, task.targetKey);
  assert.equal(task.status, 'completed', JSON.stringify(task)); assert.equal(task.phase, 'done'); assert.equal(f.runner.isActive(task.id), false);
  assert.equal(history.briefs.length, 1); assert.equal(history.outputs.length, 1); assert.equal(history.reviews.length, 1); assert.equal(history.openRequests.length, 0);
  assert.equal(binding.outputId, history.outputs[0].id); assert.equal(binding.reviewId, history.reviews[0].id);
  assert.deepEqual(Buffer.from(f.store.getImageOutputBytes(f.project.id, binding.outputId, 'raw').data), f.raw);
  assert.deepEqual(history.attempts.map(item => item.stage), ['brief', 'brief', 'generate', 'review']);
  assert.equal(f.store.listBillingRequests({ imageTaskId: task.id }).summary.totalRequests, 4);
  assert.equal(f.store.getProjectCapacityUsage(f.project.id).imageReserved.rows, 0);
  assert.equal(f.calls.length, 4); assert.equal(JSON.stringify(history).includes(secret), false);
});

test('ChatGPT director uses real Pi Responses requests while image generation remains an independently billed API request', async t => {
  const f = await fixture(t, { subscription: true }); f.start(); await f.runner.wait(f.task.id); f.verify();
  const task = f.store.getImageTask(f.project.id, f.task.id), history = f.history();
  assert.equal(task.status, 'completed', JSON.stringify(task));
  assert.deepEqual(history.attempts.map(item => item.stage), ['brief', 'brief', 'generate', 'review']);
  assert.deepEqual(f.calls.map(call => call.path), ['/v1/responses', '/v1/responses', '/v1/images/generations', '/v1/responses']);
  assert.equal(f.authCalls, 3); assert.equal(f.directorFactories, 1);
  const bills = f.store.listBillingRequests({ imageTaskId: task.id });
  assert.equal(bills.summary.totalRequests, 4); assert.equal(bills.summary.subscriptionRequests, 3);
  for (const bill of bills.rows.filter(row => row.imageStage !== 'generate').map(row => f.store.getBillingRequest(row.id))) {
    assert.equal(bill.snapshot.billing.source, 'chatgpt'); assert.equal(bill.snapshot.billing.revision, f.subscription.updatedAt);
    assert.equal(bill.snapshot.protocol, 'openai-responses'); assert.equal(bill.cost.amount, null);
    assert.equal(bill.usage.status, 'known'); assert.equal(bill.usage.inputTokens, 21); assert.equal(bill.usage.outputTokens, 11);
  }
  assert.equal(bills.rows.find(row => row.imageStage === 'generate').source, 'custom-api');
  assert.equal(history.openRequests.length, 0); assert.ok(f.store.getImageBinding(f.project.id, task.targetKey));
});

test('subscription director preflight and insufficient request budget stop before a factory, authorization or HTTP request', async t => {
  const f = await fixture(t, { subscription: true, vision: false });
  assert.throws(() => f.start(), { code: 'IMAGE_DIRECTOR_VISION_REQUIRED' });
  f.subscription = f.subscriptions.upsert({ ...f.subscription.profile, displayName: f.subscription.displayName, imageInput: true });
  assert.throws(() => f.start({ policy: { maxBriefRequests: 1, maxGenerationRequests: 1, maxReviewRequests: 1, autoAdopt: true } }), { code: 'IMAGE_BRIEF_BUDGET_TOO_SMALL' });
  assert.equal(f.directorFactories, 0); assert.equal(f.authCalls, 0); assert.equal(f.calls.length, 0);
  assert.deepEqual(f.store.listImageTasks(f.project.id), []); assert.equal(f.store.listBillingRequests().summary.totalRequests, 0);
});

test('native Copilot image runner completes reference reading, a failed review, repair and passing adoption with subscription accounting', async t => {
  const referenceIntent = { target: 'scene', description: '参考雨窗的冷光', focus: ['窗台位置'] };
  const f = await fixture(t, { subscription: 'copilot', referenceIntent, reviewStatuses: ['fail', 'pass'] });
  f.start({ policy: { maxBriefRequests: 8, maxGenerationRequests: 2, maxReviewRequests: 2, maxRevisions: 1, autoAdopt: true } });
  await f.runner.wait(f.task.id); f.verify();
  const task = f.store.getImageTask(f.project.id, f.task.id), history = f.history();
  assert.equal(task.status, 'completed', JSON.stringify(task));
  assert.equal(history.briefs.length, 2); assert.equal(history.outputs.length, 2); assert.equal(history.reviews.length, 2);
  assert.deepEqual(history.reviews.map(review => review.payload.status), ['fail', 'pass']);
  assert.deepEqual(history.requestCounts, { brief: 6, generate: 2, review: 2 });
  assert.equal(f.calls.length, 10); assert.equal(f.calls.filter(call => call.path.endsWith('/images/edits')).length, 2);
  assert.match(history.briefs[1].payload.prompt, /^REVISED_1:/);
  assert.equal(f.store.getImageBinding(f.project.id, task.targetKey).outputId, history.outputs[1].id);
  const bills = f.store.listBillingRequests({ imageTaskId: task.id });
  assert.equal(bills.summary.totalRequests, 10); assert.equal(bills.summary.subscriptionRequests, 8);
  for (const row of bills.rows.filter(row => row.imageStage !== 'generate')) {
    const bill = f.store.getBillingRequest(row.id);
    assert.equal(bill.source, 'copilot'); assert.equal(bill.revision, f.subscription.updatedAt); assert.equal(bill.snapshot.protocol, 'copilot-sdk');
    assert.equal(bill.cost.amount, null); assert.equal(bill.usage.status, 'known'); assert.equal(bill.usage.inputTokens, 21);
  }
  assert.equal(history.openRequests.length, 0); assert.equal(f.runner.isActive(task.id), false);
});

test('a changed subscription snapshot cannot buy the later review or replace the retained paid image', async t => {
  const f = await fixture(t, { subscription: true, onImage: async f => {
    f.subscriptions.upsert({ ...f.subscription.profile, displayName: '已修改的导演', imageInput: true });
  } });
  f.start(); await f.runner.wait(f.task.id); f.verify();
  const task = f.store.getImageTask(f.project.id, f.task.id), history = f.history();
  assert.equal(task.status, 'blocked'); assert.equal(history.outputs.length, 1); assert.equal(history.reviews.length, 0);
  assert.deepEqual(history.attempts.map(item => item.stage), ['brief', 'brief', 'generate']);
  assert.equal(f.authCalls, 2); assert.equal(f.calls.length, 3); assert.equal(history.openRequests.length, 0);
  assert.equal(f.store.getImageBinding(f.project.id, task.targetKey), null);
});

test('unconfirmed subscription director cleanup keeps the image owner active and rejects wait and shutdown', async t => {
  const f = await fixture(t, { subscription: true, closeError: 'SESSION_DRAIN_FAILED', directorFactory: () => ({
    async brief() { throw Object.assign(new Error('Synthetic incomplete native cleanup'), { code: 'SESSION_DRAIN_FAILED' }); },
    async review() { assert.fail('No review may follow incomplete cleanup'); },
  }) });
  f.start(); await assert.rejects(f.runner.wait(f.task.id), { code: 'SESSION_DRAIN_FAILED' });
  assert.equal(f.runner.isActive(f.task.id), true); assert.equal(f.runner.connectionInUse(f.subscription.id), true);
  assert.throws(() => f.runner.assertProjectIdle(f.project.id), { code: 'IMAGE_TASK_BUSY' });
  assert.equal(f.history().attempts.length, 0); assert.equal(f.calls.length, 0);
});

test('image runner rejects a predictably insufficient brief budget before creating or charging a task', async t => {
  const f = await fixture(t);
  assert.throws(() => f.start({ policy: { maxBriefRequests: 1, maxGenerationRequests: 1, maxReviewRequests: 1, autoAdopt: true } }), { code: 'IMAGE_BRIEF_BUDGET_TOO_SMALL' });
  assert.deepEqual(f.store.listImageTasks(f.project.id), []);
  assert.equal(f.store.listBillingRequests().summary.totalRequests, 0); assert.equal(f.calls.length, 0);
});

test('image runner accepts an explicit numeric size supported by a boolean presence descriptor', async t => {
  const f = await fixture(t);
  await f.images.upsertCustom({ id: f.image.id, displayName: f.image.displayName, baseUrl: f.image.profile.baseUrl, modelId: f.image.profile.modelId,
    capabilities: { ...caps, parameters: { ...caps.parameters, size: { type: 'boolean' } } } });
  f.start({ parameters: { size: '1024x1536' } }); await f.runner.wait(f.task.id); f.verify();
  assert.equal(f.store.getImageTask(f.project.id, f.task.id).status, 'completed');
  const draw = f.calls.find(call => call.path.endsWith('/images/generations'));
  assert.equal(draw.body.size, '1024x1536'); assert.equal(draw.body.aspect_ratio, undefined);
});

test('image runner sends fixed material target description and focus plus pixels despite later metadata edit', async t => {
  const referenceIntent = { target: 'scene', description: '只参考雨窗，不添加画中人', focus: ['雨水方向', '冷光'] };
  const f = await fixture(t, { referenceIntent }); f.start(); await f.runner.wait(f.task.id); f.verify();
  assert.equal(f.store.getImageTask(f.project.id, f.task.id).status, 'completed');
  const call = f.calls.find(call => call.path.endsWith('/images/edits')); assert.ok(call);
  assert.deepEqual(Buffer.from(call.body.images[0].image_url.split(',')[1], 'base64'), Buffer.from(f.store.getImageTaskReferences(f.project.id, f.task.id)[0].bytes));
  assert.equal(JSON.stringify(f.calls).includes('后来改的描述'), false);
  assert.deepEqual(f.history().attempts.map(item => item.stage), ['brief', 'brief', 'brief', 'generate', 'review']);
});

test('manual image mode pauses after valid review and adoption makes no further model calls', async t => {
  const f = await fixture(t); f.start({ policy: { maxBriefRequests: 5, maxGenerationRequests: 2, maxReviewRequests: 3, autoAdopt: false } });
  await f.runner.wait(f.task.id); f.verify(); const history = f.history(), task = f.store.getImageTask(f.project.id, f.task.id);
  assert.equal(task.status, 'paused'); assert.equal(task.reason, 'awaiting-image-adoption'); assert.equal(f.store.getImageBinding(f.project.id, task.targetKey), null);
  const count = f.calls.length, input = { outputId: history.outputs[0].id, reviewId: history.reviews[0].id, expectedBindingRevision: 0 };
  const binding = f.runner.adopt(f.project.id, task.id, input);
  assert.equal(binding.outputId, input.outputId); assert.equal(f.store.getImageTask(f.project.id, task.id).status, 'completed'); assert.equal(f.calls.length, count);
  assert.deepEqual(f.runner.adopt(f.project.id, task.id, input), binding);
  assert.throws(() => f.runner.adopt(f.project.id, task.id, { ...input, expectedBindingRevision: 2 }), { code: 'IMAGE_TASK_TERMINAL' });
  assert.equal(f.calls.length, count);
});

test('failed visual review retains generated original and explicit report without automatic re-generation', async t => {
  const f = await fixture(t, { reviewStatus: 'fail' }); f.start(); await f.runner.wait(f.task.id); f.verify();
  const task = f.store.getImageTask(f.project.id, f.task.id); assert.equal(task.status, 'blocked'); assert.equal(task.reason, 'IMAGE_REVIEW_FAILED');
  assert.equal(f.history().outputs.length, 1); assert.equal(f.history().reviews[0].payload.status, 'fail'); assert.equal(f.history().openRequests.length, 0);
  assert.equal(f.store.getImageBinding(f.project.id, task.targetKey), null); assert.equal(f.calls.filter(call => call.path.includes('/images/')).length, 1);
});

test('bounded image repair sends the real failed output and feedback, preserves original references and adopts only the new passing image', async t => {
  const referenceIntent = { target: 'scene', description: '只参考雨窗，不添加画中人', focus: ['雨水方向'] };
  const f = await fixture(t, { referenceIntent, reviewStatuses: ['fail', 'pass'] });
  f.start({ policy: { maxBriefRequests: 6, maxGenerationRequests: 2, maxReviewRequests: 2, maxRevisions: 1, autoAdopt: true } });
  await f.runner.wait(f.task.id); f.verify();
  const task = f.store.getImageTask(f.project.id, f.task.id), history = f.history();
  assert.equal(task.status, 'completed', JSON.stringify(task)); assert.equal(history.briefs.length, 2); assert.equal(history.outputs.length, 2);
  assert.deepEqual(history.reviews.map(review => review.payload.status), ['fail', 'pass']);
  assert.deepEqual(history.requestCounts, { brief: 6, generate: 2, review: 2 }); assert.equal(history.openRequests.length, 0);
  const original = history.briefs.find(brief => !brief.payload.prompt.startsWith('REVISED_'));
  const revised = history.briefs.find(brief => brief.payload.prompt.startsWith('REVISED_1'));
  assert.ok(original); assert.ok(revised); assert.deepEqual(revised.payload.references, original.payload.references);
  const repairRequests = history.attempts.filter(attempt => attempt.snapshot.repair?.revision === 1);
  assert.equal(repairRequests.length, 5); assert.equal(new Set(repairRequests.map(attempt => attempt.snapshot.repair.review.id)).size, 1);
  assert.ok(history.attempts.every(attempt => attempt.snapshot.version === 'image-request-binding-v2'));
  const draws = f.calls.filter(call => call.path.includes('/images/')); assert.equal(draws.length, 2); assert.match(draws[1].body.prompt, /REVISED_1/);
  assert.equal(draws[1].body.images.length, 1, 'failed output is feedback, not an extra drawing reference');
  const binding = f.store.getImageBinding(f.project.id, task.targetKey);
  assert.equal(binding.outputId, history.outputs.find(output => output.briefId === revised.id).id);
  assert.notEqual(binding.outputId, history.outputs.find(output => output.briefId === original.id).id);
  assert.equal(f.store.listBillingRequests({ imageTaskId: task.id }).summary.totalRequests, f.calls.length);
  assert.equal(f.store.getProjectCapacityUsage(f.project.id).imageReserved.rows, 0);
});

for (const status of ['fail', 'unavailable']) test(`bounded image repair stops at ${status === 'fail' ? 'its revision limit' : 'an unavailable review'} and ordinary resume buys nothing`, async t => {
  const f = await fixture(t, { reviewStatus: status });
  f.start({ policy: { maxBriefRequests: 8, maxGenerationRequests: 4, maxReviewRequests: 4, maxRevisions: 2, autoAdopt: true } });
  await f.runner.wait(f.task.id); f.verify();
  const count = f.calls.length, before = f.history(), task = f.store.getImageTask(f.project.id, f.task.id);
  assert.equal(task.status, 'blocked'); assert.equal(task.reason, status === 'fail' ? 'IMAGE_REVISION_LIMIT' : 'IMAGE_REVIEW_UNAVAILABLE');
  assert.equal(before.outputs.length, status === 'fail' ? 3 : 1); assert.equal(before.reviews.length, before.outputs.length);
  assert.equal(before.openRequests.length, 0); assert.equal(f.store.getImageBinding(f.project.id, task.targetKey), null);
  f.runner.resume(f.project.id, task.id, { directorConnectionId: f.director.id, imageConnectionId: f.image.id });
  await f.runner.wait(task.id); f.verify();
  assert.equal(f.calls.length, count); assert.deepEqual(f.history().requestCounts, before.requestCounts);
  assert.equal(f.store.getImageTask(f.project.id, task.id).reason, task.reason);
});

for (const boundary of ['brief', 'output']) test(`image repair resumes after its saved ${boundary} without repeating the paid stage`, async t => {
  let paused = false;
  const f = await fixture(t, { reviewStatuses: ['fail', 'pass'], overrides: current => ({
    saveImageBrief(lease, id, payload) {
      const saved = current.store.saveImageBrief(lease, id, payload);
      if (boundary === 'brief' && payload.prompt.startsWith('REVISED_1') && !paused) { paused = true; current.runner.pause(current.project.id, current.task.id); }
      return saved;
    },
    recordReceivedImage(ticket, capability) {
      const saved = current.store.recordReceivedImage(ticket, capability);
      if (boundary === 'output' && saved.brief.prompt.startsWith('REVISED_1') && !paused) { paused = true; current.runner.pause(current.project.id, current.task.id); }
      return saved;
    },
  }) });
  f.start({ policy: { maxBriefRequests: 4, maxGenerationRequests: 2, maxReviewRequests: 2, maxRevisions: 1, autoAdopt: true } });
  await f.runner.wait(f.task.id); f.verify();
  const before = f.history(); assert.equal(paused, true); assert.equal(f.store.getImageTask(f.project.id, f.task.id).status, 'paused');
  assert.equal(before.briefs.length, 2); assert.equal(before.outputs.length, boundary === 'brief' ? 1 : 2); assert.equal(before.openRequests.length, 0);
  f.runner.resume(f.project.id, f.task.id, { directorConnectionId: f.director.id, imageConnectionId: f.image.id });
  await f.runner.wait(f.task.id); f.verify();
  const after = f.history(); assert.equal(f.store.getImageTask(f.project.id, f.task.id).status, 'completed');
  assert.equal(after.briefs.length, 2); assert.equal(after.outputs.length, 2); assert.equal(after.reviews.length, 2);
  assert.deepEqual(after.requestCounts, { brief: 4, generate: 2, review: 2 }); assert.equal(f.calls.length, 8);
  assert.deepEqual(after.briefs, before.briefs); assert.deepEqual(after.outputs.slice(0, before.outputs.length), before.outputs);
});

test('director vision prerequisite is checked before creating a task or paid call', async t => {
  const f = await fixture(t, { vision: false }); assert.throws(() => f.start(), { code: 'IMAGE_DIRECTOR_VISION_REQUIRED' });
  assert.equal(f.store.listImageTasks(f.project.id).length, 0); assert.equal(f.calls.length, 0);
});

test('pause before scheduled execution uses no budget and preserves a resumable task', async t => {
  const f = await fixture(t); f.start(); f.runner.pause(f.project.id, f.task.id); await f.runner.wait(f.task.id);
  assert.equal(f.store.getImageTask(f.project.id, f.task.id).status, 'paused'); assert.equal(f.calls.length, 0); assert.equal(f.history().attempts.length, 0);
  f.runner.resume(f.project.id, f.task.id, { directorConnectionId: f.director.id, imageConnectionId: f.image.id }); await f.runner.wait(f.task.id); f.verify();
  assert.equal(f.store.getImageTask(f.project.id, f.task.id).status, 'completed');
});

test('connection edits after generation cannot silently send review with a changed director revision', async t => {
  const f = await fixture(t, { onImage: async f => {
    const { id: _id, ...profile } = f.director.profile;
    await f.connections.upsert({ id: f.director.id, displayName: '改过的模型', profile: { ...profile, modelId: 'changed-director' } });
  } });
  f.start(); await f.runner.wait(f.task.id); f.verify();
  const task = f.store.getImageTask(f.project.id, f.task.id); assert.equal(task.status, 'blocked'); assert.equal(f.history().outputs.length, 1); assert.equal(f.history().reviews.length, 0);
  assert.equal(f.calls.filter(call => call.path.includes('/chat/')).length, 2); assert.equal(f.history().openRequests.length, 0);
  assert.equal(f.store.getImageBinding(f.project.id, task.targetKey), null);
});

test('runtime shutdown joins a live image request and keeps restore guarded until draining finishes', async t => {
  const f = await fixture(t, { holdImage: true }); f.start(); await f.imageStarted.promise;
  assert.throws(() => f.runner.assertProjectIdle(f.project.id), { code: 'IMAGE_TASK_BUSY' }); assert.equal(f.runner.connectionInUse(f.image.id), true);
  await f.runner.close(); f.releaseImage.resolve(); f.verify();
  assert.equal(f.runner.isActive(f.task.id), false); assert.doesNotThrow(() => f.runner.assertProjectIdle(f.project.id));
  const task = f.store.getImageTask(f.project.id, f.task.id); assert.equal(task.status, 'paused'); assert.equal(task.reason, 'application-closed');
  assert.equal(f.history().outputs.length, 0); assert.equal(f.history().openRequests.length, 0);
  const bill = f.store.listBillingRequests({ imageTaskId: f.task.id, imageStage: 'generate' }).rows[0]; assert.equal(bill.status, 'cancelled');
  assert.throws(() => f.runner.resume(f.project.id, f.task.id, { directorConnectionId: f.director.id, imageConnectionId: f.image.id }), { code: 'APP_CLOSING' });
});

test('cancellation after receiving original retains image but stops review and adoption', async t => {
  const f = await fixture(t, { overrides: f => ({ recordReceivedImage(ticket, prepared) {
    const output = f.store.recordReceivedImage(ticket, prepared); f.runner.cancel(f.project.id, f.task.id); return output;
  } }) });
  f.start(); await f.runner.wait(f.task.id); f.verify();
  const task = f.store.getImageTask(f.project.id, f.task.id); assert.equal(task.status, 'cancelled'); assert.equal(f.history().outputs.length, 1);
  assert.equal(f.history().reviews.length, 0); assert.equal(f.history().openRequests.length, 0); assert.equal(f.calls.length, 3);
  assert.deepEqual(Buffer.from(f.store.getImageOutputBytes(f.project.id, f.history().outputs[0].id, 'raw').data), f.raw);
  assert.equal(f.store.getImageBinding(f.project.id, task.targetKey), null);
});
