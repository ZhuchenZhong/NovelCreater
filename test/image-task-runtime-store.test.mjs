import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import sharp from 'sharp';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { prepareGeneratedImage, prepareImageReviewDelivery } from '../dist/images/admission.js';
import { prepareImageMaterial } from '../dist/materials/image-admission.js';
import { imageTaskReferences } from '../dist/images/context.js';
import { imageBytesHash } from '../dist/images/domain.js';

const success = { status: 'succeeded', errorCode: null, usage: { status: 'unknown' } };
const policy = { maxBriefRequests: 3, maxGenerationRequests: 3, maxReviewRequests: 3, autoAdopt: true };
const metadata = stage => ({ connectionId: 'offline-runtime-fixture', modelId: 'fixture', protocol: stage === 'generate' ? 'openai-images' : 'openai-completions',
  billing: { source: 'custom-api', mode: 'api', displayName: '离线图片运行器夹具', revision: 1 } });
function fixture(t) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'image-runtime-store-')), f = { directory, now: 10000 };
  const store = f.store = new NovelStore(join(directory, 'novel.sqlite'), { now: () => f.now });
  const project = f.project = store.createProject({ title: '雨窗', brief: '图片运行器机制夹具。', genres: ['关系'] });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  const candidate = f.candidate = store.saveCandidate(lease, { text: '𠮷把铜钥匙放在窗台，雨还没有停。', baseCanonRevision: 0, policyHash: project.policyHash });
  for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: project.id, candidateId: candidate.id, kind, status: 'pass', issues: [],
    summary: '机制夹具。', textHash: candidate.textHash, baseCanonRevision: 0, policyHash: project.policyHash, ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id });
  f.target = { kind: 'chapter', projectId: project.id, visibility: 'official', chapter: 1, candidateId: candidate.id, textHash: candidate.textHash,
    contextId: null, contextHash: null, revisionJobId: null };
  f.task = (references = []) => store.createImageTask(project.id, { target: f.target, intent: '冷色调', references, policy });
  f.start = () => { const task = f.task(); return { task, lease: store.claimImageTask(project.id, task.id, 1000) }; };
  f.history = task => store.getImageTaskHistory(project.id, task.id);
  t.after(() => { store.close(); const child = relative(root, directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  return f;
}
function brief(f, flow) {
  const request = f.store.beginImageRequest(flow.lease, { stage: 'brief', metadata: metadata('brief') }); f.store.settleImageRequest(request.ticket, success);
  const payload = { version: 'image-brief-v1', purpose: '正文插图', composition: '冷色的窗台', prompt: '铜钥匙与雨窗', required: flow.task.context.requirements,
    excluded: [], sourceUses: flow.task.context.sources.map(source => ({ id: source.id, hash: source.hash, rationale: '确切来源' })), references: [],
    scene: { candidateId: f.candidate.id, textHash: f.candidate.textHash, start: 0, end: 1, quoteHash: hashText('𠮷') }, output: { aspectRatio: '1:1', leaveTitleSpace: false } };
  const value = f.store.saveImageBrief(flow.lease, request.ticket.requestId, payload); f.store.closeImageRequest(request.ticket);
  return { ...flow, brief: value, briefRequest: request };
}
async function receive(f, flow) {
  const request = f.store.beginImageRequest(flow.lease, { stage: 'generate', metadata: metadata('generate'), briefId: flow.brief.id });
  const raw = await sharp({ create: { width: 5, height: 7, channels: 3, background: '#345678' } }).png().toBuffer();
  const prepared = await prepareGeneratedImage(f.project.id, request.ticket.requestId, raw, 'png');
  const output = f.store.recordReceivedImage(request.ticket, prepared); f.store.settleImageRequest(request.ticket, success); f.store.closeImageRequest(request.ticket);
  return { ...flow, output, raw, request };
}

function failReview(f, flow) {
  const request = f.store.beginImageRequest(flow.lease, { stage: 'review', briefId: flow.brief.id, outputId: flow.output.id, metadata: metadata('review') });
  const view = f.store.getImageReviewBytes(request.ticket); f.store.settleImageRequest(request.ticket, success);
  f.store.recordImageReviewDelivery(request.ticket, prepareImageReviewDelivery({ projectId: f.project.id, requestId: request.ticket.requestId,
    outputId: flow.output.id, viewHash: view.hash }, view.data, view.data));
  const review = f.store.saveImageReview(flow.lease, request.ticket.requestId, { version: 'image-review-v1', status: 'fail', summary: '必须按失败图返修。',
    issues: [{ code: 'WRONG_LIGHT', severity: 'major', message: '窗边光线方向错误。' }] });
  f.store.closeImageRequest(request.ticket); return { ...flow, review };
}

test('image runtime history is scoped, detached, ordered and excludes bytes and owner tokens', async t => {
  const f = fixture(t), first = f.start(), other = f.start();
  assert.deepEqual(f.history(first.task), { attempts: [], briefs: [], outputs: [], reviews: [], openRequests: [], requestCounts: { brief: 0, generate: 0, review: 0 } });
  const flow = await receive(f, brief(f, first)); await receive(f, brief(f, other));
  const request = f.store.beginImageRequest(flow.lease, { stage: 'review', briefId: flow.brief.id, outputId: flow.output.id, metadata: metadata('review') });
  const history = f.history(first.task);
  assert.equal(history.attempts.length, 3); assert.deepEqual(history.briefs, [flow.brief]); assert.deepEqual(history.outputs, [flow.output]);
  assert.deepEqual(history.attempts.map(attempt => attempt.stage), ['brief', 'generate', 'review']);
  assert.deepEqual(history.requestCounts, { brief: 1, generate: 1, review: 1 });
  assert.deepEqual(history.openRequests, [{ requestId: request.ticket.requestId, stage: 'review' }]);
  assert(!JSON.stringify(history).includes(request.ticket.token)); assert(!JSON.stringify(history).includes(flow.raw.toString('base64')));
  assert.equal(history.outputs[0].raw, undefined); assert.equal(history.outputs[0].data, undefined);
  history.briefs[0].payload.prompt = 'changed'; assert.equal(f.history(first.task).briefs[0].payload.prompt, '铜钥匙与雨窗');
  const view = f.store.getImageReviewBytes(request.ticket); f.store.settleImageRequest(request.ticket, success);
  f.store.recordImageReviewDelivery(request.ticket, prepareImageReviewDelivery({ projectId: f.project.id, requestId: request.ticket.requestId,
    outputId: flow.output.id, viewHash: view.hash }, view.data, view.data));
  const review = f.store.saveImageReview(flow.lease, request.ticket.requestId, { version: 'image-review-v1', status: 'pass', summary: '确切像素交付机制。', issues: [] });
  f.store.closeImageRequest(request.ticket);
  assert.deepEqual(f.history(first.task).reviews, [review]); assert.deepEqual(f.history(first.task).openRequests, []);
  const outsider = f.store.createProject({ title: '另一项目', brief: '机制夹具', genres: ['关系'] });
  assert.throws(() => f.store.getImageTaskHistory(outsider.id, first.task.id), { code: 'IMAGE_TASK_NOT_FOUND' });
});

test('runtime history finds retained paid output by ledger after restore removes its execution attempt', async t => {
  const f = fixture(t), flow = brief(f, f.start()), path = join(f.directory, 'before-output.novelbackup'), options = { scratchDirectory: f.directory };
  await f.store.exportProjectBackupFile(f.project.id, path, options);
  const generated = await receive(f, flow); f.store.pauseImageTask(f.project.id, flow.task.id);
  await f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint }, options);
  const history = f.history(flow.task);
  assert.equal(history.attempts.length, 1); assert.equal(history.attempts[0].stage, 'brief');
  assert.deepEqual(history.outputs, [generated.output]); assert.equal(history.outputs[0].briefId, history.briefs[0].id);
  assert.equal(f.store.getImageTask(f.project.id, flow.task.id).status, 'paused');
  assert.equal(f.store.getBillingRequest(generated.request.ticket.requestId).status, 'succeeded');
  assert.deepEqual(history.requestCounts, { brief: 1, generate: 1, review: 0 });
  const progress = f.store.getImageTaskProgress(f.project.id, flow.task.id);
  assert.equal(progress.next, 'review'); assert.equal(progress.canResume, true);
  assert.equal(progress.maxRevisions, 0); assert.equal(Object.hasOwn(f.store.getImageTask(f.project.id, flow.task.id).policy, 'maxRevisions'), false);
  f.store.resumeImageTask(f.project.id, flow.task.id); const lease = f.store.claimImageTask(f.project.id, flow.task.id);
  const review = f.store.beginImageRequest(lease, { stage: 'review', briefId: flow.brief.id, outputId: generated.output.id, metadata: metadata('review') });
  const view = f.store.getImageReviewBytes(review.ticket); f.store.settleImageRequest(review.ticket, success);
  f.store.recordImageReviewDelivery(review.ticket, prepareImageReviewDelivery({ projectId: f.project.id, requestId: review.ticket.requestId,
    outputId: generated.output.id, viewHash: view.hash }, view.data, view.data));
  f.store.saveImageReview(lease, review.ticket.requestId, { version: 'image-review-v1', status: 'pass', summary: '恢复后重新审查同一已付费原图。', issues: [] });
  f.store.closeImageRequest(review.ticket);
  assert.deepEqual(f.history(flow.task).outputs, [generated.output]);
  assert.deepEqual(f.history(flow.task).requestCounts, { brief: 1, generate: 1, review: 1 });
});

