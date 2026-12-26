import type { DatabaseSync } from 'node:sqlite';
import { assertMaterialApplicationChild, assertMaterialApplicationRequest, assertMaterialApplicationBudget,
  assertMaterialApplicationConnection, materialApplicationBilling } from '../creation/material-application-persistence.js';
import { validateMaterialApplicationBilling } from '../billing/domain.js';
import { assertBookCompletionRequest, assertBookCompletionBudget, assertBookCompletionConnection } from './completion-persistence.js';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { DomainError, hashText } from '../core/domain.js';
import { validateModelBudget, validateModelMetadata, normalizeModelOutcome } from '../core/model-usage.js';
import type { ModelRequestOutcome, ModelUsageSummary } from '../core/model-usage.js';
import { BillingPersistence } from '../billing/persistence.js';
import type { BillingSnapshotV3, BillingSnapshotV4, BillingSnapshotV5, BillingSnapshotV6, BillingObservationInput } from '../billing/types.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { bookReviewBasisCurrent } from './task-source.js';
import { BookReviewPersistence } from './task-persistence.js';
import { buildBookReviewPacket, validateBookReviewLeafAssessment, validateNewBookReviewLeafAssessment, validateBookReviewRawOutput, validateBookReviewLeafInput } from './leaf-domain.js';
import { buildBookIssueReviewPacket, validateBookIssueReviewInput, validateBookIssueReviewSubmission } from './issue-review-domain.js';
import type { BookIssueReviewInput } from './issue-review-types.js';
import { buildBookSourceReviewPacket, validateBookSourceReviewInput, validateBookSourceReviewSubmission } from './source-review-domain.js';
import type { BookSourceReviewInput } from './source-review-types.js';
import { buildBookAggregateReviewPacket, validateBookAggregateReviewInput, validateBookAggregateReviewSubmission } from './aggregate-review-domain.js';
import type { BookAggregateReviewInput } from './aggregate-review-types.js';
import { buildBookRepairPlanningPacket, validateBookRepairPlanningInput, validateBookRepairPlanningSubmission } from './repair-planning-domain.js';
import type { BookRepairPlanningInput } from './repair-planning-types.js';
import type { BookReaderInput, BookReaderSubmission } from './reader-types.js';
import { buildBookReaderPacket, validateBookReaderInput, validateBookReaderSubmission } from './reader-domain.js';
import { validateBookReaderScopeBinding, validateBookReaderStorage } from './reader-persistence.js';
import type { BookReviewWirePacketV2 } from './transport-types.js';
import { inspectBookReviewDelivery } from './execution-admission.js';
import { bookReviewPacketImage } from '../agent/book-review-wire.js';
import type { PreparedBookReviewDelivery } from './execution-admission.js';
import type { BookReviewBasis, BookReviewLease, BookReviewPageQuery, BookReviewRetrieval, BookReviewUnit, BookReviewTask } from './task-types.js';
import type { BookReviewLeafInput, BookReviewLeafAssessment, BookReviewRawOutput } from './leaf-types.js';
import type { BookReviewRequestBinding, BookReviewLeafRequestBinding, BookReviewScopedRequestBinding, BookReviewRequestTicket, BookReviewRequest, BookReviewRuntime, BookReviewDelivery,
  ReceivedBookReviewOutput, StoredBookReviewAssessment, BookReviewExecutionStoreApi, BookReviewExecutionProgress, BookReviewRecoverableResult,
  BookReaderRequestBinding, BookReviewRecoveryTarget } from './execution-types.js';
