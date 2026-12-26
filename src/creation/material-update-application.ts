import type { DatabaseSync } from 'node:sqlite';
import type { Project } from '../core/types.js';
import { DomainError } from '../core/validation.js';
import { hashNarrativeValue as hash, validateNarrativePlan } from '../narrative/planning.js';
import { planningProtectionForPrefix } from '../narrative/future-planning-protection.js';
import type { PlanProtection } from '../narrative/future-planning-types.js';
import type { NarrativePlan } from '../narrative/types.js';
import { buildStoredClosureInventory, buildHistoricalEmptyClosureInventory } from '../book-closure/inventory-source.js';
import type { ClosureInventory } from '../book-closure/inventory-types.js';
import { captureBookReadingManifest } from '../book-closure/reading-source.js';
import type { BookReadingManifest } from '../book-closure/reading-types.js';
import { loadMaterialUpdateDesignEvidence } from './material-update-design.js';
import { loadCreativeDesign } from './design-storage.js';
import { validateCreationDesignRef, isUpdatedCreationDesignRef } from './design-ref.js';
import { currentMaterialUpdateBasis, createMaterialUpdateReadHost } from './material-update-store-host.js';
import { MaterialUpdateTaskPersistence } from './material-update-task-persistence.js';
import { makeMaterialUpdatePlanRequest } from './material-update-plan.js';
import type { MaterialUpdatePlanBasis, MaterialUpdatePlanRequest } from './material-update-plan.js';
import type { CreationMaterialChangeBasis, CreationMaterialChangeSet } from './material-change-types.js';
import type { CreationMaterialUpdateScope } from './material-update-types.js';
import type { ApprovedCreationDesign, CreationDesignRef, UpdatedCreationDesignRef } from './types.js';
import type { MaterialApplicationSourceBinding } from './material-application-types.js';

/** Host source snapshot for impact review and plan preparation. This is neither
 * an adopted assessment nor permission to activate or create a writing job.
 * Complete prose is represented by its existing paged reading manifest; an
 * unwritten project has null, never a fabricated completed reading. */
export interface MaterialUpdateApplicationInput {
  version: 'material-update-application-input-v1';
  projectId: string; taskId: string;
  creationRef: UpdatedCreationDesignRef; parentRef: CreationDesignRef;
  /** Preserve the author's exact request independently of the model's design. */
  intent: string; changeSet: CreationMaterialChangeSet;
  scope: CreationMaterialUpdateScope;
  policyHash: string; restorationGeneration: number;
  sourceBasis: CreationMaterialChangeBasis;
  sourcePlan: NarrativePlan | null;
  design: ApprovedCreationDesign;
  parentDesign: ApprovedCreationDesign;
  reading: BookReadingManifest | null;
  inventory: ClosureInventory;
  planRequest: MaterialUpdatePlanRequest;
  protection: PlanProtection[];
  hash: string;
}
function need(value: unknown, code = 'MATERIAL_UPDATE_APPLICATION_CHANGED'): asserts value {
  if (!value) throw new DomainError(code, 'Material update application requires the exact ready candidate and unchanged official design, manuscript and plan.');
}

/** Called within one Store read transaction, including project/generation reads.
 * Inputs are reopened from durable sources; caller-supplied plan or prefix
 * metadata cannot choose the protected boundary. */
export function prepareStoredMaterialUpdateApplication(db: DatabaseSync, project: Project,
  ref: UpdatedCreationDesignRef, restorationGeneration: number): MaterialUpdateApplicationInput {
  need(db.isTransaction);
  validateCreationDesignRef(ref, 'MATERIAL_UPDATE_APPLICATION_CHANGED');
  need(isUpdatedCreationDesignRef(ref));
  const resolveDesign = (p: Project, value: CreationDesignRef) => loadCreativeDesign(db, p, value);
  const task = new MaterialUpdateTaskPersistence(db, createMaterialUpdateReadHost(db, { resolveDesign })).get(project.id, ref.taskId);
  need(task.status === 'ready', 'MATERIAL_UPDATE_CANDIDATE_NOT_READY');
  need(task.current && task.restorationGeneration === restorationGeneration);
  const evidence = loadMaterialUpdateDesignEvidence(db, project, ref);
  const parentDesign = loadCreativeDesign(db, project, task.input.parent);
  const sourceBasis = currentMaterialUpdateBasis(db, project.id, resolveDesign);
  need(hash(sourceBasis) === hash(task.input.changeSet.basis));
  const row = db.prepare('SELECT p.payload FROM narrative_heads h JOIN narrative_plans p ON p.project_id=h.project_id AND p.revision=h.revision WHERE h.project_id=?').get(project.id);
  const sourcePlan = row ? JSON.parse(String(row.payload)) as NarrativePlan : null;
  if (sourcePlan) {
    validateNarrativePlan(sourcePlan, project.id);
    need(!sourcePlan.creationRef || hash(sourcePlan.creationRef) === hash(task.input.parent));
  }
  need((sourcePlan ? hash(sourcePlan) : null) === sourceBasis.planHash);
  // Existing revision execution replays a fixed published suffix. Preparing a
  // new plan from nothing cannot silently supply a previously missing prefix.
  need(sourcePlan || project.acceptedChapterCount === 0, 'MATERIAL_UPDATE_PLAN_REQUIRED');
  const chapterCount = project.acceptedChapterCount, scope = task.input.scope;
  const chapter = scope.kind === 'rewrite-from' ? scope.chapter : chapterCount + 1;
  need(scope.kind !== 'rewrite-from' || chapter <= Math.max(1, chapterCount), 'MATERIAL_UPDATE_REWRITE_RANGE');
  const prefix = chapter === 1 ? null : db.prepare('SELECT canon_revision FROM accepted WHERE project_id=? AND chapter=?').get(project.id, chapter - 1);
  need(chapter === 1 || prefix);
  const prefixCanonRevision = prefix ? Number(prefix.canon_revision) : 0;
  const protection = sourcePlan ? planningProtectionForPrefix(db, project.id, prefixCanonRevision, sourcePlan) : [];
  const basis: MaterialUpdatePlanBasis = {
    projectId: project.id, taskId: task.id, mode: chapterCount === 0 ? 'empty-book' : scope.kind,
    chapter, canonRevision: project.canonRevision, prefixCanonRevision,
    acceptedChapterCount: chapterCount, restorationGeneration, policyHash: project.policyHash,
  };
  const planRequest = makeMaterialUpdatePlanRequest(basis, evidence.design, sourcePlan, protection);
  const reading = chapterCount ? captureBookReadingManifest(db, project) : null;
  const inventory = buildStoredClosureInventory(db, {
    projectId: project.id, title: project.title, genres: project.genres, brief: project.brief,
  }, evidence.design);
  const body = {
    version: 'material-update-application-input-v1' as const, projectId: project.id, taskId: task.id,
    creationRef: structuredClone(ref), parentRef: structuredClone(task.input.parent), scope: structuredClone(scope),
    intent: task.input.intent, changeSet: structuredClone(task.input.changeSet), parentDesign,
    policyHash: project.policyHash, restorationGeneration, sourceBasis, sourcePlan, design: evidence.design,
    reading, inventory, planRequest, protection,
  };
  return { ...body, hash: hash(body) };
}