test('runtime history retains unknown-cost failed generation count after restore removes the attempt without an output', async t => {
  const f = fixture(t), flow = brief(f, f.start()), path = join(f.directory, 'before-failed-request.novelbackup'), options = { scratchDirectory: f.directory };
  await f.store.exportProjectBackupFile(f.project.id, path, options);
  const request = f.store.beginImageRequest(flow.lease, { stage: 'generate', metadata: metadata('generate'), briefId: flow.brief.id });
  f.store.settleImageRequest(request.ticket, { status: 'failed', errorCode: 'NETWORK', usage: { status: 'unknown' } }); f.store.closeImageRequest(request.ticket);
  f.store.pauseImageTask(f.project.id, flow.task.id);
  await f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint }, options);
  const history = f.history(flow.task);
  assert.equal(history.attempts.filter(attempt => attempt.stage === 'generate').length, 0); assert.equal(history.outputs.length, 0);
  assert.deepEqual(history.openRequests, []); assert.deepEqual(history.requestCounts, { brief: 1, generate: 1, review: 0 });
});

for (const retained of ['paid-brief', 'received-output']) test(`restoring before repair keeps ${retained} evidence and cannot pay for the same missing repair again`, async t => {
  const f = fixture(t), task = f.store.createImageTask(f.project.id, { target: f.target, intent: '修正窗边光线', references: [],
    policy: { maxBriefRequests: 6, maxGenerationRequests: 3, maxReviewRequests: 3, maxRevisions: 2, autoAdopt: true } });
  const initial = failReview(f, await receive(f, brief(f, { task, lease: f.store.claimImageTask(f.project.id, task.id) })));
  const path = join(f.directory, 'before-repair.novelbackup'), options = { scratchDirectory: f.directory };
  await f.store.exportProjectBackupFile(f.project.id, path, options);
  assert.equal(f.store.getImageTaskProgress(f.project.id, task.id).next, 'repair');
  const request = f.store.beginImageRequest(initial.lease, { stage: 'brief', metadata: metadata('brief'), repairReviewId: initial.review.id });
  let generated;
  if (retained === 'received-output') {
    const view = f.store.getImageOutputBytes(f.project.id, initial.output.id, 'view');
    f.store.settleImageRequest(request.ticket, success);
    f.store.recordImageReviewDelivery(request.ticket, prepareImageReviewDelivery({ projectId: f.project.id, requestId: request.ticket.requestId,
      outputId: initial.output.id, viewHash: view.hash }, view.data, view.data));
    const nextBrief = f.store.saveImageBrief(initial.lease, request.ticket.requestId, { ...initial.brief.payload, prompt: '修正后的光线，保留窗台与铜钥匙。' });
    f.store.closeImageRequest(request.ticket);
    generated = await receive(f, { ...initial, brief: nextBrief });
  } else {
    f.store.settleImageRequest(request.ticket, { status: 'failed', errorCode: 'NETWORK', usage: { status: 'unknown' } });
    f.store.closeImageRequest(request.ticket);
  }
  f.store.pauseImageTask(f.project.id, task.id);
  const paidBefore = f.store.listBillingRequests({ imageTaskId: task.id }).summary.totalRequests;
  await f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint }, options);
  const history = f.history(task);
  assert.equal(history.attempts.some(attempt => attempt.requestId === request.ticket.requestId), false);
  assert.deepEqual(history.briefs, [initial.brief]); assert.deepEqual(history.reviews, [initial.review]);
  assert.equal(history.requestCounts.brief, 2); assert.deepEqual(history.openRequests, []);
  assert.equal(f.store.getBillingRequest(request.ticket.requestId).status, retained === 'received-output' ? 'succeeded' : 'failed');
  if (generated) {
    assert.equal(history.outputs.length, 2); assert.ok(history.outputs.some(output => output.id === generated.output.id));
    assert.equal(history.briefs.some(brief => brief.id === generated.output.briefId), false);
    assert.deepEqual(Buffer.from(f.store.getImageOutputBytes(f.project.id, generated.output.id, 'raw').data), generated.raw);
    assert.equal(f.store.getBillingRequest(generated.request.ticket.requestId).status, 'succeeded');
  } else assert.deepEqual(history.outputs, [initial.output]);
  const progress = f.store.getImageTaskProgress(f.project.id, task.id);
  assert.equal(progress.next, 'stopped'); assert.equal(progress.canResume, false); assert.equal(progress.reason, 'IMAGE_PREVIOUS_ATTEMPT_UNRESOLVED');
  f.store.resumeImageTask(f.project.id, task.id); const lease = f.store.claimImageTask(f.project.id, task.id);
  assert.throws(() => f.store.beginImageRequest(lease, { stage: 'brief', metadata: metadata('brief'), repairReviewId: initial.review.id }), { code: 'IMAGE_PREVIOUS_ATTEMPT_UNRESOLVED' });
  assert.equal(f.store.listBillingRequests({ imageTaskId: task.id }).summary.totalRequests, paidBefore);
  assert.equal(f.store.getImageBinding(f.project.id, task.targetKey), null);
});

