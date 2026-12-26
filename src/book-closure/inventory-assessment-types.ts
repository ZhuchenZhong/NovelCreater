import type { ClosureIssueOrigin } from './ledger-types.js';
import type { ClosureSourceReviewManifest, ClosureSourceReviewGraph, ClosureSourceReviewProof,
  ClosureSourceReviewCoverageItem } from './source-review-coverage.js';
import type { BookSourceRegistrationAuthority, BookSourceRegistrationCompletion } from './source-registration-types.js';

/** Reviewing a source does not make it a plot promise or prove that promise fulfilled. */
export type ClosureInventoryAssessmentDisposition = 'issues-linked' | 'context-only' | 'historical' | 'unavailable';
export interface ClosureInventoryAssessment {
  id: string; basisHash: string; inventoryHash: string;
  itemId: string; contentHash: string;
  disposition: ClosureInventoryAssessmentDisposition;
  issueIds: string[]; rationale: string; hash: string;
}
/** Host-frozen policy, not fields supplied by an assessment model.
 * An unclassified explicit requirement has requiresIssue=true and no allocated
 * requiredIssueIds; this deliberately blocks completion until it is assessed.
 */
export interface ClosureInventoryAssessmentItem {
  id: string; contentHash: string; requiresIssue: boolean; requiredIssueIds: string[];
}
export interface ClosureInventoryRequiredIssue {
  issueId: string; origin: ClosureIssueOrigin;
  /** Quantitative/global-negative/style criteria need dedicated future review
   * proofs. Until then they must remain unavailable, never prose-resolved. */
  reviewMode: 'narrative' | 'unsupported';
}
/** A trusted runtime-adapter input, not a signature or proof of model understanding.
 * The host must retain the exact received raw submission identified by
 * submissionHash, verify its parsed assessments match assessmentHashes, and
 * derive providedItems from complete actual deliveries in that same scope.
 * A source header, intake summary, partial fragment, or book_review_reads row
 * cannot stand in for a completed assessment of another source item.
 */
export interface ClosureInventoryAssessmentReceipt {
  id: string; basisHash: string; inventoryHash: string;
  kind: 'assessment' | 'read'; status: 'valid' | 'unavailable' | 'revoked';
  submissionHash: string; assessmentHashes: string[];
  providedItems: Array<{ itemId: string; contentHash: string }>;
}
/** Complete immutable item universe plus current host-admitted assessments.
 * This is host state, never a single model prompt. Prior assessment submissions
 * stay in the runtime audit log when it selects a newer current assessment.
 */
export interface ClosureInventoryAssessmentAuthorityV1 {
  basisHash: string; inventoryHash: string;
  items: ClosureInventoryAssessmentItem[];
  requiredIssues: ClosureInventoryRequiredIssue[];
  assessments: ClosureInventoryAssessment[];
  receipts: ClosureInventoryAssessmentReceipt[];
}
/** Explicitly separate from the V1 complete-original delivery path. The host
 * verifies the exact classification response and supplies the actual reviewed
 * roots present in that request. A root reference never fabricates providedItems. */
export interface ClosureInventoryAssessmentReceiptV2 {
  version: 'closure-inventory-assessment-receipt-v2';
  id: string; basisHash: string; inventoryHash: string; physicalInventoryHash: string;
  kind: 'assessment' | 'read'; status: 'valid' | 'unavailable' | 'revoked';
  submissionHash: string; assessmentHashes: string[];
  sourceReviews: Array<Omit<ClosureSourceReviewCoverageItem, 'pixelsReviewed'>>;
}
export interface ClosureInventoryAssessmentAuthorityV2 extends Omit<ClosureInventoryAssessmentAuthorityV1, 'receipts'> {
  version: 'closure-inventory-assessment-authority-v2';
  /** inventoryHash remains the original logical sourceInventoryHash. */
  physicalInventoryHash: string;
  sourceReview: { manifest: ClosureSourceReviewManifest; graph: ClosureSourceReviewGraph; proofs: ClosureSourceReviewProof[] };
  receipts: ClosureInventoryAssessmentReceiptV2[];
}
/** Compact completion of host registration; the ordered mappings stay in
 * bounded host batches. This commitment is not a claim that the model saw IDs. */
export interface ClosureInventoryAssessmentV3 extends Omit<ClosureInventoryAssessment, 'issueIds'> {
  version: 'closure-inventory-assessment-v3'; registration: BookSourceRegistrationCompletion;
}
export interface ClosureInventoryAssessmentAuthorityV3 {
  version: 'closure-inventory-assessment-authority-v3';
  basisHash: string; inventoryHash: string; physicalInventoryHash: string;
  /** Explicit frozen requirement policy, or a mandatory mapping in this item's
   * own sealed registration. Later parent proposals do not rewrite child policy. */
  items: Array<Omit<ClosureInventoryAssessmentItem, 'requiredIssueIds'>>;
  assessments: ClosureInventoryAssessmentV3[];
  registrations: BookSourceRegistrationAuthority[];
  sourceReview: ClosureInventoryAssessmentAuthorityV2['sourceReview'];
  receipts: ClosureInventoryAssessmentReceiptV2[];
}
export type ClosureInventoryAssessmentAuthority = ClosureInventoryAssessmentAuthorityV1 | ClosureInventoryAssessmentAuthorityV2
  | ClosureInventoryAssessmentAuthorityV3;
export interface ClosureInventoryAssessmentCoverage {
  inventoryHash: string; assessmentsHash: string; itemIds: string[];
}
