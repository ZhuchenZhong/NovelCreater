import type { DatabaseSync } from 'node:sqlite';
import type { Project } from '../core/types.js';
import { DomainError } from '../core/domain.js';
import { validateCreationDesignRef, isUpdatedCreationDesignRef } from './design-ref.js';
import { designFromState, loadCreationState, loadCurrentCreativeDesign, loadCreativeDesign as loadLegacyCreativeDesign } from './persistence.js';
import { loadMaterialUpdateDesignEvidence } from './material-update-design.js';
import { loadMaterialApplicationDesignAuthority } from './material-application-adoption.js';
import type { ApprovedCreationDesign, CreationDesignRef } from './types.js';

/** Candidate evidence alone never grants use as a writing design. Published
 * history is readable without a job; a private rewrite needs its exact owner. */
export function loadCreativeDesign(db: DatabaseSync, project: Project, ref: CreationDesignRef, jobId?: string): ApprovedCreationDesign {
  validateCreationDesignRef(ref, 'CREATION_BINDING');
  if (!isUpdatedCreationDesignRef(ref)) return loadLegacyCreativeDesign(db, project, ref);
  loadMaterialApplicationDesignAuthority(db, project, ref, jobId);
  return loadMaterialUpdateDesignEvidence(db, project, ref).design;
}

/** The published plan is the design head. The initial design is a fallback
 * before planning or while a provably unused legacy opening awaits replacement. */
export function currentApprovedDesign(db: DatabaseSync, project: Project): ApprovedCreationDesign | null {
  return loadCurrentCreativeDesign(db, project, (p, ref) => loadCreativeDesign(db, p, ref));
}

/** Shared historical job binding check for archive, intent and planning reads.
 * A null result means legacy writing or an unfinished initial design. */
export function loadBoundCreativeDesign(db: DatabaseSync, project: Project, jobId: string): ApprovedCreationDesign | null {
  const fail = (): never => { throw new DomainError('CREATION_BINDING', 'The job has no exact approved design binding.'); };
  const row = db.prepare('SELECT * FROM creation_jobs WHERE project_id=? AND job_id=?').get(project.id, jobId);
  if (!row || !['legacy', 'required'].includes(String(row.mode)) || (row.design_revision === null) !== (row.design_hash === null)) fail();
  if (row!.mode === 'legacy') {
    if (row!.design_ref !== null || row!.design_revision !== null) fail();
    return null;
  }
  if (row!.design_ref !== null) {
    const ref = JSON.parse(String(row!.design_ref)) as CreationDesignRef;
    validateCreationDesignRef(ref, 'CREATION_BINDING');
    if (isUpdatedCreationDesignRef(ref) ? row!.design_revision !== null : row!.design_revision !== ref.revision || row!.design_hash !== ref.hash) fail();
    return loadCreativeDesign(db, project, ref, jobId);
  }
  if (row!.design_revision === null) return null;
  const state = loadCreationState(db, project, Number(row!.design_revision));
  if (!state || state.hash !== row!.design_hash) fail();
  return designFromState(state!);
}
