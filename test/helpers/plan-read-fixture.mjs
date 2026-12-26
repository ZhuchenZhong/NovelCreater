import { hashText } from '../../dist/core/domain.js';

/** Deterministic author read receipt. Callers author identities explicitly; this
 * helper only reads the exact required IDs and entity targets in their draft. */
export function startAuthorPlanRead(store, lease, draft, operation = 'plan') {
  const run = store.getRunSnapshot(lease.projectId, lease.jobId, { acceptedLimit: 0 });
  const chapter = run.job.startChapter + run.job.completedChapters;
  const scope = store.beginCanonReadScope(lease, { operation, chapter, canonRevision: run.canon.revision,
    policyHash: run.project.policyHash, planRevision: draft.expectedRevision, seed: [],
    inputHash: hashText('Deterministic author planning fixture; no model or literary judgement') });
  const scenes = draft.nodes.filter(node => node.kind === 'scene');
  const memories = [...new Set(scenes.flatMap(scene => scene.requiredMemoryIds))];
  const identities = [...new Set(scenes.flatMap(scene => scene.actors.flatMap(actor => actor.identity?.kind === 'entity' ? [actor.identity.target.id] : [])))];
  for (const [kind, ids] of [['memory', memories], ['identity', identities]]) for (let i = 0; i < ids.length; i += 32) {
    let cursor, page = 0;
    do {
      const result = store.readCanon(lease, scope.id, { callId: `${kind}-${i}-${page++}`,
        ...(kind === 'memory' ? { entryIds: ids.slice(i, i + 32) } : { view: 'network', objectIds: ids.slice(i, i + 32) }),
        ...(cursor ? { cursor } : {}) });
      cursor = result.nextCursor;
    } while (cursor);
  }
  return scope;
}
