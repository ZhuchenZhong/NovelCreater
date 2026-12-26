import type { Candidate, Lease } from '../core/types.js';
import type { ModelRequestMetadata } from '../core/model-usage.js';
import type { BookRepairWorkInput, BookRepairWorkStage, BookRepairWorkSubmission, BookRepairVerifyRetryExpectation } from './repair-work-types.js';
export type { BookRepairVerifyRetryExpectation } from './repair-work-types.js';
import type { BookRepairWorkActualWire, BookRepairWorkRawOutput } from './repair-work-transport-types.js';
import type { StoredBookRepairWorkPass, StoredBookRepairWorkResult, BookRepairWorkProgress } from './repair-work-persistence.js';
import type { BookRepairWorkRecoverableResult } from './repair-work-execution-persistence.js';

export interface StartBookRepairWork {
  stage: BookRepairWorkStage; initialText?: string; contextId?: string;
}
/** Trusted writing host only. A provider can submit a page result, never choose
 * a parent, a job, a target catalog or the candidate's adoption authority. */
export interface BookRepairWorkStoreApi {
  startBookRepairWork(lease: Lease, input: StartBookRepairWork): StoredBookRepairWorkPass;
  /** Adopt exact paid structure prose into unfinished apply scratch, never a
   * candidate which could bypass material requirements or consume a revision. */
  adoptStructureDraftRepair(lease: Lease, scopeId: string): StoredBookRepairWorkPass;
  recoverStructureDraftRepair(lease: Lease): StoredBookRepairWorkPass | null;
  retryBookRepairVerification(lease: Lease, expected: BookRepairVerifyRetryExpectation): StoredBookRepairWorkPass;
  getLatestBookRepairWork(projectId: string, jobId: string, chapter: number, stage?: BookRepairWorkStage): StoredBookRepairWorkPass | null;
  prepareNextBookRepairWork(lease: Lease, passId: string): BookRepairWorkInput | null;
  getBookRepairWorkProgress(projectId: string, passId: string): BookRepairWorkProgress;
  saveBookRepairWork(lease: Lease, requestId: string, submission: BookRepairWorkSubmission): StoredBookRepairWorkResult;
  getBookRepairWorkRecoverableResult(lease: Lease, scopeId: string): BookRepairWorkRecoverableResult | null;
  adoptRecoveredBookRepairWork(lease: Lease, scopeId: string, requestId: string): StoredBookRepairWorkResult;
  materializeBookRepairWork(lease: Lease, passId: string): Candidate;
  beginBookRepairWorkRequest(lease: Lease, input: { scopeId: string; metadata: ModelRequestMetadata }): { id: string };
  recordBookRepairWorkDelivery(lease: Lease, requestId: string, wire: BookRepairWorkActualWire): void;
  recordBookRepairWorkRaw(lease: Lease, requestId: string, raw: BookRepairWorkRawOutput): void;
  closeBookRepairWorkOutput(lease: Lease, requestId: string): void;
}
