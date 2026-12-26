import type { BookStructureRepairWorkContext } from './book-structure-repair-types.js';
import { compileBookStructureRepairDocument, validateBookStructureRepairContext } from './book-structure-repair-domain.js';
import type { DatabaseSync } from 'node:sqlite';
import { DomainError, hashText, validateCandidateText } from '../core/domain.js';
import type { Candidate, Lease, NovelJob } from '../core/types.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import type { MaterialRepairWorkContext, PagedRepairParent } from './material-application-repair-types.js';
import { compileMaterialRepairDocument, pagedRepairProject, validateMaterialRepairContext } from './material-application-repair-domain.js';
import type { BookRepairContextV2 } from './completion-types.js';
import type { BookRepairPlanningCompletion } from './repair-planning-persistence.js';
import type { BookRepairTargetWorkPlan } from './repair-planning-types.js';
import type { BookRepairTargetSource } from './repair-target-types.js';
import { compileBookRepairTargetDocument, compileBookRepairTargetUniverse } from './repair-target-domain.js';
import { assertBookRepairWorkRecoveryClaim, readBookRepairWorkRecovery } from './repair-work-execution-persistence.js';
import { bookRepairWorkScopeHash, validateBookRepairWorkInput, validateBookRepairWorkSubmission,
  verifyBookRepairWorkSource, compileBookRepairWorkPass, validateBookRepairVerifyRetry, BOOK_REPAIR_VERIFY_RETRY_LIMIT } from './repair-work-domain.js';
import type { BookRepairWorkChapterBinding, BookRepairWorkFeedback, BookRepairWorkInput, BookRepairWorkPass,
  BookRepairWorkScope, BookRepairWorkStage, BookRepairWorkStatus, BookRepairWorkSubmission, BookRepairVerifyRetry,
  BookRepairVerifyRetryExpectation } from './repair-work-types.js';
export type { BookRepairVerifyRetryExpectation } from './repair-work-types.js';

/** A host-selected draft seed. It is not a Candidate or a claim that this seed
 * was paid for/approved. The first actual work request binds its exact text.
 * Before that request, a restored seed remains only an unfinished draft. */
export interface BookRepairWorkStartV1 {
  version: 'book-repair-work-start-v1'; parent: PagedRepairParent; chapter: BookRepairWorkChapterBinding;
  stage: BookRepairWorkStage; initialScratch: { text: string; textHash: string }; currentCandidateId: string | null;
}
export interface BookRepairWorkStartV2 extends Omit<BookRepairWorkStartV1, 'version' | 'stage' | 'currentCandidateId'> {
  version: 'book-repair-work-start-v2'; stage: 'verify'; currentCandidateId: string; retry: BookRepairVerifyRetry;
}
/** An adopted paid structural draft remains scratch until the complete apply
 * pass materializes it. This compact receipt is host-selected; history reopens
 * its exact raw, bill, delivered source pages and frozen writing scope. */
export interface BookRepairWorkStartV3 extends Omit<BookRepairWorkStartV1, 'version' | 'stage' | 'currentCandidateId'> {
  version: 'book-repair-work-start-v3'; stage: 'apply'; currentCandidateId: null;
  structureDraft: { requestId: string; scopeId: string; scopeHash: string };
}
export type BookRepairWorkStart = BookRepairWorkStartV1 | BookRepairWorkStartV2 | BookRepairWorkStartV3;
/** Drop receipt/retry authority only when comparing the unchanged host basis.
 * Each version's additional evidence is checked separately, never discarded
 * when deciding whether a stored start is an idempotent replay. */
