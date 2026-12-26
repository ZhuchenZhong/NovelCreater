import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import sharp from 'sharp';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { ImageConnectionStore } from '../dist/app/image-connection-store.js';
import { ImageProviderClient, ImageProviderError } from '../dist/agent/image-provider.js';
import { runImageGeneration, ImageGenerationError } from '../dist/images/generation.js';
import { measureBackupBlockRecord } from '../dist/backup/block-codec.js';

const secret = 'synthetic-generation-runtime-key', root = resolve('.test-runs');
const success = { status: 'succeeded', errorCode: null, usage: { status: 'unknown' } };
const zeroUsage = { status: 'known', inputTokens: 0, outputTokens: 0, cachedInputTokens: null, reasoningTokens: null };
const policy = { maxBriefRequests: 3, maxGenerationRequests: 3, maxReviewRequests: 3, autoAdopt: true };
const caps = { operations: ['generate', 'reference-edit'], parameters: { n: { type: 'range', min: 1, max: 1 },
  input_references: { type: 'range', min: 0, max: 2 }, size: { type: 'enum', values: ['1024x1536', '1024x1024'] },
  aspect_ratio: { type: 'enum', values: ['2:3', '1:1'] }, output_format: { type: 'enum', values: ['png', 'jpeg', 'webp'] } }, supportsStreaming: false };
const defer = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function bridge(store, overrides) { return new Proxy(store, { get(target, key) { if (Object.hasOwn(overrides, key)) return overrides[key]; const v = Reflect.get(target, key); return typeof v === 'function' ? v.bind(target) : v; } }); }
const error = code => value => value instanceof ImageGenerationError && value.code === code && !JSON.stringify(value).includes(secret) && !String(value).includes(secret);

