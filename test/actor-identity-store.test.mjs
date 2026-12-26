import assert from 'node:assert/strict';
import test from 'node:test';
import { digest } from '../dist/canon/search.js';
import { hashText } from '../dist/core/domain.js';
import { compileSceneContext } from '../dist/narrative/context.js';
import { contextDependencies, narrativeDependencyId } from '../dist/narrative/planning.js';
import { persistentPlanNodeId } from '../dist/narrative/persistence.js';
import { TemporalPersistence } from '../dist/temporal/persistence.js';
import { accept, amend, envelope, fixture, read, revision, scope, span, startJob, target } from './helpers/network-agent-fixture.mjs';
import { acceptActorChapter, actorBudget, actorFrame, actorMaterial, actorPreparationDraft, actorValues,
  actorPlanNodes, bindCurrentActor, compileActorChapter, existingActorFixture, preparationScope, seededActorFixture, unbound, unscopedLegacyActorFixture } from './helpers/actor-identity-fixture.mjs';

const rejected = fn => assert.throws(fn, error => typeof error?.code === 'string');
const preparation = (f, chapter = f.store.getRunSnapshot(f.p.id, f.job.id).job.startChapter + f.store.getRunSnapshot(f.p.id, f.job.id).job.completedChapters) =>
  f.store.getChapterPreparation(f.p.id, f.job.id, chapter);
const bindings = f => f.db.prepare('SELECT * FROM canon_plan_reads ORDER BY rowid').all();
const save = (f, s, draft) => f.store.saveTemporalChapterPlan(f.lease, draft, s.id);
const actorTarget = (plan, chapter = 2) => plan.nodes.find(n => n.id === `actor-scene-${chapter}`).actors[0].identity;
const entityBinding = record => ({ kind: 'entity', target: target(record) });
const rehashArchive = archive => { const { hash: _hash, ...body } = archive; return JSON.stringify({ ...body, hash: digest(body) }); };

// Invoke the retained historical compiler, not a hand-written version label.
// These fixtures have no selected memory, so their persisted dependency graph
// is unchanged when an attacker replaces only the scene serialization.
function rebuildAsLegacy(f, archive, contextId) {
  const row = archive.rows.narrative_contexts.find(r => r.id === contextId), context = JSON.parse(row.payload);
  const plan = JSON.parse(archive.rows.narrative_plans.find(r => r.revision === context.planRevision).payload);
  const scenes = context.manifest.sceneManifests.map(m => compileSceneContext({ projectId: f.p.id, plan, sceneId: m.sceneId,
    memory: { projectId: f.p.id, canonRevision: context.canonRevision, items: [] },
    temporal: new TemporalPersistence(f.db).load(f.p.id, context.canonRevision), resolveSource: () => undefined,
    contract: `${f.p.title}\n${f.p.brief}\n题材：${f.p.genres.join('、')}`,
    budget: { maxUnits: m.budget.maxUnits, reservedUnits: m.budget.reservedUnits, maxOptionalCandidates: 0 } }));
  assert.ok(scenes.every(s => s.ready && s.manifest.selected.length === 0));
  const text = JSON.parse(context.text); delete text.actorIdentityMode; text.scenes = scenes.map(s => JSON.parse(s.text));
  context.text = JSON.stringify(text); context.manifest.sceneManifests = scenes.map(s => s.manifest);
  context.manifest.textHash = hashText(context.text); context.manifest.budget.usedUnits = [...context.text].length;
  row.payload = JSON.stringify(context); return context;
}

