import assert from 'node:assert/strict';
import { accept, candidate, create, entity, envelope, fixture, read, scope, span, startJob, target } from './network-agent-fixture.mjs';

export const actorFrame = { worldId: 'actor-ferry', axisId: 'morning-bells', coordinateSystem: '正文明确的第几日晨钟锚点，整数不表示整个自然日。' };

// Original continuous Chinese material for identity/access mechanics only. The
// expected observations are external test assertions, never a model quality score.
export const actorMaterial = Object.freeze({
  names: '第一日晨钟，医生沈澄把铜钥匙交给同名邮差沈澄。两人各自在名册上签了一次名。',
  doctor: '从第一日晨钟到第二日晨钟，医生沈澄一直误以为信藏在北仓红匣里；他没有拆过信。',
  courier: '从第一日晨钟到第二日晨钟，邮差沈澄一直知道信上写的是南仓暗格的门闩已坏；他没有把信的内容告诉医生。',
  ambiguous: '第二日晨钟，𠮷砂在墙上写下“沈澄此刻知道西井入口”，却没有注明指的是医生还是邮差。',
  alias: '邮差独自把旧名帖折进内袋，那上面另署着浮槎二字；医生没有见过这张名帖。',
  courierScene: '第二日晨钟，邮差绕过北仓，先去南仓试了试门闩。他没有叫来医生。',
  doctorScene: '第二日晨钟，医生还在北仓红匣前等人开锁。他不知道邮差为什么绕开了这条街。',
  rename: '第三日，邮差在名册上把自己的姓名改为沈行舟，旧名沈澄留在旁注；医生沈澄的那一行没有改动。',
  newcomer: '第四日，学徒阿禾第一次来到渡口。她只记得师父嘱咐过不要碰红匣，还认不出两个穿灰衣的人。',
  retract: '第五日，核对人划去了那条重复录入的邮差索引，注明这是撤销索引，不是声称邮差从未出现。',
  branch: '第三日修订稿里，邮差把署名改为沈渡，医生仍叫沈澄。这个修订尚未发布。',
});

export const actorChapterOne = [actorMaterial.names, actorMaterial.doctor, actorMaterial.courier, actorMaterial.ambiguous, actorMaterial.alias].join('');
export const actorValues = Object.freeze({
  doctor: '信藏在北仓红匣里。',
  courier: '南仓暗格的门闩已坏。',
  ambiguous: '西井入口已经知晓，但这个自由文本持有人不能唯一指认。',
});

function cognition(c, key, holder, layer, value, quote) {
  const evidence = [span(c, quote)];
  return { op: 'assert', key, activate: true, evidence, content: {
    entry: { id: `actor-cognition-${key}`, layer, holder, subject: '信件相关认知', value, evidence },
    nature: 'state', time: { kind: 'ongoing', frame: actorFrame, from: 1, through: 2,
      expression: '原文明示从第一日晨钟持续到第二日晨钟。', evidence },
  } };
}

/** Both people and their stable cognitive holders first exist in this accepted delta. */
export function actorSeedDelta(c) {
  const courier = create(c, 'courier', entity('沈澄', 'person', { aliases: ['浮槎'], description: '邮差，与同名医生独立；浮槎是医生未见过的旧名帖署名。' }), actorMaterial.names);
  courier.evidence.push(span(c, actorMaterial.alias));
  return envelope([
    create(c, 'doctor', entity('沈澄', 'person', { description: '医生，与同名邮差是两个分别签名的人。' }), actorMaterial.names),
    courier,
    create(c, 'observer', entity('𠮷砂'), actorMaterial.ambiguous),
  ], { version: 2, operations: [
    cognition(c, 'doctor', '@network:doctor', 'belief', actorValues.doctor, actorMaterial.doctor),
    cognition(c, 'courier', '@network:courier', 'knowledge', actorValues.courier, actorMaterial.courier),
    // Compatibility datum: a free holder is intentionally not an entity alias.
    // Its time matches the scene, so time filtering cannot mask a holder leak.
    { op: 'assert', key: 'ambiguous', activate: true, evidence: [span(c, actorMaterial.ambiguous)], content: {
      entry: { id: 'actor-cognition-ambiguous', layer: 'knowledge', holder: '沈澄', subject: '未明确归属的旧注记', value: actorValues.ambiguous,
        evidence: [span(c, actorMaterial.ambiguous)] }, nature: 'state',
      time: { kind: 'point', frame: actorFrame, at: 2, expression: '第二日晨钟的墙上注记。', evidence: [span(c, actorMaterial.ambiguous)] },
    } },
  ] });
}