async function fixture(t, options = {}) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'image-generation-runtime-'));
  const raw = await sharp({ create: { width: 12, height: 18, channels: 3, background: '#667799' } }).png().toBuffer();
  const calls = [], http = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    calls.push({ url: req.url, body: JSON.parse(Buffer.concat(chunks).toString()), headers: req.headers });
    if (options.handle) return options.handle(req, res, raw);
    res.setHeader('Content-Type', 'application/json'); res.setHeader('x-request-id', 'fixture-provider-request');
    res.end(JSON.stringify({ id: 'gen-fixture-123', model: 'fixture-paint', data: [{ b64_json: raw.toString('base64') }],
      usage: { input_tokens: 9, output_tokens: 13, total_tokens: 22, input_tokens_details: { text_tokens: 9, image_tokens: 0 },
        output_tokens_details: { image_tokens: 13, text_tokens: 0 }, cost: '0.000001234567890123456789012345678901' } }));
  });
  http.listen(0, '127.0.0.1'); await once(http, 'listening');
  const store = new NovelStore(join(dir, 'novel.sqlite'));
  const f = { dir, store, raw, calls, baseUrl: `http://127.0.0.1:${http.address().port}/v1`, decrypts: 0 };
  const vault = { async protect(value) { return `fixture-cipher:${Buffer.from(value).toString('base64')}`; },
    async unprotect(value) { f.decrypts++; await f.onDecrypt?.(); return Buffer.from(value.slice('fixture-cipher:'.length), 'base64').toString(); } };
  const connections = new ImageConnectionStore(join(dir, 'image-connections.sqlite'), { vault, ...options.connectionOptions }); f.connections = connections;
  f.connection = await connections.upsertCustom({ displayName: '绘图机制验证', baseUrl: f.baseUrl, modelId: 'fixture-paint', apiKey: secret, capabilities: caps });
  const project = store.createProject({ title: '窗边的信', brief: '离线图片桥接机制验证', genres: ['悬疑'] }); f.project = project;
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  const candidate = store.saveCandidate(lease, { text: '𠮷推开木门。雨水沿着窗框落在蓝色信封上。', baseCanonRevision: 0, policyHash: project.policyHash });
  for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: project.id, candidateId: candidate.id, kind, status: 'pass', issues: [], summary: '离线机制报告',
    textHash: candidate.textHash, baseCanonRevision: 0, policyHash: project.policyHash, ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id });
  f.target = { kind: 'chapter', projectId: project.id, visibility: 'official', chapter: 1, candidateId: candidate.id, textHash: candidate.textHash,
    contextId: null, contextHash: null, revisionJobId: null };
  f.start = (references = []) => {
    f.task = store.createImageTask(project.id, { target: f.target, intent: '画出雨窗和蓝色信封', references, policy });
    f.lease = store.claimImageTask(project.id, f.task.id);
    const request = store.beginImageRequest(f.lease, { stage: 'brief', metadata: { connectionId: 'fixture-text', modelId: 'fixture-text', protocol: 'openai-completions',
      billing: { source: 'custom-api', mode: 'api', displayName: '离线构图', revision: 1 } } });
    store.settleImageRequest(request.ticket, success);
    f.brief = store.saveImageBrief(f.lease, request.ticket.requestId, { version: 'image-brief-v1', purpose: '章节插图', composition: '雨窗下的桌面', prompt: '雨水与蓝色信封，竖幅',
      required: f.task.context.requirements, excluded: ['文字'], sourceUses: f.task.context.sources.map(s => ({ id: s.id, hash: s.hash, rationale: '确切来源' })),
      references: f.task.context.sources.filter(s => s.kind.endsWith('image')).map(s => ({ id: s.id, hash: s.hash, purpose: s.purpose })),
      scene: { candidateId: candidate.id, textHash: candidate.textHash, start: 0, end: 4, quoteHash: hashText([...candidate.text].slice(0, 4).join('')) },
      output: { aspectRatio: '2:3', leaveTitleSpace: false } });
    store.closeImageRequest(request.ticket);
    f.beforeGenerationReservation = store.getProjectCapacityUsage(project.id).imageReserved;
    f.beforeGenerationTaskCost = taskRecordCost(f);
  };
  f.start();
  f.input = overrides => ({ store, lease: f.lease, brief: f.brief, connection: f.connection, getApiKey: connections.credentialReader(f.connection.id, f.connection.revision),
    references: [], parameters: { size: '1024x1536' }, ...overrides });
  f.rows = () => store.listBillingRequests({ imageStage: 'generate' }).rows;
  t.after(async () => { connections.close(); store.close(); http.closeAllConnections(); await new Promise(r => http.close(r));
    const p = relative(root, dir); assert.ok(p && !p.startsWith('..') && !isAbsolute(p)); rmSync(dir, { recursive: true, force: true }); });
  return f;
}

function taskRecordCost(f) {
  const row = JSON.parse(f.store.exportProjectBackup(f.project.id)).rows.image_tasks.find(row => row.id === f.task.id);
  assert(row); return measureBackupBlockRecord({ type: 'row', table: 'image_tasks', row });
}

function settledWithoutImage(f, status, expectedUsage) {
  assert.equal(f.rows().length, 1);
  assert.equal(f.store.listBillingRequests({ imageStage: 'generate' }).summary.totalRequests, 1);
  const bill = f.store.getBillingRequest(f.rows()[0].id);
  assert.equal(bill.status, status); assert.deepEqual(bill.usage, expectedUsage);
  assert.equal(bill.cost.status, 'unknown'); assert.equal(bill.cost.amount, null);
  assert.deepEqual(f.store.listImageOutputs(f.project.id).items, []);
  assert.equal(f.store.getImageBinding(f.project.id, f.task.targetKey), null);
  const history = f.store.getImageTaskHistory(f.project.id, f.task.id);
  assert.deepEqual(history.openRequests, []); assert.equal(history.requestCounts.generate, 1);
  // The final-status allowance is a fixed ceiling minus the current task row.
  // A phase/timestamp change can shrink its gzip frame and increase the remainder;
  // the encoded row plus its reservation must retain exactly the same ceiling.
  const reserved = f.store.getProjectCapacityUsage(f.project.id).imageReserved, before = f.beforeGenerationReservation;
  assert.equal(reserved.rows, before.rows); assert.deepEqual(reserved.tableRows, before.tableRows);
  const currentTask = taskRecordCost(f);
  for (const key of ['frameBytes', 'logicalBytes'])
    assert.equal(reserved[key] + currentTask[key], before[key] + f.beforeGenerationTaskCost[key], `${key} task control ceiling must be unchanged`);
  assert.equal(reserved.maxRecordBytes, before.maxRecordBytes);
  assert.ok(reserved.stagePages <= before.stagePages, 'stagePages must return within the pre-request control reservation');
  return bill;
}

