import type { ClosureInventory, ClosureStoredInventory, ClosureInventoryItem, ClosureInventoryPage, ClosureInventoryPageRequest,
  ClosureInventoryIntent, ClosureInventorySourcePart } from './inventory-types.js';
import type { BookReadingIdentity, BookReadingLimits, BookReadingManifest, BookReadingPayload, BookReadingUnit } from './reading-types.js';
import type { BookClosureSourceSnapshot } from './source-snapshot.js';
import type { MaterialUpdateApplicationInput } from '../creation/material-update-application.js';
import type { CreationMaterialChangeBasis } from '../creation/material-change-types.js';
import type { CreationMaterialUpdateScope } from '../creation/material-update-types.js';
import type { CreationDesignRef, UpdatedCreationDesignRef } from '../creation/types.js';

/** Source retrieval is not provider delivery, assessment, or a finished book. */
export type BookReviewStatus = 'queued' | 'running' | 'paused' | 'blocked' | 'stale' | 'cancelled';
export interface BookReviewInventoryLimits { maxItems: number; maxCodePoints: number; maxBytes: number }
export interface CreateBookReviewTask { requestId: string; readingLimits?: BookReadingLimits; inventoryLimits?: BookReviewInventoryLimits }
interface BookReviewBasisCommon {
  projectId: string; canonRevision: number; policyHash: string;
  designRef: ClosureInventory['designRef']; planRef: BookClosureSourceSnapshot['planRef'];
  reading: Omit<BookReadingManifest, 'chapters' | 'units'>;
  inventoryLimits: BookReviewInventoryLimits; sourceCount: number; inventoryCount: number; unitCount: number;
  sourceBasisHash: string; unitsHash: string; basisHash: string;
}
/** V1 is frozen for archive replay, including its exact old page boundaries. */
export interface BookReviewBasisV1 extends BookReviewBasisCommon {
  version: 'book-review-basis-v1'; intent: ClosureInventoryIntent; inventory: Omit<ClosureInventory, 'items'>;
}
export interface BookReviewBasisV2 extends BookReviewBasisCommon {
  version: 'book-review-basis-v2';
  /** Full content is in bounded inventory rows, never duplicated in this head. */
  intent: { version: 'closure-intent-ref-v1'; hash: string };
  inventory: Omit<ClosureStoredInventory, 'items'>;
}
/** An impact source identity never denotes a published candidate design. */
export interface BookMaterialImpactSource {
  version: 'material-impact-source-v1'; applicationId: string; applicationHash: string;
  taskId: string; inputHash: string; candidateRef: UpdatedCreationDesignRef; parentRef: CreationDesignRef;
  scope: CreationMaterialUpdateScope; sourceBasis: CreationMaterialChangeBasis; restorationGeneration: number;
}
export interface BookReviewBasisV3 extends Omit<BookReviewBasisV2, 'version'> {
  version: 'book-review-basis-v3'; materialImpact: BookMaterialImpactSource;
}
/** Host-only creation contract. The Store reopens application in the same transaction. */
export interface CreateMaterialImpactReview {
  requestId: string; applicationId: string; application: MaterialUpdateApplicationInput;
}
export type BookReviewBasis = BookReviewBasisV1 | BookReviewBasisV2 | BookReviewBasisV3;
export interface BookReviewTask {
  id: string; projectId: string; requestId: string; status: BookReviewStatus; reason: string | null;
  /** Retained parent association, including when an older restore lacks its portable history. */
  bookCompletionTaskId?: string;
  basis: BookReviewBasis; current: boolean; fence: number; restorationGeneration: number;
  createdAt: number; updatedAt: number; retrievalCount: number;
}
export interface BookReviewLease { projectId: string; taskId: string; token: string; fence: number; restorationGeneration: number }
/** Captured before asynchronous connection setup; cannot authorize a newer task epoch. */
export interface BookReviewClaimExpectation { fence: number; restorationGeneration: number }
export interface BookReviewUnit {
  id: string; ordinal: number; kind: 'prose' | 'inventory'; hash: string;
  view: 'reader-sequential' | 'author-audit';
  readerPrefix: { chapter: number; candidateId: string; end: number } | null;
  prose: BookReadingUnit | null;
  inventory: { offset: number; itemIds: string[]; payloadHash: string; payloadCodePoints: number; payloadBytes: number;
    /** V2 and later. A fragment/header is not complete logical-source delivery. */
    sourceParts?: ClosureInventorySourcePart[] } | null;
}
export interface BookReviewRead {
  id: string; projectId: string; taskId: string; callId: string; unitId: string; unitHash: string; basisHash: string;
  kind: 'host-retrieval'; payloadHash: string; payloadCodePoints: number; payloadBytes: number;
  ownerFence: number; restorationGeneration: number; claimSequence: number; createdAt: number;
}
export interface BookReviewRetrieval { receipt: BookReviewRead; payload: BookReadingPayload | ClosureInventoryPage }
export interface BookReviewPageQuery { offset?: number; limit?: number }
export interface BookReviewTaskPage { items: BookReviewTask[]; total: number; nextOffset: number | null }
export interface BookReviewUnitPage { items: BookReviewUnit[]; total: number; nextOffset: number | null }
export interface BookReviewSourcePage { items: BookReadingIdentity[]; total: number; nextOffset: number | null }
export interface BookReviewEvent { sequence: number; projectId: string; taskId: string; type: string; data: Record<string, unknown>; createdAt: number }
export interface BookReviewStoreApi {
  /** Host navigation only; these results do not certify model reading or an adopted review. */
  rereadBookReviewEvidence(lease: BookReviewLease, ranges: import('./evidence-types.js').BookReviewEvidenceRange[]): import('./evidence-types.js').BookReviewEvidenceRead;
  searchBookReviewEvidence(lease: BookReviewLease, query: import('./evidence-types.js').BookReviewEvidenceQuery): import('./evidence-types.js').BookReviewEvidenceSearch;
  /** Host-only reader navigation, bounded by the current sequential unit and
   * its current-owner retrieval. It does not certify delivery or assessment. */
  rereadBookReaderEvidence(lease: BookReviewLease, input: { readId: string; ranges: import('./evidence-types.js').BookReviewEvidenceRange[] }): import('./reader-source-types.js').BookReaderEvidenceRead;
  searchBookReaderEvidence(lease: BookReviewLease, input: { readId: string; query: import('./reader-source-types.js').BookReaderEvidenceQuery }): import('./reader-source-types.js').BookReaderEvidenceSearch;
  createBookReviewTask(projectId: string, input: CreateBookReviewTask): BookReviewTask;
  getBookReviewTask(projectId: string, taskId: string): BookReviewTask;
  listBookReviewTasks(projectId: string, query?: BookReviewPageQuery): BookReviewTaskPage;
  claimBookReviewTask(projectId: string, taskId: string, leaseMs?: number, expected?: BookReviewClaimExpectation): BookReviewLease;
  heartbeatBookReviewTask(lease: BookReviewLease, leaseMs?: number): void;
  pauseBookReviewTask(projectId: string, taskId: string, reason?: string): BookReviewTask;
  cancelBookReviewTask(projectId: string, taskId: string): BookReviewTask;
  resumeBookReviewTask(projectId: string, taskId: string): BookReviewTask;
  listBookReviewUnits(projectId: string, taskId: string, query?: BookReviewPageQuery): BookReviewUnitPage;
  listBookReviewSources(projectId: string, taskId: string, query?: BookReviewPageQuery): BookReviewSourcePage;
  readBookReviewInventory(projectId: string, taskId: string, query: ClosureInventoryPageRequest): ClosureInventoryPage;
  retrieveBookReviewUnit(lease: BookReviewLease, input: { callId: string; unitId: string }): BookReviewRetrieval;
  getBookReviewRead(projectId: string, taskId: string, readId: string): BookReviewRetrieval;
  listBookReviewEvents(projectId: string, taskId: string, query?: BookReviewPageQuery): { items: BookReviewEvent[]; total: number; nextOffset: number | null };
}
export type StoredBookReviewItem = ClosureInventoryItem;
