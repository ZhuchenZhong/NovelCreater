import type { BookReviewEvidenceMatch, BookReviewEvidenceWindow } from './evidence-types.js';

export interface BookReaderPrefix { chapter: number; candidateId: string; end: number }
export interface BookReaderEvidenceCursor {
  scopeHash: string; queryHash: string; sourceOrdinal: number; offset: number;
}
export interface BookReaderEvidenceQuery { query: string; cursor?: BookReaderEvidenceCursor }
interface BookReaderNavigation {
  /** Local source navigation only; not model delivery, assessment, or adoption. */
  kind: 'host-navigation'; taskId: string; basisHash: string; unitId: string; unitHash: string;
  prefix: BookReaderPrefix;
}
export interface BookReaderEvidenceRead extends BookReaderNavigation {
  version: 'book-reader-evidence-read-v1'; windows: BookReviewEvidenceWindow[]; hash: string;
}
export interface BookReaderEvidenceSearch extends BookReaderNavigation {
  version: 'book-reader-evidence-search-v1'; query: string; queryHash: string; start: BookReaderEvidenceCursor;
  matches: BookReviewEvidenceMatch[]; next: BookReaderEvidenceCursor | null; scannedSources: number; hash: string;
}