export function findActors(store, projectId, canonRevision) {
  const rows = store.getStoryNetwork(projectId, canonRevision).records;
  return {
    doctor: rows.find(r => r.content.kind === 'entity' && r.content.description.startsWith('医生，')),
    courier: rows.find(r => r.content.kind === 'entity' && r.content.description.startsWith('邮差，')),
    observer: rows.find(r => r.content.kind === 'entity' && r.content.name === '𠮷砂'),
  };
}

export const actorBudget = { maxUnits: 28000, reservedUnits: 4000 };
export const unbound = reason => ({ kind: 'unbound', reason });

/** Eight scenes exist before chapter one has any stable entity IDs. */
export function actorPlanNodes({ sceneTwoSlot = 'courier-slot', missingTime = false, predecessor = false, firstChapter = 1 } = {}) {
  const nodes = [
    { id: 'actor-book', kind: 'book', parentId: null, order: 0, title: '两次签名', intent: '核对独立身份与认知' },
    { id: 'actor-volume', kind: 'volume', parentId: 'actor-book', order: 0, title: '渡口名册', intent: '沿原文核对' },
  ];
  for (let chapter = firstChapter; chapter < firstChapter + 8; chapter++) {
    const slot = chapter === 2 ? sceneTwoSlot : chapter === 4 ? 'newcomer-slot' : 'courier-slot';
    nodes.push(
      { id: `actor-chapter-${chapter}`, kind: 'chapter', parentId: 'actor-volume', order: chapter, chapter, title: `第${chapter}章`, intent: '核对名册', targetCharacters: 1000 },
      { id: `actor-scene-${chapter}`, kind: 'scene', parentId: `actor-chapter-${chapter}`, order: 0, title: '渡口晨钟', intent: '从本人的视角检查线索',
        storyTime: predecessor && chapter === 2 ? 0 : chapter === 1 ? 1 : 2,
        ...(!(missingTime && chapter === 2) ? { timeFrame: actorFrame } : {}),
        actors: chapter === 1
          ? [{ id: 'doctor-slot', desire: '找到信', identity: unbound('new') }, { id: 'courier-slot', desire: '送到信', identity: unbound('new') }]
          : [{ id: slot, desire: '核对自己掌握的线索', identity: unbound(chapter === 4 ? 'new' : 'unresolved') }],
        viewpoint: chapter === 1 ? null : slot, intendedChange: '留下可回查的新观察', requiredMemoryIds: [] },
    );
  }
  return nodes;
}

export function seededActorFixture(t, options = {}) {
  const f = fixture(t, options.chapters ?? 5);
  f.store.cancelJob(f.p.id, f.job.id);
  startJob(f, options.chapters ?? 5, 'required');
  f.initialScope = scope(f, 'plan');
  f.initialPlan = f.store.savePlan(f.lease, { nodes: actorPlanNodes(options),
    links: options.predecessor ? [{ from: 'actor-scene-2', to: 'actor-scene-1', relation: 'causes' }] : [],
    expectedRevision: null, baseCanonRevision: 0 }, f.initialScope.id);
  f.firstContext = f.store.compileChapterContext(f.lease, { budget: actorBudget });
  assert.equal(f.firstContext.ready, true);
  f.first = f.store.saveCandidate(f.lease, { text: actorChapterOne, baseCanonRevision: 0, policyHash: f.p.policyHash, contextId: f.firstContext.id });
  f.firstReviewScope = scope(f);
  accept(f, f.first, actorSeedDelta(f.first), f.firstReviewScope);
  f.actors = findActors(f.store, f.p.id);
  assert.ok(f.actors.doctor && f.actors.courier && f.actors.observer);
  return f;
}