export function bookRepairWorkBaseStart(start: BookRepairWorkStart): BookRepairWorkStartV1 {
  if (start.version === 'book-repair-work-start-v1') return start;
  if (start.version === 'book-repair-work-start-v3') {
    const { structureDraft: _draft, version: _version, ...basis } = start;
    return { version: 'book-repair-work-start-v1', ...basis };
  }
  const { retry: _retry, version: _version, ...basis } = start;
  return { version: 'book-repair-work-start-v1', ...basis };
}
export interface StoredBookRepairWorkPass {
  id: string; projectId: string; jobId: string; chapter: number; revisionPass: number; stage: BookRepairWorkStage; attempt: number;
  start: BookRepairWorkStart; hash: string; createdAt: number;
}
export interface StoredBookRepairWorkResult {
  id: string; projectId: string; jobId: string; passId: string; scopeId: string; requestId: string;
  submission: BookRepairWorkSubmission; hash: string; createdAt: number;
}
export interface BookRepairWorkProgress {
  passId: string; stage: BookRepairWorkStage; attempt: number; status: BookRepairWorkStatus | 'pending'; complete: boolean;
  requiredWorkCount: number; adoptedWorkCount: number; pendingScopeId: string | null;
  candidateId: string | null; resultSetHash: string | null;
}
export interface CompletionRepairWorkContext {
  parent: BookRepairContextV2; descriptor: BookRepairPlanningCompletion;
  plans: BookRepairTargetWorkPlan[]; workSources: BookRepairTargetSource[];
}
export type BookRepairWorkContext = CompletionRepairWorkContext | MaterialRepairWorkContext | BookStructureRepairWorkContext;
export interface BookRepairWorkHost {
  now(): number; generation(projectId: string): number;
  assertLease(lease: Lease): NovelJob;
  /** Live authority, including exact canon/policy/plan/context and candidate
   * ancestry/attempt. This is never called with model-supplied start data. */
  assertCurrent(lease: Lease, start: BookRepairWorkStart): void;
  /** Exact historical snapshots/plan/context/candidate ancestry. Unlike live
   * assertions this must not compare against today's head or require a lease. */
  assertHistorical(start: BookRepairWorkStart): void;
  /** Must replay the real historical final source and completed planning root,
   * not trust self-signed descriptors or today's latest review. */
  context(projectId: string, jobId: string, chapter?: BookRepairWorkChapterBinding): BookRepairWorkContext;
  candidate(projectId: string, candidateId: string): Candidate;
  materialize(lease: Lease, start: BookRepairWorkStart, finalText: string): Candidate;
  /** Must validate exact request/input, original terminal raw/tool arguments,
   * delivery, settled independent bill and historical claim. Replay must not
   * require the old lease to still be alive and grants no fresh adoption. */
  admit(projectId: string, jobId: string, input: BookRepairWorkInput, requestId: string,
    submission: BookRepairWorkSubmission, mode: 'adopt' | 'replay'): { ownerFence: number; restorationGeneration: number };
  adopted(requestId: string): void;
}
interface Materialization {
  version: 'book-repair-work-materialization-v1'; passId: string; passHash: string;
  candidateId: string; textHash: string; resultSetHash: string;
}
type Row = Record<string, string | number | bigint | Uint8Array | null>;
type Slot = { targetIndex: number; actionIndex: number; pageIndex: number };
interface Work { input: BookRepairWorkInput; result: StoredBookRepairWorkResult | null }
interface Replay {
  pass: StoredBookRepairWorkPass; context: BookRepairWorkContext; slots: Slot[]; works: Work[];
  scratch: string; status: BookRepairWorkStatus; completed: BookRepairWorkPass | null;
}
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
function need(value: unknown, code = 'BOOK_REPAIR_WORK_INVALID'): asserts value {
  if (!value) throw new DomainError(code, 'Repair work requires its fixed writing owner, complete adopted target pages and exact candidate coverage.');
}
const time = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function bounded(value: unknown, max = 262144): string { const text = JSON.stringify(value); need(Buffer.byteLength(text) <= max, 'BOOK_REPAIR_WORK_STORAGE_LIMIT'); return text; }
function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  need(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key)));
}
function passRow(row: Row): StoredBookRepairWorkPass {
  return { id: String(row.id), projectId: String(row.project_id), jobId: String(row.job_id), chapter: Number(row.chapter),
    revisionPass: Number(row.revision_pass), stage: row.stage as BookRepairWorkStage, attempt: Number(row.attempt), start: parse(row.payload), hash: String(row.hash), createdAt: Number(row.created_at) };
}
function resultRow(row: Row): StoredBookRepairWorkResult {
  return { id: String(row.id), projectId: String(row.project_id), jobId: String(row.job_id), passId: String(row.pass_id),
    scopeId: String(row.scope_id), requestId: String(row.request_id), submission: parse(row.payload), hash: String(row.hash), createdAt: Number(row.created_at) };
}
function inputFor(scope: BookRepairWorkScope): BookRepairWorkInput {
  const scopeHash = bookRepairWorkScopeHash(scope), input = { scopeId: `repair-work-scope-${scopeHash}`, scopeHash, scope };
  validateBookRepairWorkInput(input); return input;
}
function slotsFor(context: BookRepairWorkContext, chapter: number): Slot[] {
  const slots: Slot[] = [];
  for (const plan of context.plans) for (const [actionIndex, action] of plan.actions.entries()) {
    if (chapter < action.startChapter || chapter > action.endChapter) continue;
    for (let pageIndex = 0; pageIndex < plan.manifest.pageCount; pageIndex++) slots.push({ targetIndex: plan.targetIndex, actionIndex, pageIndex });
  }
  return slots;
}
function make(context: BookRepairWorkContext, start: BookRepairWorkStart, slot: Slot, scratch: string,
  previous: StoredBookRepairWorkResult | null, status: BookRepairWorkStatus, shapeOnly = false,
  feedback: BookRepairWorkFeedback | null = null): BookRepairWorkInput {
  const plan = context.plans[slot.targetIndex], source = context.workSources[slot.targetIndex]; need(plan && source);
  const document = source.kind === 'book-structure-document' && context.parent.version === 'book-completion-structure-work-v1'
    ? compileBookStructureRepairDocument(context.parent, source)
    : source.kind === 'material-application-document' && (context.parent.version === 'material-application-repair-v1' || context.parent.version === 'material-application-repair-v2')
    ? compileMaterialRepairDocument(context.parent, source)
    : (source.kind === 'issue' || source.kind === 'concern') && context.parent.version === 'book-completion-repair-v2'
      ? compileBookRepairTargetDocument(context.parent.targets.basis, source) : null;
  need(document); const page = document.pages[slot.pageIndex], action = plan.actions[slot.actionIndex]; need(page && action);
  const common = { ...start.chapter, parent: start.parent,
    assignment: { targetIndex: slot.targetIndex, targetIdentity: plan.targetIdentity, targetPlanHash: hash(plan), targetResultSetHash: plan.resultSetHash,
      actionIndex: slot.actionIndex, actionCount: plan.actions.length, action }, document: { manifest: document.manifest, page },
    scratch: { text: scratch, textHash: hashText(scratch) }, feedback,
    ...('visualRequirement' in source && source.visualRequirement ? { visualRequirement: source.visualRequirement } : {}),
    ...((source.kind === 'material-application-document' || source.kind === 'book-structure-document') && source.visual ? { visual: source.visual } : {}),
    previousWorkResultId: previous?.id ?? null,
    previousWorkResultHash: previous?.hash ?? null, previousStatus: previous ? status : null };
  const scope: BookRepairWorkScope = start.version === 'book-repair-work-start-v2'
    ? { version: 'book-repair-work-scope-v2', ...common, stage: 'verify', currentCandidateId: start.currentCandidateId, retry: start.retry }
    : start.stage === 'apply' ? { version: 'book-repair-work-scope-v1', ...common, stage: 'apply', currentCandidateId: null }
      : { version: 'book-repair-work-scope-v1', ...common, stage: 'verify', currentCandidateId: start.currentCandidateId! };
  if (shapeOnly) {
    const scopeHash = bookRepairWorkScopeHash(scope);
    return { scopeId: `repair-work-scope-${scopeHash}`, scopeHash, scope };
  }
  const input = inputFor(scope);
  verifyBookRepairWorkSource(input, source, plan); return input;
}
function completeEmpty(start: BookRepairWorkStart): BookRepairWorkPass {
  need(start.parent.version === 'book-completion-repair-v2', 'BOOK_REPAIR_WORK_INCOMPLETE');
  return { version: 'book-repair-work-pass-v1', stage: start.stage, status: start.stage === 'apply' ? 'ready' : 'satisfied',
    chapter: start.chapter.chapter, revisionPass: start.chapter.revisionPass, sourceCandidateId: start.chapter.sourceCandidateId,
    currentCandidateId: start.currentCandidateId, initialScratchHash: start.initialScratch.textHash, finalScratchHash: start.initialScratch.textHash,
    finalText: start.initialScratch.text, workCount: 0, resultSetHash: hash([]) };
}

