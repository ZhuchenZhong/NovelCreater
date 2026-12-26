import test from 'node:test';
import assert from 'node:assert/strict';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';

test('v6 initial identity decisions prepare only their bound current chapter; future chapters still require preparation', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '身份准备兼容', brief: '初次规划与未来章身份检查均须保留。', genres: ['现实'] });
  const job = store.createJob(project.id, 2), planned = [], prepared = [];
  class Observe extends FixtureProvider {
    async plan(context, signal) {
      planned.push({ chapter: context.chapter, recipeVersion: context.retrieval.recipeVersion });
      return super.plan(context, signal);
    }
    async replan(context, signal) {
      prepared.push({ chapter: context.chapter, recipeVersion: context.retrieval.recipeVersion, reason: context.recovery.reason });
      return super.replan(context, signal);
    }
  }
  const result = await new ChapterWorker(store, new Observe()).run(project.id, job.id, { leaseMs: 10000, heartbeatMs: 100, providerTimeoutMs: 3000 });
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(planned, [{ chapter: 1, recipeVersion: 'canon-read-v6' }, { chapter: 2, recipeVersion: 'canon-read-v6' }]);
  assert.deepEqual(prepared, [{ chapter: 2, recipeVersion: 'canon-read-v5', reason: 'scene-preparation-required' }]);
  assert.equal(store.listAccepted(project.id).length, 2);
});

test('early v6 append cannot renew an existing current scene identity by copying it into a new plan revision', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '补纲不能代替身份准备', brief: '补未来篇幅时仍核查当前旧场景。', genres: ['现实'] });
  const job = store.createJob(project.id, 3), calls = [];
  class Observe extends FixtureProvider {
    async plan(context, signal) {
      const plan = store.getActivePlan(project.id);
      calls.push({ operation: 'plan', chapter: context.chapter,
        currentAlreadyPlanned: Boolean(plan?.nodes.some(node => node.kind === 'chapter' && node.chapter === context.chapter)),
        fromChapter: context.planning.coverage.append.fromChapter });
      return super.plan(context, signal);
    }
    async replan(context, signal) {
      calls.push({ operation: 'replan', chapter: context.chapter });
      return super.replan(context, signal);
    }
  }
  const result = await new ChapterWorker(store, new Observe()).run(project.id, job.id, { leaseMs: 10000, heartbeatMs: 100, providerTimeoutMs: 3000 });
  assert.equal(result.status, 'completed', result.reason);
  assert.deepEqual(calls[0], { operation: 'plan', chapter: 1, currentAlreadyPlanned: false, fromChapter: 1 });
  const earlyIndex = calls.findIndex(call => call.operation === 'plan' && call.chapter === 2);
  assert.ok(earlyIndex > 0, 'The setup deadline triggers an assessment while chapter 2 already has a plan.');
  assert.deepEqual(calls[earlyIndex], { operation: 'plan', chapter: 2, currentAlreadyPlanned: true, fromChapter: 5 });
  assert.deepEqual(calls[earlyIndex + 1], { operation: 'replan', chapter: 2 });
  assert.deepEqual(calls.filter(call => call.operation === 'replan').map(call => call.chapter), [2, 3]);
  assert.equal(store.listAccepted(project.id).length, 3);
});
