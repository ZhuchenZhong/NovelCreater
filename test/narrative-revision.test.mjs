import assert from 'node:assert/strict';
import test from 'node:test';
import { NovelStore } from '../dist/core/store.js';
import { confirmUnboundActors } from './helpers/confirm-unbound-actors.mjs';
import { startAuthorPlanRead } from './helpers/plan-read-fixture.mjs';
import { compileSceneContext } from '../dist/narrative/index.js';

const code = expected => error => error?.code === expected;
const budget = { maxUnits: 16000, reservedUnits: 1000 };
function nodes(count = 4) {
  const result = [
    { id: 'book', kind: 'book', parentId: null, order: 0, title: '钥匙', intent: '追查来往的访客' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '卷一', intent: '分清各人掌握的消息' },
  ];
  for (let chapter = 1; chapter <= count; chapter++) result.push(
    { id: `ch${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, title: `章${chapter}`, intent: '查证', chapter, targetCharacters: 2500 },
    { id: `s${chapter}`, kind: 'scene', parentId: `ch${chapter}`, order: 0, title: '开门', intent: '核对钥匙', storyTime: chapter,
      actors: [{ id: '阿禾', desire: '找到原物', identity: { kind: 'unbound', reason: 'unresolved' } }], viewpoint: '阿禾', intendedChange: '了解物件去向', requiredMemoryIds: [] },
  );
  return result;
}
function pure() {
  const scope = { kind: 'revision', scopeId: 'branch', targetChapter: 2, originalChapterCount: 3, officialCanonRevision: 3, officialPlanRevision: 2, workingCanonRevision: 1, planRevision: 2 };
  const entry = { id: 'key', layer: 'fact', subject: '阿禾', value: '仍持有钥匙', evidence: [{ revisionId: 'old1', start: 0, end: 4, quote: '手持钥匙' }] };
  const plan = { id: 'plan', projectId: 'p', revision: 2, createdAgainstCanonRevision: 2, nodes: nodes(), links: [] };
  plan.nodes.find(n => n.id === 's2').requiredMemoryIds = ['key'];
  return { projectId: 'p', plan, sceneId: 's2', memory: { projectId: 'p', canonRevision: 1, items: [{ entry, entityIds: ['阿禾'], availableFromChapter: 1, dependsOn: [] }] },
    contract: '离线修订夹具', budget, revisionScope: scope,
    resolveSource: () => ({ projectId: 'p', revisionId: 'old1', chapter: 1, accepted: true, text: '手持钥匙', scopeId: 'branch' }) };
}

test('explicit replay scope permits a newer author plan while preserving the genuine historical canon revision', () => {
  const input = pure(), append = { ...input }; delete append.revisionScope;
  assert.throws(() => compileSceneContext(append), code('STALE_CANON'));
  const result = compileSceneContext(input);
  assert.equal(result.ready, true); assert.equal(result.manifest.canonRevision, 1);
  assert.deepEqual(result.manifest.revisionScope, input.revisionScope);
  assert.equal(JSON.parse(result.text).canonRevision, 1);
  assert.equal(JSON.parse(result.text).revisionScope.officialCanonRevision, 3);
});

test('replay rejects mismatched snapshot, plan, chapter range and untrusted future plan baseline', () => {
  for (const change of [s => { s.workingCanonRevision = 3; }, s => { s.planRevision = 1; }, s => { s.targetChapter = 3; }]) {
    const input = pure(); change(input.revisionScope);
    assert.throws(() => compileSceneContext(input), code('NARRATIVE_SCOPE_MISMATCH'));
  }
  const input = pure(); input.plan.createdAgainstCanonRevision = 4;
  assert.throws(() => compileSceneContext(input), code('STALE_CANON'));
});

test('accepted is insufficient for replay evidence: exact source scope and narrative cutoff are required', () => {
  for (const change of [source => { delete source.scopeId; }, source => { source.scopeId = 'other-branch'; }, source => { source.chapter = 2; }]) {
    const input = pure(), source = input.resolveSource(); change(source); input.resolveSource = () => source;
    const result = compileSceneContext(input);
    assert.equal(result.ready, false); assert.equal(result.text, null);
    assert.ok(result.manifest.blockers.some(block => block.reason.includes('INVALID_EVIDENCE')));
  }
  const append = pure(); delete append.revisionScope; append.memory.canonRevision = 3;
  assert.equal(compileSceneContext(append).ready, false, 'A branch-marked source must not enter append context');
});

function setup(t, { flashback = false, boundCurrentActor = false } = {}) {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '钥匙', brief: '阿禾查找失去的物件。', genres: ['悬疑'] });
  const f = { store, project, job: store.createJob(project.id, 3, { inceptionMode: 'legacy' }) };
  f.lease = store.claimJob(project.id, f.job.id, 300000);
  const initial = nodes();
  if (flashback) initial.find(n => n.id === 's1').storyTime = 3;
  const initialDraft = { nodes: initial, links: flashback ? [{ from: 's2', to: 's1', relation: 'causes' }] : [], expectedRevision: null, baseCanonRevision: 0 };
  store.savePlan(f.lease, initialDraft, startAuthorPlanRead(store, f.lease, initialDraft).id);
  f.originals = [];
  f.originals.push(accept(f, '阿禾手持钥匙。', c => {
    const state = { upsert: [fact(c, 'key', '阿禾持有钥匙')], remove: [] };
    return boundCurrentActor ? { version: 3, state, network: { operations: [{ op: 'create', key: 'a-he',
      content: { kind: 'entity', entityType: 'person', name: '阿禾', aliases: [], description: '正文中手持钥匙的人。', identity: 'established' },
      evidence: [span(c)] }] } } : state;
  }));
  if (boundCurrentActor) {
    const actor = store.getStoryNetwork(project.id).records.find(record => record.content.kind === 'entity' && record.content.name === '阿禾');
    assert.ok(actor);
    const plan = store.getRunPlan(project.id, f.job.id), preparedNodes = structuredClone(plan.nodes);
    preparedNodes.find(node => node.id === 's2').actors[0].identity = { kind: 'entity', target: { id: actor.id, version: actor.version, hash: actor.hash } };
    const draft = { nodes: preparedNodes, links: plan.links, expectedRevision: plan.revision, baseCanonRevision: 1 };
    // Use real prefix evidence, author network reading and scene preparation;
    // inherited entity validity then stays separate from a branch replan marker.
    store.saveTemporalChapterPlan(f.lease, draft, startAuthorPlanRead(store, f.lease, draft, 'replan').id);
  }
  f.originals.push(accept(f, '远客收走钥匙，阿禾得知暗号青雀。', c => ({ upsert: [fact(c, 'key', '远客持有钥匙'),
    { id: 'secret', layer: 'knowledge', subject: '暗号', holder: '阿禾', value: '暗号是青雀', evidence: [span(c)] }], remove: [] })));
  // Current official plan was authored after the historical snapshot needed by chapter 2.
  const old = store.getActivePlan(project.id);
  store.savePlan(f.lease, { nodes: old.nodes, links: old.links, expectedRevision: old.revision, baseCanonRevision: 2 });
  f.originals.push(accept(f, '钥匙被熔毁了。', c => ({ upsert: [], remove: [{ id: 'key', reason: '熔毁', evidence: [span(c)] }] })));
  f.official = store.getProject(project.id); f.officialPlan = store.getActivePlan(project.id);
  return f;
}
const span = c => ({ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text });
const fact = (c, id, value) => ({ id, layer: 'fact', subject: '阿禾', value, evidence: [span(c)] });
const compile = f => { if (f.store.getRunSnapshot(f.project.id, f.job.id).job.kind !== 'revision') confirmUnboundActors(f.store, f.lease); return f.store.compileChapterContext(f.lease, { budget }); };
function checks(f, c, delta = { upsert: [], remove: [] }) {
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: c.id, kind, status: 'pass', textHash: c.textHash,
    baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, issues: [], summary: '结构与持久化夹具；无真实模型审稿。', ...(kind === 'state' ? { proposedDelta: delta } : {}) });
}
function candidate(f, context, text = '阿禾留下钥匙，另找旧锁的来历。') {
  const { project, canon } = f.store.getRunSnapshot(f.project.id, f.job.id, { acceptedLimit: 0 });
  return f.store.saveCandidate(f.lease, { text, contextId: context.id, baseCanonRevision: canon.revision, policyHash: project.policyHash });
}
const commit = (f, c) => f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: `narrative-revision-${c.id}` });
function accept(f, text, delta = () => ({ upsert: [], remove: [] })) {
  const c = candidate(f, compile(f), text); checks(f, c, delta(c)); commit(f, c); return c;
}
function begin(f, chapter = 2) {
  f.job = f.store.createRevisionJob(f.project.id, { chapter, expectedCandidateId: f.store.getAcceptedChapter(f.project.id, chapter).candidateId, instruction: '钥匙没有交给远客，阿禾留下它。' });
  f.lease = f.store.claimJob(f.project.id, f.job.id, 300000);
}
function replan(f, edit = draft => { const chapter = f.store.getRunSnapshot(f.project.id, f.job.id, { acceptedLimit: 0 }).project.acceptedChapterCount + 1;
  draft.nodes.find(n => n.id === `s${chapter}`).intent = '保留钥匙，以新的方式查证'; }) {
  const current = f.store.getRunPlan(f.project.id, f.job.id), run = f.store.getRunSnapshot(f.project.id, f.job.id, { acceptedLimit: 0 });
  const draft = { nodes: current.nodes, links: current.links, expectedRevision: current.revision, baseCanonRevision: run.canon.revision };
  edit(draft); return f.store.saveRevisionChapterPlan(f.lease, draft, startAuthorPlanRead(f.store, f.lease, draft, 'replan').id);
}

test('revision projects old canon instead of overwritten/deleted current entries and never reads suffix evidence', t => {
  const f = setup(t); begin(f); replan(f, draft => { draft.nodes.find(n => n.id === 's2').requiredMemoryIds = ['key']; });
  const reads = [], read = f.store.getRunAcceptedRevision.bind(f.store);
  f.store.getRunAcceptedRevision = (p, job, revision) => { reads.push(revision); return read(p, job, revision); };
  const result = compile(f);
  assert.equal(result.ready, true); assert.equal(result.canonRevision, 1);
  assert.equal(result.manifest.revisionScope.officialCanonRevision, 3);
  assert.ok(result.text.includes('阿禾持有钥匙')); assert.equal(result.text.includes('暗号是青雀'), false);
  assert.deepEqual(reads, [f.originals[0].id]);
  assert.equal(f.store.getCanon(f.project.id).entries.some(e => e.id === 'key'), false);
  assert.equal(read(f.project.id, f.job.id, f.originals[1].id), undefined);
});

test('chapter replan atomically marks its real working baseline without changing official plan or context', t => {
  const f = setup(t, { boundCurrentActor: true }); begin(f);
  const old = f.store.getRunPlan(f.project.id, f.job.id), run = f.store.getRunSnapshot(f.project.id, f.job.id);
  const confirmation = { nodes: old.nodes, links: old.links, expectedRevision: old.revision, baseCanonRevision: run.canon.revision };
  // A still-valid entity binding does not grant the exact branch replan marker.
  f.store.savePlan(f.lease, confirmation, startAuthorPlanRead(f.store, f.lease, confirmation).id);
  const preview = compile(f);
  assert.throws(() => candidate(f, preview), code('REVISION_PLAN_REQUIRED'));
  assert.equal(f.store.hasChapterReplan(f.project.id, f.job.id, 2), false);
  const next = replan(f);
  assert.equal(f.store.hasChapterReplan(f.project.id, f.job.id, 2, next.revision), true);
  assert.equal(f.store.hasChapterReplan(f.project.id, f.job.id, 2, next.revision - 1), false);
  assert.deepEqual(f.store.getActivePlan(f.project.id), f.officialPlan);
  for (const old of f.originals) assert.equal(f.store.getCandidateContext(f.project.id, old.id).staleReason, null);
  f.store.pauseJob(f.project.id, f.job.id); f.store.resumeJob(f.project.id, f.job.id); f.lease = f.store.claimJob(f.project.id, f.job.id);
  assert.equal(f.store.hasChapterReplan(f.project.id, f.job.id, 2, next.revision), true);
  assert.ok(candidate(f, compile(f)).id);
});

test('chapter replan rejects topology or other-chapter edits and does not leave a marker or plan', t => {
  const f = setup(t); begin(f); const before = f.store.getRunPlan(f.project.id, f.job.id);
  for (const edit of [draft => { draft.nodes.find(n => n.id === 's1').intent = '不应改变'; },
    draft => { draft.nodes.find(n => n.id === 's2').order = 9; },
    draft => { draft.links = [{ from: 's1', to: 's2', relation: 'causes' }]; },
    draft => { draft.nodes.find(n => n.id === 'ch2').chapter = 8; }]) {
    assert.throws(() => replan(f, edit), error => ['INVALID_REVISION_PLAN', 'INVALID_NARRATIVE_PLAN'].includes(error.code));
    assert.deepEqual(f.store.getRunPlan(f.project.id, f.job.id), before);
    assert.equal(f.store.hasChapterReplan(f.project.id, f.job.id, 2), false);
  }
});

test('ordinary branch plan saves cannot reuse a chapter replan marker from another exact plan revision', t => {
  const f = setup(t, { boundCurrentActor: true }); begin(f); const previous = replan(f);
  assert.equal(f.store.hasChapterReplan(f.project.id, f.job.id, 2), true);
  const confirmation = { nodes: previous.nodes, links: previous.links, expectedRevision: previous.revision, baseCanonRevision: 1 };
  f.store.savePlan(f.lease, confirmation, startAuthorPlanRead(f.store, f.lease, confirmation).id);
  assert.equal(f.store.hasChapterReplan(f.project.id, f.job.id, 2), false);
  assert.throws(() => candidate(f, compile(f)), code('REVISION_PLAN_REQUIRED'));
  assert.deepEqual(f.store.getActivePlan(f.project.id), f.officialPlan);
});

test('an ordinary branch append receipt cannot reconfirm old current actors or confer chapter-replan authority', t => {
  const f = setup(t); begin(f);
  const previous = f.store.getRunPlan(f.project.id, f.job.id), run = f.store.getRunSnapshot(f.project.id, f.job.id);
  const confirmation = { nodes: previous.nodes, links: previous.links, expectedRevision: previous.revision, baseCanonRevision: run.canon.revision };
  f.store.savePlan(f.lease, confirmation, startAuthorPlanRead(f.store, f.lease, confirmation).id);
  assert.deepEqual(f.store.getChapterPreparation(f.project.id, f.job.id, 2).identitySlots, [{ sceneId: 's2', actorIds: ['阿禾'] }]);
  assert.throws(() => compile(f), code('ACTOR_IDENTITY_REQUIRED'));
  assert.equal(f.store.hasChapterReplan(f.project.id, f.job.id, 2), false);
  const prepared = replan(f);
  assert.equal(f.store.getChapterPreparation(f.project.id, f.job.id, 2).ready, true);
  assert.equal(f.store.hasChapterReplan(f.project.id, f.job.id, 2, prepared.revision), true);
  assert.ok(candidate(f, compile(f)).id);
  assert.deepEqual(f.store.getActivePlan(f.project.id), f.officialPlan);
});

test('staged next chapter sees the revised prefix and official canon stays frozen until atomic publication', t => {
  const f = setup(t); begin(f); replan(f);
  const changed = accept(f, '阿禾留下钥匙，没有听到暗号。', c => ({ upsert: [fact(c, 'key', '钥匙仍在阿禾手里')], remove: [] }));
  assert.deepEqual(f.store.getProject(f.project.id), f.official);
  assert.equal(f.store.getAcceptedChapter(f.project.id, 2).candidateId, f.originals[1].id);
  assert.equal(f.store.hasChapterReplan(f.project.id, f.job.id, 3), false);
  replan(f); const next = compile(f);
  assert.equal(next.canonRevision > f.official.canonRevision, true);
  assert.ok(next.text.includes('钥匙仍在阿禾手里')); assert.equal(next.text.includes('暗号是青雀'), false);
  assert.deepEqual(next.manifest.sceneManifests[0].sourceReads.map(r => r.revisionId), [changed.id]);
  const last = candidate(f, next, '阿禾试过旧锁，钥匙仍然完好。'); checks(f, last); commit(f, last);
  assert.equal(f.store.getJob(f.project.id, f.job.id).revision.status, 'published');
  assert.equal(f.store.getActivePlan(f.project.id).revision, next.planRevision);
  assert.equal(f.store.getCanon(f.project.id).entries.find(e => e.id === 'key').value, '钥匙仍在阿禾手里');
  assert.equal(f.store.getCanon(f.project.id).entries.some(e => e.id === 'secret'), false);
  assert.equal(f.store.getCandidateContext(f.project.id, last.id).staleReason, null);
  assert.ok(f.store.getCandidateContext(f.project.id, f.originals[1].id).staleReason);
});

test('discarded branch plans never become official and their revision numbers are not reused', t => {
  const f = setup(t); begin(f); const discarded = replan(f);
  f.store.cancelJob(f.project.id, f.job.id);
  assert.deepEqual(f.store.getActivePlan(f.project.id), f.officialPlan);
  begin(f); const replacement = replan(f);
  assert.ok(replacement.revision > discarded.revision);
  assert.equal(f.store.getRunPlan(f.project.id, f.job.id).revision, replacement.revision);
  assert.equal(f.store.getPlan(f.project.id, discarded.revision).revision, discarded.revision);
});

test('later official policy change invalidates a revision package even when its historical canon stays the same', t => {
  const f = setup(t); begin(f); replan(f); const context = compile(f);
  f.store.updatePolicy(f.project.id, { ...f.project.policy, version: 'new-policy' });
  assert.throws(() => candidate(f, context), code('REVISION_CONFLICT'));
  assert.throws(() => compile(f), code('REVISION_CONFLICT'));
  assert.deepEqual(f.store.getActivePlan(f.project.id), f.officialPlan);
});

test('revising a previously revised suffix uses its actual prior-chapter snapshot, not chapter minus one', t => {
  const f = setup(t); begin(f); replan(f);
  const changed = accept(f, '阿禾留下钥匙。', c => ({ upsert: [fact(c, 'key', '阿禾仍持钥匙')], remove: [] }));
  replan(f); accept(f, '阿禾仍保管钥匙。');
  const prefixRevision = f.store.getAcceptedChapter(f.project.id, 2).canonRevision;
  assert.notEqual(prefixRevision, 2);
  begin(f, 3); replan(f); const context = compile(f);
  assert.equal(context.canonRevision, prefixRevision);
  assert.ok(context.text.includes('阿禾仍持钥匙'));
  assert.deepEqual(context.manifest.sceneManifests[0].sourceReads.map(r => r.revisionId), [changed.id]);
});

test('flashback prerequisite edits cannot publish an unreviewed earlier accepted chapter', t => {
  const f = setup(t, { flashback: true }); begin(f); replan(f);
  accept(f, '阿禾留下钥匙。', c => ({ upsert: [fact(c, 'key', '阿禾仍持钥匙')], remove: [] }));
  replan(f); const last = candidate(f, compile(f)); checks(f, last);
  assert.throws(() => commit(f, last), code('REVISION_PREFIX_AFFECTED'));
  assert.deepEqual(f.store.getProject(f.project.id), f.official);
  assert.deepEqual(f.store.getActivePlan(f.project.id), f.officialPlan);
  assert.deepEqual(f.store.listAccepted(f.project.id).map(c => c.candidateId), f.originals.map(c => c.id));
  assert.equal(f.store.getCandidateContext(f.project.id, f.originals[0].id).staleReason, null, 'Failed publication must roll back prefix invalidation too');
  assert.equal(f.store.getJob(f.project.id, f.job.id).completedChapters, 1);
});
