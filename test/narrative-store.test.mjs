import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join, sep, dirname } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { confirmUnboundActors } from './helpers/confirm-unbound-actors.mjs';
import { startAuthorPlanRead } from './helpers/plan-read-fixture.mjs';
import { narrativeDependencyId } from '../dist/narrative/index.js';

const code = expected => error => error?.code === expected;
const budget = { maxUnits: 16000, reservedUnits: 1000, maxOptionalCandidates: 64 };
function setup(t, { target = 4, mode = 'required', filename = ':memory:', options } = {}) {
  const f = { store: new NovelStore(filename, options), filename };
  t.after(async () => {
    f.store.close();
    if (filename !== ':memory:') {
      const dir = dirname(filename);
      assert.ok(resolve(dir).startsWith(resolve('.test-runs') + sep));
      await rm(dir, { recursive: true, force: true });
    }
  });
  f.project = f.store.createProject({ title: '夜航账簿', brief: '阿禾寻找失踪的同伴，账簿中的航次逐渐改变众人的认知。', genres: ['悬疑', '现实'] });
  f.job = f.store.createJob(f.project.id, target, { inceptionMode: 'legacy', planningMode: mode });
  f.lease = f.store.claimJob(f.project.id, f.job.id, 300000);
  return f;
}
async function pathFixture(t) {
  const root = resolve('.test-runs'); await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'narrative-store-'));
  return join(dir, 'novel.sqlite');
}
function plan(f, count = 4, edit = () => {}) {
  const nodes = [
    { id: 'book', parentId: null, order: 0, title: '夜航账簿', intent: '从追查同伴到重新理解一段共同历史。', kind: 'book' },
    { id: 'volume', parentId: 'book', order: 0, title: '雾中的船', intent: '核对各方供述。', kind: 'volume' },
  ];
  for (let i = 1; i <= count; i++) nodes.push(
    { id: `ch${i}`, parentId: 'volume', order: i, title: `第${i}章`, intent: `核对航次${i}的记录`, kind: 'chapter', chapter: i, targetCharacters: 2500 },
    { id: `s${i}`, parentId: `ch${i}`, order: 0, title: '对照账簿', intent: `阿禾找到第${i}处差异`, kind: 'scene', storyTime: i,
      actors: [{ id: '阿禾', desire: '弄清同伴的去向', identity: { kind: 'unbound', reason: 'unresolved' } }], viewpoint: '阿禾', intendedChange: '查证的方法发生改变', requiredMemoryIds: [] },
  );
  const draft = { nodes, links: [], expectedRevision: f.store.getActivePlan(f.project.id)?.revision ?? null, baseCanonRevision: f.store.getProject(f.project.id).canonRevision };
  edit(draft);
  const scope = draft.expectedRevision === null ? startAuthorPlanRead(f.store, f.lease, draft) : undefined;
  return f.store.savePlan(f.lease, draft, scope?.id);
}
const compile = (f, limits = budget) => { if (f.store.getRunPlan(f.project.id, f.job.id)) confirmUnboundActors(f.store, f.lease); return f.store.compileChapterContext(f.lease, { budget: limits }); };
function candidate(f, context, text = '阿禾把账簿放回抽屉，码头上的汽笛已经响了两遍。') {
  const p = f.store.getProject(f.project.id);
  return f.store.saveCandidate(f.lease, { text, baseCanonRevision: p.canonRevision, policyHash: p.policyHash, ...(context ? { contextId: context.id } : {}) });
}
const span = c => ({ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text });
function checks(f, c, entries = [], network = []) {
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, {
    projectId: f.project.id, candidateId: c.id, kind, status: 'pass', textHash: c.textHash,
    baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, issues: [], summary: '确定性持久层夹具，不代表模型审稿。',
    ...(kind === 'state' ? { proposedDelta: network.length ? { version: 3, state: { upsert: entries, remove: [] }, network: { operations: network } } : { upsert: entries, remove: [] } } : {}),
  });
}
const commit = (f, c) => f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: `accept-${c.id}` });
function accept(f, context, entries = () => []) {
  const c = candidate(f, context); checks(f, c, entries(c)); commit(f, c); return c;
}

