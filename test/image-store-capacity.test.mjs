import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import sharp from 'sharp';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { creationContext } from '../dist/creation/persistence.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { prepareGeneratedImage, prepareImageReviewDelivery } from '../dist/images/admission.js';

const metadata = stage => ({ connectionId: 'offline-fixture', modelId: 'fixture', protocol: stage === 'generate' ? 'openai-images' : 'openai-completions',
  billing: { source: 'custom-api', mode: 'api', displayName: '离线机制夹具', revision: 1 } });
const success = { status: 'succeeded', errorCode: null, usage: { status: 'unknown' } };
const policy = { maxBriefRequests: 3, maxGenerationRequests: 3, maxReviewRequests: 3, autoAdopt: true };
function fixture(t, cover = false) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const dir = mkdtempSync(join(root, 'image-store-')), path = join(dir, 'novel.sqlite'), stores = [];
  const f = { path, now: 10000 }; f.open = limits => { const s = new NovelStore(path, { now: () => f.now, capacityLimits: limits }); stores.push(s); return s; };
  f.store = f.open(); f.project = f.store.createProject({ title: '图像任务机制', brief: 'BRIEF_SECRET_不要在封面剧透结局。', genres: ['悬疑'] });
  const job = f.store.createJob(f.project.id, 1, cover ? undefined : { inceptionMode: 'legacy', planningMode: 'legacy' });
  const lease = f.store.claimJob(f.project.id, job.id, 300000);
  if (cover) {
    for (let i = 0; i < 4; i++) {
      let state = f.store.getJobCreation(f.project.id, job.id).state;
      state = f.store.beginCreationAttempt(lease, { revision: state.revision, hash: state.hash }).state;
      f.store.submitCreation(lease, { revision: state.revision, hash: state.hash }, creationSubmission(creationContext(state, f.store.getProject(f.project.id))));
    }
    f.target = { kind: 'cover', projectId: f.project.id, title: f.project.title, titleHash: hashText(f.project.title), creationRef: f.store.getRunCreativeDesign(f.project.id, job.id).ref };
    f.store.cancelJob(f.project.id, job.id);
  } else {
    const candidate = f.store.saveCandidate(lease, { text: '𠮷推开门，看见雨滴沿着窗框落下。她把蓝色信封放在桌上。', baseCanonRevision: 0, policyHash: f.project.policyHash });
    for (const kind of ['continuity', 'state']) f.store.recordCheck(lease, { projectId: f.project.id, candidateId: candidate.id, kind, status: 'pass', issues: [], summary: '仅离线机制验证。',
      textHash: candidate.textHash, baseCanonRevision: 0, policyHash: candidate.policyHash, ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
    f.store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id }); f.candidate = candidate;
    f.target = { kind: 'chapter', projectId: f.project.id, visibility: 'official', chapter: 1, candidateId: candidate.id, textHash: candidate.textHash, contextId: null, contextHash: null, revisionJobId: null };
  }
  f.task = () => f.store.createImageTask(f.project.id, { target: f.target, intent: '冷色，画出安静的等待。', references: [], policy });
  f.start = () => { f.taskValue = f.task(); f.lease = f.store.claimImageTask(f.project.id, f.taskValue.id); return f.taskValue; };
  f.brief = () => {
    const task = f.taskValue, request = f.store.beginImageRequest(f.lease, { stage: 'brief', metadata: metadata('brief') });
    f.store.settleImageRequest(request.ticket, success);
    const payload = { version: 'image-brief-v1', purpose: '机制测试', composition: '远景与冷色', prompt: '蓝色信封与雨窗', required: task.context.requirements,
      excluded: [], sourceUses: task.context.sources.map(s => ({ id: s.id, hash: s.hash, rationale: '引用确切版本' })), references: [],
      scene: f.target.kind === 'cover' ? null : { candidateId: f.candidate.id, textHash: f.candidate.textHash, start: 0, end: 4, quoteHash: hashText([...f.candidate.text].slice(0, 4).join('')) },
      output: { aspectRatio: '2:3', leaveTitleSpace: f.target.kind === 'cover' } };
    const result = f.store.saveImageBrief(f.lease, request.ticket.requestId, payload); f.store.closeImageRequest(request.ticket); return result;
  };
  f.tight = limits => { f.store.close(); f.store = f.open(limits); };
  f.usage = () => f.store.getProjectCapacityUsage(f.project.id);
  t.after(() => { for (const s of stores) s.close(); const r = relative(root, dir); assert(r && !r.startsWith('..') && !isAbsolute(r)); rmSync(dir, { recursive: true, force: true }); });
  return f;
}
const limits = u => ({ compressedBytes: u.frameBytes, expandedBytes: u.logicalBytes, totalRows: u.rows, stagePages: u.stagePages, recordBytes: u.maxRecordBytes });

test('production image context is host-built from approved public design and exact chapter prose', t => {
  const f = fixture(t, true), task = f.start();
  assert.match(task.context.text, /creation-writer-v1/);
  assert.doesNotMatch(task.context.text, /AUTHOR_SECRET_|FUTURE_ENDING_|BRIEF_SECRET_/);
  assert.equal(f.brief().payload.scene, null);
  assert.throws(() => f.store.createImageTask(f.project.id, { target: { ...f.target, title: '伪造书名', titleHash: hashText('伪造书名') }, intent: '', references: [], policy }), { code: 'IMAGE_TARGET_CHANGED' });
});

test('image admission failure rolls back request, authority and billing before a paid operation', t => {
  const f = fixture(t); f.start(); const before = f.usage(); f.tight(limits(before.usage));
  assert.throws(() => f.store.beginImageRequest(f.lease, { stage: 'brief', metadata: metadata('brief') }), { code: 'PROJECT_CAPACITY_EXCEEDED' });
  assert.equal(f.store.listBillingRequests().summary.totalRequests, 0); assert.deepEqual(f.usage().usage, before.usage);
  f.store.cancelImageTask(f.project.id, f.taskValue.id); assert.equal(f.usage().imageReserved.rows, 0);
});

