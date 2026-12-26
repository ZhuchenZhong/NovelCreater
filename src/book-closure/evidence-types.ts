import type { ClosureSourceGrant } from './ledger-types.js';

/** Exact historical source identity and Unicode code point offsets, never UTF-16 offsets. */
export interface BookReviewEvidenceRange {
  candidateId: string; textHash: string; start: number; end: number;
}
export interface BookReviewEvidenceWindow {
  chapter: number; canonRevision: number; grant: ClosureSourceGrant;
}
/** Local retrieval only. This is not an assessment or proof of model delivery.
 * A work scope must persist these exact windows, then bind actual outbound bytes. */
export interface BookReviewEvidenceRead {
  version: 'book-review-evidence-read-v1'; taskId: string; basisHash: string; manifestHash: string;
  windows: BookReviewEvidenceWindow[]; hash: string;
}
export interface BookReviewEvidenceCursor {
  basisHash: string; queryHash: string; sourceOrdinal: number; offset: number;
}
export interface BookReviewEvidenceQuery {
  query: string; cursor?: BookReviewEvidenceCursor;
}
export interface BookReviewEvidenceMatch {
  range: BookReviewEvidenceRange; chapter: number; quote: string;
  context: BookReviewEvidenceWindow;
}
/** Literal search is navigation, including when next is null. A lack of literal
 * matches is never proof that a narrative obligation is absent or fulfilled. */
export interface BookReviewEvidenceSearch {
  version: 'book-review-evidence-search-v1'; taskId: string; basisHash: string; manifestHash: string;
  query: string; queryHash: string; start: BookReviewEvidenceCursor;
  matches: BookReviewEvidenceMatch[]; next: BookReviewEvidenceCursor | null;
  scannedSources: number; hash: string;
}
