import type { ClosureEvidenceReference, ClosureIssueEvidence, ClosureSourceGrant } from './ledger-types.js';
import type { ClosureInventoryOrigin } from './inventory-types.js';
import type { BookSourceCandidateProducer, BookSourceCandidateSet } from './source-candidate-types.js';
import type { BookReviewDocumentManifest, BookReviewDocumentPage } from './review-document-types.js';
import type { MaterialVersionRef } from '../materials/types.js';
import type { PreparedImageView } from '../materials/image-types.js';
import type { BookVisualRequirement } from './visual-requirement.js';

/** Frozen source identity, not a claim that pixels were delivered or understood. */
export interface BookSourceReviewImage {
  version: 'book-source-image-v1'; source: MaterialVersionRef; artifactHash: string; view: PreparedImageView;
}
export interface BookSourceReviewImageDelivery {
  version: 'book-source-image-delivery-v1'; image: BookSourceReviewImage;
}

export type BookSourceReviewPurpose = 'source-part' | 'source-reduce' | 'source-classify';
export type BookSourceReviewCriterion = 'narrative' | 'quantitative' | 'global-negative' | 'style';
export type BookSourceReviewClassification = 'issues-linked' | 'context-only' | 'historical' | 'unavailable';
/** Model proposals have no issue identity, authority or requirement-policy fields. */
export interface BookSourceReviewCandidateProposal {
  title: string; question: string; rationale: string; criterion: BookSourceReviewCriterion;
  evidence: ClosureEvidenceReference[];
}
/** Host-derived immutable candidate. Hash covers all fields other than hash itself.
 * Original quotes survive every reduction; criterion is a model assessment, not
 * an authorization to waive unsupported or explicit requirements. */
export interface BookSourceReviewCandidate extends Omit<BookSourceReviewCandidateProposal, 'evidence'> {
  evidence: ClosureIssueEvidence[]; hash: string;
}
/** Host reconstructs this projection from the actual retained request/result.
 * The domain hash check is not proof of model delivery or source completeness. */
export interface BookSourceReviewDependencyV1 {
  resultId: string; resultHash: string; purpose: BookSourceReviewPurpose;
  status: 'assessed' | 'unavailable'; summary: string; candidates: BookSourceReviewCandidate[];
}
export interface BookSourceReviewScopeV1 {
  version: 'book-source-review-scope-v1'; taskId: string; basisHash: string; runId: string; inputLedgerHash: string;
  inventoryHash: string; physicalInventoryHash: string; manifestHash: string;
  purpose: BookSourceReviewPurpose;
  source: { itemId: string; contentHash: string; kind: string; status: string; origin: ClosureInventoryOrigin;
    requiresIssue: boolean; requiresPixels: boolean };
  part: { partId: string; contentHash: string } | null;
  grants: ClosureSourceGrant[]; dependencies: BookSourceReviewDependencyV1[];
}
export interface BookSourceReviewInputV1 { scopeId: string; scopeHash: string; scope: BookSourceReviewScopeV1 }
export interface BookSourceReviewSubmissionV1 {
  version: 'book-source-review-v1'; scopeId: string; scopeHash: string; purpose: BookSourceReviewPurpose;
  status: 'assessed' | 'unavailable'; summary: string;
  /** Only source-classify may classify the complete logical source. */
  classification: BookSourceReviewClassification | null;
  /** Exactly the union of all dependency candidates; none can disappear or be rewritten. */
  retainedCandidateHashes: string[];
  candidates: BookSourceReviewCandidateProposal[];
}

/** A bounded projection of an actually adopted result. The host reconstructs
 * its complete producer-owned candidate set; the summary cannot replace it. */
export interface BookSourceReviewDependencyV2 {
  version: 'book-source-review-projection-v1';
  resultId: string; resultHash: string; requestId: string; purpose: BookSourceReviewPurpose;
  status: 'assessed' | 'unavailable'; summary: string; candidateSet: BookSourceCandidateSet;
}
export interface BookSourceReviewCandidatePage {
  /** Frozen traversal set. Fresh proposals from earlier pages do not extend
   * this traversal; they remain in the current dependency candidateSet. */
  candidateSet: BookSourceCandidateSet; candidateIndex: number; producer: BookSourceCandidateProducer;
  manifest: BookReviewDocumentManifest; page: BookReviewDocumentPage;
}
export interface BookSourceReviewScopeV2 extends Omit<BookSourceReviewScopeV1, 'version' | 'dependencies'> {
  /** Only explicit material-impact reviews carry this purpose. */
  materialImpact?: import('../creation/material-impact-context.js').MaterialImpactReviewContext;
  version: 'book-source-review-scope-v2'; projectId: string;
  /** Present only in the image-aware contract. Old scopes retain field absence.
   * Every part sends the exact image; reductions inherit admitted part results. */
  visual?: BookSourceReviewImage;
  visualRequirement?: BookVisualRequirement;
  dependencies: BookSourceReviewDependencyV2[];
  /** Full inherited set of this request's actual dependencies, not just the
   * candidate currently being read and not a model-selected subset. */
  candidateSet: BookSourceCandidateSet;
  candidatePage: BookSourceReviewCandidatePage | null;
}
export interface BookSourceReviewInputV2 { scopeId: string; scopeHash: string; scope: BookSourceReviewScopeV2 }
export interface BookSourceReviewSubmissionV2 {
  version: 'book-source-review-v2'; scopeId: string; scopeHash: string; purpose: BookSourceReviewPurpose;
  status: 'assessed' | 'unavailable'; summary: string; classification: BookSourceReviewClassification | null;
  /** Exact inherited-set commitment. New proposals are independently preserved
   * under this result's producer identity by the host after adoption. */
  candidateSet: BookSourceCandidateSet;
  candidates: BookSourceReviewCandidateProposal[];
}
export type BookSourceReviewDependency = BookSourceReviewDependencyV1 | BookSourceReviewDependencyV2;
export type BookSourceReviewScope = BookSourceReviewScopeV1 | BookSourceReviewScopeV2;
export type BookSourceReviewInput = BookSourceReviewInputV1 | BookSourceReviewInputV2;
export type BookSourceReviewSubmission = BookSourceReviewSubmissionV1 | BookSourceReviewSubmissionV2;
