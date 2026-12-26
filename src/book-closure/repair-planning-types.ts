import type { BookAggregateRepairAction } from './aggregate-review-types.js';
import type { BookRepairTargetCommitment, BookRepairTargetIdentity } from './repair-target-types.js';
import type { BookReviewDocumentManifest, BookReviewDocumentPage } from './review-document-types.js';
import type { BookStructureRepairPlanningInput, BookStructureRepairPlanningSubmission } from './structure-repair-planning-types.js';

export type BookRepairPlanningStatus = 'assessed' | 'unavailable';
/** Inclusive chapter range. A single-chapter assignment has equal endpoints. */
export interface BookRepairWorkAction {
  startChapter: number; endChapter: number; instruction: string; criteria: string[];
}
/** One canonical target page, never the complete target universe or raw response.
 * The host verifies target membership, original provenance and adopted history. */
export interface BookRepairPlanningScope {
  version: 'book-repair-planning-scope-v1'; purpose: 'book-repair-plan'; taskId: string; runId: string; basisHash: string;
  finalResultId: string; finalResultHash: string;
  chapterCount: number; action: BookAggregateRepairAction;
  targetSet: BookRepairTargetCommitment; targetIndex: number; targetIdentity: BookRepairTargetIdentity;
  document: { manifest: BookReviewDocumentManifest; page: BookReviewDocumentPage };
  /** Cumulative status: an unavailable earlier page cannot become assessed.
   * The summary is not authority to omit subsequent required original pages. */
  previous: { resultHash: string; summary: string; status: BookRepairPlanningStatus } | null;
}
export interface BookRepairPlanningInputV1 {
  scopeId: string; scopeHash: string; scope: BookRepairPlanningScope;
}
export interface BookRepairPlanningSubmissionV1 {
  version: 'book-repair-planning-v1'; scopeId: string; scopeHash: string;
  status: BookRepairPlanningStatus; summary: string;
  /** Empty before the final page and whenever unavailable. An assessed final
   * page must assign at least one explicit action for this exact target. */
  actions: BookRepairWorkAction[];
}
/** Pure replay input. This pair alone is not a delivery, billing or adoption
 * receipt. Execution must validate those proofs before assembling a plan. */
export interface BookRepairPlanningPageResult {
  input: BookRepairPlanningInputV1; submission: BookRepairPlanningSubmissionV1;
}
export type BookRepairPlanningInput = BookRepairPlanningInputV1 | BookStructureRepairPlanningInput;
export type BookRepairPlanningSubmission = BookRepairPlanningSubmissionV1 | BookStructureRepairPlanningSubmission;
/** A bounded planning result backed by a complete ordered page-result chain.
 * Writers still read their required target pages; this is not that evidence. */
export interface BookRepairTargetWorkPlan {
  version: 'book-repair-target-work-plan-v1'; finalResultId: string; finalResultHash: string;
  chapterCount: number; action: BookAggregateRepairAction;
  targetSet: BookRepairTargetCommitment; targetIndex: number; targetIdentity: BookRepairTargetIdentity;
  manifest: BookReviewDocumentManifest; resultSetHash: string;
  status: BookRepairPlanningStatus; summary: string; actions: BookRepairWorkAction[];
}
