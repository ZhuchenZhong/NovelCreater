import { DomainError, hash, hashText, id, integer, keys, record } from '../core/validation.js';
import { hashNarrativeValue as digest } from '../narrative/planning.js';
import { validateRepairShape } from './completion-validation.js';
import { compileBookReviewDocument, validateBookReviewDocumentManifestStructure } from './review-document-pages.js';
import { validateBookSourceReviewImage } from './source-review-image.js';
import { validateBookVisualRequirement } from './visual-requirement.js';
import type { BookStructureRepairIdentity, BookStructureRepairParent, BookStructureRepairSource,
  BookStructureRepairWorkContext, BookStructureRepairWorkPlan } from './book-structure-repair-types.js';

const CODE = 'BOOK_STRUCTURE_REPAIR_CHANGED';
export function bookStructureRepairNeed(value: unknown): asserts value {
  if (!value) throw new DomainError(CODE, 'Structural book repair requires the exact completed plan, output mapping and every applicable document page.');
}
const need: typeof bookStructureRepairNeed = bookStructureRepairNeed;
function exact(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  record(value, CODE, 'Structural repair'); keys(value, required, optional, CODE, 'Structural repair');
}
export function validateBookStructureRepairParent(value: unknown): asserts value is BookStructureRepairParent {
  exact(value, ['version','repair','projectId','jobId','initialPlan','chapterPlan','range','documents']);
  need(value.version === 'book-completion-structure-work-v1'); id(value.projectId, CODE, 'Project'); id(value.jobId, CODE, 'Job');
  validateRepairShape(value.repair); need(value.repair.version === 'book-completion-repair-v3'
    && value.repair.targets.basis.projectId === value.projectId && value.repair.structure.execution === 'writer');
  exact(value.initialPlan, ['id','revision','hash']); id(value.initialPlan.id, CODE, 'Plan');
  integer(value.initialPlan.revision, 1, CODE, 'Plan revision'); hash(value.initialPlan.hash, CODE, 'Plan hash');
  exact(value.chapterPlan, ['chapter','revision','hash']); integer(value.chapterPlan.chapter, 1, CODE, 'Chapter', 10000);
  integer(value.chapterPlan.revision, Number(value.initialPlan.revision), CODE, 'Chapter plan revision'); hash(value.chapterPlan.hash, CODE, 'Chapter plan hash');
  exact(value.range, ['startChapter','endChapter']); integer(value.range.startChapter, 1, CODE, 'First chapter', 10000);
  integer(value.range.endChapter, Number(value.range.startChapter), CODE, 'Last chapter', 10000);
  need(value.range.startChapter === value.repair.plan.action.startChapter
    && value.range.endChapter === value.repair.structure.finalChapterCount
    && value.range.endChapter - value.range.startChapter + 1 === value.repair.structure.outputCount
    && value.chapterPlan.chapter >= value.range.startChapter && value.chapterPlan.chapter <= value.range.endChapter);
  exact(value.documents, ['count','hash']); integer(value.documents.count, 2, CODE, 'Document count'); hash(value.documents.hash, CODE, 'Document hash');
}
export function validateBookStructureRepairIdentity(value: unknown): asserts value is BookStructureRepairIdentity {
  exact(value, ['kind','role','chapter','targetIndex','hash']);
  need(value.kind === 'book-structure-document' && ['chapter-plan','design','repair-target'].includes(String(value.role)));
  integer(value.chapter, 1, CODE, 'Chapter', 10000); hash(value.hash, CODE, 'Document hash');
  if (value.role === 'repair-target') integer(value.targetIndex, 0, CODE, 'Original target index'); else need(value.targetIndex === null);
}
export function compileBookStructureRepairDocument(parent: BookStructureRepairParent, source: BookStructureRepairSource) {
  validateBookStructureRepairParent(parent); exact(source, ['kind','identity','text'], ['visual','visualRequirement']);
  validateBookStructureRepairIdentity(source.identity);
  need(source.kind === source.identity.kind && source.identity.chapter === parent.chapterPlan.chapter && hashText(source.text) === source.identity.hash);
  if (source.identity.targetIndex !== null) need(source.identity.targetIndex < parent.repair.targets.count);
  if (source.visual) validateBookSourceReviewImage(source.visual);
  if (source.visualRequirement) { validateBookVisualRequirement(source.visualRequirement); need(digest(source.visual) === digest(source.visualRequirement.image)); }
  return compileBookReviewDocument({ projectId: parent.projectId, taskId: parent.repair.source.taskId, runId: parent.repair.source.runId,
    basisHash: parent.repair.structure.manifestHash, kind: 'book-structure-document', sourceId: `book-structure-${digest(source.identity)}`,
    sourceHash: source.identity.hash }, source.text);
}
export function validateBookStructureRepairWorkPlan(plan: unknown, parent: BookStructureRepairParent): asserts plan is BookStructureRepairWorkPlan {
  validateBookStructureRepairParent(parent); exact(plan, ['version','parentHash','chapterCount','targetIndex','targetIdentity','manifest','resultSetHash','actions']);
  validateBookStructureRepairIdentity(plan.targetIdentity); validateBookReviewDocumentManifestStructure(plan.manifest);
  need(plan.version === 'book-structure-work-plan-v1' && plan.parentHash === digest(parent)
    && plan.chapterCount === parent.range.endChapter && plan.resultSetHash === parent.repair.planning.resultSetHash
    && plan.targetIdentity.chapter === parent.chapterPlan.chapter);
  integer(plan.targetIndex, 0, CODE, 'Document index', parent.documents.count - 1);
  const source = plan.manifest.source;
  need(source.projectId === parent.projectId && source.taskId === parent.repair.source.taskId && source.runId === parent.repair.source.runId
    && source.basisHash === parent.repair.structure.manifestHash && source.kind === 'book-structure-document'
    && source.sourceId === `book-structure-${digest(plan.targetIdentity)}` && source.sourceHash === plan.targetIdentity.hash);
  need(Array.isArray(plan.actions) && plan.actions.length === 1);
  const action = plan.actions[0]; exact(action, ['startChapter','endChapter','instruction','criteria']);
  need(action.startChapter === parent.chapterPlan.chapter && action.endChapter === parent.chapterPlan.chapter
    && typeof action.instruction === 'string' && action.instruction.trim() && [...action.instruction].length <= 4000
    && Array.isArray(action.criteria) && action.criteria.length >= 1 && action.criteria.length <= 8
    && action.criteria.every(item => typeof item === 'string' && item.trim() && [...item].length <= 1000)
    && new Set(action.criteria).size === action.criteria.length);
}
export function validateBookStructureRepairContext(context: BookStructureRepairWorkContext): void {
  validateBookStructureRepairParent(context.parent); const parent = context.parent;
  need(context.plans.length === parent.documents.count && context.workSources.length === parent.documents.count
    && context.workSources[0]?.identity.role === 'chapter-plan' && context.workSources[1]?.identity.role === 'design'
    && new Set(context.workSources.map(source => digest(source.identity))).size === context.workSources.length);
  need(digest(context.workSources.map(source => ({ identity: source.identity, visual: source.visual ?? null,
    visualRequirement: source.visualRequirement ?? null }))) === parent.documents.hash);
  context.plans.forEach((plan, index) => { validateBookStructureRepairWorkPlan(plan, parent); const source = context.workSources[index]!;
    need(plan.targetIndex === index && digest(plan.targetIdentity) === digest(source.identity)
      && digest(plan.manifest) === digest(compileBookStructureRepairDocument(parent, source).manifest)); });
}