function historicalContextArchive(f, plan) {
  // Construct a historical package directly from an unscoped legacy plan.
  // Positive controls have no identities; negative controls add one solely to
  // the prerequisite. No modern context or v5 receipt is stripped here.
  const scene = compileSceneContext({ projectId: f.p.id, plan, sceneId: 'actor-scene-1',
    memory: { projectId: f.p.id, canonRevision: 0, items: [] }, temporal: new TemporalPersistence(f.db).load(f.p.id, 0),
    resolveSource: () => undefined, contract: `${f.p.title}\n${f.p.brief}\n题材：${f.p.genres.join('、')}`,
    budget: { maxUnits: 20000, reservedUnits: 0, maxOptionalCandidates: 0 } });
  assert.equal(scene.ready, true); assert.deepEqual(scene.manifest.selected, []);
  const archive = JSON.parse(f.store.exportProjectBackup(f.p.id)), contextId = 'historical-actor-context';
  const text = JSON.stringify({ version: 'chapter-context-v1', projectId: f.p.id, chapter: 1, planId: plan.id,
    planRevision: plan.revision, canonRevision: 0, scenes: [JSON.parse(scene.text)] });
  const context = { id: contextId, projectId: f.p.id, jobId: f.job.id, chapter: 1, planId: plan.id, planRevision: plan.revision,
    canonRevision: 0, policyHash: f.p.policyHash, ready: true, text, createdAt: f.now, staleReason: null,
    manifest: { version: 'chapter-context-v1', sceneManifests: [scene.manifest], blockers: [], textHash: hashText(text),
      budget: { ...actorBudget, usedUnits: [...text].length, meterId: 'unicode-code-points-v1', unit: 'unicode-code-points' } } };
  archive.rows.narrative_contexts.push({ id: contextId, project_id: f.p.id, job_id: f.job.id, chapter: 1,
    plan_revision: plan.revision, payload: JSON.stringify(context), stale_reason: null });
  const graphId = `narrative:context:${contextId}`, graph = contextDependencies(scene.manifest, { id: graphId, projectId: f.p.id, kind: 'plan' });
  const remap = new Map(scene.manifest.planReads.map(r => [narrativeDependencyId('plan', r.id, plan.id), persistentPlanNodeId(plan.id, plan.revision, r.id)]));
  const addNode = (id, kind) => { if (!archive.rows.narrative_dependency_nodes.some(r => r.id === id)) archive.rows.narrative_dependency_nodes.push({ project_id: f.p.id, id, kind }); };
  const addEdge = (from_id, to_id) => { if (!archive.rows.narrative_dependency_edges.some(r => r.from_id === from_id && r.to_id === to_id)) archive.rows.narrative_dependency_edges.push({ project_id: f.p.id, from_id, to_id }); };
  for (const n of graph.nodes) addNode(remap.get(n.id) ?? n.id, n.id === graphId ? 'context' : n.kind);
  for (const r of scene.manifest.planReads) {
    const selector = narrativeDependencyId('plan', r.id, plan.id); addNode(selector, 'plan-selector');
    addEdge(selector, persistentPlanNodeId(plan.id, plan.revision, r.id));
  }
  for (const e of graph.edges) addEdge(remap.get(e.from) ?? e.from, remap.get(e.to) ?? e.to);
  return { archive, context };
}

