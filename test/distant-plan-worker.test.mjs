import test from 'node:test';
import assert from 'node:assert/strict';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { createLiteraryCanonAccess } from '../dist/agent/canon-tools.js';
import { planningContext, mergePlanExpansion } from '../dist/agent/literary-planning.js';
import { planSearchPage } from '../dist/canon/plan-search.js';

// Original fixture, not an external model or literary-quality evaluation.
const signal = () => new AbortController().signal;
const setupIntent = '第1章只留下铜钥匙上的缺口，未揭示它能打开什么。';
function setup(t, count = 1) {
  const store = new NovelStore(':memory:');
  t.after(() => store.close());
  const project = store.createProject({ title: '远处的铺垫', brief: '中文多题材机制样本。', genres: ['悬疑'] });
  return { store, project, job: store.createJob(project.id, count, { inceptionMode: 'legacy' }) };
}

for (const read of [false, true]) test(`chapter 9 ${read ? 'uses a read' : 'rejects a guessed'} chapter 1 setup and preserves the original plan`, async t => {
  const { store, project, job } = setup(t, 9);
  const fixture = new FixtureProvider();
  let original, readScope, oldSceneId, draftedNinth;
  const worker = new ChapterWorker(store, lease => ({
    async plan(context) {
      const expansion = await fixture.plan(context, signal());
      if (context.chapter === 1) expansion.nodes.find(n => n.kind === 'scene').intent = setupIntent;
      if (context.chapter === 9) {
        original = store.getRunPlan(project.id, job.id);
        oldSceneId = original.nodes.find(n => n.kind === 'scene' && n.intent === setupIntent).id;
        readScope = context.retrieval.scopeId;
        assert.equal(context.planning.planRevision, original.revision);
        assert.ok(context.planning.omittedPlanNodeCount > 0);
        assert.ok(!context.planning.existingOutline.nodes.some(n => n.id === oldSceneId));
        if (read) {
          const access = createLiteraryCanonAccess(store, lease);
          const reply = await access.execute(readScope, 'old-setup', 'search_plan', { chapterFrom: 1, chapterTo: 1 }, signal());
          const page = JSON.parse(reply.text);
          assert.deepEqual(page.entries, []);
          assert.equal(page.plan.revision, original.revision);
          assert.equal(page.plan.nodes.find(n => n.kind === 'scene').id, oldSceneId);
          assert.ok(page.plan.nodes.some(n => n.kind === 'chapter' && n.chapter === 1));
          assert.equal(access.provided(readScope).windows.length, 2, 'plan reading adds no prose evidence');
        }
        expansion.links.push({ from: oldSceneId, to: 'fixture-scene-9', relation: 'setup-payoff' });
      }
      return expansion;
    },
    async draft(context) {
      if (context.chapter === 9) draftedNinth = structuredClone(context);
      return `第${context.chapter}章\n这只是受控正文，用来验证规划读取机制。`;
    },
    replan: (...args) => fixture.replan(...args),
    async review(_context, _candidate, kind) {
      return { status: 'pass', issues: [], summary: '机制夹具', ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) };
    },
    async revise() { throw Error('unexpected revision'); },
  }));
  const result = await worker.run(project.id, job.id);
  assert.equal(result.status, read ? 'completed' : 'blocked', result.reason);
  assert.equal(result.completedChapters, read ? 9 : 8);
  const current = store.getActivePlan(project.id);
  for (const node of original.nodes) assert.deepEqual(current.nodes.find(n => n.id === node.id), node);
  const manifest = store.getCanonReadManifest(project.id, readScope);
  assert.equal(manifest.planNodes?.some(n => n.id === oldSceneId) ?? false, read);
  if (read) {
    assert.equal(current.revision, original.revision + 1);
    assert.equal(manifest.scope.sealed, true);
    assert.ok(draftedNinth.previousChapters.every(ch => ch.chapter !== 1));
    assert.ok(draftedNinth.narrative.text.includes(setupIntent));
    assert.ok(current.links.some(link => link.from === oldSceneId && link.to.endsWith(':fixture-scene-9')));
  } else {
    assert.equal(current.revision, original.revision);
    assert.equal(draftedNinth, undefined);
  }
});

