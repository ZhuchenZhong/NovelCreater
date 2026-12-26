import assert from 'node:assert/strict';
import test from 'node:test';
import { NovelStore } from '../dist/core/store.js';

test('merging an older receipt from a portable branch must not replace newer observed token counts', t => {
  let sourceNow = 1000, targetNow = 1500;
  const source = new NovelStore(':memory:', { now: () => sourceNow }), target = new NovelStore(':memory:', { now: () => targetNow });
  t.after(() => { source.close(); target.close(); });
  const project = source.createProject({ title: '跨设备费用恢复', brief: '同一请求的较新核对不能被旧备份覆盖。', genres: ['机制'] });
  const job = source.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' }), lease = source.claimJob(project.id, job.id, 60000);
  const request = source.beginModelRequest(lease, { connectionId: 'fixture', modelId: 'test/model', protocol: 'openai-completions', billing: {
    source: 'openrouter', mode: 'api', displayName: 'fixture', revision: 1,
    pricing: { source: 'openrouter-models', modelId: 'test/model', fetchedAt: 1000, pricing: { prompt: '0.000001', completion: '0.000001' } },
  } });
  source.recordModelBillingObservation(lease, request.id, { source: 'response-header', generationId: 'gen-branch' });
  source.finishModelRequest(lease, request.id, { status: 'failed', usage: { status: 'unknown' }, errorCode: 'NETWORK' });
  target.restoreProjectBackup(source.exportProjectBackup(project.id), { mode: 'import' });
  const receipt = tokens => ({ source: 'generation', generationId: 'gen-branch', costError: 'not-reported', usage: {
    status: 'known', inputTokens: tokens, outputTokens: tokens, cachedInputTokens: 0, reasoningTokens: 0,
  } });
  sourceNow = 2000; source.reconcileBillingObservation(request.id, receipt(5));
  targetNow = 3000; target.reconcileBillingObservation(request.id, receipt(10));
  const before = target.getBillingRequest(request.id);
  assert.equal(before.usage.inputTokens, 10); assert.equal(before.cost.amount, '0.00002');
  targetNow = 4000;
  target.restoreProjectBackup(source.exportProjectBackup(project.id), { mode: 'replace', expectedProjectFingerprint: target.getRestoration(project.id).fingerprint });
  const after = target.getBillingRequest(request.id);
  assert.equal(after.observationCount, 3);
  assert.deepEqual(after.usage, before.usage);
  assert.deepEqual(after.cost, before.cost);
});
