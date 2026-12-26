import type { DatabaseSync } from 'node:sqlite';
import type { Project } from '../core/types.js';
import { DomainError } from '../core/validation.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { validateCreationDesignRef, isUpdatedCreationDesignRef } from './design-ref.js';
import { loadCreativeDesign } from './persistence.js';
import { createMaterialUpdateReadHost } from './material-update-store-host.js';
import { MaterialUpdateTaskPersistence } from './material-update-task-persistence.js';
import { compileMaterialUpdateIntakeResult } from './material-update-intake.js';
import type { MaterialUpdateIntakeInput, MaterialUpdateIntakeResult } from './material-update-intake-types.js';
import type { MaterialUpdateAdoptedWork } from './material-update-task-types.js';
import type { ApprovedCreationDesign, CreationDesignRef, MaterialConstraintConflict, UpdatedCreationDesignRef } from './types.js';

export interface MaterialUpdateDesignEvidence {
  design: ApprovedCreationDesign;
  intake: {
    version: 'material-update-intake-history-v1'; taskId: string; inputHash: string;
    results: MaterialUpdateIntakeResult[]; conflicts: MaterialConstraintConflict[];
  };
}
export interface MaterialUpdateIntakeEvidence {
  results: MaterialUpdateIntakeResult[];
  conflicts: MaterialConstraintConflict[];
}
function need(value: unknown): asserts value {
  if (!value) throw new DomainError('MATERIAL_UPDATE_DESIGN_BINDING', 'The updated design lacks its exact complete candidate and source evidence.');
}

/** An unfinished candidate still has adopted source evidence and author
 * decisions. This read never creates the next work item or a ready candidate. */
export function loadMaterialUpdateIntakeEvidence(db: DatabaseSync, project: Project, taskId: string): MaterialUpdateIntakeEvidence {
  need(db.isTransaction);
  const host = createMaterialUpdateReadHost(db, { historical: true, resolveDesign: (p, ref) =>
    isUpdatedCreationDesignRef(ref) ? loadMaterialUpdateDesignEvidence(db, p, ref).design : loadCreativeDesign(db, p, ref) });
  const persistence = new MaterialUpdateTaskPersistence(db, host), task = persistence.get(project.id, taskId);
  const prior = persistence.history(project.id, taskId).filter(work => work.kind === 'control' || work.result !== null) as MaterialUpdateAdoptedWork[];
  const source = host.sourceEvidence(task, prior);
  const results = prior.flatMap(work => work.kind === 'model' && work.scope.phase === 'intake'
    ? [compileMaterialUpdateIntakeResult(work.scope.input as MaterialUpdateIntakeInput, work.result.submission, task.input)] : []);
  need(hash(results.map(result => result.guide)) === hash(source.guides));
  return structuredClone({ results, conflicts: source.conflicts });
}

/** Read-only candidate evidence, not activation authority. Call in a read
 * transaction. Every request/raw output/delivery/bill is reopened by history();
 * neither a ready flag nor a matching user-supplied hash is sufficient.
 * Memoization is scoped to this read only, never across changing databases. */
export function loadMaterialUpdateDesignEvidence(db: DatabaseSync, project: Project,
  ref: UpdatedCreationDesignRef): MaterialUpdateDesignEvidence {
  need(db.isTransaction);
  const visiting = new Set<string>(), memo = new Map<string, MaterialUpdateDesignEvidence>();
  const parents = new Map<string, ApprovedCreationDesign>();
  const resolve = (p: Project, value: CreationDesignRef): ApprovedCreationDesign => {
    validateCreationDesignRef(value, 'MATERIAL_UPDATE_DESIGN_BINDING');
    need(p.id === project.id);
    if (isUpdatedCreationDesignRef(value)) return read(value).design;
    // Candidate history asks for the same parent at each step. Reopen its full
    // evidence once in this synchronous read, keyed by the entire project
    // context and reference; a later call always verifies storage again.
    const key = hash({ project: p, ref: value });
    let parent = parents.get(key);
    if (!parent) { parent = loadCreativeDesign(db, p, value); parents.set(key, parent); }
    return structuredClone(parent);
  };
  const read = (value: UpdatedCreationDesignRef): MaterialUpdateDesignEvidence => {
    validateCreationDesignRef(value, 'MATERIAL_UPDATE_DESIGN_BINDING');
    need(isUpdatedCreationDesignRef(value));
    const key = hash({ projectId: project.id, ref: value });
    const cached = memo.get(key); if (cached) return cached;
    need(!visiting.has(key)); visiting.add(key);
    try {
      const host = createMaterialUpdateReadHost(db, { historical: true, resolveDesign: resolve });
      const persistence = new MaterialUpdateTaskPersistence(db, host);
      const task = persistence.get(project.id, value.taskId);
      need(task.input.inputHash === value.inputHash);
      const history = persistence.history(project.id, value.taskId);
      need(history.every(work => work.kind === 'control' || work.result !== null));
      const prior = history as MaterialUpdateAdoptedWork[];
      const source = host.sourceEvidence(task, prior), candidate = source.candidate;
      need(candidate && candidate.hash === value.hash && candidate.inputHash === value.inputHash);
      const results = prior.flatMap(work => work.kind === 'model' && work.scope.phase === 'intake'
        ? [compileMaterialUpdateIntakeResult(work.scope.input as MaterialUpdateIntakeInput, work.result.submission, task.input)] : []);
      need(hash(results.map(result => result.guide)) === hash(source.guides));
      const result: MaterialUpdateDesignEvidence = {
        design: { ref: structuredClone(value), input: structuredClone(task.input.effectiveInput),
          materials: structuredClone(candidate.materials), review: structuredClone(candidate.review.content) },
        intake: { version: 'material-update-intake-history-v1', taskId: task.id, inputHash: task.input.inputHash,
          results, conflicts: source.conflicts },
      };
      memo.set(key, result); return result;
    } finally { visiting.delete(key); }
  };
  return structuredClone(read(ref));
}
