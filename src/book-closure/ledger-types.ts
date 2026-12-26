import type { ClosureInventoryAssessmentAuthority } from './inventory-assessment-types.js';
import type { BookRepairTargetCommitment } from './repair-target-types.js';

/** Pure domain contracts. Authority objects are supplied by the host, never by a model response. */
export type ClosureIssueOrigin = 'author-explicit' | 'approved-design' | 'inferred-from-prose' | 'agent-artistic-choice';
export type ClosureDisposition = 'open' | 'resolved' | 'deliberately-open' | 'not-an-obligation' | 'superseded' | 'unavailable';
export type ClosureVerdict = 'complete' | 'needs-writing' | 'needs-revision' | 'unavailable';
export type ClosureSourceKind = 'prose' | 'author-explicit' | 'approved-design' | 'inventory';

/** A host-asserted supplied window; this module cannot prove transport/delivery by itself.
 * The runtime must construct grants from its trusted scope records, never from model output.
 * textHash identifies the whole immutable source, not just this window.
 * A grant window is bounded separately from a complete reading unit; a larger unit needs multiple grants. */
export interface ClosureSourceGrant {
  id: string; basisHash: string; kind: ClosureSourceKind;
  sourceId: string; textHash: string; start: number; end: number; text: string;
}
export interface ClosureEvidenceReference { grantId: string; start: number; end: number; quote: string }
export interface ClosureIssueEvidence extends ClosureEvidenceReference {
  sourceId: string; textHash: string; kind: ClosureSourceKind;
}
/** Stable IDs, provenance, hard requirements and inventory membership are assigned by the host. */
export interface ClosureIssueAllocation {
  localKey: string; issueId: string; origin: ClosureIssueOrigin; mandatory: boolean;
  inventoryItemIds: string[];
  /** At least one cited source must be one of these provenance grants. */
  sourceGrantIds: string[];
}
export interface ClosureLedgerAuthority {
  basisHash: string; allocations: ClosureIssueAllocation[]; grants: ClosureSourceGrant[];
}
interface ClosureDispositionInput {
  disposition: ClosureDisposition; rationale: string; evidence: ClosureEvidenceReference[];
  supersededBy: string | null;
}
export type ClosureLedgerOperation =
  | (ClosureDispositionInput & { kind: 'add'; localKey: string; title: string; question: string })
  | (ClosureDispositionInput & { kind: 'update'; issueId: string; expectedVersion: number; expectedHash: string });
export interface ClosureLedgerRound {
  roundId: string; basisHash: string; expectedLedgerHash: string; operations: ClosureLedgerOperation[];
}
export interface ClosureIssueVersion {
  issueId: string; version: number; previousHash: string | null; roundRevision: number;
  origin: ClosureIssueOrigin; mandatory: boolean; inventoryItemIds: string[];
  title: string; question: string; disposition: ClosureDisposition; rationale: string;
  evidence: ClosureIssueEvidence[]; supersededBy: string | null; hash: string;
}
export interface ClosureLedgerRoundReceipt {
  roundId: string; requestHash: string; authorityHash: string; revision: number;
  beforeLedgerHash: string; resultLedgerHash: string;
  changed: Array<{ issueId: string; version: number; hash: string }>;
}
export interface ClosureLedger {
  version: 1; basisHash: string; revision: number;
  /** Append-only immutable issue versions; omission of an issue is never a deletion. */
  issues: ClosureIssueVersion[]; rounds: ClosureLedgerRoundReceipt[]; hash: string;
}
export interface ClosureLedgerResult {
  /** On replay, state is the current state, not a rollback to the original receipt's revision. */
  state: ClosureLedger; receipt: ClosureLedgerRoundReceipt; replayed: boolean;
}

export type ClosureReviewUnitKind = 'prose' | 'inventory' | 'reconcile';
/** The COMPLETE universe comes from a host reading manifest, not a model-selected suffix. */
export interface ClosureReviewUnit { id: string; kind: ClosureReviewUnitKind; hash: string }
export interface ClosureReviewDependency { nodeId: string; hash: string }
export interface ClosureReviewFinding {
  issueId: string; version: number; hash: string;
  /** The exact input head, or an issue version actually changed in this assessment's output round. */
  ledgerHash: string;
}
export interface ClosureReviewNode {
  id: string; kind: 'leaf' | 'reduce' | 'final'; basisHash: string;
  /** Prose/inventory reviews may retain an earlier valid ledger input. */
  inputLedgerHash: string; receiptId: string;
  /** Runtime must bind this round to the actual assessment receipt transaction. */
  outputLedgerHash: string | null; findings: ClosureReviewFinding[];
  unit: ClosureReviewUnit | null; dependencies: ClosureReviewDependency[];
  /** Existing adopted prose/source leaves record observation only. This value
   * cannot be used by a reconciliation, reduction or final judgement. */
  verdict: ClosureVerdict | 'assessed';
  /** Hashes of this node's actual new aggregate concerns, reconstructed from
   * its admitted submission. Descendant concerns remain in their own nodes. */
  concernHashes?: string[];
  /** V3 aggregate nodes only: the complete host-replayed unresolved target
   * commitment supplied to this exact assessment, bound by its node receipt.
   * It is not a reading/resolution proof and is absent from legacy node hashes. */
  targets?: BookRepairTargetCommitment;
  /** Required on reconcile leaves and final, absent elsewhere. */
  dispositionsHash: string | null;
  /** Binds the current complete source assessments and frozen requirement policy. */
  sourceAssessmentsHash: string | null;
}
export interface ClosureReviewGraph { basisHash: string; rootId: string; nodes: ClosureReviewNode[] }
/** Host-admitted receipt for the exact node input/output and dependency set. A read is not a review.
 * This is a trusted adapter input, not a signature verified against an external model service. */
export interface ClosureReviewReceiptProof {
  id: string; basisHash: string; kind: 'assessment' | 'read';
  status: 'valid' | 'unavailable' | 'revoked'; nodeHash: string;
}
export interface ClosureReviewAuthority {
  basisHash: string; ledger: ClosureLedger; requiredUnits: ClosureReviewUnit[];
  sourceAssessmentsHash: string;
  receipts: ClosureReviewReceiptProof[];
}
export interface ClosureDagValidation {
  rootHash: string; verdict: ClosureVerdict; nodeCount: number; depth: number;
  coveredUnitIds: string[];
}
export interface ClosureGateAuthority {
  basisHash: string;
  /** Complete host inventory, including explicitly required conditions absent from model proposals. */
  inventoryItemIds: string[];
  /** Complete source-review coverage is independent from the set of actual story obligations. */
  sourceAssessments: ClosureInventoryAssessmentAuthority;
  requiredUnits: ClosureReviewUnit[]; receipts: ClosureReviewReceiptProof[];
}
export interface ClosureGateDecision {
  allowed: boolean; reasons: string[]; ledgerHash: string; rootHash: string | null;
  counts: Record<ClosureDisposition, number>;
}
