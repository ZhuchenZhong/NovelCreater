import type { ClosureEvidenceReference, ClosureIssueVersion, ClosureSourceGrant } from './ledger-types.js';
import type { BookReviewEvidenceQuery, BookReviewEvidenceRange, BookReviewEvidenceRead, BookReviewEvidenceSearch } from './evidence-types.js';
import type { BookReviewDocumentManifest, BookReviewDocumentPage } from './review-document-types.js';
import type { BookReviewEvidenceCursor } from './evidence-types.js';
import type { BookVisualAssessment, BookVisualRequirement } from './visual-requirement.js';

/** Host-frozen input. Navigation is local retrieval, not evidence of model delivery. */
export interface BookIssueReviewScopeV1 {
  version: 'book-issue-review-scope-v1'; taskId: string; basisHash: string; runId: string; inputLedgerHash: string;
  issue: ClosureIssueVersion; grants: ClosureSourceGrant[];
  navigation: BookReviewEvidenceRead | BookReviewEvidenceSearch | null;
  previousResult: { id: string; hash: string } | null; navigationRound: number;
  /** Present for source-classified criteria that lack a dedicated review proof. */
  reviewMode?: 'unsupported';
}
export interface BookIssueReviewInputV1 { scopeId: string; scopeHash: string; scope: BookIssueReviewScopeV1 }
interface SubmissionIdentity { version: 'book-issue-review-v1'; scopeId: string; scopeHash: string }
export type BookIssueReviewDisposition = 'open' | 'resolved' | 'deliberately-open' | 'not-an-obligation' | 'unavailable';
/** No writable issue identity, provenance, requirement policy or book verdict. */
export type BookIssueReviewSubmissionV1 =
  | (SubmissionIdentity & { action: 'search'; query: BookReviewEvidenceQuery })
  | (SubmissionIdentity & { action: 'read'; ranges: BookReviewEvidenceRange[] })
  | (SubmissionIdentity & { action: 'assess'; disposition: BookIssueReviewDisposition; rationale: string; evidence: ClosureEvidenceReference[] });

export interface BookIssueOriginalBasis {
  projectId: string; taskId: string; runId: string; basisHash: string; inputLedgerHash: string;
}
export type BookIssueReviewIdentity = Pick<ClosureIssueVersion, 'issueId' | 'version' | 'hash' | 'origin' | 'mandatory'>;
/** Complete host-owned issue JSON and all re-resolved historical quotes. The
 * canonical issue document is not a provider's original response byte stream. */
export interface BookIssueOriginalCommitment {
  version: 'book-issue-review-originals-v1'; basis: BookIssueOriginalBasis; issue: BookIssueReviewIdentity;
  document: BookReviewDocumentManifest; grantCount: number; grantsHash: string;
  grantPageCount: number; pageCount: number; hash: string;
}
export type BookIssueOriginalPage =
  | { kind: 'issue-document'; index: number; manifest: BookReviewDocumentManifest; page: BookReviewDocumentPage }
  | { kind: 'original-grants'; index: number; start: number; end: number; grantsHash: string };
export interface BookIssueReviewResultIdentity {
  scopeId: string; resultId: string; resultHash: string; requestId: string;
}
export type BookIssuePageStatus = 'ready' | 'needs-evidence' | 'unavailable';
/** Host projection of one actual result; summary is memory, never authority. */
export interface BookIssueResultProjection extends BookIssueReviewResultIdentity {
  summary: string; pageStatus: BookIssuePageStatus | null;
}
export interface BookIssuePendingPage {
  originalPageIndex: number; lastResult: BookIssueResultProjection;
}
export interface BookIssueNavigationCommitment {
  version: 'book-issue-navigation-v1'; basis: BookIssueOriginalBasis;
  command: BookIssueReviewResultIdentity; kind: 'search' | 'read'; resultHash: string;
  pageCount: number; query: string | null; next: BookReviewEvidenceCursor | null; hash: string;
}
export interface BookIssueNavigationPage {
  kind: 'navigation'; index: number; navigationHash: string; grantsHash: string;
  locations: Array<{ grantId: string; chapter: number; canonRevision: number }>;
}
export interface BookIssueCoverage {
  version: 'book-issue-review-coverage-v1'; originalsHash: string;
  originalPageCount: number; adoptedOriginalPages: number; originalResultSetHash: string;
  pendingCount: number; pendingHash: string; unavailableCount: number;
  navigationPageCount: number; adoptedNavigationPages: number; navigationResultSetHash: string;
}
export interface BookIssueReviewScopeV2 {
  /** Frozen application purpose; never author-source read evidence. */
  materialImpact?: import('../creation/material-impact-context.js').MaterialImpactReviewContext;
  version: 'book-issue-review-scope-v2'; projectId: string; taskId: string; basisHash: string; runId: string; inputLedgerHash: string;
  issue: BookIssueReviewIdentity; phase: 'original-page' | 'navigation-page' | 'decision';
  originals: BookIssueOriginalCommitment; page: BookIssueOriginalPage | BookIssueNavigationPage | null;
  grants: ClosureSourceGrant[]; previousResult: BookIssueResultProjection | null;
  /** Decision-only citation anchor. Unlike previousResult, this may point to
   * an earlier adopted page when the last page has no nonblank source text. */
  evidenceResult: BookIssueReviewResultIdentity | null;
  coverage: BookIssueCoverage; focus: BookIssuePendingPage | null;
  navigation: BookIssueNavigationCommitment | null; navigationRound: number;
  reviewMode?: 'unsupported';
  visualRequirement?: BookVisualRequirement;
}
export interface BookIssueReviewInputV2 { scopeId: string; scopeHash: string; scope: BookIssueReviewScopeV2 }
/** The host must replay this exact prior adopted page and its actual grants.
 * A model-supplied identity alone grants no evidence or adoption permission. */
export interface BookIssueEvidenceReferenceV2 extends ClosureEvidenceReference {
  scopeId: string; resultId: string; resultHash: string;
}
interface SubmissionIdentityV2 { version: 'book-issue-review-v2'; scopeId: string; scopeHash: string }
export type BookIssueReviewSubmissionV2 =
  | (SubmissionIdentityV2 & { action: 'page'; status: BookIssuePageStatus; summary: string })
  | (SubmissionIdentityV2 & { action: 'search'; query: BookReviewEvidenceQuery })
  | (SubmissionIdentityV2 & { action: 'read'; ranges: BookReviewEvidenceRange[] })
  | (SubmissionIdentityV2 & { action: 'revisit'; originalPageIndex: number })
  | (SubmissionIdentityV2 & { action: 'assess'; disposition: BookIssueReviewDisposition; rationale: string; evidence: BookIssueEvidenceReferenceV2[];
      visualAssessment?: BookVisualAssessment });
export interface CompiledBookIssueOriginals {
  commitment: BookIssueOriginalCommitment;
  pages: Array<{ page: BookIssueOriginalPage; grants: ClosureSourceGrant[] }>;
}
export interface CompiledBookIssueNavigation {
  commitment: BookIssueNavigationCommitment;
  pages: Array<{ page: BookIssueNavigationPage; grants: ClosureSourceGrant[] }>;
}
export type BookIssueReviewScope = BookIssueReviewScopeV1 | BookIssueReviewScopeV2;
export type BookIssueReviewInput = BookIssueReviewInputV1 | BookIssueReviewInputV2;
export type BookIssueReviewSubmission = BookIssueReviewSubmissionV1 | BookIssueReviewSubmissionV2;
