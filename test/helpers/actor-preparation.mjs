import assert from 'node:assert/strict';
import { hashText } from '../../dist/core/domain.js';

// Existing mechanism fixtures keep their actor slots. They explicitly decide
// "unbound" in a real author scope; this never resolves names to entity IDs.
export function fixturePlanScope(store, lease, operation = 'plan') {
  store.setPhase(lease, 'draft');
  const run = store.getRunSnapshot(lease.projectId, lease.jobId), plan = store.getRunPlan(lease.projectId, lease.jobId);
  return store.beginCanonReadScope(lease, { operation, chapter: run.job.startChapter + run.job.completedChapters,
    canonRevision: run.canon.revision, policyHash: run.project.policyHash, planRevision: plan?.revision ?? null,
    seed: [], inputHash: hashText(`Explicit fixture actor decision for ${operation}`) });
}

export function saveFixturePlan(store, lease, input) {
  const draft = structuredClone(input);
  for (const node of draft.nodes) if (node.kind === 'scene') for (const actor of node.actors)
    actor.identity ??= { kind: 'unbound', reason: 'new' };
  const scope = fixturePlanScope(store, lease);
  return store.savePlan(lease, draft, scope.id);
}

export function prepareFixtureActors(store, lease, revisionDraft) {
  const run = store.getRunSnapshot(lease.projectId, lease.jobId), chapter = run.job.startChapter + run.job.completedChapters;
  const previous = store.getRunPlan(lease.projectId, lease.jobId), preparation = store.getChapterPreparation(lease.projectId, lease.jobId, chapter);
  if (!revisionDraft && preparation.ready) return previous;
  assert.deepEqual(preparation.missingTimeSceneIds, [], 'This helper cannot invent missing world-time annotations.');
  const scope = fixturePlanScope(store, lease, 'replan');
  const draft = revisionDraft ? structuredClone(revisionDraft) : { nodes: structuredClone(previous.nodes), links: structuredClone(previous.links),
    expectedRevision: previous.revision, baseCanonRevision: run.canon.revision };
  for (const slot of preparation.identitySlots) {
    const scene = draft.nodes.find(n => n.id === slot.sceneId);
    for (const actor of scene.actors) if (slot.actorIds.includes(actor.id)) actor.identity = { kind: 'unbound', reason: 'unresolved' };
  }
  return revisionDraft ? store.saveRevisionChapterPlan(lease, draft, scope.id) : store.saveTemporalChapterPlan(lease, draft, scope.id);
}
