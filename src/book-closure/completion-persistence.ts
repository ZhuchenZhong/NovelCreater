import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { validateModelBudget } from '../core/model-usage.js';
import type { ModelUsageSummary } from '../core/model-usage.js';
import { BillingPersistence } from '../billing/persistence.js';
import { bookCompletionBillingPredicate } from '../billing/material-connection-recovery.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import type { BookCompletionTask, BookCompletionStep, BookCompletionSettings, BookRepairContext, BookRepairContextV3, BookWritingContext, CreateBookCompletion, BookCompletionExpectation, BookCompletionCreationRestartExpectation } from './completion-types.js';
import type { BookStructureRepairPlanningCompletion } from './structure-repair-planning-types.js';
import type { CreationTransition } from '../creation/persistence.js';
import type { BookIntentResult } from './intent-types.js';
import { readBookIntentSource } from './intent-persistence.js';
import { canonAncestors } from '../canon/persistence.js';
import type { BookReviewTask } from './task-types.js';
import type { NovelJob } from '../core/types.js';
import type { NewRevisionJob } from '../core/store-api.js';
import { BookAggregateReviewPersistence } from './aggregate-review-persistence.js';
import { BookRepairPlanningPersistence } from './repair-planning-persistence.js';
import { need, integer, text, object, digest, validateRepairShape } from './completion-validation.js';
import type { BookAggregateConcern } from './aggregate-review-types.js';
import type { ClosureIssueVersion } from './ledger-types.js';
import { assertBookCompletionStructureExecution } from '../narrative/structure-revision-persistence.js';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
const parse = <T>(v: unknown): T => JSON.parse(String(v)) as T;
function bounded(v: unknown, max = 262144) { const s = JSON.stringify(v); need(Buffer.byteLength(s) <= max, 'BOOK_COMPLETION_INPUT_LIMIT'); return s; }
function problemFingerprint(issues: ClosureIssueVersion[], concerns: BookAggregateConcern[]) {
  return hash({ issues: issues.map(i => [i.title, i.question, i.disposition]).sort(), concerns: concerns.map(c => [c.title, c.detail, c.repair]).sort() });
}
export function validateBookCompletionSettings(v: unknown): asserts v is BookCompletionSettings {
  need(v && typeof v === 'object'); const version = (v as Record<string, unknown>).version;
  object(v, ['version', 'connectionId', 'budget', 'maxRepairRounds', 'maxNoProgressRounds', ...(version === 'book-completion-settings-v2' ? ['goal'] : [])]);
  need(['book-completion-settings-v1', 'book-completion-settings-v2'].includes(String(v.version)) && text(v.connectionId) && integer(v.maxRepairRounds, 1, 100)
    && integer(v.maxNoProgressRounds, 1, 100) && v.maxNoProgressRounds <= v.maxRepairRounds);
  validateModelBudget(v.budget);
  if (version === 'book-completion-settings-v2') {
    object(v.goal, ['kind', 'initialChapters', 'maxWritingBatches', 'maxBatchChapters']);
    need(v.goal.kind === 'write-to-book' && integer(v.goal.initialChapters, 1, 100) && integer(v.goal.maxBatchChapters, 1, 100)
      && v.goal.initialChapters <= v.goal.maxBatchChapters && integer(v.goal.maxWritingBatches, 1, 1000));
  }
}
function validateStepPayload(s: BookCompletionStep) {
  const p = s.payload; validateBookCompletionSettings(p.settings);
  if (p.version === 'book-completion-step-v3') {
    object(p, ['version', 'settings', 'basisHash', 'manuscriptHash', 'repair', 'purpose', 'intentSource']);
    need(digest(p.basisHash) && digest(p.manuscriptHash) && p.repair?.version === 'book-completion-repair-v3' && p.intentSource === null && s.ordinal > 0);
    validateRepairShape(p.repair);
    need(s.kind === (p.repair.structure.execution === 'writer' ? 'write' : 'publication')
      && p.purpose === (s.kind === 'write' ? 'repair-write' : 'repair-publication')); return;
  }
  const v2 = p.settings.version === 'book-completion-settings-v2';
  object(p, ['version', 'settings', 'basisHash', 'manuscriptHash', 'repair', ...(v2 ? ['purpose', 'intentSource'] : [])]);
  need(p.version === (v2 ? 'book-completion-step-v2' : 'book-completion-step-v1')
    && /^[a-f0-9]{64}$/u.test(p.basisHash) && /^[a-f0-9]{64}$/u.test(p.manuscriptHash));
  if (p.repair !== null) validateRepairShape(p.repair);
  if (!v2) { need(s.kind === (s.ordinal % 2 ? 'write' : 'review')); return; }
  need(['initial-write', 'continue-write', 'repair-write', 'review'].includes(String(p.purpose))
    && s.kind === (p.purpose === 'review' ? 'review' : 'write') && (p.repair !== null) === (p.purpose === 'repair-write'));
  if (p.intentSource !== null) { object(p.intentSource, ['jobId', 'resultId', 'resultHash']); need(text(p.intentSource.jobId) && text(p.intentSource.resultId)
    && /^[a-f0-9]{64}$/u.test(p.intentSource.resultHash)); }
  if (p.purpose === 'initial-write') need(s.ordinal === 0 && p.intentSource === null);
  if (p.purpose === 'continue-write') need(s.ordinal > 0 && p.intentSource !== null);
  if (p.purpose === 'repair-write') need(s.ordinal > 0 && p.intentSource === null);
}
const isBatch = (s: BookCompletionStep) => s.payload.purpose === 'initial-write' || s.payload.purpose === 'continue-write';
function step(row: Row): BookCompletionStep {
  const payload = parse<BookCompletionStep['payload']>(row.payload);
  need(hash(payload) === row.hash);
  return { id: String(row.id), projectId: String(row.project_id), taskId: String(row.task_id), ordinal: Number(row.ordinal),
    kind: row.kind as BookCompletionStep['kind'], childId: String(row.child_id), payload, hash: String(row.hash), createdAt: Number(row.created_at) };
}
function steps(db: DatabaseSync, taskId: string, anchors = false) {
  return db.prepare(`SELECT * FROM ${anchors ? 'book_completion_anchors' : 'book_completion_steps'} WHERE task_id=? ORDER BY ordinal`).all(taskId).map(step);
}
function taskRow(db: DatabaseSync, projectId: string, taskId: string) {
  const row = db.prepare('SELECT * FROM book_completion_tasks WHERE project_id=? AND id=?').get(projectId, taskId);
  need(row, 'BOOK_COMPLETION_NOT_FOUND'); return row;
}
export function bookCompletionUsage(db: DatabaseSync, projectId: string, taskId: string): ModelUsageSummary {
  const usage: ModelUsageSummary = { totalRequests: 0, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 0, knownOutputTokens: 0 };
  const billing = new BillingPersistence(db);
  // Retained anchors and retained billing, never the replaceable job/request projection.
  for (const row of db.prepare(`SELECT request_id FROM billing_requests WHERE project_id=? AND ${bookCompletionBillingPredicate()}`)
    .iterate(projectId, taskId)) {
    const bill = billing.get(String(row.request_id)); usage.totalRequests++;
    if (bill.status === 'pending') usage.pendingRequests++;
    if (bill.usage.status === 'unknown') usage.unknownRequests++;
    else { usage.knownInputTokens += bill.usage.inputTokens; usage.knownOutputTokens += bill.usage.outputTokens; }
  }
  need(Object.values(usage).every(v => integer(v)), 'BOOK_COMPLETION_USAGE_INVALID'); return usage;
}
function budgetAvailable(settings: BookCompletionSettings, usage: ModelUsageSummary) {
  need(usage.totalRequests < settings.budget.maxRequests, 'BOOK_COMPLETION_REQUEST_LIMIT');
  need(settings.budget.unknownUsagePolicy !== 'stop' || !usage.unknownRequests && !usage.pendingRequests, 'BOOK_COMPLETION_USAGE_UNKNOWN');
  need(settings.budget.maxTotalTokens === undefined || usage.knownInputTokens + usage.knownOutputTokens < settings.budget.maxTotalTokens, 'BOOK_COMPLETION_TOKEN_LIMIT');
}
function completeHistory(db: DatabaseSync, row: Row) {
  const local = steps(db, String(row.id)), retained = steps(db, String(row.id), true), settings = parse(row.settings);
  need(local.length > 0 && hash(local) === hash(retained), 'BOOK_COMPLETION_HISTORY_MISSING');
  for (const [i, s] of local.entries()) need(s.ordinal === i && s.projectId === row.project_id && hash(s.payload.settings) === hash(settings), 'BOOK_COMPLETION_HISTORY_MISSING');
  return local;
}
/** Called within the same request-admission transaction, for all three providers. */
export function assertBookCompletionChild(db: DatabaseSync, projectId: string, kind: 'review' | 'write', childId: string, connectionId?: string) {
  const anchor = db.prepare('SELECT * FROM book_completion_anchors WHERE project_id=? AND kind=? AND child_id=?').get(projectId, kind, childId);
  if (!anchor) {
    need(!db.prepare('SELECT 1 FROM book_completion_steps WHERE project_id=? AND kind=? AND child_id=?').get(projectId, kind, childId), 'BOOK_COMPLETION_HISTORY_MISSING');
    return;
  }
  const row = taskRow(db, projectId, String(anchor.task_id)), all = completeHistory(db, row), last = all.at(-1)!;
  need(row.status === 'running' && last.kind === kind && last.childId === childId, 'BOOK_COMPLETION_NOT_RUNNING');
  const settings = parse<BookCompletionSettings>(row.settings);
  if (connectionId !== undefined) need(settings.connectionId === connectionId, 'BOOK_COMPLETION_CONNECTION_FIXED');
}
export function assertBookCompletionRequest(db: DatabaseSync, projectId: string, kind: 'review' | 'write', childId: string, connectionId: string) {
  assertBookCompletionChild(db, projectId, kind, childId, connectionId);
  const anchor = db.prepare('SELECT task_id FROM book_completion_anchors WHERE project_id=? AND kind=? AND child_id=?').get(projectId, kind, childId);
  if (anchor) { const row = taskRow(db, projectId, String(anchor.task_id)); budgetAvailable(parse(row.settings), bookCompletionUsage(db, projectId, String(row.id))); }
}
export function assertBookCompletionBudget(db: DatabaseSync, projectId: string, kind: 'review' | 'write', childId: string, budget: unknown) {
  const anchor = db.prepare('SELECT payload FROM book_completion_anchors WHERE project_id=? AND kind=? AND child_id=?').get(projectId, kind, childId);
  if (anchor) need(hash(parse<BookCompletionStep['payload']>(anchor.payload).settings.budget) === hash(budget), 'BOOK_COMPLETION_BUDGET_FIXED');
}
export function assertBookCompletionConnection(db: DatabaseSync, projectId: string, kind: 'review' | 'write', childId: string, connectionId: string) {
  const anchor = db.prepare('SELECT payload FROM book_completion_anchors WHERE project_id=? AND kind=? AND child_id=?').get(projectId, kind, childId);
  if (anchor) need(parse<BookCompletionStep['payload']>(anchor.payload).settings.connectionId === connectionId, 'BOOK_COMPLETION_CONNECTION_FIXED');
}
function manuscriptHash(db: DatabaseSync, projectId: string) {
  return hash(db.prepare(`SELECT a.chapter,json_extract(c.payload,'$.textHash') text_hash FROM accepted a JOIN candidates c ON c.id=a.candidate_id
    WHERE a.project_id=? ORDER BY a.chapter`).all(projectId));
}
function historicalManuscriptHash(db: DatabaseSync, projectId: string, canonRevision: number) {
  const rows = [...canonAncestors(db, projectId, canonRevision)].map(id => {
    const r = db.prepare("SELECT json_extract(payload,'$.chapter') chapter,json_extract(payload,'$.textHash') text_hash FROM candidates WHERE project_id=? AND id=?").get(projectId, id); need(r); return r;
  }).sort((a, b) => Number(a.chapter) - Number(b.chapter)); return hash(rows);
}
function intentTransition(db: DatabaseSync, projectId: string, current: BookCompletionStep, prior: BookCompletionStep) {
  need(isBatch(prior) && prior.kind === 'write' && prior.ordinal + 1 === current.ordinal && prior.taskId === current.taskId
    && current.payload.settings.goal, 'BOOK_COMPLETION_INTENT_SOURCE_CHANGED');
  const source = readBookIntentSource(db, projectId, prior.childId), link = current.payload.intentSource;
  need(source && link && hash(link) === hash({ jobId: prior.childId, resultId: source.result.id, resultHash: source.result.hash })
    && source.context.intent.completionTaskId === current.taskId && source.context.intent.stepId === prior.id
    && source.context.intent.maxContinueChapters === current.payload.settings.goal.maxBatchChapters
    && source.result.submission.action === (current.kind === 'review' ? 'begin-review' : 'continue-writing'), 'BOOK_COMPLETION_INTENT_SOURCE_CHANGED');
  need(current.payload.manuscriptHash === historicalManuscriptHash(db, projectId, source.context.intent.basis.canonRevision), 'BOOK_COMPLETION_INTENT_SOURCE_CHANGED');
  if (current.kind === 'write') {
    const basis = source.context.intent.basis;
    need(current.payload.basisHash === hash({ canonRevision: basis.canonRevision, policyHash: basis.policyHash,
      accepted: basis.accepted, generation: basis.restorationGeneration }), 'BOOK_COMPLETION_INTENT_SOURCE_CHANGED');
  }
  return source;
}
function event(db: DatabaseSync, projectId: string, taskId: string, type: string, data: Record<string, unknown>, now: number) {
  const n = Number(db.prepare('SELECT COALESCE(MAX(sequence),0)+1 n FROM book_completion_events WHERE task_id=?').get(taskId)!.n);
  db.prepare('INSERT INTO book_completion_events VALUES(?,?,?,?,?,?)').run(taskId, projectId, n, type, bounded(data, 16384), now);
}
function state(db: DatabaseSync, row: Row, status: BookCompletionTask['status'], reason: string | null, now: number, generation = Number(row.generation)) {
  need(reason === null || text(reason, 2000)); const fence = Number(row.fence) + 1; need(integer(fence));
  db.prepare('UPDATE book_completion_tasks SET status=?,reason=?,fence=?,generation=?,updated_at=? WHERE id=?').run(status, reason, fence, generation, now, row.id!);
  event(db, String(row.project_id), String(row.id), `completion.${status}`, { status, reason, fence, generation }, now);
}
export interface BookCompletionCreationRestartRecord {
  version: 'book-completion-creation-restart-v1'; expected: BookCompletionCreationRestartExpectation;
  requestId: string; creation: { revision: number; hash: string }; fence: number; generation: number;
}
function validateCreationRestartRecord(db: DatabaseSync, projectId: string, value: unknown): asserts value is BookCompletionCreationRestartRecord {
  object(value, ['version', 'expected', 'requestId', 'creation', 'fence', 'generation']);
  object(value.expected, ['fence', 'generation', 'stepId', 'stepHash', 'jobId']);
  object(value.creation, ['revision', 'hash']);
  const expected = value.expected, creation = value.creation;
  need(value.version === 'book-completion-creation-restart-v1' && typeof value.requestId === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value.requestId)
    && integer(expected.fence) && integer(expected.generation) && text(expected.stepId) && digest(expected.stepHash) && text(expected.jobId)
    && integer(creation.revision, 1) && digest(creation.hash) && integer(value.fence) && value.fence === expected.fence + 1
    && integer(value.generation) && value.generation === expected.generation, 'CREATION_RESTART_CONFLICT');
  const row = db.prepare('SELECT job_id,payload FROM creation_versions WHERE project_id=? AND revision=?').get(projectId, creation.revision);
  need(row, 'CREATION_RESTART_CONFLICT');
  const transition = parse<CreationTransition>(row.payload);
  need(row.job_id === expected.jobId && transition.projectId === projectId && transition.jobId === expected.jobId
    && transition.version === 'creation-transition-v3' && transition.kind === 'restart' && transition.revision === creation.revision
    && transition.hash === creation.hash && transition.restart?.id === value.requestId
    && transition.restart.expected.generation === value.generation, 'CREATION_RESTART_CONFLICT');
}
function settled(db: DatabaseSync, s: BookCompletionStep) {
  if (s.kind === 'publication') return;
  if (s.kind === 'review') {
    need(!db.prepare('SELECT 1 FROM book_review_request_authorities WHERE task_id=? AND closed_at IS NULL').get(s.childId), 'BOOK_COMPLETION_SETTLEMENT_PENDING');
    need(!db.prepare('SELECT 1 FROM book_review_requests WHERE task_id=? AND outcome IS NULL').get(s.childId), 'BOOK_COMPLETION_SETTLEMENT_PENDING');
  } else {
    need(!db.prepare('SELECT 1 FROM model_requests WHERE job_id=? AND outcome IS NULL').get(s.childId), 'BOOK_COMPLETION_SETTLEMENT_PENDING');
    for (const table of ['capacity_model_channels', 'capacity_output_channels']) need(!db.prepare(`SELECT 1 FROM ${table} c JOIN model_requests r ON r.id=c.request_id
      WHERE r.job_id=? AND c.closed_at IS NULL`).get(s.childId), 'BOOK_COMPLETION_SETTLEMENT_PENDING');
    need(!db.prepare('SELECT 1 FROM capacity_extension_channels c JOIN extension_calls r ON r.id=c.call_id WHERE r.job_id=?').get(s.childId), 'BOOK_COMPLETION_SETTLEMENT_PENDING');
  }
}
export interface BookCompletionHost {
  now(): number; generation(projectId: string): number; assertAvailable(projectId: string): void;
  createReview(projectId: string, requestId: string, settings: BookCompletionSettings): BookReviewTask;
  review(projectId: string, taskId: string): BookReviewTask;
  aggregate: Pick<BookAggregateReviewPersistence, 'repairSource' | 'progress'>;
  planning: Pick<BookRepairPlanningPersistence, 'progress' | 'completedSource'>;
  createAppend(projectId: string, chapters: number, settings: BookCompletionSettings): NovelJob;
  createRevision(projectId: string, input: NewRevisionJob): NovelJob;
  createStructure(projectId: string, reviewStep: BookCompletionStep, planning: BookStructureRepairPlanningCompletion, settings: BookCompletionSettings):
    { kind: 'write' | 'publication'; childId: string; structure: BookRepairContextV3['structure'] };
  assertStructure(projectId: string, repair: BookRepairContextV3, childId: string, kind: 'write' | 'publication', live?: boolean): void;
  job(projectId: string, jobId: string): NovelJob;
  writingBasis(projectId: string): string;
  intentResult(projectId: string, jobId: string): BookIntentResult | null;
  intentCurrent(projectId: string, jobId: string): boolean;
}
export class BookCompletionPersistence {
  constructor(readonly db: DatabaseSync, readonly host: BookCompletionHost) {}
  private write() { need(this.db.isTransaction, 'BOOK_COMPLETION_TRANSACTION_REQUIRED'); }
  /** Historical routing only: avoid loading current review proof or whole
   * billing receipts merely to recover the parent's original local connection. */
  connectionRecoveryTarget(projectId: string, taskId: string): string {
    const row = taskRow(this.db, projectId, taskId), settings = parse(row.settings);
    validateBookCompletionSettings(settings);
    need(row.request_hash === hash(settings) && taskId === `completion-${hash({ projectId, requestId: row.request_id })}`,
      'BOOK_COMPLETION_HISTORY_MISSING');
    return settings.connectionId;
  }
  private own(projectId: string, taskId: string, expected?: BookCompletionExpectation) {
    this.host.assertAvailable(projectId); const row = taskRow(this.db, projectId, taskId);
    need(Number(row.generation) === this.host.generation(projectId), 'BOOK_COMPLETION_RESTORED');
    if (expected) need(row.fence === expected.fence && row.generation === expected.generation, 'BOOK_COMPLETION_OWNER_CHANGED');
    return row;
  }
  /** Resolve only the original initial-writing owner. Child design eligibility
   * is checked by the store before the same transaction appends its restart. */
  creationRestartTarget(projectId: string, taskId: string, expected?: BookCompletionCreationRestartExpectation) {
    const row = this.own(projectId, taskId, expected), all = completeHistory(this.db, row), settings = parse<BookCompletionSettings>(row.settings);
    validateBookCompletionSettings(settings);
    need(row.request_hash === hash(settings) && text(row.request_id) && taskId === `completion-${hash({ projectId, requestId: row.request_id })}`,
      'BOOK_COMPLETION_HISTORY_MISSING');
    if (!['paused', 'cancelled'].includes(String(row.status)) || !settings.goal || all.length !== 1) return null;
    const current = all[0]!; validateStepPayload(current);
    if (current.kind !== 'write' || current.ordinal !== 0 || current.payload.purpose !== 'initial-write') return null;
    if (this.db.prepare("SELECT 1 FROM book_completion_tasks WHERE project_id=? AND id<>? AND status IN ('running','paused')").get(projectId, taskId)) return null;
    if (this.db.prepare('SELECT 1 FROM accepted WHERE project_id=? LIMIT 1').get(projectId)
      || this.db.prepare('SELECT 1 FROM book_intent_scopes WHERE project_id=? LIMIT 1').get(projectId)
      || this.db.prepare('SELECT 1 FROM book_review_tasks WHERE project_id=? LIMIT 1').get(projectId)) return null;
    const target = { fence: Number(row.fence), generation: Number(row.generation), stepId: current.id, stepHash: current.hash, jobId: current.childId };
    if (expected) need(hash(expected) === hash(target), 'BOOK_COMPLETION_OWNER_CHANGED');
    need(this.writing(projectId, current.childId), 'BOOK_COMPLETION_HISTORY_MISSING');
    return { expected: target, step: current };
  }
  creationRestartRecord(projectId: string, taskId: string, requestId: string): BookCompletionCreationRestartRecord | null {
    this.own(projectId, taskId);
    const rows = this.db.prepare("SELECT data FROM book_completion_events WHERE project_id=? AND task_id=? AND type='completion.creation-restarted' AND json_extract(data,'$.requestId')=?")
      .all(projectId, taskId, requestId);
    need(rows.length <= 1, 'CREATION_RESTART_CONFLICT');
    if (!rows.length) return null;
    const record = parse<unknown>(rows[0]!.data); validateCreationRestartRecord(this.db, projectId, record);
    const parent = taskRow(this.db, projectId, taskId), all = completeHistory(this.db, parent), initial = all[0];
    need(record.generation === parent.generation, 'BOOK_COMPLETION_RESTORED');
    need(initial && initial.id === record.expected.stepId && initial.hash === record.expected.stepHash && initial.childId === record.expected.jobId
      && initial.payload.purpose === 'initial-write', 'CREATION_RESTART_CONFLICT');
    return record;
  }
  recordCreationRestart(projectId: string, taskId: string, expected: BookCompletionCreationRestartExpectation, requestId: string,
    creation: { revision: number; hash: string }): BookCompletionTask {
    this.write(); const target = this.creationRestartTarget(projectId, taskId, expected);
    need(target, 'CREATION_RESTART_UNAVAILABLE');
    settled(this.db, target.step);
    need(bookCompletionUsage(this.db, projectId, taskId).pendingRequests === 0, 'BOOK_COMPLETION_SETTLEMENT_PENDING');
    need(!this.creationRestartRecord(projectId, taskId, requestId), 'CREATION_RESTART_CONFLICT');
    const record: BookCompletionCreationRestartRecord = { version: 'book-completion-creation-restart-v1', expected, requestId, creation,
      fence: expected.fence + 1, generation: expected.generation };
    validateCreationRestartRecord(this.db, projectId, record);
    const now = this.host.now();
    this.db.prepare("UPDATE book_completion_tasks SET status='paused',reason='creation-restart-prepared',fence=?,updated_at=? WHERE id=?")
      .run(record.fence, now, taskId);
    event(this.db, projectId, taskId, 'completion.creation-restarted', record as unknown as Record<string, unknown>, now);
    return this.get(projectId, taskId);
  }
  get(projectId: string, taskId: string): BookCompletionTask {
    const row = taskRow(this.db, projectId, taskId), all = steps(this.db, taskId), last = all.at(-1) ?? null;
    const current = last?.kind === 'review' ? this.host.review(projectId, last.childId).current : last ? manuscriptHash(this.db, projectId) === last.payload.manuscriptHash : false;
    return { id: taskId, projectId, requestId: String(row.request_id), settings: parse(row.settings), status: row.status as BookCompletionTask['status'],
      reason: row.reason === null ? null : String(row.reason), fence: Number(row.fence), generation: Number(row.generation), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
      current, step: last, repairRounds: steps(this.db, taskId, true).filter(s => s.payload.repair !== null).length,
      writingBatches: steps(this.db, taskId, true).filter(isBatch).length, usage: bookCompletionUsage(this.db, projectId, taskId) };
  }
  list(projectId: string) { return this.db.prepare('SELECT id FROM book_completion_tasks WHERE project_id=? ORDER BY created_at DESC,id DESC LIMIT 100').all(projectId).map(row => this.get(projectId, String(row.id))); }
  private add(row: Row, kind: BookCompletionStep['kind'], childId: string, basisHash: string, repair: BookRepairContext | null,
    purpose: NonNullable<BookCompletionStep['payload']['purpose']> = kind === 'review' ? 'review' : 'repair-write',
    intentSource: BookCompletionStep['payload']['intentSource'] = null, originalManuscriptHash?: string) {
    const taskId = String(row.id), projectId = String(row.project_id), ordinal = steps(this.db, taskId).length;
    const settings = parse<BookCompletionSettings>(row.settings), v2 = settings.version === 'book-completion-settings-v2';
    const structural = repair?.version === 'book-completion-repair-v3';
    const payload: BookCompletionStep['payload'] = { version: structural ? 'book-completion-step-v3' : v2 ? 'book-completion-step-v2' : 'book-completion-step-v1', settings, basisHash,
      manuscriptHash: originalManuscriptHash ?? manuscriptHash(this.db, projectId), repair, ...(v2 || structural ? { purpose, intentSource } : {}) };
    validateStepPayload({ ordinal, kind, payload } as BookCompletionStep);
    const id = `${taskId}:${ordinal}`, args = [id, projectId, taskId, ordinal, kind, childId, bounded(payload), hash(payload), this.host.now()] as const;
    this.db.prepare('INSERT INTO book_completion_steps VALUES(?,?,?,?,?,?,?,?,?)').run(...args);
    this.db.prepare('INSERT INTO book_completion_anchors VALUES(?,?,?,?,?,?,?,?,?)').run(...args);
    const fence = Number(row.fence) + 1; need(integer(fence));
    this.db.prepare('UPDATE book_completion_tasks SET fence=?,updated_at=? WHERE id=?').run(fence, this.host.now(), taskId);
    event(this.db, projectId, taskId, 'completion.child-created', { ordinal, kind, childId, stepHash: hash(payload), fence }, this.host.now());
  }
  create(projectId: string, input: CreateBookCompletion) {
    this.write(); this.host.assertAvailable(projectId);
    object(input, ['requestId', 'connectionId', 'budget', 'maxRepairRounds', 'maxNoProgressRounds', ...(Object.hasOwn(input, 'goal') ? ['goal'] : [])]); need(text(input.requestId));
    const { requestId, ...options } = input, settings: BookCompletionSettings = { version: input.goal ? 'book-completion-settings-v2' : 'book-completion-settings-v1', ...options }; validateBookCompletionSettings(settings);
    const requestHash = hash(settings), old = this.db.prepare('SELECT id,request_hash FROM book_completion_tasks WHERE project_id=? AND request_id=?').get(projectId, requestId);
    if (old) { need(old.request_hash === requestHash, 'BOOK_COMPLETION_REQUEST_CONFLICT'); return this.get(projectId, String(old.id)); }
    need(!this.db.prepare("SELECT 1 FROM book_completion_tasks WHERE project_id=? AND status IN ('running','paused')").get(projectId), 'BOOK_COMPLETION_EXISTS');
    need(!this.db.prepare("SELECT 1 FROM jobs WHERE project_id=? AND status NOT IN ('completed','cancelled')").get(projectId), 'JOB_EXISTS');
    const id = `completion-${hash({ projectId, requestId })}`, now = this.host.now(), generation = this.host.generation(projectId);
    need(!this.db.prepare('SELECT 1 FROM book_completion_anchors WHERE task_id=?').get(id), 'BOOK_COMPLETION_HISTORY_MISSING');
    this.db.prepare("INSERT INTO book_completion_tasks VALUES(?,?,?,?,?,'running',NULL,0,?,?,?)").run(id, projectId, requestId, requestHash, bounded(settings, 16384), generation, now, now);
    event(this.db, projectId, id, 'completion.created', { settingsHash: requestHash, fence: 0, generation }, now);
    if (settings.goal) {
      const basisHash = this.host.writingBasis(projectId), writer = this.host.createAppend(projectId, settings.goal.initialChapters, settings);
      this.add(taskRow(this.db, projectId, id), 'write', writer.id, basisHash, null, 'initial-write');
    } else {
      const review = this.host.createReview(projectId, `completion:${id}:0`, settings);
      this.add(taskRow(this.db, projectId, id), 'review', review.id, review.basis.basisHash, null);
    }
    return this.get(projectId, id);
  }
  pause(projectId: string, taskId: string, reason = 'user-paused', expected?: BookCompletionExpectation) {
    this.write(); const row = this.own(projectId, taskId, expected);
    if (row.status === 'running') state(this.db, row, 'paused', reason, this.host.now()); return this.get(projectId, taskId);
  }
  cancel(projectId: string, taskId: string) {
    this.write(); const row = this.own(projectId, taskId);
    if (!['completed', 'cancelled'].includes(String(row.status))) state(this.db, row, 'cancelled', 'user-cancelled', this.host.now()); return this.get(projectId, taskId);
  }
  private paidLocalPublication(projectId: string, last: BookCompletionStep): boolean {
    if (last.kind === 'publication') {
      const repair = this.repair(projectId, last.childId, 'publication');
      return repair?.version === 'book-completion-repair-v3' && repair.structure.outputCount === 0;
    }
    if (last.kind !== 'review') return false;
    const review = this.host.review(projectId, last.childId);
    if (!review.current || review.status === 'cancelled' || review.status === 'stale') return false;
    const run = this.db.prepare('SELECT id FROM book_review_closure_runs WHERE task_id=?').get(last.childId);
    if (!run || !this.host.aggregate.progress(projectId, String(run.id)).finalResultId) return false;
    const source = this.host.aggregate.repairSource(projectId, String(run.id)), plan = source.result.submission.repairPlan;
    if (plan?.version !== 'book-repair-plan-v3') return false;
    const completed = this.host.planning.completedSource(projectId, String(run.id));
    return completed?.descriptor.version === 'book-repair-planning-completion-v2'
      && completed.descriptor.finalChapterCount === plan.action.startChapter - 1;
  }
  localPublicationReady(projectId: string, taskId: string): boolean {
    const row = taskRow(this.db, projectId, taskId);
    if (row.status !== 'paused') return false;
    try {
      this.own(projectId, taskId);
      const history = completeHistory(this.db, row), last = history.at(-1)!;
      if (last.kind !== 'review' || this.host.review(projectId, last.childId).status !== 'paused') return false;
      const usage = bookCompletionUsage(this.db, projectId, taskId);
      if (usage.pendingRequests !== 0) return false;
      try { budgetAvailable(parse(row.settings), usage); return false; }
      catch (error) {
        if (!(error instanceof DomainError)
          || !['BOOK_COMPLETION_REQUEST_LIMIT', 'BOOK_COMPLETION_TOKEN_LIMIT', 'BOOK_COMPLETION_USAGE_UNKNOWN'].includes(error.code)) throw error;
      }
      settled(this.db, last);
      return this.paidLocalPublication(projectId, last);
    } catch (error) {
      // A read-only availability hint never grants adoption or recovery rights.
      // The mutating resume/advance path rechecks all original evidence.
      if (error instanceof DomainError) return false;
      throw error;
    }
  }
  resume(projectId: string, taskId: string) {
    this.write(); const row = this.own(projectId, taskId); need(row.status === 'paused', 'BOOK_COMPLETION_NOT_RESUMABLE');
    const history = completeHistory(this.db, row), usage = bookCompletionUsage(this.db, projectId, taskId);
    try { budgetAvailable(parse(row.settings), usage); }
    catch (error) {
      // Resuming an already paid deletion must not require another model-call
      // allowance. Advance still verifies and publishes locally; every following
      // review or writer keeps the original request-admission budget checks.
      if (!(error instanceof DomainError)
        || !['BOOK_COMPLETION_REQUEST_LIMIT', 'BOOK_COMPLETION_TOKEN_LIMIT', 'BOOK_COMPLETION_USAGE_UNKNOWN'].includes(error.code)
        || usage.pendingRequests !== 0 || !this.paidLocalPublication(projectId, history.at(-1)!)) throw error;
      settled(this.db, history.at(-1)!);
    }
    state(this.db, row, 'running', null, this.host.now()); return this.get(projectId, taskId);
  }
  advance(projectId: string, taskId: string, expected: BookCompletionExpectation) {
    this.write(); const row = this.own(projectId, taskId, expected);
    need(row.status === 'running', 'BOOK_COMPLETION_NOT_RUNNING');
    const all = completeHistory(this.db, row), last = all.at(-1)!, settings = parse<BookCompletionSettings>(row.settings);
    const pause = (reason: string) => { state(this.db, row, 'paused', reason, this.host.now()); return this.get(projectId, taskId); };
    if (last.kind === 'review') {
      const review = this.host.review(projectId, last.childId);
      if (['queued', 'running'].includes(review.status)) return this.get(projectId, taskId);
      settled(this.db, last);
      if (!review.current) return pause('book-review-source-changed');
      const run = this.db.prepare('SELECT id FROM book_review_closure_runs WHERE task_id=?').get(review.id);
      if (!run) return pause(review.reason ?? 'book-review-incomplete');
      const progress = this.host.aggregate.progress(projectId, String(run.id));
      if (!progress.finalResultId) return pause(review.reason ?? 'book-review-incomplete');
      if (progress.gateAllowed && progress.finalVerdict === 'complete') {
        state(this.db, row, 'completed', 'current-manuscript-review-passed', this.host.now()); return this.get(projectId, taskId);
      }
      const source = this.host.aggregate.repairSource(projectId, String(run.id)), plan = source.result.submission.repairPlan;
      if (!plan || !['needs-writing', 'needs-revision'].includes(source.result.submission.verdict)) return pause('book-repair-plan-unavailable');
      if (!source.input.scope.hostChecks.sourceCoverageValid || source.issues.some(issue => issue.disposition === 'unavailable')) return pause('book-review-evidence-unavailable');
      let planning: ReturnType<BookRepairPlanningPersistence['completedSource']> = null;
      if (plan.version === 'book-repair-plan-v2' || plan.version === 'book-repair-plan-v3') {
        const progress = this.host.planning.progress(projectId, source.run.id);
        if (!progress.ready) return pause(progress.unavailableTargets > 0 ? 'book-repair-planning-unavailable' : 'book-repair-planning-incomplete');
        planning = this.host.planning.completedSource(projectId, source.run.id);
        need(planning && source.targets && progress.resultSetHash === planning.descriptor.resultSetHash
          && hash(planning.descriptor.targetSet) === hash(source.targets.commitment)
          && planning.descriptor.taskId === source.run.taskId && planning.descriptor.runId === source.run.id
          && planning.descriptor.basisHash === source.run.basisHash && planning.descriptor.finalResultId === source.result.id
          && planning.descriptor.finalResultHash === source.result.hash, 'BOOK_COMPLETION_REPAIR_SOURCE_CHANGED');
      }
      const writes = all.filter(s => s.payload.repair !== null); if (writes.length >= settings.maxRepairRounds) return pause('book-repair-round-limit');
      const currentProblems = problemFingerprint(source.issues, source.concerns); let repeated = 0;
      // Compact descriptors and copied historical arrays are never independent
      // authority for the no-progress guard. Reopen each actual adopted source.
      for (const previous of writes.toReversed()) {
        const repair = this.repair(projectId, previous.childId, previous.kind === 'publication' ? 'publication' : 'write'); need(repair);
        const original = this.host.aggregate.repairSource(projectId, repair.source.runId);
        if (problemFingerprint(original.issues, original.concerns) !== currentProblems) break; repeated++;
      }
      if (repeated >= settings.maxNoProgressRounds) return pause('book-repair-no-progress');
      // Fully paid deletion planning can publish locally at the exact request
      // limit. The following review/writer still needs ordinary admission.
      if (!(plan.version === 'book-repair-plan-v3' && planning?.descriptor.version === 'book-repair-planning-completion-v2'
        && planning.descriptor.finalChapterCount === plan.action.startChapter - 1))
        budgetAvailable(settings, bookCompletionUsage(this.db, projectId, taskId));
      let expectedCandidateId: string | null = null;
      if (plan.action.kind !== 'append') {
        const current = this.db.prepare('SELECT candidate_id FROM accepted WHERE project_id=? AND chapter=?').get(projectId, plan.action.startChapter);
        need(current, 'BOOK_REVIEW_SOURCE_CHANGED'); expectedCandidateId = String(current.candidate_id);
      }
      const common = { completionTaskId: taskId, round: writes.length + 1,
        source: { taskId: review.id, runId: String(run.id), resultId: source.result.id, resultHash: source.result.hash, basisHash: review.basis.basisHash },
        expectedCandidateId };
      if (plan.version === 'book-repair-plan-v3') {
        need(planning?.descriptor.version === 'book-repair-planning-completion-v2' && source.targets, 'BOOK_COMPLETION_REPAIR_SOURCE_CHANGED');
        const execution = this.host.createStructure(projectId, last, planning.descriptor, settings);
        const repair: BookRepairContextV3 = { ...common, version: 'book-completion-repair-v3', plan,
          targets: source.targets.commitment, planning: planning.descriptor, problemFingerprint: currentProblems,
          structure: execution.kind === 'write' ? { ...execution.structure, targetDocumentVersion: 2 } : execution.structure };
        validateRepairShape(repair); bounded(repair);
        this.add(row, execution.kind, execution.childId, review.basis.basisHash, repair,
          execution.kind === 'write' ? 'repair-write' : 'repair-publication', null, last.payload.manuscriptHash);
        this.host.assertStructure(projectId, repair, execution.childId, execution.kind);
        return this.get(projectId, taskId);
      }
      need(plan.version === 'book-repair-plan-v1' || planning?.descriptor.version === 'book-repair-planning-completion-v1', 'BOOK_COMPLETION_REPAIR_SOURCE_CHANGED');
      const repair: BookRepairContext = plan.version === 'book-repair-plan-v1'
        ? { ...common, version: 'book-completion-repair-v1', plan, issues: source.issues, concerns: source.concerns }
        : { ...common, version: 'book-completion-repair-v2', plan, targets: source.targets!.commitment,
          planning: planning!.descriptor as import('./repair-planning-persistence.js').BookRepairPlanningCompletion, problemFingerprint: currentProblems };
      validateRepairShape(repair); bounded(repair);
      const child = plan.action.kind === 'revision' ? this.host.createRevision(projectId, { chapter: plan.action.startChapter, expectedCandidateId: expectedCandidateId!,
        instruction: plan.instruction, connectionId: settings.connectionId, budget: settings.budget }) : this.host.createAppend(projectId, plan.action.chapters, settings);
      this.add(row, 'write', child.id, review.basis.basisHash, repair); return this.get(projectId, taskId);
    }
    if (last.kind === 'publication') {
      const repair = this.repair(projectId, last.childId, 'publication'); need(repair?.version === 'book-completion-repair-v3');
      this.host.assertStructure(projectId, repair, last.childId, 'publication', true);
      if (repair.structure.finalChapterCount === 0) return pause('book-structure-needs-writing');
      budgetAvailable(settings, bookCompletionUsage(this.db, projectId, taskId));
      const review = this.host.createReview(projectId, `completion:${taskId}:${all.length}`, settings);
      need(review.basis.basisHash !== last.payload.basisHash, 'BOOK_COMPLETION_UNCHANGED_BASIS');
      this.add(row, 'review', review.id, review.basis.basisHash, null, 'review'); return this.get(projectId, taskId);
    }
    const job = this.host.job(projectId, last.childId);
    if (job.status !== 'completed') return ['queued', 'running'].includes(job.status) ? this.get(projectId, taskId) : pause(job.reason ?? 'book-writing-paused');
    settled(this.db, last);
    need(!job.revision || job.revision.status === 'published', 'BOOK_COMPLETION_UNPUBLISHED');
    if (last.payload.repair?.version === 'book-completion-repair-v3')
      this.host.assertStructure(projectId, last.payload.repair, last.childId, 'write', true);
    if (manuscriptHash(this.db, projectId) === last.payload.manuscriptHash) return pause('book-repair-no-text-change');
    // The full formal suffix must still be the child's publication, not a later edit.
    for (let chapter = job.startChapter; chapter < job.startChapter + job.targetChapters; chapter++) {
      need(this.db.prepare('SELECT 1 FROM accepted a JOIN candidates c ON c.id=a.candidate_id WHERE a.project_id=? AND a.chapter=? AND c.job_id=?').get(projectId, chapter, job.id), 'BOOK_COMPLETION_PUBLICATION_CHANGED');
    }
    let intentSource: BookCompletionStep['payload']['intentSource'] = null;
    if (isBatch(last)) {
      const intent = this.host.intentResult(projectId, job.id);
      if (!intent) return pause('book-intent-unavailable');
      if (!this.host.intentCurrent(projectId, job.id)) return pause('book-intent-source-changed');
      if (intent.submission.action === 'unavailable') return pause('book-intent-unavailable');
      intentSource = { jobId: job.id, resultId: intent.id, resultHash: intent.hash };
      if (intent.submission.action === 'continue-writing') {
        need(settings.goal && intent.submission.chapters !== null && intent.submission.chapters <= settings.goal.maxBatchChapters);
        if (all.filter(isBatch).length >= settings.goal.maxWritingBatches) return pause('book-writing-batch-limit');
        budgetAvailable(settings, bookCompletionUsage(this.db, projectId, taskId));
        // A portable adopted decision keeps its original source generation.
        // The parent owner and newly created child still use the current host's
        // restoration epoch; rewriting this source hash would break replay.
        const source = readBookIntentSource(this.db, projectId, job.id); need(source && source.result.id === intent.id && source.result.hash === intent.hash);
        const basis = source.context.intent.basis;
        const basisHash = hash({ canonRevision: basis.canonRevision, policyHash: basis.policyHash, accepted: basis.accepted, generation: basis.restorationGeneration });
        const child = this.host.createAppend(projectId, intent.submission.chapters, settings);
        this.add(row, 'write', child.id, basisHash, null, 'continue-write', intentSource); return this.get(projectId, taskId);
      }
      need(intent.submission.action === 'begin-review');
    }
    budgetAvailable(settings, bookCompletionUsage(this.db, projectId, taskId));
    const review = this.host.createReview(projectId, `completion:${taskId}:${all.length}`, settings);
    need(review.basis.basisHash !== last.payload.basisHash, 'BOOK_COMPLETION_UNCHANGED_BASIS');
    this.add(row, 'review', review.id, review.basis.basisHash, null, 'review', intentSource); return this.get(projectId, taskId);
  }
  repair(projectId: string, jobId: string, kind: 'write' | 'publication' = 'write'): BookRepairContext | null {
    const row = this.db.prepare('SELECT * FROM book_completion_steps WHERE project_id=? AND kind=? AND child_id=?').get(projectId, kind, jobId);
    if (!row) {
      need(!this.db.prepare('SELECT 1 FROM book_completion_anchors WHERE project_id=? AND kind=? AND child_id=?').get(projectId, kind, jobId), 'BOOK_COMPLETION_HISTORY_MISSING'); return null;
    }
    const stored = step(row), parent = taskRow(this.db, projectId, stored.taskId), settings = parse<BookCompletionSettings>(parent.settings);
    validateBookCompletionSettings(settings); need(hash(settings) === parent.request_hash && text(parent.request_id)
      && parent.id === `completion-${hash({ projectId, requestId: parent.request_id })}`);
    const anchor = this.db.prepare('SELECT * FROM book_completion_anchors WHERE id=? AND project_id=?').get(stored.id, projectId);
    need(anchor && hash(step(anchor)) === hash(stored), 'BOOK_COMPLETION_HISTORY_MISSING');
    validateStepPayload(stored);
    need(hash(stored.payload.settings) === hash(settings) && stored.taskId === parent.id && stored.childId === jobId && stored.kind === kind);
    if (isBatch(stored)) { need(this.writing(projectId, jobId)); return null; }
    const previous = this.db.prepare('SELECT * FROM book_completion_steps WHERE project_id=? AND task_id=? AND ordinal=?').get(projectId, stored.taskId, stored.ordinal - 1);
    need(previous && previous.kind === 'review', 'BOOK_COMPLETION_HISTORY_MISSING'); const prior = step(previous);
    const repair = stored.payload.repair; need(repair);
    validateRepairShape(repair);
    const repairOrdinal = steps(this.db, stored.taskId).filter(s => s.ordinal <= stored.ordinal && s.payload.repair !== null).length;
    need(repair.completionTaskId === parent.id && repair.round === repairOrdinal
      && repair.source.taskId === prior.childId && repair.source.basisHash === prior.payload.basisHash && stored.payload.basisHash === prior.payload.basisHash);
    // Rebuild the historical graph from actual admitted scopes/raw/deliveries.
    // Its source need not still be current after the repair publishes a new draft.
    const source = this.host.aggregate.repairSource(projectId, repair.source.runId), submission = source.result.submission;
    need(hash(repair.source) === hash({ taskId: source.run.taskId, runId: source.run.id, resultId: source.result.id,
      resultHash: source.result.hash, basisHash: source.run.basisHash }) && source.run.projectId === projectId
      && source.input.scope.purpose === 'book-final' && ['needs-writing', 'needs-revision'].includes(submission.verdict)
      && submission.repairPlan && hash(repair.plan) === hash(submission.repairPlan), 'BOOK_COMPLETION_REPAIR_SOURCE_CHANGED');
    if (repair.version === 'book-completion-repair-v1') {
      need(submission.repairPlan.version === 'book-repair-plan-v1' && hash(repair.issues) === hash(source.issues)
        && hash(repair.concerns) === hash(source.concerns), 'BOOK_COMPLETION_REPAIR_SOURCE_CHANGED');
    } else {
      const planning = this.host.planning.completedSource(projectId, source.run.id);
      need(submission.repairPlan.version === (repair.version === 'book-completion-repair-v3' ? 'book-repair-plan-v3' : 'book-repair-plan-v2') && source.targets && planning
        && hash(repair.targets) === hash(source.targets.commitment) && hash(repair.planning) === hash(planning.descriptor)
        && repair.problemFingerprint === problemFingerprint(source.issues, source.concerns), 'BOOK_COMPLETION_REPAIR_SOURCE_CHANGED');
    }
    need(source.input.scope.hostChecks.sourceCoverageValid && !source.issues.some(issue => issue.disposition === 'unavailable'), 'BOOK_COMPLETION_REPAIR_SOURCE_CHANGED');
    const frozen = this.db.prepare(`SELECT json_extract(payload,'$.chapter') chapter,json_extract(payload,'$.textHash') text_hash
      FROM book_review_sources WHERE project_id=? AND task_id=? ORDER BY ordinal`).all(projectId, prior.childId);
    need(hash(frozen) === stored.payload.manuscriptHash && hash(frozen) === prior.payload.manuscriptHash, 'BOOK_COMPLETION_REPAIR_SOURCE_CHANGED');
    if (repair.version === 'book-completion-repair-v3') {
      const original = this.db.prepare("SELECT candidate_id FROM book_review_sources WHERE project_id=? AND task_id=? AND json_extract(payload,'$.chapter')=?")
        .get(projectId, prior.childId, repair.plan.action.startChapter);
      need(original && original.candidate_id === repair.expectedCandidateId, 'BOOK_COMPLETION_REPAIR_SOURCE_CHANGED');
      this.host.assertStructure(projectId, repair, jobId, kind); return structuredClone(repair);
    }
    need(kind === 'write', 'BOOK_COMPLETION_REPAIR_SOURCE_CHANGED');
    const job = this.db.prepare('SELECT * FROM jobs WHERE id=? AND project_id=?').get(jobId, projectId); need(job);
    const revision = this.db.prepare('SELECT * FROM revision_jobs WHERE job_id=? AND project_id=?').get(jobId, projectId);
    if (repair.plan.action.kind === 'revision') {
      const original = this.db.prepare("SELECT candidate_id FROM book_review_sources WHERE project_id=? AND task_id=? AND json_extract(payload,'$.chapter')=?")
        .get(projectId, prior.childId, repair.plan.action.startChapter);
      need(original && repair.expectedCandidateId === original.candidate_id && revision && revision.instruction === repair.plan.instruction
        && revision.target_chapter === repair.plan.action.startChapter && revision.original_chapter_count === frozen.length
        && job.start_chapter === repair.plan.action.startChapter && job.target_chapters === frozen.length - repair.plan.action.startChapter + 1
        && this.db.prepare('SELECT 1 FROM revision_originals WHERE job_id=? AND project_id=? AND chapter=? AND candidate_id=?')
          .get(jobId, projectId, repair.plan.action.startChapter, repair.expectedCandidateId), 'BOOK_COMPLETION_REPAIR_SOURCE_CHANGED');
    } else need(!revision && job.start_chapter === frozen.length + 1 && job.target_chapters === repair.plan.action.chapters && repair.expectedCandidateId === null, 'BOOK_COMPLETION_REPAIR_SOURCE_CHANGED');
    return structuredClone(repair);
  }
  writing(projectId: string, jobId: string): BookWritingContext | null {
    const row = this.db.prepare("SELECT * FROM book_completion_steps WHERE project_id=? AND kind='write' AND child_id=?").get(projectId, jobId);
    if (!row) { need(!this.db.prepare("SELECT 1 FROM book_completion_anchors WHERE project_id=? AND kind='write' AND child_id=?").get(projectId, jobId), 'BOOK_COMPLETION_HISTORY_MISSING'); return null; }
    const stored = step(row); validateStepPayload(stored); if (!isBatch(stored)) return null;
    const parent = taskRow(this.db, projectId, stored.taskId), settings = parse<BookCompletionSettings>(parent.settings), all = completeHistory(this.db, parent);
    validateBookCompletionSettings(settings); need(settings.goal && hash(settings) === parent.request_hash && text(parent.request_id)
      && parent.id === `completion-${hash({ projectId, requestId: parent.request_id })}` && hash(stored.payload.settings) === hash(settings));
    const job = this.db.prepare('SELECT * FROM jobs WHERE project_id=? AND id=?').get(projectId, jobId);
    need(job && !this.db.prepare('SELECT 1 FROM revision_jobs WHERE job_id=?').get(jobId));
    const batch = all.filter(s => s.ordinal <= stored.ordinal && isBatch(s)).length;
    need(batch >= 1 && batch <= settings.goal.maxWritingBatches);
    if (stored.payload.purpose === 'initial-write') {
      need(stored.ordinal === 0 && job.target_chapters === settings.goal.initialChapters);
      return { version: 'book-completion-writing-v1', completionTaskId: stored.taskId, stepId: stored.id, batch, source: null, instruction: null };
    }
    const prior = all[stored.ordinal - 1]; need(prior, 'BOOK_COMPLETION_HISTORY_MISSING');
    const source = intentTransition(this.db, projectId, stored, prior), result = source.result;
    need(job.target_chapters === result.submission.chapters && Number(job.start_chapter) === source.context.intent.basis.accepted.chapterCount + 1
      && source.context.intent.batch === batch - 1 && Number(job.target_chapters) <= settings.goal.maxBatchChapters, 'BOOK_COMPLETION_INTENT_SOURCE_CHANGED');
    return { version: 'book-completion-writing-v1', completionTaskId: stored.taskId, stepId: stored.id, batch,
      source: { jobId: prior.childId, resultId: result.id, resultHash: result.hash, scopeId: result.scopeId, scopeHash: result.submission.scopeHash }, instruction: result.submission.instruction };
  }
}

