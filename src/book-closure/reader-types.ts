import type { BookReviewEvidenceRange } from './evidence-types.js';
import type { BookReviewLeafAssessment } from './leaf-types.js';
import type { BookReadingPayload } from './reading-types.js';
import type { BookReaderEvidenceQuery, BookReaderEvidenceRead, BookReaderEvidenceSearch, BookReaderPrefix } from './reader-source-types.js';

/** Reader-facing prose omits the full manuscript revision and manifest identity. */
export interface BookReaderCurrent {
  version: 'book-reader-current-v1'; projectId: string; unitId: string;
  ranges: BookReadingPayload['ranges'];
}
/** An assigned current unit and bounded prior prose. No author-source universe. */
export interface BookReaderScope {
  version: 'book-reader-scope-v1'; projectId: string; taskId: string; basisHash: string;
  unitId: string; unitHash: string; readId: string; round: number;
  prefix: BookReaderPrefix; current: BookReaderCurrent;
  previousReaderNote: { assessmentId: string; hash: string; summary: string } | null;
  previousStep: { resultId: string; hash: string; summary: string } | null;
  recall: BookReaderEvidenceRead | BookReaderEvidenceSearch | null;
}
export interface BookReaderInput { scopeId: string; scopeHash: string; scope: BookReaderScope }
interface BookReaderSubmissionIdentity {
  version: 'book-reader-action-v1'; scopeId: string; scopeHash: string;
}
export type BookReaderSubmission =
  | (BookReaderSubmissionIdentity & { action: 'search'; summary: string; query: BookReaderEvidenceQuery })
  | (BookReaderSubmissionIdentity & { action: 'read'; summary: string; ranges: BookReviewEvidenceRange[] })
  | (BookReaderSubmissionIdentity & { action: 'assess'; assessment: BookReviewLeafAssessment });
export interface StoredBookReaderResult {
  id: string; projectId: string; taskId: string; unitId: string; scopeId: string; requestId: string;
  submission: BookReaderSubmission; hash: string; createdAt: number;
}