test('production generation reserves before decrypt and persists exact loopback original plus independent usage', async t => {
  const f = await fixture(t);
  f.onDecrypt = () => { assert.equal(f.rows().length, 1); assert.equal(f.rows()[0].status, 'pending'); assert.ok(f.store.getProjectCapacityUsage(f.project.id).imageReserved.logicalBytes > 40 * 1024 * 1024); };
  const result = await runImageGeneration(f.input());
  assert.equal(result.cancelled, false); assert.equal(f.decrypts, 1); assert.equal(f.calls.length, 1); assert.equal(f.calls[0].headers.authorization, `Bearer ${secret}`);
  assert.equal(f.calls[0].url, '/v1/images/generations'); assert.equal(f.calls[0].body.prompt, f.brief.payload.prompt);
  assert.deepEqual(Buffer.from(f.store.getImageOutputBytes(f.project.id, result.output.id, 'raw').data), f.raw);
  const bill = f.store.getBillingRequest(result.requestId), attempt = f.store.getImageAttempt(f.project.id, result.requestId);
  assert.equal(bill.subject.stage, 'generate'); assert.equal(bill.status, 'succeeded'); assert.equal(bill.cost.status, 'unknown');
  assert.equal(bill.usage.inputTokens, 9); assert.equal(bill.usage.outputTokens, 13); assert.equal(bill.observationCount, 2);
  assert.equal(attempt.snapshot.request.briefHash, f.brief.hash); assert.equal(attempt.snapshot.request.parameters.size, '1024x1536');
  assert.equal(f.store.getProjectCapacityUsage(f.project.id).imageReserved.logicalBytes < 1024 * 1024, true);
  assert.equal(JSON.stringify({ attempt, bill, result }).includes(secret), false);
});

test('generation refuses modified briefs, extra references and unrepresented aspect ratios before reservation', async t => {
  const f = await fixture(t), modified = structuredClone(f.brief); modified.payload.prompt = '替换提示词';
  await assert.rejects(runImageGeneration(f.input({ brief: modified })), error('IMAGE_GENERATION_SOURCE_CHANGED'));
  await assert.rejects(runImageGeneration(f.input({ references: [{ id: 'extra', expectedHash: 'a'.repeat(64), mimeType: 'image/png', bytes: f.raw }] })), error('IMAGE_GENERATION_REFERENCES'));
  for (const parameters of [{}, { size: 'auto' }, { size: '1024x1024' }, { size: '1024x1536', aspect_ratio: '1:1' }])
    await assert.rejects(runImageGeneration(f.input({ parameters })), error('IMAGE_GENERATION_ASPECT_RATIO'));
  assert.equal(f.rows().length, 0); assert.equal(f.decrypts, 0); assert.equal(f.calls.length, 0);
});

test('capacity rejection never decrypts or calls image provider', async t => {
  const f = await fixture(t), store = bridge(f.store, { beginImageRequest() { throw Error(`${secret}: capacity`); } });
  await assert.rejects(runImageGeneration(f.input({ store })), e => error('IMAGE_GENERATION_RESERVATION')(e) && !e.accountingPending && e.requestId === null);
  assert.equal(f.decrypts, 0); assert.equal(f.calls.length, 0); assert.equal(f.rows().length, 0);
});