test('a retrieved ancestor path grants a source edge, never old-node edits or new scenes in old chapters', async t => {
  const { store, project } = setup(t);
  const fixture = new FixtureProvider();
  const firstContext = planningContext(project, store.getCanon(project.id), [], 1, null);
  const first = mergePlanExpansion(firstContext, await fixture.plan(firstContext, signal()), null);
  const plan = { id: 'plan', projectId: project.id, revision: 1, createdAgainstCanonRevision: 0, ...first };
  const context = planningContext(project, store.getCanon(project.id), [], 9, plan);
  const oldChapter = plan.nodes.find(n => n.kind === 'chapter' && n.chapter === 1);
  const oldScene = plan.nodes.find(n => n.kind === 'scene' && n.parentId === oldChapter.id);
  const path = plan.nodes.filter(n => n.kind === 'book' || n.kind === 'volume' || n.id === oldChapter.id || n.id === oldScene.id);
  const expansion = await fixture.plan(context, signal());
  expansion.links.push({ from: oldScene.id, to: 'fixture-scene-9', relation: 'setup-payoff' });
  assert.throws(() => mergePlanExpansion(context, expansion, plan), { code: 'INVALID_PLAN_EXPANSION' });
  const preview = mergePlanExpansion(context, expansion, null, [], [], path);
  const merged = mergePlanExpansion(context, expansion, plan, [], [], path);
  assert.equal(preview.links.at(-1).from, oldScene.id);
  assert.deepEqual(merged.nodes.filter(n => plan.nodes.some(old => old.id === n.id)), plan.nodes);
  const forged = structuredClone(path); forged.find(n => n.id === oldScene.id).intent = '伪造旧意图';
  assert.throws(() => mergePlanExpansion(context, expansion, plan, [], [], forged), { code: 'INVALID_PLAN_EXPANSION' });
  const wrongVersion = structuredClone(context); wrongVersion.planning.planRevision = 99;
  assert.throws(() => mergePlanExpansion(wrongVersion, expansion, plan, [], [], path), { code: 'INVALID_PLAN_EXPANSION' });
  const extraScene = structuredClone(expansion);
  extraScene.nodes.push({ ...oldScene, id: 'extra-scene', order: 9 });
  assert.throws(() => mergePlanExpansion(context, extraScene, plan, [], [], path), { code: 'INVALID_PLAN_EXPANSION' });
  const rewrite = structuredClone(expansion); rewrite.nodes.push({ ...oldScene, intent: '直接改写旧场景' });
  assert.throws(() => mergePlanExpansion(context, rewrite, plan, [], [], path), { code: 'INVALID_PLAN_EXPANSION' });
  const evidence = structuredClone(expansion); evidence.nodes.find(n => n.kind === 'scene').requiredMemoryIds = [oldScene.id];
  assert.throws(() => mergePlanExpansion(context, evidence, plan, [], [], path), { code: 'INVALID_PLAN_EXPANSION' });
});

test('a 400-chapter plan returns one bounded old path and links it to the next rolling horizon', async t => {
  const { store, project } = setup(t), fixture = new FixtureProvider();
  let plan = null;
  for (let chapter = 1; chapter <= 400; chapter += 8) {
    const context = planningContext(project, store.getCanon(project.id), [], chapter, plan);
    const expanded = await fixture.plan(context, signal());
    const merged = mergePlanExpansion(context, expanded, plan);
    plan = { id: 'long-plan', projectId: project.id, revision: (plan?.revision ?? 0) + 1, createdAgainstCanonRevision: 0, ...merged };
  }
  assert.equal(plan.nodes.length, 802);
  const context = planningContext(project, store.getCanon(project.id), [], 401, plan);
  assert.equal(context.planning.existingOutline.nodes.length, 6);
  const page = planSearchPage('bounded-old-plan', 401, plan, { view: 'plan', callId: 'first', chapterFrom: 1, chapterTo: 1 });
  assert.equal(page.plan.nodes.length, 4);
  assert.ok([...JSON.stringify(page)].length < 8000);
  assert.deepEqual(page.entries, []);
  const expansion = await fixture.plan(context, signal());
  const from = page.plan.nodes.find(n => n.kind === 'scene').id;
  expansion.links.push({ from, to: 'fixture-scene-401', relation: 'setup-payoff' });
  const merged = mergePlanExpansion(context, expansion, plan, [], [], page.plan.nodes);
  assert.equal(merged.nodes.filter(n => n.kind === 'chapter').length, 408);
  assert.ok(merged.links.some(link => link.from === from && link.to.endsWith(':fixture-scene-401')));
});