test('a preplanned free actor slot binds the actually read courier after chapter one without importing its homonym or aliases', t => {
  const f = seededActorFixture(t), beforePlan = structuredClone(f.initialPlan), first = f.store.getAcceptedChapter(f.p.id, 1);
  const pending = preparation(f);
  assert.equal(pending.ready, false); assert.deepEqual(pending.identitySceneIds, ['actor-scene-2']);
  assert.deepEqual(pending.identitySlots, [{ sceneId: 'actor-scene-2', actorIds: ['courier-slot'] }]);
  assert.equal(f.actors.doctor.content.name, f.actors.courier.content.name);
  assert.notEqual(f.actors.doctor.id, f.actors.courier.id);
  const result = bindCurrentActor(f);
  assert.equal(result.scope.recipeVersion, 'canon-read-v5');
  assert.deepEqual(actorTarget(result.plan), entityBinding(f.actors.courier));
  assert.equal(preparation(f).ready, true);
  const context = compileActorChapter(f); assert.equal(context.ready, true);
  assert.ok(context.text.includes(actorValues.courier));
  for (const secret of [actorValues.doctor, actorValues.ambiguous, '浮槎']) assert.equal(context.text.includes(secret), false, secret);
  assert.deepEqual(f.store.getPlan(f.p.id, beforePlan.revision), beforePlan);
  assert.deepEqual(f.store.getNarrativeContext(f.p.id, f.firstContext.id), f.firstContext);
  assert.deepEqual(f.store.getAcceptedChapter(f.p.id, 1), first);
  for (const old of beforePlan.nodes.filter(n => n.id !== 'actor-scene-2')) assert.deepEqual(result.plan.nodes.find(n => n.id === old.id), old);
  const sceneScope = scope(f, 'draft', { contextId: context.id });
  const history = f.store.readCanon(f.lease, sceneScope.id, { callId: 'courier-history', view: 'history', sceneId: 'actor-scene-2' });
  assert.deepEqual(history.history.items.map(i => i.interpretation.content.entry.holder), [f.actors.courier.id]);
  assert.ok(JSON.stringify(history).includes(actorValues.courier));
  assert.equal(JSON.stringify(history).includes(actorValues.doctor), false);
  assert.equal(JSON.stringify(history).includes(actorValues.ambiguous), false);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.p.id));
});

test('knowing an existing target or an alias does not authorize binding, and rejected intent edits do not mutate the plan', t => {
  const f = seededActorFixture(t), s = preparationScope(f);
  const good = actorPreparationDraft(f, { 'courier-slot': entityBinding(f.actors.courier) });
  const before = { plan: f.store.getActivePlan(f.p.id), bindings: bindings(f) };
  rejected(() => save(f, s, good));
  const actual = read(f, s, { query: '浮槎' }, 'read-actual-courier');
  assert.deepEqual(actual.network.items.map(item => target(item.record)), [target(f.actors.courier)]);
  for (const mutate of [
    d => { d.nodes.find(n => n.id === 'actor-scene-2').actors[0].desire = '擅自变更欲望'; },
    d => { d.nodes.find(n => n.id === 'actor-scene-2').viewpoint = null; },
    d => { d.nodes.find(n => n.id === 'actor-scene-1').actors[0].identity = entityBinding(f.actors.courier); },
    d => { d.nodes.find(n => n.id === 'actor-scene-3').actors[0].identity = entityBinding(f.actors.courier); },
  ]) {
    const bad = structuredClone(good); mutate(bad); rejected(() => save(f, s, bad));
    assert.deepEqual({ plan: f.store.getActivePlan(f.p.id), bindings: bindings(f) }, before);
  }
  save(f, s, good); assert.equal(preparation(f).ready, true);
});

test('explicit unresolved actors can continue but a same-name legacy holder remains inaccessible at the matching story time', t => {
  const f = seededActorFixture(t, { sceneTwoSlot: '沈澄' }), s = preparationScope(f);
  const draft = actorPreparationDraft(f, { 沈澄: unbound('unresolved') });
  save(f, s, draft);
  assert.equal(preparation(f).ready, true);
  const context = compileActorChapter(f); assert.equal(context.ready, true);
  for (const value of Object.values(actorValues)) assert.equal(context.text.includes(value), false, value);
  const sceneScope = scope(f, 'draft', { contextId: context.id });
  const history = f.store.readCanon(f.lease, sceneScope.id, { callId: 'unbound-history', view: 'history', sceneId: 'actor-scene-2' });
  assert.deepEqual(history.history.items, []);
  const count = f.store.countTemporalPlanRecoveryAttempts(f.p.id, f.job.id, 2);
  assert.equal(count, 1);
  assert.equal(compileActorChapter(f).ready, true); assert.equal(preparation(f).ready, true);
  assert.equal(f.store.countTemporalPlanRecoveryAttempts(f.p.id, f.job.id, 2), count);
  acceptActorChapter(f, actorMaterial.courierScene);
  assert.equal(preparation(f, 3).ready, false, 'a receipt for chapter two cannot confirm the future chapter three actor');
});

