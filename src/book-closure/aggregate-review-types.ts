import type { ClosureEvidenceReference, ClosureIssueEvidence, ClosureIssueVersion, ClosureReviewFinding,
  ClosureReviewUnit, ClosureSourceGrant, ClosureVerdict } from './ledger-types.js';
import type { ClosureInventoryAssessment, ClosureInventoryAssessmentV3 } from './inventory-assessment-types.js';
import type { BookReviewLeafAssessment } from './leaf-types.js';
import type { BookSourceReviewSubmission } from './source-review-types.js';
import type { BookReviewDocumentManifest, BookReviewDocumentPage } from './review-document-types.js';
import type { BookRepairTargetCommitment } from './repair-target-types.js';

export type BookAggregateReviewPurpose = 'book-reduce' | 'book-reconcile' | 'book-final';
/** Half-open ordinal range in the host's frozen ordered PROSE leaf universe.
 * Inventory and reconciliation units have no prose order. */
export interface BookAggregateReviewOrder { start: number; end: number }
export interface BookAggregateReviewSequence extends BookAggregateReviewOrder { total: number }
export interface BookAggregateConcernProposal {
  title: string; detail: string; repair: 'write' | 'revise';
  /** Empty is permitted for a holistic judgement grounded in the supplied
   * assessment sequence. It must not be presented as a newly quoted raw text. */
  evidence: ClosureEvidenceReference[];
}
/** Host-derived immutable concern. No model-selected ID or resolution action.
 * Concerns block completion on this basis; only a new basis review replaces it. */
export interface BookAggregateConcern extends Omit<BookAggregateConcernProposal, 'evidence'> {
  evidence: ClosureIssueEvidence[]; hash: string;
}
export interface BookAggregateExistingFinding { issueId: string; version: number; hash: string }
/** The host rebuilds the COMPLETE unresolved issue set and chapter count from
 * the immutable review basis. This is not a model-selected subset. */
export interface BookAggregateRepairContext {
  version: 'book-repair-context-v1'; chapterCount: number;
  issues: BookAggregateExistingFinding[]; maxAppendChapters: number;
}
export interface BookAggregateRepairContextV2 {
  version: 'book-repair-context-v2'; chapterCount: number; maxAppendChapters: number;
}
export type BookAggregateRepairAction = { kind: 'revision'; startChapter: number }
  | { kind: 'append'; chapters: number };
/** Structural repair changes the chapter layout of the complete suffix. The
 * original action contract retains its fixed-chapter meaning for replay. */
export type BookAggregateRepairActionV2 = BookAggregateRepairAction | { kind: 'structure'; startChapter: number };
export interface BookAggregateRepairPlanV1 {
  version: 'book-repair-plan-v1'; action: BookAggregateRepairAction;
  reason: string; instruction: string;
  issues: BookAggregateExistingFinding[];
  /** Every inherited concern, without resolving or dropping any. */
  concernHashes: string[];
  /** Every newly submitted concern by its index, before the host assigns hashes. */
  newConcernIndices: number[];
}
export interface BookAggregateRepairPlanV2 {
  version: 'book-repair-plan-v2'; action: BookAggregateRepairAction;
  reason: string; instruction: string; targets: BookRepairTargetCommitment;
  newConcernIndices: number[];
}
export interface BookAggregateRepairPlanV3 extends Omit<BookAggregateRepairPlanV2, 'version' | 'action'> {
  version: 'book-repair-plan-v3'; action: Extract<BookAggregateRepairActionV2, { kind: 'structure' }>;
}
export type BookAggregateRepairPlan = BookAggregateRepairPlanV1 | BookAggregateRepairPlanV2 | BookAggregateRepairPlanV3;
export interface BookAggregateReviewSubmissionV1 {
  version: 'book-aggregate-review-v1'; scopeId: string; scopeHash: string; purpose: BookAggregateReviewPurpose;
  verdict: ClosureVerdict; summary: string;
  existingFindings: BookAggregateExistingFinding[];
  /** New concerns only. The host preserves all inherited concerns independently
   * of whether the model repeats them in this result. No ledger mutations. */
  concerns: BookAggregateConcernProposal[];
  /** Only book-final needs-writing/needs-revision may propose a plan. Absence
   * remains compatible with history but must never authorize automatic repair. */
  repairPlan?: BookAggregateRepairPlanV1;
}
export interface BookAggregateReviewSubmissionV2 extends Omit<BookAggregateReviewSubmissionV1, 'version' | 'repairPlan'> {
  version: 'book-aggregate-review-v2'; repairPlan?: BookAggregateRepairPlanV2;
}
export interface BookAggregateReviewSubmissionV3 extends Omit<BookAggregateReviewSubmissionV2, 'version' | 'repairPlan'> {
  version: 'book-aggregate-review-v3'; repairPlan?: BookAggregateRepairPlanV2 | BookAggregateRepairPlanV3;
}
export type BookAggregateReviewSubmission = BookAggregateReviewSubmissionV1 | BookAggregateReviewSubmissionV2 | BookAggregateReviewSubmissionV3;
/** A host projection backed by the complete adopted page result chain. Neither
 * this manifest nor its result-set hash independently establishes delivery. */
