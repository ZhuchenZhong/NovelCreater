import type { BookStructureRepairIdentity } from './book-structure-repair-types.js';
import type { MaterialRepairDocumentIdentity, PagedRepairParent } from './material-application-repair-types.js';
import type { BookSourceReviewImage } from './source-review-types.js';
import type { BookRepairTargetIdentity } from './repair-target-types.js';
import type { BookRepairWorkAction } from './repair-planning-types.js';
import type { BookReviewDocumentManifest, BookReviewDocumentPage } from './review-document-types.js';
import type { BookVisualAssessment, BookVisualRequirement } from './visual-requirement.js';

export type BookRepairWorkStage = 'apply' | 'verify';
export type BookRepairWorkStatus = 'ready' | 'satisfied' | 'unresolved' | 'unavailable';
/** Explicit extra verification only; it never changes the candidate/revision. */
export interface BookRepairVerifyRetry {
  attempt: 1 | 2; previousPassId: string; previousPassHash: string; previousResultSetHash: string;
}
export interface BookRepairVerifyRetryExpectation {
  previousPassId: string; previousPassHash: string; previousResultSetHash: string;
  currentCandidateId: string; textHash: string;
}
/** Frozen host chapter authorization. A scratch document is never a Candidate.
 * The host checks the actual job, canon, plan, context and policy/maxRevisions. */
export interface BookRepairWorkChapterBinding {
  projectId: string; jobId: string; chapter: number;
  authorizedRange: { startChapter: number; endChapter: number };
  baseCanonRevision: number; canonHash: string; policyHash: string;
  planRevision: number | null; planHash: string | null;
  contextId: string | null; contextHash: string | null;
  /** Zero is the initial pre-candidate pass; later passes descend from a real candidate. */
  revisionPass: number; sourceCandidateId: string | null;
}
export interface BookRepairWorkAssignment {
  targetIndex: number; targetIdentity: BookRepairTargetIdentity | MaterialRepairDocumentIdentity | BookStructureRepairIdentity;
  targetPlanHash: string; targetResultSetHash: string;
  actionIndex: number; actionCount: number; action: BookRepairWorkAction;
}
/** One actually adopted verification result for the source candidate and the
 * same target/action/page. The host rebuilds it from independent paid evidence. */
export interface BookRepairWorkFeedback {
  candidateId: string; textHash: string; resultId: string; resultHash: string;
  status: 'satisfied' | 'unresolved' | 'unavailable'; summary: string; findings: string[];
}
interface BookRepairWorkScopeFields extends BookRepairWorkChapterBinding {
  visualRequirement?: BookVisualRequirement;
  visual?: BookSourceReviewImage;
  parent: PagedRepairParent;
  assignment: BookRepairWorkAssignment;
  document: { manifest: BookReviewDocumentManifest; page: BookReviewDocumentPage };
  scratch: { text: string; textHash: string };
  feedback: BookRepairWorkFeedback | null;
  previousWorkResultId: string | null; previousWorkResultHash: string | null;
  previousStatus: BookRepairWorkStatus | null;
}
export type BookRepairWorkScopeV1 = BookRepairWorkScopeFields & { version: 'book-repair-work-scope-v1' } & (
  | { stage: 'apply'; currentCandidateId: null }
  | { stage: 'verify'; currentCandidateId: string });
export type BookRepairWorkScopeV2 = BookRepairWorkScopeFields & { version: 'book-repair-work-scope-v2';
  stage: 'verify'; currentCandidateId: string; retry: BookRepairVerifyRetry };
export type BookRepairWorkScope = BookRepairWorkScopeV1 | BookRepairWorkScopeV2;
export interface BookRepairWorkInput { scopeId: string; scopeHash: string; scope: BookRepairWorkScope }
interface BookRepairWorkSubmissionFields {
  version: 'book-repair-work-v1'; scopeId: string; scopeHash: string; summary: string;
}
export type BookRepairApplySubmission = BookRepairWorkSubmissionFields & { stage: 'apply' } & (
  | { status: 'changed'; revisedText: string }
  | { status: 'unchanged' | 'unavailable' }
);
export interface BookRepairVerifySubmission extends BookRepairWorkSubmissionFields {
  stage: 'verify'; status: 'satisfied' | 'unresolved' | 'unavailable';
  currentCandidateId: string; textHash: string; findings: string[];
  visualAssessment?: BookVisualAssessment;
}
export type BookRepairWorkSubmission = BookRepairApplySubmission | BookRepairVerifySubmission;
/** Pure replay records. Their IDs/hashes are supplied by the host; this shape
 * alone proves neither paid transport nor durable adoption. */
export interface BookRepairWorkPageResult {
  id: string; hash: string; input: BookRepairWorkInput; submission: BookRepairWorkSubmission;
}
export interface BookRepairWorkPass {
  version: 'book-repair-work-pass-v1'; stage: BookRepairWorkStage; status: BookRepairWorkStatus;
  chapter: number; revisionPass: number; sourceCandidateId: string | null; currentCandidateId: string | null;
  initialScratchHash: string; finalScratchHash: string; finalText: string;
  workCount: number; resultSetHash: string;
}