test('missing time and identity are prepared together using one scope and a newly introduced actor still needs no existing entity', t => {
  const f = seededActorFixture(t, { missingTime: true, sceneTwoSlot: 'newcomer-slot' });
  const pending = preparation(f); assert.deepEqual(pending.identitySceneIds, ['actor-scene-2']);
  assert.deepEqual(pending.missingTimeSceneIds, ['actor-scene-2']);
  const s = preparationScope(f), draft = actorPreparationDraft(f, { 'newcomer-slot': unbound('new') });
  save(f, s, draft);
  assert.equal(preparation(f).ready, true);
  assert.equal(f.store.countTemporalPlanRecoveryAttempts(f.p.id, f.job.id, 2), 1);
  const context = compileActorChapter(f); assert.equal(context.ready, true);
  const scene = JSON.parse(context.text).scenes[0]; assert.deepEqual(scene.point, { frame: actorFrame, at: 2 });
  assert.equal(scene.declarations.length, 0);
  assert.deepEqual(f.store.getCanonReadManifest(f.p.id, s.id).networkRecords, []);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.p.id));
});

test('a permanent identity survives an accepted rename while its original exact read target stays frozen', t => {
  const f = existingActorFixture(t), old = entityBinding(f.actors.courier), originalPlan = structuredClone(f.initialPlan);
  assert.equal(preparation(f).ready, true);
  const changed = acceptActorChapter(f, actorMaterial.rename, c => envelope([
    amend(c, f.actors.courier, { ...f.actors.courier.content, name: '沈行舟', aliases: ['沈澄', '浮槎'] }),
  ]));
  const latest = f.store.getStoryNetwork(f.p.id).records.find(r => r.id === f.actors.courier.id);
  assert.equal(latest.version, 2); assert.equal(latest.content.name, '沈行舟');
  assert.equal(preparation(f, 3).ready, true);
  assert.deepEqual(f.store.getActivePlan(f.p.id), originalPlan);
  assert.deepEqual(actorTarget(f.store.getActivePlan(f.p.id), 3), old);
  assert.equal(f.store.countTemporalPlanRecoveryAttempts(f.p.id, f.job.id, 3), 0);
  const third = compileActorChapter(f); assert.equal(third.ready, true);
  assert.ok(third.text.includes(actorValues.courier)); assert.equal(third.text.includes(actorValues.doctor), false);
  assert.equal(third.text.includes('沈行舟'), false, 'new entity properties are not implicitly appended to a past-time writer package');
  assert.equal(third.text.includes('浮槎'), false);
  assert.deepEqual(f.store.getCandidateContext(f.p.id, changed.c.id), changed.context);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.p.id));
});

test('a withdrawn entity cannot authorize its still-present temporal cognition; explicit unbound recovery can continue', t => {
  const f = existingActorFixture(t);
  acceptActorChapter(f, actorMaterial.retract, c => envelope([{ op: 'retract', target: target(f.actors.courier), reason: '原文明示撤销这条索引。', evidence: [span(c)] }]));
  assert.equal(f.store.getStoryNetwork(f.p.id).records.find(r => r.id === f.actors.courier.id).status, 'retracted');
  const pending = preparation(f, 3); assert.equal(pending.ready, false); assert.deepEqual(pending.identitySceneIds, ['actor-scene-3']);
  const s = preparationScope(f), draft = actorPreparationDraft(f, { 'courier-slot': unbound('unresolved') });
  save(f, s, draft); assert.equal(preparation(f, 3).ready, true);
  const context = compileActorChapter(f); assert.equal(context.ready, true);
  assert.equal(context.text.includes(actorValues.courier), false);
  assert.equal(context.text.includes(actorValues.doctor), false);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.p.id));
});

