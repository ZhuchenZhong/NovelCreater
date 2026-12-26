import assert from 'node:assert/strict';
import test from 'node:test';
import { NovelStore } from '../dist/core/store.js';
import { writingTransport } from './helpers/writing-session-transport.mjs';

for (const source of ['api', 'chatgpt', 'copilot']) test(`${source} writing session remembers a failed tool join after an actual paid transport and joins again safely`, async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '结算故障', brief: '真实会话机制夹具，不评估文学质量。', genres: ['现实'] });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', budget: { maxRequests: 1, unknownUsagePolicy: 'stop' } });
  let drains = 0;
  const remote = await writingTransport(t, source, store, () => assert.fail('Budget prevents the submit request'), {
    extensions: () => ({ catalog() { return { skills: [], tools: [] }; }, async execute() { assert.fail('No extension call'); },
      async drain() { if (++drains === 1) throw Error('SENSITIVE_TOOL_JOIN'); } }),
  });
  const result = await remote.session.worker.run(project.id, job.id); remote.verify();
  assert.equal(result.status, 'blocked'); assert.equal(result.reason, 'model-request-limit');
  assert.equal(remote.requests.length, 1); assert.equal(store.getModelUsage(project.id, job.id).totalRequests, 1);
  assert.equal(store.getModelUsage(project.id, job.id).pendingRequests, 0);
  for (let i = 0; i < 2; i++) await assert.rejects(remote.session.drain(), error => error.code === 'SESSION_DRAIN_FAILED' && !error.message.includes('SENSITIVE_TOOL_JOIN'));
  assert.equal(drains, 2); assert.equal(store.listAccepted(project.id).length, 0);
});
