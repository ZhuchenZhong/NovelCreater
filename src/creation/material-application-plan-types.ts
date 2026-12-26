import type { BillingObservationInput } from '../billing/types.js';
import type { ModelRequestMetadata, ModelRequestOutcome, ModelUsageSummary } from '../core/model-usage.js';
import type { BookReviewActualWire, BookReviewRawOutput } from '../book-closure/transport-types.js';
import type { MaterialApplication, MaterialApplicationHeader } from './material-application-types.js';
import type { MaterialUpdatePolicy } from './material-update-task-types.js';

export const MATERIAL_APPLICATION_PLAN_LIMITS = Object.freeze({ inputCodePoints: 120000, inputBytes: 480000,
  outputCodePoints: 128000, outputBytes: 512000, bindingBytes: 2097152, deliveryBytes: 16384, maxWork: 10000 });
/** Immutable input-v3 recipe; changing these limits requires a new recipe. */
export const MATERIAL_APPLICATION_PLAN_BATCH_LIMITS = Object.freeze({ maxPages: 64, bodyCodePoints: 8000 });
export const MATERIAL_APPLICATION_PLAN_TOOL = 'submit_material_application_plan';
export interface MaterialApplicationPlanLease { projectId: string; applicationId: string; token: string; fence: number; restorationGeneration: number }
export interface MaterialApplicationPlanExpectation { fence: number; restorationGeneration: number }
export interface MaterialApplicationPlanWorkSpec { input: unknown }
export interface MaterialApplicationPlanScope {
  version: 'material-application-plan-scope-v1'; id: string; hash: string; projectId: string; applicationId: string; taskId: string;
  applicationHash: string; evidenceHash: string; inputHash: string; ordinal: number; previousWorkHash: string;
  phase: 'planning'; toolName: typeof MATERIAL_APPLICATION_PLAN_TOOL; input: unknown;
}
export interface MaterialApplicationPlanResult {
  version: 'material-application-plan-result-v1'; id: string; hash: string; scopeId: string; scopeHash: string;
  requestId: string; submission: unknown; createdAt: number;
}
export interface MaterialApplicationPlanWork { scope: MaterialApplicationPlanScope; result: MaterialApplicationPlanResult | null; workHash: string | null; createdAt: number }
export interface MaterialApplicationPlanAdoptedWork extends MaterialApplicationPlanWork { result: MaterialApplicationPlanResult; workHash: string }
export interface MaterialApplicationPlanWirePacket {
  version: 'material-application-plan-wire-v1'; projectId: string; applicationId: string; taskId: string;
  scopeId: string; scopeHash: string; inputHash: string; phase: 'planning'; toolName: typeof MATERIAL_APPLICATION_PLAN_TOOL; text: string;
}
export interface MaterialApplicationPlanRequestBinding {
  version: 'material-application-plan-request-v1'; projectId: string; applicationId: string; taskId: string; requestId: string;
  applicationHash: string; evidenceHash: string; inputHash: string; scopeId: string; scopeHash: string;
  phase: 'planning'; toolName: typeof MATERIAL_APPLICATION_PLAN_TOOL; header: MaterialApplicationHeader;
  packet: MaterialApplicationPlanWirePacket; packetHash: string; policy: MaterialUpdatePolicy; policyHash: string;
  metadata: ModelRequestMetadata; ownerFence: number; restorationGeneration: number;
}
export interface MaterialApplicationPlanDeliveryProof {
  protocol: 'openai-completions' | 'openai-responses'; requestHash: string; packetHash: string;
  role: 'user'; occurrences: 1; bindingHash: string; visual?: unknown;
}
export interface MaterialApplicationPlanDelivery extends MaterialApplicationPlanDeliveryProof { createdAt: number }
export interface MaterialApplicationPlanRequest {
  id: string; projectId: string; applicationId: string; binding: MaterialApplicationPlanRequestBinding;
  delivery: MaterialApplicationPlanDelivery | null; createdAt: number; outcome: ModelRequestOutcome | null; finishedAt: number | null;
}
export interface MaterialApplicationPlanRequestTicket { projectId: string; applicationId: string; requestId: string; token: string }
export interface MaterialApplicationPlanReceivedOutput {
  id: string; projectId: string; requestId: string; binding: MaterialApplicationPlanRequestBinding;
  raw: BookReviewRawOutput; hash: string; codePoints: number; bytes: number; createdAt: number;
}
export interface MaterialApplicationPlanRecoverableResult { request: MaterialApplicationPlanRequest; submission: unknown }
export interface MaterialApplicationPlanProgress {
  completedWork: number; pendingScopeId: string | null; workHash: string; checkpoint: unknown | null; usage: ModelUsageSummary;
}
export type MaterialApplicationPlanActualWire = BookReviewActualWire;
export type MaterialApplicationPlanRawOutput = BookReviewRawOutput;
export interface MaterialApplicationPlanTransport {
  packet: MaterialApplicationPlanWirePacket;
  recordDelivery(requestId: string, actual: MaterialApplicationPlanActualWire): Promise<void>;
  receiveRaw(requestId: string, raw: MaterialApplicationPlanRawOutput): Promise<void>;
}
/** Caller owns the transaction. Historical source/evidence replay must not use
 * current-head permission, and any memoization ends with that Store call. */
export interface MaterialApplicationPlanHost {
  now(): number; generation(projectId: string): number; assertAvailable(projectId: string): void;
  application(projectId: string, applicationId: string): MaterialApplication;
  nextWork(application: MaterialApplication, prior: readonly MaterialApplicationPlanAdoptedWork[]): MaterialApplicationPlanWorkSpec | null;
  validateSubmission(application: MaterialApplication, scope: MaterialApplicationPlanScope, value: unknown,
    prior: readonly MaterialApplicationPlanAdoptedWork[]): unknown;
  checkpoint(application: MaterialApplication, prior: readonly MaterialApplicationPlanAdoptedWork[]): unknown | null;
  validateDelivery(binding: MaterialApplicationPlanRequestBinding, capability: unknown): MaterialApplicationPlanDeliveryProof;
  validateStoredDelivery(binding: MaterialApplicationPlanRequestBinding, proof: MaterialApplicationPlanDeliveryProof): void;
  reserveBilling(binding: MaterialApplicationPlanRequestBinding, createdAt: number): void;
  validateBilling(binding: MaterialApplicationPlanRequestBinding, outcome: ModelRequestOutcome | null): void;
  observeBilling(requestId: string, observation: BillingObservationInput, observedAt: number): boolean;
  settleBilling(requestId: string, outcome: ModelRequestOutcome, finishedAt: number): void;
  budgetUsage(projectId: string, parentTaskId: string): ModelUsageSummary;
  requestReserved(requestId: string): void; outputRecorded(requestId: string): void;
  observationRecorded(requestId: string, inserted: boolean): void;
  requestSettled(requestId: string): void; accountingClosed(requestId: string): void;
}
