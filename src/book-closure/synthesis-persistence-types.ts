import type { BookReviewPageQuery, BookReviewUnit } from './task-types.js';
import type { ClosureDisposition, ClosureIssueVersion, ClosureLedgerRound, ClosureLedgerRoundReceipt } from './ledger-types.js';

export const BOOK_REVIEW_HOST_IMPORT_RECIPE = 'book-review-host-import-v1' as const;
export const BOOK_REVIEW_SYNTHESIS_PAGE_MAX_BYTES = 1048576;

export interface BookReviewSynthesisRun {
  id: string; projectId: string; taskId: string; basisHash: string; recipe: typeof BOOK_REVIEW_HOST_IMPORT_RECIPE;
  leafSetHash: string; leafCount: number; findingCount: number;
  physicalInventoryHash: string; logicalInventoryHash: string; sourceManifestHash: string;
  ledgerRevision: number; ledgerHash: string; importedLeafCount: number; createdAt: number;
}
/** One immutable entry for EVERY adopted leaf, including inventory/zero-finding leaves. */
export interface BookReviewHostImportScope {
  version: 'book-review-host-import-scope-v1'; recipe: typeof BOOK_REVIEW_HOST_IMPORT_RECIPE;
  taskId: string; basisHash: string; unitId: string; unitHash: string; unitOrdinal: number; unitKind: BookReviewUnit['kind'];
  assessmentId: string; assessmentHash: string; requestId: string; bindingHash: string; findingCount: number;
}
export interface BookReviewHostImportProvenance {
  version: 'book-review-host-import-provenance-v1'; recipe: typeof BOOK_REVIEW_HOST_IMPORT_RECIPE;
  scopeHash: string; assessmentId: string; assessmentHash: string; leafRequestId: string;
  /** All original findings remain in the immutable leaf; no literary verdict is inferred. */
  findingCount: number; modelVerdict: null;
}
export interface BookReviewStoredLedgerRound {
  id: string; projectId: string; taskId: string; runId: string; revision: number; kind: 'host-import' | 'model';
  scopeId: string; requestId: string | null; inputLedgerHash: string; outputLedgerHash: string;
  round: ClosureLedgerRound; receipt: ClosureLedgerRoundReceipt;
  provenance: BookReviewHostImportProvenance | Record<string, unknown>; createdAt: number;
}
export interface BookReviewSynthesisPage<T> { items: T[]; total: number; nextOffset: number | null }
export type BookReviewSynthesisPageQuery = BookReviewPageQuery;
export interface BookReviewSynthesisProgress {
  runId: string; leafCount: number; importedLeafCount: number; findingCount: number;
  ledgerRevision: number; ledgerHash: string; issueCount: number; versionCount: number;
  dispositions: Record<ClosureDisposition, number>;
  /** This is a registration milestone, never a final book assessment. */
  hostImportFinished: boolean;
}
export interface BookReviewSynthesisImport {
  run: BookReviewSynthesisRun; importedScopeId: string | null; issueIds: string[]; done: boolean;
}
export type BookReviewIssueHeadPage = BookReviewSynthesisPage<ClosureIssueVersion>;
