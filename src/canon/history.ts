import type { CanonEntry, SourceSpan } from '../core/types.js';
import type { TemporalInterpretation, TemporalState } from '../temporal/types.js';
import { temporalRelation } from '../temporal/domain.js';
import type { CanonAudience, CanonHistoryBody, CanonHistoryItem, CanonQuery, CanonSkippedEntry } from './types.js';
import type { ActorIdentityMode, ScenePlan } from '../narrative/types.js';
import { sceneHolders } from '../narrative/actor-identity.js';
import { digest, requireCanon, searchCanon, units } from './search.js';

export function assertionEvidence(item: TemporalInterpretation): SourceSpan[] {
  const sources = [...item.evidence, ...item.content.entry.evidence];
  for (const extent of [item.content.time, item.content.about]) if (extent && 'evidence' in extent) sources.push(...extent.evidence);
  return [...new Map(sources.map(span => [JSON.stringify([span.revisionId, span.start, span.end, span.quote]), span])).values()];
}
export function searchHistory(state: TemporalState, active: CanonEntry[], request: CanonQuery): Omit<CanonHistoryBody, 'version' | 'point' | 'sceneId'> {
  const matching = state.assertions.filter(item => (!request.assertionIds || request.assertionIds.includes(item.assertionId)) &&
    (!request.entryIds || request.entryIds.includes(item.content.entry.id)));
  // Search ranking keys are assertion IDs, while public logical entry IDs remain unchanged.
  const byId = new Map(matching.map(item => [item.assertionId, item]));
  const ranked = searchCanon(matching.map(item => ({ ...item.content.entry, id: item.assertionId })), { ...request, entryIds: undefined });
  let outsideCount = 0;
  const items: CanonHistoryItem[] = ranked.flatMap(entry => {
    const interpretation = byId.get(entry.id)!;
    const relation = interpretation.status === 'retracted' ? 'retracted' : request.point ? temporalRelation(interpretation.content.time, request.point) : 'unfiltered';
    if (relation === 'outside') { outsideCount++; return []; }
    return [{ interpretation, relation }];
  });
  const bound = new Set(state.bindings.map(binding => binding.entryId));
  const unannotatedLegacyCount = request.assertionIds ? 0 : searchCanon(active.filter(entry => !bound.has(entry.id)), request).length;
  return { items, unannotatedLegacyCount, outsideCount, unresolvedCount: items.filter(item => ['uncertain', 'incomparable'].includes(item.relation)).length };
}
export function scopedHistory(state: TemporalState, active: CanonEntry[], request: CanonQuery, audience: CanonAudience, scenes: ScenePlan[], identityMode?: ActorIdentityMode) {
  if (audience.kind === 'author') {
    requireCanon(request.sceneId === undefined, 'CANON_AUDIENCE');
    return { found: searchHistory(state, active, request), effective: request };
  }
  requireCanon(request.point === undefined, 'CANON_AUDIENCE');
  const scene = request.sceneId ? scenes.find(item => item.id === request.sceneId) : scenes.length === 1 ? scenes[0] : undefined;
  requireCanon(scene?.timeFrame, 'CANON_AUDIENCE');
  const holders = sceneHolders(scene, identityMode);
  const allowed = (entry: CanonEntry) => entry.holder === undefined || holders.has(entry.holder);
  const effective: CanonQuery = { ...request, sceneId: scene.id, point: { frame: scene.timeFrame, at: scene.storyTime } };
  const found = searchHistory({ ...state, assertions: state.assertions.filter(item => item.status === 'asserted' && allowed(item.content.entry)) }, active.filter(allowed), effective);
  // Unknown or incomparable knowledge may be investigated by an author, but its
  // content is never returned here as information available to a scene's holder.
  return { found: { ...found, items: found.items.filter(item => item.relation === 'match') }, effective };
}
/** Paged declarations share the existing canon call/result budgets and source audit. */
export function historyPage(found: ReturnType<typeof searchHistory>, request: CanonQuery, offset: number): { history: CanonHistoryBody; skipped: CanonSkippedEntry[]; next: number } {
  const history: CanonHistoryBody = { version: 1, point: request.point ?? null, ...(request.sceneId ? { sceneId: request.sceneId } : {}), items: [],
    unannotatedLegacyCount: found.unannotatedLegacyCount, outsideCount: found.outsideCount, unresolvedCount: found.unresolvedCount };
  const skipped: CanonSkippedEntry[] = []; let next = offset;
  for (const item of found.items.slice(offset, offset + (request.limit ?? 8))) {
    if (units({ history: { ...history, items: [item] }, skipped: [] }) > 6800) {
      const identity = `${item.interpretation.assertionId}@${item.interpretation.interpretationVersion}`;
      const hint: CanonSkippedEntry = { id: identity, idPreview: identity.slice(0, 128), idHash: digest(identity), entryUnits: units(item), reason: 'entry-too-large' };
      if (units({ history, skipped: [...skipped, hint] }) > 6800) break;
      skipped.push(hint);
    } else {
      if (units({ history: { ...history, items: [...history.items, item] }, skipped }) > 6800) break;
      history.items.push(item);
    }
    next++;
  }
  requireCanon(next > offset || offset === found.items.length, 'CANON_READ_BUDGET');
  return { history, skipped, next };
}
