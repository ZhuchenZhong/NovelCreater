import type { BookSourceReviewImage } from '../book-closure/source-review-types.js';
import type { FuturePlanPatch } from '../narrative/future-planning-types.js';
import type { MaterialPlanChapterDisposition, SealedMaterialPlanPrivateDraft } from './material-plan-operation-group.js';
import type { MaterialUpdatePlanRequest } from './material-update-plan.js';
import type { StructureRevisionManifest, StructureRevisionOutput } from '../narrative/structure-revision-types.js';
import type { StructureRevisionFrozenBasis } from '../narrative/structure-revision-persistence-types.js';

export type MaterialPlanDocumentCategory = 'design' | 'material' | 'plan-node' | 'plan-link' | 'memory' | 'assertion' | 'network' | 'manuscript' | 'target' | 'draft-chapter' | 'proposal' | 'deletion-verification';
export interface MaterialPlanDocument {
  id: string; category: MaterialPlanDocumentCategory; label: string; hash: string; text: string;
  value: unknown; visual?: BookSourceReviewImage;
}
export type MaterialPlanReadQuery = { kind: 'catalog'; offset: number; category?: MaterialPlanDocumentCategory; text?: string }
  | { kind: 'document'; id: string; start: number };
export interface MaterialPlanDocumentPage {
  id: string; category: MaterialPlanDocumentCategory; label: string; hash: string;
  start: number; end: number; total: number; text: string;
}
export interface MaterialPlanCatalogPage {
  query: Extract<MaterialPlanReadQuery, { kind: 'catalog' }>; total: number; nextOffset: number | null;
  items: { id: string; category: MaterialPlanDocumentCategory; label: string; hash: string; codePoints: number }[];
}
export interface MaterialPlanTargetDisposition {
  targetHash: string; scopeEffect: 'future-only' | 'rewrite-required' | 'unavailable'; chapters: number[]; rationale: string;
}
type Common = { version: 'material-application-plan-submission-v1'; scopeHash: string; notes: string };
export type MaterialApplicationPlanSubmissionV1 = Common & (
  | { action: 'acknowledge' | 'prepare' | 'finish' }
  | { action: 'read'; query: MaterialPlanReadQuery }
  | { action: 'operations'; patch: FuturePlanPatch }
  | { action: 'cover'; item: MaterialPlanChapterDisposition }
  | { action: 'target'; item: MaterialPlanTargetDisposition }
  | { action: 'unavailable'; reason: string });
export interface MaterialApplicationPlanInputV1 {
  version: 'material-application-plan-input-v1'; applicationHash: string; evidenceHash: string;
  request: MaterialUpdatePlanRequest; stage: 'sources' | 'edit' | 'coverage' | 'targets' | 'finish';
  progress: { operations: number; affected: number; covered: number; targets: number; addressed: number; proposalHash: string | null };
  notes: string; required: { id: string; hash: string; purpose: 'source' | 'chapter' | 'target'; chapter?: number } | null;
  page: MaterialPlanDocumentPage | null; catalog: MaterialPlanCatalogPage | null; visual?: BookSourceReviewImage;
}
export interface MaterialApplicationPlanCheckpointV1 {
  version: 'material-application-plan-checkpoint-v1'; applicationHash: string; evidenceHash: string;
  status: 'prepared' | 'unavailable'; draft: SealedMaterialPlanPrivateDraft | null;
  targets: MaterialPlanTargetDisposition[]; reason: string | null; hash: string;
}

/** Complete original catalog documents reconstructed from paid adopted pages.
 * These are neither host page receipts nor model-supplied read attestations. */
export interface MaterialPlanStructureRead { id: string; hash: string }
export interface MaterialPlanStructureCheckpoint {
  basis: StructureRevisionFrozenBasis; basisHash: string; nodeNamespace: string;
  reads: MaterialPlanStructureRead[]; manifest: StructureRevisionManifest;
}
export interface MaterialPlanOutputTarget { chapter: number; nodeId: string; outputHash: string }
export interface MaterialPlanTargetDispositionV2 extends Omit<MaterialPlanTargetDisposition, 'scopeEffect'> {
  scopeEffect: MaterialPlanTargetDisposition['scopeEffect'] | 'deleted-source';
  outputs: MaterialPlanOutputTarget[]; deletedSourceIds: string[];
}
export interface MaterialPlanDeletionVerification {
  verificationId: string; documentHash: string; status: 'supported' | 'unavailable'; rationale: string;
}
export interface MaterialApplicationPlanInputV2 extends Omit<MaterialApplicationPlanInputV1, 'version' | 'stage' | 'progress' | 'required'> {
  version: 'material-application-plan-input-v2';
  stage: MaterialApplicationPlanInputV1['stage'] | 'deletion-sources' | 'deletion-verification';
  progress: MaterialApplicationPlanInputV1['progress'] & { outputs: number; deleted: number; verified: number; verifications: number };
  required: { id: string; hash: string; purpose: 'source' | 'chapter' | 'target' | 'verification'; chapter?: number; verificationId?: string } | null;
  structure: { startChapter: number; originalChapterCount: number; manifestHash: string | null; finalChapterCount: number | null } | null;
}
export interface MaterialApplicationPlanInputV3 extends Omit<MaterialApplicationPlanInputV2, 'version' | 'page'> {
  version: 'material-application-plan-input-v3'; pages: MaterialPlanDocumentPage[];
}
type CommonV2 = { version: 'material-application-plan-submission-v2'; scopeHash: string; notes: string };
export type MaterialApplicationPlanSubmissionV2 = CommonV2 & (
  | { action: 'acknowledge' | 'prepare' | 'finish' | 'amend' }
  | { action: 'read'; query: MaterialPlanReadQuery }
  | { action: 'operations'; patch: FuturePlanPatch; index?: number }
  | { action: 'map-output'; output: StructureRevisionOutput }
  | { action: 'truncate-outputs'; count: number }
  | { action: 'delete-source'; candidateId: string; deleted?: boolean }
  | { action: 'cover'; item: MaterialPlanChapterDisposition }
  | { action: 'target'; item: MaterialPlanTargetDispositionV2 }
  | { action: 'verify-deletion'; item: MaterialPlanDeletionVerification }
  | { action: 'unavailable'; reason: string });
export interface MaterialApplicationPlanCheckpointV2 extends Omit<MaterialApplicationPlanCheckpointV1, 'version' | 'targets'> {
  version: 'material-application-plan-checkpoint-v2'; targets: MaterialPlanTargetDispositionV2[];
  structure: MaterialPlanStructureCheckpoint | null; deletionVerifications: MaterialPlanDeletionVerification[];
}
export type MaterialApplicationPlanInput = MaterialApplicationPlanInputV1 | MaterialApplicationPlanInputV2 | MaterialApplicationPlanInputV3;
export type MaterialApplicationPlanSubmission = MaterialApplicationPlanSubmissionV1 | MaterialApplicationPlanSubmissionV2;
export type MaterialApplicationPlanCheckpoint = MaterialApplicationPlanCheckpointV1 | MaterialApplicationPlanCheckpointV2;
