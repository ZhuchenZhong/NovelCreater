import type { ModelBudget, ModelUsageSummary } from '../core/model-usage.js';
import type { BookAggregateConcern, BookAggregateRepairPlanV1, BookAggregateRepairPlanV2, BookAggregateRepairPlanV3 } from './aggregate-review-types.js';
import type { ClosureIssueVersion } from './ledger-types.js';
import type { BookRepairTargetCommitment } from './repair-target-types.js';
import type { BookRepairPlanningCompletion } from './repair-planning-persistence.js';
import type { BookStructureRepairPlanningCompletion } from './structure-repair-planning-types.js';
import type { BookRepairVerifyRetryExpectation } from './repair-work-types.js';
import type { CreationRestartInput, CreationRestartView, JobCreation } from '../creation/types.js';
import type { NovelJob } from '../core/types.js';

export interface BookWritingGoal {
  kind: 'write-to-book'; initialChapters: number; maxWritingBatches: number; maxBatchChapters: number;
}
export interface BookCompletionSettings {
  version: 'book-completion-settings-v1' | 'book-completion-settings-v2'; connectionId: string; budget: ModelBudget;
  maxRepairRounds: number; maxNoProgressRounds: number;
  /** Present only for the versioned continuous-writing contract. */
  goal?: BookWritingGoal;
}
export interface CreateBookCompletion {
  requestId: string; connectionId: string; budget: ModelBudget;
  maxRepairRounds: number; maxNoProgressRounds: number;
  goal?: BookWritingGoal;
}
/** Historical review evidence is repair input, never approval of the new manuscript. */
interface BookRepairContextFields {
  completionTaskId: string; round: number;
  source: { taskId: string; runId: string; resultId: string; resultHash: string; basisHash: string };
  expectedCandidateId: string | null;
}
export interface BookRepairContextV1 extends BookRepairContextFields {
  version: 'book-completion-repair-v1'; plan: BookAggregateRepairPlanV1;
  issues: ClosureIssueVersion[]; concerns: BookAggregateConcern[];
}
/** Compact authority descriptor. Writers must read assigned target/evidence
 * pages through their own admitted work; neither commitment nor summary is read proof. */
