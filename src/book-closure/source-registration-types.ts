import type { ClosureIssueAllocation, ClosureIssueOrigin, ClosureLedgerAuthority, ClosureLedgerResult,
  ClosureLedgerRound, ClosureLedgerRoundReceipt, ClosureSourceGrant } from './ledger-types.js';
import type { BookSourceCandidateProducer, BookSourceCandidateRecord, BookSourceCandidateSet } from './source-candidate-types.js';
import type { BookVisualRequirement } from './visual-requirement.js';

/** Exact admitted classification identity. The host must reopen its paid raw
 * response; these identifiers alone are not evidence of delivery or adoption. */
export interface BookSourceRegistrationClassification {
  scopeId: string; scopeHash: string; resultId: string; resultHash: string;
  requestId: string; inputLedgerHash: string;
}
/** Host-only source material. The candidate retains its original producer even
 * when another producer has identical content and reuses the same issue. */
export interface BookSourceRegistrationEntry {
  record: BookSourceCandidateRecord; allocation: ClosureIssueAllocation; grants: ClosureSourceGrant[];
  visualRequirement?: BookVisualRequirement;
}
export interface BookSourceRegistrationMapping {
  ordinal: number; producer: BookSourceCandidateProducer; issueId: string;
  origin: ClosureIssueOrigin; mandatory: boolean; reviewMode: 'narrative' | 'visual' | 'unsupported';
  visualRequirement?: BookVisualRequirement;
  inventoryMembershipHash: string;
}
export interface BookSourceRegistrationRoot {
  version: 'book-source-registration-root-v1'; candidateSet: BookSourceCandidateSet;
  classification: BookSourceRegistrationClassification;
  mappingCount: number; issueCount: number; requiredIssueCount: number; mappingsHash: string; hash: string;
}
export interface BookSourceRegistrationBatch {
  version: 'book-source-registration-batch-v1'; rootHash: string;
  index: number; start: number; end: number; previousBatchHash: string | null;
  expectedLedgerHash: string; mappings: BookSourceRegistrationMapping[]; hash: string;
}
/** Stored as a host-import work scope, never submitted to a model. */
export interface BookSourceRegistrationScope {
  version: 'book-source-registration-scope-v1'; root: BookSourceRegistrationRoot;
  batch: BookSourceRegistrationBatch; authority: ClosureLedgerAuthority;
}
export interface BookSourceRegistrationInput { scopeId: string; scopeHash: string; scope: BookSourceRegistrationScope }
export interface BookSourceRegistrationProvenance {
  version: 'book-source-registration-provenance-v1'; rootHash: string; batchHash: string;
  classification: BookSourceRegistrationClassification;
}
/** Host-replayed proof projection. The actual stored scope, authority, round and
 * immutable issue versions must be replayed before supplying this projection. */
export interface BookSourceRegistrationProof {
  scopeId: string; scopeHash: string; batch: BookSourceRegistrationBatch; receipt: ClosureLedgerRoundReceipt;
}
export interface BookSourceRegistrationCompiledBatch {
  input: BookSourceRegistrationInput; round: ClosureLedgerRound;
  provenance: BookSourceRegistrationProvenance; result: ClosureLedgerResult;
}
export interface BookSourceRegistrationCompletion {
  rootHash: string; lastBatchHash: string | null; ledgerHash: string;
}
export interface BookSourceRegistrationAuthority {
  root: BookSourceRegistrationRoot; batches: BookSourceRegistrationProof[];
}