test('stale image connection is settled without any transport or credential read', async t => {
  const f = await fixture(t), input = f.input();
  await f.connections.upsertCustom({ id: f.connection.id, displayName: '已变更', modelId: 'fixture-new-paint', baseUrl: f.baseUrl, capabilities: caps });
  await assert.rejects(runImageGeneration(input), e => error('IMAGE_PROVIDER_AUTH_REQUIRED')(e) && !e.accountingPending);
  assert.equal(f.decrypts, 0); assert.equal(f.calls.length, 0); assert.equal(f.rows()[0].status, 'failed');
  const bill = settledWithoutImage(f, 'failed', zeroUsage);
  assert.equal(bill.outcome.errorCode, 'AUTH_REQUIRED'); assert.equal(bill.observationCount, 0);
});

test('cancellation during lazy image credential read settles known zero without a fetch attempt', async t => {
  const f = await fixture(t), controller = new AbortController(); let fetches = 0;
  f.onDecrypt = () => { assert.equal(f.rows().length, 1); assert.equal(f.rows()[0].status, 'pending'); controller.abort(); };
  const client = new ImageProviderClient({ fetch: (...args) => { fetches++; return fetch(...args); } });
  await assert.rejects(runImageGeneration(f.input({ client, signal: controller.signal })),
    e => error('IMAGE_PROVIDER_CANCELLED')(e) && !!e.requestId && !e.accountingPending && e.output === null);
  assert.equal(f.decrypts, 1); assert.equal(fetches, 0); assert.equal(f.calls.length, 0);
  const bill = settledWithoutImage(f, 'cancelled', zeroUsage);
  assert.equal(bill.outcome.errorCode, 'CANCELLED'); assert.equal(bill.observationCount, 0);
});

test('real image HTTP auth failure without usage remains unknown after dispatch', async t => {
  const f = await fixture(t, { handle(_req, res) {
    res.writeHead(401, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: 'fixture-auth-rejection' }));
  } });
  await assert.rejects(runImageGeneration(f.input()), e => error('IMAGE_PROVIDER_AUTH_REQUIRED')(e) && !e.accountingPending);
  assert.equal(f.decrypts, 1); assert.equal(f.calls.length, 1);
  const bill = settledWithoutImage(f, 'failed', { status: 'unknown' });
  assert.equal(bill.outcome.errorCode, 'AUTH_REQUIRED'); assert.equal(bill.observationCount, 1);
});

test('real image HTTP disconnect without any response evidence remains unknown after dispatch', async t => {
  const f = await fixture(t, { handle(_req, res) { res.destroy(); } });
  await assert.rejects(runImageGeneration(f.input()), e => error('IMAGE_PROVIDER_UNAVAILABLE')(e) && !e.accountingPending);
  assert.equal(f.decrypts, 1); assert.equal(f.calls.length, 1);
  const bill = settledWithoutImage(f, 'failed', { status: 'unknown' });
  assert.equal(bill.outcome.errorCode, 'NETWORK'); assert.equal(bill.observationCount, 0);
});

for (const headersObserved of [false, true]) test(`trusted image client ${headersObserved ? 'false dispatch with header evidence' : 'missing dispatch marker'} cannot imply zero usage`, async t => {
  const f = await fixture(t);
  // Deliberately inconsistent/legacy host outcomes must fail conservatively.
  // This client is only for the boundary regression; the cases above use the real transport.
  const client = { async generate(request, host) {
    const id = await host.reserve(request);
    if (headersObserved) await host.observe(id, { source: 'image-response-header', protocol: 'openai-images', providerRequestId: 'fixture-observed-header',
      usage: { status: 'unknown', inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null,
        inputImageTokens: null, inputTextTokens: null, outputImageTokens: null, outputTextTokens: null } });
    await host.settle(id, { status: 'failed', responseComplete: false, ...(headersObserved ? { dispatched: false } : {}), errorCode: 'IMAGE_PROVIDER_UNAVAILABLE' });
    throw new ImageProviderError('IMAGE_PROVIDER_UNAVAILABLE');
  } };
  await assert.rejects(runImageGeneration(f.input({ client })), e => error('IMAGE_PROVIDER_UNAVAILABLE')(e) && !e.accountingPending);
  assert.equal(f.decrypts, 0); assert.equal(f.calls.length, 0);
  const bill = settledWithoutImage(f, 'failed', { status: 'unknown' });
  assert.equal(bill.observationCount, headersObserved ? 1 : 0);
});

