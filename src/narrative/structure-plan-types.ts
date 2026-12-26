import type { BillingObservationInput } from '../billing/types.js';
import type { ModelBudget, ModelRequestMetadata, ModelRequestOutcome, ModelUsageSummary } from '../core/model-usage.js';
import type { BookReviewActualWire, BookReviewRawOutput } from '../book-closure/transport-types.js';
import type { StructureRevisionFrozenBasis, StructureRevisionHostReadReceipt, StructureRevisionPublication, StructureRevisionWriterBinding } from './structure-revision-persistence-types.js';
import type { StructureRevisionBasis, StructureRevisionManifest, StructureRevisionOutput, StructureRevisionProposal } from './structure-revision-types.js';
import type { FuturePlanPatch } from './future-planning-types.js';

export const STRUCTURE_PLAN_LIMITS = Object.freeze({ inputCodePoints: 120000, inputBytes: 480000,
  outputCodePoints: 128000, outputBytes: 512000, bindingBytes: 2097152, deliveryBytes: 16384, maxWork: 10000,
  taskBytes: 8388608, pageCodePoints: 8000, catalogItems: 24, notesCodePoints: 4000 });
export const STRUCTURE_PLAN_TOOL = 'submit_structure_plan';
export interface CreateStructurePlan { requestId: string; instruction: string; startChapter?: number; connectionId: string; budget: ModelBudget }
export interface StructurePlanInput {
  version: 'structure-plan-input-v1' | 'structure-plan-input-v2'; requestId: string; instruction: string; minimumStartChapter: number;
  connectionId: string; budget: ModelBudget; basis: StructureRevisionFrozenBasis; basisHash: string; nodeNamespace: string;
}
export interface StructurePlanExpectation { fence: number; restorationGeneration: number }
export interface StructurePlanLease extends StructurePlanExpectation { projectId: string; taskId: string; token: string }
export type StructurePlanStatus = 'running' | 'paused' | 'ready' | 'writing' | 'completed' | 'cancelled' | 'unavailable';
export interface StructurePlanTask extends StructurePlanExpectation {
  id: string; projectId: string; input: StructurePlanInput; inputHash: string; status: StructurePlanStatus;
  reason: string | null; createdAt: number; updatedAt: number; current: boolean;
}
export type StructurePlanDocumentKind = 'source' | 'plan-node' | 'plan-link' | 'design' | 'proposal';
export type StructurePlanReadQuery = { kind: 'catalog'; offset: number; category?: StructurePlanDocumentKind; text?: string }
  | { kind: 'document'; id: string; start: number };
export interface StructurePlanPage { id: string; kind: StructurePlanDocumentKind; label: string; hash: string; start: number; end: number; total: number; text: string }
export interface StructurePlanCatalogPage { query: Extract<StructurePlanReadQuery, { kind: 'catalog' }>; total: number; nextOffset: number | null;
  items: { id: string; kind: StructurePlanDocumentKind; label: string; hash: string; codePoints: number }[] }
export interface StructurePlanWorkInput {
  version: 'structure-plan-work-input-v1' | 'structure-plan-work-input-v2'; instruction: string; basisHash: string; minimumStartChapter: number;
  sourceChapterCount: number; startChapter: number | null; nodeNamespace: string;
  page: StructurePlanPage | null; catalog: StructurePlanCatalogPage | null; notes: string;
  progress: { patches: number; outputs: number; deletedSources: number; readPages: number };
}
type SubmissionCommon = { version: 'structure-plan-submission-v1'; scopeHash: string; notes: string };
export type StructurePlanSubmission = SubmissionCommon & (
  | { action: 'scope'; startChapter: number }
  | { action: 'read'; query: StructurePlanReadQuery }
  | { action: 'operations'; patch: FuturePlanPatch; index?: number }
  | { action: 'map-output'; output: StructureRevisionOutput }
  | { action: 'truncate-outputs'; count: number }
  | { action: 'delete-source'; revisionId: string; deleted?: boolean }
  | { action: 'finish' }
  | { action: 'unavailable'; reason: string });