test('closed cancelled review resumes on the same paid image without resetting modern task budgets', async t => {
  const f = fixture(t), task = f.store.createImageTask(f.project.id, { target: f.target, intent: '保留原图继续审查', references: [],
    policy: { maxBriefRequests: 6, maxGenerationRequests: 3, maxReviewRequests: 3, maxRevisions: 2, autoAdopt: true } });
  const flow = await receive(f, brief(f, { task, lease: f.store.claimImageTask(f.project.id, task.id) }));
  const interrupted = f.store.beginImageRequest(flow.lease, { stage: 'review', briefId: flow.brief.id, outputId: flow.output.id, metadata: metadata('review') });
  f.store.pauseImageTask(f.project.id, task.id);
  f.store.settleImageRequest(interrupted.ticket, { status: 'cancelled', errorCode: 'CANCELLED', usage: { status: 'unknown' } });
  f.store.closeImageRequest(interrupted.ticket);
  const progress = f.store.getImageTaskProgress(f.project.id, task.id);
  assert.equal(progress.next, 'review'); assert.equal(progress.canResume, true); assert.equal(progress.round, 1); assert.equal(progress.generated, 1);
  f.store.resumeImageTask(f.project.id, task.id); const lease = f.store.claimImageTask(f.project.id, task.id);
  const request = f.store.beginImageRequest(lease, { stage: 'review', briefId: flow.brief.id, outputId: flow.output.id, metadata: metadata('review') });
  const view = f.store.getImageReviewBytes(request.ticket); f.store.settleImageRequest(request.ticket, success);
  f.store.recordImageReviewDelivery(request.ticket, prepareImageReviewDelivery({ projectId: f.project.id, requestId: request.ticket.requestId,
    outputId: flow.output.id, viewHash: view.hash }, view.data, view.data));
  f.store.saveImageReview(lease, request.ticket.requestId, { version: 'image-review-v1', status: 'pass', summary: '同图接续审查通过。', issues: [] });
  f.store.closeImageRequest(request.ticket);
  assert.deepEqual(f.history(task).outputs, [flow.output]); assert.deepEqual(f.history(task).requestCounts, { brief: 1, generate: 1, review: 2 });
  assert.deepEqual(f.store.getImageTask(f.project.id, task.id).policy, task.policy);
  assert.equal(f.store.getBillingRequest(interrupted.ticket.requestId).status, 'cancelled');
  assert.equal(f.store.getImageTaskProgress(f.project.id, task.id).next, 'adopt');
});

