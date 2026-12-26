import assert from 'node:assert/strict';
import test from 'node:test';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { hashText } from '../dist/core/domain.js';
import { digest } from '../dist/canon/search.js';
import { scopeHash } from '../dist/canon/persistence.js';
import { planSearchPage } from '../dist/canon/plan-search.js';

const options = { leaseMs: 10000, heartbeatMs: 100, providerTimeoutMs: 3000 };
const code = expected => error => error?.code === expected;
const seal = archive => { const { hash: _hash, ...data } = archive; return JSON.stringify({ ...data, hash: digest(data) }); };
const resealRead = row => {
  const page = JSON.parse(row.result), { resultHash: _hash, ...body } = page;
  page.resultHash = digest(body); row.result = JSON.stringify(page); row.result_hash = page.resultHash; row.result_units = [...row.result].length;
};
function open(t) { const store = new NovelStore(':memory:'); t.after(() => store.close()); return store; }
class MechanismProvider extends FixtureProvider {
  constructor(largeAncestor = false, temporal = false) { super(); this.largeAncestor = largeAncestor; this.temporal = temporal; }
  async plan(...args) {
    const result = await super.plan(...args);
    if (this.largeAncestor) {
      const chapter = result.nodes.find(node => node.kind === 'chapter' && node.chapter === 1);
      if (chapter) { chapter.title = '大'.repeat(3900); chapter.intent = '纲'.repeat(3900); }
    }
    return result;
  }
  async draft() { return '离线计划读取机制夹具，不是文学验收。'; }
  async review(_context, candidate, kind) {
    const evidence = [{ revisionId: candidate.id, start: 0, end: [...candidate.text].length, quote: candidate.text }];
    const proposedDelta = this.temporal && candidate.chapter === 1 ? { version: 2, operations: [{ op: 'assert', key: 'mechanism', activate: true, evidence, content: {
      entry: { id: 'mechanism-history', layer: 'fact', subject: '夹具', value: '已记录', evidence }, nature: 'state',
      time: { kind: 'ongoing', frame: { worldId: 'fixture', axisId: 'steps', coordinateSystem: '测试步骤' }, from: 1, through: 1, expression: candidate.text, evidence },
    } }] } : { upsert: [], remove: [] };
    return { status: 'pass', issues: [], summary: 'Mechanism fixture only', ...(kind === 'state' ? { proposedDelta: { version: 3, state: proposedDelta, network: { operations: [] } } } : {}) };
  }
}
async function fixture(t, { accepted = 8, largeAncestor = false, temporal = false } = {}) {
  const store = open(t), project = store.createProject({ title: '远章计划引用', brief: '离线权限与审计夹具，不调用模型。', genres: ['机制测试'] });
  if (accepted) {
    const initial = store.createJob(project.id, accepted, { inceptionMode: 'legacy' });
    assert.equal((await new ChapterWorker(store, new MechanismProvider(largeAncestor, temporal)).run(project.id, initial.id, options)).status, 'completed');
  }
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  return { store, project, job, lease };
}
function begin(f, operation = 'plan', extra = {}) {
  const run = f.store.getRunSnapshot(f.project.id, f.job.id), plan = f.store.getRunPlan(f.project.id, f.job.id);
  return f.store.beginCanonReadScope(f.lease, { operation, chapter: run.job.startChapter + run.job.completedChapters,
    canonRevision: run.canon.revision, policyHash: run.project.policyHash, planRevision: plan?.revision ?? null,
    seed: [], inputHash: hashText('fixed host planning input'), ...extra });
}
function scene(f, chapter, plan = f.store.getRunPlan(f.project.id, f.job.id)) {
  const parent = plan.nodes.find(node => node.kind === 'chapter' && node.chapter === chapter);
  return plan.nodes.find(node => node.kind === 'scene' && node.parentId === parent.id);
}
function draftPlan(f, from = scene(f, 1).id) {
  const plan = f.store.getRunPlan(f.project.id, f.job.id), run = f.store.getRunSnapshot(f.project.id, f.job.id), number = run.job.startChapter + run.job.completedChapters;
  const previous = plan.nodes.find(node => node.kind === 'chapter' && node.chapter === number - 1), previousScene = scene(f, number - 1, plan);
  return { nodes: [...structuredClone(plan.nodes), { ...previous, id: 'new-chapter', order: previous.order + 1, chapter: number, title: '回收旧线索' },
    { ...previousScene, id: 'new-scene', parentId: 'new-chapter', storyTime: number, title: '回应最初承诺' }],
    links: [...plan.links, { from, to: 'new-scene', relation: 'setup-payoff' }], baseCanonRevision: run.canon.revision, expectedRevision: plan.revision };
}
function read(f, scope, callId, extra = {}) { return f.store.readCanon(f.lease, scope.id, { callId, view: 'plan', ...extra }); }
function prepareCurrent(f) {
  const run = f.store.getRunSnapshot(f.project.id, f.job.id), chapter = run.job.startChapter + run.job.completedChapters;
  const preparation = f.store.getChapterPreparation(f.project.id, f.job.id, chapter);
  if (preparation.ready) return;
  assert.deepEqual(preparation.missingTimeSceneIds, []);
  const scope = begin(f, 'replan'), plan = f.store.getRunPlan(f.project.id, f.job.id);
  assert.equal(scope.recipeVersion, 'canon-read-v5');
  const nodes = structuredClone(plan.nodes);
  for (const slot of preparation.identitySlots) for (const actor of nodes.find(n => n.id === slot.sceneId).actors) {
    if (slot.actorIds.includes(actor.id)) actor.identity = { kind: 'unbound', reason: 'unresolved' };
  }
  f.store.saveTemporalChapterPlan(f.lease, { nodes, links: plan.links, baseCanonRevision: run.canon.revision, expectedRevision: plan.revision }, scope.id);
  assert.equal(f.store.getChapterPreparation(f.project.id, f.job.id, chapter).ready, true);
}

