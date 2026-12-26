import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import sharp from 'sharp';
import { NovelStore } from '../../dist/core/store.js';
import { hashText } from '../../dist/core/domain.js';
import { creationContext } from '../../dist/creation/persistence.js';
import { creationSubmission } from './creation-fixtures.mjs';
import { prepareGeneratedImage, prepareImageReviewDelivery } from '../../dist/images/admission.js';

const success = { status: 'succeeded', usage: { status: 'unknown' }, errorCode: null };
const metadata = stage => ({ connectionId: `connection-${stage}`, modelId: `fixture/${stage}`, protocol: stage === 'generate' ? 'openrouter-images' : 'openai-completions',
  billing: { source: 'openrouter', mode: 'api', displayName: '备份机制夹具', revision: 1 } });
export function fixture(t) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'image-task-backup-')), stores = [], f = { directory, now: 20_000, options: { scratchDirectory: directory } };
  f.open = (name, options = {}) => { const store = new NovelStore(join(directory, name), { now: () => f.now, ...options }); stores.push(store); return store; };
  f.store = f.open('source.sqlite'); f.project = f.store.createProject({ title: '渡口的雨与灯', brief: '图片备份机制夹具，无模型调用。', genres: ['关系'] });
  const job = f.store.createJob(f.project.id, 1), lease = f.store.claimJob(f.project.id, job.id);
  for (let i = 0; i < 4; i++) {
    const state = f.store.getJobCreation(f.project.id, job.id).state;
    const admitted = f.store.beginCreationAttempt(lease, { revision: state.revision, hash: state.hash }).state;
    f.store.submitCreation(lease, { revision: admitted.revision, hash: admitted.hash }, creationSubmission(creationContext(admitted, f.project)));
  }
  const state = f.store.getJobCreation(f.project.id, job.id).state;
  f.target = { kind: 'cover', projectId: f.project.id, title: f.project.title, titleHash: hashText(f.project.title),
    creationRef: { revision: state.revision, hash: state.hash, inputHash: state.inputHash } };
  f.store.pauseJob(f.project.id, job.id);
  t.after(() => { for (const store of stores) store.close(); const child = relative(root, directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  return f;
}
export function task(f) {
  const imageTask = f.store.createImageTask(f.project.id, { target: f.target, intent: '只画公开的渡口与灯，不画秘密。', references: [],
    policy: { maxBriefRequests: 2, maxGenerationRequests: 2, maxReviewRequests: 2, autoAdopt: true } });
  const lease = f.store.claimImageTask(f.project.id, imageTask.id, 1000);
  const briefRequest = f.store.beginImageRequest(lease, { stage: 'brief', metadata: metadata('brief') });
  f.store.settleImageRequest(briefRequest.ticket, success);
  const brief = f.store.saveImageBrief(lease, briefRequest.ticket.requestId, { version: 'image-brief-v1', purpose: '封面底图', composition: '灯在下方，顶部留白。',
    prompt: '雨后的旧渡口，一盏灯，不含文字。', required: [...imageTask.context.requirements], excluded: ['秘密寄信人'],
    sourceUses: imageTask.context.sources.map(source => ({ id: source.id, hash: source.hash, rationale: '只用公开设定' })), references: [], scene: null,
    output: { aspectRatio: '2:3', leaveTitleSpace: true } });
  f.store.closeImageRequest(briefRequest.ticket);
  const generate = f.store.beginImageRequest(lease, { stage: 'generate', briefId: brief.id, metadata: metadata('generate'), request: { prompt: brief.payload.prompt } });
  return { task: imageTask, lease, brief, generate };
}
export async function receive(f, run, format = 'png') {
  const raw = await sharp({ create: { width: 17, height: 23, channels: 4, background: { r: 30, g: 70, b: 130, alpha: 0.8 } } }).toFormat(format).toBuffer();
  const cap = await prepareGeneratedImage(f.project.id, run.generate.ticket.requestId, raw, format);
  const output = f.store.recordReceivedImage(run.generate.ticket, cap);
  f.store.observeImageRequest(run.generate.ticket, { source: 'image-response', protocol: 'openrouter-images',
    usage: { status: 'unknown', inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null,
      inputImageTokens: null, inputTextTokens: null, outputImageTokens: null, outputTextTokens: null },
    cost: { currency: 'USD', amount: '0.04', raw: '0.04' }, rawCost: '0.04' });
  f.store.settleImageRequest(run.generate.ticket, success); f.store.closeImageRequest(run.generate.ticket);
  return { output, raw, view: Buffer.from(f.store.getImageOutputBytes(f.project.id, output.id, 'view').data) };
}
export function adopt(f, run, received) {
  const request = f.store.beginImageRequest(run.lease, { stage: 'review', briefId: run.brief.id, outputId: received.output.id, metadata: metadata('review') });
  const bytes = f.store.getImageReviewBytes(request.ticket);
  const cap = prepareImageReviewDelivery({ projectId: f.project.id, requestId: request.ticket.requestId, outputId: received.output.id, viewHash: bytes.hash }, bytes.data, bytes.data);
  f.store.settleImageRequest(request.ticket, success); f.store.recordImageReviewDelivery(request.ticket, cap);
  const review = f.store.saveImageReview(run.lease, request.ticket.requestId, { version: 'image-review-v1', status: 'pass', summary: '字节交付机制夹具，不代表模型理解质量。', issues: [] });
  f.store.closeImageRequest(request.ticket);
  return f.store.adoptImage(run.lease, { outputId: received.output.id, reviewId: review.id, expectedBindingRevision: f.store.getImageBinding(f.project.id, 'cover')?.revision ?? 0, mode: 'automatic' });
}