test('project output gallery pages tied timestamps and keeps paid originals reachable after whole task removal', async t => {
  const f = fixture(t), path = join(f.directory, 'before-all-tasks.novelbackup'), options = { scratchDirectory: f.directory };
  await f.store.exportProjectBackupFile(f.project.id, path, options);
  const one = await receive(f, brief(f, f.start())), two = await receive(f, brief(f, f.start())), three = await receive(f, brief(f, f.start()));
  for (const flow of [one, two, three]) f.store.pauseImageTask(f.project.id, flow.task.id);
  await f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint }, options);
  assert.equal(f.store.listImageTasks(f.project.id).length, 0);
  const expected = [one.output, two.output, three.output].sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1));
  const first = f.store.listImageOutputs(f.project.id, { limit: 2 }), second = f.store.listImageOutputs(f.project.id, { limit: 2, before: first.nextCursor });
  assert.deepEqual([...first.items, ...second.items], expected); assert.equal(second.nextCursor, null);
  assert.deepEqual(f.store.listImageOutputs(f.project.id).items, expected);
  assert(!JSON.stringify(first).includes(one.raw.toString('base64')));
  const other = f.store.createProject({ title: '无图项目', brief: '机制夹具', genres: ['关系'] });
  assert.deepEqual(f.store.listImageOutputs(other.id), { items: [], nextCursor: null });
  assert.throws(() => f.store.listImageOutputs('missing-project'), { code: 'PROJECT_NOT_FOUND' });
  for (const query of [{ limit: 0 }, { limit: 101 }, { limit: '2' }, { extra: true }, { before: { createdAt: -1, id: one.output.id } }, { before: { createdAt: 10000, id: one.output.id, token: 'no' } }])
    assert.throws(() => f.store.listImageOutputs(f.project.id, query), { code: 'INVALID_IMAGE_TASK' });
});

