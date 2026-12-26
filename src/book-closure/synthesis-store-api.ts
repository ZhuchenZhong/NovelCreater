import type { BookReviewLease } from './task-types.js';
import type { BookReviewSynthesisRun, BookReviewSynthesisImport, BookReviewSynthesisPageQuery, BookReviewSynthesisProgress,
  BookReviewIssueHeadPage, BookReviewSynthesisPage, BookReviewStoredLedgerRound } from './synthesis-persistence-types.js';
import type { ClosureIssueVersion } from './ledger-types.js';

export interface BookReviewSynthesisStoreApi {
  prepareNextBookRepairPlanning(lease: BookReviewLease, runId: string): import('./repair-planning-types.js').BookRepairPlanningInput | null;
  saveBookRepairPlanning(lease: BookReviewLease, requestId: string, submission: import('./repair-planning-types.js').BookRepairPlanningSubmission): import('./repair-planning-persistence.js').StoredBookRepairPlanningResult;
  getBookRepairPlanningProgress(projectId: string, runId: string): import('./repair-planning-persistence.js').BookRepairPlanningProgress;
  prepareNextBookAggregateReview(lease: BookReviewLease, runId: string): import('./aggregate-review-types.js').BookAggregateReviewInput | null;
  saveBookAggregateReview(lease: BookReviewLease, requestId: string, submission: import('./aggregate-review-types.js').BookAggregateReviewSubmission): import('./aggregate-review-persistence.js').StoredBookAggregateReview;
  getBookAggregateReviewProgress(projectId: string, runId: string): import('./aggregate-review-persistence.js').BookAggregateReviewProgress;
  prepareNextBookSourceReview(lease: BookReviewLease, runId: string): import('./source-review-types.js').BookSourceReviewInput | null;
  registerNextBookSourceCandidates(lease: BookReviewLease, runId: string): import('./source-review-persistence.js').BookSourceRegistrationProgress;
  saveBookSourceReview(lease: BookReviewLease, requestId: string, submission: import('./source-review-types.js').BookSourceReviewSubmission): import('./source-review-persistence.js').StoredBookSourceReview;
  getBookSourceReviewProgress(projectId: string, runId: string): import('./source-review-persistence.js').BookSourceReviewProgress;
  prepareNextBookIssueReview(lease: BookReviewLease, runId: string): import('./issue-review-types.js').BookIssueReviewInput | null;
  saveBookIssueReview(lease: BookReviewLease, requestId: string, submission: import('./issue-review-types.js').BookIssueReviewSubmission): import('./issue-review-persistence.js').StoredBookIssueReview;
  getBookIssueReviewProgress(projectId: string, runId: string): import('./issue-review-persistence.js').BookIssueReviewProgress;
  beginBookReviewSynthesis(lease: BookReviewLease): BookReviewSynthesisRun;
  importNextBookReviewLeaf(lease: BookReviewLease, runId: string): BookReviewSynthesisImport;
  getBookReviewSynthesis(projectId: string, taskId: string): BookReviewSynthesisRun | null;
  getBookReviewSynthesisProgress(projectId: string, runId: string): BookReviewSynthesisProgress;
  listBookReviewIssueHeads(projectId: string, runId: string, query?: BookReviewSynthesisPageQuery): BookReviewIssueHeadPage;
  listBookReviewIssueHistory(projectId: string, runId: string, issueId: string, query?: BookReviewSynthesisPageQuery): BookReviewSynthesisPage<ClosureIssueVersion>;
  listBookReviewLedgerRounds(projectId: string, runId: string, query?: BookReviewSynthesisPageQuery): BookReviewSynthesisPage<BookReviewStoredLedgerRound>;
}