export interface BookRepairContextV2 extends BookRepairContextFields {
  version: 'book-completion-repair-v2'; plan: BookAggregateRepairPlanV2;
  targets: BookRepairTargetCommitment; planning: BookRepairPlanningCompletion;
  problemFingerprint: string;
}
export interface BookRepairContextV3 extends BookRepairContextFields {
  version: 'book-completion-repair-v3'; plan: BookAggregateRepairPlanV3;
  targets: BookRepairTargetCommitment; planning: BookStructureRepairPlanningCompletion;
  problemFingerprint: string;
  structure: { preparationId: string; manifestHash: string; outputCount: number; finalChapterCount: number;
    execution: 'writer' | 'direct-publication';
    /** Missing on existing writers, whose paid target pages contain the full disposition. */
    targetDocumentVersion?: 2 };
}
export type BookRepairContext = BookRepairContextV1 | BookRepairContextV2 | BookRepairContextV3;
export type WritingRepairContext = BookRepairContext | import('./material-application-repair-types.js').MaterialApplicationRepairContext;
/** A fixed preceding intent decision, never a canonical fact or final verdict. */
export interface BookWritingContext {
  version: 'book-completion-writing-v1'; completionTaskId: string; stepId: string; batch: number;
  source: { jobId: string; resultId: string; resultHash: string; scopeId: string; scopeHash: string } | null;
  instruction: string | null;
}
export interface BookCompletionStep {
  id: string; projectId: string; taskId: string; ordinal: number; kind: 'review' | 'write' | 'publication'; childId: string;
  payload: { version: 'book-completion-step-v1' | 'book-completion-step-v2' | 'book-completion-step-v3'; settings: BookCompletionSettings; basisHash: string; manuscriptHash: string; repair: BookRepairContext | null;
    purpose?: 'initial-write' | 'continue-write' | 'repair-write' | 'repair-publication' | 'review';
    intentSource?: { jobId: string; resultId: string; resultHash: string } | null };
  hash: string; createdAt: number;
}
export interface BookCompletionTask {
  id: string; projectId: string; requestId: string; settings: BookCompletionSettings;
  status: 'running' | 'paused' | 'completed' | 'cancelled'; reason: string | null;
  fence: number; generation: number; createdAt: number; updatedAt: number;
  current: boolean; step: BookCompletionStep | null; repairRounds: number; writingBatches: number; usage: ModelUsageSummary;
}
export interface BookCompletionExpectation { fence: number; generation: number }
export interface BookCompletionCreationRestartExpectation extends BookCompletionExpectation {
  stepId: string; stepHash: string; jobId: string;
}
export interface BookCompletionCreationRestartInput {
  expected: BookCompletionCreationRestartExpectation; restart: CreationRestartInput;
}
export interface BookCompletionCreationRestartView {
  expected: BookCompletionCreationRestartExpectation; restart: CreationRestartView;
}
export interface BookCompletionCreationRestartResult {
  task: BookCompletionTask; job: NovelJob; creation: JobCreation; replayed: boolean;
}
export interface BookCompletionVerificationRetry extends BookCompletionExpectation, BookRepairVerifyRetryExpectation {
  stepId: string; jobId: string;
}
export interface BookCompletionVerificationRetryState {
  available: boolean; reason: string | null; chapter: number; candidateId: string;
  attempt: number; maxRetries: number; expected: BookCompletionVerificationRetry;
}
export interface BookCompletionStoreApi {
  createBookCompletion(projectId: string, input: CreateBookCompletion): BookCompletionTask;
  getBookCompletion(projectId: string, taskId: string): BookCompletionTask;
  getBookCompletionLocalPublicationReady(projectId: string, taskId: string): boolean;
  listBookCompletions(projectId: string): BookCompletionTask[];
  advanceBookCompletion(projectId: string, taskId: string, expected: BookCompletionExpectation): BookCompletionTask;
  pauseBookCompletion(projectId: string, taskId: string, reason?: string, expected?: BookCompletionExpectation): BookCompletionTask;
  cancelBookCompletion(projectId: string, taskId: string): BookCompletionTask;
  resumeBookCompletion(projectId: string, taskId: string): BookCompletionTask;
  getBookCompletionCreationRestart(projectId: string, taskId: string): BookCompletionCreationRestartView | null;
  restartBookCompletionCreation(projectId: string, taskId: string, input: BookCompletionCreationRestartInput): BookCompletionCreationRestartResult;
  getBookCompletionVerificationRetry(projectId: string, taskId: string): BookCompletionVerificationRetryState | null;
  findBookCompletionVerificationRetry(projectId: string, taskId: string, expected: BookCompletionVerificationRetry): BookCompletionTask | null;
  retryBookCompletionVerification(projectId: string, taskId: string, expected: BookCompletionVerificationRetry): BookCompletionTask;
  getJobRepairContext(projectId: string, jobId: string): BookRepairContext | null;
  getBookCompletionLatestRepair(projectId: string, taskId: string): BookRepairContext | null;
  getBookRepairWritingContext(lease: import('../core/types.js').Lease): WritingRepairContext | null;
  getBookCompletionWritingContext(projectId: string, jobId: string): BookWritingContext | null;
  getBookWritingContext(lease: import('../core/types.js').Lease): BookWritingContext | null;
  prepareBookIntent(lease: import('../core/types.js').Lease): import('./intent-types.js').BookIntentContext;
  submitBookIntent(lease: import('../core/types.js').Lease, scopeId: string, submission: import('./intent-types.js').BookIntentSubmission): import('../core/types.js').NovelJob;
  getBookIntentResult(projectId: string, jobId: string): import('./intent-types.js').BookIntentResult | null;
}