test('identity preparation cannot rewrite an unwritten predecessor already read by the accepted chapter', t => {
  const f = seededActorFixture(t, { predecessor: true });
  assert.ok(f.firstContext.manifest.sceneManifests[0].planReads.some(r => r.id === 'actor-scene-2'));
  const s = preparationScope(f); read(f, s, { objectIds: [f.actors.courier.id] });
  const draft = actorPreparationDraft(f, { 'courier-slot': entityBinding(f.actors.courier) });
  const before = { plan: f.store.getActivePlan(f.p.id), accepted: f.store.listAccepted(f.p.id), bindings: bindings(f) };
  rejected(() => save(f, s, draft));
  assert.deepEqual({ plan: f.store.getActivePlan(f.p.id), accepted: f.store.listAccepted(f.p.id), bindings: bindings(f) }, before);
  assert.deepEqual(f.store.getNarrativeContext(f.p.id, f.firstContext.id), f.firstContext);
});

test('private revision binds against its real prefix, cannot borrow an official later version, and cancellation preserves the official identity', t => {
  const f = existingActorFixture(t, 2);
  acceptActorChapter(f, actorMaterial.rename, c => envelope([amend(c, f.actors.courier, { ...f.actors.courier.content, name: '沈行舟' })]));
  acceptActorChapter(f, actorMaterial.courierScene);
  const official = f.store.getStoryNetwork(f.p.id).records.find(r => r.id === f.actors.courier.id), officialPlan = f.store.getActivePlan(f.p.id);
  const work = revision(f, 2), s = preparationScope(work);
  const actual = read(work, s, { objectIds: [f.actors.courier.id] }).network.items[0].record;
  assert.equal(actual.version, 1); assert.equal(actual.content.name, '沈澄'); assert.equal(official.version, 2);
  const wrong = actorPreparationDraft(work, { 'courier-slot': entityBinding(official) });
  rejected(() => work.store.saveRevisionChapterPlan(work.lease, wrong, s.id));
  const correct = actorPreparationDraft(work, { 'courier-slot': entityBinding(actual) });
  work.store.saveRevisionChapterPlan(work.lease, correct, s.id);
  const privateWrite = acceptActorChapter(work, actorMaterial.branch, c => envelope([amend(c, actual, { ...actual.content, name: '沈渡' })]));
  assert.equal(f.store.getStoryNetwork(f.p.id).records.find(r => r.id === official.id).content.name, '沈行舟');
  assert.equal(preparation(work, 3).ready, true, 'the inherited v1 binding is still an ancestor of the private v2 identity');
  f.store.cancelJob(f.p.id, work.job.id);
  assert.deepEqual(f.store.getActivePlan(f.p.id), officialPlan);
  assert.equal(f.store.getStoryNetwork(f.p.id).records.find(r => r.id === official.id).candidateId, official.candidateId);
  const retry = revision(f, 2), retryScope = preparationScope(retry);
  assert.deepEqual(read(retry, retryScope, { query: '沈渡' }).network.items, []);
  rejected(() => retry.store.readCanonSource(retry.lease, retryScope.id, { callId: 'cancelled-identity-proof', revisionId: privateWrite.c.id, start: 0, limit: 8 }));
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.p.id));
});

