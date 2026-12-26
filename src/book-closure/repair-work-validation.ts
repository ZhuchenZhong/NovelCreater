import { compileBookStructureRepairDocument, validateBookStructureRepairParent, validateBookStructureRepairIdentity, validateBookStructureRepairWorkPlan } from './book-structure-repair-domain.js';
import { DomainError, hash, hashText, id, integer, keys, record, string, validateCandidateText } from '../core/validation.js';
import { hashNarrativeValue as digest } from '../narrative/planning.js';
import { CLOSURE_LEDGER_LIMITS } from './ledger-limits.js';
import { compileBookRepairTargetDocument, validateBookRepairTargetCommitment, validateBookRepairTargetIdentity } from './repair-target-domain.js';
import { validateBookReviewDocumentManifestStructure, validateBookReviewDocumentPageStructure } from './review-document-pages.js';
import { validateBookVisualAssessment, validateBookVisualRequirement } from './visual-requirement.js';
import type { PagedRepairParent, PagedRepairWorkPlan, PagedRepairWorkSource } from './material-application-repair-types.js';
import { compileMaterialRepairDocument, pagedRepairActions, pagedRepairCount, pagedRepairProject,
  validateMaterialRepairParent, validateMaterialRepairIdentity, validateMaterialRepairWorkPlan } from './material-application-repair-domain.js';
import { validateBookSourceReviewImage } from './source-review-image.js';
import type { BookRepairWorkAction } from './repair-planning-types.js';
import type { BookRepairWorkChapterBinding, BookRepairWorkInput, BookRepairWorkPageResult, BookRepairWorkPass,
  BookRepairWorkScope, BookRepairWorkStage, BookRepairWorkStatus, BookRepairWorkSubmission, BookRepairVerifyRetry } from './repair-work-types.js';

const CODE = 'BOOK_REPAIR_WORK_INVALID';
export const BOOK_REPAIR_WORK_LIMITS = Object.freeze({ inputCodePoints: 60000, inputBytes: 120000,
  outputCodePoints: 50000, outputBytes: 200000, summaryCodePoints: 4000, findings: 16, findingCodePoints: 2000 });
export const BOOK_REPAIR_VERIFY_RETRY_LIMIT = 2;
const CHAPTER_FIELDS = ['projectId', 'jobId', 'chapter', 'authorizedRange', 'baseCanonRevision', 'canonHash', 'policyHash',
  'planRevision', 'planHash', 'contextId', 'contextHash', 'revisionPass', 'sourceCandidateId'];