/** Reopen an originally empty application without requiring today's book to
 * remain empty or its task to retain execution authority. All candidate work
 * and original materials are replayed; source heads are never advanced here. */
export function reopenEmptyMaterialUpdateApplication(db: DatabaseSync, projectId: string,
  source: MaterialApplicationSourceBinding): MaterialUpdateApplicationInput {
  need(db.isTransaction && source.chapterCount === 0 && source.canonRevision === 0 && source.sourceBasis.projectId === projectId);
  const row = db.prepare('SELECT * FROM projects WHERE id=?').get(projectId);
  const policy = db.prepare('SELECT payload FROM policy_versions WHERE project_id=? AND hash=?').get(projectId, source.policyHash);
  need(row && policy);
  const resolveDesign = (p: Project, ref: CreationDesignRef) => isUpdatedCreationDesignRef(ref)
    ? loadMaterialUpdateDesignEvidence(db, p, ref).design : loadCreativeDesign(db, p, ref);
  const task = new MaterialUpdateTaskPersistence(db, createMaterialUpdateReadHost(db, { historical: true, resolveDesign }))
    .get(projectId, source.candidateRef.taskId);
  need(task.input.inputHash === source.candidateRef.inputHash && hash(task.input.parent) === hash(source.parentRef)
    && hash(task.input.scope) === hash(source.scope) && hash(task.input.changeSet.basis) === hash(source.sourceBasis));
  const project: Project = { ...structuredClone(task.input.effectiveInput.project),
    canonRevision: 0, acceptedChapterCount: 0, policy: JSON.parse(String(policy.payload)), policyHash: source.policyHash };
  need(project.id === projectId);
  const design = loadMaterialUpdateDesignEvidence(db, project, source.candidateRef).design;
  const parentDesign = resolveDesign(project, source.parentRef);
  const storedPlan = source.planRef ? db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(projectId, source.planRef.revision) : null;
  need(!source.planRef || storedPlan);
  const sourcePlan = storedPlan ? JSON.parse(String(storedPlan.payload)) as NarrativePlan : null;
  if (sourcePlan) {
    validateNarrativePlan(sourcePlan, projectId);
    need(hash({ id: sourcePlan.id, revision: sourcePlan.revision, hash: hash(sourcePlan) }) === hash(source.planRef)
      && (!sourcePlan.creationRef || hash(sourcePlan.creationRef) === hash(source.parentRef)));
  }
  const initial = db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=0').get(projectId);
  need(initial && hash(JSON.parse(String(initial.entries))) === hash([]));
  const sourceBasis: CreationMaterialChangeBasis = { projectId, designHash: parentDesign.ref.hash, inputHash: parentDesign.ref.inputHash,
    canonHash: hash({ revision: 0, entries: [] }), manuscriptHash: hash({ version: 'material-update-manuscript-v1', projectId, chapters: [] }),
    planHash: sourcePlan ? hash(sourcePlan) : null };
  need(hash(sourceBasis) === hash(source.sourceBasis));
  const protection: PlanProtection[] = [], planRequest = makeMaterialUpdatePlanRequest({ projectId, taskId: task.id,
    mode: 'empty-book', chapter: 1, canonRevision: 0, prefixCanonRevision: 0, acceptedChapterCount: 0,
    restorationGeneration: source.restorationGeneration, policyHash: source.policyHash }, design, sourcePlan, protection);
  const inventory = buildHistoricalEmptyClosureInventory(db, { projectId, title: project.title, genres: project.genres, brief: project.brief }, design);
  const body = { version: 'material-update-application-input-v1' as const, projectId, taskId: task.id,
    creationRef: structuredClone(source.candidateRef), parentRef: structuredClone(source.parentRef), scope: structuredClone(source.scope),
    intent: task.input.intent, changeSet: structuredClone(task.input.changeSet), parentDesign,
    policyHash: source.policyHash, restorationGeneration: source.restorationGeneration, sourceBasis, sourcePlan, design,
    reading: null, inventory, planRequest, protection };
  need(hash(body) === source.applicationHash);
  return { ...body, hash: hash(body) };
}
