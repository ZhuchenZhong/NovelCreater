import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/validation.js';
import type { Project, CanonSnapshot } from '../core/types.js';
import { materialApplicationUsage } from './material-application-usage.js';
import { BillingPersistence } from '../billing/persistence.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { storedMaterialVersion, storedMaterialText, storedDocumentExtraction } from '../materials/persistence.js';
import { planMaterialReads } from '../materials/read-plan.js';
import { materialQueryResult } from '../materials/query.js';
import type { MaterialVersion } from '../materials/types.js';
import { creationInputFromMaterialVersions } from './intake.js';
import { loadCurrentCreativeDesign, loadCreativeDesign } from './persistence.js';
import { compileCreationMaterialChangeSet } from './material-change-domain.js';
import type { CreationMaterialChange, CreationMaterialChangeBasis } from './material-change-types.js';
import { compileCreationMaterialUpdateInput, validateCreationMaterialUpdateInput } from './material-update-domain.js';
import type { CreationMaterialUpdateInput, CreationMaterialUpdateScope } from './material-update-types.js';
import { MaterialUpdateWorkflow } from './material-update-workflow.js';
import type { MaterialUpdateTaskHost } from './material-update-task-types.js';
import { createCreationMaterialUpdateBillingSnapshot } from './material-update-billing.js';
import { inspectMaterialUpdateDelivery, validateStoredMaterialUpdateDelivery } from './material-update-admission.js';
import type { ApprovedCreationDesign, CreationDesignRef } from './types.js';

interface MaterialUpdateReadOptions {
  resolveDesign?(project: Project, ref: CreationDesignRef): ApprovedCreationDesign;
  /** Historical evidence must not recurse through the current project head. */
  historical?: boolean;
}

const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const need = (value: unknown, code = 'MATERIAL_UPDATE_SOURCE_CHANGED'): void => {
  if (!value) throw new DomainError(code, 'The stored material update source or accounting proof does not match.');
};
function project(db: DatabaseSync, projectId: string): Project {
  const row = db.prepare('SELECT * FROM projects WHERE id=?').get(projectId);
  if (!row) throw new DomainError('PROJECT_NOT_FOUND', 'The novel project does not exist.');
  return { id: projectId, title: String(row.title), genres: parse(row.genres), brief: String(row.brief),
    canonRevision: Number(row.canon_revision), acceptedChapterCount: Number(row.chapter_count),
    policy: parse(row.policy), policyHash: String(row.policy_hash) };
}
function document(db: DatabaseSync, version: MaterialVersion) {
  return version.extraction.recipe !== 'text-lf-bom-v1' && version.extraction.status === 'ready'
    ? storedDocumentExtraction(db, version.projectId, version.extraction.artifactHash).artifact : undefined;
}
function effectiveInput(db: DatabaseSync, input: Pick<CreationMaterialUpdateInput, 'parent' | 'changeSet'>,
  resolveDesign: (p: Project, ref: CreationDesignRef) => ApprovedCreationDesign = (p, ref) => loadCreativeDesign(db, p, ref)) {
  const parent = resolveDesign(project(db, input.changeSet.basis.projectId), input.parent);
  return creationInputFromMaterialVersions(parent.input.project,
    input.changeSet.sources.map(ref => storedMaterialVersion(db, parent.input.project.id, ref)),
    version => planMaterialReads(version, storedMaterialText(db, version), document(db, version)));
}

/** Compact immutable manuscript identities avoid loading a million characters
 * for every lease check. Accepted candidate text is already content-addressed. */
export function currentMaterialUpdateBasis(db: DatabaseSync, projectId: string,
  resolveDesign: (project: Project, ref: CreationDesignRef) => ApprovedCreationDesign = (p, ref) => loadCreativeDesign(db, p, ref)): CreationMaterialChangeBasis {
  const p = project(db, projectId), design = loadCurrentCreativeDesign(db, p, resolveDesign);
  if (!design) throw new DomainError('CREATION_REQUIRED', 'Complete the opening design before updating its materials.');
  const canon = db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=?').get(projectId, p.canonRevision);
  need(canon);
  const accepted = db.prepare(`SELECT a.chapter,a.candidate_id,a.canon_revision,
    json_extract(c.payload,'$.textHash') AS text_hash FROM accepted a JOIN candidates c ON c.id=a.candidate_id
    AND c.project_id=a.project_id WHERE a.project_id=? ORDER BY a.chapter`).all(projectId);
  need(accepted.length === p.acceptedChapterCount);
  const plan = db.prepare('SELECT p.payload FROM narrative_heads h JOIN narrative_plans p ON p.project_id=h.project_id AND p.revision=h.revision WHERE h.project_id=?').get(projectId);
  return { projectId, designHash: design.ref.hash, inputHash: design.ref.inputHash,
    canonHash: hash({ revision: p.canonRevision, entries: parse<CanonSnapshot['entries']>(canon!.entries) }),
    manuscriptHash: hash({ version: 'material-update-manuscript-v1', projectId, chapters: accepted.map(row => ({ chapter: Number(row.chapter),
      candidateId: String(row.candidate_id), canonRevision: Number(row.canon_revision), textHash: String(row.text_hash) })) }),
    planHash: plan ? hash(parse(plan.payload)) : null };
}

/** Captured inside the Store's read transaction; browser/model hashes are never
 * treated as the current design, manuscript, or plan. */
