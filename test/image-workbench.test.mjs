import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { ImageConnectionStore } from '../dist/app/image-connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
import { prepareGeneratedImage, prepareImageReviewDelivery } from '../dist/images/admission.js';

const vault = { async protect(value) { return `fixture:${Buffer.from(value).toString('base64')}`; }, async unprotect(value) { return Buffer.from(value.slice(8), 'base64').toString(); } };
const secret = 'synthetic-image-workbench-secret';
const policy = { maxBriefRequests: 4, maxGenerationRequests: 1, maxReviewRequests: 3, autoAdopt: false };
const metadata = stage => ({ connectionId: 'fixture', modelId: 'fixture', protocol: stage === 'generate' ? 'openai-images' : 'openai-completions', billing: { source: 'custom-api', mode: 'api', displayName: '机制夹具', revision: 1 } });
const success = { status: 'succeeded', usage: { status: 'unknown' }, errorCode: null };
async function fixture(t) {
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:', { vault }), images = new ImageConnectionStore(':memory:', { vault });
  const app = await startWorkbench({ store, connections, imageConnections: images, port: 0 });
  const session = await (await fetch(`${app.url}/api/session`)).json();
  const request = async (path, method = 'GET', input, headers = {}) => fetch(`${app.url}${path}`, { method, headers: { 'x-novel-session': session.token,
    ...(input !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }, ...(input !== undefined ? { body: JSON.stringify(input) } : {}) });
  const project = store.createProject({ title: '蓝窗', brief: '测试图片接口。', genres: ['关系'] });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  const candidate = store.saveCandidate(lease, { text: '她将一只白瓷杯放在蓝色窗前，雨声停了。', baseCanonRevision: 0, policyHash: project.policyHash });
  for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: project.id, candidateId: candidate.id, kind, status: 'pass', issues: [], summary: '机制测试。',
    textHash: candidate.textHash, baseCanonRevision: 0, policyHash: candidate.policyHash, ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id });
  const target = { kind: 'chapter', projectId: project.id, visibility: 'official', chapter: 1, candidateId: candidate.id, textHash: candidate.textHash, contextId: null, contextHash: null, revisionJobId: null };
  t.after(async () => { await app.close(); images.close(); connections.close(); store.close(); });
  return { store, connections, images, app, session, request, project, candidate, target, prefix: `/api/projects/${project.id}` };
}
async function savedImage(f) {
  const task = f.store.createImageTask(f.project.id, { target: f.target, policy, intent: '安静的窗前', references: [] }), lease = f.store.claimImageTask(f.project.id, task.id);
  const a = f.store.beginImageRequest(lease, { stage: 'brief', metadata: metadata('brief') }); f.store.settleImageRequest(a.ticket, success);
  const brief = f.store.saveImageBrief(lease, a.ticket.requestId, { version: 'image-brief-v1', purpose: '配图', composition: '窗前静物', prompt: '白瓷杯与蓝窗', required: task.context.requirements, excluded: [],
    sourceUses: task.context.sources.map(s => ({ id: s.id, hash: s.hash, rationale: '本章正文' })), references: [], scene: { candidateId: f.candidate.id, textHash: f.candidate.textHash,
      start: 0, end: 2, quoteHash: hashText([...f.candidate.text].slice(0, 2).join('')) }, output: { aspectRatio: '1:1', leaveTitleSpace: false } });
  f.store.closeImageRequest(a.ticket);
  const b = f.store.beginImageRequest(lease, { stage: 'generate', metadata: metadata('generate'), briefId: brief.id });
  const raw = await sharp({ create: { width: 9, height: 9, channels: 3, background: '#3470ab' } }).png().toBuffer();
  const output = f.store.recordReceivedImage(b.ticket, await prepareGeneratedImage(f.project.id, b.ticket.requestId, raw, 'png'));
  f.store.settleImageRequest(b.ticket, success); f.store.closeImageRequest(b.ticket);
  const c = f.store.beginImageRequest(lease, { stage: 'review', metadata: metadata('review'), briefId: brief.id, outputId: output.id });
  const view = f.store.getImageReviewBytes(c.ticket); f.store.settleImageRequest(c.ticket, success);
  f.store.recordImageReviewDelivery(c.ticket, prepareImageReviewDelivery({ projectId: f.project.id, requestId: c.ticket.requestId, outputId: output.id, viewHash: view.hash }, view.data, view.data));
  const review = f.store.saveImageReview(lease, c.ticket.requestId, { version: 'image-review-v1', status: 'pass', summary: '仅验证接口采用机制，不代表真实模型审美判断。', issues: [] });
  f.store.closeImageRequest(c.ticket); f.store.pauseOwnedImageTask(lease, 'awaiting-image-adoption');
  return { task, output, review, raw, view };
}