export interface BookAggregateReviewDocumentProjection {
  version: 'book-review-document-projection-v1'; manifest: BookReviewDocumentManifest;
  resultSetHash: string; summary: string; verdict: ClosureVerdict;
}
/** Bounded host projection. Its identities are checked against the actual
 * adopted result/request by persistence, not self-authenticated by this JSON. */
export interface BookAggregateReviewProjection {
  version: 'book-aggregate-projection-v1'; resultId: string; resultHash: string; requestId: string;
  summary: string; verdict: ClosureVerdict;
}
/** One exact original page plus the bounded summary from its immediately
 * preceding adopted page. The host replays that predecessor and the original. */
export interface BookAggregateReviewDocumentPage {
  manifest: BookReviewDocumentManifest; page: BookReviewDocumentPage;
  previous: { resultHash: string; summary: string } | null;
}
export type BookAggregateDependencyAssessment = BookReviewLeafAssessment | BookSourceReviewSubmission | BookAggregateReviewSubmission | BookAggregateReviewDocumentProjection | BookAggregateReviewProjection;
/** Reconstructed from actual retained raw, delivery and adopted scope. This
 * input projection alone does not establish that historical delivery happened. */
export interface BookAggregateReviewDependency {
  nodeId: string; nodeHash: string; unit: ClosureReviewUnit | null;
  order: BookAggregateReviewOrder | null;
  summary: string; verdict: 'assessed' | ClosureVerdict;
  findings: ClosureReviewFinding[]; concerns: BookAggregateConcern[];
  assessment: BookAggregateDependencyAssessment;
}
export interface BookAggregateReviewPage {
  index: number; total: number;
  issueOffset: number; issueTotal: number;
  sourceOffset: number; sourceTotal: number;
}
interface BookAggregateReviewScopeFields {
  taskId: string; basisHash: string; runId: string; inputLedgerHash: string;
  purpose: BookAggregateReviewPurpose;
  sequence: BookAggregateReviewSequence | null;
  dependencies: BookAggregateReviewDependency[];
  grants: ClosureSourceGrant[];
  /** Complete assigned page, never an arbitrary model-selected subset. The
   * host freezes and replays its pagination and full-universe membership. */
  issueHeads: ClosureIssueVersion[];
  sourceAssessments: Array<ClosureInventoryAssessment | ClosureInventoryAssessmentV3>;
  page: BookAggregateReviewPage | null;
  /** Whole current ledger/source commitments; reduce uses null for both. */
  dispositionsHash: string | null; sourceAssessmentsHash: string | null;
  hostChecks: { sourceCoverageValid: boolean; reasons: string[] };
  /** New final scopes supply this. Historical scopes remain replayable. */
  repairContext?: BookAggregateRepairContext;
}
export interface BookAggregateReviewScopeV1 extends BookAggregateReviewScopeFields {
  version: 'book-aggregate-review-scope-v1';
}
export interface BookAggregateReviewScopeV2 extends BookAggregateReviewScopeFields {
  version: 'book-aggregate-review-scope-v2';
  /** Required in v2. Null denotes an ordinary aggregate scope. */
  documentPage: BookAggregateReviewDocumentPage | null;
}
export interface BookAggregateReviewScopeV3 extends Omit<BookAggregateReviewScopeFields, 'repairContext'> {
  version: 'book-aggregate-review-scope-v3'; documentPage: BookAggregateReviewDocumentPage | null;
  targets: BookRepairTargetCommitment; repairContext?: BookAggregateRepairContextV2;
}
/** Exact current ledger identity plus a projection rebuilt from ALL adopted
 * canonical issue pages. The projection is not a replacement ledger record. */
export interface BookAggregateIssueHead extends Pick<ClosureIssueVersion, 'issueId' | 'version' | 'hash' | 'origin' | 'mandatory' | 'disposition'> {
  document: BookAggregateReviewDocumentProjection;
}
export interface BookAggregateIssueDocumentPage extends BookAggregateReviewDocumentPage {
  issue: Pick<ClosureIssueVersion, 'issueId' | 'version' | 'hash' | 'origin' | 'mandatory' | 'disposition'>;
}
export interface BookAggregateReviewScopeV4 extends Omit<BookAggregateReviewScopeV3, 'version' | 'issueHeads'> {
  version: 'book-aggregate-review-scope-v4';
  issueHeads: BookAggregateIssueHead[];
  issueDocumentPage: BookAggregateIssueDocumentPage | null;
}
/** V5 explicitly admits structural repair plans; older frozen scopes cannot. */
export interface BookAggregateReviewScopeV5 extends Omit<BookAggregateReviewScopeV4, 'version'> {
  version: 'book-aggregate-review-scope-v5';
}
export type BookAggregateReviewScope = BookAggregateReviewScopeV1 | BookAggregateReviewScopeV2 | BookAggregateReviewScopeV3 | BookAggregateReviewScopeV4 | BookAggregateReviewScopeV5;
export interface BookAggregateReviewInput { scopeId: string; scopeHash: string; scope: BookAggregateReviewScope }
export interface BookAggregateReviewInputV3 extends Omit<BookAggregateReviewInput, 'scope'> { scope: BookAggregateReviewScopeV3 }
export interface BookAggregateReviewInputV4 extends Omit<BookAggregateReviewInput, 'scope'> { scope: BookAggregateReviewScopeV4 }
export interface BookAggregateReviewInputV5 extends Omit<BookAggregateReviewInput, 'scope'> { scope: BookAggregateReviewScopeV5 }