test('first planning reads an explicit empty fixed plan and plan query accepts only its own filters', async t => {
  const f = await fixture(t, { accepted: 0 }), scope = begin(f);
  assert.equal(scope.recipeVersion, 'canon-read-v5');
  const page = read(f, scope, 'empty'); assert.deepEqual(page.plan, { revision: null, nodes: [] });
  assert.deepEqual(page.entries, []); assert.equal(Object.hasOwn(page, 'history'), false); assert.equal(page.nextCursor, null);
  assert.deepEqual(f.store.getCanonReadManifest(f.project.id, scope.id).planNodes, []);
  for (const extra of [{ entryIds: ['fact'] }, { subjects: ['人物'] }, { layers: ['plan'] }, { sceneId: 'scene' }, { point: {} }, { assertionIds: ['assertion'] }, { chapterFrom: 3, chapterTo: 2 }, { nodeIds: [] }])
    assert.throws(() => read(f, scope, JSON.stringify(extra), extra), code('INVALID_CANON_READ'));
  assert.throws(() => f.store.readCanon(f.lease, scope.id, { callId: 'not-a-plan-query', nodeIds: ['scene'] }), code('INVALID_CANON_READ'));
});

test('remote scene comes with exact ancestors, audit counts and no canon or evidence authority', async t => {
  const f = await fixture(t), scope = begin(f), old = scene(f, 1), query = { nodeIds: [old.id] };
  const page = read(f, scope, 'remote', query);
  assert.equal(page.plan.revision, scope.planRevision); assert.deepEqual(page.plan.nodes.map(node => node.kind), ['book', 'volume', 'chapter', 'scene']);
  assert.deepEqual(page.plan.nodes.at(-1), old); assert.deepEqual(page.entries, []);
  assert.deepEqual(read(f, scope, 'remote', query), page);
  assert.throws(() => read(f, scope, 'remote', { chapterFrom: 7 }), code('CANON_READ_CONFLICT'));
  const manifest = f.store.getCanonReadManifest(f.project.id, scope.id);
  assert.deepEqual(manifest.planNodes, page.plan.nodes); assert.deepEqual(manifest.entries, []); assert.deepEqual(manifest.windows, []);
  assert.equal(manifest.reads.length, 1); assert.equal(manifest.reads[0].returnedPlanNodes, 4); assert.equal(manifest.reads[0].planRevision, scope.planRevision);
  assert.equal(f.store.listCanonReadScopes(f.project.id, f.job.id)[0].providedPlanNodeCount, 4);
  const badMemory = draftPlan(f); badMemory.nodes.at(-1).requiredMemoryIds = [old.id];
  assert.throws(() => f.store.savePlan(f.lease, badMemory, scope.id), code('CANON_MEMORY_NOT_PROVIDED'));
  assert.equal(f.store.getCanonReadManifest(f.project.id, scope.id).scope.sealed, false);
});

