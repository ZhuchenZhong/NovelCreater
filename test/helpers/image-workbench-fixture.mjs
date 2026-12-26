import assert from 'node:assert/strict';
import { ImageConnectionStore } from '../../dist/app/image-connection-store.js';

export function imageWorkbenchConnections() {
  return new ImageConnectionStore(':memory:', { vault: {
    async protect(value) { return `fixture:${Buffer.from(value).toString('base64')}`; },
    async unprotect() { assert.fail('Control-only workbench fixture must not read an image credential'); },
  } });
}

export async function imageWorkbenchRequest(store, images, directorConnectionId) {
  const project = store.createProject({ title: '订阅图片控制', brief: '只验证当前稿件和图片任务控制，不调用模型。', genres: ['现实'] });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  const candidate = store.saveCandidate(lease, { text: '雨落在窗台，信封静静躺着。', baseCanonRevision: 0, policyHash: project.policyHash });
  for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: project.id, candidateId: candidate.id, kind, status: 'pass', issues: [], summary: '控制入口机制夹具',
    textHash: candidate.textHash, baseCanonRevision: 0, policyHash: project.policyHash, ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id });
  const image = await images.upsertCustom({ displayName: '不执行的绘图连接', apiKey: 'synthetic-control-only-key', baseUrl: 'http://127.0.0.1:9/v1', modelId: 'fixture-paint',
    capabilities: { operations: ['generate'], supportsStreaming: false, parameters: { n: { type: 'range', min: 1, max: 1 }, size: { type: 'enum', values: ['1024x1536'] } } } });
  return { project, input: { target: store.getImageTarget(project.id, { kind: 'chapter', candidateId: candidate.id }).target,
    intent: '验证图片任务退出控制', references: [], policy: { maxBriefRequests: 2, maxGenerationRequests: 1, maxReviewRequests: 1, autoAdopt: true },
    directorConnectionId, imageConnectionId: image.id } };
}

export const unusedImageHooks = () => Object.fromEntries(['beforeRequest', 'afterRequest', 'observeBilling', 'recordReviewDelivery', 'recordRepairDelivery', 'saveBrief', 'saveReview', 'closeRequest']
  .map(key => [key, async () => { assert.fail(`Preflight must not execute ${key}`); }]));