/** The later initial plan may legitimately bind all its scenes to an already read entity. */
export function existingActorFixture(t, chapters = 3) {
  const f = fixture(t, 1);
  f.first = candidate(f, actorChapterOne);
  accept(f, f.first, actorSeedDelta(f.first), scope(f));
  f.actors = findActors(f.store, f.p.id);
  startJob(f, chapters, 'required');
  f.initialScope = scope(f, 'plan');
  const page = read(f, f.initialScope, { objectIds: [f.actors.courier.id] }, 'initial-actor');
  const actual = page.network.items[0].record;
  assert.deepEqual(target(actual), target(f.actors.courier));
  const nodes = actorPlanNodes({ firstChapter: 2 });
  for (const node of nodes) if (node.kind === 'scene') {
    node.actors = [{ id: 'courier-slot', desire: '核对自己掌握的线索', identity: { kind: 'entity', target: target(actual) } }];
    node.viewpoint = 'courier-slot';
  }
  f.initialPlan = f.store.savePlan(f.lease, { nodes, links: [], expectedRevision: null, baseCanonRevision: 1 }, f.initialScope.id);
  return f;
}

export function unscopedLegacyActorFixture(t, { extraActor = false } = {}) {
  const f = fixture(t, 1);
  f.first = candidate(f, actorChapterOne);
  accept(f, f.first, actorSeedDelta(f.first), scope(f));
  f.actors = findActors(f.store, f.p.id);
  startJob(f, 2, 'required');
  const nodes = actorPlanNodes({ firstChapter: 2 });
  for (const node of nodes) if (node.kind === 'scene') for (const actor of node.actors) delete actor.identity;
  if (extraActor) nodes.find(node => node.id === 'actor-scene-2').actors.push({ id: 'unidentified-assistant', desire: '在一旁等候' });
  f.initialPlan = f.store.savePlan(f.lease, { nodes, links: [], expectedRevision: null, baseCanonRevision: 1 });
  return f;
}

export function preparationScope(f) {
  f.store.setPhase(f.lease, 'draft');
  return scope(f, 'replan');
}

export function actorPreparationDraft(f, identities, { completeTime = true } = {}) {
  const run = f.store.getRunSnapshot(f.p.id, f.job.id), plan = f.store.getRunPlan(f.p.id, f.job.id);
  const chapter = run.job.startChapter + run.job.completedChapters;
  const draft = { nodes: structuredClone(plan.nodes), links: structuredClone(plan.links), expectedRevision: plan.revision, baseCanonRevision: run.canon.revision };
  for (const scene of draft.nodes.filter(n => n.kind === 'scene' && n.parentId === `actor-chapter-${chapter}`)) {
    for (const actor of scene.actors) if (identities[actor.id]) actor.identity = structuredClone(identities[actor.id]);
    if (completeTime && !scene.timeFrame) { scene.timeFrame = actorFrame; scene.storyTime = 2; scene.requiredMemoryIds = []; scene.requiredAssertions = []; }
  }
  return draft;
}

export function bindCurrentActor(f, slot = 'courier-slot', actor = f.actors.courier) {
  const s = preparationScope(f), page = read(f, s, { objectIds: [actor.id] }, 'bind-actor');
  const actual = page.network.items[0].record;
  assert.deepEqual(target(actual), target(actor));
  const draft = actorPreparationDraft(f, { [slot]: { kind: 'entity', target: target(actual) } });
  const plan = f.store.saveTemporalChapterPlan(f.lease, draft, s.id);
  return { scope: s, draft, plan, actual };
}

export function compileActorChapter(f) {
  return f.store.compileChapterContext(f.lease, { budget: actorBudget });
}

export function acceptActorChapter(f, text, delta) {
  const context = compileActorChapter(f); assert.equal(context.ready, true);
  const run = f.store.getRunSnapshot(f.p.id, f.job.id);
  const c = f.store.saveCandidate(f.lease, { text, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash, contextId: context.id });
  const proposal = typeof delta === 'function' ? delta(c) : delta ?? envelope(), s = scope(f);
  const old = proposal.network.operations.filter(op => op.op !== 'create').map(op => op.target.id);
  if (old.length) read(f, s, { objectIds: old }, 'review-targets');
  accept(f, c, proposal, s);
  return { c, context, scope: s };
}