export class BookRepairWorkPersistence {
  constructor(readonly db: DatabaseSync, readonly host: BookRepairWorkHost) {}
  private lease(lease: Lease): NovelJob {
    need(this.db.isTransaction, 'BOOK_REPAIR_WORK_TRANSACTION_REQUIRED'); const job = this.host.assertLease(lease);
    need(job.projectId === lease.projectId && job.id === lease.jobId && job.status === 'running' && job.fence === lease.fence, 'BOOK_REPAIR_WORK_LEASE_LOST'); return job;
  }
  private stored(projectId: string, passId: string): StoredBookRepairWorkPass {
    const row = this.db.prepare('SELECT * FROM book_repair_work_passes WHERE project_id=? AND id=?').get(projectId, passId);
    need(row, 'BOOK_REPAIR_WORK_NOT_FOUND'); return passRow(row);
  }
  private context(projectId: string, jobId: string, chapter?: BookRepairWorkChapterBinding): BookRepairWorkContext {
    const context = this.host.context(projectId, jobId, chapter);
    if (!('descriptor' in context)) {
      if (context.parent.version === 'book-completion-structure-work-v1') validateBookStructureRepairContext(context as BookStructureRepairWorkContext);
      else validateMaterialRepairContext(context as MaterialRepairWorkContext);
      need(context.parent.projectId === projectId && context.parent.jobId === jobId); return context; }
    const parent = context.parent;
    need(parent.version === 'book-completion-repair-v2' && parent.targets.basis.projectId === projectId
      && same(context.descriptor, parent.planning) && same(context.descriptor.targetSet, parent.targets), 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
    const universe = compileBookRepairTargetUniverse(parent.targets.basis, context.workSources);
    need(same(universe.commitment, parent.targets) && context.plans.length === parent.targets.count, 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
    let actionCount = 0;
    for (const [index, plan] of context.plans.entries()) {
      const source = context.workSources[index], target = universe.targets[index]; need(source && target);
      const document = compileBookRepairTargetDocument(parent.targets.basis, source);
      need(plan.version === 'book-repair-target-work-plan-v1' && plan.status === 'assessed' && plan.targetIndex === index
        && same(plan.targetIdentity, target.identity) && same(plan.targetSet, parent.targets) && same(plan.manifest, document.manifest)
        && plan.finalResultId === parent.source.resultId && plan.finalResultHash === parent.source.resultHash
        && same(plan.action, parent.plan.action) && plan.chapterCount === context.plans[0]!.chapterCount
        && Array.isArray(plan.actions) && plan.actions.length > 0, 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
      actionCount += plan.actions.length;
    }
    need(actionCount === parent.planning.workItemCount, 'BOOK_REPAIR_WORK_SOURCE_CHANGED'); return context;
  }
  private validateStart(start: BookRepairWorkStart, context: BookRepairWorkContext, cache = new Map<string, Replay>()): void {
    const retry = start.version === 'book-repair-work-start-v2';
    const structural = start.version === 'book-repair-work-start-v3';
    exact(start, ['version', 'parent', 'chapter', 'stage', 'initialScratch', 'currentCandidateId', ...(retry ? ['retry'] : []), ...(structural ? ['structureDraft'] : [])]);
    exact(start.chapter, ['projectId', 'jobId', 'chapter', 'authorizedRange', 'baseCanonRevision', 'canonHash', 'policyHash',
      'planRevision', 'planHash', 'contextId', 'contextHash', 'revisionPass', 'sourceCandidateId']);
    need(Number.isSafeInteger(start.chapter.chapter) && start.chapter.chapter >= 1 && start.chapter.chapter <= 10000, 'BOOK_REPAIR_WORK_CHAPTER');
    need((retry || structural || start.version === 'book-repair-work-start-v1') && same(start.parent, context.parent)
      && start.chapter.projectId === pagedRepairProject(context.parent) && ['apply', 'verify'].includes(start.stage), 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
    if (structural) {
      exact(start.structureDraft, ['requestId', 'scopeId', 'scopeHash']);
      need(start.stage === 'apply' && start.currentCandidateId === null && start.chapter.sourceCandidateId === null
        && start.chapter.revisionPass === 0 && typeof start.structureDraft.requestId === 'string' && start.structureDraft.requestId.length > 0
        && typeof start.structureDraft.scopeId === 'string' && start.structureDraft.scopeId.length > 0
        && /^[a-f0-9]{64}$/u.test(start.structureDraft.scopeHash), 'BOOK_REPAIR_WORK_STRUCTURE_SEED_CHANGED');
    }
    if (start.version === 'book-repair-work-start-v2') {
      need(start.stage === 'verify'); validateBookRepairVerifyRetry(start.retry);
      // Check decreasing durable attempt before recursion: a forged cycle must
      // be rejected, never recurse through untrusted predecessor identifiers.
      const predecessor = this.stored(start.chapter.projectId, start.retry.previousPassId);
      need(predecessor.attempt === start.retry.attempt - 1, 'BOOK_REPAIR_VERIFY_RETRY_CHANGED');
      const previous = this.replay(start.chapter.projectId, start.retry.previousPassId, cache);
      need(previous.pass.jobId === start.chapter.jobId && previous.pass.stage === 'verify'
        && previous.pass.hash === start.retry.previousPassHash && previous.pass.attempt + 1 === start.retry.attempt
        && previous.completed?.status === 'unavailable' && previous.completed.resultSetHash === start.retry.previousResultSetHash
        && same(bookRepairWorkBaseStart(previous.pass.start), bookRepairWorkBaseStart(start)), 'BOOK_REPAIR_VERIFY_RETRY_CHANGED');
    }
    this.host.assertHistorical(start);
    exact(start.initialScratch, ['text', 'textHash']); validateCandidateText(start.initialScratch.text);
    need(start.initialScratch.textHash === hashText(start.initialScratch.text), 'BOOK_REPAIR_WORK_TEXT_CHANGED');
    if (start.stage === 'apply') need(start.currentCandidateId === null);
    else { need(typeof start.currentCandidateId === 'string'); this.verifyStartCandidate(start, cache); }
    if (start.chapter.sourceCandidateId !== null) {
      const source = this.host.candidate(start.chapter.projectId, start.chapter.sourceCandidateId);
      need(source.projectId === start.chapter.projectId && source.jobId === start.chapter.jobId && source.chapter === start.chapter.chapter
        && source.attempt + 1 === start.chapter.revisionPass && source.textHash === hashText(source.text), 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
    } else need(start.chapter.revisionPass === 0);
    if (context.parent.version !== 'book-completion-repair-v2') {
      need(context.parent.chapterPlan.chapter === start.chapter.chapter && context.parent.chapterPlan.revision === start.chapter.planRevision
        && context.parent.chapterPlan.hash === start.chapter.planHash && same(context.parent.range, start.chapter.authorizedRange)
        && context.parent.jobId === start.chapter.jobId && slotsFor(context, start.chapter.chapter).length > 0, 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
      make(context, start, { targetIndex: 0, actionIndex: 0, pageIndex: 0 }, start.initialScratch.text, null, start.stage === 'apply' ? 'ready' : 'satisfied', true); return;
    }
    // Validate even zero-assignment starts through a real target/action/page,
    // using that action's chapter solely as a structural check. No scope is
    // stored and this does not grant the caller authority over that chapter.
    // Do not apply an unrelated next-page transport budget to this shape check.
    const plan = context.plans[0]; need(plan && plan.version === 'book-repair-target-work-plan-v1' && plan.actions[0]);
    const first = plan.action.kind === 'revision' ? plan.action.startChapter : plan.chapterCount + 1;
    const last = plan.action.kind === 'revision' ? plan.chapterCount : plan.chapterCount + plan.action.chapters;
    exact(start.chapter.authorizedRange, ['startChapter', 'endChapter']);
    need(Number.isSafeInteger(start.chapter.authorizedRange.startChapter) && Number.isSafeInteger(start.chapter.authorizedRange.endChapter), 'BOOK_REPAIR_WORK_CHAPTER');
    need(start.chapter.chapter >= start.chapter.authorizedRange.startChapter && start.chapter.chapter <= start.chapter.authorizedRange.endChapter
      && start.chapter.authorizedRange.startChapter >= first && start.chapter.authorizedRange.endChapter <= last, 'BOOK_REPAIR_WORK_CHAPTER');
    const shape = { ...start, chapter: { ...start.chapter, chapter: plan.actions[0].startChapter,
      authorizedRange: { startChapter: first, endChapter: last } } };
    make(context, shape, { targetIndex: 0, actionIndex: 0, pageIndex: 0 }, start.initialScratch.text, null, start.stage === 'apply' ? 'ready' : 'satisfied', true);
  }
  private verifyStartCandidate(start: BookRepairWorkStart, cache: Map<string, Replay>): void {
    const candidate = this.host.candidate(start.chapter.projectId, start.currentCandidateId!);
    this.candidateShape(start, candidate, start.initialScratch.text);
    const mapped = this.db.prepare('SELECT * FROM book_repair_work_materializations WHERE project_id=? AND job_id=? AND candidate_id=?')
      .get(start.chapter.projectId, start.chapter.jobId, candidate.id);
    need(mapped, 'BOOK_REPAIR_WORK_MATERIALIZATION_REQUIRED');
    const apply = this.replay(start.chapter.projectId, String(mapped.pass_id), cache);
    need(apply.pass.stage === 'apply' && same(apply.pass.start.parent, start.parent) && same(apply.pass.start.chapter, start.chapter)
      && apply.completed?.status === 'ready' && apply.completed.finalScratchHash === start.initialScratch.textHash, 'BOOK_REPAIR_WORK_TEXT_CHANGED');
    this.materialization(apply);
  }
  private candidateShape(start: BookRepairWorkStart, candidate: Candidate, text: string): void {
    need(candidate.projectId === start.chapter.projectId && candidate.jobId === start.chapter.jobId && candidate.chapter === start.chapter.chapter
      && candidate.parentId === start.chapter.sourceCandidateId && candidate.attempt === start.chapter.revisionPass
      && candidate.baseCanonRevision === start.chapter.baseCanonRevision && candidate.policyHash === start.chapter.policyHash
      && candidate.text === text && candidate.textHash === hashText(text), 'BOOK_REPAIR_WORK_TEXT_CHANGED');
    const context = this.db.prepare('SELECT context_id FROM candidate_contexts WHERE candidate_id=?').get(candidate.id);
    need((context?.context_id ?? null) === start.chapter.contextId, 'BOOK_REPAIR_WORK_CONTEXT_CHANGED');
  }
  private feedback(start: BookRepairWorkStart, slot: Slot, cache = new Map<string, Replay>()): BookRepairWorkFeedback | null {
    if (start.stage !== 'apply' || start.chapter.sourceCandidateId === null) return null;
    const rows = this.db.prepare(`SELECT id FROM book_repair_work_passes WHERE project_id=? AND job_id=? AND chapter=?
      AND stage='verify' AND json_extract(payload,'$.currentCandidateId')=? ORDER BY attempt DESC`).all(start.chapter.projectId, start.chapter.jobId,
      start.chapter.chapter, start.chapter.sourceCandidateId);
    if (!rows.length) return null;
    const prior = this.replay(start.chapter.projectId, String(rows[0]!.id), cache);
    need(prior.pass.start.currentCandidateId === start.chapter.sourceCandidateId && same(prior.pass.start.parent, start.parent)
      && prior.pass.revisionPass + 1 === start.chapter.revisionPass, 'BOOK_REPAIR_WORK_FEEDBACK_CHANGED');
    const work = prior.works.find(item => item.input.scope.assignment.targetIndex === slot.targetIndex
      && item.input.scope.assignment.actionIndex === slot.actionIndex && item.input.scope.document.page.index === slot.pageIndex);
    if (!work?.result) return null;
    const result = work.result, submission = result.submission; need(submission.stage === 'verify', 'BOOK_REPAIR_WORK_FEEDBACK_CHANGED');
    return { candidateId: submission.currentCandidateId, textHash: submission.textHash, resultId: result.id, resultHash: result.hash,
      status: submission.status, summary: submission.summary, findings: structuredClone(submission.findings) };
  }
  /** Reconstruct only scopes which already exist. Never build the next input
   * while adopting/recovering a paid result: that future input may be too big. */
  private replay(projectId: string, passId: string, cache = new Map<string, Replay>()): Replay {
    const cached = cache.get(passId); if (cached) { need(cached.pass.projectId === projectId); return cached; }
    const pass = this.stored(projectId, passId), start = pass.start, context = this.context(projectId, pass.jobId, start.chapter);
    need(pass.id === `repair-work-pass-${hash(start)}` && pass.hash === hash(start) && pass.projectId === start.chapter.projectId
      && pass.jobId === start.chapter.jobId && pass.chapter === start.chapter.chapter && pass.revisionPass === start.chapter.revisionPass
      && pass.stage === start.stage && pass.attempt === (start.version === 'book-repair-work-start-v2' ? start.retry.attempt : 0)
      && time(pass.createdAt)); this.validateStart(start, context, cache);
    const slots = slotsFor(context, pass.chapter), works: Work[] = [], rows = this.db.prepare('SELECT * FROM book_repair_work_scopes WHERE pass_id=? ORDER BY ordinal').all(pass.id);
    let scratch = start.initialScratch.text, status: BookRepairWorkStatus = start.stage === 'apply' ? 'ready' : 'satisfied';
    let previous: StoredBookRepairWorkResult | null = null;
    for (const [ordinal, row] of rows.entries()) {
      const slot = slots[ordinal]; need(slot, 'BOOK_REPAIR_WORK_INCOMPLETE');
      const input = make(context, start, slot, scratch, previous, status, false, this.feedback(start, slot, cache));
      need(row.ordinal === ordinal && row.id === input.scopeId && row.hash === input.scopeHash && row.project_id === projectId && row.job_id === pass.jobId
        && same(parse(row.payload), input.scope) && time(row.created_at) && Number(row.created_at) >= pass.createdAt, 'BOOK_REPAIR_WORK_SCOPE_CHANGED');
      const stored = this.db.prepare('SELECT * FROM book_repair_work_results WHERE scope_id=?').get(row.id!);
      if (!stored) { works.push({ input, result: null }); need(ordinal === rows.length - 1, 'BOOK_REPAIR_WORK_PENDING'); break; }
      const result = resultRow(stored); validateBookRepairWorkSubmission(result.submission, input);
      need(result.id === `repair-work-result-${hash({ scopeId: input.scopeId, requestId: result.requestId })}` && result.hash === hash(result.submission)
        && result.projectId === projectId && result.jobId === pass.jobId && result.passId === pass.id && time(result.createdAt)
        && result.createdAt >= Number(row.created_at), 'BOOK_REPAIR_WORK_SCOPE_CHANGED');
      this.host.admit(projectId, pass.jobId, input, result.requestId, result.submission, 'replay');
      works.push({ input, result }); previous = result;
      if (result.submission.stage === 'apply') { if (result.submission.status === 'changed') scratch = result.submission.revisedText; if (result.submission.status === 'unavailable') status = 'unavailable'; }
      else status = result.submission.status;
    }
    need(Number(this.db.prepare('SELECT COUNT(*) n FROM book_repair_work_results WHERE pass_id=?').get(pass.id)!.n) === works.filter(work => work.result).length, 'BOOK_REPAIR_WORK_INCOMPLETE');
    const completed = works.length === slots.length && works.every(work => work.result)
      ? slots.length === 0 ? completeEmpty(start) : compileBookRepairWorkPass(start.parent, start.chapter, context.plans,
        works.map(({ input, result }) => ({ id: result!.id, hash: result!.hash, input, submission: result!.submission }))) : null;
    const state = { pass, context, slots, works, scratch, status, completed }; cache.set(passId, state); return state;
  }
  start(lease: Lease, start: BookRepairWorkStartV1 | BookRepairWorkStartV3): StoredBookRepairWorkPass {
    this.lease(lease); need(start.version === 'book-repair-work-start-v1' || start.version === 'book-repair-work-start-v3', 'BOOK_REPAIR_VERIFY_RETRY_REQUIRED');
    need(start.chapter.projectId === lease.projectId && start.chapter.jobId === lease.jobId); this.host.assertCurrent(lease, start);
    this.validateStart(start, this.context(lease.projectId, lease.jobId, start.chapter)); const identity = hash(start), id = `repair-work-pass-${identity}`;
    const old = this.db.prepare('SELECT * FROM book_repair_work_passes WHERE job_id=? AND chapter=? AND revision_pass=? AND stage=? ORDER BY attempt DESC LIMIT 1')
      .get(lease.jobId, start.chapter.chapter, start.chapter.revisionPass, start.stage);
    if (old) { const saved = this.replay(lease.projectId, String(old.id));
      need(same(bookRepairWorkBaseStart(saved.pass.start), bookRepairWorkBaseStart(start))
        && (saved.pass.start.version === 'book-repair-work-start-v3' || start.version === 'book-repair-work-start-v3'
          ? same(saved.pass.start, start) : true), 'BOOK_REPAIR_WORK_BASIS_CHANGED'); return saved.pass; }
    this.db.prepare('INSERT INTO book_repair_work_passes(id,project_id,job_id,chapter,revision_pass,stage,payload,hash,created_at,attempt) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(id, lease.projectId, lease.jobId, start.chapter.chapter, start.chapter.revisionPass, start.stage, bounded(start), identity, this.host.now(), 0);
    return this.stored(lease.projectId, id);
  }
  private retryPrevious(projectId: string, jobId: string, expected: BookRepairVerifyRetryExpectation, cache = new Map<string, Replay>()): Replay {
    exact(expected, ['previousPassId', 'previousPassHash', 'previousResultSetHash', 'currentCandidateId', 'textHash']);
    need(typeof expected.previousPassId === 'string' && typeof expected.currentCandidateId === 'string'
      && [expected.previousPassHash, expected.previousResultSetHash, expected.textHash].every(value => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)),
    'BOOK_REPAIR_VERIFY_RETRY_CHANGED');
    const previous = this.replay(projectId, expected.previousPassId, cache);
    need(previous.pass.jobId === jobId && previous.pass.stage === 'verify' && previous.pass.hash === expected.previousPassHash
      && previous.pass.start.currentCandidateId === expected.currentCandidateId && previous.pass.start.initialScratch.textHash === expected.textHash
      && previous.completed?.status === 'unavailable' && previous.completed.resultSetHash === expected.previousResultSetHash,
    'BOOK_REPAIR_VERIFY_RETRY_CHANGED');
    return previous;
  }
  /** Read-only idempotency lookup. The caller's old expectation identifies one
   * direct child; it never means "retry whichever attempt is latest now". */
  findVerifyRetry(projectId: string, jobId: string, expected: BookRepairVerifyRetryExpectation): StoredBookRepairWorkPass | null {
    const cache = new Map<string, Replay>(), previous = this.retryPrevious(projectId, jobId, expected, cache);
    const rows = this.db.prepare(`SELECT id FROM book_repair_work_passes WHERE project_id=? AND job_id=? AND chapter=?
      AND revision_pass=? AND stage='verify' AND attempt=?`).all(projectId, jobId, previous.pass.chapter, previous.pass.revisionPass, previous.pass.attempt + 1);
    need(rows.length <= 1, 'BOOK_REPAIR_VERIFY_RETRY_CHANGED'); if (!rows.length) return null;
    const next = this.replay(projectId, String(rows[0]!.id), cache);
    need(next.pass.start.version === 'book-repair-work-start-v2'
      && same(next.pass.start.retry, { attempt: previous.pass.attempt + 1, previousPassId: previous.pass.id,
        previousPassHash: previous.pass.hash, previousResultSetHash: previous.completed!.resultSetHash }), 'BOOK_REPAIR_VERIFY_RETRY_CHANGED');
    return next.pass;
  }
  retryVerify(lease: Lease, expected: BookRepairVerifyRetryExpectation): StoredBookRepairWorkPass {
    this.lease(lease);
    const existing = this.findVerifyRetry(lease.projectId, lease.jobId, expected);
    if (existing) return existing;
    const previous = this.retryPrevious(lease.projectId, lease.jobId, expected);
    this.host.assertCurrent(lease, previous.pass.start);
    need(previous.pass.attempt < BOOK_REPAIR_VERIFY_RETRY_LIMIT, 'BOOK_REPAIR_VERIFY_RETRY_LIMIT');
    const latest = this.db.prepare(`SELECT id FROM book_repair_work_passes WHERE project_id=? AND job_id=? AND chapter=?
      AND revision_pass=? AND stage='verify' ORDER BY attempt DESC LIMIT 1`).get(lease.projectId, lease.jobId, previous.pass.chapter, previous.pass.revisionPass);
    need(latest?.id === previous.pass.id, 'BOOK_REPAIR_VERIFY_RETRY_CHANGED');
    const start: BookRepairWorkStartV2 = { ...bookRepairWorkBaseStart(previous.pass.start), version: 'book-repair-work-start-v2',
      stage: 'verify', currentCandidateId: expected.currentCandidateId,
      retry: { attempt: (previous.pass.attempt + 1) as 1 | 2, previousPassId: previous.pass.id,
        previousPassHash: previous.pass.hash, previousResultSetHash: previous.completed!.resultSetHash } };
    // No next page is compiled here. An explicit retry reserves durable intent,
    // while only prepare creates the next bounded model request input.
    this.validateStart(start, previous.context); this.host.assertCurrent(lease, start);
    const identity = hash(start), id = `repair-work-pass-${identity}`;
    this.db.prepare('INSERT INTO book_repair_work_passes(id,project_id,job_id,chapter,revision_pass,stage,payload,hash,created_at,attempt) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(id, lease.projectId, lease.jobId, start.chapter.chapter, start.chapter.revisionPass, 'verify', bounded(start), identity, this.host.now(), start.retry.attempt);
    return this.stored(lease.projectId, id);
  }
  latest(projectId: string, jobId: string, chapter: number, stage?: BookRepairWorkStage): StoredBookRepairWorkPass | null {
    need(Number.isSafeInteger(chapter) && chapter >= 1 && (stage === undefined || stage === 'apply' || stage === 'verify'));
    const row = this.db.prepare(`SELECT * FROM book_repair_work_passes WHERE project_id=? AND job_id=? AND chapter=?${stage ? ' AND stage=?' : ''}
      ORDER BY revision_pass DESC,CASE stage WHEN 'verify' THEN 1 ELSE 0 END DESC,attempt DESC,id DESC LIMIT 1`).get(projectId, jobId, chapter, ...(stage ? [stage] : []));
    return row ? this.replay(projectId, String(row.id)).pass : null;
  }
  prepare(lease: Lease, passId: string): BookRepairWorkInput | null {
    this.lease(lease); const state = this.replay(lease.projectId, passId); need(state.pass.jobId === lease.jobId); this.host.assertCurrent(lease, state.pass.start);
    const pending = state.works.find(work => !work.result); if (pending) return pending.input;
    if (state.completed) return null;
    const ordinal = state.works.length, slot = state.slots[ordinal]; need(slot);
    const input = make(state.context, state.pass.start, slot, state.scratch, state.works.at(-1)?.result ?? null, state.status,
      false, this.feedback(state.pass.start, slot));
    this.db.prepare('INSERT INTO book_repair_work_scopes VALUES(?,?,?,?,?,?,?,?)').run(input.scopeId, lease.projectId, lease.jobId, passId, ordinal,
      bounded(input.scope, 120000), input.scopeHash, this.host.now()); return input;
  }
  input(lease: Lease, scopeId: string): BookRepairWorkInput {
    this.lease(lease); const row = this.db.prepare('SELECT pass_id FROM book_repair_work_scopes WHERE id=? AND project_id=? AND job_id=?').get(scopeId, lease.projectId, lease.jobId);
    need(row, 'BOOK_REPAIR_WORK_NOT_FOUND'); const state = this.replay(lease.projectId, String(row.pass_id)); this.host.assertCurrent(lease, state.pass.start);
    const pending = state.works.find(work => !work.result); need(pending?.input.scopeId === scopeId, 'BOOK_REPAIR_WORK_ALREADY_ADOPTED'); return pending.input;
  }
  adopt(lease: Lease, requestId: string, submission: BookRepairWorkSubmission): StoredBookRepairWorkResult {
    this.lease(lease); const old = this.db.prepare('SELECT * FROM book_repair_work_results WHERE project_id=? AND job_id=? AND request_id=?').get(lease.projectId, lease.jobId, requestId);
    if (old) { const result = resultRow(old); this.replay(lease.projectId, result.passId); need(same(result.submission, submission), 'BOOK_REPAIR_WORK_RESULT_CONFLICT'); return result; }
    const input = this.input(lease, submission.scopeId); validateBookRepairWorkSubmission(submission, input);
    const row = this.db.prepare('SELECT pass_id FROM book_repair_work_scopes WHERE id=?').get(input.scopeId); need(row);
    const admitted = this.host.admit(lease.projectId, lease.jobId, input, requestId, submission, 'adopt');
    need(admitted.ownerFence === lease.fence && admitted.restorationGeneration === this.host.generation(lease.projectId), 'BOOK_REPAIR_WORK_LEASE_LOST');
    return this.insertResult(lease, String(row.pass_id), input, requestId, submission);
  }
  recover(lease: Lease, scopeId: string, requestId: string): StoredBookRepairWorkResult {
    const input = this.input(lease, scopeId);
    assertBookRepairWorkRecoveryClaim(this.db, lease);
    const recovered = readBookRepairWorkRecovery(this.db, lease.projectId, lease.jobId, input, requestId, this.host.generation(lease.projectId));
    need(recovered, 'BOOK_REPAIR_WORK_RECOVERY_UNAVAILABLE');
    const row = this.db.prepare('SELECT pass_id FROM book_repair_work_scopes WHERE id=?').get(scopeId); need(row);
    // A new claim may adopt an already closed result, but may not impersonate
    // its original sender or alter the retained request/submission.
    this.lease(lease); return this.insertResult(lease, String(row.pass_id), input, requestId, recovered.submission);
  }
  private insertResult(lease: Lease, passId: string, input: BookRepairWorkInput, requestId: string,
    submission: BookRepairWorkSubmission): StoredBookRepairWorkResult {
    const result: StoredBookRepairWorkResult = { id: `repair-work-result-${hash({ scopeId: input.scopeId, requestId })}`,
      projectId: lease.projectId, jobId: lease.jobId, passId, scopeId: input.scopeId, requestId,
      submission: structuredClone(submission), hash: hash(submission), createdAt: this.host.now() };
    this.db.prepare('INSERT INTO book_repair_work_results VALUES(?,?,?,?,?,?,?,?,?)').run(result.id, result.projectId, result.jobId, result.passId,
      result.scopeId, result.requestId, bounded(result.submission, 200000), result.hash, result.createdAt);
    this.host.adopted(requestId); return result;
  }
  private materialization(state: Replay): Candidate | null {
    const row = this.db.prepare('SELECT * FROM book_repair_work_materializations WHERE pass_id=?').get(state.pass.id); if (!row) return null;
    need(state.pass.stage === 'apply' && state.completed?.status === 'ready', 'BOOK_REPAIR_WORK_INCOMPLETE');
    const value = parse<Materialization>(row.payload), candidate = this.host.candidate(state.pass.projectId, String(row.candidate_id));
    const expected: Materialization = { version: 'book-repair-work-materialization-v1', passId: state.pass.id, passHash: state.pass.hash,
      candidateId: candidate.id, textHash: state.completed.finalScratchHash, resultSetHash: state.completed.resultSetHash };
    need(row.project_id === state.pass.projectId && row.job_id === state.pass.jobId && same(value, expected) && row.hash === hash(value)
      && time(row.created_at) && Number(row.created_at) >= state.pass.createdAt);
    this.candidateShape(state.pass.start, candidate, state.completed.finalText); return candidate;
  }
  materialize(lease: Lease, passId: string): Candidate {
    this.lease(lease); const state = this.replay(lease.projectId, passId); need(state.pass.jobId === lease.jobId && state.pass.stage === 'apply');
    const old = this.materialization(state); if (old) return old;
    this.host.assertCurrent(lease, state.pass.start); need(state.completed?.status === 'ready', 'BOOK_REPAIR_WORK_INCOMPLETE');
    const candidate = this.host.materialize(lease, state.pass.start, state.completed.finalText);
    need(same(candidate, this.host.candidate(lease.projectId, candidate.id))); this.candidateShape(state.pass.start, candidate, state.completed.finalText);
    const value: Materialization = { version: 'book-repair-work-materialization-v1', passId: state.pass.id, passHash: state.pass.hash,
      candidateId: candidate.id, textHash: candidate.textHash, resultSetHash: state.completed.resultSetHash };
    this.db.prepare('INSERT INTO book_repair_work_materializations VALUES(?,?,?,?,?,?,?)').run(passId, lease.projectId, lease.jobId, candidate.id, bounded(value, 4096), hash(value), this.host.now()); return candidate;
  }
  progress(projectId: string, passId: string): BookRepairWorkProgress {
    const state = this.replay(projectId, passId), candidate = this.materialization(state);
    return { passId, stage: state.pass.stage, attempt: state.pass.attempt, status: state.completed?.status ?? (state.status === 'ready' || state.status === 'satisfied' ? 'pending' : state.status),
      complete: state.completed !== null, requiredWorkCount: state.slots.length, adoptedWorkCount: state.works.filter(work => work.result).length,
      pendingScopeId: state.works.find(work => !work.result)?.input.scopeId ?? null,
      candidateId: candidate?.id ?? state.pass.start.currentCandidateId, resultSetHash: state.completed?.resultSetHash ?? null };
  }
  /** Human inspection of an existing pass only. Empty slots are labels, never
   * newly compiled scopes; scratch text and execution bindings stay private. */
  inspectTarget(projectId: string, passId: string, targetIndex: number) {
    const state = this.replay(projectId, passId), candidate = this.materialization(state);
    const workParent = state.pass.start.parent;
    need(workParent.version === 'book-completion-repair-v2' || workParent.version === 'book-completion-structure-work-v1', 'BOOK_REPAIR_WORK_SOURCE_CHANGED');
    const parent = workParent.version === 'book-completion-structure-work-v1' ? workParent.repair : workParent;
    const current = this.db.prepare(`SELECT id FROM book_repair_work_passes WHERE project_id=? AND job_id=? AND chapter=?
      AND revision_pass=? AND stage=? ORDER BY attempt DESC LIMIT 1`).get(projectId, state.pass.jobId, state.pass.chapter, state.pass.revisionPass, state.pass.stage);
    if (current && current.id !== passId) this.replay(projectId, String(current.id));
    const slots = state.slots.map((slot, ordinal) => ({ slot, work: state.works[ordinal] })).filter(item => {
      if (workParent.version !== 'book-completion-structure-work-v1') return item.slot.targetIndex === targetIndex;
      const identity = state.context.plans[item.slot.targetIndex]?.targetIdentity;
      return identity?.kind === 'book-structure-document' && identity.targetIndex === targetIndex;
    });
    return { jobId: state.pass.jobId, chapter: state.pass.chapter, revisionPass: state.pass.revisionPass,
      passId, stage: state.pass.stage, attempt: state.pass.attempt, isCurrentAttempt: current?.id === passId,
      parent: { runId: parent.source.runId,
        finalResultId: parent.source.resultId, targetSetHash: parent.targets.hash },
      candidateId: candidate?.id ?? state.pass.start.currentCandidateId,
      textHash: candidate?.textHash ?? (state.pass.stage === 'verify' ? state.pass.start.initialScratch.textHash : hashText(state.scratch)),
      passComplete: state.completed !== null, requiredPages: slots.length, adoptedPages: slots.filter(item => item.work?.result).length,
      pages: slots.map(({ slot, work }) => ({ actionIndex: slot.actionIndex, pageIndex: slot.pageIndex,
        status: work?.result?.submission.status ?? (work ? 'pending' as const : 'not-started' as const),
        scopeId: work?.input.scopeId ?? null, resultId: work?.result?.id ?? null, summary: work?.result?.submission.summary ?? null,
        findings: work?.result?.submission.stage === 'verify' ? [...work.result.submission.findings] : [] })) };
  }
  /** Coverage belongs to one actual materialized candidate and every required
   * verification page. Calling code must still enforce the ordinary gate. */
  commitCoverage(projectId: string, jobId: string, candidateId: string): boolean {
    const mapping = this.db.prepare('SELECT pass_id FROM book_repair_work_materializations WHERE project_id=? AND job_id=? AND candidate_id=?').get(projectId, jobId, candidateId);
    if (!mapping) return false; const apply = this.replay(projectId, String(mapping.pass_id)); this.materialization(apply);
    const row = this.db.prepare("SELECT id FROM book_repair_work_passes WHERE project_id=? AND job_id=? AND chapter=? AND revision_pass=? AND stage='verify' ORDER BY attempt DESC LIMIT 1")
      .get(projectId, jobId, apply.pass.chapter, apply.pass.revisionPass);
    if (!row) return false; const verify = this.replay(projectId, String(row.id));
    return verify.pass.start.currentCandidateId === candidateId && same(verify.pass.start.parent, apply.pass.start.parent)
      && same(verify.pass.start.chapter, apply.pass.start.chapter) && verify.completed?.status === 'satisfied';
  }
  /** Execute after source/planning/candidate and independent execution archive
   * validation. Host admission rechecks every actual adopted request. */
  validateArchive(projectId: string): void {
    const ids = new Set<string>(), cache = new Map<string, Replay>();
    for (const row of this.db.prepare('SELECT id FROM book_repair_work_passes WHERE project_id=? ORDER BY chapter,revision_pass,stage,attempt').iterate(projectId)) {
      const state = this.replay(projectId, String(row.id), cache); ids.add(state.pass.id); this.materialization(state);
    }
    for (const table of ['book_repair_work_scopes', 'book_repair_work_results', 'book_repair_work_materializations'])
      for (const row of this.db.prepare(`SELECT pass_id FROM ${table} WHERE project_id=?`).iterate(projectId)) need(ids.has(String(row.pass_id)), 'BOOK_REPAIR_WORK_INCOMPLETE');
  }
}