test('frozen material references retain exact user target/focus and bytes across metadata edits', async t => {
  const f = fixture(t), raw = await sharp({ create: { width: 3, height: 4, channels: 3, background: '#123456' } }).png().toBuffer();
  const input = { filename: '钥匙.png', title: '钥匙参考', sourceNote: '原创夹具', format: 'png', encoding: 'binary', purpose: 'idea', selected: true, hidden: false,
    rawBase64: raw.toString('base64'), imageReference: { target: 'item', description: '旧铜钥匙', focus: ['金属磨损', '缺口'] } };
  const material = f.store.savePreparedImageMaterial(f.project.id, input, await prepareImageMaterial(f.project.id, 0, raw, 'png'));
  const selection = { kind: 'material-image', source: { materialId: material.materialId, version: material.version, hash: material.hash } }, task = f.task([selection]);
  const { rawBase64, ...metadataInput } = input;
  f.store.saveMaterial(f.project.id, { ...metadataInput, materialId: material.materialId, expected: selection.source, imageReference: { target: 'scene', description: '后来的场景要求', focus: ['雨'] } });
  const [reference] = f.store.getImageTaskReferences(f.project.id, task.id);
  assert.deepEqual(reference.selection, selection); assert.deepEqual(reference.intent, input.imageReference);
  assert.equal(reference.mimeType, 'image/png'); assert.equal(reference.source.hash, imageBytesHash(reference.bytes));
  assert.deepEqual(Buffer.from(reference.bytes), f.store.getMaterialImageBytes(f.project.id, selection.source));
  reference.intent.focus[0] = 'changed'; reference.bytes.fill(0);
  assert.deepEqual(f.store.getImageTaskReferences(f.project.id, task.id)[0].intent, input.imageReference);
  const badContext = structuredClone(task.context); badContext.sources.find(source => source.kind === 'material-image').hash = '0'.repeat(64);
  const { DatabaseSync } = await import('node:sqlite'), db = new DatabaseSync(join(f.directory, 'novel.sqlite'));
  try { assert.throws(() => imageTaskReferences(db, f.project.id, badContext), { code: 'IMAGE_SOURCE_SCOPE' }); } finally { db.close(); }
  assert.equal(f.store.getImageTask(f.project.id, task.id).contextHash, task.contextHash);
});

