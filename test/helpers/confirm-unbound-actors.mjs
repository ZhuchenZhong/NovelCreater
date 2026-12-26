import assert from 'node:assert/strict';
import { hashText } from '../../dist/core/domain.js';

/** Infrastructure fixtures deliberately leave people unresolved. This uses the
 * real author receipt, grants no cognitive authority, and never invents entities
 * or time. Identity/temporal tests must construct their own specific decisions. */
export function confirmUnboundActors(store, lease) {
  const run = store.getRunSnapshot(lease.projectId, lease.jobId);
  if (run.job.candidateId) return;
  const chapter = run.job.startChapter + run.job.completedChapters;
  const preparation = store.getChapterPreparation(lease.projectId, lease.jobId, chapter);
  if (preparation.ready && run.job.kind !== 'revision') return;
  assert.deepEqual(preparation.missingTimeSceneIds, [], 'The fixture must supply its own time decision.');
  const plan = store.getRunPlan(lease.projectId, lease.jobId), nodes = structuredClone(plan.nodes);
  for (const slot of preparation.identitySlots) {
    const scene = nodes.find(node => node.id === slot.sceneId);
    for (const actor of scene.actors.filter(actor => slot.actorIds.includes(actor.id))) {
      assert.notEqual(actor.identity?.kind, 'entity', 'Do not silently discard an invalid entity binding.');
      actor.identity ??= {kind: 'unbound', reason: 'unresolved'};
    }
  }
  store.setPhase(lease, 'draft');
  const scope = store.beginCanonReadScope(lease, {operation:'replan', chapter, canonRevision:run.canon.revision,
    policyHash:run.project.policyHash, planRevision:plan.revision, seed:[], inputHash:hashText('Explicit unresolved actors in infrastructure fixture')});
  const parent = nodes.find(node => node.kind === 'chapter' && node.chapter === chapter);
  const scenes = nodes.filter(node => node.kind === 'scene' && node.parentId === parent.id);
  assert.equal(scenes.some(scene => scene.requiredAssertions?.length), false, 'Temporal authority needs a specific fixture.');
  const ids = [...new Set(scenes.flatMap(scene => scene.requiredMemoryIds))];
  for (let index = 0; index < ids.length; index += 32) {
    let cursor; let page = 0;
    do {
      const result = store.readCanon(lease, scope.id, {callId:`fixture-required-${index}-${page++}`,entryIds:ids.slice(index,index+32), ...(cursor ? {cursor} : {})});
      cursor = result.nextCursor;
    } while (cursor);
  }
  const draft = {nodes, links:plan.links, expectedRevision:plan.revision, baseCanonRevision:run.canon.revision};
  return run.job.kind === 'revision' ? store.saveRevisionChapterPlan(lease,draft,scope.id) : store.saveTemporalChapterPlan(lease,draft,scope.id);
}
