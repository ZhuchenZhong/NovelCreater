import type { BookReviewRead, BookReviewRetrieval, BookReviewUnit } from './task-types.js';

/** A leaf observes exactly one assigned source window. It never completes a book. */
export interface BookReviewLeafInput {
  taskId: string; basisHash: string; unit: BookReviewUnit; read: BookReviewRead;
  payload: BookReviewRetrieval['payload'];
  /** Host-selected exact previous reader assessment, never author-audit notes. */
  previousReaderNote?: { assessmentId: string; hash: string; summary: string };
}
export interface BookReviewLeafEvidence {
  sourceId: string; sourceHash: string; start: number; end: number; quote: string;
}
export interface BookReviewLeafAssessment {
  version: 'book-review-leaf-v1'; unitId: string; unitHash: string;
  view: 'reader-sequential' | 'author-audit'; status: 'assessed' | 'unavailable'; summary: string;
  findings: { kind: 'reader-promise' | 'continuity' | 'character' | 'language' | 'ending' | 'other';
    severity: 'note' | 'concern'; statement: string; evidence: BookReviewLeafEvidence[] }[];
  /** Local source classification only: not the final parent inventory disposition. */
  sourceAssessments: { itemId: string; itemHash: string;
    disposition: 'obligation' | 'context' | 'historical' | 'unsupported' | 'unavailable'; reason: string }[];
}
export interface BookReviewLeafResult { requestId: string; submission: BookReviewLeafAssessment }
export interface BookReviewProvider {
  /** Must join transport shutdown and durable callbacks before resolving/rejecting. */
  assess(input: BookReviewLeafInput, signal: AbortSignal): Promise<BookReviewLeafResult>;
  drain?(): Promise<void>;
}

export type { BookReviewRawOutput, BookReviewWirePacket, BookReviewWirePacketV1, BookReviewWirePacketV2,
  BookReviewActualWire, BookReviewTransport, BookReviewOperationStage } from './transport-types.js';
