import type { DatabaseSync } from 'node:sqlite';
import { canonAncestors } from '../canon/persistence.js';
import { DomainError } from '../core/domain.js';
import type { ChapterNarrativeContext } from './persistence-types.js';
import type { NarrativePlan } from './types.js';
import type { PlanProtection, PlanProtectionReason } from './future-planning-types.js';

/** Derive authority from the selected official ancestry, never mutable graph caches or all old branches. */
export function planningProtectionForPrefix(db: DatabaseSync, projectId: string, canonRevision: number, sourcePlan: NarrativePlan): PlanProtection[] {
  const protectedNodes = new Map<string, Map<string, PlanProtectionReason>>();
  const query = db.prepare(`SELECT nc.id,nc.payload FROM candidate_contexts cc JOIN narrative_contexts nc ON nc.id=cc.context_id
    WHERE cc.candidate_id=? AND nc.project_id=?`);
  for (const candidateId of canonAncestors(db, projectId, canonRevision)) {
    const row = query.get(candidateId, projectId);
    // Imported/legacy prose may have no plan context. Its written chapter range
    // is separately immutable in the patch validator.
    if (!row) continue;
    const context = JSON.parse(String(row.payload)) as ChapterNarrativeContext;
    if (context.projectId !== projectId || context.id !== row.id || !context.ready)
      throw new DomainError('CORRUPT_DATA', 'The official manuscript context is inconsistent.');
    if (context.planId !== sourcePlan.id) continue;
    const reason = { chapter: context.chapter, candidateId, contextId: context.id };
    for (const scene of context.manifest.sceneManifests) for (const read of scene.planReads) {
      const reasons = protectedNodes.get(read.id) ?? new Map<string, PlanProtectionReason>();
      reasons.set(context.id, reason); protectedNodes.set(read.id, reasons);
    }
  }
  return [...protectedNodes].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([nodeId, reasons]) => ({ nodeId,
    reasons: [...reasons.values()].sort((a, b) => a.chapter - b.chapter || a.contextId.localeCompare(b.contextId)) }));
}