test('new jobs fail closed without a plan and ready frozen context; explicit legacy is preserved', t => {
  const f = setup(t);
  assert.equal(f.job.planningMode, 'required');
  assert.deepEqual(f.store.getJobPlan(f.project.id, f.job.id), { mode: 'required', planId: null, planRevision: null });
  assert.throws(() => compile(f), code('PLAN_REQUIRED'));
  assert.throws(() => candidate(f), code('NARRATIVE_CONTEXT_REQUIRED'));
  plan(f, 1);
  assert.throws(() => candidate(f), code('NARRATIVE_CONTEXT_REQUIRED'));
  const context = compile(f); assert.equal(context.ready, true);
  const c = accept(f, context);
  assert.equal(f.store.getCandidateContext(f.project.id, c.id).id, context.id);
  assert.throws(() => compile(f), code('PLAN_CHAPTER_MISSING'));
  const legacy = setup(t, { mode: 'legacy' });
  assert.equal(accept(legacy).chapter, 1);
});

test('plan writes are fenced, canon based, compare-and-swap, validated and transactional', t => {
  const f = setup(t), first = plan(f, 1);
  const base = { nodes: first.nodes, links: first.links, expectedRevision: 1, baseCanonRevision: 0 };
  assert.throws(() => f.store.savePlan(f.lease, { ...base, expectedRevision: null }), code('PLAN_CONFLICT'));
  assert.throws(() => f.store.savePlan(f.lease, { ...base, baseCanonRevision: 1 }), code('STALE_BASIS'));
  assert.throws(() => f.store.savePlan(f.lease, { ...base, nodes: first.nodes.filter(n => n.kind !== 'scene') }), code('PLAN_CHAPTER_MISSING'));
  assert.throws(() => f.store.savePlan(f.lease, { ...base, nodes: [...first.nodes, first.nodes[0]] }), code('INVALID_NARRATIVE_PLAN'));
  f.store.pauseJob(f.project.id, f.job.id);
  assert.throws(() => f.store.savePlan(f.lease, base), code('LEASE_LOST'));
  assert.deepEqual(f.store.getActivePlan(f.project.id), first);
});

test('frozen exact text, plan and candidate bindings survive restart and fencing', async t => {
  const filename = await pathFixture(t), f = setup(t, { filename });
  const p = plan(f), context = compile(f), c = candidate(f, context); checks(f, c);
  f.store.pauseJob(f.project.id, f.job.id); f.store.close(); f.store = new NovelStore(filename);
  assert.deepEqual(f.store.getPlan(f.project.id, 1), p);
  assert.deepEqual(f.store.getNarrativeContext(f.project.id, context.id), context);
  assert.equal(f.store.getCandidateContext(f.project.id, c.id).text, context.text);
  f.store.resumeJob(f.project.id, f.job.id); const oldLease = f.lease;
  f.lease = f.store.claimJob(f.project.id, f.job.id);
  assert.throws(() => f.store.compileChapterContext(oldLease, { budget }), code('LEASE_LOST'));
  assert.equal(commit(f, c).chapter.chapter, 1);
  // An acknowledged commit receipt can still be read after the chapter advances.
  assert.equal(commit(f, c).replayed, true);
});

test('editing an active plan invalidates checked candidates before review or commit', t => {
  const f = setup(t), p = plan(f), context = compile(f), c = candidate(f, context); checks(f, c);
  plan(f, 4, draft => { draft.nodes.find(n => n.id === 's1').intent = '用完全不同的方法查证'; });
  const invalid = f.store.getNarrativeContext(f.project.id, context.id);
  assert.equal(invalid.staleReason, 'plan-changed'); assert.equal(invalid.text, context.text);
  assert.throws(() => checks(f, c), code('NARRATIVE_CONTEXT_STALE'));
  assert.throws(() => commit(f, c), code('NARRATIVE_CONTEXT_STALE'));
  const impact = f.store.getNarrativeImpact(f.project.id, [narrativeDependencyId('plan', 's1', p.id), 'unknown']);
  assert.deepEqual(impact.contextIds, [context.id]); assert.deepEqual(impact.candidateIds, [c.id]);
  assert.deepEqual(impact.unknownIds, ['unknown']); assert.deepEqual(impact.acceptedChapters, []);
  assert.equal(f.store.listAccepted(f.project.id).length, 0);
});

test('future-only expansion preserves accepted context; a later edit reaches its older plan revision', t => {
  const f = setup(t), p = plan(f, 2), context = compile(f), c = accept(f, context);
  plan(f, 3);
  assert.equal(f.store.getCandidateContext(f.project.id, c.id).staleReason, null);
  assert.equal(f.store.getCandidateContext(f.project.id, c.id).planRevision, 1);
  plan(f, 3, draft => { draft.nodes.find(n => n.id === 's1').intent = '被修订的早期意图'; });
  assert.equal(f.store.getCandidateContext(f.project.id, c.id).staleReason, 'plan-changed');
  const impact = f.store.getNarrativeImpact(f.project.id, [narrativeDependencyId('plan', 's1', p.id)]);
  assert.deepEqual(impact.acceptedChapters, [1]);
  assert.equal(f.store.getAcceptedChapter(f.project.id, 1).text, c.text);
});