function need(value: unknown, code = CODE): asserts value {
  if (!value) throw new DomainError(code, 'Repair work requires exact authorized chapter text, one planned target page and an unbroken pass for the same manuscript.');
}
function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  record(value, CODE, 'Repair work record'); keys(value, fields, [], CODE, 'Repair work record');
}
function json(value: unknown, active = new Set<object>(), depth = 0): void {
  need(depth <= 30);
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') { string(value, CODE, 'Repair work text', true); return; }
  if (typeof value === 'number') { need(Number.isFinite(value) && !Object.is(value, -0)); return; }
  need(typeof value === 'object' && !active.has(value)); active.add(value);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  need(Reflect.ownKeys(value).every(key => typeof key === 'string'));
  if (Array.isArray(value)) {
    need(Object.getPrototypeOf(value) === Array.prototype && Object.keys(descriptors).length === value.length + 1);
    for (let index = 0; index < value.length; index++) {
      const field = descriptors[String(index)]; need(field && field.enumerable && Object.hasOwn(field, 'value')); json(field.value, active, depth + 1);
    }
  } else {
    record(value, CODE, 'Repair work record');
    for (const field of Object.values(descriptors)) { need(field.enumerable && Object.hasOwn(field, 'value')); json(field.value, active, depth + 1); }
  }
  active.delete(value);
}
function bounded(value: unknown, points: number, bytes: number, code: string): void {
  json(value); const serialized = JSON.stringify(value);
  need([...serialized].length <= points && Buffer.byteLength(serialized, 'utf8') <= bytes, code);
}
function text(value: unknown, maximum: number): asserts value is string { string(value, CODE, 'Repair work text'); need([...value].length <= maximum); }
function identifier(value: unknown): asserts value is string { id(value, CODE, 'Repair work ID'); need([...value].length <= 200); }
function sha(value: unknown): asserts value is string { hash(value, CODE, 'Repair work hash'); }
function count(value: unknown, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): asserts value is number { integer(value, minimum, CODE, 'Repair work count', maximum); }
const same = (a: unknown, b: unknown) => digest(a) === digest(b);
function range(value: unknown): asserts value is { startChapter: number; endChapter: number } {
  exact(value, ['startChapter', 'endChapter']); count(value.startChapter, 1, CLOSURE_LEDGER_LIMITS.maxUnits);
  count(value.endChapter, value.startChapter, CLOSURE_LEDGER_LIMITS.maxUnits);
}
function action(value: unknown): asserts value is BookRepairWorkAction {
  exact(value, ['startChapter', 'endChapter', 'instruction', 'criteria']);
  range({ startChapter: value.startChapter, endChapter: value.endChapter }); text(value.instruction, 4000);
  need(Array.isArray(value.criteria) && value.criteria.length >= 1 && value.criteria.length <= 8);
  for (const criterion of value.criteria) text(criterion, 1000);
  need(new Set(value.criteria).size === value.criteria.length);
}
function parentShape(value: unknown): asserts value is PagedRepairParent {
  if ((value as {version?:unknown})?.version === 'book-completion-structure-work-v1') { validateBookStructureRepairParent(value); return; }
  if (['material-application-repair-v1', 'material-application-repair-v2'].includes(String((value as { version?: unknown })?.version))) { validateMaterialRepairParent(value); return; }
  exact(value, ['version', 'completionTaskId', 'round', 'source', 'expectedCandidateId', 'plan', 'targets', 'planning', 'problemFingerprint']);
  need(value.version === 'book-completion-repair-v2'); identifier(value.completionTaskId); count(value.round, 1);
  if (value.expectedCandidateId !== null) identifier(value.expectedCandidateId);
  exact(value.source, ['taskId', 'runId', 'resultId', 'resultHash', 'basisHash']);
  for (const key of ['taskId', 'runId', 'resultId']) identifier(value.source[key]); sha(value.source.resultHash); sha(value.source.basisHash);
  validateBookRepairTargetCommitment(value.targets); need(value.targets.count > 0); sha(value.problemFingerprint);
  const basis = value.targets.basis;
  need(basis.taskId === value.source.taskId && basis.runId === value.source.runId && basis.basisHash === value.source.basisHash);
  exact(value.plan, ['version', 'action', 'reason', 'instruction', 'targets', 'newConcernIndices']); need(value.plan.version === 'book-repair-plan-v2');
  text(value.plan.reason, 2000); text(value.plan.instruction, 4000); validateBookRepairTargetCommitment(value.plan.targets);
  need(same(value.plan.targets.basis, basis) && value.plan.targets.count <= value.targets.count);
  need(Array.isArray(value.plan.newConcernIndices) && value.plan.newConcernIndices.length <= 16);
  value.plan.newConcernIndices.forEach(index => count(index, 0, 15)); need(new Set(value.plan.newConcernIndices).size === value.plan.newConcernIndices.length);
  record(value.plan.action, CODE, 'Repair action');
  if (value.plan.action.kind === 'revision') { exact(value.plan.action, ['kind', 'startChapter']); count(value.plan.action.startChapter, 1, CLOSURE_LEDGER_LIMITS.maxUnits); }
  else { exact(value.plan.action, ['kind', 'chapters']); need(value.plan.action.kind === 'append'); count(value.plan.action.chapters, 1, 100); }
  exact(value.planning, ['version', 'taskId', 'runId', 'basisHash', 'finalResultId', 'finalResultHash', 'targetSet', 'resultSetHash', 'workItemCount']);
  need(value.planning.version === 'book-repair-planning-completion-v1' && value.planning.taskId === basis.taskId
    && value.planning.runId === basis.runId && value.planning.basisHash === basis.basisHash
    && value.planning.finalResultId === value.source.resultId && value.planning.finalResultHash === value.source.resultHash
    && same(value.planning.targetSet, value.targets));
  sha(value.planning.resultSetHash); count(value.planning.workItemCount, value.targets.count);
}
function chapterShape(value: Record<string, unknown>): void {
  identifier(value.projectId); identifier(value.jobId); count(value.chapter, 1, CLOSURE_LEDGER_LIMITS.maxUnits); range(value.authorizedRange);
  need(value.chapter >= value.authorizedRange.startChapter && value.chapter <= value.authorizedRange.endChapter, 'BOOK_REPAIR_WORK_CHAPTER');
  count(value.baseCanonRevision); sha(value.canonHash); sha(value.policyHash);
  need((value.planRevision === null) === (value.planHash === null));
  if (value.planRevision !== null) { count(value.planRevision, 1); sha(value.planHash); }
  need((value.contextId === null) === (value.contextHash === null));
  if (value.contextId !== null) { identifier(value.contextId); sha(value.contextHash); }
  count(value.revisionPass, 0, 10);
  if (value.sourceCandidateId === null) need(value.revisionPass === 0);
  else { identifier(value.sourceCandidateId); need(Number(value.revisionPass) > 0); }
}
export function validateBookRepairVerifyRetry(value: unknown): asserts value is BookRepairVerifyRetry {
  exact(value, ['attempt', 'previousPassId', 'previousPassHash', 'previousResultSetHash']);
  count(value.attempt, 1, BOOK_REPAIR_VERIFY_RETRY_LIMIT); identifier(value.previousPassId);
  sha(value.previousPassHash); sha(value.previousResultSetHash);
}
function scopeShape(value: unknown): asserts value is BookRepairWorkScope {
  record(value, CODE, 'Repair work scope'); const retry = value.version === 'book-repair-work-scope-v2';
  exact(value, ['version', ...CHAPTER_FIELDS, 'parent', 'stage', 'currentCandidateId', 'assignment', 'document', 'scratch',
    'feedback', 'previousWorkResultId', 'previousWorkResultHash', 'previousStatus', ...(retry ? ['retry'] : []),
    ...(Object.hasOwn(value, 'visualRequirement') ? ['visualRequirement'] : []), ...(Object.hasOwn(value, 'visual') ? ['visual'] : [])]);
  need(retry || value.version === 'book-repair-work-scope-v1');
  if (retry) { need(value.stage === 'verify'); validateBookRepairVerifyRetry(value.retry); }
  chapterShape(value); parentShape(value.parent);
  need(value.projectId === pagedRepairProject(value.parent));
  if (value.stage === 'apply') need(value.currentCandidateId === null);
  else { need(value.stage === 'verify'); identifier(value.currentCandidateId); need(value.currentCandidateId !== value.sourceCandidateId); }
  if (value.feedback !== null) {
    need(value.stage === 'apply' && value.sourceCandidateId !== null, 'BOOK_REPAIR_WORK_FEEDBACK_CHANGED');
    exact(value.feedback, ['candidateId', 'textHash', 'resultId', 'resultHash', 'status', 'summary', 'findings']);
    const feedback = value.feedback; identifier(feedback.candidateId); sha(feedback.textHash); identifier(feedback.resultId); sha(feedback.resultHash);
    need(feedback.candidateId === value.sourceCandidateId, 'BOOK_REPAIR_WORK_FEEDBACK_CHANGED');
    need(['satisfied', 'unresolved', 'unavailable'].includes(String(feedback.status))); text(feedback.summary, 4000);
    need(Array.isArray(feedback.findings) && feedback.findings.length <= 16); feedback.findings.forEach(finding => text(finding, 2000));
    need(new Set(feedback.findings).size === feedback.findings.length);
    need(feedback.status === 'satisfied' ? feedback.findings.length === 0 : feedback.findings.length > 0);
  }
  exact(value.scratch, ['text', 'textHash']); validateCandidateText(value.scratch.text as string); sha(value.scratch.textHash);
  need(hashText(value.scratch.text as string) === value.scratch.textHash, 'BOOK_REPAIR_WORK_TEXT_CHANGED');
  exact(value.assignment, ['targetIndex', 'targetIdentity', 'targetPlanHash', 'targetResultSetHash', 'actionIndex', 'actionCount', 'action']);
  const assignment = value.assignment; count(assignment.targetIndex, 0, pagedRepairCount(value.parent) - 1);
  if (value.parent.version !== 'book-completion-repair-v2') {
    if (value.parent.version === 'book-completion-structure-work-v1') validateBookStructureRepairIdentity(assignment.targetIdentity);
    else validateMaterialRepairIdentity(assignment.targetIdentity);
    need(assignment.targetIdentity.chapter === value.chapter && value.parent.chapterPlan.chapter === value.chapter
      && value.parent.jobId === value.jobId && value.parent.chapterPlan.revision === value.planRevision
      && value.parent.chapterPlan.hash === value.planHash && same(value.authorizedRange, value.parent.range));
    if (Object.hasOwn(value, 'visual')) validateBookSourceReviewImage(value.visual);
  } else {
    validateBookRepairTargetIdentity(assignment.targetIdentity); need(!Object.hasOwn(value, 'visual'));
    if (assignment.targetIdentity.kind === 'issue') need(assignment.targetIndex < value.parent.targets.issueCount && assignment.targetIdentity.ledgerHash === value.parent.targets.basis.ledgerHash);
    else need(assignment.targetIndex >= value.parent.targets.issueCount);
  }
  if (Object.hasOwn(value, 'visualRequirement')) {
    validateBookVisualRequirement(value.visualRequirement);
    need(assignment.targetIdentity.kind === 'issue' || value.parent.version !== 'book-completion-repair-v2'
      && same(value.visual, value.visualRequirement.image), 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
  }
  sha(assignment.targetPlanHash); sha(assignment.targetResultSetHash); count(assignment.actionCount, 1, 16); count(assignment.actionIndex, 0, assignment.actionCount - 1); action(assignment.action);
  need(Number(value.chapter) >= assignment.action.startChapter && Number(value.chapter) <= assignment.action.endChapter, 'BOOK_REPAIR_WORK_CHAPTER');
  if (value.parent.version === 'book-completion-repair-v2' && value.parent.plan.action.kind === 'revision') need(assignment.action.startChapter >= value.parent.plan.action.startChapter
    && (value.authorizedRange as BookRepairWorkChapterBinding['authorizedRange']).startChapter >= value.parent.plan.action.startChapter, 'BOOK_REPAIR_WORK_CHAPTER');
  exact(value.document, ['manifest', 'page']); validateBookReviewDocumentPageStructure(value.document.manifest, value.document.page);
  const source = value.document.page.source;
  if (value.parent.version === 'book-completion-structure-work-v1') {
    need(source.projectId === value.projectId && source.taskId === value.parent.repair.source.taskId && source.runId === value.parent.repair.source.runId
      && source.basisHash === value.parent.repair.structure.manifestHash && source.kind === 'book-structure-document'
      && source.sourceId === `book-structure-${digest(assignment.targetIdentity)}` && source.sourceHash === (assignment.targetIdentity as {hash:string}).hash, 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
  } else if (value.parent.version !== 'book-completion-repair-v2') {
    need(source.projectId === value.projectId && source.taskId === value.parent.parentTaskId && source.runId === value.parent.applicationId
      && source.basisHash === value.parent.adoptionHash && source.kind === 'material-application-document'
      && source.sourceId === `material-repair-${digest(assignment.targetIdentity)}` && source.sourceHash === (assignment.targetIdentity as { hash: string }).hash, 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
  } else need(source.projectId === value.projectId && source.taskId === value.parent.source.taskId && source.runId === value.parent.source.runId
    && source.basisHash === value.parent.source.basisHash && source.kind === assignment.targetIdentity.kind
    && source.sourceId === `repair-target-${digest(assignment.targetIdentity)}`, 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
  if (value.previousWorkResultId === null) need(value.previousWorkResultHash === null && value.previousStatus === null);
  else {
    identifier(value.previousWorkResultId); sha(value.previousWorkResultHash);
    need((value.stage === 'apply' ? ['ready', 'unavailable'] : ['satisfied', 'unresolved', 'unavailable']).includes(String(value.previousStatus)));
  }
}
export function bookRepairWorkScopeHash(scope: BookRepairWorkScope): string { json(scope); scopeShape(scope); return digest(scope); }
export function validateBookRepairWorkInput(value: unknown): asserts value is BookRepairWorkInput {
  bounded(value, BOOK_REPAIR_WORK_LIMITS.inputCodePoints, BOOK_REPAIR_WORK_LIMITS.inputBytes, 'BOOK_REPAIR_WORK_INPUT_LIMIT');
  exact(value, ['scopeId', 'scopeHash', 'scope']); identifier(value.scopeId); sha(value.scopeHash); scopeShape(value.scope);
  need(value.scopeHash === digest(value.scope), 'BOOK_REPAIR_WORK_SCOPE_CHANGED');
}
export function validateBookRepairWorkSubmission(value: unknown, input: BookRepairWorkInput): BookRepairWorkSubmission {
  validateBookRepairWorkInput(input);
  bounded(value, BOOK_REPAIR_WORK_LIMITS.outputCodePoints, BOOK_REPAIR_WORK_LIMITS.outputBytes, 'BOOK_REPAIR_WORK_OUTPUT_LIMIT');
  record(value, CODE, 'Repair work submission');
  const base = ['version', 'scopeId', 'scopeHash', 'stage', 'status', 'summary'];
  exact(value, [...base, ...(value.stage === 'verify' ? ['currentCandidateId', 'textHash', 'findings',
    ...(input.scope.visualRequirement ? ['visualAssessment'] : [])] : value.status === 'changed' ? ['revisedText'] : [])]);
  need(value.version === 'book-repair-work-v1' && value.stage === input.scope.stage
    && value.scopeId === input.scopeId && value.scopeHash === input.scopeHash, 'BOOK_REPAIR_WORK_SCOPE_CHANGED'); text(value.summary, 4000);
  if (value.stage === 'apply') {
    need(['changed', 'unchanged', 'unavailable'].includes(String(value.status)));
    if (input.scope.previousStatus === 'unavailable') need(value.status === 'unavailable', 'BOOK_REPAIR_WORK_PREDECESSOR_CHANGED');
    if (value.status === 'changed') { validateCandidateText(value.revisedText as string); need(hashText(value.revisedText as string) !== input.scope.scratch.textHash, 'BOOK_REPAIR_WORK_TEXT_CHANGED'); }
  } else {
    need(['satisfied', 'unresolved', 'unavailable'].includes(String(value.status)));
    if (input.scope.visualRequirement) {
      validateBookVisualAssessment(value.visualAssessment, input.scope.visualRequirement);
      const expected = { matches: 'satisfied', conflicts: 'unresolved', unclear: 'unavailable' } as const;
      const current = expected[value.visualAssessment.relation], previous = input.scope.previousStatus;
      const combined = previous === 'unavailable' || current === 'unavailable' ? 'unavailable'
        : previous === 'unresolved' || current === 'unresolved' ? 'unresolved' : 'satisfied';
      need(value.status === combined, 'BOOK_REPAIR_WORK_VISUAL_ASSESSMENT');
    }
    need(value.currentCandidateId === input.scope.currentCandidateId && value.textHash === input.scope.scratch.textHash, 'BOOK_REPAIR_WORK_TEXT_CHANGED');
    need(Array.isArray(value.findings) && value.findings.length <= 16); value.findings.forEach(finding => text(finding, 2000));
    need(new Set(value.findings).size === value.findings.length);
    need(value.status === 'satisfied' ? value.findings.length === 0 : value.findings.length > 0);
    if (input.scope.previousStatus === 'unavailable') need(value.status === 'unavailable', 'BOOK_REPAIR_WORK_PREDECESSOR_CHANGED');
    if (input.scope.previousStatus === 'unresolved') need(value.status !== 'satisfied', 'BOOK_REPAIR_WORK_PREDECESSOR_CHANGED');
  }
  return structuredClone(value) as unknown as BookRepairWorkSubmission;
}
function planShape(plan: PagedRepairWorkPlan, parent: PagedRepairParent): void {
  if (parent.version === 'book-completion-structure-work-v1') { validateBookStructureRepairWorkPlan(plan, parent); return; }
  if (parent.version !== 'book-completion-repair-v2') { validateMaterialRepairWorkPlan(plan, parent); return; }
  need(plan.version === 'book-repair-target-work-plan-v1');
  json(plan); exact(plan, ['version', 'finalResultId', 'finalResultHash', 'chapterCount', 'action', 'targetSet', 'targetIndex',
    'targetIdentity', 'manifest', 'resultSetHash', 'status', 'summary', 'actions']);
  need(plan.version === 'book-repair-target-work-plan-v1' && plan.status === 'assessed'
    && plan.finalResultId === parent.source.resultId && plan.finalResultHash === parent.source.resultHash
    && same(plan.targetSet, parent.targets) && same(plan.action, parent.plan.action), 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
  count(plan.chapterCount, 1, CLOSURE_LEDGER_LIMITS.maxUnits); count(plan.targetIndex, 0, parent.targets.count - 1);
  validateBookRepairTargetIdentity(plan.targetIdentity); sha(plan.resultSetHash); text(plan.summary, 4000);
  validateBookReviewDocumentManifestStructure(plan.manifest);
  const source = plan.manifest.source, basis = parent.targets.basis;
  need(source.projectId === basis.projectId && source.taskId === basis.taskId && source.runId === basis.runId && source.basisHash === basis.basisHash
    && source.kind === plan.targetIdentity.kind && source.sourceId === `repair-target-${digest(plan.targetIdentity)}`, 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
  if (plan.targetIdentity.kind === 'issue') need(plan.targetIndex < parent.targets.issueCount && plan.targetIdentity.ledgerHash === basis.ledgerHash);
  else need(plan.targetIndex >= parent.targets.issueCount);
  need(Array.isArray(plan.actions) && plan.actions.length >= 1 && plan.actions.length <= 16);
  const first = plan.action.kind === 'revision' ? plan.action.startChapter : plan.chapterCount + 1;
  const last = plan.action.kind === 'revision' ? plan.chapterCount : plan.chapterCount + plan.action.chapters;
  need(last <= CLOSURE_LEDGER_LIMITS.maxUnits);
  for (const item of plan.actions) { action(item); need(item.startChapter >= first && item.endChapter <= last, 'BOOK_REPAIR_WORK_CHAPTER'); }
}
function matchPlan(input: BookRepairWorkInput, plan: PagedRepairWorkPlan): void {
  planShape(plan, input.scope.parent); const assignment = input.scope.assignment;
  need(assignment.targetIndex === plan.targetIndex && same(assignment.targetIdentity, plan.targetIdentity)
    && assignment.targetPlanHash === digest(plan) && assignment.targetResultSetHash === plan.resultSetHash
    && assignment.actionCount === plan.actions.length && same(assignment.action, plan.actions[assignment.actionIndex])
    && same(input.scope.document.manifest, plan.manifest), 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
  if (plan.version !== 'book-repair-target-work-plan-v1') return;
  const first = plan.action.kind === 'revision' ? plan.action.startChapter : plan.chapterCount + 1;
  const last = plan.action.kind === 'revision' ? plan.chapterCount : plan.chapterCount + plan.action.chapters;
  need(input.scope.authorizedRange.startChapter >= first && input.scope.authorizedRange.endChapter <= last, 'BOOK_REPAIR_WORK_CHAPTER');
}
/** Canonical source and adopted plan must come from host replay, never the
 * model. This comparison still does not establish transport or adoption. */
export function verifyBookRepairWorkSource(input: BookRepairWorkInput, source: PagedRepairWorkSource, plan: PagedRepairWorkPlan): void {
  validateBookRepairWorkInput(input); matchPlan(input, plan);
  if (input.scope.parent.version === 'book-completion-structure-work-v1') {
    need(source.kind === 'book-structure-document'); const expected = compileBookStructureRepairDocument(input.scope.parent, source);
    need(same(input.scope.document.manifest, expected.manifest) && same(input.scope.document.page, expected.pages[input.scope.document.page.index])
      && same(input.scope.visual ?? null, source.visual ?? null) && same(input.scope.visualRequirement ?? null, source.visualRequirement ?? null), 'BOOK_REPAIR_WORK_SOURCE_CHANGED'); return;
  }
  if (input.scope.parent.version !== 'book-completion-repair-v2') {
    need(source.kind === 'material-application-document'); const expected = compileMaterialRepairDocument(input.scope.parent, source);
    need(same(input.scope.document.manifest, expected.manifest) && same(input.scope.document.page, expected.pages[input.scope.document.page.index])
      && same(input.scope.visual ?? null, source.visual ?? null) && same(input.scope.visualRequirement ?? null, source.visualRequirement ?? null), 'BOOK_REPAIR_WORK_SOURCE_CHANGED'); return;
  }
  need(source.kind === 'issue' || source.kind === 'concern');
  const expected = compileBookRepairTargetDocument(input.scope.parent.targets.basis, source);
  need((source.kind === 'issue' ? source.visualRequirement?.hash : undefined) === input.scope.visualRequirement?.hash, 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
  need(same(input.scope.document.manifest, expected.manifest)
    && same(input.scope.document.page, expected.pages[input.scope.document.page.index]), 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
}
const chapterFrom = (scope: BookRepairWorkScope) => Object.fromEntries(CHAPTER_FIELDS.map(key => [key, scope[key as keyof BookRepairWorkChapterBinding]]));
/** Replay one complete apply OR verify pass. The host supplies all adopted
 * target plans (including ones assigned to other chapters), verifies their
 * planning root/provenance and every result's paid delivery/adoption first.
 * No Candidate is created and no revision allowance is consumed here. */
export function compileBookRepairWorkPass(parent: PagedRepairParent, chapter: BookRepairWorkChapterBinding,
  plans: readonly PagedRepairWorkPlan[], results: readonly BookRepairWorkPageResult[]): BookRepairWorkPass {
  json(parent); parentShape(parent); json(chapter); exact(chapter, CHAPTER_FIELDS); chapterShape(chapter);
  need(chapter.projectId === pagedRepairProject(parent)); json(plans); json(results);
  need(Array.isArray(plans) && Array.isArray(results) && plans.length === pagedRepairCount(parent) && results.length > 0, 'BOOK_REPAIR_WORK_INCOMPLETE');
  let actions = 0; const targets = new Set<string>();
  for (const [index, plan] of plans.entries()) {
    planShape(plan, parent); need(plan.targetIndex === index && plan.chapterCount === plans[0]!.chapterCount);
    const identity = digest(plan.targetIdentity); need(!targets.has(identity)); targets.add(identity); actions += plan.actions.length;
  }
  need(actions === pagedRepairActions(parent), 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
  const first = results[0]!; validateBookRepairWorkInput(first.input); const stage: BookRepairWorkStage = first.input.scope.stage;
  let scratch = first.input.scope.scratch.text, currentCandidateId = first.input.scope.currentCandidateId;
  const initialScratchHash = hashText(scratch); let status: BookRepairWorkStatus = stage === 'apply' ? 'ready' : 'satisfied';
  let cursor = 0, previous: BookRepairWorkPageResult | null = null; const ids = new Set<string>(), visualByTarget = new Map<number, string>();
  for (const plan of plans) for (const [actionIndex, assignment] of plan.actions.entries()) {
    if (chapter.chapter < assignment.startChapter || chapter.chapter > assignment.endChapter) continue;
    for (let pageIndex = 0; pageIndex < plan.manifest.pageCount; pageIndex++) {
      const item: BookRepairWorkPageResult | undefined = results[cursor++]; need(item, 'BOOK_REPAIR_WORK_INCOMPLETE');
      json(item); exact(item, ['id', 'hash', 'input', 'submission']); identifier(item.id); sha(item.hash); need(!ids.has(item.id)); ids.add(item.id);
      validateBookRepairWorkInput(item.input); const scope = item.input.scope; matchPlan(item.input, plan);
      const visualBinding = digest({ image: scope.visual ?? null, requirement: scope.visualRequirement ?? null });
      if (visualByTarget.has(plan.targetIndex)) need(visualByTarget.get(plan.targetIndex) === visualBinding, 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
      else visualByTarget.set(plan.targetIndex, visualBinding);
      need(same(scope.parent, parent) && same(chapterFrom(scope), chapter) && scope.stage === stage
        && scope.currentCandidateId === currentCandidateId && scope.assignment.actionIndex === actionIndex
        && scope.document.page.index === pageIndex && scope.version === first.input.scope.version
        && (scope.version !== 'book-repair-work-scope-v2' || first.input.scope.version === 'book-repair-work-scope-v2'
          && same(scope.retry, first.input.scope.retry)), 'BOOK_REPAIR_WORK_SCOPE_CHANGED');
      need(scope.scratch.textHash === hashText(scratch) && scope.scratch.text === scratch, 'BOOK_REPAIR_WORK_TEXT_CHANGED');
      need(previous ? scope.previousWorkResultId === previous.id && scope.previousWorkResultHash === previous.hash && scope.previousStatus === status
        : scope.previousWorkResultId === null && scope.previousWorkResultHash === null && scope.previousStatus === null, 'BOOK_REPAIR_WORK_PREDECESSOR_CHANGED');
      const submission = validateBookRepairWorkSubmission(item.submission, item.input); need(item.hash === digest(submission));
      if (submission.stage === 'apply') {
        if (submission.status === 'changed') scratch = submission.revisedText;
        if (submission.status === 'unavailable') status = 'unavailable';
      } else status = submission.status;
      previous = item;
    }
  }
  need(cursor > 0 && cursor === results.length, 'BOOK_REPAIR_WORK_INCOMPLETE');
  return { version: 'book-repair-work-pass-v1', stage, status, chapter: chapter.chapter, revisionPass: chapter.revisionPass,
    sourceCandidateId: chapter.sourceCandidateId, currentCandidateId, initialScratchHash, finalScratchHash: hashText(scratch), finalText: scratch,
    workCount: cursor, resultSetHash: digest(results.map(item => ({ id: item.id, hash: item.hash, scopeId: item.input.scopeId, scopeHash: item.input.scopeHash }))) };
}
