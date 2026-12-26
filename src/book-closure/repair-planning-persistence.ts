import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { BillingPersistence } from '../billing/persistence.js';
import { type BookReviewRecoveryPermit, assertBookReviewResultOwner, validateBookReviewExecutionBinding } from './execution-persistence.js';
import { assertWholeBookReviewTask, bookReviewBasisCurrent } from './task-source.js';
import { bookReviewSynthesisRunRow } from './synthesis-persistence.js';
import { compileBookRepairTargetDocument, compileBookRepairTargetUniverse } from './repair-target-domain.js';
import { bookRepairPlanningScopeHash, compileBookRepairTargetWorkPlan, validateBookRepairPlanningInput,
  validateBookRepairPlanningSubmission } from './repair-planning-domain.js';
import { validateBookReviewRawOutput } from './raw-output.js';
import { BookAggregateReviewPersistence } from './aggregate-review-persistence.js';
import type { BookReviewSynthesisRun } from './synthesis-persistence-types.js';
import type { BookReviewLease } from './task-types.js';
import type { BookReviewDelivery, BookRepairPlanningRequestBinding } from './execution-types.js';
import type { BookReviewRawOutput } from './transport-types.js';
import type { BookAggregateConcern } from './aggregate-review-types.js';
import type { ClosureIssueVersion } from './ledger-types.js';
import type { BookRepairTargetCommitment, BookRepairTargetSource } from './repair-target-types.js';
import type { BookRepairPlanningInput, BookRepairPlanningPageResult, BookRepairPlanningScope,
  BookRepairPlanningSubmission, BookRepairTargetWorkPlan, BookRepairPlanningInputV1, BookRepairPlanningSubmissionV1 } from './repair-planning-types.js';
