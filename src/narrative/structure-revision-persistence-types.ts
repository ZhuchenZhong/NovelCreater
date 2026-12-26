import type { CanonSnapshot, Project } from '../core/types.js';
import type { ModelBudget } from '../core/model-usage.js';
import type { NarrativePlan } from './types.js';
import type { StructureRevisionBasis, StructureRevisionManifest } from './structure-revision-types.js';
import type { UpdatedCreationDesignRef } from '../creation/types.js';

export const STRUCTURE_PREPARATION_MAX_BYTES = 4 * 1024 * 1024;
export const STRUCTURE_READ_MAX_CODE_POINTS = 8000;
export const STRUCTURE_READ_MAX_RECEIPTS = 8192;
export interface StructureRevisionDocument {
  id: string; kind: 'source' | 'plan-node' | 'plan-link'; label: string; hash: string; codePoints: number;
}
export interface StructureRevisionHostReadQuery { documentId: string; offset: number; limit: number }
export interface StructureRevisionHostReadReceipt {
  ordinal: number; query: StructureRevisionHostReadQuery; documentHash: string;
  start: number; end: number; resultHash: string;
}
export interface StructureRevisionHostRead {
  authority: 'host-editor-v1'; modelDelivery: false; preparationId: string;
  receipt: StructureRevisionHostReadReceipt; document: StructureRevisionDocument; text: string;
  nextOffset: number | null;
}
export interface StructureRevisionFrozenBasis extends Omit<StructureRevisionBasis, 'plan'> {
  planRef: { id: string; revision: number; hash: string };
}
export interface StructureRevisionPreparation {
  version: 'structure-revision-preparation-v1' | 'structure-revision-preparation-v2' | 'structure-revision-preparation-v3' | 'structure-revision-preparation-v4' | 'structure-revision-preparation-v5'; authority: 'host-editor-v1'; id: string; projectId: string;
  instruction: string; startChapter: number; basis: StructureRevisionFrozenBasis; basisHash: string;
  nodeNamespace: string; reads: StructureRevisionHostReadReceipt[]; manifest: StructureRevisionManifest | null;
  planningOrigin?: StructureRevisionPlanningOrigin;
  materialOrigin?: StructureRevisionMaterialOrigin;
  materialReads?: { id: string; hash: string }[];
  targetDesignRef?: UpdatedCreationDesignRef;
  completionOrigin?: StructureRevisionCompletionOrigin;
  completionReads?: import('../book-closure/structure-repair-planning-types.js').BookStructureRepairRead[];
}
export interface StructureRevisionCompletionOrigin {
  completionTaskId: string; reviewStepId: string; reviewStepHash: string; settingsHash: string;
  reviewTaskId: string; runId: string; finalResultId: string; finalResultHash: string;
  planningHash: string; checkpointHash: string;
}
export interface StructureRevisionCompletionPreparationInput {
  preparationId: string; projectId: string; instruction: string;
  basis: StructureRevisionFrozenBasis; basisHash: string; nodeNamespace: string;
  completionReads: import('../book-closure/structure-repair-planning-types.js').BookStructureRepairRead[];
  manifest: StructureRevisionManifest; completionOrigin: StructureRevisionCompletionOrigin;
}
export interface StructureRevisionPlanningOrigin { taskId: string; inputHash: string; finalWorkHash: string; checkpointHash: string }
export interface StructureRevisionMaterialOrigin {
  applicationId: string; parentTaskId: string; headerHash: string; applicationHash: string;
  evidenceHash: string; checkpointHash: string; workHash: string; draftHash: string;
}
export interface StructureRevisionMaterialPreparationInput {
  preparationId: string; projectId: string; instruction: string;
  basis: StructureRevisionFrozenBasis; basisHash: string; nodeNamespace: string;
  materialReads: { id: string; hash: string }[]; manifest: StructureRevisionManifest;
  targetDesignRef: UpdatedCreationDesignRef; materialOrigin: StructureRevisionMaterialOrigin;
}
export interface StructureRevisionPreparationSummary {
  id: string; projectId: string; authority: 'host-editor-v1'; modelDelivery: false;
  status: 'open' | 'sealed' | 'published' | 'cancelled'; instruction: string; startChapter: number;
  basisHash: string; sourceChapterCount: number; sourceCanonRevision: number; readCount: number;
  manifestHash: string | null; finalChapterCount: number | null; generation: number;
}
export interface StructureRevisionPublicationV1 {
  version: 'structure-revision-publication-v1'; authority: 'host-editor-v1'; id: string; projectId: string;
  preparationId: string; sequence: number; previousPublicationId: string | null; basisHash: string;
  manifestHash: string; startChapter: number; chapterCount: number; canonRevision: number;
  planRef: { id: string; revision: number; hash: string }; createdAt: number; hash: string;
}
export interface StructureRevisionWriterBinding {
  jobId: string; projectId: string; preparationId: string; manifestHash: string;
  initialPlanRef: { id: string; revision: number; hash: string }; createdAt: number;
}
export interface StructureRevisionWriter {
  binding: StructureRevisionWriterBinding; preparation: StructureRevisionPreparation; manifest: StructureRevisionManifest;
}
export interface StructureRevisionWriterOptions { connectionId?: string; budget?: ModelBudget }
export interface StructureRevisionWriterInput {
  preparationId: string; manifestHash: string; instruction: string; basis: StructureRevisionBasis;
  startChapter: number; prefixCanonRevision: number; outputCount: number; draft: Pick<NarrativePlan, 'nodes' | 'links'>;
  targetDesignRef?: UpdatedCreationDesignRef;
}
export interface StructureRevisionPublicationV2 extends Omit<StructureRevisionPublicationV1, 'version'> {
  version: 'structure-revision-publication-v2'; writerJobId: string;
  initialPlanRef: StructureRevisionWriterBinding['initialPlanRef'];
  outputs: { chapter: number; candidateId: string; canonRevision: number; textHash: string }[];
}
export type StructureRevisionPublication = StructureRevisionPublicationV1 | StructureRevisionPublicationV2;
/** Store-owned callbacks only. Every method runs synchronously inside the
 * caller's transaction. Host delivery is never proof of model delivery. */
export interface StructureRevisionPersistenceHost {
  now(): number; generation(projectId: string): number; assertAvailable(projectId: string): void;
  project(projectId: string): Project; activePlan(projectId: string): NarrativePlan | null;
  publishPlan(projectId: string, source: NarrativePlan, draft: Pick<NarrativePlan, 'nodes' | 'links'>, startChapter: number,
    prefixCanonRevision: number, ref: { preparationId: string; manifestHash: string }, targetDesignRef?: UpdatedCreationDesignRef): NarrativePlan;
  rebuildMemory(projectId: string, canon: CanonSnapshot): void;
  createWriter(projectId: string, input: StructureRevisionWriterInput, options: StructureRevisionWriterOptions): { jobId: string; plan: NarrativePlan };
}
