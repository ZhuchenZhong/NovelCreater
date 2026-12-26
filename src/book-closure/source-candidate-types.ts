import type { BookSourceReviewCandidate } from './source-review-types.js';

/** Source ownership is fixed independently of the mutable issue ledger. */
export interface BookSourceCandidateBasis {
  projectId: string; taskId: string; runId: string; basisHash: string;
  inventoryHash: string; physicalInventoryHash: string; manifestHash: string;
  sourceId: string; sourceHash: string;
}
export interface BookSourceCandidateProducer {
  scopeId: string; scopeHash: string; resultId: string; resultHash: string;
  requestId: string; candidateIndex: number; candidateHash: string;
}
export interface BookSourceCandidateRecord {
  producer: BookSourceCandidateProducer;
  candidate: BookSourceReviewCandidate;
}
export interface BookSourceCandidateSet {
  version: 'book-source-candidate-set-v1'; basis: BookSourceCandidateBasis;
  order: 'producer-v1'; count: number; hash: string;
}
export interface CompiledBookSourceCandidateSet {
  commitment: BookSourceCandidateSet;
  records: BookSourceCandidateRecord[];
}
/** Canonical host projection, explicitly distinct from the retained raw output.
 * The producer locates the real request/result; admission is a host obligation. */
export interface BookSourceCandidateDocument {
  version: 'book-source-candidate-document-v1'; representation: 'canonical-source-candidate-json';
  basis: BookSourceCandidateBasis; producer: BookSourceCandidateProducer; candidate: BookSourceReviewCandidate;
}