test('foreign, prior chapter, expired policy and blocked contexts cannot authorize new text', t => {
  const f = setup(t), other = setup(t); plan(f); plan(other);
  const context = compile(f), foreign = compile(other);
  assert.throws(() => candidate(f, foreign), code('CONTEXT_NOT_FOUND'));
  const blocked = compile(f, { maxUnits: 80, reservedUnits: 0 });
  assert.equal(blocked.ready, false); assert.equal(blocked.text, null);
  assert.ok(blocked.manifest.blockers.length);
  assert.throws(() => candidate(f, blocked), code('NARRATIVE_CONTEXT_STALE'));
  accept(f, context);
  assert.throws(() => candidate(f, context), code('CONTEXT_BINDING'));
  const current = compile(f);
  f.store.updatePolicy(f.project.id, { ...f.project.policy, version: 'edited-policy' });
  assert.throws(() => candidate(f, current), code('NARRATIVE_CONTEXT_STALE'));
});

test('chapter envelope budget is exact with multiple scenes, escaping and Unicode code points', t => {
  const f = setup(t);
  plan(f, 1, draft => {
    const scene = draft.nodes.find(n => n.id === 's1'); scene.intent += '\n"🧭"';
    draft.nodes.push({ ...scene, id: 's1b', order: 1, storyTime: 2 });
  });
  const result = compile(f);
  assert.equal(result.ready, true); assert.equal(result.manifest.sceneManifests.length, 2);
  assert.equal([...result.text].length, result.manifest.budget.usedUnits);
  assert.ok([...result.text].length + budget.reservedUnits <= budget.maxUnits);
  const insufficient = compile(f, { maxUnits: [...result.text].length, reservedUnits: 1000 });
  assert.equal(insufficient.ready, false); assert.equal(insufficient.text, null);
});

test('current canon indexing preserves plans and holder boundaries with exact accepted revision reads', t => {
  const f = setup(t); plan(f, 4, draft => {
    const scene = draft.nodes.find(n => n.id === 's2');
    draft.nodes.push({ ...scene, id: 's2b', order: 1, storyTime: 2.5 });
  });
  const first = candidate(f, compile(f), '阿禾把账簿放回抽屉，远客独自在船边记下秘密航次的编号。');
  const opening = { revisionId: first.id, start: 0, end: [...'阿禾把账簿放回抽屉'].length, quote: '阿禾把账簿放回抽屉' };
  checks(f, first, [
    { id: 'observed', layer: 'fact', subject: '阿禾', value: '把账簿放进抽屉', evidence: [opening] },
    { id: 'intent', layer: 'plan', subject: '阿禾', value: '打算明天拆开抽屉', evidence: [opening] },
    { id: 'my-knowledge', layer: 'knowledge', subject: '账簿', holder: '@network:aho', value: '知道账簿的位置', evidence: [opening] },
    { id: 'other-knowledge', layer: 'knowledge', subject: '账簿', holder: '@network:visitor', value: '秘密航次的编号', evidence: [span(first)] },
  ], [['aho', '阿禾'], ['visitor', '远客']].map(([key, name]) => ({ op: 'create', key, content: {
    kind: 'entity', entityType: 'person', name, aliases: [], description: '正文中分别出现的人物', identity: 'established',
  }, evidence: [span(first)] })));
  commit(f, first);
  const entity = f.store.getStoryNetwork(f.project.id).records.find(record => record.content.name === '阿禾');
  const previous = f.store.getActivePlan(f.project.id), nodes = structuredClone(previous.nodes);
  for (const scene of nodes.filter(node => node.parentId === 'ch2')) {
    scene.requiredMemoryIds = ['observed', 'intent', 'my-knowledge'];
    scene.actors[0].identity = { kind: 'entity', target: { id: entity.id, version: entity.version, hash: entity.hash } };
  }
  const draft = { nodes, links: previous.links, expectedRevision: previous.revision, baseCanonRevision: 1 };
  f.store.saveTemporalChapterPlan(f.lease, draft, startAuthorPlanRead(f.store, f.lease, draft, 'replan').id);
  const reads = [], original = f.store.getAcceptedRevision.bind(f.store);
  f.store.getAcceptedRevision = (project, revision) => { reads.push(revision); return original(project, revision); };
  f.store.listAccepted = () => assert.fail('Compiler must not load all accepted prose');
  const context = compile(f);
  assert.equal(context.ready, true); assert.deepEqual(reads, [first.id]);
  const item = JSON.parse(context.text).scenes[0];
  assert.equal(JSON.stringify(item.observed).includes('打算明天拆开抽屉'), false);
  assert.ok(context.text.includes('打算明天拆开抽屉'));
  assert.equal(context.text.includes('秘密航次的编号'), false);
  assert.ok(context.manifest.sceneManifests[0].omitted.some(entry => entry.id === 'other-knowledge'));
  assert.equal(f.store.getAcceptedRevision('other-project', first.id), undefined);
  assert.equal(f.store.getAcceptedRevision(f.project.id, 'unaccepted'), undefined);
});