test('image connection HTTP uses existing local guard and never returns saved credentials', async t => {
  const f = await fixture(t); assert.equal(f.session.capabilities.images, true);
  assert.equal((await fetch(`${f.app.url}/api/image-connections`)).status, 403);
  assert.equal((await f.request('/api/image-connections', 'GET', undefined, { origin: 'https://outside.invalid' })).status, 403);
  const created = await f.request('/api/image-connections', 'POST', { displayName: '自定义绘图', baseUrl: 'https://images.example.invalid/v1', modelId: 'fixture-paint', apiKey: secret,
    capabilities: { operations: ['generate'], parameters: { size: { type: 'boolean' } }, supportsStreaming: false } });
  assert.equal(created.status, 200); const connection = (await created.json()).connection;
  const response = await f.request('/api/image-connections'); const text = await response.text();
  assert.doesNotMatch(text, new RegExp(secret)); assert.equal(JSON.parse(text).connections[0].hasCredential, true);
  assert.equal((await f.request(`/api/image-connections/${connection.id}`, 'DELETE')).status, 200);
});

test('HTTP exposes saved history, exact bytes and manual adoption with idempotent response replay', async t => {
  const f = await fixture(t), saved = await savedImage(f);
  const detail = await (await f.request(`${f.prefix}/image-tasks/${saved.task.id}`)).json();
  assert.equal(detail.history.outputs[0].id, saved.output.id); assert.equal(detail.history.reviews[0].id, saved.review.id);
  assert.equal(detail.active, false); assert.deepEqual(detail.history.requestCounts, { brief: 1, generate: 1, review: 1 });
  assert.doesNotMatch(JSON.stringify(detail), /lease_token|token_hash|dataBase64/);
  const downloaded = await f.request(`${f.prefix}/image-outputs/${saved.output.id}/raw`);
  assert.equal(downloaded.headers.get('content-type'), 'image/png'); assert.match(downloaded.headers.get('content-disposition'), /attachment/);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), saved.raw);
  const preview = await f.request(`${f.prefix}/image-outputs/${saved.output.id}/view`);
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()), Buffer.from(saved.view.data));
  const choose = { outputId: saved.output.id, reviewId: saved.review.id, expectedBindingRevision: 0 };
  const first = await f.request(`${f.prefix}/image-tasks/${saved.task.id}/adopt`, 'POST', choose); assert.equal(first.status, 200);
  const replay = await f.request(`${f.prefix}/image-tasks/${saved.task.id}/adopt`, 'POST', choose); assert.equal(replay.status, 200);
  assert.deepEqual(await replay.json(), await first.json());
  assert.equal(f.store.listBillingRequests().summary.totalRequests, 3);
});

test('project image gallery is scoped and uses bounded metadata pagination', async t => {
  const f = await fixture(t), first = await savedImage(f), second = await savedImage(f);
  const page = await (await f.request(`${f.prefix}/image-outputs?limit=1`)).json();
  assert.equal(page.items.length, 1); assert(page.nextCursor);
  const next = await (await f.request(`${f.prefix}/image-outputs?limit=1&beforeAt=${page.nextCursor.createdAt}&beforeId=${page.nextCursor.id}`)).json();
  assert.deepEqual(new Set([...page.items, ...next.items].map(o => o.id)), new Set([first.output.id, second.output.id]));
  assert.equal(next.nextCursor, null);
  const other = f.store.createProject({ title: '另一本', brief: '隔离测试', genres: ['关系'] });
  assert.notEqual((await f.request(`/api/projects/${other.id}/image-outputs/${first.output.id}/raw`)).status, 200);
  for (const query of ['limit=0', 'limit=101', 'beforeAt=1', 'limit=1&limit=2', 'secret=value']) assert.notEqual((await f.request(`${f.prefix}/image-outputs?${query}`)).status, 200);
});

test('image task HTTP rejects missing vision before task creation or model billing', async t => {
  const f = await fixture(t);
  const text = await f.connections.upsert({ displayName: '文字专用', apiKey: secret, profile: { protocol: 'openai-completions', baseUrl: 'https://text.example.invalid/v1', modelId: 'text-only', imageInput: false } });
  const image = await f.images.upsertCustom({ displayName: '绘图', apiKey: secret, baseUrl: 'https://images.example.invalid/v1', modelId: 'paint', capabilities: { operations: ['generate'], parameters: { size: { type: 'enum', values: ['1024x1024'] } }, supportsStreaming: false } });
  const response = await f.request(`${f.prefix}/image-tasks`, 'POST', { target: f.target, policy, intent: '', references: [], directorConnectionId: text.id, imageConnectionId: image.id });
  assert.equal(response.status, 400); assert.equal((await response.json()).error.code, 'IMAGE_DIRECTOR_VISION_REQUIRED');
  assert.deepEqual(f.store.listImageTasks(f.project.id), []); assert.equal(f.store.listBillingRequests().summary.totalRequests, 0);
});