test('backup replay retains actor decisions and rejects a rehashed archive with the binding read removed', t => {
  const f = seededActorFixture(t), binding = bindCurrentActor(f), context = compileActorChapter(f);
  f.store.pauseJob(f.p.id, f.job.id);
  const encoded = f.store.exportProjectBackup(f.p.id), archive = JSON.parse(encoded);
  f.store.inspectProjectBackup(encoded);
  const restored = f.open('actor-restored.sqlite'); restored.restoreProjectBackup(encoded, { mode: 'import' });
  assert.deepEqual(restored.getPlan(f.p.id, binding.plan.revision), binding.plan);
  assert.deepEqual(restored.getNarrativeContext(f.p.id, context.id), context);
  assert.equal(restored.getChapterPreparation(f.p.id, f.job.id, 2).ready, true);
  assert.equal(restored.countTemporalPlanRecoveryAttempts(f.p.id, f.job.id, 2), 1);
  const bad = structuredClone(archive);
  const removed = bad.rows.canon_reads.filter(r => r.scope_id === binding.scope.id); assert.ok(removed.length > 0);
  bad.rows.canon_reads = bad.rows.canon_reads.filter(r => r.scope_id !== binding.scope.id);
  assert.throws(() => restored.inspectProjectBackup(rehashArchive(bad)), error => error?.code === 'INVALID_BACKUP');
  assert.deepEqual(restored.getPlan(f.p.id, binding.plan.revision), binding.plan);
});

test('a no-scope legacy save cannot introduce an unread stable actor identity', t => {
  const f = unscopedLegacyActorFixture(t), before = f.store.getActivePlan(f.p.id);
  const forged = actorPreparationDraft(f, { 'courier-slot': entityBinding(f.actors.courier) });
  rejected(() => f.store.savePlan(f.lease, forged));
  assert.deepEqual(f.store.getActivePlan(f.p.id), before);
  assert.equal(preparation(f).ready, false);
  const explicit = actorPreparationDraft(f, { 'courier-slot': unbound('unresolved') });
  f.store.savePlan(f.lease, explicit);
  assert.equal(preparation(f).ready, false, 'an unscoped declaration is not the v5 current-chapter author receipt');
});

test('rehashing a legacy unscoped archive cannot manufacture a stable identity read that never happened', t => {
  const f = unscopedLegacyActorFixture(t), encoded = f.store.exportProjectBackup(f.p.id);
  f.store.inspectProjectBackup(encoded);
  const bad = JSON.parse(encoded), row = bad.rows.narrative_plans.find(r => r.revision === f.initialPlan.revision);
  const plan = JSON.parse(row.payload), scene = plan.nodes.find(n => n.id === 'actor-scene-2');
  scene.actors[0].identity = entityBinding(f.actors.courier); row.payload = JSON.stringify(plan);
  assert.throws(() => f.store.inspectProjectBackup(rehashArchive(bad)), error => error?.code === 'INVALID_BACKUP');
  assert.deepEqual(f.store.getActivePlan(f.p.id), f.initialPlan);
});

test('a forged no-scope origin cannot be laundered through a later scoped replan as an unchanged inherited binding', t => {
  const f = unscopedLegacyActorFixture(t, { extraActor: true }), s = preparationScope(f);
  const draft = actorPreparationDraft(f, { 'courier-slot': unbound('unresolved'), 'unidentified-assistant': unbound('new') });
  const prepared = save(f, s, draft);
  assert.equal(preparation(f).ready, true);
  assert.deepEqual(f.store.getCanonReadManifest(f.p.id, s.id).networkRecords, []);
  const encoded = f.store.exportProjectBackup(f.p.id); f.store.inspectProjectBackup(encoded);
  const bad = JSON.parse(encoded);
  for (const row of bad.rows.narrative_plans.filter(r => [f.initialPlan.revision, prepared.revision].includes(r.revision))) {
    const plan = JSON.parse(row.payload);
    plan.nodes.find(n => n.id === 'actor-scene-2').actors.find(a => a.id === 'courier-slot').identity = entityBinding(f.actors.courier);
    row.payload = JSON.stringify(plan);
  }
  // The other actor still needs preparation, so this is a valid-looking replan
  // with an unchanged inherited entity target. Only origin-read proof rejects it.
  assert.throws(() => f.store.inspectProjectBackup(rehashArchive(bad)), error => error?.code === 'INVALID_BACKUP');
  assert.deepEqual(f.store.getActivePlan(f.p.id), prepared);
});

