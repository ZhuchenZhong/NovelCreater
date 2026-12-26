import type { ModelRequestOutcome, ModelUsage } from '../core/model-usage.js';
import type { ImagePriceLine, ImageUsageEvidence } from '../agent/image-provider.js';
import type { ImageTarget } from '../images/types.js';

export type BillingSource = 'custom-api' | 'openrouter' | 'chatgpt' | 'copilot' | 'legacy';
export type BillingMode = 'api' | 'subscription' | 'unknown';
export type BillingOperation = 'organize' | 'design' | 'plan' | 'replan' | 'draft' | 'review' | 'revise' | 'book-intent';
export type BillingJson = null | boolean | number | string | BillingJson[] | { [key: string]: BillingJson };
export interface PriceSnapshot {
  source: 'openrouter-models'; modelId: string; fetchedAt: number;
  /** Bounded original quote. Unsupported conditions never silently become a complete estimate. */
  pricing: { [key: string]: BillingJson };
}
/** Trusted host metadata, detached from mutable/deletable connection settings. */
export interface BillingContext {
  source: BillingSource; mode: BillingMode; displayName: string; revision: number | null;
  activity?: { operation: BillingOperation; creationStage?: 'direction' | 'foundation' | 'architecture' | 'review'; checkKind?: 'continuity' | 'state' | 'style' };
  pricing?: PriceSnapshot;
}
/** Image endpoint quotes have different billable units from text catalog rates. */
export interface ImagePriceSnapshot {
  source: 'openrouter-image-endpoints'; modelId: string; fetchedAt: number;
  providerTag: string; providerName: string; pricing: ImagePriceLine[];
}
export interface BillingContextV2 extends Omit<BillingContext, 'pricing'> {
  pricing?: PriceSnapshot | ImagePriceSnapshot;
}
export interface BillingObservationInput {
  source: 'response-header' | 'response-usage' | 'generation';
  generationId?: string; actualModel?: string; upstreamProvider?: string;
  cost?: { currency: 'USD'; amount: string };
  /** Missing/invalid money is distinct from a provider-reported zero. */
  costError?: 'not-reported' | 'invalid';
  usage?: ModelUsage; cachedWriteTokens?: number;
}
export interface ImageBillingObservationInput extends ImageUsageEvidence { cachedWriteTokens?: never }
export type BillingObservationInputV2 = BillingObservationInput | ImageBillingObservationInput;
export type BillingObservation = BillingObservationInputV2 & {
  id: string; requestId: string; projectId: string; observedAt: number;
};
export interface BillingSnapshotV1 {
  version: 'billing-request-v1'; id: string; projectId: string; projectTitle: string; jobId: string;
  connectionId: string; modelId: string; protocol: 'openai-completions' | 'openai-responses' | 'copilot-sdk';
  chapter: number; candidateId: string | null; phase: 'draft' | 'check' | 'revise' | 'intent'; createdAt: number;
  billing: BillingContext;
}
export type ImageBillingStage = 'brief' | 'generate' | 'review';
export interface ImageBillingSubject {
  kind: 'image-task'; taskId: string; attemptId: string; stage: ImageBillingStage; target: ImageTarget;
}
export interface BillingSnapshotV2 {
  version: 'billing-request-v2'; id: string; projectId: string; projectTitle: string;
  subject: ImageBillingSubject; connectionId: string; modelId: string;
  protocol: BillingSnapshotV1['protocol'] | 'openrouter-images' | 'openai-images'; createdAt: number;
  billing: BillingContextV2;
}
export interface BookReviewLeafBillingSubject {
  materialApplication?: MaterialApplicationBilling;
  kind: 'book-review'; taskId: string; attemptId: string; stage: 'leaf'; basisHash: string; unitId: string; unitHash: string; bindingHash: string; policyHash: string;
}
export interface BillingSnapshotV3 {
  version: 'billing-request-v3'; id: string; projectId: string; projectTitle: string;
  subject: BookReviewLeafBillingSubject; connectionId: string; modelId: string;
  protocol: BillingSnapshotV1['protocol']; createdAt: number; billing: BillingContext;
}
export interface BookReviewModelBillingSubject {
  materialApplication?: MaterialApplicationBilling;
  kind: 'book-review'; taskId: string; attemptId: string; stage: 'issue-review' | 'synthesis'; basisHash: string;
  runId: string; scopeId: string; scopeHash: string; bindingHash: string; policyHash: string;
}
export interface BookAggregateReviewBillingSubject extends Omit<BookReviewModelBillingSubject, 'stage'> {
  stage: 'synthesis' | 'final-review'; scopePurpose: 'book-reduce' | 'book-reconcile' | 'book-final';
}
export interface BookRepairPlanningBillingSubject extends Omit<BookReviewModelBillingSubject, 'stage'> {
  stage: 'synthesis'; scopePurpose: 'book-repair-plan';
}
/** Retained accounting ownership; it never grants result adoption authority. */
export interface MaterialApplicationBilling {
  version: 'material-application-billing-v1'; applicationId: string; taskId: string;
  applicationHash: string; sourceBasisHash: string; parentPolicyHash: string;
}
export type BookReviewBillingSubject = BookReviewLeafBillingSubject | BookReviewModelBillingSubject | BookAggregateReviewBillingSubject | BookRepairPlanningBillingSubject;
export interface BillingSnapshotV4 {
  version: 'billing-request-v4'; id: string; projectId: string; projectTitle: string;
  subject: BookReviewModelBillingSubject; connectionId: string; modelId: string;
  protocol: BillingSnapshotV1['protocol']; createdAt: number; billing: BillingContext;
}
export interface BillingSnapshotV5 extends Omit<BillingSnapshotV4, 'version' | 'subject'> {
  version: 'billing-request-v5'; subject: BookAggregateReviewBillingSubject;
}
export interface BillingSnapshotV6 extends Omit<BillingSnapshotV4, 'version' | 'subject'> {
  version: 'billing-request-v6'; subject: BookRepairPlanningBillingSubject;
}
export interface BillingSnapshotV7 extends Omit<BillingSnapshotV1, 'version'> {
  version: 'billing-request-v7';
  repair: { stage: 'apply' | 'verify'; scopeId: string; scopeHash: string; bindingHash: string };
}
/** Explicit verification retry. Portable even when its execution rows are gone. */
export interface BillingSnapshotV8 extends Omit<BillingSnapshotV1, 'version'> {
  version: 'billing-request-v8';
  repair: { stage: 'verify'; scopeId: string; scopeHash: string; bindingHash: string;
    retry: { attempt: 1 | 2; previousPassId: string; previousPassHash: string; previousResultSetHash: string } };
}
export type CreationUpdateBillingStage = 'intake' | 'direction' | 'foundation' | 'architecture' | 'review';
/** Immutable host ownership of one material-update call; no execution-result authority. */
export interface CreationUpdateBillingSubject {
  kind: 'creation-update'; taskId: string; scopeId: string; scopeHash: string; bindingHash: string;
  stage: CreationUpdateBillingStage; basisHash: string;
}
export interface BillingSnapshotV9 extends Omit<BillingSnapshotV3, 'version' | 'subject'> {
  version: 'billing-request-v9'; subject: CreationUpdateBillingSubject;
}
/** One application-owned planning call, including retained orphan accounting. */
export interface MaterialApplicationPlanBillingSubject {
  kind: 'material-application-plan'; applicationId: string; taskId: string;
  scopeId: string; scopeHash: string; bindingHash: string; evidenceHash: string; stage: 'plan';
  materialApplication: MaterialApplicationBilling;
}
export interface BillingSnapshotV10 extends Omit<BillingSnapshotV3, 'version' | 'subject'> {
  version: 'billing-request-v10'; subject: MaterialApplicationPlanBillingSubject;
}
export interface StructurePlanBillingSubject {
  kind: 'structure-plan'; taskId: string; basisHash: string; scopeId: string; scopeHash: string;
  bindingHash: string; policyHash: string; stage: 'plan';
}
export interface BillingSnapshotV11 extends Omit<BillingSnapshotV3, 'version' | 'subject'> {
  version: 'billing-request-v11'; subject: StructurePlanBillingSubject;
}
export type BillingSnapshot = BillingSnapshotV1 | BillingSnapshotV2 | BillingSnapshotV3 | BillingSnapshotV4 | BillingSnapshotV5 | BillingSnapshotV6 | BillingSnapshotV7 | BillingSnapshotV8 | BillingSnapshotV9 | BillingSnapshotV10 | BillingSnapshotV11;
export interface BillingCost {
  status: 'actual' | 'estimated' | 'unknown' | 'conflict'; currency: 'USD'; amount: string | null;
  /** Kept for comparison; never added to an actual amount. */
  estimatedAmount: string | null; reason: string | null;
}
export interface BillingRow {
  id: string; projectId: string; projectTitle: string; jobId: string | null; connectionId: string; modelId: string;
  subject: { kind: 'writing-job'; jobId: string } | ImageBillingSubject | BookReviewBillingSubject | CreationUpdateBillingSubject | MaterialApplicationPlanBillingSubject | StructurePlanBillingSubject;
  imageTaskId: string | null; imageStage: ImageBillingStage | null;
  source: BillingSource; mode: BillingMode; displayName: string; revision: number | null;
  activity: BillingContext['activity'] | null; chapter: number | null; phase: BillingSnapshotV1['phase'] | null; createdAt: number;
  status: 'pending' | ModelRequestOutcome['status']; finishedAt: number | null;
  usage: ModelUsage; cachedWriteTokens: number | null;
  generationId: string | null; actualModel: string | null; upstreamProvider: string | null;
  cost: BillingCost; observationCount: number;
}
export interface BillingRequest extends BillingRow {
  snapshot: BillingSnapshot; outcome: ModelRequestOutcome | null; observations: BillingObservation[];
}
export interface BillingFilters {
  projectId?: string; jobId?: string; source?: BillingSource; modelId?: string; operation?: BillingOperation;
  imageTaskId?: string; imageStage?: ImageBillingStage; bookReviewTaskId?: string; creationUpdateTaskId?: string; bookCompletionTaskId?: string; structurePlanTaskId?: string;
  from?: number; to?: number; cursor?: string; limit?: number;
}
export interface BillingSummary {
  totalRequests: number; pendingRequests: number; failedRequests: number; cancelledRequests: number;
  actualRequests: number; estimatedRequests: number; unknownRequests: number; conflictRequests: number; subscriptionRequests: number;
  actualUSD: string; estimatedUSD: string;
  knownInputTokens: string; knownOutputTokens: string; unknownTokenRequests: number;
}
export interface BillingPage { rows: BillingRow[]; summary: BillingSummary; nextCursor: string | null }