export interface StructurePlanCheckpoint {
  version: 'structure-plan-checkpoint-v1'; taskId: string; inputHash: string; status: 'prepared' | 'unavailable';
  proposal: StructureRevisionProposal | null; manifest: StructureRevisionManifest | null;
  reads: StructureRevisionHostReadReceipt[]; reason: string | null; hash: string;
}
export interface StructurePlanScope {
  version: 'structure-plan-scope-v1'; id: string; hash: string; projectId: string; taskId: string; inputHash: string;
  ordinal: number; previousWorkHash: string; phase: 'planning'; toolName: typeof STRUCTURE_PLAN_TOOL; input: StructurePlanWorkInput;
}
export interface StructurePlanWorkSpec { input: StructurePlanWorkInput }
export interface StructurePlanResult { version: 'structure-plan-result-v1'; id: string; hash: string; scopeId: string; scopeHash: string; requestId: string; submission: unknown; createdAt: number }
export interface StructurePlanWork { scope: StructurePlanScope; result: StructurePlanResult | null; workHash: string | null; createdAt: number }
export interface StructurePlanAdoptedWork extends StructurePlanWork { result: StructurePlanResult; workHash: string }
export interface StructurePlanWirePacket { version: 'structure-plan-wire-v1'; projectId: string; taskId: string; scopeId: string; scopeHash: string; inputHash: string; phase: 'planning'; toolName: typeof STRUCTURE_PLAN_TOOL; text: string }
export interface StructurePlanHeader { version: 'structure-plan-header-v1'; projectId: string; taskId: string; inputHash: string; basisHash: string; connectionId: string; budget: ModelBudget }
export interface StructurePlanRequestBinding {
  version: 'structure-plan-request-v1'; projectId: string; taskId: string; requestId: string; inputHash: string;
  scopeId: string; scopeHash: string; phase: 'planning'; toolName: typeof STRUCTURE_PLAN_TOOL;
  header: StructurePlanHeader; packet: StructurePlanWirePacket; packetHash: string;
  metadata: ModelRequestMetadata; ownerFence: number; restorationGeneration: number;
}
export interface StructurePlanDeliveryProof { protocol: 'openai-completions' | 'openai-responses'; requestHash: string; packetHash: string; role: 'user'; occurrences: 1; bindingHash: string }
export interface StructurePlanDelivery extends StructurePlanDeliveryProof { createdAt: number }
export interface StructurePlanRequest { id: string; projectId: string; taskId: string; binding: StructurePlanRequestBinding; delivery: StructurePlanDelivery | null; createdAt: number; outcome: ModelRequestOutcome | null; finishedAt: number | null }
export interface StructurePlanRequestTicket { projectId: string; taskId: string; requestId: string; token: string }
export interface StructurePlanReceivedOutput { id: string; projectId: string; requestId: string; binding: StructurePlanRequestBinding; raw: BookReviewRawOutput; hash: string; codePoints: number; bytes: number; createdAt: number }
export interface StructurePlanRecoverableResult { request: StructurePlanRequest; submission: unknown }
export interface StructurePlanProgress { completedWork: number; pendingScopeId: string | null; workHash: string; checkpoint: StructurePlanCheckpoint | null; usage: ModelUsageSummary }
export interface StructurePlanAdoption {
  version: 'structure-plan-adoption-v1'; projectId: string; taskId: string; inputHash: string; input: StructurePlanInput;
  finalWorkHash: string; checkpointHash: string; preparationId: string; manifestHash: string;
  writerJobId: string | null; publicationId: string | null; createdAt: number; hash: string;
}
export type StructurePlanActualWire = BookReviewActualWire;
export type StructurePlanRawOutput = BookReviewRawOutput;
export interface StructurePlanTransport { packet: StructurePlanWirePacket; recordDelivery(requestId: string, actual: StructurePlanActualWire): Promise<void>; receiveRaw(requestId: string, raw: StructurePlanRawOutput): Promise<void> }
/** Caller owns one synchronous transaction. Source/lease and paid accounting remain separate authorities. */
export interface StructurePlanHost {
  now(): number; generation(projectId: string): number; assertAvailable(projectId: string): void;
  capture(projectId: string): StructureRevisionBasis; isCurrent(projectId: string, input: StructurePlanInput): boolean;
  nextWork(task: StructurePlanTask, prior: readonly StructurePlanAdoptedWork[]): StructurePlanWorkSpec | null;
  validateSubmission(task: StructurePlanTask, scope: StructurePlanScope, value: unknown, prior: readonly StructurePlanAdoptedWork[]): unknown;
  checkpoint(task: StructurePlanTask, prior: readonly StructurePlanAdoptedWork[]): StructurePlanCheckpoint | null;
  handoff(task: StructurePlanTask, checkpoint: StructurePlanCheckpoint, origin: { taskId: string; inputHash: string; finalWorkHash: string; checkpointHash: string }):
    { preparationId: string; manifestHash: string; writer: StructureRevisionWriterBinding | null; publication: StructureRevisionPublication | null };
  stopWriter(projectId: string, jobId: string, cancel: boolean): void;
  writerState(projectId: string, jobId: string): { status: string; publication: StructureRevisionPublication | null };
  validateDelivery(binding: StructurePlanRequestBinding, capability: unknown): StructurePlanDeliveryProof;
  validateStoredDelivery(binding: StructurePlanRequestBinding, proof: StructurePlanDeliveryProof): void;
  reserveBilling(binding: StructurePlanRequestBinding, createdAt: number): void;
  validateBilling(binding: StructurePlanRequestBinding, outcome: ModelRequestOutcome | null): void;
  observeBilling(requestId: string, observation: BillingObservationInput, observedAt: number): boolean;
  settleBilling(requestId: string, outcome: ModelRequestOutcome, finishedAt: number): void;
  budgetUsage(projectId: string, taskId: string): ModelUsageSummary;
  requestReserved(requestId: string): void; outputRecorded(requestId: string): void;
  observationRecorded(requestId: string, inserted: boolean): void; requestSettled(requestId: string): void; accountingClosed(requestId: string): void;
}