import { BOOK_REVIEW_BINDING_MAX_BYTES } from './execution-types.js';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const json = JSON.stringify;
function need(value: unknown, code = 'BOOK_REVIEW_EXECUTION_INVALID'): asserts value { if (!value) throw new DomainError(code, 'The whole-book request does not match its fixed source, owner, or budget.'); }
const digest = (value: string) => createHash('sha256').update(value).digest();
const integer = (value: unknown, min = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
function pageQuery(query: BookReviewPageQuery = {}) { need(query && typeof query === 'object' && Object.keys(query).every(k => ['offset', 'limit'].includes(k)), 'INVALID_INPUT');
  const offset = query.offset ?? 0, limit = query.limit ?? 20; need(integer(offset) && integer(limit, 1) && limit <= 100, 'INVALID_INPUT'); return { offset, limit }; }
const requestRow = (r: Row): BookReviewRequest => ({ id: String(r.id), projectId: String(r.project_id), taskId: String(r.task_id), binding: parse(r.binding), createdAt: Number(r.created_at), outcome: r.outcome === null ? null : parse(r.outcome), finishedAt: r.finished_at === null ? null : Number(r.finished_at) });
const assessmentRow = (r: Row): StoredBookReviewAssessment => ({ id: String(r.id), projectId: String(r.project_id), taskId: String(r.task_id), requestId: String(r.request_id), unitId: String(r.unit_id), unitHash: String(r.unit_hash), assessment: parse(r.payload), hash: String(r.hash), createdAt: Number(r.created_at) });
const rawRow = (r: Row): ReceivedBookReviewOutput => ({ id: String(r.id), projectId: String(r.project_id), requestId: String(r.request_id), binding: parse(r.binding), raw: parse(r.payload), hash: String(r.payload_hash), codePoints: Number(r.code_points), bytes: Number(r.bytes), createdAt: Number(r.created_at) });
declare const recoveryPermit: unique symbol;
/** Internal, synchronous, single-use capability; never serialized or returned
 * through Store APIs. A plain object or copied result cannot authorize adoption. */
export type BookReviewRecoveryPermit = { readonly [recoveryPermit]: true };
const recoveryPermits = new WeakMap<BookReviewRecoveryPermit, { db: DatabaseSync; leaseHash: string; bindingHash: string }>();
export interface BookReviewExecutionHost {
  now(): number; generation(projectId: string): number; projectTitle(projectId: string): string; assertAvailable(projectId: string): void;
  read(projectId: string, taskId: string, readId: string): BookReviewRetrieval;
  issueInput(lease: BookReviewLease, scopeId: string): BookIssueReviewInput;
  sourceInput(lease: BookReviewLease, scopeId: string): BookSourceReviewInput;
  aggregateInput(lease: BookReviewLease, scopeId: string): BookAggregateReviewInput;
  planningInput(lease: BookReviewLease, scopeId: string): BookRepairPlanningInput;
  readerInput(lease: BookReviewLease, scopeId: string): BookReaderInput;
  pause(projectId: string, taskId: string, reason: string): BookReviewTask;
  task(projectId: string, taskId: string): BookReviewTask;
  requestReserved(id: string): void; observationRecorded(id: string, inserted: boolean): void; outputRecorded(id: string): void;
  requestSettled(id: string): void; accountingClosed(id: string): void;
}
export class BookReviewExecutionPersistence {
  readonly billing: BillingPersistence;
  constructor(readonly db: DatabaseSync, readonly host: BookReviewExecutionHost) { this.billing = new BillingPersistence(db); }
  private write() { need(this.db.isTransaction, 'BOOK_REVIEW_TRANSACTION_REQUIRED'); }
  private task(projectId: string, taskId: string): Row { const row = this.db.prepare('SELECT * FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, taskId); need(row, 'BOOK_REVIEW_NOT_FOUND'); return row; }
  private lease(lease: BookReviewLease, requireCurrent = true): Row {
    need(lease && typeof lease === 'object', 'BOOK_REVIEW_LEASE_LOST'); const r = this.task(lease.projectId, lease.taskId);
    need(r.status === 'running' && r.lease_token === lease.token && r.fence === lease.fence && r.generation === lease.restorationGeneration
      && this.host.generation(lease.projectId) === lease.restorationGeneration && Number(r.lease_until) > this.host.now(), 'BOOK_REVIEW_LEASE_LOST');
    if (requireCurrent) assertMaterialApplicationChild(this.db, lease.projectId, 'review', lease.taskId);
    this.host.assertAvailable(lease.projectId); if (requireCurrent) need(bookReviewBasisCurrent(this.db, parse<BookReviewBasis>(r.basis)), 'BOOK_REVIEW_SOURCE_CHANGED'); return r;
  }
  pause(lease: BookReviewLease, reason: string) { this.write(); this.lease(lease, false); return this.host.pause(lease.projectId, lease.taskId, reason); }
  pauseQueued(projectId: string, taskId: string, expectedFence: number, generation: number, reason: string): BookReviewTask | null {
    this.write(); const row = this.db.prepare('SELECT * FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, taskId); if (!row) return null;
    if (row.status !== 'queued' || row.fence !== expectedFence || row.generation !== generation || this.host.generation(projectId) !== generation) return this.host.task(projectId, taskId);
    return this.host.pause(projectId, taskId, reason);
  }
  runtime(projectId: string, taskId: string): BookReviewRuntime | null { this.task(projectId, taskId); const r = this.db.prepare('SELECT * FROM book_review_runtime WHERE project_id=? AND task_id=?').get(projectId, taskId);
    return r ? { taskId, projectId, policy: parse(r.policy), policyHash: String(r.policy_hash), connectionId: r.connection_id as string | null, createdAt: Number(r.created_at) } : null; }
  configure(projectId: string, taskId: string, input: Parameters<BookReviewExecutionStoreApi['configureBookReviewExecution']>[2]): BookReviewRuntime {
    this.write(); this.host.assertAvailable(projectId); const r = this.task(projectId, taskId);
    need(input && Object.keys(input).every(k => ['connectionId', 'budget', 'expectedFence', 'restorationGeneration'].includes(k)), 'INVALID_INPUT');
    validateModelBudget(input.budget); need(typeof input.connectionId === 'string' && /^[^\u0000-\u001f\u007f\ud800-\udfff]{1,200}$/u.test(input.connectionId), 'INVALID_INPUT');
    assertBookCompletionBudget(this.db, projectId, 'review', taskId, input.budget);
    assertBookCompletionConnection(this.db, projectId, 'review', taskId, input.connectionId);
    assertMaterialApplicationBudget(this.db, projectId, 'review', taskId, input.budget);
    assertMaterialApplicationConnection(this.db, projectId, 'review', taskId, input.connectionId);
    need(r.fence === input.expectedFence && r.generation === input.restorationGeneration && this.host.generation(projectId) === input.restorationGeneration, 'BOOK_REVIEW_LEASE_LOST');
    need(!['stale', 'cancelled'].includes(String(r.status)), 'BOOK_REVIEW_TERMINAL');
    const policy = { version: 'book-review-execution-v1' as const, budget: input.budget }, policyHash = hash(policy), old = this.runtime(projectId, taskId);
    need(!this.db.prepare("SELECT 1 FROM billing_requests WHERE project_id=? AND json_extract(snapshot,'$.version') IN ('billing-request-v3','billing-request-v4','billing-request-v5','billing-request-v6') AND json_extract(snapshot,'$.subject.taskId')=? AND json_extract(snapshot,'$.subject.policyHash')<>? LIMIT 1").get(projectId, taskId, policyHash), 'BOOK_REVIEW_BUDGET_FIXED');
    if (old) { need(old.policyHash === policyHash, 'BOOK_REVIEW_BUDGET_FIXED');
      need(old.connectionId === input.connectionId || r.status !== 'running', 'BOOK_REVIEW_BUSY');
      this.db.prepare('UPDATE book_review_runtime SET connection_id=? WHERE task_id=?').run(input.connectionId, taskId);
    } else this.db.prepare('INSERT INTO book_review_runtime VALUES(?,?,?,?,?,?)').run(taskId, projectId, json(policy), policyHash, input.connectionId, this.host.now());
    return this.runtime(projectId, taskId)!;
  }
  leaf(lease: BookReviewLease, readId: string): BookReviewLeafInput {
    return this.leafInput(lease, readId, true);
  }
  readerLeaf(lease: BookReviewLease, readId: string, historical = false): BookReviewLeafInput {
    return this.leafInput(lease, readId, !historical, historical);
  }
  private leafInput(lease: BookReviewLease, readId: string, currentOwner: boolean, historicalReader = false): BookReviewLeafInput {
    const row = this.lease(lease), read = this.host.read(lease.projectId, lease.taskId, readId), receipt = read.receipt;
    need((!currentOwner || receipt.ownerFence === lease.fence) && (historicalReader || receipt.restorationGeneration === lease.restorationGeneration), 'BOOK_REVIEW_LEASE_LOST');
    const raw = this.db.prepare('SELECT * FROM book_review_units WHERE task_id=? AND unit_id=?').get(lease.taskId, receipt.unitId); need(raw);
    const unit = parse<BookReviewUnit>(raw.payload), result: BookReviewLeafInput = { taskId: lease.taskId, basisHash: String(row.basis_hash), unit, read: receipt, payload: read.payload };
    if (unit.kind === 'prose') {
      const previous = this.db.prepare("SELECT unit_id FROM book_review_units WHERE task_id=? AND kind='prose' AND ordinal<? ORDER BY ordinal DESC LIMIT 1").get(lease.taskId, unit.ordinal);
      if (previous) {
        const assessment = this.db.prepare('SELECT * FROM book_review_assessments WHERE task_id=? AND unit_id=? ORDER BY rowid DESC LIMIT 1').get(lease.taskId, previous.unit_id!);
        need(assessment, 'BOOK_REVIEW_READER_ORDER'); const stored = assessmentRow(assessment);
        need(stored.assessment.status === 'assessed', 'BOOK_REVIEW_READER_ORDER'); result.previousReaderNote = { assessmentId: stored.id, hash: stored.hash, summary: stored.assessment.summary };
      }
    }
    validateBookReviewLeafInput(result); return result;
  }
  /** Reopen the actual next source under today's lease; no old token is reused. */
  recoverable(lease: BookReviewLease, target: BookReviewRecoveryTarget): BookReviewRecoverableResult | null {
    this.lease(lease);
    need(target && typeof target === 'object' && Object.keys(target).length === 1
      && (('unitId' in target && typeof target.unitId === 'string') || ('scopeId' in target && typeof target.scopeId === 'string')
        || ('readerScopeId' in target && typeof target.readerScopeId === 'string')), 'INVALID_INPUT');
    if ('readerScopeId' in target) return this.recoverReader(lease, target.readerScopeId);
    const leaf = 'unitId' in target, id = leaf ? target.unitId : target.scopeId;
    need(id.length > 0 && id.length <= 200, 'INVALID_INPUT');
    if (leaf) {
      need(this.db.prepare('SELECT 1 FROM book_review_units WHERE project_id=? AND task_id=? AND unit_id=?').get(lease.projectId, lease.taskId, id));
      if (this.db.prepare('SELECT 1 FROM book_review_assessments WHERE project_id=? AND task_id=? AND unit_id=?').get(lease.projectId, lease.taskId, id)) return null;
    } else {
      need(this.db.prepare('SELECT 1 FROM book_review_work_scopes WHERE project_id=? AND task_id=? AND id=?').get(lease.projectId, lease.taskId, id));
      if (this.db.prepare('SELECT 1 FROM book_review_work_results WHERE project_id=? AND task_id=? AND scope_id=?').get(lease.projectId, lease.taskId, id)) return null;
    }
    const paid = new Set<string>();
    // Restore may displace a request or mark its portable copy interrupted while
    // the independent ledger later receives success from the original owner.
    for (const row of this.db.prepare(`SELECT request_id FROM billing_requests WHERE project_id=?
      AND json_extract(snapshot,'$.version') IN ('billing-request-v3','billing-request-v4','billing-request-v5','billing-request-v6')
      AND json_extract(snapshot,'$.subject.kind')='book-review' AND json_extract(snapshot,'$.subject.taskId')=?
      AND json_extract(snapshot,'$.subject.${leaf ? 'unitId' : 'scopeId'}')=?`).iterate(lease.projectId, lease.taskId, id)) {
      const bill = this.billing.get(String(row.request_id));
      need(bill.status !== 'pending', 'BOOK_REVIEW_REQUEST_BUSY');
      if (bill.status === 'succeeded') {
        const retained = leaf ? this.retainedBinding(lease.projectId, bill.id) : null;
        if (retained?.version === 'book-review-request-v5') {
          // A displaced paid navigation scope must stop the old unit entry too;
          // a freshly generated scope would otherwise silently buy it again.
          need(this.db.prepare('SELECT 1 FROM book_reader_scopes WHERE project_id=? AND task_id=? AND id=? AND hash=?')
            .get(lease.projectId, lease.taskId, retained.scopeId, retained.scopeHash), 'BOOK_REVIEW_RECOVERY_UNAVAILABLE');
          continue;
        }
        paid.add(bill.id);
      }
    }
    for (const row of this.db.prepare(`SELECT id FROM book_review_requests WHERE project_id=? AND task_id=?
      AND json_extract(binding,'$.${leaf ? 'unitId' : 'scopeId'}')=? AND json_extract(outcome,'$.status')='succeeded'
      ${leaf ? "AND json_extract(binding,'$.version')='book-review-request-v1'" : ''}`)
      .iterate(lease.projectId, lease.taskId, id)) paid.add(String(row.id));
    need(paid.size <= 1, 'BOOK_REVIEW_RECOVERY_UNAVAILABLE');
    for (const requestId of paid) {
      try {
        const request = this.request(lease.projectId, requestId), binding = request.binding;
        // Imported history has no local closed authority. It remains evidence,
        // never permission to adopt or silently buy the same successful work again.
        const raw = closedBookReviewResult(this.db, lease, binding);
        if (binding.version === 'book-review-request-v1') {
          need(leaf && hash(this.leafInput(lease, binding.readId, false)) === hash(binding.input), 'BOOK_REVIEW_SOURCE_CHANGED');
        } else if (binding.version === 'book-review-request-v5') {
          throw new DomainError('BOOK_REVIEW_RECOVERY_UNAVAILABLE', 'Reader navigation requires its exact scope.');
        } else {
          const input = binding.version === 'book-review-request-v4' ? this.host.planningInput(lease, binding.scopeId)
            : binding.version === 'book-review-request-v3' ? this.host.aggregateInput(lease, binding.scopeId)
            : binding.stage === 'issue-review' ? this.host.issueInput(lease, binding.scopeId) : this.host.sourceInput(lease, binding.scopeId);
          need(!leaf && hash(input) === hash(binding.input), 'BOOK_REVIEW_SOURCE_CHANGED');
        }
        const call = raw.toolCalls[0];
        const tool = binding.version === 'book-review-request-v1' ? 'submit_book_assessment'
          : binding.stage === 'final-review' ? 'submit_book_final_review'
          : binding.stage === 'issue-review' ? 'submit_book_issue_review' : 'submit_book_synthesis';
        need(raw.toolCalls.length === 1 && call && call.name === tool, 'BOOK_REVIEW_RECOVERY_UNAVAILABLE');
        const submission: unknown = JSON.parse(call.arguments);
        if (binding.version === 'book-review-request-v1') {
          return { kind: 'leaf', requestId: request.id, submission: validateNewBookReviewLeafAssessment(submission, binding.input) };
        }
        if (binding.version === 'book-review-request-v4') return { kind: 'planning', requestId: request.id, submission: validateBookRepairPlanningSubmission(submission, binding.input) };
        if (binding.version === 'book-review-request-v3') return { kind: 'aggregate', requestId: request.id, submission: validateBookAggregateReviewSubmission(submission, binding.input) };
        if (binding.stage === 'issue-review') return { kind: 'issue', requestId: request.id, submission: validateBookIssueReviewSubmission(submission, binding.input) };
        return { kind: 'source', requestId: request.id, submission: validateBookSourceReviewSubmission(submission, binding.input) };
      } catch (error) {
        // Closing a still-live original request is pending work. Every other
        // unsafe paid response must stop, rather than authorizing another buy.
        if (error instanceof DomainError && error.code === 'BOOK_REVIEW_ACCOUNTING_OPEN') throw error;
        if (!(error instanceof DomainError) && !(error instanceof SyntaxError)) throw error;
        throw new DomainError('BOOK_REVIEW_RECOVERY_UNAVAILABLE', 'The successful review request cannot be safely recovered.');
      }
    }
    return null;
  }
  private retainedBinding(projectId: string, requestId: string): BookReviewRequestBinding | null {
    const row = this.db.prepare(`SELECT binding FROM book_review_requests WHERE project_id=? AND id=?
      UNION ALL SELECT binding FROM book_review_received_outputs WHERE project_id=? AND request_id=? LIMIT 1`)
      .get(projectId, requestId, projectId, requestId);
    return row ? parse<BookReviewRequestBinding>(row.binding) : null;
  }
  private recoverReader(lease: BookReviewLease, scopeId: string): BookReviewRecoverableResult | null {
    need(scopeId.length > 0 && scopeId.length <= 200, 'INVALID_INPUT');
    const scope = this.db.prepare('SELECT unit_id FROM book_reader_scopes WHERE project_id=? AND task_id=? AND id=?')
      .get(lease.projectId, lease.taskId, scopeId); need(scope);
    if (this.db.prepare('SELECT 1 FROM book_reader_results WHERE project_id=? AND task_id=? AND scope_id=?')
      .get(lease.projectId, lease.taskId, scopeId)) return null;
    const input = this.host.readerInput(lease, scopeId), paid = new Set<string>();
    for (const row of this.db.prepare(`SELECT request_id FROM billing_requests WHERE project_id=?
      AND json_extract(snapshot,'$.version')='billing-request-v3' AND json_extract(snapshot,'$.subject.taskId')=?
      AND json_extract(snapshot,'$.subject.unitId')=?`).iterate(lease.projectId, lease.taskId, scope.unit_id!)) {
      const bill = this.billing.get(String(row.request_id)); need(bill.status !== 'pending', 'BOOK_REVIEW_REQUEST_BUSY');
      if (bill.status !== 'succeeded') continue;
      const binding = this.retainedBinding(lease.projectId, bill.id);
      need(binding?.version === 'book-review-request-v5', 'BOOK_REVIEW_RECOVERY_UNAVAILABLE');
      if (binding.scopeId === scopeId) paid.add(bill.id);
      else need(this.db.prepare('SELECT 1 FROM book_reader_results WHERE project_id=? AND task_id=? AND scope_id=? AND request_id=?')
        .get(lease.projectId, lease.taskId, binding.scopeId, bill.id), 'BOOK_REVIEW_RECOVERY_UNAVAILABLE');
    }
    for (const row of this.db.prepare(`SELECT id FROM book_review_requests WHERE project_id=? AND task_id=?
      AND json_extract(binding,'$.version')='book-review-request-v5' AND json_extract(binding,'$.scopeId')=?
      AND json_extract(outcome,'$.status')='succeeded'`).iterate(lease.projectId, lease.taskId, scopeId)) paid.add(String(row.id));
    need(paid.size <= 1, 'BOOK_REVIEW_RECOVERY_UNAVAILABLE');
    for (const id of paid) {
      try {
        const binding = this.request(lease.projectId, id).binding;
        need(binding.version === 'book-review-request-v5' && hash(binding.input) === hash(input), 'BOOK_REVIEW_SOURCE_CHANGED');
        const raw = closedBookReviewResult(this.db, lease, binding), call = raw.toolCalls[0];
        need(raw.toolCalls.length === 1 && call?.name === 'submit_book_reader', 'BOOK_REVIEW_RAW_MISMATCH');
        return { kind: 'reader', requestId: id, submission: validateBookReaderSubmission(JSON.parse(call.arguments), input) };
      } catch (error) {
        if (error instanceof DomainError && error.code === 'BOOK_REVIEW_ACCOUNTING_OPEN') throw error;
        if (!(error instanceof DomainError) && !(error instanceof SyntaxError)) throw error;
        throw new DomainError('BOOK_REVIEW_RECOVERY_UNAVAILABLE', 'The paid reader step cannot be safely recovered.');
      }
    }
    return null;
  }
  adoptRecovered(lease: BookReviewLease, target: BookReviewRecoveryTarget,
    adopt: (result: BookReviewRecoverableResult, permit: BookReviewRecoveryPermit) => void): BookReviewRecoverableResult | null {
    this.write();
    // Reopen source and all proofs inside the write transaction, rather than
    // trusting any result previously returned by the read-only recovery query.
    const result = this.recoverable(lease, target); if (!result) return null;
    const binding = this.request(lease.projectId, result.requestId).binding, permit = Object.freeze({}) as BookReviewRecoveryPermit;
    recoveryPermits.set(permit, { db: this.db, leaseHash: hash(lease), bindingHash: hash(binding) });
    try { adopt(result, permit); return result; }
    finally { recoveryPermits.delete(permit); }
  }
  usage(projectId: string, taskId: string): ModelUsageSummary {
    const result: ModelUsageSummary = { totalRequests: 0, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 0, knownOutputTokens: 0 };
    for (const row of this.db.prepare("SELECT request_id FROM billing_requests WHERE project_id=? AND json_extract(snapshot,'$.version') IN ('billing-request-v3','billing-request-v4','billing-request-v5','billing-request-v6') AND json_extract(snapshot,'$.subject.taskId')=?").iterate(projectId, taskId)) {
      const bill = this.billing.get(String(row.request_id)); result.totalRequests++; if (bill.status === 'pending') result.pendingRequests++;
      if (bill.usage.status === 'unknown') result.unknownRequests++; else { result.knownInputTokens += bill.usage.inputTokens; result.knownOutputTokens += bill.usage.outputTokens; }
    } return result;
  }
  begin(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookReviewRequest']>[1]) {
    this.write(); need(input && Object.keys(input).every(k => ['readId', 'metadata'].includes(k)), 'INVALID_INPUT'); validateModelMetadata(input.metadata);
    assertBookCompletionRequest(this.db, lease.projectId, 'review', lease.taskId, input.metadata.connectionId);
    assertMaterialApplicationRequest(this.db, lease.projectId, 'review', lease.taskId, input.metadata.connectionId);
    need(input.metadata.billing, 'INVALID_MODEL_METADATA'); const leaf = this.leaf(lease, input.readId), runtime = this.runtime(lease.projectId, lease.taskId);
    need(!this.db.prepare('SELECT 1 FROM book_reader_scopes WHERE project_id=? AND task_id=? AND unit_id=?')
      .get(lease.projectId, lease.taskId, leaf.unit.id), 'BOOK_REVIEW_REQUEST_STAGE');
    need(runtime?.connectionId && runtime.connectionId === input.metadata.connectionId, 'BOOK_REVIEW_CONNECTION_REQUIRED');
    need(!this.db.prepare('SELECT 1 FROM book_review_assessments WHERE task_id=? AND unit_id=?').get(lease.taskId, leaf.unit.id), 'BOOK_REVIEW_ALREADY_ASSESSED');
    need(!this.recoverable(lease, { unitId: leaf.unit.id }), 'BOOK_REVIEW_ADOPTION_REQUIRED');
    need(!this.db.prepare("SELECT 1 FROM book_review_request_authorities WHERE task_id=? AND closed_at IS NULL AND json_extract(binding,'$.restorationGeneration')=?").get(lease.taskId, lease.restorationGeneration), 'BOOK_REVIEW_REQUEST_BUSY');
    const usage = this.usage(lease.projectId, lease.taskId), budget = runtime.policy.budget;
    need(usage.totalRequests < budget.maxRequests && (budget.unknownUsagePolicy !== 'stop' || usage.unknownRequests === 0)
      && (budget.maxTotalTokens === undefined || usage.knownInputTokens + usage.knownOutputTokens < budget.maxTotalTokens), 'MODEL_BUDGET_EXCEEDED');
    const id = randomUUID(), now = this.host.now(), packet = buildBookReviewPacket(leaf), token = randomBytes(32).toString('base64url');
    need(packet.version === 'book-review-wire-v1');
    const materialApplication = materialApplicationBilling(this.db, lease.projectId, 'review', lease.taskId);
    const binding: BookReviewLeafRequestBinding = { version: 'book-review-request-v1', projectId: lease.projectId, taskId: lease.taskId, basisHash: leaf.basisHash,
      ...(materialApplication ? { materialApplication } : {}),
      requestId: id, unitId: leaf.unit.id, unitHash: leaf.unit.hash, readId: leaf.read.id, input: leaf, packet, inputHash: hashText(packet.text),
      policy: runtime.policy, policyHash: runtime.policyHash, metadata: input.metadata, ownerFence: lease.fence, restorationGeneration: lease.restorationGeneration, claimSequence: leaf.read.claimSequence };
    need(Buffer.byteLength(json(binding)) <= BOOK_REVIEW_BINDING_MAX_BYTES, 'BOOK_REVIEW_INPUT_LIMIT');
    const snapshot: BillingSnapshotV3 = { version: 'billing-request-v3', id, projectId: lease.projectId, projectTitle: this.host.projectTitle(lease.projectId),
      subject: { kind: 'book-review', taskId: lease.taskId, attemptId: id, stage: 'leaf', basisHash: binding.basisHash, unitId: binding.unitId, unitHash: binding.unitHash, bindingHash: hash(binding), policyHash: binding.policyHash,
        ...(materialApplication ? { materialApplication } : {}) },
      connectionId: input.metadata.connectionId, modelId: input.metadata.modelId, protocol: input.metadata.protocol, billing: input.metadata.billing, createdAt: now };
    this.billing.reserve(snapshot); this.db.prepare('INSERT INTO book_review_requests VALUES(?,?,?,?,?,NULL,NULL)').run(id, lease.projectId, lease.taskId, json(binding), now);
    this.db.prepare('INSERT INTO book_review_request_authorities VALUES(?,?,?,?,?,?,NULL,NULL,NULL)').run(id, lease.projectId, lease.taskId, digest(token).toString('hex'), json(binding), now);
    this.host.requestReserved(id); return { ticket: { requestId: id, projectId: lease.projectId, taskId: lease.taskId, token }, request: { ...this.request(lease.projectId, id), binding }, packet };
  }
  beginReader(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookReaderRequest']>[1]): ReturnType<BookReviewExecutionStoreApi['beginBookReaderRequest']> {
    this.write(); const task = this.lease(lease);
    need(input && Object.keys(input).length === 2 && Object.keys(input).every(k => ['scopeId', 'metadata'].includes(k))
      && typeof input.scopeId === 'string', 'INVALID_INPUT');
    validateModelMetadata(input.metadata); need(input.metadata.billing, 'INVALID_MODEL_METADATA');
    assertBookCompletionRequest(this.db, lease.projectId, 'review', lease.taskId, input.metadata.connectionId);
    assertMaterialApplicationRequest(this.db, lease.projectId, 'review', lease.taskId, input.metadata.connectionId);
    const fixed = this.host.readerInput(lease, input.scopeId); validateBookReaderInput(fixed);
    need(fixed.scope.taskId === lease.taskId && fixed.scope.projectId === lease.projectId && fixed.scope.basisHash === task.basis_hash);
    const runtime = this.runtime(lease.projectId, lease.taskId);
    need(runtime?.connectionId === input.metadata.connectionId, 'BOOK_REVIEW_CONNECTION_REQUIRED');
    need(!this.recoverable(lease, { unitId: fixed.scope.unitId }) && !this.recoverReader(lease, input.scopeId), 'BOOK_REVIEW_ADOPTION_REQUIRED');
    need(!this.db.prepare("SELECT 1 FROM book_review_request_authorities WHERE task_id=? AND closed_at IS NULL AND json_extract(binding,'$.restorationGeneration')=?")
      .get(lease.taskId, lease.restorationGeneration), 'BOOK_REVIEW_REQUEST_BUSY');
    const usage = this.usage(lease.projectId, lease.taskId), budget = runtime.policy.budget;
    need(usage.totalRequests < budget.maxRequests && (budget.unknownUsagePolicy !== 'stop' || usage.unknownRequests === 0)
      && (budget.maxTotalTokens === undefined || usage.knownInputTokens + usage.knownOutputTokens < budget.maxTotalTokens), 'MODEL_BUDGET_EXCEEDED');
    const claim = this.db.prepare("SELECT sequence,data FROM book_review_events WHERE task_id=? AND type='book-review.claimed' ORDER BY sequence DESC LIMIT 1").get(lease.taskId);
    need(claim && hash(parse(claim.data)) === hash({ fence: lease.fence, generation: lease.restorationGeneration }), 'BOOK_REVIEW_LEASE_LOST');
    const id = randomUUID(), now = this.host.now(), packet = buildBookReaderPacket(fixed), token = randomBytes(32).toString('base64url');
    const materialApplication = materialApplicationBilling(this.db, lease.projectId, 'review', lease.taskId);
    const binding: BookReaderRequestBinding = { version: 'book-review-request-v5', stage: 'reader', projectId: lease.projectId,
      taskId: lease.taskId, basisHash: fixed.scope.basisHash, requestId: id, unitId: fixed.scope.unitId, unitHash: fixed.scope.unitHash,
      readId: fixed.scope.readId, scopeId: fixed.scopeId, scopeHash: fixed.scopeHash, input: fixed, packet, inputHash: hashText(packet.text),
      policy: runtime.policy, policyHash: runtime.policyHash, metadata: input.metadata, ownerFence: lease.fence,
      restorationGeneration: lease.restorationGeneration, claimSequence: Number(claim.sequence), ...(materialApplication ? { materialApplication } : {}) };
    need(Buffer.byteLength(json(binding)) <= BOOK_REVIEW_BINDING_MAX_BYTES, 'BOOK_REVIEW_INPUT_LIMIT');
    validateBookReaderScopeBinding(this.db, binding);
    const snapshot: BillingSnapshotV3 = { version: 'billing-request-v3', id, projectId: lease.projectId, projectTitle: this.host.projectTitle(lease.projectId),
      subject: { kind: 'book-review', taskId: lease.taskId, attemptId: id, stage: 'leaf', basisHash: binding.basisHash,
        unitId: binding.unitId, unitHash: binding.unitHash, bindingHash: hash(binding), policyHash: binding.policyHash,
        ...(materialApplication ? { materialApplication } : {}) },
      connectionId: input.metadata.connectionId, modelId: input.metadata.modelId, protocol: input.metadata.protocol, billing: input.metadata.billing, createdAt: now };
    this.billing.reserve(snapshot); this.db.prepare('INSERT INTO book_review_requests VALUES(?,?,?,?,?,NULL,NULL)').run(id, lease.projectId, lease.taskId, json(binding), now);
    this.db.prepare('INSERT INTO book_review_request_authorities VALUES(?,?,?,?,?,?,NULL,NULL,NULL)').run(id, lease.projectId, lease.taskId, digest(token).toString('hex'), json(binding), now);
    this.host.requestReserved(id);
    return { ticket: { requestId: id, projectId: lease.projectId, taskId: lease.taskId, token }, request: { ...this.request(lease.projectId, id), binding }, packet };
  }
  beginModel(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookIssueReviewRequest']>[1]) {
    return this.beginScoped(lease, input, 'issue-review');
  }
  beginSource(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookSourceReviewRequest']>[1]) {
    return this.beginScoped(lease, input, 'synthesis');
  }
  beginAggregate(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookAggregateReviewRequest']>[1]) {
    return this.beginScoped(lease, input, 'aggregate');
  }
  beginRepairPlanning(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookRepairPlanningRequest']>[1]) {
    return this.beginScoped(lease, input, 'repair-planning');
  }
  private beginScoped(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookIssueReviewRequest']>[1], stage: 'issue-review'): ReturnType<BookReviewExecutionStoreApi['beginBookIssueReviewRequest']>;
  private beginScoped(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookSourceReviewRequest']>[1], stage: 'synthesis'): ReturnType<BookReviewExecutionStoreApi['beginBookSourceReviewRequest']>;
  private beginScoped(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookAggregateReviewRequest']>[1], stage: 'aggregate'): ReturnType<BookReviewExecutionStoreApi['beginBookAggregateReviewRequest']>;
  private beginScoped(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookRepairPlanningRequest']>[1], stage: 'repair-planning'): ReturnType<BookReviewExecutionStoreApi['beginBookRepairPlanningRequest']>;
  private beginScoped(lease: BookReviewLease, input: Parameters<BookReviewExecutionStoreApi['beginBookIssueReviewRequest']>[1], stage: 'issue-review' | 'synthesis' | 'aggregate' | 'repair-planning'):
    { ticket: BookReviewRequestTicket; request: BookReviewRequest<BookReviewScopedRequestBinding>; packet: BookReviewWirePacketV2 } {
    this.write(); const task = this.lease(lease);
    need(input && typeof input === 'object' && Object.keys(input).length === 2 && Object.keys(input).every(k => ['scopeId', 'metadata'].includes(k))
      && typeof input.scopeId === 'string' && input.scopeId.length > 0 && input.scopeId.length <= 200, 'INVALID_INPUT');
    validateModelMetadata(input.metadata); need(input.metadata.billing, 'INVALID_MODEL_METADATA');
    assertBookCompletionRequest(this.db, lease.projectId, 'review', lease.taskId, input.metadata.connectionId);
    assertMaterialApplicationRequest(this.db, lease.projectId, 'review', lease.taskId, input.metadata.connectionId);
    const review = stage === 'issue-review' ? { stage, input: this.host.issueInput(lease, input.scopeId) }
      : stage === 'aggregate' ? { stage, input: this.host.aggregateInput(lease, input.scopeId) }
      : stage === 'repair-planning' ? { stage, input: this.host.planningInput(lease, input.scopeId) }
      : { stage, input: this.host.sourceInput(lease, input.scopeId) };
    if (review.stage === 'issue-review') validateBookIssueReviewInput(review.input);
    else if (review.stage === 'aggregate') validateBookAggregateReviewInput(review.input);
    else if (review.stage === 'repair-planning') validateBookRepairPlanningInput(review.input);
    else validateBookSourceReviewInput(review.input);
    const fixed = review.input;
    need(fixed.scopeId === input.scopeId && fixed.scope.taskId === lease.taskId && fixed.scope.basisHash === task.basis_hash);
    const runtime = this.runtime(lease.projectId, lease.taskId);
    need(runtime?.connectionId && runtime.connectionId === input.metadata.connectionId, 'BOOK_REVIEW_CONNECTION_REQUIRED');
    need(!this.db.prepare('SELECT 1 FROM book_review_work_results WHERE scope_id=?').get(input.scopeId), 'BOOK_REVIEW_ALREADY_ASSESSED');
    need(!this.recoverable(lease, { scopeId: input.scopeId }), 'BOOK_REVIEW_ADOPTION_REQUIRED');
    need(!this.db.prepare("SELECT 1 FROM book_review_request_authorities WHERE task_id=? AND closed_at IS NULL AND json_extract(binding,'$.restorationGeneration')=?").get(lease.taskId, lease.restorationGeneration), 'BOOK_REVIEW_REQUEST_BUSY');
    const usage = this.usage(lease.projectId, lease.taskId), budget = runtime.policy.budget;
    need(usage.totalRequests < budget.maxRequests && (budget.unknownUsagePolicy !== 'stop' || usage.unknownRequests === 0)
      && (budget.maxTotalTokens === undefined || usage.knownInputTokens + usage.knownOutputTokens < budget.maxTotalTokens), 'MODEL_BUDGET_EXCEEDED');
    const claim = this.db.prepare("SELECT sequence,data FROM book_review_events WHERE task_id=? AND type='book-review.claimed' ORDER BY sequence DESC LIMIT 1").get(lease.taskId);
    need(claim && hash(parse(claim.data)) === hash({ fence: lease.fence, generation: lease.restorationGeneration }), 'BOOK_REVIEW_LEASE_LOST');
    const id = randomUUID(), now = this.host.now(), packet = review.stage === 'issue-review' ? buildBookIssueReviewPacket(review.input)
      : review.stage === 'aggregate' ? buildBookAggregateReviewPacket(review.input)
      : review.stage === 'repair-planning' ? buildBookRepairPlanningPacket(review.input) : buildBookSourceReviewPacket(review.input), token = randomBytes(32).toString('base64url');
    const materialApplication = materialApplicationBilling(this.db, lease.projectId, 'review', lease.taskId);
    const common = { version: 'book-review-request-v2' as const, projectId: lease.projectId, taskId: lease.taskId, basisHash: fixed.scope.basisHash,
      ...(materialApplication ? { materialApplication } : {}),
      requestId: id, runId: fixed.scope.runId, scopeId: fixed.scopeId, scopeHash: fixed.scopeHash, packet, inputHash: hashText(packet.text),
      policy: runtime.policy, policyHash: runtime.policyHash, metadata: input.metadata, ownerFence: lease.fence, restorationGeneration: lease.restorationGeneration, claimSequence: Number(claim.sequence) };
    const binding: BookReviewScopedRequestBinding = review.stage === 'aggregate' ? { ...common, version: 'book-review-request-v3', stage: review.input.scope.purpose === 'book-final' ? 'final-review' : 'synthesis', input: review.input }
      : review.stage === 'repair-planning' ? { ...common, version: 'book-review-request-v4', stage: 'synthesis', input: review.input }
      : review.stage === 'issue-review' ? { ...common, stage: review.stage, input: review.input }
      : { ...common, stage: review.stage, input: review.input };
    need(Buffer.byteLength(json(binding)) <= BOOK_REVIEW_BINDING_MAX_BYTES, 'BOOK_REVIEW_INPUT_LIMIT');
    validateModelScopeBinding(this.db, binding);
    const run = this.db.prepare('SELECT ledger_hash,leaf_count,imported_leaf_count FROM book_review_closure_runs WHERE id=?').get(binding.runId);
    const ledgerHash = binding.version === 'book-review-request-v4' ? binding.input.scope.targetSet.basis.ledgerHash : binding.input.scope.inputLedgerHash;
    need(run && run.ledger_hash === ledgerHash && run.leaf_count === run.imported_leaf_count, 'CLOSURE_LEDGER_CHANGED');
    const billCommon = { id, projectId: lease.projectId, projectTitle: this.host.projectTitle(lease.projectId),
      connectionId: input.metadata.connectionId, modelId: input.metadata.modelId, protocol: input.metadata.protocol, billing: input.metadata.billing, createdAt: now };
    const subjectCommon = { kind: 'book-review' as const, taskId: lease.taskId, attemptId: id, basisHash: binding.basisHash,
        ...(materialApplication ? { materialApplication } : {}),
        runId: binding.runId, scopeId: binding.scopeId, scopeHash: binding.scopeHash, bindingHash: hash(binding), policyHash: binding.policyHash },
      snapshot: BillingSnapshotV4 | BillingSnapshotV5 | BillingSnapshotV6 = binding.version === 'book-review-request-v4'
        ? { ...billCommon, version: 'billing-request-v6', subject: { ...subjectCommon, stage: binding.stage, scopePurpose: binding.input.scope.purpose } }
        : binding.version === 'book-review-request-v3'
        ? { ...billCommon, version: 'billing-request-v5', subject: { ...subjectCommon, stage: binding.stage, scopePurpose: binding.input.scope.purpose } }
        : { ...billCommon, version: 'billing-request-v4', subject: { ...subjectCommon, stage: binding.stage } };
    this.billing.reserve(snapshot); this.db.prepare('INSERT INTO book_review_requests VALUES(?,?,?,?,?,NULL,NULL)').run(id, lease.projectId, lease.taskId, json(binding), now);
    this.db.prepare('INSERT INTO book_review_request_authorities VALUES(?,?,?,?,?,?,NULL,NULL,NULL)').run(id, lease.projectId, lease.taskId, digest(token).toString('hex'), json(binding), now);
    this.host.requestReserved(id); return { ticket: { requestId: id, projectId: lease.projectId, taskId: lease.taskId, token }, request: { ...this.request(lease.projectId, id), binding }, packet };
  }
  private owner(ticket: BookReviewRequestTicket, allowClosed = false): Row {
    need(ticket && typeof ticket.token === 'string' && ticket.token.length <= 256, 'BOOK_REVIEW_REQUEST_OWNER');
    const row = this.db.prepare('SELECT * FROM book_review_request_authorities WHERE request_id=?').get(ticket.requestId);
    need(row && row.project_id === ticket.projectId && row.task_id === ticket.taskId && /^[a-f0-9]{64}$/.test(String(row.token_hash))
      && timingSafeEqual(digest(ticket.token), Buffer.from(String(row.token_hash), 'hex')), 'BOOK_REVIEW_REQUEST_OWNER');
    need(allowClosed || row.closed_at === null, 'BOOK_REVIEW_REQUEST_CLOSED'); return row;
  }
  delivery(ticket: BookReviewRequestTicket, capability: PreparedBookReviewDelivery): void {
    this.write(); const owner = this.owner(ticket), binding = parse<BookReviewRequestBinding>(owner.binding), request = this.request(ticket.projectId, ticket.requestId);
    const task = this.task(ticket.projectId, ticket.taskId);
    need(hash(request.binding) === hash(binding) && request.outcome === null && task.generation === binding.restorationGeneration
      && this.host.generation(ticket.projectId) === binding.restorationGeneration, 'BOOK_REVIEW_DELIVERY_STALE');
    const proof = inspectBookReviewDelivery(capability, binding);
    need(binding.metadata.protocol === 'copilot-sdk' || binding.metadata.protocol === proof.protocol, 'BOOK_REVIEW_DELIVERY_INVALID');
    const value: BookReviewDelivery = { ...proof, requestId: ticket.requestId, projectId: ticket.projectId, taskId: ticket.taskId, createdAt: this.host.now() };
    const old = this.db.prepare('SELECT payload FROM book_review_deliveries WHERE request_id=?').get(ticket.requestId);
    if (old) { const prior = parse<BookReviewDelivery>(old.payload); need(hash({ ...prior, createdAt: 0 }) === hash({ ...value, createdAt: 0 }), 'BOOK_REVIEW_DELIVERY_CONFLICT'); return; }
    this.db.prepare('INSERT INTO book_review_deliveries VALUES(?,?,?,?,?,?)').run(ticket.requestId, ticket.projectId, ticket.taskId, json(value), hash(value), value.createdAt);
    this.host.outputRecorded(ticket.requestId);
  }
  received(ticket: BookReviewRequestTicket, raw: BookReviewRawOutput): ReceivedBookReviewOutput {
    this.write(); const owner = this.owner(ticket); validateBookReviewRawOutput(raw); const binding = parse<BookReviewRequestBinding>(owner.binding);
    need(binding.metadata.protocol === 'copilot-sdk' || raw.protocol === binding.metadata.protocol, 'BOOK_REVIEW_OUTPUT_PROTOCOL');
    const payload = json(raw), old = this.receivedOutput(ticket.projectId, ticket.requestId);
    if (old) { need(old.hash === hash(raw) && hash(old.binding) === hash(binding), 'BOOK_REVIEW_OUTPUT_CONFLICT'); return old; }
    this.db.prepare('INSERT INTO book_review_received_outputs VALUES(?,?,?,?,?,?,?,?,?)').run(ticket.requestId, ticket.projectId, ticket.requestId,
      json(binding), payload, hash(raw), [...payload].length, Buffer.byteLength(payload), this.host.now());
    this.host.outputRecorded(ticket.requestId); return this.receivedOutput(ticket.projectId, ticket.requestId)!;
  }
  observe(ticket: BookReviewRequestTicket, observation: BillingObservationInput) { this.write(); this.owner(ticket);
    const before = this.billing.get(ticket.requestId).observationCount; this.billing.observe(ticket.requestId, observation, this.host.now());
    this.host.observationRecorded(ticket.requestId, this.billing.get(ticket.requestId).observationCount > before); }
  settle(ticket: BookReviewRequestTicket, outcome: ModelRequestOutcome) { this.write(); const owner = this.owner(ticket), normalized = normalizeModelOutcome(outcome), now = this.host.now();
    if (owner.outcome !== null) { need(hash(parse(owner.outcome)) === hash(normalized), 'BOOK_REVIEW_REQUEST_CONFLICT'); return; }
    this.billing.settle(ticket.requestId, normalized, now);
    this.db.prepare('UPDATE book_review_request_authorities SET outcome=?,finished_at=? WHERE request_id=?').run(json(normalized), now, ticket.requestId);
    this.db.prepare('UPDATE book_review_requests SET outcome=?,finished_at=? WHERE id=? AND outcome IS NULL').run(json(normalized), now, ticket.requestId);
    this.host.requestSettled(ticket.requestId);
  }
  close(ticket: BookReviewRequestTicket) { this.write(); const owner = this.owner(ticket, true); if (owner.closed_at !== null) return;
    need(owner.outcome !== null, 'BOOK_REVIEW_ACCOUNTING_OPEN'); const outcome = parse<ModelRequestOutcome>(owner.outcome);
    need(outcome.status !== 'succeeded' || this.receivedOutput(ticket.projectId, ticket.requestId), 'BOOK_REVIEW_OUTPUT_MISSING');
    this.db.prepare('UPDATE book_review_request_authorities SET closed_at=? WHERE request_id=?').run(this.host.now(), ticket.requestId); this.host.accountingClosed(ticket.requestId); }
  readerAdoptionBinding(lease: BookReviewLease, requestId: string, stage: 'reader', submission: BookReaderSubmission,
    permit?: BookReviewRecoveryPermit): BookReaderRequestBinding {
    this.write(); this.lease(lease); const binding = this.request(lease.projectId, requestId).binding;
    need(stage === 'reader' && binding.version === 'book-review-request-v5', 'BOOK_REVIEW_REQUEST_STAGE');
    const raw = closedBookReviewResult(this.db, lease, binding), call = raw.toolCalls[0];
    need(raw.toolCalls.length === 1 && call?.name === 'submit_book_reader', 'BOOK_REVIEW_RAW_MISMATCH');
    let value: unknown; try { value = JSON.parse(call.arguments); } catch { throw new DomainError('BOOK_REVIEW_RAW_MISMATCH', 'Reader arguments are not valid JSON.'); }
    need(hash(value) === hash(submission), 'BOOK_REVIEW_RAW_MISMATCH');
    validateBookReaderSubmission(submission, binding.input);
    assertBookReviewResultOwner(this.db, lease, binding, permit); return binding;
  }
  /** Called only after the reader result has been admitted in this transaction.
   * Its original owner/recovery permit has already been checked and consumed. */
  saveReaderAssessment(lease: BookReviewLease, requestId: string, assessment: BookReviewLeafAssessment): StoredBookReviewAssessment {
    this.write(); this.lease(lease); const binding = this.request(lease.projectId, requestId).binding;
    need(binding.version === 'book-review-request-v5', 'BOOK_REVIEW_REQUEST_STAGE');
    const row = this.db.prepare('SELECT payload,hash,scope_id FROM book_reader_results WHERE project_id=? AND task_id=? AND request_id=?')
      .get(lease.projectId, lease.taskId, requestId); need(row, 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
    const action = validateBookReaderSubmission(parse(row.payload), binding.input);
    need(row.hash === hash(action) && row.scope_id === binding.scopeId && action.action === 'assess'
      && hash(action.assessment) === hash(assessment), 'BOOK_REVIEW_RAW_MISMATCH');
    const old = this.db.prepare('SELECT * FROM book_review_assessments WHERE request_id=?').get(requestId);
    if (old) { need(old.hash === hash(assessment), 'BOOK_REVIEW_ASSESSMENT_CONFLICT'); return assessmentRow(old); }
    need(!this.db.prepare('SELECT 1 FROM book_review_assessments WHERE task_id=? AND unit_id=?').get(lease.taskId, binding.unitId), 'BOOK_REVIEW_ALREADY_ASSESSED');
    const id = randomUUID(), now = this.host.now(); this.db.prepare('INSERT INTO book_review_assessments VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id, lease.projectId, lease.taskId, requestId, binding.unitId, binding.unitHash, json(assessment), hash(assessment), now);
    this.host.outputRecorded(requestId); return this.assessment(lease.projectId, id);
  }
  save(lease: BookReviewLease, requestId: string, assessment: BookReviewLeafAssessment, permit?: BookReviewRecoveryPermit): StoredBookReviewAssessment {
    this.write(); this.lease(lease); const request = this.request(lease.projectId, requestId), b = request.binding;
    need(b.version === 'book-review-request-v1', 'BOOK_REVIEW_REQUEST_STAGE');
    need(!this.db.prepare('SELECT 1 FROM book_reader_scopes WHERE project_id=? AND task_id=? AND unit_id=?')
      .get(lease.projectId, lease.taskId, b.unitId), 'BOOK_REVIEW_REQUEST_STAGE');
    assertBookReviewResultOwner(this.db, lease, b, permit);
    need(hash(this.leafInput(lease, b.readId, false)) === hash(b.input), 'BOOK_REVIEW_SOURCE_CHANGED');
    need(request.outcome?.status === 'succeeded', 'BOOK_REVIEW_REQUEST_UNSETTLED');
    const raw = this.receivedOutput(lease.projectId, requestId); need(raw && hash(raw.binding) === hash(b), 'BOOK_REVIEW_OUTPUT_MISSING');
    const delivery = this.db.prepare('SELECT payload FROM book_review_deliveries WHERE request_id=?').get(requestId); need(delivery, 'BOOK_REVIEW_DELIVERY_MISSING');
    need(parse<BookReviewDelivery>(delivery.payload).bindingHash === hash(b));
    validateBookReviewLeafAssessment(assessment, b.input); validateRawAssessment(raw.raw, assessment);
    const old = this.db.prepare('SELECT * FROM book_review_assessments WHERE request_id=?').get(requestId);
    if (old) { need(old.hash === hash(assessment), 'BOOK_REVIEW_ASSESSMENT_CONFLICT'); return assessmentRow(old); }
    validateNewBookReviewLeafAssessment(assessment, b.input);
    need(!this.db.prepare('SELECT 1 FROM book_review_assessments WHERE task_id=? AND unit_id=?').get(lease.taskId, b.unitId), 'BOOK_REVIEW_ALREADY_ASSESSED');
    const id = randomUUID(), now = this.host.now(); this.db.prepare('INSERT INTO book_review_assessments VALUES(?,?,?,?,?,?,?,?,?)')
      .run(id, lease.projectId, lease.taskId, requestId, b.unitId, b.unitHash, json(assessment), hash(assessment), now);
    this.host.outputRecorded(requestId); return this.assessment(lease.projectId, id);
  }
  request(projectId: string, requestId: string) { const r = this.db.prepare('SELECT * FROM book_review_requests WHERE project_id=? AND id=?').get(projectId, requestId); need(r, 'BOOK_REVIEW_REQUEST_NOT_FOUND'); return requestRow(r); }
  receivedOutput(projectId: string, requestId: string) { const r = this.db.prepare('SELECT * FROM book_review_received_outputs WHERE project_id=? AND request_id=?').get(projectId, requestId); return r ? rawRow(r) : null; }
  assessment(projectId: string, id: string) { const r = this.db.prepare('SELECT * FROM book_review_assessments WHERE project_id=? AND id=?').get(projectId, id); need(r, 'BOOK_REVIEW_ASSESSMENT_NOT_FOUND'); return assessmentRow(r); }
  private list<T>(table: string, projectId: string, taskId: string, query: BookReviewPageQuery | undefined, map: (row: Row) => T) {
    this.task(projectId, taskId); const { offset, limit } = pageQuery(query), total = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id=? AND task_id=?`).get(projectId, taskId)!.n);
    const items: T[] = [];
    for (const row of this.db.prepare(`SELECT * FROM ${table} WHERE project_id=? AND task_id=? ORDER BY rowid LIMIT ? OFFSET ?`).iterate(projectId, taskId, limit, offset)) {
      const value = map(row), proposed = json({ items: [...items, value], total, nextOffset: offset + items.length + 1 });
      if (Buffer.byteLength(proposed) > 1048576 || [...proposed].length > 524288) { need(items.length > 0, 'BOOK_REVIEW_PAGE_LIMIT'); break; } items.push(value);
    }
    return { items, total, nextOffset: offset + items.length < total ? offset + items.length : null };
  }
  requests(projectId: string, taskId: string, query?: BookReviewPageQuery) { return this.list('book_review_requests', projectId, taskId, query, requestRow); }
  assessments(projectId: string, taskId: string, query?: BookReviewPageQuery) { return this.list('book_review_assessments', projectId, taskId, query, assessmentRow); }
  progress(projectId: string, taskId: string): BookReviewExecutionProgress {
    const task = this.task(projectId, taskId), basis = parse<BookReviewBasis>(task.basis);
    const byView: BookReviewExecutionProgress['byView'] = { 'reader-sequential': { totalUnits: 0, assessedUnits: 0, unavailableUnits: 0 }, 'author-audit': { totalUnits: 0, assessedUnits: 0, unavailableUnits: 0 } };
    for (const row of this.db.prepare("SELECT json_extract(u.payload,'$.view') AS view,json_extract(a.payload,'$.status') AS status,COUNT(*) AS n FROM book_review_units u LEFT JOIN book_review_assessments a ON a.task_id=u.task_id AND a.unit_id=u.unit_id WHERE u.task_id=? GROUP BY view,status").iterate(taskId)) {
      const view = byView[row.view as keyof typeof byView]; need(view); view.totalUnits += Number(row.n);
      if (row.status === 'assessed') view.assessedUnits += Number(row.n); else if (row.status === 'unavailable') view.unavailableUnits += Number(row.n);
    }
    const next = this.db.prepare('SELECT u.unit_id FROM book_review_units u LEFT JOIN book_review_assessments a ON a.task_id=u.task_id AND a.unit_id=u.unit_id WHERE u.task_id=? AND a.id IS NULL ORDER BY u.ordinal LIMIT 1').get(taskId);
    return { totalUnits: basis.unitCount, assessedUnits: byView['reader-sequential'].assessedUnits + byView['author-audit'].assessedUnits,
      unavailableUnits: byView['reader-sequential'].unavailableUnits + byView['author-audit'].unavailableUnits, byView,
      nextUnitId: next ? String(next.unit_id) : null, usage: this.usage(projectId, taskId) };
  }
}
/** Ordinary save remains exact-owner only. A successor needs the capability
 * created and consumed inside the dedicated recovery transaction. */
export function assertBookReviewResultOwner(db: DatabaseSync, lease: BookReviewLease, binding: BookReviewRequestBinding, permit?: BookReviewRecoveryPermit): void {
  need(binding.projectId === lease.projectId && binding.taskId === lease.taskId
    && binding.restorationGeneration === lease.restorationGeneration, 'BOOK_REVIEW_LEASE_LOST');
  if (permit === undefined) { need(binding.ownerFence === lease.fence, 'BOOK_REVIEW_LEASE_LOST'); return; }
  const authority = recoveryPermits.get(permit);
  need(db.isTransaction && authority?.db === db && authority.leaseHash === hash(lease)
    && authority.bindingHash === hash(binding), 'BOOK_REVIEW_LEASE_LOST');
  recoveryPermits.delete(permit);
}
function closedBookReviewResult(db: DatabaseSync, lease: BookReviewLease, binding: BookReviewRequestBinding): BookReviewRawOutput {
  need(db.isTransaction, 'BOOK_REVIEW_TRANSACTION_REQUIRED');
  const task = db.prepare('SELECT * FROM book_review_tasks WHERE project_id=? AND id=?').get(lease.projectId, lease.taskId);
  need(task && task.status === 'running' && task.lease_token === lease.token && task.fence === lease.fence && task.generation === lease.restorationGeneration
    && binding.projectId === lease.projectId && binding.taskId === lease.taskId && binding.basisHash === task.basis_hash
    && binding.restorationGeneration === lease.restorationGeneration, 'BOOK_REVIEW_LEASE_LOST');
  validateBookReviewExecutionBinding(db, lease.projectId, binding.requestId, binding);
  const claim = db.prepare("SELECT data FROM book_review_events WHERE task_id=? AND sequence=? AND type='book-review.claimed'").get(lease.taskId, binding.claimSequence);
  const current = db.prepare("SELECT sequence,data FROM book_review_events WHERE task_id=? AND type='book-review.claimed' ORDER BY sequence DESC LIMIT 1").get(lease.taskId);
  const runtime = db.prepare('SELECT policy_hash FROM book_review_runtime WHERE project_id=? AND task_id=?').get(lease.projectId, lease.taskId);
  need(claim && hash(parse(claim.data)) === hash({ fence: binding.ownerFence, generation: binding.restorationGeneration })
    && current && hash(parse(current.data)) === hash({ fence: lease.fence, generation: lease.restorationGeneration })
    && runtime?.policy_hash === binding.policyHash, 'BOOK_REVIEW_LEASE_LOST');
  const request = db.prepare('SELECT * FROM book_review_requests WHERE project_id=? AND task_id=? AND id=?').get(lease.projectId, lease.taskId, binding.requestId);
  const owner = db.prepare('SELECT * FROM book_review_request_authorities WHERE project_id=? AND task_id=? AND request_id=?').get(lease.projectId, lease.taskId, binding.requestId);
  need(request && owner && owner.outcome !== null && request.outcome !== null
    && hash(parse(request.binding)) === hash(binding) && hash(parse(owner.binding)) === hash(binding)
    && hash(parse(owner.outcome)) === hash(parse(request.outcome)) && owner.finished_at === request.finished_at
    && owner.created_at === request.created_at && parse<ModelRequestOutcome>(request.outcome).status === 'succeeded', 'BOOK_REVIEW_RECOVERY_UNAVAILABLE');
  const bill = db.prepare('SELECT snapshot,outcome,finished_at FROM billing_requests WHERE project_id=? AND request_id=?').get(lease.projectId, binding.requestId);
  need(bill?.outcome && hash(parse(bill.outcome)) === hash(parse(request.outcome)) && bill.finished_at === request.finished_at
    && parse<{ createdAt: number }>(bill.snapshot).createdAt === request.created_at, 'BOOK_REVIEW_REQUEST_UNSETTLED');
  need(owner.closed_at !== null, 'BOOK_REVIEW_ACCOUNTING_OPEN');
  const raw = db.prepare('SELECT * FROM book_review_received_outputs WHERE project_id=? AND request_id=?').get(lease.projectId, binding.requestId);
  const delivery = db.prepare('SELECT * FROM book_review_deliveries WHERE project_id=? AND task_id=? AND request_id=?').get(lease.projectId, lease.taskId, binding.requestId);
  need(raw && delivery, 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  const output = parse<BookReviewRawOutput>(raw.payload), proof = parse<BookReviewDelivery>(delivery.payload), text = json(output), image = bookReviewPacketImage(binding.packet);
  validateBookReviewRawOutput(output);
  need(raw.id === binding.requestId && raw.payload_hash === hash(output) && hash(parse(raw.binding)) === hash(binding)
    && raw.bytes === Buffer.byteLength(text) && raw.code_points === [...text].length && integer(raw.created_at)
    && delivery.hash === hash(proof) && proof.bindingHash === hash(binding) && proof.packetHash === binding.inputHash
    && proof.requestId === binding.requestId && proof.projectId === lease.projectId && proof.taskId === lease.taskId
    && proof.role === 'user' && proof.occurrences === 1 && /^[a-f0-9]{64}$/.test(proof.requestHash)
    && Object.keys(proof).length === (image ? 11 : 10) && integer(proof.createdAt) && proof.createdAt === delivery.created_at
    && (image ? proof.visual && hash(proof.visual) === hash({ version: 'book-source-image-delivery-v1', image }) : !Object.hasOwn(proof, 'visual'))
    && ['openai-completions', 'openai-responses'].includes(proof.protocol) && output.protocol === proof.protocol
    && (binding.metadata.protocol === 'copilot-sdk' || binding.metadata.protocol === proof.protocol), 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  if (binding.version === 'book-review-request-v5') validateBookReaderScopeBinding(db, binding);
  else if (binding.version !== 'book-review-request-v1') validateModelScopeBinding(db, binding);
  return output;
}
function validateRawAssessment(raw: BookReviewRawOutput, assessment: BookReviewLeafAssessment) {
  need(raw.toolCalls.length === 1 && raw.toolCalls[0]!.name === 'submit_book_assessment', 'BOOK_REVIEW_RAW_MISMATCH');
  let value: unknown; try { value = JSON.parse(raw.toolCalls[0]!.arguments); } catch { throw new DomainError('BOOK_REVIEW_RAW_MISMATCH', 'The received arguments are not valid JSON.'); }
  need(hash(value) === hash(assessment), 'BOOK_REVIEW_RAW_MISMATCH');
}

function validateBinding(binding: BookReviewRequestBinding, projectId: string, requestId: string, billing: BillingPersistence): void {
  need(binding && typeof binding === 'object' && ['book-review-request-v1', 'book-review-request-v2', 'book-review-request-v3', 'book-review-request-v4', 'book-review-request-v5'].includes(binding.version));
  const names = ['version', 'projectId', 'taskId', 'basisHash', 'requestId', 'input', 'packet', 'inputHash', 'policy', 'policyHash', 'metadata', 'ownerFence', 'restorationGeneration', 'claimSequence',
    ...(Object.hasOwn(binding, 'materialApplication') ? ['materialApplication'] : []),
    ...(binding.version === 'book-review-request-v1' ? ['unitId', 'unitHash', 'readId']
      : binding.version === 'book-review-request-v5' ? ['unitId', 'unitHash', 'readId', 'scopeId', 'scopeHash', 'stage'] : ['runId', 'scopeId', 'scopeHash', 'stage'])];
  need(Object.keys(binding).length === names.length && names.every(k => Object.hasOwn(binding, k))
    && binding.projectId === projectId && binding.requestId === requestId && Buffer.byteLength(json(binding)) <= BOOK_REVIEW_BINDING_MAX_BYTES);
  need(integer(binding.ownerFence, 1) && integer(binding.restorationGeneration) && integer(binding.claimSequence, 1));
  if (Object.hasOwn(binding, 'materialApplication')) {
    validateMaterialApplicationBilling(binding.materialApplication);
    need(binding.version === 'book-review-request-v1' || binding.version === 'book-review-request-v2' || binding.version === 'book-review-request-v5');
  }
  validateModelMetadata(binding.metadata); validateModelBudget(binding.policy.budget);
  need(Object.keys(binding.policy).length === 2 && binding.policy.version === 'book-review-execution-v1' && binding.policyHash === hash(binding.policy));
  const bill = billing.get(requestId).snapshot; need(bill.projectId === projectId);
  if (binding.version === 'book-review-request-v1') {
    validateBookReviewLeafInput(binding.input);
    need(binding.taskId === binding.input.taskId && binding.basisHash === binding.input.basisHash && binding.unitId === binding.input.unit.id
      && binding.unitHash === binding.input.unit.hash && binding.readId === binding.input.read.id
      && binding.ownerFence === binding.input.read.ownerFence && binding.restorationGeneration === binding.input.read.restorationGeneration
      && binding.claimSequence === binding.input.read.claimSequence && binding.input.read.projectId === projectId
      && hash(binding.packet) === hash(buildBookReviewPacket(binding.input)) && binding.inputHash === hashText(binding.packet.text));
    need(bill.version === 'billing-request-v3' && hash(bill.subject) === hash({ kind: 'book-review', taskId: binding.taskId, attemptId: requestId,
      stage: 'leaf', basisHash: binding.basisHash, unitId: binding.unitId, unitHash: binding.unitHash, bindingHash: hash(binding), policyHash: binding.policyHash,
      ...(binding.materialApplication ? { materialApplication: binding.materialApplication } : {}) }));
  } else if (binding.version === 'book-review-request-v5') {
    validateBookReaderInput(binding.input); const scope = binding.input.scope;
    need(binding.stage === 'reader' && binding.taskId === scope.taskId && projectId === scope.projectId
      && binding.basisHash === scope.basisHash && binding.unitId === scope.unitId && binding.unitHash === scope.unitHash
      && binding.readId === scope.readId && binding.scopeId === binding.input.scopeId && binding.scopeHash === binding.input.scopeHash
      && hash(binding.packet) === hash(buildBookReaderPacket(binding.input)) && binding.inputHash === hashText(binding.packet.text));
    need(bill.version === 'billing-request-v3' && hash(bill.subject) === hash({ kind: 'book-review', taskId: binding.taskId, attemptId: requestId,
      stage: 'leaf', basisHash: binding.basisHash, unitId: binding.unitId, unitHash: binding.unitHash, bindingHash: hash(binding), policyHash: binding.policyHash,
      ...(binding.materialApplication ? { materialApplication: binding.materialApplication } : {}) }));
  } else {
    if (binding.version === 'book-review-request-v4') {
      validateBookRepairPlanningInput(binding.input); need(binding.stage === 'synthesis');
      need(binding.input.scope.targetSet.basis.projectId === projectId);
    } else if (binding.version === 'book-review-request-v3') {
      validateBookAggregateReviewInput(binding.input);
      need(binding.stage === (binding.input.scope.purpose === 'book-final' ? 'final-review' : 'synthesis'));
    } else if (binding.stage === 'issue-review') {
      validateBookIssueReviewInput(binding.input);
      if (binding.input.scope.version === 'book-issue-review-scope-v2') need(binding.input.scope.projectId === projectId);
    }
    else { need(binding.stage === 'synthesis'); validateBookSourceReviewInput(binding.input); }
    const packet = binding.version === 'book-review-request-v4' ? buildBookRepairPlanningPacket(binding.input)
      : binding.version === 'book-review-request-v3' ? buildBookAggregateReviewPacket(binding.input)
      : binding.stage === 'issue-review' ? buildBookIssueReviewPacket(binding.input) : buildBookSourceReviewPacket(binding.input);
    need(binding.taskId === binding.input.scope.taskId && binding.basisHash === binding.input.scope.basisHash
      && binding.runId === binding.input.scope.runId && binding.scopeId === binding.input.scopeId && binding.scopeHash === binding.input.scopeHash
      && hash(binding.packet) === hash(packet) && binding.inputHash === hashText(binding.packet.text));
    need(bill.version === (binding.version === 'book-review-request-v4' ? 'billing-request-v6' : binding.version === 'book-review-request-v3' ? 'billing-request-v5' : 'billing-request-v4') && hash(bill.subject) === hash({ kind: 'book-review', taskId: binding.taskId, attemptId: requestId,
      stage: binding.stage, basisHash: binding.basisHash, runId: binding.runId, scopeId: binding.scopeId, scopeHash: binding.scopeHash,
      bindingHash: hash(binding), policyHash: binding.policyHash,
      ...(binding.materialApplication ? { materialApplication: binding.materialApplication } : {}),
      ...(binding.version === 'book-review-request-v3' || binding.version === 'book-review-request-v4' ? { scopePurpose: binding.input.scope.purpose } : {}) }));
  }
  need(hash({ connectionId: bill.connectionId, modelId: bill.modelId, protocol: bill.protocol, billing: bill.billing }) === hash(binding.metadata));
}

/** Validate one frozen request contract against its independent billing record.
 * This intentionally grants no delivery, ownership or adoption authority. */
export function validateBookReviewExecutionBinding(db: DatabaseSync, projectId: string, requestId: string, binding: BookReviewRequestBinding): void {
  validateBinding(binding, projectId, requestId, new BillingPersistence(db));
  const retained = materialApplicationBilling(db, projectId, 'review', binding.taskId);
  need(hash(retained ?? null) === hash(binding.materialApplication ?? null), 'MATERIAL_APPLICATION_BILLING_MISMATCH');
}

/** Current/historical request rows need their actual immutable scope. Orphan
 * retained paid outputs deliberately use validateBinding alone after restore:
 * they remain cost/raw evidence and never confer adoption authority. */
function validateModelScopeBinding(db: DatabaseSync, binding: BookReviewScopedRequestBinding): void {
  const run = db.prepare('SELECT * FROM book_review_closure_runs WHERE id=? AND project_id=? AND task_id=?').get(binding.runId, binding.projectId, binding.taskId);
  const scope = db.prepare('SELECT * FROM book_review_work_scopes WHERE id=? AND run_id=? AND project_id=? AND task_id=?')
    .get(binding.scopeId, binding.runId, binding.projectId, binding.taskId);
  need(run && run.basis_hash === binding.basisHash && scope && scope.stage === binding.stage && scope.hash === binding.scopeHash
    && hash(parse(scope.payload)) === binding.scopeHash && hash(parse(scope.payload)) === hash(binding.input.scope)
    && binding.scopeId === `${binding.version === 'book-review-request-v4' ? 'repair-planning' : binding.version === 'book-review-request-v3' ? 'aggregate' : binding.stage === 'issue-review' ? 'issue' : 'source'}-scope-${binding.scopeHash}`);
  if (binding.version === 'book-review-request-v3' || binding.version === 'book-review-request-v4') need(scope.purpose === binding.input.scope.purpose);
  else if (binding.stage === 'synthesis') need(scope.purpose === binding.input.scope.purpose
    && run.logical_inventory_hash === binding.input.scope.inventoryHash && run.physical_inventory_hash === binding.input.scope.physicalInventoryHash
    && run.source_manifest_hash === binding.input.scope.manifestHash);
}

/** Run after task/source archive replay and billing validation. Historical
 * requests are checked against exact frozen source rows, not today's book.
 * Orphan retained raw is checked against its independent billing binding. */
export function validateBookReviewExecutionArchive(db: DatabaseSync, projectId: string, taskId?: string): void {
  try {
    if (taskId !== undefined) need(typeof taskId === 'string' && taskId.length > 0
      && db.prepare('SELECT 1 FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, taskId));
    const billing = new BillingPersistence(db), source = new BookReviewPersistence(db, { now: () => 0, generation: () => 0,
      assertAvailable: () => {}, capture: () => { throw new Error('Archive validation cannot capture current sources.'); } });
    const runtimes = new Map<string, BookReviewRuntime>(), requests = new Map<string, BookReviewRequest>(), outputs = new Map<string, ReceivedBookReviewOutput>();
    const assessments = new Map<string, StoredBookReviewAssessment>(), deliveries = new Map<string, BookReviewDelivery>();
    for (const row of db.prepare(`SELECT * FROM book_review_runtime WHERE project_id=?${taskId === undefined ? '' : ' AND task_id=?'}`).iterate(...(taskId === undefined ? [projectId] : [projectId, taskId]))) {
      const policy = parse<BookReviewRuntime['policy']>(row.policy); need(policy.version === 'book-review-execution-v1' && Object.keys(policy).length === 2);
      validateModelBudget(policy.budget); need(row.policy_hash === hash(policy) && integer(row.created_at));
      need(row.connection_id === null || typeof row.connection_id === 'string' && /^[^\u0000-\u001f\u007f\ud800-\udfff]{1,200}$/u.test(row.connection_id));
      need(db.prepare('SELECT 1 FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, row.task_id!));
      need(!db.prepare("SELECT 1 FROM billing_requests WHERE project_id=? AND json_extract(snapshot,'$.version') IN ('billing-request-v3','billing-request-v4','billing-request-v5','billing-request-v6') AND json_extract(snapshot,'$.subject.taskId')=? AND json_extract(snapshot,'$.subject.policyHash')<>? LIMIT 1").get(projectId, row.task_id!, row.policy_hash!));
      runtimes.set(String(row.task_id), { taskId: String(row.task_id), projectId, policy, policyHash: String(row.policy_hash), connectionId: row.connection_id as string | null, createdAt: Number(row.created_at) });
    }
    for (const row of db.prepare(`SELECT * FROM book_review_requests WHERE project_id=?${taskId === undefined ? '' : ' AND task_id=?'}`).iterate(...(taskId === undefined ? [projectId] : [projectId, taskId]))) {
      const request = requestRow(row), b = request.binding; validateBookReviewExecutionBinding(db, projectId, request.id, b);
      need(request.taskId === b.taskId && integer(request.createdAt) && request.createdAt === billing.get(request.id).snapshot.createdAt
        && (request.outcome === null) === (request.finishedAt === null));
      if (request.outcome !== null) { normalizeModelOutcome(request.outcome); need(integer(request.finishedAt)); }
      const ledger = billing.get(request.id).outcome;
      if (hash(request.outcome) !== hash(ledger)) {
        // Restore interrupts execution without inventing a provider's result.
        // Only this exact non-success marker may differ from independent billing.
        need(hash(request.outcome) === hash({ status: 'failed', usage: { status: 'unknown' }, errorCode: 'PROVIDER_ERROR' })
          && db.prepare("SELECT 1 FROM book_review_events WHERE task_id=? AND sequence>? AND type='book-review.restored' LIMIT 1").get(b.taskId, b.claimSequence));
      }
      const runtime = runtimes.get(b.taskId); need(runtime && runtime.policyHash === b.policyHash);
      const task = db.prepare('SELECT basis_hash FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, b.taskId); need(task?.basis_hash === b.basisHash);
      if (b.version === 'book-review-request-v1') {
        const unit = db.prepare('SELECT payload FROM book_review_units WHERE task_id=? AND unit_id=?').get(b.taskId, b.unitId); need(unit && hash(parse(unit.payload)) === hash(b.input.unit));
        const exact = source.read(projectId, b.taskId, b.readId); need(hash(exact.receipt) === hash(b.input.read) && hash(exact.payload) === hash(b.input.payload));
      } else if (b.version === 'book-review-request-v5') validateBookReaderScopeBinding(db, b);
      else validateModelScopeBinding(db, b);
      const claim = db.prepare("SELECT data FROM book_review_events WHERE task_id=? AND sequence=? AND type='book-review.claimed'").get(b.taskId, b.claimSequence);
      need(claim && hash(parse(claim.data)) === hash({ fence: b.ownerFence, generation: b.restorationGeneration })); requests.set(request.id, request);
    }
    for (const row of db.prepare(`SELECT * FROM book_review_received_outputs WHERE project_id=?${taskId === undefined ? '' : " AND json_extract(binding,'$.taskId')=?"}`).iterate(...(taskId === undefined ? [projectId] : [projectId, taskId]))) {
      const output = rawRow(row); need(output.id === output.requestId && integer(output.createdAt)); validateBinding(output.binding, projectId, output.requestId, billing);
      if (db.prepare("SELECT 1 FROM material_application_anchors WHERE project_id=? AND kind='review' AND child_id=?").get(projectId, output.binding.taskId)) {
        const retained = materialApplicationBilling(db, projectId, 'review', output.binding.taskId);
        need(hash(retained ?? null) === hash(output.binding.materialApplication ?? null), 'MATERIAL_APPLICATION_BILLING_MISMATCH');
      }
      validateBookReviewRawOutput(output.raw); const text = json(output.raw);
      need(output.hash === hash(output.raw) && output.bytes === Buffer.byteLength(text) && output.codePoints === [...text].length
        && (output.binding.metadata.protocol === 'copilot-sdk' || output.raw.protocol === output.binding.metadata.protocol));
      const request = requests.get(output.requestId); if (request) need(hash(request.binding) === hash(output.binding)); outputs.set(output.requestId, output);
    }
    for (const row of db.prepare(`SELECT * FROM book_review_deliveries WHERE project_id=?${taskId === undefined ? '' : ' AND task_id=?'}`).iterate(...(taskId === undefined ? [projectId] : [projectId, taskId]))) {
      const value = parse<BookReviewDelivery>(row.payload), request = requests.get(String(row.request_id));
      const image = request && bookReviewPacketImage(request.binding.packet);
      need(image ? value.visual && hash(value.visual) === hash({ version: 'book-source-image-delivery-v1', image }) : !Object.hasOwn(value, 'visual'));
      need(request && Object.keys(value).length === (image ? 11 : 10) && value.requestId === row.request_id && value.projectId === projectId && value.taskId === row.task_id
        && value.taskId === request.taskId && integer(value.createdAt) && value.createdAt === row.created_at && hash(value) === row.hash
        && ['openai-completions', 'openai-responses'].includes(value.protocol) && /^[a-f0-9]{64}$/.test(value.requestHash)
        && value.packetHash === request.binding.inputHash && value.bindingHash === hash(request.binding) && value.role === 'user' && value.occurrences === 1
        && (request.binding.metadata.protocol === 'copilot-sdk' || request.binding.metadata.protocol === value.protocol));
      deliveries.set(value.requestId, value);
    }
    const units = new Set<string>();
    for (const row of db.prepare(`SELECT * FROM book_review_assessments WHERE project_id=?${taskId === undefined ? '' : ' AND task_id=?'}`).iterate(...(taskId === undefined ? [projectId] : [projectId, taskId]))) {
      const assessment = assessmentRow(row), request = requests.get(assessment.requestId), raw = outputs.get(assessment.requestId);
      need(request && (request.binding.version === 'book-review-request-v1' || request.binding.version === 'book-review-request-v5')
        && raw && request.outcome?.status === 'succeeded' && deliveries.has(request.id) && integer(assessment.createdAt)
        && assessment.taskId === request.taskId && assessment.unitId === request.binding.unitId && assessment.unitHash === request.binding.unitHash
        && assessment.hash === hash(assessment.assessment));
      if (request.binding.version === 'book-review-request-v1') {
        validateBookReviewLeafAssessment(assessment.assessment, request.binding.input); validateRawAssessment(raw.raw, assessment.assessment);
      } else {
        need(raw.raw.toolCalls.length === 1 && raw.raw.toolCalls[0]!.name === 'submit_book_reader', 'BOOK_REVIEW_RAW_MISMATCH');
        const action = validateBookReaderSubmission(parse(raw.raw.toolCalls[0]!.arguments), request.binding.input);
        need(action.action === 'assess' && hash(action.assessment) === hash(assessment.assessment), 'BOOK_REVIEW_RAW_MISMATCH');
      }
      const unitKey = json([assessment.taskId, assessment.unitId]); need(!units.has(unitKey)); units.add(unitKey); assessments.set(assessment.id, assessment);
    }
    validateBookReaderStorage(db, projectId, taskId);
    for (const request of requests.values()) {
      if (request.binding.version !== 'book-review-request-v1') continue;
      const input = request.binding.input, note = input.previousReaderNote;
      const previous = input.unit.kind === 'prose' ? db.prepare("SELECT unit_id FROM book_review_units WHERE task_id=? AND kind='prose' AND ordinal<? ORDER BY ordinal DESC LIMIT 1").get(request.taskId, input.unit.ordinal) : undefined;
      if (!previous) need(note === undefined);
      else { need(note); const assessment = assessments.get(note.assessmentId);
        need(assessment && assessment.taskId === request.taskId && assessment.unitId === previous.unit_id && assessment.assessment.view === 'reader-sequential'
          && assessment.assessment.status === 'assessed' && assessment.hash === note.hash && assessment.assessment.summary === note.summary); }
    }
  } catch (error) { if (error instanceof DomainError && error.code === 'INVALID_BACKUP') throw error;
    throw new DomainError('INVALID_BACKUP', 'The whole-book execution history does not match its fixed sources, delivery, raw output, and accounting.'); }
}