test('pre-aborted generation does not consume request budget', async t => {
  const f = await fixture(t), controller = new AbortController(); controller.abort();
  await assert.rejects(runImageGeneration(f.input({ signal: controller.signal })), e => error('IMAGE_PROVIDER_CANCELLED')(e) && e.requestId === null && !e.accountingPending);
  assert.equal(f.rows().length, 0); assert.equal(f.decrypts, 0); assert.equal(f.calls.length, 0);
});

test('cancellation after complete response preserves paid image and usage without adopting or advancing task', async t => {
  const f = await fixture(t), controller = new AbortController();
  const store = bridge(f.store, { observeImageRequest(ticket, evidence) {
    f.store.observeImageRequest(ticket, evidence);
    if (evidence.source === 'image-response') { f.store.cancelImageTask(f.project.id, f.task.id); controller.abort(); }
  } });
  let failure; await assert.rejects(runImageGeneration(f.input({ store, signal: controller.signal })), e => { failure = e; return error('IMAGE_PROVIDER_CANCELLED')(e) && !!e.output && !e.accountingPending; });
  assert.deepEqual(Buffer.from(f.store.getImageOutputBytes(f.project.id, failure.output.id, 'raw').data), f.raw);
  const bill = f.store.getBillingRequest(failure.requestId); assert.equal(bill.status, 'cancelled'); assert.equal(bill.usage.outputTokens, 13);
  assert.equal(f.store.getImageTask(f.project.id, f.task.id).status, 'cancelled'); assert.equal(f.store.getImageBinding(f.project.id, f.task.targetKey), null);
  assert.equal(f.store.getProjectCapacityUsage(f.project.id).imageReserved.rows, 0);
});

test('fee observation failure still preserves valid paid original while accounting remains pending', async t => {
  const f = await fixture(t); let settlements = 0, closes = 0;
  const store = bridge(f.store, { observeImageRequest() { throw Error(secret); }, settleImageRequest() { settlements++; }, closeImageRequest() { closes++; } });
  let failure; await assert.rejects(runImageGeneration(f.input({ store })), e => { failure = e; return error('IMAGE_GENERATION_PERSISTENCE')(e) && e.accountingPending && !!e.output; });
  assert.equal(settlements, 0); assert.equal(closes, 0); assert.equal(f.rows()[0].status, 'pending');
  assert.deepEqual(Buffer.from(f.store.getImageOutputBytes(f.project.id, failure.output.id, 'raw').data), f.raw);
  assert.equal(f.calls.length, 1); assert.equal(f.decrypts, 1);
  assert.equal(f.store.getImageBinding(f.project.id, f.task.targetKey), null);
  assert.ok(f.store.getProjectCapacityUsage(f.project.id).imageReserved.rows > 0);
});

for (const stage of ['recordReceivedImage', 'settleImageRequest', 'closeImageRequest']) test(`failure in ${stage} keeps obligations open and never repeats settlement`, async t => {
  const f = await fixture(t); let calls = 0; const store = bridge(f.store, { [stage]() { calls++; throw Error(secret); } });
  let failure; await assert.rejects(runImageGeneration(f.input({ store })), e => { failure = e; return error('IMAGE_GENERATION_PERSISTENCE')(e) && e.accountingPending; });
  assert.equal(calls, 1); assert.equal(!!failure.output, stage !== 'recordReceivedImage');
  assert.equal(f.rows()[0].status, stage === 'closeImageRequest' ? 'succeeded' : 'pending');
  assert.ok(f.store.getProjectCapacityUsage(f.project.id).imageReserved.rows > 0);
  if (failure.output) assert.deepEqual(Buffer.from(f.store.getImageOutputBytes(f.project.id, failure.output.id, 'raw').data), f.raw);
});