test('saturated image reservation preserves late original and cost after cancellation and reopen', async t => {
  const f = fixture(t); f.start(); const brief = f.brief();
  const request = f.store.beginImageRequest(f.lease, { stage: 'generate', metadata: metadata('generate'), briefId: brief.id });
  const before = f.usage(); assert(before.imageReserved.logicalBytes > 40 * 1024 * 1024); f.tight(limits(before.usage));
  const raw = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#234567' } }).png().toBuffer();
  const cap = await prepareGeneratedImage(f.project.id, request.ticket.requestId, raw, 'png');
  f.store.cancelImageTask(f.project.id, f.taskValue.id);
  const result = f.store.recordReceivedImage(request.ticket, cap);
  for (let i = 0; i < 128; i++) f.store.observeImageRequest(request.ticket, { source: 'image-response', protocol: 'openai-images', costError: 'unsupported',
    providerRequestId: '𠮷'.repeat(199) + String.fromCodePoint(0x20000 + i), actualModel: '𠮷'.repeat(200), upstreamProvider: '𠮷'.repeat(200),
    usage: { status: 'known', inputTokens: 3, outputTokens: 7, totalTokens: 10,
      cachedInputTokens: null, inputImageTokens: null, inputTextTokens: null, outputImageTokens: null, outputTextTokens: null } });
  f.store.settleImageRequest(request.ticket, { ...success, status: 'cancelled', errorCode: 'CANCELLED' });
  assert.equal(f.store.recordReceivedImage(request.ticket, cap).id, result.id); f.store.closeImageRequest(request.ticket);
  assert.deepEqual(Buffer.from(f.store.getImageOutputBytes(f.project.id, result.id, 'raw').data), raw);
  assert.equal(f.store.getBillingRequest(request.ticket.requestId).usage.outputTokens, 7);
  assert.equal(f.store.getBillingRequest(request.ticket.requestId).observationCount, 128);
  assert.equal(f.usage().imageReserved.rows, 0); assert(f.usage().usage.frameBytes <= before.usage.frameBytes);
  assert.throws(() => f.store.beginImageRequest(f.lease, { stage: 'generate', metadata: metadata('generate'), briefId: brief.id }), { code: 'IMAGE_LEASE_LOST' });
});

test('real image task adopts only after exact-view review and releases all reservations', async t => {
  const f = fixture(t); f.start(); const brief = f.brief();
  const generated = f.store.beginImageRequest(f.lease, { stage: 'generate', metadata: metadata('generate'), briefId: brief.id });
  const raw = await sharp({ create: { width: 3, height: 3, channels: 3, background: '#678901' } }).png().toBuffer();
  const output = f.store.recordReceivedImage(generated.ticket, await prepareGeneratedImage(f.project.id, generated.ticket.requestId, raw, 'png'));
  f.store.settleImageRequest(generated.ticket, success); f.store.closeImageRequest(generated.ticket);
  const reviewed = f.store.beginImageRequest(f.lease, { stage: 'review', metadata: metadata('review'), briefId: brief.id, outputId: output.id });
  const view = f.store.getImageReviewBytes(reviewed.ticket); f.store.settleImageRequest(reviewed.ticket, success);
  const review = { version: 'image-review-v1', status: 'pass', summary: '已投递确切预览的机制回执。', issues: [] };
  assert.throws(() => f.store.saveImageReview(f.lease, reviewed.ticket.requestId, review), { code: 'IMAGE_REVIEW_UNSEEN' });
  const delivery = prepareImageReviewDelivery({ projectId: f.project.id, requestId: reviewed.ticket.requestId, outputId: output.id, viewHash: view.hash }, view.data, view.data);
  f.store.recordImageReviewDelivery(reviewed.ticket, delivery);
  const accepted = f.store.saveImageReview(f.lease, reviewed.ticket.requestId, review); f.store.closeImageRequest(reviewed.ticket);
  const binding = f.store.adoptImage(f.lease, { outputId: output.id, reviewId: accepted.id, expectedBindingRevision: 0, mode: 'automatic' });
  assert.equal(binding.revision, 1); assert.equal(f.store.getImageTask(f.project.id, f.taskValue.id).status, 'completed');
  assert.equal(f.store.listBillingRequests({ imageTaskId: f.taskValue.id }).summary.totalRequests, 3); assert.equal(f.usage().imageReserved.rows, 0);
});

test('chapter illustrations reject private aliases and wrong codepoint scene anchors', t => {
  const f = fixture(t); f.start();
  assert.throws(() => f.store.createImageTask(f.project.id, { target: { ...f.target, visibility: 'private' }, intent: '', references: [], policy }), { code: 'IMAGE_SOURCE_SCOPE' });
  const request = f.store.beginImageRequest(f.lease, { stage: 'brief', metadata: metadata('brief') }); f.store.settleImageRequest(request.ticket, success);
  const payload = { version: 'image-brief-v1', purpose: '错误片段', composition: '冷色', prompt: '雨', required: f.taskValue.context.requirements, excluded: [], sourceUses: [], references: [],
    scene: { candidateId: f.candidate.id, textHash: f.candidate.textHash, start: 0, end: 4, quoteHash: hashText(f.candidate.text.slice(0, 4)) }, output: { aspectRatio: '1:1', leaveTitleSpace: false } };
  assert.throws(() => f.store.saveImageBrief(f.lease, request.ticket.requestId, payload), { code: 'IMAGE_SCENE_SOURCE' });
});
