import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { DomainError, hashText } from '../core/domain.js';
import type { Candidate, Lease, NovelJob, Project } from '../core/types.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { PlanningCoveragePersistence, planningAcceptedPrefix } from '../narrative/planning-coverage-persistence.js';
import { evaluatePlanningCoverage } from '../narrative/planning-coverage-domain.js';
import type { PlanningCoverageReceipt, PlanningCoverageView } from '../narrative/planning-coverage-types.js';
import type { NarrativePlan } from '../narrative/types.js';
import { canonAncestors } from '../canon/persistence.js';
import type { CanonSourceWindow } from '../canon/types.js';
import { loadCreativeDesign, loadBoundCreativeDesign } from '../creation/design-storage.js';
import type { ApprovedCreationDesign } from '../creation/types.js';
import { creativeRunContext } from '../agent/creative-context.js';
import { submissionBinding } from '../agent/submission-capture.js';
import { assertSubmissionBasis } from '../submissions/persistence.js';
import { canonicalSubmissionJson, normalizeReceivedCalls } from '../submissions/domain.js';
import type { ModelSubmissionBinding } from '../submissions/types.js';
import type { BookCompletionStep } from './completion-types.js';
import { BOOK_INTENT_LIMITS, bookIntentContextHash, validateBookIntentContext, validateBookIntentSubmission } from './intent-domain.js';
import type { BookIntentContext, BookIntentHashInput, BookIntentResult, BookIntentSubmission } from './intent-types.js';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
function need(value: unknown, code = 'BOOK_INTENT_SOURCE_INVALID'): asserts value {
  if (!value) throw new DomainError(code, 'The writing intent requires its exact published sources, original model response and current writing owner.');
}
function scopeRow(db: DatabaseSync, projectId: string, id: string): Row {
  const row = db.prepare('SELECT * FROM book_intent_scopes WHERE project_id=? AND id=?').get(projectId, id);
  need(row); return row;
}
function writerStep(db: DatabaseSync, projectId: string, jobId: string): Row | undefined {
  return db.prepare("SELECT * FROM book_completion_steps WHERE project_id=? AND kind='write' AND child_id=?").get(projectId, jobId);
}
export function isBookIntentWriter(db: DatabaseSync, projectId: string, jobId: string): boolean {
  const row = writerStep(db, projectId, jobId); if (!row) return false;
  const payload = parse<BookCompletionStep['payload']>(row.payload);
  return payload.version === 'book-completion-step-v2' && ['initial-write', 'continue-write'].includes(payload.purpose ?? '');
}

/** Deterministic, explicitly partial published windows. Offsets are Unicode points. */
function publishedWindows(db: DatabaseSync, projectId: string, revision: number, count: number): CanonSourceWindow[] {
  const selected = new Set([1, Math.max(1, count - 1), count]), chapters: Candidate[] = [];
  const read = db.prepare('SELECT c.payload,v.published FROM candidates c JOIN chapter_versions v ON v.candidate_id=c.id WHERE c.project_id=? AND c.id=?');
  for (const id of canonAncestors(db, projectId, revision)) {
    const row = read.get(projectId, id); need(row && row.published === 1);
    const chapter = parse<Candidate>(row.payload);
    if (selected.has(chapter.chapter)) { need(hashText(chapter.text) === chapter.textHash); chapters.push(chapter); }
  }
  need(chapters.length === selected.size);
  return chapters.sort((a, b) => a.chapter - b.chapter).flatMap(chapter => {
    const points = [...chapter.text], cap = BOOK_INTENT_LIMITS.windowCodePoints;
    const ranges = points.length <= cap ? [[0, points.length]] : [[0, cap], [Math.max(cap, points.length - cap), points.length]];
    return ranges.map(([start, end]) => ({ revisionId: chapter.id, chapter: chapter.chapter, textHash: chapter.textHash,
      start: start!, end: end!, text: points.slice(start, end).join('') }));
  });
}
/** Publication and coverage events are written in the same transactions as
 * their sources. Use their relative sequence, never wall-clock equality. */
