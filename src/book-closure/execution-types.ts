import type { ModelBudget, ModelRequestMetadata, ModelRequestOutcome, ModelUsageSummary } from '../core/model-usage.js';
import type { BillingObservationInput } from '../billing/types.js';
import type { BookReviewLease, BookReviewPageQuery, BookReviewTask } from './task-types.js';
import type { BookReviewLeafInput, BookReviewLeafAssessment, BookReviewRawOutput } from './leaf-types.js';
import type { BookReviewWirePacketV1, BookReviewWirePacketV2, BookReviewWirePacketV3 } from './transport-types.js';
import type { BookReaderInput, BookReaderSubmission, StoredBookReaderResult } from './reader-types.js';
import type { BookIssueReviewInput, BookIssueReviewSubmission } from './issue-review-types.js';
import type { BookSourceReviewInput, BookSourceReviewImageDelivery, BookSourceReviewSubmission } from './source-review-types.js';
import type { BookAggregateReviewInput, BookAggregateReviewSubmission } from './aggregate-review-types.js';
import type { BookRepairPlanningInput, BookRepairPlanningSubmission } from './repair-planning-types.js';
import type { PreparedBookReviewDelivery } from './execution-admission.js';

export const BOOK_REVIEW_RAW_MAX_CODE_POINTS = 50000;
export const BOOK_REVIEW_RAW_MAX_BYTES = 200000;
export const BOOK_REVIEW_BINDING_MAX_BYTES = 262144;
export const BOOK_REVIEW_DELIVERY_MAX_BYTES = 4096;
export const BOOK_REVIEW_ASSESSMENT_MAX_BYTES = 200000;
export interface BookReviewExecutionPolicy { version: 'book-review-execution-v1'; budget: ModelBudget }
export interface BookReviewRuntime { taskId: string; projectId: string; policy: BookReviewExecutionPolicy; policyHash: string; connectionId: string | null; createdAt: number }
export interface BookReviewLeafRequestBinding {
  materialApplication?: import('../billing/types.js').MaterialApplicationBilling;
  version: 'book-review-request-v1'; projectId: string; taskId: string; basisHash: string;
  requestId: string; unitId: string; unitHash: string; readId: string;
  input: BookReviewLeafInput; packet: BookReviewWirePacketV1; inputHash: string;
  policy: BookReviewExecutionPolicy; policyHash: string; metadata: ModelRequestMetadata;
  ownerFence: number; restorationGeneration: number; claimSequence: number;
}
export interface BookReviewModelRequestBinding {
  materialApplication?: import('../billing/types.js').MaterialApplicationBilling;
  version: 'book-review-request-v2'; projectId: string; taskId: string; basisHash: string; requestId: string;
  runId: string; scopeId: string; scopeHash: string; stage: 'issue-review';
  input: BookIssueReviewInput; packet: BookReviewWirePacketV2; inputHash: string;
  policy: BookReviewExecutionPolicy; policyHash: string; metadata: ModelRequestMetadata;
  ownerFence: number; restorationGeneration: number; claimSequence: number;
}
/** The outer V2 binding is unchanged. Its exact nested source/issue scope
 * version is validated independently and cannot be inferred from model output. */
export interface BookReviewSourceRequestBinding extends Omit<BookReviewModelRequestBinding, 'stage' | 'input'> {
  stage: 'synthesis'; input: BookSourceReviewInput;
}
export interface BookAggregateReviewRequestBinding extends Omit<BookReviewModelRequestBinding, 'version' | 'stage' | 'input'> {
  version: 'book-review-request-v3'; stage: 'synthesis' | 'final-review'; input: BookAggregateReviewInput;
}
export interface BookRepairPlanningRequestBinding extends Omit<BookReviewModelRequestBinding, 'version' | 'stage' | 'input'> {
  version: 'book-review-request-v4'; stage: 'synthesis'; input: BookRepairPlanningInput;
}
export type BookReviewScopedRequestBinding = BookReviewModelRequestBinding | BookReviewSourceRequestBinding | BookAggregateReviewRequestBinding | BookRepairPlanningRequestBinding;
export interface BookReaderRequestBinding extends Omit<BookReviewLeafRequestBinding, 'version' | 'input' | 'packet'> {
  version: 'book-review-request-v5'; stage: 'reader'; scopeId: string; scopeHash: string;
  input: BookReaderInput; packet: BookReviewWirePacketV3;
}
export type BookReviewRequestBinding = BookReviewLeafRequestBinding | BookReviewScopedRequestBinding | BookReaderRequestBinding;
export type BookReviewRecoveryTarget = { unitId: string } | { scopeId: string } | { readerScopeId: string };
/** Local capability. Never export tokens into project archives or UI responses. */
export interface BookReviewRequestTicket { requestId: string; projectId: string; taskId: string; token: string }
export interface BookReviewRequest<B extends BookReviewRequestBinding = BookReviewRequestBinding> { id: string; projectId: string; taskId: string; binding: B; createdAt: number; outcome: ModelRequestOutcome | null; finishedAt: number | null }
export interface BookReviewDelivery { requestId: string; projectId: string; taskId: string; protocol: 'openai-completions' | 'openai-responses'; requestHash: string; packetHash: string; role: 'user'; occurrences: 1; bindingHash: string; createdAt: number;
  visual?: BookSourceReviewImageDelivery }
