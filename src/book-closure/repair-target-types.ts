import type { BookAggregateConcern } from './aggregate-review-types.js';
import type { ClosureIssueVersion } from './ledger-types.js';
import type { BookVisualRequirement } from './visual-requirement.js';

/** Immutable host-selected review epoch, including its exact current ledger. */
export interface BookRepairTargetBasis {
  projectId: string; taskId: string; runId: string; basisHash: string; ledgerHash: string;
}

/** Identity of the independently retained raw response/tool arguments. These
 * hashes never identify reserialized target JSON. The host must reopen and
 * verify the actual request, raw, delivery, billing and adoption records. */
export interface BookRepairRawReference {
  requestId: string; outputId: string; outputHash: string; toolCallId: string; argumentsHash: string;
}
export interface BookRepairIssueTargetIdentity {
  kind: 'issue'; issueId: string; version: number; hash: string; ledgerHash: string;
}
export interface BookRepairConcernTargetIdentity {
  kind: 'concern'; scopeId: string; resultId: string; requestId: string; index: number; hash: string;
}
export type BookRepairTargetIdentity = BookRepairIssueTargetIdentity | BookRepairConcernTargetIdentity;

/** Host input only. Supplying this record alone does not establish a current
 * ledger head or authority to read/repair it. Never accept it from a model. */
export interface BookRepairIssueTargetSource {
  kind: 'issue'; issue: ClosureIssueVersion; ledgerHash: string; raw: BookRepairRawReference;
  visualRequirement?: BookVisualRequirement;
}
export interface BookRepairConcernTargetSource {
  kind: 'concern'; scopeId: string; resultId: string; requestId: string; index: number;
  concern: BookAggregateConcern; raw: BookRepairRawReference;
}
export type BookRepairTargetSource = BookRepairIssueTargetSource | BookRepairConcernTargetSource;

/** A compact commitment to the complete host-derived ordered target identities
 * AND their raw references. It proves neither completeness without host replay
 * nor model delivery, reading, resolution or authorization. */
export interface BookRepairTargetCommitment {
  version: 'book-repair-target-universe-v1'; basis: BookRepairTargetBasis;
  order: 'issues-id-then-concern-producer-v1'; count: number; issueCount: number; concernCount: number; hash: string;
}

/** Lossless canonical JSON representation of one structured target. This is
 * deliberately NOT the exact original raw response. Raw provenance remains
 * separate even when the target happens to serialize identically to a source. */
export type BookRepairTargetDocument = {
  version: 'book-repair-target-document-v1'; representation: 'canonical-target-json';
  basis: BookRepairTargetBasis; raw: BookRepairRawReference;
} & ({ identity: BookRepairIssueTargetIdentity; value: ClosureIssueVersion; visualRequirement?: BookVisualRequirement }
  | { identity: BookRepairConcernTargetIdentity; value: BookAggregateConcern });

/** Host-side arrays only. Prompt construction must select bounded document
 * pages rather than serializing this entire object. */
export interface CompiledBookRepairTargetUniverse {
  commitment: BookRepairTargetCommitment; targets: BookRepairTargetDocument[];
}
