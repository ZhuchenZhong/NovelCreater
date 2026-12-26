import type { BillingObservationInput, BillingSnapshotV9 } from '../billing/types.js';
import type { ModelBudget, ModelRequestMetadata, ModelRequestOutcome, ModelUsageSummary } from '../core/model-usage.js';
import type { BookReviewRawOutput } from '../book-closure/transport-types.js';
import type { CreationMaterialUpdateCandidate, CreationMaterialUpdateInput } from './material-update-types.js';

export const MATERIAL_UPDATE_TASK_LIMITS = Object.freeze({
  inputCodePoints: 240000, inputBytes: 960000, outputCodePoints: 128000, outputBytes: 512000,
  bindingBytes: 2097152, deliveryBytes: 16384, maxWork: 10000,
});
export type MaterialUpdatePhase = 'intake' | 'direction' | 'foundation' | 'architecture' | 'review';
export type MaterialUpdateTaskStatus = 'queued' | 'running' | 'paused' | 'blocked' | 'stale' | 'cancelled' | 'ready' | 'activated';
export interface MaterialUpdatePolicy { version: 'material-update-policy-v1'; budget: ModelBudget }
export interface CreateMaterialUpdateTask {
  requestId: string; input: CreationMaterialUpdateInput; connectionId: string; budget: ModelBudget;
}
export interface MaterialUpdateTask {
  id: string; projectId: string; requestId: string; requestHash: string;
  input: CreationMaterialUpdateInput; policy: MaterialUpdatePolicy; policyHash: string; connectionId: string; initialConnectionId: string;
  status: MaterialUpdateTaskStatus; reason: string | null; fence: number; restorationGeneration: number;
  current: boolean; createdAt: number; updatedAt: number;
}
export interface MaterialUpdateLease { projectId: string; taskId: string; token: string; fence: number; restorationGeneration: number }
export interface MaterialUpdateExpectation { fence: number; restorationGeneration: number }
export interface MaterialUpdateWorkSpec { phase: MaterialUpdatePhase; toolName: string; input: unknown }
export interface MaterialUpdateScope extends MaterialUpdateWorkSpec {
  version: 'material-update-scope-v1'; id: string; hash: string; projectId: string; taskId: string;
  ordinal: number; inputHash: string; previousWorkHash: string;
}
/** Explicit host decision, never a model result or a source-read receipt. */
export interface MaterialUpdateControl {
  version: 'material-update-control-v1'; id: string; hash: string; projectId: string; taskId: string;
  ordinal: number; inputHash: string; previousWorkHash: string; requestId: string;
  kind: 'conflict-resolution'; value: unknown;
}
export interface MaterialUpdateResult {
  version: 'material-update-result-v1'; id: string; scopeId: string; scopeHash: string; requestId: string;
  submission: unknown; hash: string; createdAt: number;
}
export type MaterialUpdateWork =
  | { kind: 'model'; scope: MaterialUpdateScope; result: MaterialUpdateResult | null; workHash: string | null; createdAt: number }
  | { kind: 'control'; scope: MaterialUpdateControl; result: null; workHash: string; createdAt: number };
export type MaterialUpdateAdoptedWork =
  | { kind: 'model'; scope: MaterialUpdateScope; result: MaterialUpdateResult; workHash: string; createdAt: number }
  | Extract<MaterialUpdateWork, { kind: 'control' }>;