test('generated reference remains an explicit generated source with no fabricated material intent', async t => {
  const f = fixture(t), flow = await receive(f, brief(f, f.start())), selection = { kind: 'generated-image', outputId: flow.output.id }, task = f.task([selection]);
  const [reference] = f.store.getImageTaskReferences(f.project.id, task.id);
  assert.deepEqual(reference.selection, selection); assert.equal(reference.source.kind, 'generated-image'); assert.equal(reference.intent, null);
  assert.deepEqual(Buffer.from(reference.bytes), Buffer.from(f.store.getImageOutputBytes(f.project.id, flow.output.id, 'view').data));
  assert.equal(reference.source.hash, flow.output.artifact.view.hash);
});

test('owned pause rejects an expired or replaced owner and preserves the successor', t => {
  const f = fixture(t), flow = f.start(); f.now += 1001;
  assert.throws(() => f.store.pauseOwnedImageTask(flow.lease, 'old-owner-failure'), { code: 'IMAGE_LEASE_LOST' });
  const next = f.store.claimImageTask(f.project.id, flow.task.id, 1000);
  assert.throws(() => f.store.pauseOwnedImageTask(flow.lease, 'old-owner-failure'), { code: 'IMAGE_LEASE_LOST' });
  assert.equal(f.store.getImageTask(f.project.id, flow.task.id).status, 'running');
  const paused = f.store.pauseOwnedImageTask(next, 'connection-unavailable');
  assert.equal(paused.status, 'paused'); assert.equal(paused.reason, 'connection-unavailable'); assert.equal(paused.fence, next.fence + 1);
});

test('archiving atomically fences image tasks while retaining original request output/accounting rights', async t => {
  const f = fixture(t), flow = brief(f, f.start()), queued = f.task(), blocked = f.start(), cancelled = f.start();
  f.store.blockImageTask(blocked.lease, 'review-required'); f.store.cancelImageTask(f.project.id, cancelled.task.id);
  const beforeCancelled = f.store.getImageTask(f.project.id, cancelled.task.id), request = f.store.beginImageRequest(flow.lease, { stage: 'generate', briefId: flow.brief.id, metadata: metadata('generate') });
  f.store.setProjectArchived(f.project.id, true);
  for (const task of [flow.task, queued, blocked.task]) { const state = f.store.getImageTask(f.project.id, task.id); assert.equal(state.status, 'paused'); assert.equal(state.reason, 'project-archived'); }
  assert.deepEqual(f.store.getImageTask(f.project.id, cancelled.task.id), beforeCancelled);
  assert.throws(() => f.store.heartbeatImageTask(flow.lease), { code: 'IMAGE_LEASE_LOST' });
  const raw = await sharp({ create: { width: 3, height: 3, channels: 3, background: '#abcdef' } }).png().toBuffer();
  const output = f.store.recordReceivedImage(request.ticket, await prepareGeneratedImage(f.project.id, request.ticket.requestId, raw, 'png'));
  f.store.settleImageRequest(request.ticket, success); f.store.closeImageRequest(request.ticket);
  assert.equal(f.history(flow.task).outputs[0].id, output.id); assert.deepEqual(f.history(flow.task).openRequests, []);
  assert.equal(f.store.getImageBinding(f.project.id, 'chapter:1'), null);
});
