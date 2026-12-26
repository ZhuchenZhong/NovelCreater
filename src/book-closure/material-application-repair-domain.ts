import { DomainError, hash, hashText, id, integer, keys, record } from '../core/validation.js';
import { hashNarrativeValue as digest } from '../narrative/planning.js';
import { isUpdatedCreationDesignRef, validateCreationDesignRef } from '../creation/design-ref.js';
import { compileBookReviewDocument, validateBookReviewDocumentManifestStructure } from './review-document-pages.js';
import { validateBookSourceReviewImage } from './source-review-image.js';
import { validateBookVisualRequirement } from './visual-requirement.js';
import type { MaterialApplicationRepairContext, MaterialRepairDocumentIdentity, MaterialRepairDocumentSource,
  MaterialRepairWorkContext, MaterialRepairWorkPlan, PagedRepairParent } from './material-application-repair-types.js';

const CODE = 'MATERIAL_APPLICATION_REPAIR_CHANGED';
export function materialRepairNeed(value: unknown): asserts value {
  if (!value) throw new DomainError(CODE, 'Material repair must retain its adopted design, private chapter plan and every original work document.');
}
function exact(value: unknown, fields: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  record(value, CODE, 'Material repair'); keys(value, fields, optional, CODE, 'Material repair');
}
export const pagedRepairProject = (parent: PagedRepairParent) => parent.version !== 'book-completion-repair-v2' ? parent.projectId : parent.targets.basis.projectId;
export const pagedRepairCount = (parent: PagedRepairParent) => parent.version !== 'book-completion-repair-v2' ? parent.documents.count : parent.targets.count;
export const pagedRepairActions = (parent: PagedRepairParent) => parent.version !== 'book-completion-repair-v2' ? parent.documents.count : parent.planning.workItemCount;
export function validateMaterialRepairParent(value: unknown): asserts value is MaterialApplicationRepairContext {
  const structural = (value as { version?: unknown } | null)?.version === 'material-application-repair-v2';
  exact(value, ['version','projectId','jobId','applicationId','parentTaskId','adoptionHash','applicationHash','evidenceHash','checkpointHash',
    'workHash','draftHash','candidateRef','parentRef','initialPlan','chapterPlan','range','documents', ...(structural ? ['structure'] : [])]);
  materialRepairNeed(value.version === 'material-application-repair-v1' || structural);
  for (const key of ['projectId','jobId','applicationId','parentTaskId']) id(value[key], CODE, key);
  for (const key of ['adoptionHash','applicationHash','evidenceHash','checkpointHash','workHash','draftHash']) hash(value[key], CODE, key);
  validateCreationDesignRef(value.candidateRef, CODE); validateCreationDesignRef(value.parentRef, CODE);
  materialRepairNeed(isUpdatedCreationDesignRef(value.candidateRef) && value.candidateRef.taskId === value.parentTaskId);
  exact(value.initialPlan, ['id','revision','hash']); id(value.initialPlan.id, CODE, 'Plan ID'); integer(value.initialPlan.revision, 1, CODE, 'Plan revision'); hash(value.initialPlan.hash, CODE, 'Plan hash');
  exact(value.chapterPlan, ['chapter','revision','hash']); integer(value.chapterPlan.chapter, 1, CODE, 'Chapter', 10000);
  integer(value.chapterPlan.revision, Number(value.initialPlan.revision), CODE, 'Chapter plan revision'); hash(value.chapterPlan.hash, CODE, 'Chapter plan hash');
  exact(value.range, ['startChapter','endChapter']); integer(value.range.startChapter, 1, CODE, 'First chapter', 10000);
  integer(value.range.endChapter, Number(value.range.startChapter), CODE, 'Last chapter', 10000);
  materialRepairNeed(value.chapterPlan.chapter >= value.range.startChapter && value.chapterPlan.chapter <= value.range.endChapter);
  if (structural) {
    exact(value.structure, ['preparationId','manifestHash','outputCount','finalChapterCount','execution']);
    id(value.structure.preparationId, CODE, 'Preparation ID'); hash(value.structure.manifestHash, CODE, 'Manifest hash');
    integer(value.structure.outputCount, 1, CODE, 'Output count', 10000); integer(value.structure.finalChapterCount, 1, CODE, 'Final chapter', 10000);
    materialRepairNeed(value.structure.execution === 'writer' && value.range.endChapter === value.structure.finalChapterCount
      && value.range.endChapter - value.range.startChapter + 1 === value.structure.outputCount);
  }
  exact(value.documents, ['count','hash']); integer(value.documents.count, 2, CODE, 'Required document count'); hash(value.documents.hash, CODE, 'Required documents');
}
export function validateMaterialRepairIdentity(value: unknown): asserts value is MaterialRepairDocumentIdentity {
  exact(value, ['kind','role','chapter','hash']); materialRepairNeed(value.kind === 'material-application-document'
    && ['chapter-plan','design','author-material','impact-target'].includes(String(value.role)));
  integer(value.chapter, 1, CODE, 'Chapter', 10000); hash(value.hash, CODE, 'Original hash');
}
export function compileMaterialRepairDocument(parent: MaterialApplicationRepairContext, source: MaterialRepairDocumentSource) {
  validateMaterialRepairParent(parent); exact(source, ['kind','identity','text'], ['visual','visualRequirement']); validateMaterialRepairIdentity(source.identity);
  materialRepairNeed(source.kind === source.identity.kind && source.identity.chapter === parent.chapterPlan.chapter && hashText(source.text) === source.identity.hash);
  if (source.visual) validateBookSourceReviewImage(source.visual);
  if (source.visualRequirement) { validateBookVisualRequirement(source.visualRequirement);
    materialRepairNeed(digest(source.visual) === digest(source.visualRequirement.image)); }
  return compileBookReviewDocument({ projectId: parent.projectId, taskId: parent.parentTaskId, runId: parent.applicationId,
    basisHash: parent.adoptionHash, kind: 'material-application-document', sourceId: `material-repair-${digest(source.identity)}`,
    sourceHash: source.identity.hash }, source.text);
}
export function validateMaterialRepairWorkPlan(plan: unknown, parent: MaterialApplicationRepairContext): asserts plan is MaterialRepairWorkPlan {
  validateMaterialRepairParent(parent); exact(plan, ['version','parentHash','chapterCount','targetIndex','targetIdentity','manifest','resultSetHash','actions']);
  validateMaterialRepairIdentity(plan.targetIdentity); validateBookReviewDocumentManifestStructure(plan.manifest);
  materialRepairNeed(plan.version === 'material-application-work-plan-v1' && plan.parentHash === digest(parent)
    && plan.chapterCount === parent.range.endChapter && plan.resultSetHash === parent.workHash && plan.targetIdentity.chapter === parent.chapterPlan.chapter);
  integer(plan.targetIndex, 0, CODE, 'Document index', parent.documents.count - 1);
  const source = plan.manifest.source;
  materialRepairNeed(source.projectId === parent.projectId && source.taskId === parent.parentTaskId && source.runId === parent.applicationId
    && source.basisHash === parent.adoptionHash && source.kind === 'material-application-document'
    && source.sourceId === `material-repair-${digest(plan.targetIdentity)}` && source.sourceHash === plan.targetIdentity.hash);
  materialRepairNeed(Array.isArray(plan.actions) && plan.actions.length === 1);
  const action = plan.actions[0]; exact(action, ['startChapter','endChapter','instruction','criteria']);
  materialRepairNeed(action.startChapter === parent.chapterPlan.chapter && action.endChapter === parent.chapterPlan.chapter
    && typeof action.instruction === 'string' && action.instruction.length > 0 && [...action.instruction].length <= 4000
    && Array.isArray(action.criteria) && action.criteria.length >= 1 && action.criteria.length <= 8
    && action.criteria.every(value => typeof value === 'string' && value.trim() && [...value].length <= 1000));
}
export function validateMaterialRepairContext(context: MaterialRepairWorkContext): void {
  validateMaterialRepairParent(context.parent); const parent = context.parent;
  materialRepairNeed(context.plans.length === parent.documents.count && context.workSources.length === parent.documents.count
    && context.workSources[0]?.identity.role === 'chapter-plan' && context.workSources[1]?.identity.role === 'design'
    && new Set(context.workSources.map(source => digest(source.identity))).size === context.workSources.length);
  const identities = context.workSources.map(source => ({ identity: source.identity, visual: source.visual ?? null, visualRequirement: source.visualRequirement ?? null }));
  materialRepairNeed(digest(identities) === parent.documents.hash);
  context.plans.forEach((plan, index) => { validateMaterialRepairWorkPlan(plan, parent);
    const source = context.workSources[index]!;
    materialRepairNeed(plan.targetIndex === index && digest(plan.targetIdentity) === digest(source.identity)
      && digest(plan.manifest) === digest(compileMaterialRepairDocument(parent, source).manifest)); });
}