test('required missing memory fails at the author read gate instead of weakening a scene instruction', t => {
  const f = setup(t);
  assert.throws(() => plan(f, 1, draft => { draft.nodes.find(n => n.id === 's1').requiredMemoryIds = ['not-established']; }), code('CANON_MEMORY_NOT_PROVIDED'));
  assert.equal(f.store.getActivePlan(f.project.id), null);
  assert.throws(() => candidate(f), code('NARRATIVE_CONTEXT_REQUIRED'));
});

test('same-ID evolving state has versioned causal dependencies across accepted chapters', t => {
  const f = setup(t); plan(f);
  const first = accept(f, compile(f), c => [{ id: 'location', layer: 'fact', subject: '阿禾', value: '在码头', evidence: [span(c)] }]);
  plan(f, 4, draft => { for (const n of draft.nodes) if (n.kind === 'scene' && n.storyTime > 1) n.requiredMemoryIds = ['location']; });
  const secondContext = compile(f);
  const second = accept(f, secondContext, c => [{ id: 'location', layer: 'fact', subject: '阿禾', value: '在船上', evidence: [span(c)] }]);
  const thirdContext = compile(f);
  const third = accept(f, thirdContext, c => [{ id: 'location', layer: 'fact', subject: '阿禾', value: '在对岸', evidence: [span(c)] }]);
  const impact = f.store.getNarrativeImpact(f.project.id, [narrativeDependencyId('source', first.id)]);
  assert.deepEqual(impact.acceptedChapters, [2, 3]);
  assert.deepEqual(new Set(impact.candidateIds), new Set([second.id, third.id]));
  const later = f.store.getNarrativeImpact(f.project.id, [narrativeDependencyId('source', second.id)]);
  assert.deepEqual(later.acceptedChapters, [3]);
  assert.equal(later.contextIds.includes(secondContext.id), false, 'Later source cannot point backward into its own input');
  assert.equal(f.store.getNarrativeContext(f.project.id, secondContext.id).staleReason, null, 'Forward state change is not a retcon');
});

test('transaction failure rolls back indexed state and accepted dependencies together', t => {
  let failOnce = true;
  const f = setup(t, { options: { onCommitStage(stage) { if (stage === 'before-commit' && failOnce) { failOnce = false; throw Error('injected'); } } } });
  plan(f); const c = candidate(f, compile(f));
  checks(f, c, [{ id: 'location', layer: 'fact', subject: '阿禾', value: '在码头', evidence: [span(c)] }]);
  assert.throws(() => commit(f, c), /injected/);
  assert.deepEqual(f.store.getCanon(f.project.id).entries, []);
  const sourceId = narrativeDependencyId('source', c.id);
  assert.deepEqual(f.store.getNarrativeImpact(f.project.id, [sourceId]).unknownIds, [sourceId]);
  commit(f, c);
  assert.deepEqual(f.store.getNarrativeImpact(f.project.id, [sourceId]).unknownIds, []);
  assert.ok(compile(f).text.includes('在码头'));
});