test('identity preparation of a non-temporal book does not invent a clock and its v3 contexts survive backup replay', t => {
  const f = fixture(t, 2); f.store.cancelJob(f.p.id, f.job.id); startJob(f, 2, 'required');
  const nodes = actorPlanNodes();
  for (const node of nodes) if (node.kind === 'scene') {
    delete node.timeFrame;
    node.actors = [{ id: 'apprentice-slot', desire: '找回自己的伞', identity: unbound('new') }]; node.viewpoint = 'apprentice-slot';
  }
  const initial = scope(f, 'plan');
  f.store.savePlan(f.lease, { nodes, links: [], expectedRevision: null, baseCanonRevision: 0 }, initial.id);
  assert.deepEqual(preparation(f).missingTimeSceneIds, []);
  const firstContext = compileActorChapter(f); assert.equal(firstContext.ready, true);
  const firstScene = JSON.parse(firstContext.text).scenes[0];
  assert.equal(firstScene.version, 'scene-context-v3'); assert.equal(Object.hasOwn(firstScene, 'point'), false);
  const c = f.store.saveCandidate(f.lease, { text: '雨停以后，阿禾把红伞放在门边。', baseCanonRevision: 0, policyHash: f.p.policyHash, contextId: firstContext.id });
  accept(f, c, envelope([], { upsert: [{ id: 'red-umbrella-place', layer: 'fact', subject: '红伞', value: '放在门边', evidence: [span(c)] }], remove: [] }), scope(f));
  assert.deepEqual(preparation(f).missingTimeSceneIds, []); assert.equal(preparation(f).ready, false);
  const s = preparationScope(f), draft = actorPreparationDraft(f, { 'apprentice-slot': unbound('unresolved') }, { completeTime: false });
  save(f, s, draft);
  const secondContext = compileActorChapter(f); assert.equal(secondContext.ready, true);
  const secondScene = JSON.parse(secondContext.text).scenes[0];
  assert.equal(secondScene.version, 'scene-context-v3'); assert.equal(Object.hasOwn(secondScene, 'point'), false);
  assert.equal(f.store.getActivePlan(f.p.id).nodes.some(n => n.kind === 'scene' && n.timeFrame), false);
  const encoded = f.store.exportProjectBackup(f.p.id); f.store.inspectProjectBackup(encoded);
  const restored = f.open('actor-no-clock.sqlite'); restored.restoreProjectBackup(encoded, { mode: 'import' });
  assert.deepEqual(restored.getNarrativeContext(f.p.id, firstContext.id), firstContext);
  assert.deepEqual(restored.getNarrativeContext(f.p.id, secondContext.id), secondContext);
});

test('backup rejects a v5 actor context downgraded through the historical compiler even with rebuilt text and hashes', t => {
  const f = seededActorFixture(t), encoded = f.store.exportProjectBackup(f.p.id);
  f.store.inspectProjectBackup(encoded);
  const bad = JSON.parse(encoded), downgraded = rebuildAsLegacy(f, bad, f.firstContext.id);
  const scene = JSON.parse(downgraded.text).scenes[0];
  assert.equal(scene.version, 'scene-context-v2');
  assert.ok(downgraded.text.includes('"identity":{"kind":"unbound"'), 'the historical compiler really reintroduces author metadata');
  assert.equal(Object.hasOwn(JSON.parse(downgraded.text), 'actorIdentityMode'), false);
  assert.throws(() => f.store.inspectProjectBackup(rehashArchive(bad)), e => e?.code === 'INVALID_BACKUP');
  assert.deepEqual(f.store.getNarrativeContext(f.p.id, f.firstContext.id), f.firstContext);
});