test('image request freezes connection, brief and explicit parameters before awaited credential read', async t => {
  const f = await fixture(t), gate = defer(), entered = defer(); f.onDecrypt = async () => { entered.resolve(); await gate.promise; };
  const input = f.input({ connection: structuredClone(f.connection), brief: structuredClone(f.brief), parameters: { size: '1024x1536' } });
  const pending = runImageGeneration(input); await entered.promise;
  input.connection.profile.baseUrl = 'https://must-not-fetch.invalid'; input.connection.profile.modelId = 'wrong'; input.connection.displayName = 'mutated';
  input.brief.payload.prompt = 'mutated'; input.parameters.size = '1024x1024'; gate.resolve();
  const result = await pending, bill = f.store.getBillingRequest(result.requestId);
  assert.equal(f.calls[0].body.model, 'fixture-paint'); assert.equal(f.calls[0].body.prompt, f.brief.payload.prompt); assert.equal(f.calls[0].body.size, '1024x1536');
  assert.equal(bill.displayName, '绘图机制验证'); assert.equal(bill.modelId, 'fixture-paint');
});

test('selected exact generated reference is transmitted and reference substitution fails before credentials', async t => {
  const f = await fixture(t), first = await runImageGeneration(f.input()); f.store.cancelImageTask(f.project.id, f.task.id);
  f.start([{ kind: 'generated-image', outputId: first.output.id }]);
  const view = f.store.getImageOutputBytes(f.project.id, first.output.id, 'view'), selected = f.brief.payload.references[0];
  const references = [{ id: selected.id, expectedHash: selected.hash, mimeType: 'image/png', bytes: view.data }];
  await assert.rejects(runImageGeneration(f.input({ references: [{ ...references[0], expectedHash: 'f'.repeat(64) }] })), error('IMAGE_GENERATION_REFERENCES'));
  const result = await runImageGeneration(f.input({ references }));
  assert.equal(f.decrypts, 2); assert.equal(f.calls.length, 2); assert.equal(f.calls[1].url, '/v1/images/edits');
  const sent = Buffer.from(f.calls[1].body.images[0].image_url.split(',')[1], 'base64'); assert.deepEqual(sent, Buffer.from(view.data));
  assert.equal(f.store.getImageAttempt(f.project.id, result.requestId).snapshot.request.references[0].hash, selected.hash);
});

test('OpenRouter generation retains endpoint quote and exact decimal actual cost separately', async t => {
  const endpoint = { version: 'image-endpoint-v1', protocol: 'openrouter-images', modelId: 'fixture/paint', source: 'openrouter-image-endpoints', fetchedAt: 100,
    providerTag: 'fixture', providerName: 'Fixture', ...caps, pricing: [{ billable: 'output_image', unit: 'image', rawCostUsd: '0.0400', costUsd: '0.04' }] };
  const f = await fixture(t, { connectionOptions: { client: { endpoints: async () => ({ source: 'openrouter-image-endpoints', fetchedAt: 100, modelId: 'fixture/paint', endpoints: [endpoint] }) } } });
  const connection = await f.connections.upsertOpenRouter({ displayName: 'OpenRouter 绘图夹具', modelId: 'fixture/paint', providerTag: 'fixture', apiKey: secret });
  const client = new ImageProviderClient({ fetch: (url, init) => { assert.equal(url, 'https://openrouter.ai/api/v1/images'); return fetch(`${f.baseUrl}/images`, init); } });
  const result = await runImageGeneration(f.input({ connection, getApiKey: f.connections.credentialReader(connection.id, connection.revision), client, parameters: { aspect_ratio: '2:3' } }));
  const bill = f.store.getBillingRequest(result.requestId); assert.deepEqual(bill.snapshot.billing.pricing.pricing, endpoint.pricing);
  assert.equal(bill.snapshot.billing.pricing.providerTag, 'fixture'); assert.equal(bill.cost.status, 'actual');
  assert.equal(bill.cost.amount, '0.000001234567890123456789012345678901'); assert.equal(bill.observations.at(-1).rawCost, bill.cost.amount);
  assert.deepEqual(f.calls[0].body.provider, { only: ['fixture'], allow_fallbacks: false });
});
