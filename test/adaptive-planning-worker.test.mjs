import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { deferred } from './helpers/pi-stream.mjs';

const options = { leaseMs: 10000, heartbeatMs: 100, providerTimeoutMs: 3000 };
function setup(t, count = 1) {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '自适应规划机制', brief: '允许日常、静默与人物内心变化。', genres: ['现实'] });
  return { store, project, job: store.createJob(project.id, count) };
}
test('designed novels assess coverage before an existing chapter, using durable metrics instead of a fixed chapter window', async t => {
  const f = setup(t, 4), calls = [];
  class Observe extends FixtureProvider {
    async plan(context, signal) {
      calls.push({ context: structuredClone(context), before: f.store.getActivePlan(f.project.id) });
      return super.plan(context, signal);
    }
  }
  const result = await new ChapterWorker(f.store, new Observe()).run(f.project.id, f.job.id, options);
  assert.equal(result.status, 'completed', result.reason);
  assert.ok(calls.length >= 2);
  assert.ok(calls.every(call => call.context.planning.mode === 'adaptive-append-v1' && call.context.retrieval.recipeVersion === 'canon-read-v6'));
  assert.ok(calls.slice(1).some(call => call.before.nodes.some(node => node.kind === 'chapter' && node.chapter === call.context.chapter)));
  for (const { context } of calls.slice(1)) {
    assert.ok(context.planning.coverage.basis.accepted.codePoints > 0);
    assert.ok(context.planning.coverage.basis.accepted.hanCharacters > 0);
    assert.ok(context.planning.coverage.append.fromChapter > context.chapter);
  }
  const view = f.store.getPlanningCoverageView(f.project.id);
  assert.equal(view.accepted.chapterCount, 4); assert.ok(view.latest);
  assert.equal(view.latest.decision.observations.length, 0, 'Fixture plans are not actual plot completion claims.');
  assert.ok(view.plannedThroughChapter > view.accepted.chapterCount, 'Completing a writing batch does not close the book.');
});

test('a saved assessment survives close and reopen without duplicate planning before the same unwritten chapter', async t => {
  const root = mkdtempSync(join(tmpdir(), 'novel-adaptive-resume-'));
  let store = new NovelStore(join(root, 'state.sqlite'));
  t.after(() => { store.close(); rmSync(root, { recursive: true, force: true }); });
  const project = store.createProject({ title: '补纲后重启', brief: '在第一章前暂停。', genres: ['现实'] }), job = store.createJob(project.id, 1);
  const entered = deferred(), late = deferred(), stop = new AbortController();
  let planCalls = 0;
  class PauseBeforeDraft extends FixtureProvider {
    async plan(context, signal) { planCalls++; return super.plan(context, signal); }
    async draft(context, signal) { entered.resolve(); await late.promise; return super.draft(context, signal); }
  }
  const running = new ChapterWorker(store, new PauseBeforeDraft()).run(project.id, job.id, { ...options, signal: stop.signal });
  await entered.promise;
  const receipt = store.getPlanningCoverageView(project.id).latest;
  assert.ok(receipt); stop.abort(); assert.equal((await running).status, 'paused');
  late.resolve(); await new Promise(resolve => setImmediate(resolve));
  store.close(); store = new NovelStore(join(root, 'state.sqlite'));
  store.resumeJob(project.id, job.id);
  class Resume extends FixtureProvider {
    async plan() { assert.fail('The completed assessment is durable at this unchanged prefix.'); }
  }
  const result = await new ChapterWorker(store, new Resume()).run(project.id, job.id, options);
  assert.equal(result.status, 'completed', result.reason); assert.equal(planCalls, 1);
  assert.equal(store.getPlanningCoverageView(project.id).latest.id, receipt.id);
});

test('model response budget persists unfinished coverage while only complete planned chapters can proceed', async t => {
  const f = setup(t);
  class Partial extends FixtureProvider {
    async plan(context, signal) {
      const result = await super.plan(context, signal);
      result.coverage.stopReason = 'response-budget';
      result.coverage.pending = [{ key: context.planning.coverage.requirements.phaseKeys[0], reason: '阶段剩余内容留给下一次完整响应。', reviewWhen: '下一次细纲评估。' }];
      return result;
    }
  }
  const result = await new ChapterWorker(f.store, new Partial()).run(f.project.id, f.job.id, options);
  assert.equal(result.status, 'completed', result.reason);
  const view = f.store.getPlanningCoverageView(f.project.id);
  assert.equal(view.latest.decision.stopReason, 'response-budget');
  assert.ok(view.due.includes('pending-coverage')); assert.ok(view.latest.decision.pending.length);
});

test('needs-replan saves the unresolved author decision and blocks prose without manufacturing new chapters', async t => {
  const f = setup(t);
  class Unavailable extends FixtureProvider {
    async plan(context, signal) {
      const result = await super.plan(context, signal), request = context.planning.coverage;
      return { nodes: [], links: [], coverage: { ...result.coverage, action: 'needs-replan', stopReason: 'needs-replan', phases: [], setups: [],
        pending: [...request.requirements.phaseKeys, ...request.requirements.setupKeys].map(key => ({ key, reason: '当前设计需要解决因果矛盾。', reviewWhen: '调整未来大纲后。' })) } };
    }
    async draft() { assert.fail('An unresolved plan cannot become prose.'); }
  }
  const result = await new ChapterWorker(f.store, new Unavailable()).run(f.project.id, f.job.id, options);
  assert.equal(result.status, 'blocked'); assert.equal(result.reason, 'planning-needs-replan');
  assert.equal(f.store.listAccepted(f.project.id).length, 0);
  const view = f.store.getPlanningCoverageView(f.project.id);
  assert.equal(view.latest.decision.action, 'needs-replan'); assert.equal(view.plannedThroughChapter, 0);
});