test('schema 3 migration retains unfinished legacy work and current canon; later jobs require plans', async t => {
  const filename = await pathFixture(t), f = setup(t, { filename, mode: 'legacy', target: 2 });
  const first = accept(f, undefined, c => [{ id: 'old-fact', layer: 'fact', subject: '阿禾', value: '持有账簿', evidence: [span(c)] }]);
  const pending = candidate(f); checks(f, pending); f.store.pauseJob(f.project.id, f.job.id);
  const canon = f.store.getCanon(f.project.id), reports = f.store.getChecks(f.project.id, pending.id);
  f.store.close();
  const db = new DatabaseSync(filename);
  db.exec('PRAGMA foreign_keys=OFF');
  for (const name of ['candidate_contexts', 'narrative_dependency_edges', 'narrative_dependency_nodes', 'narrative_contexts', 'narrative_jobs', 'narrative_heads', 'narrative_plans', 'narrative_memory']) db.exec(`DROP TABLE ${name}`);
  db.exec('PRAGMA user_version=3'); db.close();
  f.store = new NovelStore(filename);
  assert.equal(f.store.getJob(f.project.id, f.job.id).planningMode, 'legacy');
  assert.deepEqual(f.store.getCanon(f.project.id), canon);
  assert.deepEqual(f.store.getChecks(f.project.id, pending.id), reports);
  assert.equal(f.store.getAcceptedChapter(f.project.id, 1).text, first.text);
  f.store.resumeJob(f.project.id, f.job.id); f.lease = f.store.claimJob(f.project.id, f.job.id); commit(f, pending);
  f.job = f.store.createJob(f.project.id, 1, { inceptionMode: 'legacy' }); assert.equal(f.job.planningMode, 'required');
  f.lease = f.store.claimJob(f.project.id, f.job.id); plan(f, 3);
  assert.ok(compile(f).text.includes('持有账簿'));
});

test('a new required job binds the current plan without repeating planning', t => {
  const f = setup(t, { target: 1 }), p = plan(f, 2); accept(f, compile(f));
  f.job = f.store.createJob(f.project.id, 1, { inceptionMode: 'legacy' }); f.lease = f.store.claimJob(f.project.id, f.job.id);
  assert.deepEqual(f.store.getJobPlan(f.project.id, f.job.id), { mode: 'required', planId: p.id, planRevision: 1 });
  assert.equal(compile(f).chapter, 2);
});

test('one million synthetic accepted characters use bounded recent prose and an exact distant source', t => {
  const f = setup(t, { target: 400, mode: 'legacy' }); let first;
  for (let i = 0; i < 400; i++) {
    const c = candidate(f, undefined, '汉'.repeat(2500));
    if (!first) first = c;
    checks(f, c, i === 0 ? [{ id: 'distant', layer: 'fact', subject: '阿禾', value: '最早一章确定的事', evidence: [{ revisionId: c.id, start: 0, end: 1, quote: '汉' }] }] : []);
    commit(f, c);
  }
  assert.equal(f.store.getProject(f.project.id).acceptedChapterCount, 400);
  f.job = f.store.createJob(f.project.id, 1, { inceptionMode: 'legacy' }); f.lease = f.store.claimJob(f.project.id, f.job.id);
  // Sparse rolling horizon: old accepted chapters do not need retroactively invented plans.
  const nodes = [
    { id: 'book', kind: 'book', parentId: null, order: 0, title: '书', intent: '保持长篇连续性' },
    { id: 'v', kind: 'volume', parentId: 'book', order: 0, title: '卷', intent: '接续历史' },
    { id: 'ch401', kind: 'chapter', parentId: 'v', order: 401, title: '章', intent: '追索早章', chapter: 401, targetCharacters: 2500 },
    { id: 's401', kind: 'scene', parentId: 'ch401', order: 0, title: '场', intent: '使用最早证据', storyTime: 401, actors: [{ id: '阿禾', desire: '追索', identity: { kind: 'unbound', reason: 'unresolved' } }], viewpoint: '阿禾', intendedChange: '发现联系', requiredMemoryIds: ['distant'] },
  ];
  f.store.savePlan(f.lease, { nodes, links: [], expectedRevision: null, baseCanonRevision: 400 });
  const reads = [], original = f.store.getAcceptedRevision.bind(f.store);
  f.store.getAcceptedRevision = (p, r) => { reads.push(r); return original(p, r); };
  f.store.listAccepted = () => assert.fail('No full-book read allowed');
  const snapshot = f.store.getRunSnapshot(f.project.id, f.job.id, { acceptedLimit: 2 });
  assert.deepEqual(snapshot.accepted.map(ch => ch.chapter), [399, 400]);
  assert.equal(snapshot.accepted.reduce((sum, ch) => sum + [...ch.text].length, 0), 5000);
  assert.deepEqual(f.store.getRunSnapshot(f.project.id, f.job.id, { acceptedLimit: 0 }).accepted, []);
  const context = compile(f, { maxUnits: 3000, reservedUnits: 500 });
  assert.equal(context.ready, true); assert.deepEqual(reads, [first.id]);
  assert.ok([...context.text].length <= 2500);
  assert.equal(context.manifest.sceneManifests[0].sourceReads.length, 1);
});