import type { BookStructureRepairPlanningScope, BookStructureRepairPlanningInput, BookRepairPlanningCompletionV2, CompletedBookStructurePlan } from './structure-repair-planning-types.js';
import { openBookStructureRepairCatalog } from './structure-repair-planning-catalog.js';
import { BookStructureRepairWorkflow } from './structure-repair-planning-workflow.js';
export type { BookStructureRepairPlanningCompletion } from './structure-repair-planning-types.js';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
type Source = ReturnType<BookAggregateReviewPersistence['repairSource']>;
type PlanningBinding = BookRepairPlanningRequestBinding;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
function need(value: unknown, code = 'BOOK_REPAIR_PLANNING_INVALID'): asserts value {
  if (!value) throw new DomainError(code, 'Repair planning requires the final adopted target universe and every exact paid page in its original order.');
}
const validTime = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function bounded(value: unknown): string {
  const text = JSON.stringify(value); need(Buffer.byteLength(text) <= 262144, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); return text;
}
export interface StoredBookRepairPlanningResult {
  id: string; projectId: string; taskId: string; runId: string; scopeId: string; requestId: string;
  submission: BookRepairPlanningSubmission; hash: string; createdAt: number;
}
export interface BookRepairPlanningProgress {
  required: boolean; ready: boolean; targetCount: number; plannedTargets: number; unavailableTargets: number;
  pendingScopeId: string | null; resultSetHash: string | null;
}
export interface BookRepairPlanningCompletion {
  version: 'book-repair-planning-completion-v1'; taskId: string; runId: string; basisHash: string;
  finalResultId: string; finalResultHash: string; targetSet: BookRepairTargetCommitment;
  resultSetHash: string; workItemCount: number;
}
export interface BookRepairPlanningHost {
  now(): number; generation(projectId: string): number; assertAvailable(projectId: string): void; adopted(requestId: string): void;
  source(projectId: string, runId: string): Source;
}
interface Work { input: BookRepairPlanningInput; result: StoredBookRepairPlanningResult | null }
interface Context {
  run: BookReviewSynthesisRun; source: Source; targetSet: BookRepairTargetCommitment;
  workSources: BookRepairTargetSource[]; chapterCount: number; action: BookRepairPlanningScope['action'] | {kind:'structure';startChapter:number};
}
interface Replay {
  context: Context | null; works: Work[]; plans: BookRepairTargetWorkPlan[];
  targetIndex: number; pageIndex: number; previous: BookRepairPlanningSubmissionV1 | null;
  structural?: BookStructureRepairWorkflow;
}
function context(run: BookReviewSynthesisRun, source: Source | null): Context | null {
  if (!source) return null;
  need(same(source.run, run));
  const scope = source.input.scope, submission = source.result.submission, plan = submission.repairPlan;
  if (!['book-aggregate-review-scope-v3','book-aggregate-review-scope-v4','book-aggregate-review-scope-v5'].includes(scope.version)
    || !['book-aggregate-review-v2','book-aggregate-review-v3'].includes(submission.version)
    || !plan || !['book-repair-plan-v2','book-repair-plan-v3'].includes(plan.version) || !['needs-writing', 'needs-revision'].includes(submission.verdict)) return null;
  need(source.targets && (source.targets.commitment.count > 0 || plan.action.kind==='structure') && scope.repairContext
    && scope.repairContext.version === 'book-repair-context-v2' && scope.purpose === 'book-final');
  // The final submission binds inherited targets; source.targets also includes
  // this final response's new concerns. Never substitute the smaller plan root.
  const targets = source.targets, basis = targets.commitment.basis;
  need(basis.projectId === run.projectId && basis.taskId === run.taskId && basis.runId === run.id
    && basis.basisHash === run.basisHash && basis.ledgerHash === run.ledgerHash);
  const workSources: BookRepairTargetSource[] = targets.targets.map(document => document.identity.kind === 'issue'
    ? { kind: 'issue', issue: document.value as ClosureIssueVersion, ledgerHash: document.identity.ledgerHash, raw: document.raw,
      ...('visualRequirement' in document && document.visualRequirement ? { visualRequirement: document.visualRequirement } : {}) }
    : { kind: 'concern', scopeId: document.identity.scopeId, resultId: document.identity.resultId, requestId: document.identity.requestId,
      index: document.identity.index, concern: document.value as BookAggregateConcern, raw: document.raw });
  need(same(compileBookRepairTargetUniverse(basis, workSources), targets), 'BOOK_REPAIR_PLANNING_SOURCE_CHANGED');
  return { run, source, workSources, targetSet: targets.commitment, chapterCount: scope.repairContext.chapterCount, action: plan.action };
}
function inputFor(scope: BookRepairPlanningScope): BookRepairPlanningInputV1 {
  const scopeHash = bookRepairPlanningScopeHash(scope), input = { scopeId: `repair-planning-scope-${scopeHash}`, scopeHash, scope };
  validateBookRepairPlanningInput(input); return input;
}
function make(ctx: Context, targetIndex: number, pageIndex: number, previous: BookRepairPlanningSubmissionV1 | null): BookRepairPlanningInputV1 {
  need(ctx.action.kind!=='structure');
  const source = ctx.workSources[targetIndex], target = ctx.source.targets!.targets[targetIndex]; need(source && target);
  const document = compileBookRepairTargetDocument(ctx.targetSet.basis, source), page = document.pages[pageIndex]; need(page);
  return inputFor({ version: 'book-repair-planning-scope-v1', purpose: 'book-repair-plan', taskId: ctx.run.taskId, runId: ctx.run.id, basisHash: ctx.run.basisHash,
    finalResultId: ctx.source.result.id, finalResultHash: ctx.source.result.hash, chapterCount: ctx.chapterCount, action: ctx.action,
    targetSet: ctx.targetSet, targetIndex, targetIdentity: target.identity, document: { manifest: document.manifest, page },
    previous: previous ? { resultHash: hash(previous), summary: previous.summary, status: previous.status } : null });
}
function resultRow(row: Row): StoredBookRepairPlanningResult {
  return { id: String(row.id), projectId: String(row.project_id), taskId: String(row.task_id), runId: String(row.run_id),
    scopeId: String(row.scope_id), requestId: String(row.request_id), submission: parse(row.payload), hash: String(row.hash), createdAt: Number(row.created_at) };
}
/** Reuse the single-request binding/packet/billing validator, then require its
 * actual source row, original terminal response, delivery and successful bill. */