test('unread remote edges fail, read edges bind and freeze the plan, while old intentions stay immutable', async t => {
  const f = await fixture(t), scope = begin(f), draft = draftPlan(f), previous = f.store.getActivePlan(f.project.id);
  assert.throws(() => f.store.savePlan(f.lease, draft, scope.id), code('CANON_PLAN_NOT_PROVIDED'));
  assert.equal(f.store.getActivePlan(f.project.id).revision, previous.revision);
  read(f, scope, 'remote', { nodeIds: [scene(f, 1).id] });
  for (const alter of [
    value => { value.nodes[0].intent = '修改已读旧根'; },
    value => { value.links.push({ from: 'new-scene', to: scene(f, 7).id, relation: 'enables' }); },
    value => { value.nodes.at(-1).parentId = scene(f, 1).parentId; },
    value => { value.links[0].from = scene(f, 2).id; },
  ]) { const invalid = structuredClone(draft); alter(invalid); assert.throws(() => f.store.savePlan(f.lease, invalid, scope.id), code('CANON_PLAN_NOT_PROVIDED')); }
  const saved = f.store.savePlan(f.lease, draft, scope.id); assert.equal(saved.revision, previous.revision + 1);
  assert.deepEqual(saved.nodes.slice(0, previous.nodes.length), previous.nodes);
  assert.equal(f.store.getCanonReadManifest(f.project.id, scope.id).scope.sealed, true);
  assert.throws(() => read(f, scope, 'late'), code('CANON_SCOPE_CHANGED'));
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('the original two-chapter seed still permits links without an extra read', async t => {
  const f = await fixture(t), scope = begin(f);
  f.store.savePlan(f.lease, draftPlan(f, scene(f, 7).id), scope.id);
  assert.equal(f.store.getCanonReadManifest(f.project.id, scope.id).reads.length, 0);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('plan pagination is scope/query-bound, excludes present and future scenes, and checks real lease and phase', async t => {
  const f = await fixture(t), scope = begin(f), page = read(f, scope, 'first', { limit: 1 });
  assert.equal(page.truncated, true);
  const next = read(f, scope, 'next', { limit: 1, cursor: page.nextCursor });
  assert.notEqual(next.plan.nodes.at(-1).id, page.plan.nodes.at(-1).id);
  for (const extra of [{ chapterFrom: 2 }, { limit: 2 }]) assert.throws(() => read(f, scope, `changed-${JSON.stringify(extra)}`, { limit: 1, cursor: page.nextCursor, ...extra }), code('CANON_CURSOR'));
  const another = begin(f); assert.throws(() => read(f, another, 'cross-scope', { limit: 1, cursor: page.nextCursor }), code('CANON_CURSOR'));
  const foreign = await fixture(t); assert.throws(() => foreign.store.readCanon(foreign.lease, scope.id, { callId: 'foreign', view: 'plan' }));
  const paused = await fixture(t), pausedScope = begin(paused); paused.store.pauseJob(paused.project.id, paused.job.id);
  assert.throws(() => read(paused, pausedScope, 'paused'), code('LEASE_LOST'));
  paused.store.resumeJob(paused.project.id, paused.job.id); paused.lease = paused.store.claimJob(paused.project.id, paused.job.id);
  assert.throws(() => read(paused, pausedScope, 'new-owner'), code('CANON_SCOPE_OWNER'));
  const early = await fixture(t, { accepted: 1 }); prepareCurrent(early);
  const earlyScope = begin(early), earlyPage = read(early, earlyScope, 'only-past');
  assert.deepEqual(earlyPage.plan.nodes.filter(node => node.kind === 'chapter').map(node => node.chapter), [1]);
  const context = early.store.compileChapterContext(early.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } });
  early.store.saveCandidate(early.lease, { text: '阶段变化机制夹具', baseCanonRevision: 1, policyHash: early.project.policyHash, contextId: context.id });
  early.store.setPhase(early.lease, 'check'); assert.throws(() => read(early, earlyScope, 'wrong-phase'), code('CANON_SCOPE_CHANGED'));
});

test('source, canon and plan reads consume one shared call and output budget', async t => {
  const f = await fixture(t), scope = begin(f);
  for (let i = 0; i < 12; i++) read(f, scope, `plan-${i}`, { chapterFrom: 999 });
  for (let i = 0; i < 12; i++) f.store.readCanon(f.lease, scope.id, { callId: `canon-${i}`, query: 'nothing' });
  assert.throws(() => read(f, scope, 'call-limit'), code('CANON_READ_BUDGET'));
  const last = f.store.getAcceptedChapter(f.project.id, 8);
  assert.throws(() => f.store.readCanonSource(f.lease, scope.id, { callId: 'source-limit', revisionId: last.candidateId, start: 0, limit: 1 }), code('CANON_READ_BUDGET'));
  assert.equal(read(f, scope, 'plan-0', { chapterFrom: 999 }).plan.nodes.length, 0);
  const totalScope = begin(f); let successful = 0;
  for (; successful < 24; successful++) {
    try { read(f, totalScope, `full-${successful}`); }
    catch (error) { assert.equal(error.code, 'CANON_READ_BUDGET'); break; }
  }
  const detail = f.store.listCanonReadScopes(f.project.id, f.job.id).find(item => item.id === totalScope.id);
  assert.ok(successful > 1 && successful < 24); assert.ok(detail.resultUnits <= totalScope.limits.maxTotalUnits);
});

test('an oversized ancestor skips the whole scene path and never grants the scene reference', async t => {
  const f = await fixture(t, { largeAncestor: true }), scope = begin(f), first = scene(f, 1);
  const page = read(f, scope, 'oversized', { nodeIds: [first.id] });
  assert.deepEqual(page.plan.nodes, []); assert.equal(page.skipped[0].id, first.id); assert.equal(page.incomplete, true); assert.equal(page.nextCursor, null);
  assert.deepEqual(f.store.getCanonReadManifest(f.project.id, scope.id).planNodes, []);
  assert.throws(() => f.store.savePlan(f.lease, draftPlan(f), scope.id), code('CANON_PLAN_NOT_PROVIDED'));
  const next = read(f, scope, 'other', { chapterFrom: 2, chapterTo: 2 }); assert.equal(next.plan.nodes.at(-1).id, scene(f, 2).id);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('plan access is unavailable to drafting, review or replanning operations and stale plan bases', async t => {
  const f = await fixture(t, { accepted: 1 }); prepareCurrent(f);
  const compiled = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } });
  const draft = begin(f, 'draft', { contextId: compiled.id });
  assert.throws(() => read(f, draft, 'writer'), code('CANON_PLAN_NOT_ALLOWED'));
  const replan = begin(f, 'replan'); assert.throws(() => read(f, replan, 'replanner'), code('CANON_PLAN_NOT_ALLOWED'));
  const candidate = f.store.saveCandidate(f.lease, { text: '机制候选', baseCanonRevision: 1, policyHash: f.project.policyHash, contextId: compiled.id });
  f.store.setPhase(f.lease, 'check');
  const review = begin(f, 'review', { checkKind: 'continuity', candidateId: candidate.id, candidateTextHash: candidate.textHash, contextId: compiled.id });
  assert.throws(() => read(f, review, 'reviewer'), code('CANON_PLAN_NOT_ALLOWED'));
  const g = await fixture(t), stale = begin(g), active = g.store.getActivePlan(g.project.id);
  g.store.savePlan(g.lease, draftPlan(g, scene(g, 7).id));
  assert.ok(g.store.getActivePlan(g.project.id).revision > active.revision);
  assert.throws(() => read(g, stale, 'stale'), code('CANON_SCOPE_CHANGED'));
});

test('current author planning still reads temporal history and returns assertion manifests', async t => {
  const f = await fixture(t, { accepted: 1, temporal: true }), scope = begin(f), page = f.store.readCanon(f.lease, scope.id, { callId: 'history', view: 'history' });
  assert.ok(page.history); assert.equal(page.history.items.length, 1); assert.equal(Object.hasOwn(page, 'plan'), false);
  const manifest = f.store.getCanonReadManifest(f.project.id, scope.id);
  assert.deepEqual(manifest.assertions, page.history.items.map(item => item.interpretation)); assert.ok(manifest.windows.length > 0);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('recipe downgrade preserves valid old seeds but cannot authorize an unread remote edge', async t => {
  const f = await fixture(t), scope = begin(f), saved = f.store.savePlan(f.lease, draftPlan(f, scene(f, 7).id), scope.id);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  for (const recipeVersion of ['canon-read-v1', 'canon-read-v2']) {
    const legacy = structuredClone(archive), row = legacy.rows.canon_read_scopes.find(item => item.id === scope.id), value = JSON.parse(row.payload);
    value.recipeVersion = recipeVersion; value.basisHash = scopeHash(value); row.payload = JSON.stringify(value);
    f.store.inspectProjectBackup(seal(legacy));
    const oldParent = structuredClone(legacy), parentRow = oldParent.rows.narrative_plans.find(item => item.revision === saved.revision), withExtra = JSON.parse(parentRow.payload);
    withExtra.nodes.push({ ...scene(f, 7), id: 'legacy-extra', order: scene(f, 7).order + 1 }); parentRow.payload = JSON.stringify(withExtra);
    f.store.inspectProjectBackup(seal(oldParent));
    const remoteParent = structuredClone(oldParent), remoteRow = remoteParent.rows.narrative_plans.find(item => item.revision === saved.revision), withRemote = JSON.parse(remoteRow.payload);
    withRemote.nodes.at(-1).parentId = scene(f, 1).parentId; remoteRow.payload = JSON.stringify(withRemote);
    assert.throws(() => f.store.inspectProjectBackup(seal(remoteParent)), code('INVALID_BACKUP'));
    const invalid = structuredClone(legacy), next = invalid.rows.narrative_plans.find(item => item.revision === saved.revision), plan = JSON.parse(next.payload);
    plan.links.at(-1).from = scene(f, 1).id; next.payload = JSON.stringify(plan);
    assert.throws(() => f.store.inspectProjectBackup(seal(invalid)), code('INVALID_BACKUP'));
  }
});

test('a rehashed null planning basis cannot erase the plan already used by its actual prefix', async t => {
  const f = await fixture(t), scope = begin(f), saved = f.store.savePlan(f.lease, draftPlan(f, scene(f, 7).id), scope.id);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const row = archive.rows.canon_read_scopes.find(item => item.id === scope.id), value = JSON.parse(row.payload);
  value.planRevision = null; value.basisHash = scopeHash(value); row.payload = JSON.stringify(value);
  const next = archive.rows.narrative_plans.find(item => item.revision === saved.revision), plan = JSON.parse(next.payload);
  plan.links.at(-1).from = scene(f, 1).id; next.payload = JSON.stringify(plan);
  assert.throws(() => f.store.inspectProjectBackup(seal(archive)), code('INVALID_BACKUP'));
});

test('a rehashed older planning basis cannot erase a later plan adopted by the actual prefix', async t => {
  const f = await fixture(t, { accepted: 16 }), scope = begin(f);
  const adopted = f.store.getCandidateContext(f.project.id, f.store.getAcceptedChapter(f.project.id, 16).candidateId).planRevision;
  const older = f.store.getCandidateContext(f.project.id, f.store.getAcceptedChapter(f.project.id, 8).candidateId).planRevision;
  assert.equal(scope.planRevision, adopted); assert.ok(older < adopted);
  f.store.savePlan(f.lease, draftPlan(f, scene(f, 15).id), scope.id);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const row = archive.rows.canon_read_scopes.find(item => item.id === scope.id), value = JSON.parse(row.payload);
  value.planRevision = older; value.basisHash = scopeHash(value); row.payload = JSON.stringify(value);
  assert.throws(() => f.store.inspectProjectBackup(seal(archive)), code('INVALID_BACKUP'));
});

test('a legacy job after a planned prefix still archives its genuine null draft and review scopes', async t => {
  const f = await fixture(t, { accepted: 1 }); f.store.cancelJob(f.project.id, f.job.id);
  f.job = f.store.createJob(f.project.id, 1, { planningMode: 'legacy' }); f.lease = f.store.claimJob(f.project.id, f.job.id);
  assert.equal(f.store.getRunPlan(f.project.id, f.job.id), null);
  const scope = begin(f, 'draft'); f.store.readCanon(f.lease, scope.id, { callId: 'history', view: 'history' });
  const candidate = f.store.saveCandidate(f.lease, { text: '旧模式续章机制夹具', baseCanonRevision: 1, policyHash: f.project.policyHash, readScopeId: scope.id });
  f.store.setPhase(f.lease, 'check');
  begin(f, 'review', { checkKind: 'continuity', candidateId: candidate.id, candidateTextHash: candidate.textHash });
  const encoded = f.store.exportProjectBackup(f.project.id), target = open(t);
  target.restoreProjectBackup(encoded, { mode: 'import' });
  assert.deepEqual(target.getCanonReadManifest(f.project.id, scope.id), f.store.getCanonReadManifest(f.project.id, scope.id));
});

test('a new legacy null scope cannot bind a draft based on the unrelated active-plan pointer', async t => {
  const f = await fixture(t, { accepted: 1 }); f.store.cancelJob(f.project.id, f.job.id);
  f.job = f.store.createJob(f.project.id, 1, { planningMode: 'legacy' }); f.lease = f.store.claimJob(f.project.id, f.job.id);
  const scope = begin(f), active = f.store.getActivePlan(f.project.id);
  assert.throws(() => f.store.savePlan(f.lease, { nodes: active.nodes, links: active.links, baseCanonRevision: 1, expectedRevision: active.revision }, scope.id), code('CANON_SCOPE_CHANGED'));
  assert.equal(f.store.getActivePlan(f.project.id).revision, active.revision);
  assert.equal(f.store.getRunPlan(f.project.id, f.job.id), null); assert.equal(f.store.getCanonReadManifest(f.project.id, scope.id).scope.sealed, false);
});

test('old null plan bindings recover only a unique activation basis and still reject unread remote edges', async t => {
  const f = await fixture(t), scope = begin(f), saved = f.store.savePlan(f.lease, draftPlan(f, scene(f, 7).id), scope.id);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  for (const recipeVersion of ['canon-read-v1', 'canon-read-v2']) {
    // Reproduce the historical persisted null-scope/active-plan mismatch while
    // retaining the actual activation event produced by the real store above.
    const old = structuredClone(archive), row = old.rows.canon_read_scopes.find(item => item.id === scope.id), value = JSON.parse(row.payload);
    value.recipeVersion = recipeVersion; value.planRevision = null; value.basisHash = scopeHash(value); row.payload = JSON.stringify(value);
    const target = open(t); target.restoreProjectBackup(seal(old), { mode: 'import' });
    assert.equal(target.getCanonReadManifest(f.project.id, scope.id).scope.planRevision, null);
    for (const change of [
      a => { const next = a.rows.narrative_plans.find(item => item.revision === saved.revision), plan = JSON.parse(next.payload); plan.links.at(-1).from = scene(f, 1).id; next.payload = JSON.stringify(plan); },
      a => { a.rows.events = a.rows.events.filter(item => item.job_id !== f.job.id || item.type !== 'plan.activated'); },
      a => { const event = a.rows.events.find(item => item.job_id === f.job.id && item.type === 'plan.activated'); a.rows.events.push({ ...event, sequence: Math.max(...a.rows.events.map(item => item.sequence)) + 1 }); },
    ]) { const invalid = structuredClone(old); change(invalid); assert.throws(() => target.inspectProjectBackup(seal(invalid)), code('INVALID_BACKUP')); }
  }
});

test('backup replays fixed plan reads and rejects rehashed results, unread links and old-node edits', async t => {
  const f = await fixture(t), scope = begin(f); read(f, scope, 'remote', { nodeIds: [scene(f, 1).id] });
  const saved = f.store.savePlan(f.lease, draftPlan(f), scope.id); f.store.pauseJob(f.project.id, f.job.id);
  const encoded = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(encoded), target = open(t);
  target.restoreProjectBackup(encoded, { mode: 'import' });
  assert.deepEqual(target.getCanonReadManifest(f.project.id, scope.id), f.store.getCanonReadManifest(f.project.id, scope.id));
  target.configureRestoredJob(f.project.id, f.job.id, { expectedFence: target.getJob(f.project.id, f.job.id).fence, connectionId: 'reconnected', mcpBindings: [] });
  target.resumeJob(f.project.id, f.job.id); const restoredLease = target.claimJob(f.project.id, f.job.id);
  assert.throws(() => target.readCanon(restoredLease, scope.id, { callId: 'old-capability', view: 'plan' }), code('CANON_SCOPE_OWNER'));
  const alterPage = alter => a => { const row = a.rows.canon_reads.find(item => item.scope_id === scope.id), page = JSON.parse(row.result); alter(page); row.result = JSON.stringify(page); resealRead(row); };
  for (const alter of [
    alterPage(page => { page.plan.nodes.at(-1).intent = '伪造已读意图'; }),
    alterPage(page => { page.plan.nodes[0].intent = '伪造祖先'; }),
    alterPage(page => { page.plan.revision++; }),
    alterPage(page => { page.plan.nodes.pop(); }),
    a => { a.rows.canon_reads = a.rows.canon_reads.filter(row => row.scope_id !== scope.id); },
    a => { const row = a.rows.narrative_plans.find(row => row.revision === saved.revision), plan = JSON.parse(row.payload); plan.links.at(-1).from = scene(f, 2).id; row.payload = JSON.stringify(plan); },
    a => { const row = a.rows.narrative_plans.find(row => row.revision === saved.revision), plan = JSON.parse(row.payload); plan.nodes[0].intent = '偷改既有根'; row.payload = JSON.stringify(plan); },
  ]) { const bad = structuredClone(archive); alter(bad); assert.throws(() => target.inspectProjectBackup(seal(bad)), code('INVALID_BACKUP')); }
});

test('a staged revision reads its private fixed plan instead of the official head', async t => {
  const f = await fixture(t); f.store.cancelJob(f.project.id, f.job.id);
  const first = f.store.getAcceptedChapter(f.project.id, 1);
  f.job = f.store.createRevisionJob(f.project.id, { chapter: 1, expectedCandidateId: first.candidateId, instruction: '只验证分支计划读取' });
  f.lease = f.store.claimJob(f.project.id, f.job.id);
  const official = f.store.getActivePlan(f.project.id), changed = structuredClone(official.nodes);
  changed.find(node => node.id === scene(f, 1).id).intent = '仅私有分支中的新意图';
  const replan = begin(f, 'replan');
  f.store.saveRevisionChapterPlan(f.lease, { nodes: changed, links: official.links, baseCanonRevision: 0, expectedRevision: official.revision }, replan.id);
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } });
  const candidate = f.store.saveCandidate(f.lease, { text: '私有修订机制夹具', baseCanonRevision: 0, policyHash: f.project.policyHash, contextId: context.id });
  for (const kind of ['continuity', 'state']) {
    const review = begin(f, 'review', { checkKind: kind, candidateId: candidate.id, candidateTextHash: candidate.textHash, contextId: context.id });
    f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: candidate.id, textHash: candidate.textHash, baseCanonRevision: 0,
      policyHash: f.project.policyHash, kind, status: 'pass', issues: [], summary: 'Mechanism fixture only',
      ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) }, review.id);
  }
  f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: candidate.id });
  const scope = begin(f), page = read(f, scope, 'private', { chapterFrom: 1, chapterTo: 1 });
  assert.equal(scope.revisionJobId, f.job.id); assert.notEqual(page.plan.revision, official.revision);
  assert.equal(page.plan.nodes.at(-1).intent, '仅私有分支中的新意图');
  assert.equal(f.store.getActivePlan(f.project.id).nodes.find(node => node.id === page.plan.nodes.at(-1).id).intent, scene(f, 1, official).intent);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('plan lexical replay uses text rather than opaque IDs and exact ASCII identifier tokens', () => {
  const plan = { id: 'plan', projectId: 'project', revision: 1, createdAgainstCanonRevision: 0, links: [], nodes: [
    { id: 'book', kind: 'book', parentId: null, order: 0, title: '书', intent: '结构' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '卷', intent: '结构' },
  ] };
  for (const [index, value] of ['Q-7', 'Q-70', '未提及编号'].entries()) {
    plan.nodes.push({ id: `chapter-${index}`, kind: 'chapter', parentId: 'volume', order: index, chapter: index + 1, targetCharacters: 1000, title: '章', intent: '前提' },
      { id: index === 2 ? 'opaque-Q-7' : `scene-${index}`, kind: 'scene', parentId: `chapter-${index}`, order: 0, title: '线索', intent: value, storyTime: index, actors: [], viewpoint: null, intendedChange: '调查', requiredMemoryIds: [] });
  }
  const page = planSearchPage('scope', 9, plan, { callId: 'text', view: 'plan', query: 'Q-7' });
  assert.deepEqual(page.plan.nodes.filter(node => node.kind === 'scene').map(node => node.id), ['scene-0']);
});
