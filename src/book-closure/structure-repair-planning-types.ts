import type { StructureRevisionAuthority, StructureRevisionBasis, StructureRevisionManifest, StructureRevisionOutput } from '../narrative/structure-revision-types.js';
import type { StructureRevisionFrozenBasis } from '../narrative/structure-revision-persistence-types.js';
import type { FuturePlanPatch } from '../narrative/future-planning-types.js';
import type { BookRepairTargetCommitment, BookRepairTargetIdentity, BookRepairTargetSource } from './repair-target-types.js';
import type { BookSourceReviewImage } from './source-review-types.js';
import type { BookAggregateRepairPlanV3 } from './aggregate-review-types.js';
import type { ApprovedCreationDesign } from '../creation/types.js';

export type BookStructureRepairDocumentKind = 'source' | 'plan-node' | 'plan-link' | 'design' | 'target' | 'proposal' | 'verification';
export interface BookStructureRepairDocument { id: string; kind: BookStructureRepairDocumentKind; label: string; hash: string; codePoints: number }
export interface BookStructureRepairPage extends BookStructureRepairDocument { start: number; end: number; text: string }
/** Reconstructed only from admitted exact input pages; never accepted as a model claim. */
export interface BookStructureRepairRead { id: string; hash: string; start: number; end: number; textHash: string }
export type BookStructureRepairQuery = { kind: 'catalog'; offset: number; category?: BookStructureRepairDocumentKind }
  | { kind: 'document'; id: string; start: number };
export interface BookStructureRepairOutputWork { chapter: number; nodeId: string; outputHash: string; instruction: string; criteria: string[] }
export interface BookStructureRepairTargetDisposition {
  targetIndex: number; targetIdentity: BookRepairTargetIdentity;
  outputs: BookStructureRepairOutputWork[]; deletedSourceIds: string[]; summary: string;
}
export interface BookStructureRepairVerification { verificationId: string; documentHash: string; summary: string; supported: true }
export interface BookStructureRepairPlanningScope {
  version: 'book-repair-planning-scope-v2'; purpose: 'book-repair-plan'; taskId: string; runId: string; basisHash: string;
  finalResultId: string; finalResultHash: string; chapterCount: number; action: { kind: 'structure'; startChapter: number };
  targetSet: BookRepairTargetCommitment;
  source: { structureBasisHash: string; publicationId: string | null; restorationGeneration: number; nodeNamespace: string };
  phase: 'proposal' | 'targets' | 'verification' | 'finish';
  page: BookStructureRepairPage | null;
  catalog: { query: BookStructureRepairQuery; items: BookStructureRepairDocument[]; total: number; nextOffset: number | null } | null;
  targetIndex: number | null; verificationId: string | null;
  progress: { patches: number; outputs: number; deletedSources: number; readPages: number; assignedTargets: number; verified: number;
    targetOutputs: number; targetDeletedSources: number };
  previous: { resultHash: string; summary: string } | null;
  visual?: BookSourceReviewImage;
}
export interface BookStructureRepairPlanningInput { scopeId: string; scopeHash: string; scope: BookStructureRepairPlanningScope }
type SubmissionBase = { version: 'book-repair-planning-v2'; scopeId: string; scopeHash: string; summary: string };
export type BookStructureRepairPlanningSubmission = SubmissionBase & (
  | { action: 'read'; query: BookStructureRepairQuery }
  | { action: 'acknowledge' }
  | { action: 'operations'; patch: FuturePlanPatch; index?: number }
  | { action: 'map-output'; output: StructureRevisionOutput }
  | { action: 'truncate-outputs'; count: number }
  | { action: 'delete-source'; revisionId: string; deleted?: boolean }
  | { action: 'prepare' | 'amend' | 'finish' }
  | { action: 'assign-target'; outputs: BookStructureRepairOutputWork[]; deletedSourceIds: string[]; complete?: boolean }
  | { action: 'verify'; verificationId: string; documentHash: string; supported: boolean }
  | { action: 'unavailable'; reason: string }
);
/** Host-only complete result. The completion step stores its compact descriptor, not this document. */
export interface BookStructureRepairCheckpoint {
  version: 'book-structure-repair-checkpoint-v1'; basis: StructureRevisionFrozenBasis; basisHash: string; nodeNamespace: string;
  reads: BookStructureRepairRead[]; manifest: StructureRevisionManifest; targetSet: BookRepairTargetCommitment;
  targets: BookStructureRepairTargetDisposition[]; verifications: BookStructureRepairVerification[]; hash: string;
}
export interface BookRepairPlanningCompletionV2 {
  version: 'book-repair-planning-completion-v2'; taskId: string; runId: string; basisHash: string;
  finalResultId: string; finalResultHash: string; targetSet: BookRepairTargetCommitment;
  resultSetHash: string; workItemCount: number; checkpointHash: string; structureBasisHash: string; manifestHash: string; finalChapterCount: number;
}
export interface CompletedBookStructurePlan {
  plan: BookAggregateRepairPlanV3;
  design: ApprovedCreationDesign | null;
  descriptor: BookRepairPlanningCompletionV2; checkpoint: BookStructureRepairCheckpoint;
  basis: StructureRevisionBasis; authority: StructureRevisionAuthority; workSources: BookRepairTargetSource[];
}
export type BookStructureRepairPlanningCompletion = BookRepairPlanningCompletionV2;