/** Imported anchors are merged independently before this callback. */
export function restoreBookCompletions(db: DatabaseSync, projectId: string, generation: number, now: number) {
  for (const row of db.prepare('SELECT * FROM book_completion_tasks WHERE project_id=?').all(projectId)) {
    const status = row.status === 'cancelled' ? 'cancelled' : 'paused';
    state(db, row, status, 'book-completion-restored', now, generation);
  }
}
export function pauseBookCompletionsForArchive(db: DatabaseSync, projectId: string, now: number) {
  for (const row of db.prepare("SELECT * FROM book_completion_tasks WHERE project_id=? AND status='running'").all(projectId))
    state(db, row, 'paused', 'project-archived', now);
}

/** Portable lineage validation. All child model/raw/source histories are validated
 * by their existing validators before this parent projection can be accepted. */
export function validateBookCompletionArchive(db: DatabaseSync, projectId: string) {
  // These adapters can only read/replay; an archive check must never create,
  // adopt, configure or mark a historical basis current.
  const forbidden = (): never => { throw new DomainError('BOOK_COMPLETION_INVALID', 'Archive validation cannot mutate execution state.'); };
  const aggregate = new BookAggregateReviewPersistence(db, { now: forbidden, generation: forbidden, assertAvailable: forbidden, adopted: forbidden });
  const planning = new BookRepairPlanningPersistence(db, { now: forbidden, generation: forbidden, assertAvailable: forbidden,
    adopted: forbidden, source: (id, runId) => aggregate.repairSource(id, runId) });
  const reader = new BookCompletionPersistence(db, { now: forbidden, generation: forbidden, assertAvailable: forbidden,
    createReview: forbidden, review: forbidden, aggregate, planning, createAppend: forbidden, createRevision: forbidden, job: forbidden,
    createStructure: forbidden, assertStructure: (id, repair, childId, kind, live) => assertBookCompletionStructureExecution(db, id, repair, childId, kind, live),
    writingBasis: forbidden, intentResult: forbidden, intentCurrent: forbidden });
  const creationRestarts = new Set<string>();
  for (const row of db.prepare('SELECT * FROM book_completion_anchors WHERE project_id=?').all(projectId)) {
    const s = step(row); validateStepPayload(s); need(s.id === `${s.taskId}:${s.ordinal}`);
  }
  for (const row of db.prepare('SELECT * FROM book_completion_tasks WHERE project_id=?').all(projectId)) {
    const settings = parse<BookCompletionSettings>(row.settings); validateBookCompletionSettings(settings);
    need(hash(settings) === row.request_hash && text(row.request_id) && row.id === `completion-${hash({ projectId, requestId: row.request_id })}`);
    const all = steps(db, String(row.id)); need(all.length > 0 && all.length <= (settings.goal?.maxWritingBatches ?? 0) + 2 * settings.maxRepairRounds + 1
      && all.filter(s => s.payload.repair !== null).length <= settings.maxRepairRounds
      && all.filter(isBatch).length <= (settings.goal?.maxWritingBatches ?? 0));
    let seq = 0, status = 'running', reason: string | null = null, fence = 0, generation = 0, children = 0;
    const completedReviews = new Set<string>();
    for (const e of db.prepare('SELECT * FROM book_completion_events WHERE task_id=? ORDER BY sequence').all(row.id!)) {
      need(e.sequence === ++seq && e.project_id === projectId); const data = parse<any>(e.data);
      if (seq === 1) {
        object(data, ['settingsHash', 'fence', 'generation']);
        need(e.type === 'completion.created' && data.settingsHash === row.request_hash && data.fence === 0 && integer(data.generation)); generation = data.generation;
      }
      else if (e.type === 'completion.child-created') {
        object(data, ['ordinal', 'kind', 'childId', 'stepHash', 'fence']);
        const s = all[children++]; need(status === 'running' && s && data.ordinal === s.ordinal && data.kind === s.kind && data.childId === s.childId && data.stepHash === s.hash && data.fence === fence + 1);
        fence = data.fence;
      } else if (e.type === 'completion.creation-restarted') {
        validateCreationRestartRecord(db, projectId, data);
        const initial = all[0], key = `${data.expected.jobId}:${data.creation.revision}`;
        need(['paused', 'cancelled'].includes(status) && settings.goal && children === 1 && initial?.ordinal === 0
          && initial.kind === 'write' && initial.payload.purpose === 'initial-write'
          && data.expected.fence === fence && data.expected.generation === generation
          && data.expected.stepId === initial.id && data.expected.stepHash === initial.hash && data.expected.jobId === initial.childId
          && !creationRestarts.has(key), 'CREATION_RESTART_CONFLICT');
        creationRestarts.add(key); status = 'paused'; reason = 'creation-restart-prepared'; fence = data.fence;
      } else {
        object(data, ['status', 'reason', 'fence', 'generation']);
        need(typeof data.status === 'string' && ['completion.running', 'completion.paused', 'completion.completed', 'completion.cancelled'].includes(String(e.type))
          && e.type === `completion.${data.status}` && data.fence === fence + 1 && integer(data.generation)
          && (data.reason === null || text(data.reason, 2000)));
        if (data.reason === 'book-completion-restored') {
          // Generation identifies the receiving host, so an import into a new
          // database can legitimately move from a higher generation to one.
          need(data.status === (status === 'cancelled' ? 'cancelled' : 'paused'));
        } else need(data.generation === generation && (status === 'running'
          ? ['paused', 'completed', 'cancelled'].includes(data.status)
          : status === 'paused' && ['running', 'cancelled'].includes(data.status)));
        status = data.status; reason = data.reason; fence = data.fence; generation = data.generation;
        if (status === 'completed') { const completed = all[children - 1]; need(completed?.kind === 'review'); completedReviews.add(completed.childId); }
      }
    }
    need(seq > 0 && children === all.length && status === row.status && reason === row.reason && fence === row.fence && generation === row.generation);
    for (const [ordinal, s] of all.entries()) {
      const a = db.prepare('SELECT * FROM book_completion_anchors WHERE id=?').get(s.id); need(a && hash(step(a)) === hash(s));
      validateStepPayload(s); need(s.ordinal === ordinal && s.projectId === projectId && hash(s.payload.settings) === hash(settings));
      if (settings.goal) {
        const prior = all[ordinal - 1];
        if (ordinal === 0) need(s.payload.purpose === 'initial-write');
        else if (s.payload.purpose === 'repair-write' || s.payload.purpose === 'repair-publication') need(prior?.kind === 'review');
        else if (s.payload.purpose === 'continue-write') need(prior && isBatch(prior));
        else if (s.payload.purpose === 'review') {
          need(prior?.kind === 'write' || prior?.kind === 'publication');
          if (isBatch(prior)) {
            const source = intentTransition(db, projectId, s, prior);
            need(source.context.intent.batch === all.filter(x => x.ordinal < ordinal && isBatch(x)).length);
            const review = db.prepare('SELECT basis FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, s.childId); need(review);
            const basis = parse<any>(review.basis);
            need(basis.canonRevision === source.context.intent.basis.canonRevision && basis.policyHash === source.context.intent.basis.policyHash,
              'BOOK_COMPLETION_INTENT_SOURCE_CHANGED');
          } else need(s.payload.intentSource === null);
        } else need(false);
      }
      if (s.kind === 'review') {
        const r = db.prepare('SELECT basis_hash,request_id FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, s.childId);
        need(r && r.basis_hash === s.payload.basisHash && r.request_id === `completion:${row.id}:${ordinal}` && s.payload.repair === null);
        const runtime = db.prepare('SELECT * FROM book_review_runtime WHERE project_id=? AND task_id=?').get(projectId, s.childId);
        need(runtime && (runtime.connection_id === null || runtime.connection_id === settings.connectionId)
          && hash(parse<any>(runtime.policy).budget) === hash(settings.budget), 'BOOK_COMPLETION_SETTINGS_CHANGED');
        const original = db.prepare(`SELECT json_extract(payload,'$.chapter') chapter,json_extract(payload,'$.textHash') text_hash
          FROM book_review_sources WHERE project_id=? AND task_id=? ORDER BY ordinal`).all(projectId, s.childId);
        need(hash(original) === s.payload.manuscriptHash, 'BOOK_COMPLETION_REPAIR_SOURCE_CHANGED');
      } else if (s.kind === 'publication') {
        need(reader.repair(projectId, s.childId, 'publication')?.version === 'book-completion-repair-v3');
      } else {
        if (isBatch(s)) need(reader.writing(projectId, s.childId)); else need(reader.repair(projectId, s.childId));
        const budget = db.prepare('SELECT payload FROM model_budgets WHERE job_id=?').get(s.childId), connection = db.prepare('SELECT connection_id FROM job_connections WHERE job_id=?').get(s.childId);
        need(budget && (!connection || connection.connection_id === settings.connectionId)
          && hash(parse(budget.payload)) === hash(settings.budget), 'BOOK_COMPLETION_SETTINGS_CHANGED');
      }
    }
    if (status === 'completed') need(completedReviews.has(all.at(-1)!.childId));
    // Restoring a formerly completed task pauses it. Its completion event still
    // needs the historical gate proof; current manuscript identity is separate.
    for (const childId of completedReviews) {
      const completed = all.find(item => item.childId === childId && item.kind === 'review'); need(completed);
      const run = db.prepare('SELECT id FROM book_review_closure_runs WHERE project_id=? AND task_id=?').get(projectId, childId); need(run);
      const source = aggregate.repairSource(projectId, String(run.id));
      need(source.run.taskId === childId && source.run.basisHash === completed.payload.basisHash
        && source.result.submission.verdict === 'complete' && source.decision.allowed, 'BOOK_COMPLETION_COMPLETION_PROOF_REQUIRED');
    }
  }
  // Every retained parent-owned restart must carry its original parent's
  // explicit authorization. A child transition alone cannot reopen its owner.
  for (const row of db.prepare(`SELECT v.job_id,v.revision FROM creation_versions v
    WHERE v.project_id=? AND json_extract(v.payload,'$.kind')='restart' AND
      (EXISTS(SELECT 1 FROM book_completion_anchors a WHERE a.project_id=v.project_id AND a.kind='write' AND a.child_id=v.job_id)
        OR EXISTS(SELECT 1 FROM book_completion_steps s WHERE s.project_id=v.project_id AND s.kind='write' AND s.child_id=v.job_id))`).iterate(projectId))
    need(creationRestarts.has(`${row.job_id}:${row.revision}`), 'CREATION_RESTART_CONFLICT');
}