export function prepareStoredMaterialUpdateInput(db: DatabaseSync, projectId: string,
  value: { changes: CreationMaterialChange[]; intent: string; scope: CreationMaterialUpdateScope },
  resolveDesign: (project: Project, ref: CreationDesignRef) => ApprovedCreationDesign = (p, ref) => loadCreativeDesign(db, p, ref)): CreationMaterialUpdateInput {
  const p = project(db, projectId), parent = loadCurrentCreativeDesign(db, p, resolveDesign);
  if (!parent) throw new DomainError('CREATION_REQUIRED', 'Complete the opening design before updating its materials.');
  const basis = currentMaterialUpdateBasis(db, projectId, resolveDesign);
  const changeSet = compileCreationMaterialChangeSet(basis, parent.input.sources.map(source => source.source), value.changes);
  return compileCreationMaterialUpdateInput(parent, basis, changeSet, effectiveInput(db, { parent: parent.ref, changeSet }, resolveDesign), value.intent, value.scope);
}

/** The same immutable source replay serves the live Store and archive staging.
 * Write hooks intentionally fail until the live Store supplies its transaction,
 * billing and reserved-capacity sinks. This factory needs no local authority. */
export function createMaterialUpdateReadHost(db: DatabaseSync, options: MaterialUpdateReadOptions = {}): MaterialUpdateTaskHost & {
  sourceEvidence: MaterialUpdateWorkflow['sourceEvidence'];
} {
  const billing = new BillingPersistence(db);
  const resolveDesign = options.resolveDesign ?? ((p: Project, ref: CreationDesignRef) => loadCreativeDesign(db, p, ref));
  const write = (): never => { throw new DomainError('MATERIAL_UPDATE_READ_ONLY', 'This material update host cannot write or purchase requests.'); };
  const workflow = new MaterialUpdateWorkflow({
    parent: task => resolveDesign(project(db, task.projectId), task.input.parent),
    segments(task, item) {
      if (item.kind === 'image') return [];
      return item.spans.flatMap(span => {
        const version = storedMaterialVersion(db, task.projectId, span.source), artifact = document(db, version);
        return (span.plannedReads ?? [{ start: span.start, end: span.end }]).map(window => {
          const result = materialQueryResult([version], source => storedMaterialText(db, source), task.input.inputHash,
            { kind: 'text', source: span.source, offset: window.start, limit: window.end - window.start }, () => artifact);
          if (result.kind !== 'text' || result.start !== window.start || result.end !== window.end)
            throw new DomainError('MATERIAL_UPDATE_SOURCE_CHANGED', 'The exact original text window could not be reopened.');
          const { kind: _kind, total: _total, nextOffset: _next, ...segment } = result;
          return segment;
        });
      });
    },
  });
  return {
    now: write, generation: write, projectTitle: projectId => project(db, projectId).title, assertAvailable: write,
    validateInput(input) {
      const parent = resolveDesign(project(db, input.changeSet.basis.projectId), input.parent);
      validateCreationMaterialUpdateInput(input, compileCreationMaterialUpdateInput(parent, input.changeSet.basis,
        input.changeSet, effectiveInput(db, input, resolveDesign), input.intent, input.scope));
    },
    inputCurrent(input) {
      if (options.historical) return false;
      const design = loadCurrentCreativeDesign(db, project(db, input.changeSet.basis.projectId), resolveDesign);
      return !!design && hash(currentMaterialUpdateBasis(db, input.changeSet.basis.projectId, resolveDesign)) === hash(input.changeSet.basis);
    },
    nextWork: (task, prior) => workflow.nextWork(task, prior),
    validateSubmission: (task, scope, value, prior) => workflow.validateSubmission(task, scope, value, prior),
    candidate: (task, prior) => workflow.candidate(task, prior),
    sourceEvidence: (task, prior) => workflow.sourceEvidence(task, prior),
    validateControl: (task, prior, value) => workflow.validateControl(task, prior, value),
    validateDelivery: inspectMaterialUpdateDelivery, validateStoredDelivery: validateStoredMaterialUpdateDelivery,
    reserveBilling: write, observeBilling: write, settleBilling: write,
    validateBilling(binding, outcome) {
      const bill = billing.get(binding.requestId);
      const expected = createCreationMaterialUpdateBillingSnapshot({ requestId: binding.requestId, projectId: binding.projectId,
        projectTitle: bill.snapshot.projectTitle, createdAt: bill.createdAt, metadata: binding.metadata,
        subject: { kind: 'creation-update', taskId: binding.taskId, scopeId: binding.scopeId, scopeHash: binding.scopeHash,
          bindingHash: hash(binding), stage: binding.phase, basisHash: binding.inputHash } });
      need(hash(bill.snapshot) === hash(expected), 'MATERIAL_UPDATE_BILLING_MISMATCH');
      const task = db.prepare('SELECT generation FROM material_update_tasks WHERE project_id=? AND id=?').get(binding.projectId, binding.taskId);
      const restored = task && Number(task.generation) !== binding.restorationGeneration;
      // A restored pending execution snapshot can coexist with a later local
      // bill. It carries no authority to reuse a response in a new generation.
      need(outcome === null && restored || hash(bill.outcome) === hash(outcome), 'MATERIAL_UPDATE_BILLING_MISMATCH');
    },
    budgetUsage: (projectId, taskId) => materialApplicationUsage(db, projectId, taskId),
    requestReserved: write, outputRecorded: write, observationRecorded: write, requestSettled: write, accountingClosed: write,
  };
}