function latestPublishedCoverage(db: DatabaseSync, projectId: string, jobId: string, context: BookIntentContext): PlanningCoverageReceipt | null {
  const markers = db.prepare("SELECT sequence,data FROM events WHERE project_id=? AND job_id=? AND type='job.awaiting-book-intent'").all(projectId, jobId);
  need(markers.length === 1 && same(parse(markers[0]!.data), {}));
  const boundary = Number(markers[0]!.sequence);
  const published = db.prepare('SELECT job_id,type,data FROM events WHERE project_id=? AND sequence<? ORDER BY sequence DESC LIMIT 1').get(projectId, boundary);
  const lastWindow = context.intent.windows.find(window => window.chapter === context.project.acceptedChapterCount)!;
  need(published && published.job_id === jobId && published.type === 'chapter.committed');
  const publication = parse<{ candidateId: string; chapter: number; canonRevision: number }>(published.data);
  need(publication.candidateId === lastWindow.revisionId && publication.chapter === context.project.acceptedChapterCount
    && publication.canonRevision === context.project.canonRevision);
  let previous: PlanningCoverageReceipt | null = null, lastSequence = 0;
  const priorWriters = new Set(db.prepare(`SELECT child_id FROM book_completion_steps WHERE task_id=? AND kind='write'
    AND ordinal<=(SELECT ordinal FROM book_completion_steps WHERE id=?)`).all(context.intent.completionTaskId, context.intent.stepId).map(row => row.child_id));
  const prefixes = new Map<number, ReturnType<typeof planningAcceptedPrefix>>();
  const events = db.prepare(`SELECT sequence,job_id,type,data FROM events WHERE project_id=? AND json_extract(data,'$.receiptId')=?
    AND type IN ('planning.coverage-recorded','plan.amendment-applied','plan.amendment-unavailable')`);
  for (const row of db.prepare('SELECT * FROM planning_coverage_receipts WHERE project_id=? ORDER BY sequence').iterate(projectId)) {
    const receipt = parse<PlanningCoverageReceipt>(row.payload), matches = events.all(projectId, row.id!);
    need(matches.length === 1); const event = matches[0]!;
    need(receipt.id === row.id && receipt.projectId === projectId && receipt.jobId === row.job_id && event.job_id === row.job_id
      && Number(event.sequence) > lastSequence);
    const expected = receipt.version === 1
      ? { receiptId: receipt.id, planRevision: receipt.resultPlanRevision, action: receipt.decision.action }
      : { receiptId: receipt.id, sourcePlanRevision: receipt.basis.planRevision, resultPlanRevision: receipt.resultPlanRevision,
        originReceiptId: receipt.amendment.originReceiptId, attempt: receipt.amendment.attempt };
    need(event.type === (receipt.version === 1 ? 'planning.coverage-recorded'
      : receipt.amendment.status === 'applied' ? 'plan.amendment-applied' : 'plan.amendment-unavailable') && same(parse(event.data), expected));
    lastSequence = Number(event.sequence);
    // A receipt for this/earlier managed writers, or for an actual strict
    // ancestor of this published manuscript, cannot be moved after publication
    // merely by renumbering events in an otherwise self-consistent archive.
    const count = receipt.basis.accepted.chapterCount;
    if (count < context.project.acceptedChapterCount && !prefixes.has(count)) {
      prefixes.set(count, planningAcceptedPrefix(db, projectId, context.project.canonRevision, count));
    }
    if (priorWriters.has(receipt.jobId) || prefixes.has(count) && same(prefixes.get(count), receipt.basis.accepted)) need(lastSequence < boundary);
    if (lastSequence < boundary) previous = receipt;
  }
  return previous;
}
function historicalCoverage(db: DatabaseSync, context: BookIntentContext, jobId: string, design: ApprovedCreationDesign | null, plan: NarrativePlan | null): PlanningCoverageView | null {
  const previous = latestPublishedCoverage(db, context.project.id, jobId, context);
  if (!design) return null;
  const persistence = new PlanningCoveragePersistence(db, {
    now: () => 0, assertLease: () => { throw new Error('Read-only intent replay'); }, project: () => context.project,
    plan: () => plan, design: () => design, generation: () => context.intent.basis.restorationGeneration,
  });
  const state = persistence.state(context.project, '', plan, design, previous, context.intent.basis.restorationGeneration);
  const direction = design.materials.find(item => item.stage === 'direction'), architecture = design.materials.find(item => item.stage === 'architecture');
  return { currentChapter: state.basis.chapter, accepted: state.basis.accepted, target: direction?.stage === 'direction' ? direction.content.length : null,
    plannedThroughChapter: state.plannedThroughChapter, remainingPlannedCodePoints: state.remainingPlannedCodePoints, latest: state.previous, usable: state.previousUsable,
    due: evaluatePlanningCoverage(state, design, plan), phaseLabels: architecture?.stage === 'architecture' ? architecture.content.phases.map(({ key, title }) => ({ key, title })) : [],
    setupLabels: architecture?.stage === 'architecture' ? architecture.content.setups.map(({ key, seed }) => ({ key, seed })) : [] };
}
function resultValue(row: Row, scope: Row): BookIntentResult {
  const value: BookIntentResult = { id: String(row.id), projectId: String(row.project_id), jobId: String(row.job_id), scopeId: String(row.scope_id),
    requestId: String(row.request_id), receivedSubmissionId: String(row.received_submission_id), contextHash: String(scope.context_hash),
    submission: parse(row.payload), hash: String(row.hash), createdAt: Number(row.created_at) };
  const { hash: _hash, ...body } = value; need(hash(body) === value.hash); return value;
}
function rawProof(db: DatabaseSync, scope: Row, result: BookIntentResult, lease?: Lease): void {
  const context = parse<BookIntentContext>(scope.context), expected = submissionBinding('book-intent', [context]);
  const request = db.prepare('SELECT * FROM model_requests WHERE project_id=? AND job_id=? AND id=?').get(result.projectId, result.jobId, result.requestId);
  const raw = db.prepare('SELECT * FROM received_model_submissions WHERE project_id=? AND job_id=? AND id=? AND request_id=?')
    .get(result.projectId, result.jobId, result.receivedSubmissionId, result.requestId);
  need(request && raw && request.phase === 'intent' && request.candidate_id === null && request.outcome !== null);
  need(parse<{ status: string }>(request.outcome).status === 'succeeded' && request.finished_at !== null
    && Number(request.created_at) >= Number(scope.created_at) && Number(raw.created_at) >= Number(request.created_at)
    && result.createdAt >= Number(request.finished_at) && result.createdAt >= Number(raw.created_at));
  if (lease) need(request.owner_token === lease.token && request.owner_fence === lease.fence, 'BOOK_INTENT_OWNER_CHANGED');
  const binding = parse<ModelSubmissionBinding>(raw.binding); assertSubmissionBasis(db, request, binding, lease);
  need(same(binding, expected) && canonicalSubmissionJson(binding) === raw.binding && expected.contextHash === scope.context_hash);
  const calls = normalizeReceivedCalls(parse(raw.payload));
  need(calls.payload === raw.payload && calls.payloadHash === raw.payload_hash && calls.bytes === raw.bytes && calls.codePoints === raw.code_points
    && calls.calls.length === 1 && calls.calls[0]!.toolName === 'submit_book_intent' && same(calls.calls[0]!.payload, result.submission));
  validateBookIntentSubmission(result.submission, context);
  const bill = db.prepare('SELECT snapshot FROM billing_requests WHERE project_id=? AND request_id=?').get(result.projectId, result.requestId);
  need(bill); const snapshot = parse<{ jobId?: string; phase?: string; billing?: { activity?: { operation?: string } } }>(bill.snapshot);
  need(snapshot.jobId === result.jobId && snapshot.phase === 'intent' && snapshot.billing?.activity?.operation === 'book-intent');
}
function verifyScope(db: DatabaseSync, row: Row): BookIntentContext {
  const context = parse<BookIntentContext>(row.context); validateBookIntentContext(context);
  const { intent, project } = context, currentStep = writerStep(db, project.id, String(row.job_id));
  need(context.intent.scopeId === row.id && row.id === `intent-${intent.scopeHash}` && intent.scopeHash === row.scope_hash && project.id === row.project_id
    && intent.completionTaskId === row.task_id && intent.stepId === row.step_id && currentStep && currentStep.id === row.step_id
    && currentStep.task_id === row.task_id && isBookIntentWriter(db, project.id, String(row.job_id)));
  const payload = parse<BookCompletionStep['payload']>(currentStep.payload);
  const anchor = db.prepare('SELECT payload,hash FROM book_completion_anchors WHERE id=?').get(currentStep.id!);
  need(anchor && anchor.payload === currentStep.payload && anchor.hash === currentStep.hash && hash(payload) === currentStep.hash
    && payload.settings.goal?.maxBatchChapters === intent.maxContinueChapters);
  const batch = Number(db.prepare("SELECT COUNT(*) n FROM book_completion_steps WHERE task_id=? AND ordinal<=? AND json_extract(payload,'$.purpose') IN ('initial-write','continue-write')")
    .get(row.task_id!, currentStep.ordinal!)!.n); need(intent.batch === batch);
  const job = db.prepare('SELECT * FROM jobs WHERE project_id=? AND id=?').get(project.id, row.job_id!);
  need(job && Number(job.completed_chapters) === Number(job.target_chapters)
    && project.acceptedChapterCount === Number(job.start_chapter) + Number(job.target_chapters) - 1);
  const policy = db.prepare('SELECT payload FROM policy_versions WHERE project_id=? AND hash=?').get(project.id, project.policyHash);
  need(policy && same(parse(policy.payload), project.policy));
  const actualProject = db.prepare('SELECT title,brief,genres FROM projects WHERE id=?').get(project.id);
  need(actualProject && project.title === actualProject.title && project.brief === actualProject.brief && same(project.genres, parse(actualProject.genres)));
  const prefix = planningAcceptedPrefix(db, project.id, project.canonRevision);
  need(same(prefix, intent.basis.accepted) && same(publishedWindows(db, project.id, project.canonRevision, prefix.chapterCount), intent.windows)
    && context.canon.entries.length === 0);
  const planRow = intent.basis.planRevision === null ? null : db.prepare('SELECT payload FROM narrative_plans WHERE project_id=? AND revision=?').get(project.id, intent.basis.planRevision);
  need(intent.basis.planRevision === null || planRow);
  const plan = planRow ? parse<NarrativePlan>(planRow.payload) : null;
  const design = intent.basis.creationRef ? loadCreativeDesign(db, project, intent.basis.creationRef, String(row.job_id)) : null;
  const creativeBinding = loadBoundCreativeDesign(db, project, String(row.job_id));
  const planBinding = db.prepare('SELECT plan_revision FROM narrative_jobs WHERE project_id=? AND job_id=?').get(project.id, row.job_id!);
  need(same(creativeBinding?.ref ?? null, design?.ref ?? null) && planBinding && planBinding.plan_revision === intent.basis.planRevision);
  need(same(context.creative ?? null, design ? creativeRunContext(design, true) : null)
    && same(intent.coverage, historicalCoverage(db, context, String(row.job_id), design, plan)));
  for (const id of canonAncestors(db, project.id, project.canonRevision)) {
    const candidate = parse<Candidate>(db.prepare('SELECT payload FROM candidates WHERE project_id=? AND id=?').get(project.id, id)!.payload);
    if (candidate.chapter >= Number(job.start_chapter)) need(candidate.jobId === row.job_id);
  }
  const previousRow = db.prepare(`SELECT r.id FROM book_intent_results r JOIN book_intent_scopes s ON s.id=r.scope_id
    JOIN book_completion_steps w ON w.id=s.step_id WHERE r.project_id=? AND w.task_id=?
    AND (w.ordinal<? OR (w.ordinal=? AND s.ordinal<?)) ORDER BY w.ordinal DESC,s.ordinal DESC LIMIT 1`)
    .get(project.id, row.task_id!, currentStep.ordinal!, currentStep.ordinal!, row.ordinal!);
  need((intent.previous?.id ?? null) === (previousRow?.id ?? null));
  if (intent.previous) {
    const priorRow = db.prepare('SELECT * FROM book_intent_results WHERE project_id=? AND id=?').get(project.id, intent.previous.id); need(priorRow);
    const priorScope = scopeRow(db, project.id, String(priorRow.scope_id)), prior = resultValue(priorRow, priorScope);
    const priorStep = writerStep(db, project.id, prior.jobId); need(priorStep && priorStep.task_id === row.task_id
      && (Number(priorStep.ordinal) < Number(currentStep.ordinal) || priorStep.id === currentStep.id && Number(priorScope.ordinal) < Number(row.ordinal)));
    need(prior.createdAt <= Number(row.created_at) && same(intent.previous, { id: prior.id, hash: prior.hash, submission: prior.submission }));
    rawProof(db, priorScope, prior);
  }
  need(submissionBinding('book-intent', [context]).contextHash === row.context_hash);
  return context;
}
export function readBookIntentSource(db: DatabaseSync, projectId: string, jobId: string): { result: BookIntentResult; context: BookIntentContext } | null {
  const row = db.prepare('SELECT r.* FROM book_intent_results r JOIN book_intent_scopes s ON s.id=r.scope_id WHERE r.project_id=? AND r.job_id=? ORDER BY s.ordinal DESC LIMIT 1').get(projectId, jobId);
  if (!row) return null;
  const scope = scopeRow(db, projectId, String(row.scope_id)), context = verifyScope(db, scope), result = resultValue(row, scope);
  rawProof(db, scope, result); return { result, context };
}
export function validateBookIntentArchive(db: DatabaseSync, projectId: string): void {
  for (const job of db.prepare('SELECT * FROM jobs WHERE project_id=?').iterate(projectId)) {
    const managed = isBookIntentWriter(db, projectId, String(job.id));
    if (job.phase === 'intent') need(managed && job.completed_chapters === job.target_chapters && job.candidate_id === null && job.status !== 'completed');
    if (managed && job.completed_chapters === job.target_chapters) {
      if (job.status === 'completed') {
        const source = readBookIntentSource(db, projectId, String(job.id));
        need(source && source.result.submission.action !== 'unavailable' && job.phase === 'done');
      } else need(job.phase === 'intent' && job.candidate_id === null);
    }
  }
  for (const request of db.prepare("SELECT * FROM model_requests WHERE project_id=? AND phase='intent'").iterate(projectId)) {
    const job = db.prepare('SELECT start_chapter,target_chapters,completed_chapters FROM jobs WHERE project_id=? AND id=?').get(projectId, request.job_id!);
    need(job && isBookIntentWriter(db, projectId, String(request.job_id)) && job.completed_chapters === job.target_chapters
      && request.chapter === Number(job.start_chapter) + Number(job.target_chapters) && request.candidate_id === null);
  }
  let jobId: unknown = null, ordinal = 0;
  for (const row of db.prepare('SELECT * FROM book_intent_scopes WHERE project_id=? ORDER BY job_id,ordinal').iterate(projectId)) {
    if (row.job_id !== jobId) { jobId = row.job_id; ordinal = 0; }
    need(row.ordinal === ordinal++); verifyScope(db, row);
  }
  for (const row of db.prepare('SELECT * FROM book_intent_results WHERE project_id=?').iterate(projectId)) {
    const scope = scopeRow(db, projectId, String(row.scope_id)), result = resultValue(row, scope);
    need(row.job_id === scope.job_id); rawProof(db, scope, result);
    const event = db.prepare("SELECT type,data FROM events WHERE project_id=? AND job_id=? AND json_extract(data,'$.intentResultId')=?").all(projectId, result.jobId, result.id);
    need(event.length === 1 && event[0]!.type === (result.submission.action === 'unavailable' ? 'job.blocked' : 'job.completed')
      && parse<{intentAction:string}>(event[0]!.data).intentAction === result.submission.action);
  }
}
export interface BookIntentHost {
  now(): number; project(projectId: string): Project; generation(projectId: string): number;
  design(projectId: string, jobId: string): ApprovedCreationDesign | null;
  plan(projectId: string, jobId: string): NarrativePlan | null;
  coverage(projectId: string): PlanningCoverageView | null;
}
export class BookIntentPersistence {
  constructor(readonly db: DatabaseSync, readonly host: BookIntentHost) {}
  writingBasis(projectId: string): string {
    const project = this.host.project(projectId);
    return hash({ canonRevision: project.canonRevision, policyHash: project.policyHash,
      accepted: planningAcceptedPrefix(this.db, projectId, project.canonRevision), generation: this.host.generation(projectId) });
  }
  private capture(job: NovelJob, previous: BookIntentContext['intent']['previous']): BookIntentContext {
    const step = writerStep(this.db, job.projectId, job.id); need(step && isBookIntentWriter(this.db, job.projectId, job.id), 'BOOK_INTENT_NOT_MANAGED');
    const payload = parse<BookCompletionStep['payload']>(step.payload), project = this.host.project(job.projectId);
    need(job.kind === 'append' && job.completedChapters === job.targetChapters && job.candidateId === null
      && project.acceptedChapterCount === job.startChapter + job.targetChapters - 1, 'BOOK_INTENT_NOT_READY');
    const design = this.host.design(job.projectId, job.id), plan = this.host.plan(job.projectId, job.id);
    const accepted = planningAcceptedPrefix(this.db, job.projectId, project.canonRevision), windows = publishedWindows(this.db, job.projectId, project.canonRevision, accepted.chapterCount);
    const input: BookIntentHashInput = { project, canon: { revision: project.canonRevision, entries: [] }, chapter: accepted.chapterCount + 1,
      ...(design ? { creative: creativeRunContext(design, true) } : {}), intent: {
        version: 'book-intent-input-v1', completionTaskId: String(step.task_id), stepId: String(step.id),
        batch: Number(this.db.prepare("SELECT COUNT(*) n FROM book_completion_steps WHERE task_id=? AND ordinal<=? AND json_extract(payload,'$.purpose') IN ('initial-write','continue-write')").get(step.task_id!, step.ordinal!)!.n),
        basis: { canonRevision: project.canonRevision, policyHash: project.policyHash, restorationGeneration: this.host.generation(job.projectId), accepted,
          creationRef: design?.ref ?? null, planRevision: plan?.revision ?? null },
        coverage: this.host.coverage(job.projectId), windows, coverageMode: 'selected-published-windows',
        omitted: { chapters: accepted.chapterCount - new Set(windows.map(item => item.chapter)).size,
          codePoints: accepted.codePoints - windows.reduce((n, item) => n + item.end - item.start, 0) },
        maxContinueChapters: payload.settings.goal!.maxBatchChapters, previous,
      } };
    const scopeHash = bookIntentContextHash(input), context = { ...input, intent: { ...input.intent, scopeId: `intent-${scopeHash}`, scopeHash } } as BookIntentContext;
    validateBookIntentContext(context); return context;
  }
  prepare(job: NovelJob): BookIntentContext {
    need(this.db.isTransaction && job.phase === 'intent');
    const step = writerStep(this.db, job.projectId, job.id); need(step);
    const row = this.db.prepare(`SELECT r.* FROM book_intent_results r JOIN book_intent_scopes s ON s.id=r.scope_id
      JOIN book_completion_steps w ON w.id=s.step_id WHERE r.project_id=? AND w.task_id=? AND w.ordinal<=? ORDER BY w.ordinal DESC,s.ordinal DESC LIMIT 1`)
      .get(job.projectId, step.task_id!, step.ordinal!);
    const prior = row ? resultValue(row, scopeRow(this.db, job.projectId, String(row.scope_id))) : null;
    if (prior) need(prior.jobId !== job.id || prior.submission.action === 'unavailable');
    const context = this.capture(job, prior ? { id: prior.id, hash: prior.hash, submission: prior.submission } : null);
    const old = this.db.prepare('SELECT * FROM book_intent_scopes WHERE id=?').get(context.intent.scopeId);
    if (old) { need(same(parse(old.context), context)); return context; }
    const ordinal = Number(this.db.prepare('SELECT COALESCE(MAX(ordinal),-1)+1 n FROM book_intent_scopes WHERE job_id=?').get(job.id)!.n);
    this.db.prepare('INSERT INTO book_intent_scopes VALUES(?,?,?,?,?,?,?,?,?,?)').run(context.intent.scopeId, job.projectId, job.id,
      context.intent.completionTaskId, context.intent.stepId, ordinal, context.intent.scopeHash, submissionBinding('book-intent', [context]).contextHash, JSON.stringify(context), this.host.now());
    return context;
  }
  current(job: NovelJob, scopeId: string): BookIntentContext {
    const row = scopeRow(this.db, job.projectId, scopeId); need(row.job_id === job.id);
    const context = verifyScope(this.db, row), current = this.capture(job, context.intent.previous);
    need(same(context, current), 'BOOK_INTENT_SCOPE_CHANGED'); return context;
  }
  /** An adopted result survives restoration; its sources must still be exact.
   * Pending responses continue to use current(), including the live generation. */
  resultCurrent(job: NovelJob): BookIntentResult | null {
    const source = readBookIntentSource(this.db, job.projectId, job.id); if (!source) return null;
    need(job.status === 'completed' && job.phase === 'done' && source.result.submission.action !== 'unavailable', 'BOOK_INTENT_NOT_READY');
    const current = this.capture(job, source.context.intent.previous);
    const historicalGeneration = { ...current, intent: { ...current.intent, basis: { ...current.intent.basis,
      restorationGeneration: source.context.intent.basis.restorationGeneration } } };
    need(bookIntentContextHash(historicalGeneration) === source.context.intent.scopeHash, 'BOOK_INTENT_SCOPE_CHANGED');
    return source.result;
  }
  assertRequest(job: NovelJob, binding: ModelSubmissionBinding): void {
    need(binding.operation === 'book-intent' && binding.intentScopeId && job.phase === 'intent', 'INVALID_REQUEST_PREPARATION');
    const context = this.current(job, binding.intentScopeId);
    need(same(binding, submissionBinding('book-intent', [context])), 'INVALID_REQUEST_PREPARATION');
    need(!this.db.prepare('SELECT 1 FROM book_intent_results WHERE scope_id=?').get(binding.intentScopeId), 'BOOK_INTENT_ALREADY_ADOPTED');
  }
  adopt(lease: Lease, job: NovelJob, scopeId: string, submission: BookIntentSubmission): BookIntentResult {
    need(this.db.isTransaction && job.phase === 'intent');
    const context = this.current(job, scopeId), normalized = validateBookIntentSubmission(submission, context), scope = scopeRow(this.db, job.projectId, scopeId);
    need(!this.db.prepare('SELECT 1 FROM book_intent_results WHERE scope_id=?').get(scopeId), 'BOOK_INTENT_ALREADY_ADOPTED');
    const rows = this.db.prepare(`SELECT r.id FROM model_requests r JOIN received_model_submissions s ON s.request_id=r.id
      WHERE r.project_id=? AND r.job_id=? AND r.owner_token=? AND r.owner_fence=? AND r.phase='intent'
      AND json_extract(s.binding,'$.intentScopeId')=? ORDER BY r.rowid DESC`).all(job.projectId, job.id, lease.token, lease.fence, scopeId);
    let proved: BookIntentResult | null = null;
    for (const row of rows) {
      const body = { id: randomUUID(), projectId: job.projectId, jobId: job.id, scopeId, requestId: String(row.id), receivedSubmissionId: String(row.id),
        contextHash: String(scope.context_hash), submission: normalized, createdAt: this.host.now() };
      const result: BookIntentResult = { ...body, hash: hash(body) };
      try { rawProof(this.db, scope, result, lease); proved = result; break; } catch (error) { if (!(error instanceof DomainError)) throw error; }
    }
    need(proved, 'BOOK_INTENT_RAW_REQUIRED');
    this.db.prepare('INSERT INTO book_intent_results VALUES(?,?,?,?,?,?,?,?,?)').run(proved.id, proved.projectId, proved.jobId, scopeId,
      proved.requestId, proved.receivedSubmissionId, JSON.stringify(proved.submission), proved.hash, proved.createdAt);
    return proved;
  }
}