export interface ReceivedBookReviewOutput { id: string; projectId: string; requestId: string; binding: BookReviewRequestBinding; raw: BookReviewRawOutput; hash: string; codePoints: number; bytes: number; createdAt: number }
export interface StoredBookReviewAssessment { id: string; projectId: string; taskId: string; requestId: string; unitId: string; unitHash: string; assessment: BookReviewLeafAssessment; hash: string; createdAt: number }
/** A verified original response, not a transferable request ticket. Adoption
 * rechecks the current lease and all retained execution proofs. */
export type BookReviewRecoverableResult = { requestId: string } & (
  { kind: 'reader'; submission: BookReaderSubmission } |
  { kind: 'leaf'; submission: BookReviewLeafAssessment } |
  { kind: 'issue'; submission: BookIssueReviewSubmission } |
  { kind: 'source'; submission: BookSourceReviewSubmission } |
  { kind: 'aggregate'; submission: BookAggregateReviewSubmission } |
  { kind: 'planning'; submission: BookRepairPlanningSubmission });
export interface BookReviewViewProgress { totalUnits: number; assessedUnits: number; unavailableUnits: number }
export interface BookReviewExecutionProgress extends BookReviewViewProgress {
  byView: Record<'reader-sequential' | 'author-audit', BookReviewViewProgress>;
  nextUnitId: string | null; usage: ModelUsageSummary;
}
export interface BookReviewExecutionStoreApi {
  pauseBookReviewLease(lease: BookReviewLease, reason: string): BookReviewTask;
  pauseQueuedBookReviewTask(projectId: string, taskId: string, expectedFence: number, restorationGeneration: number, reason: string): BookReviewTask | null;
  configureBookReviewExecution(projectId: string, taskId: string, input: { connectionId: string; budget: ModelBudget; expectedFence: number; restorationGeneration: number }): BookReviewRuntime;
  getBookReviewRuntime(projectId: string, taskId: string): BookReviewRuntime | null;
  prepareBookReviewLeaf(lease: BookReviewLease, readId: string): BookReviewLeafInput;
  prepareBookReader(lease: BookReviewLease, readId: string): BookReaderInput;
  getBookReaderInput(lease: BookReviewLease, scopeId: string): BookReaderInput;
  beginBookReaderRequest(lease: BookReviewLease, input: { scopeId: string; metadata: ModelRequestMetadata }): { ticket: BookReviewRequestTicket; request: BookReviewRequest<BookReaderRequestBinding>; packet: BookReviewWirePacketV3 };
  saveBookReaderResult(lease: BookReviewLease, requestId: string, submission: BookReaderSubmission): StoredBookReaderResult;
  getBookReviewRecoverableResult(lease: BookReviewLease, target: BookReviewRecoveryTarget): BookReviewRecoverableResult | null;
  adoptRecoveredBookReviewResult(lease: BookReviewLease, target: BookReviewRecoveryTarget): BookReviewRecoverableResult | null;
  beginBookReviewRequest(lease: BookReviewLease, input: { readId: string; metadata: ModelRequestMetadata }): { ticket: BookReviewRequestTicket; request: BookReviewRequest<BookReviewLeafRequestBinding>; packet: BookReviewWirePacketV1 };
  beginBookIssueReviewRequest(lease: BookReviewLease, input: { scopeId: string; metadata: ModelRequestMetadata }): { ticket: BookReviewRequestTicket; request: BookReviewRequest<BookReviewModelRequestBinding>; packet: BookReviewWirePacketV2 };
  beginBookSourceReviewRequest(lease: BookReviewLease, input: { scopeId: string; metadata: ModelRequestMetadata }): { ticket: BookReviewRequestTicket; request: BookReviewRequest<BookReviewSourceRequestBinding>; packet: BookReviewWirePacketV2 };
  beginBookAggregateReviewRequest(lease: BookReviewLease, input: { scopeId: string; metadata: ModelRequestMetadata }): { ticket: BookReviewRequestTicket; request: BookReviewRequest<BookAggregateReviewRequestBinding>; packet: BookReviewWirePacketV2 };
  beginBookRepairPlanningRequest(lease: BookReviewLease, input: { scopeId: string; metadata: ModelRequestMetadata }): { ticket: BookReviewRequestTicket; request: BookReviewRequest<BookRepairPlanningRequestBinding>; packet: BookReviewWirePacketV2 };
  recordBookReviewDelivery(ticket: BookReviewRequestTicket, capability: PreparedBookReviewDelivery): void;
  recordReceivedBookReviewOutput(ticket: BookReviewRequestTicket, raw: BookReviewRawOutput): ReceivedBookReviewOutput;
  observeBookReviewRequest(ticket: BookReviewRequestTicket, observation: BillingObservationInput): void;
  settleBookReviewRequest(ticket: BookReviewRequestTicket, outcome: ModelRequestOutcome): void;
  closeBookReviewRequest(ticket: BookReviewRequestTicket): void;
  saveBookReviewAssessment(lease: BookReviewLease, requestId: string, assessment: BookReviewLeafAssessment): StoredBookReviewAssessment;
  getBookReviewRequest(projectId: string, requestId: string): BookReviewRequest;
  listBookReviewRequests(projectId: string, taskId: string, query?: BookReviewPageQuery): { items: BookReviewRequest[]; total: number; nextOffset: number | null };
  getReceivedBookReviewOutput(projectId: string, requestId: string): ReceivedBookReviewOutput | null;
  getBookReviewAssessment(projectId: string, assessmentId: string): StoredBookReviewAssessment;
  listBookReviewAssessments(projectId: string, taskId: string, query?: BookReviewPageQuery): { items: StoredBookReviewAssessment[]; total: number; nextOffset: number | null };
  getBookReviewExecutionProgress(projectId: string, taskId: string): BookReviewExecutionProgress;
}