function admitted(db: DatabaseSync, run: BookReviewSynthesisRun, input: BookRepairPlanningInput, requestId: string,
  submission: BookRepairPlanningSubmission): PlanningBinding {
  validateBookRepairPlanningSubmission(submission, input);
  const request = db.prepare('SELECT * FROM book_review_requests WHERE id=? AND project_id=? AND task_id=?').get(requestId, run.projectId, run.taskId); need(request);
  const binding = parse<PlanningBinding>(request.binding);
  validateBookReviewExecutionBinding(db, run.projectId, requestId, binding);
  need(binding.version === 'book-review-request-v4' && binding.projectId === run.projectId && binding.taskId === run.taskId
    && binding.basisHash === run.basisHash && binding.requestId === requestId && binding.scopeId === input.scopeId && binding.scopeHash === input.scopeHash
    && binding.runId === run.id && binding.stage === 'synthesis' && same(binding.input, input));
  need(request.outcome !== null && parse<{ status: string }>(request.outcome).status === 'succeeded', 'BOOK_REVIEW_REQUEST_UNSETTLED');
  const bill = new BillingPersistence(db).get(requestId);
  need(bill.status === 'succeeded' && same(bill.outcome, parse(request.outcome)) && validTime(request.created_at)
    && bill.snapshot.createdAt === request.created_at && validTime(request.finished_at) && request.finished_at >= request.created_at, 'BOOK_REVIEW_REQUEST_UNSETTLED');
  const claim = db.prepare("SELECT data FROM book_review_events WHERE task_id=? AND sequence=? AND type='book-review.claimed'").get(run.taskId, binding.claimSequence);
  const runtime = db.prepare('SELECT policy_hash FROM book_review_runtime WHERE project_id=? AND task_id=?').get(run.projectId, run.taskId);
  need(claim && same(parse(claim.data), { fence: binding.ownerFence, generation: binding.restorationGeneration })
    && runtime?.policy_hash === binding.policyHash, 'BOOK_REVIEW_LEASE_LOST');
  const raw = db.prepare('SELECT * FROM book_review_received_outputs WHERE request_id=? AND project_id=?').get(requestId, run.projectId);
  const delivery = db.prepare('SELECT * FROM book_review_deliveries WHERE request_id=? AND project_id=? AND task_id=?').get(requestId, run.projectId, run.taskId);
  need(raw && delivery, 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  const output = parse<BookReviewRawOutput>(raw.payload), proof = parse<BookReviewDelivery>(delivery.payload); validateBookReviewRawOutput(output);
  const rawText = JSON.stringify(output);
  need(raw.id === requestId && raw.payload_hash === hash(output) && raw.bytes === Buffer.byteLength(rawText) && raw.code_points === [...rawText].length
    && validTime(raw.created_at) && raw.created_at >= request.created_at && same(parse(raw.binding), binding) && delivery.hash === hash(proof)
    && proof.bindingHash === hash(binding) && proof.packetHash === binding.inputHash && proof.requestId === requestId
    && proof.projectId === run.projectId && proof.taskId === run.taskId && proof.role === 'user' && proof.occurrences === 1
    && Object.keys(proof).length === (input.scope.version==='book-repair-planning-scope-v2'&&input.scope.visual?11:10)
    && (input.scope.version==='book-repair-planning-scope-v2'&&input.scope.visual
      ? same(proof.visual,{version:'book-source-image-delivery-v1',image:input.scope.visual}) : proof.visual===undefined)
    && validTime(proof.createdAt) && proof.createdAt === delivery.created_at && proof.createdAt >= request.created_at
    && /^[a-f0-9]{64}$/u.test(proof.requestHash) && ['openai-completions', 'openai-responses'].includes(proof.protocol)
    && output.protocol === proof.protocol && (binding.metadata.protocol === 'copilot-sdk' || proof.protocol === binding.metadata.protocol)
    && output.toolCalls.length === 1 && output.toolCalls[0]!.name === 'submit_book_synthesis'
    && same(parse(output.toolCalls[0]!.arguments), submission), 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  return binding;
}
/** Replays only work that actually exists; never constructs or admits an
 * imaginary next scope while recovering an already paid current result. */
function replay(db: DatabaseSync, run: BookReviewSynthesisRun, source: Source | null): Replay {
  const ctx = context(run, source), rows = db.prepare("SELECT * FROM book_review_work_scopes WHERE run_id=? AND purpose='book-repair-plan' ORDER BY ordinal").all(run.id);
  if (ctx || rows.length) assertWholeBookReviewTask(db, run.projectId, run.taskId);
  if (!ctx) { need(rows.length === 0, 'BOOK_REPAIR_PLANNING_NOT_ALLOWED'); return { context: null, works: [], plans: [], targetIndex: 0, pageIndex: 0, previous: null }; }
  if(ctx.action.kind==='structure')return replayStructural(db,ctx,rows);
  const works: Work[] = [], plans: BookRepairTargetWorkPlan[] = [];
  let targetIndex = 0, pageIndex = 0, previous: BookRepairPlanningSubmissionV1 | null = null, chain: BookRepairPlanningPageResult[] = [];
  const finalScope = db.prepare('SELECT ordinal FROM book_review_work_scopes WHERE id=? AND run_id=?').get(ctx.source.input.scopeId, run.id); need(finalScope);
  let priorOrdinal = Number(finalScope.ordinal);
  for (const row of rows) {
    need(targetIndex < ctx.workSources.length && Number(row.ordinal) > priorOrdinal, 'BOOK_REPAIR_PLANNING_COVERAGE'); priorOrdinal = Number(row.ordinal);
    const input = make(ctx, targetIndex, pageIndex, previous);
    need(row.id === input.scopeId && row.hash === input.scopeHash && row.stage === 'synthesis' && row.project_id === run.projectId && row.task_id === run.taskId
      && same(parse(row.payload), input.scope) && validTime(row.created_at) && Number(row.created_at) >= ctx.source.result.createdAt, 'BOOK_REPAIR_PLANNING_SCOPE_CHANGED');
    const stored = db.prepare('SELECT * FROM book_review_work_results WHERE scope_id=?').get(row.id!);
    if (!stored) { works.push({ input, result: null }); need(row === rows.at(-1), 'BOOK_REVIEW_PENDING_WORK'); break; }
    const result = resultRow(stored);
    need(result.id === `repair-planning-result-${hash({ scopeId: input.scopeId, requestId: result.requestId })}`
      && result.projectId === run.projectId && result.taskId === run.taskId && result.runId === run.id && result.hash === hash(result.submission)
      && validTime(result.createdAt) && result.createdAt >= Number(row.created_at));
    admitted(db, run, input, result.requestId, result.submission); need(result.submission.version==='book-repair-planning-v1'); works.push({ input, result }); chain.push({ input, submission: result.submission }); previous = result.submission;
    if (pageIndex === input.scope.document.manifest.pageCount - 1) {
      plans.push(compileBookRepairTargetWorkPlan(ctx.targetSet.basis, ctx.workSources[targetIndex]!, chain));
      targetIndex++; pageIndex = 0; previous = null; chain = [];
    } else pageIndex++;
  }
  return { context: ctx, works, plans, targetIndex, pageIndex, previous };
}
function progress(replayed: Replay): BookRepairPlanningProgress {
  if(replayed.structural){const s=replayed.structural.status(),ctx=replayed.context!;return {required:true,ready:s.ready,targetCount:ctx.targetSet.count,plannedTargets:s.plannedTargets,
    unavailableTargets:s.unavailable?1:0,pendingScopeId:replayed.works.find(w=>!w.result)?.input.scopeId??null,resultSetHash:s.ready||s.unavailable?resultSetHash(replayed.works):null};}
  const { context: ctx, plans, works } = replayed, complete = !!ctx && plans.length === ctx.targetSet.count;
  const unavailableTargets = plans.filter(plan => plan.status === 'unavailable').length;
  return { required: !!ctx, ready: complete && unavailableTargets === 0, targetCount: ctx?.targetSet.count ?? 0,
    plannedTargets: plans.filter(plan => plan.status === 'assessed').length, unavailableTargets,
    pendingScopeId: works.find(work => !work.result)?.input.scopeId ?? null,
    resultSetHash: complete ? hash(works.map(work => ({ scopeId: work.input.scopeId, scopeHash: work.input.scopeHash,
      requestId: work.result!.requestId, resultId: work.result!.id, resultHash: work.result!.hash }))) : null };
}
export class BookRepairPlanningPersistence {
  constructor(readonly db: DatabaseSync, readonly host: BookRepairPlanningHost) {}
  private lease(lease: BookReviewLease): void {
    need(this.db.isTransaction, 'BOOK_REVIEW_TRANSACTION_REQUIRED');
    const row = this.db.prepare('SELECT * FROM book_review_tasks WHERE id=? AND project_id=?').get(lease.taskId, lease.projectId);
    need(row && row.status === 'running' && row.lease_token === lease.token && row.fence === lease.fence && row.generation === lease.restorationGeneration
      && this.host.generation(lease.projectId) === lease.restorationGeneration && Number(row.lease_until) > this.host.now(), 'BOOK_REVIEW_LEASE_LOST');
    this.host.assertAvailable(lease.projectId); need(bookReviewBasisCurrent(this.db, parse(row.basis)), 'BOOK_REVIEW_SOURCE_CHANGED');
    assertWholeBookReviewTask(this.db, lease.projectId, lease.taskId);
  }
  private run(projectId: string, runId: string): BookReviewSynthesisRun {
    const row = this.db.prepare('SELECT * FROM book_review_closure_runs WHERE id=? AND project_id=?').get(runId, projectId);
    need(row, 'BOOK_REVIEW_SYNTHESIS_NOT_FOUND'); return bookReviewSynthesisRunRow(row);
  }
  private load(projectId: string, runId: string): Replay {
    const run = this.run(projectId, runId); let source: Source | null;
    const final = this.db.prepare("SELECT 1 FROM book_review_work_scopes s JOIN book_review_work_results r ON r.scope_id=s.id WHERE s.run_id=? AND s.purpose='book-final'").get(runId);
    if (!final) return replay(this.db, run, null);
    try { source = this.host.source(projectId, runId); }
    catch (error) { if (!(error instanceof DomainError) || error.code !== 'BOOK_COMPLETION_REVIEW_INCOMPLETE') throw error; source = null; }
    return replay(this.db, run, source);
  }
  prepare(lease: BookReviewLease, runId: string): BookRepairPlanningInput | null {
    this.lease(lease); const state = this.load(lease.projectId, runId), ctx = state.context;
    need(this.run(lease.projectId, runId).taskId === lease.taskId);
    if (!ctx) return null;
    need(!this.db.prepare("SELECT 1 FROM book_review_work_scopes s WHERE run_id=? AND stage!='host-import' AND purpose!='book-repair-plan' AND NOT EXISTS(SELECT 1 FROM book_review_work_results r WHERE r.scope_id=s.id) LIMIT 1").get(runId), 'BOOK_REVIEW_PENDING_WORK');
    const pending = state.works.find(work => !work.result); if (pending) return pending.input;
    if (!state.structural && state.targetIndex === ctx.targetSet.count) return null;
    const input = state.structural ? state.structural.input() : make(ctx, state.targetIndex, state.pageIndex, state.previous);
    if(!input)return null;
    const ordinal = Number(this.db.prepare('SELECT COALESCE(MAX(ordinal),-1)+1 n FROM book_review_work_scopes WHERE run_id=?').get(runId)!.n);
    this.db.prepare('INSERT INTO book_review_work_scopes VALUES(?,?,?,?,?,?,?,?,?,?)').run(input.scopeId, lease.projectId, lease.taskId, runId,
      ordinal, 'synthesis', 'book-repair-plan', bounded(input.scope), input.scopeHash, this.host.now());
    return input;
  }
  private selection(lease: BookReviewLease, scopeId: string): { state: Replay; input: BookRepairPlanningInput } {
    this.lease(lease);
    const row = this.db.prepare("SELECT * FROM book_review_work_scopes WHERE id=? AND project_id=? AND task_id=? AND purpose='book-repair-plan'").get(scopeId, lease.projectId, lease.taskId);
    need(row, 'BOOK_REPAIR_PLANNING_SCOPE_REQUIRED'); const state = this.load(lease.projectId, String(row.run_id));
    const pending = state.works.find(work => !work.result);
    need(pending?.input.scopeId === scopeId, 'BOOK_REPAIR_PLANNING_ALREADY_ADOPTED'); return { state, input: pending.input };
  }
  input(lease: BookReviewLease, scopeId: string): BookRepairPlanningInput { return this.selection(lease, scopeId).input; }
  adopt(lease: BookReviewLease, requestId: string, submission: BookRepairPlanningSubmission, permit?: BookReviewRecoveryPermit): StoredBookRepairPlanningResult {
    this.lease(lease); need(submission && typeof submission === 'object');
    const old = this.db.prepare('SELECT * FROM book_review_work_results WHERE request_id=? AND project_id=? AND task_id=?').get(requestId, lease.projectId, lease.taskId);
    if (old) {
      const saved = resultRow(old), state = this.load(lease.projectId, saved.runId), work = state.works.find(item => item.result?.id === saved.id); need(work);
      const binding = admitted(this.db, this.run(lease.projectId, saved.runId), work.input, requestId, submission);
      assertBookReviewResultOwner(this.db, lease, binding, permit);
      need(same(saved.submission, submission), 'BOOK_REVIEW_ASSESSMENT_CONFLICT'); return saved;
    }
    const { state, input } = this.selection(lease, submission.scopeId); need(state.context);
    const binding = admitted(this.db, state.context.run, input, requestId, submission);
    assertBookReviewResultOwner(this.db, lease, binding, permit);
    if(state.structural)state.structural.accept(input as BookStructureRepairPlanningInput,submission);
    const result: StoredBookRepairPlanningResult = { id: `repair-planning-result-${hash({ scopeId: input.scopeId, requestId })}`,
      projectId: lease.projectId, taskId: lease.taskId, runId: state.context.run.id, scopeId: input.scopeId, requestId,
      submission: structuredClone(submission), hash: hash(submission), createdAt: this.host.now() };
    this.db.prepare('INSERT INTO book_review_work_results VALUES(?,?,?,?,?,?,?,?,?)').run(result.id, result.projectId, result.taskId, result.runId,
      result.scopeId, result.requestId, bounded(result.submission), result.hash, result.createdAt);
    this.host.adopted(requestId); return result;
  }
  progress(projectId: string, runId: string): BookRepairPlanningProgress { return progress(this.load(projectId, runId)); }
  completedSource(projectId: string, runId: string): { descriptor: BookRepairPlanningCompletion; plans: BookRepairTargetWorkPlan[]; workSources: BookRepairTargetSource[] } | (CompletedBookStructurePlan & {plans:BookRepairTargetWorkPlan[]}) | null {
    const state = this.load(projectId, runId), status = progress(state), ctx = state.context;
    if (!ctx || !status.ready || !status.resultSetHash) return null;
    if(state.structural)return {...completedStructural(state),plans:[]};
    const descriptor: BookRepairPlanningCompletion = { version: 'book-repair-planning-completion-v1', taskId: ctx.run.taskId, runId, basisHash: ctx.run.basisHash,
      finalResultId: ctx.source.result.id, finalResultHash: ctx.source.result.hash, targetSet: ctx.targetSet, resultSetHash: status.resultSetHash,
      workItemCount: state.plans.reduce((total, plan) => total + plan.actions.length, 0) };
    return structuredClone({ descriptor, plans: state.plans, workSources: ctx.workSources });
  }
}
/** Called after source, issue and aggregate authority replay. Missing planning
 * work stays incomplete; any retained planning row must replay in full order. */
export function replayBookRepairPlanning(db: DatabaseSync, run: BookReviewSynthesisRun, source: Source | null): number {
  return replay(db, run, source).works.filter(work => work.result).length;
}
/** Read-only projection source; partial and unavailable chains remain visible.
 * This does not prepare the next page or grant a completed planning descriptor. */
export function inspectBookRepairPlanning(db: DatabaseSync, run: BookReviewSynthesisRun, source: Source) {
  const state = replay(db, run, source);
  return { works: state.works, plans: state.plans,structure:state.structural?.projection()??null };
}

function resultSetHash(works:Work[]):string{return hash(works.map(work=>({scopeId:work.input.scopeId,scopeHash:work.input.scopeHash,requestId:work.result!.requestId,resultId:work.result!.id,resultHash:work.result!.hash})));}
function replayStructural(db:DatabaseSync,ctx:Context,rows:Row[]):Replay{
  need(ctx.action.kind==='structure');const run=ctx.run;
  const anchor=rows.length?parse<BookStructureRepairPlanningScope>(rows[0]!.payload).source:undefined;
  const catalog=openBookStructureRepairCatalog(db,run.projectId,run.taskId,run.id,ctx.source.targets!,ctx.workSources,ctx.action.startChapter,anchor);
  const workflow=new BookStructureRepairWorkflow(catalog,{taskId:run.taskId,runId:run.id,basisHash:run.basisHash,finalResultId:ctx.source.result.id,finalResultHash:ctx.source.result.hash});
  const final=db.prepare('SELECT ordinal FROM book_review_work_scopes WHERE id=? AND run_id=?').get(ctx.source.input.scopeId,run.id);need(final);let ordinal=Number(final.ordinal);const works:Work[]=[];
  for(const row of rows){const input=workflow.input();need(input&&Number(row.ordinal)>ordinal);ordinal=Number(row.ordinal);
    need(row.id===input.scopeId&&row.hash===input.scopeHash&&row.stage==='synthesis'&&row.project_id===run.projectId&&row.task_id===run.taskId&&same(parse(row.payload),input.scope)
      &&validTime(row.created_at)&&Number(row.created_at)>=ctx.source.result.createdAt,'BOOK_REPAIR_PLANNING_SCOPE_CHANGED');
    const saved=db.prepare('SELECT * FROM book_review_work_results WHERE scope_id=?').get(row.id!);if(!saved){works.push({input,result:null});need(row===rows.at(-1));break;}
    const result=resultRow(saved);need(result.id===`repair-planning-result-${hash({scopeId:input.scopeId,requestId:result.requestId})}`&&result.projectId===run.projectId&&result.taskId===run.taskId&&result.runId===run.id
      &&result.hash===hash(result.submission)&&validTime(result.createdAt)&&result.createdAt>=Number(row.created_at));
    admitted(db,run,input,result.requestId,result.submission);workflow.accept(input,result.submission);works.push({input,result});
  }
  return {context:ctx,works,plans:[],targetIndex:workflow.status().plannedTargets,pageIndex:0,previous:null,structural:workflow};
}
function completedStructural(state:Replay):CompletedBookStructurePlan{
  const workflow=state.structural,ctx=state.context;need(workflow&&ctx);const checkpoint=workflow.checkpoint();need(checkpoint);
  const plan=ctx.source.result.submission.repairPlan;need(plan?.version==='book-repair-plan-v3');
  const descriptor:BookRepairPlanningCompletionV2={version:'book-repair-planning-completion-v2',taskId:ctx.run.taskId,runId:ctx.run.id,basisHash:ctx.run.basisHash,finalResultId:ctx.source.result.id,finalResultHash:ctx.source.result.hash,
    targetSet:ctx.targetSet,resultSetHash:resultSetHash(state.works),workItemCount:checkpoint.targets.reduce((n,t)=>n+t.outputs.length,0),checkpointHash:checkpoint.hash,structureBasisHash:checkpoint.basisHash,manifestHash:checkpoint.manifest.hash,finalChapterCount:checkpoint.manifest.finalChapterCount};
  return {plan:structuredClone(plan),design:structuredClone(workflow.catalog.documents.get('design')?.value??null) as CompletedBookStructurePlan['design'],descriptor,checkpoint,
    basis:structuredClone(workflow.catalog.basis),authority:workflow.catalog.authority(checkpoint.reads),workSources:structuredClone(ctx.workSources)};
}
/** Historical ancestor proof only. Full paid planning is replayed without
 * loading the completion writer, publication or descendant repair context. */
export function reopenCompletedBookStructurePlan(db:DatabaseSync,projectId:string,runId:string):CompletedBookStructurePlan{
  const row=db.prepare('SELECT * FROM book_review_closure_runs WHERE id=? AND project_id=?').get(runId,projectId);need(row);
  const run=bookReviewSynthesisRunRow(row),source=new BookAggregateReviewPersistence(db,{now:()=>0,generation:()=>0,assertAvailable:()=>{},adopted:()=>{throw new Error('Read-only structural source');}}).repairSource(projectId,runId);
  return completedStructural(replay(db,run,source));
}