test('backup downgrade cannot expose the exact entity binding read receipt in a writer context', t => {
  const f = existingActorFixture(t), context = f.store.compileChapterContext(f.lease, { budget: { ...actorBudget, maxOptionalCandidates: 0 } });
  assert.equal(context.ready, true); assert.equal(context.text.includes('"identity"'), false);
  const encoded = f.store.exportProjectBackup(f.p.id); f.store.inspectProjectBackup(encoded);
  const bad = JSON.parse(encoded), downgraded = rebuildAsLegacy(f, bad, context.id);
  assert.ok(downgraded.text.includes(JSON.stringify(entityBinding(f.actors.courier))));
  assert.throws(() => f.store.inspectProjectBackup(rehashArchive(bad)), e => e?.code === 'INVALID_BACKUP');
});

for (const temporal of [false, true]) {
  const version = temporal ? 'scene-context-v2' : 'scene-context-v1';
  test(`genuine historical ${version} without actor identities still imports and preserves its bytes`, t => {
    const f = fixture(t), nodes = actorPlanNodes({ predecessor: true });
    for (const n of nodes) if (n.kind === 'scene') {
      for (const actor of n.actors) delete actor.identity;
      if (!temporal) delete n.timeFrame;
    }
    const plan = f.store.savePlan(f.lease, { nodes, links: [{ from: 'actor-scene-2', to: 'actor-scene-1', relation: 'causes' }], expectedRevision: null, baseCanonRevision: 0 });
    const { archive, context } = historicalContextArchive(f, plan);
    assert.equal(context.manifest.sceneManifests[0].version, version);
    assert.equal(context.text.includes('"identity"'), false);
    const encoded = rehashArchive(archive); f.store.inspectProjectBackup(encoded);
    const restored = f.open(`historical-${version}.sqlite`); restored.restoreProjectBackup(encoded, { mode: 'import' });
    assert.deepEqual(restored.getNarrativeContext(f.p.id, context.id), context);
  });

  test(`historical ${version} cannot expose identity metadata carried only by a prerequisite scene`, t => {
    const f = fixture(t), nodes = actorPlanNodes({ predecessor: true });
    for (const n of nodes) if (n.kind === 'scene') {
      for (const actor of n.actors) delete actor.identity;
      if (!temporal) delete n.timeFrame;
    }
    // An unscoped plan can hold an explicit unresolved author declaration, but
    // no old compiler recipe may copy it to a writer through a causal link.
    nodes.find(n => n.id === 'actor-scene-2').actors[0].identity = unbound('unresolved');
    const plan = f.store.savePlan(f.lease, { nodes, links: [{ from: 'actor-scene-2', to: 'actor-scene-1', relation: 'causes' }], expectedRevision: null, baseCanonRevision: 0 });
    const { archive, context } = historicalContextArchive(f, plan);
    assert.equal(context.manifest.sceneManifests[0].version, version);
    assert.ok(context.manifest.sceneManifests[0].planReads.some(r => r.id === 'actor-scene-2'));
    assert.ok(context.text.includes('"identity":{"kind":"unbound","reason":"unresolved"}'));
    assert.throws(() => f.store.inspectProjectBackup(rehashArchive(archive)), e => e?.code === 'INVALID_BACKUP');
  });
}

test('an unscoped save may inherit an already proven stable binding without a redundant identity read', t => {
  const f = existingActorFixture(t), current = f.store.getActivePlan(f.p.id);
  const draft = { nodes: structuredClone(current.nodes), links: structuredClone(current.links), expectedRevision: current.revision, baseCanonRevision: 1 };
  draft.nodes.find(n => n.id === 'actor-scene-2').intent = '延续已经确认的邮差视角核对线索';
  const saved = f.store.savePlan(f.lease, draft);
  assert.deepEqual(actorTarget(saved), entityBinding(f.actors.courier));
  assert.equal(preparation(f).ready, true);
  const context = compileActorChapter(f); assert.equal(context.ready, true);
  assert.ok(context.text.includes(actorValues.courier)); assert.equal(context.text.includes(actorValues.doctor), false);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.p.id));
});