export interface MaterialUpdateWirePacket {
  version: 'material-update-wire-v1'; projectId: string; taskId: string; scopeId: string; scopeHash: string;
  inputHash: string; phase: MaterialUpdatePhase; toolName: string; text: string;
}
/** packet contains the entire scope exactly once; no second full input copy. */
export interface MaterialUpdateRequestBinding {
  version: 'material-update-request-v1'; projectId: string; taskId: string; requestId: string;
  scopeId: string; scopeHash: string; inputHash: string; phase: MaterialUpdatePhase; toolName: string;
  packet: MaterialUpdateWirePacket; packetHash: string; policy: MaterialUpdatePolicy; policyHash: string;
  metadata: ModelRequestMetadata; ownerFence: number; restorationGeneration: number;
}
export interface MaterialUpdateDeliveryProof {
  protocol: 'openai-completions' | 'openai-responses'; requestHash: string; packetHash: string;
  role: 'user'; occurrences: 1; bindingHash: string;
  /** Exact optional visual proof, checked by the host's branded capability. */
  visual?: unknown;
}
export interface MaterialUpdateDelivery extends MaterialUpdateDeliveryProof { createdAt: number }
export interface MaterialUpdateRequest {
  id: string; projectId: string; taskId: string; binding: MaterialUpdateRequestBinding;
  delivery: MaterialUpdateDelivery | null; createdAt: number; outcome: ModelRequestOutcome | null; finishedAt: number | null;
}
/** Local-only capability: restoration never recreates its token. */
export interface MaterialUpdateRequestTicket { projectId: string; taskId: string; requestId: string; token: string }
export interface MaterialUpdateReceivedOutput {
  id: string; projectId: string; requestId: string; binding: MaterialUpdateRequestBinding;
  raw: BookReviewRawOutput; hash: string; codePoints: number; bytes: number; createdAt: number;
}
export interface MaterialUpdateRecoverableResult { request: MaterialUpdateRequest; submission: unknown }
export interface MaterialUpdateProgress {
  completedWork: number; pendingScopeId: string | null; workHash: string;
  candidate: CreationMaterialUpdateCandidate | null; usage: ModelUsageSummary;
}
export interface MaterialUpdatePageQuery { offset?: number; limit?: number }
export interface MaterialUpdatePage<T> { items: T[]; total: number; nextOffset: number | null }

/** All mutation methods run inside the caller's single Store transaction. */
export interface MaterialUpdateTaskHost {
  now(): number; generation(projectId: string): number; projectTitle(projectId: string): string;
  assertAvailable(projectId: string): void;
  /** Reopen exact immutable parent/materials, including during archive replay. */
  validateInput(input: CreationMaterialUpdateInput): void;
  inputCurrent(input: CreationMaterialUpdateInput): boolean;
  /** Pure compilation only: no request, persistence, or future-page replay. */
  nextWork(task: MaterialUpdateTask, prior: readonly MaterialUpdateAdoptedWork[]): MaterialUpdateWorkSpec | null;
  validateSubmission(task: MaterialUpdateTask, scope: MaterialUpdateScope, value: unknown,
    prior: readonly MaterialUpdateAdoptedWork[]): unknown;
  candidate(task: MaterialUpdateTask, prior: readonly MaterialUpdateAdoptedWork[]): CreationMaterialUpdateCandidate | null;
  validateControl?(task: MaterialUpdateTask, prior: readonly MaterialUpdateAdoptedWork[], value: unknown): void;
  /** Accept only the runtime's branded delivery capability, never a DTO. */
  validateDelivery(binding: MaterialUpdateRequestBinding, capability: unknown): MaterialUpdateDeliveryProof;
  /** Strict replay of the durable proof, including expected image identity. */
  validateStoredDelivery(binding: MaterialUpdateRequestBinding, proof: MaterialUpdateDeliveryProof): void;
  reserveBilling(snapshot: BillingSnapshotV9): void;
  observeBilling(requestId: string, observation: BillingObservationInput, observedAt: number): boolean;
  settleBilling(requestId: string, outcome: ModelRequestOutcome, finishedAt: number): void;
  validateBilling(binding: MaterialUpdateRequestBinding, outcome: ModelRequestOutcome | null): void;
  /** Includes independent orphan bills left by an older archive restore. */
  budgetUsage(projectId: string, taskId: string): ModelUsageSummary;
  requestReserved(requestId: string): void; outputRecorded(requestId: string): void;
  observationRecorded(requestId: string, inserted: boolean): void;
  requestSettled(requestId: string): void; accountingClosed(requestId: string): void;
}
