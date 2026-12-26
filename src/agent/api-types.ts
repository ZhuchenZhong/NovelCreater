import type { StructurePlanTransport, StructurePlanWirePacket, StructurePlanRawOutput, StructurePlanActualWire } from '../narrative/structure-plan-types.js';
import type { AssistantMessage, AssistantMessageEvent, Model, TranscriptContext } from '@earendil-works/pi-ai';
import type { ModelRequestOutcome, ModelUsage } from '../core/model-usage.js';
import type { BillingObservationInput, PriceSnapshot } from '../billing/types.js';
import type { LiteraryImageTransport, ImageReadSpec } from './material-image-transport.js';
import type { ModelSubmissionBinding, ReceivedModelSubmissionCall } from '../submissions/types.js';
import type { BookReviewTransport, BookReviewWirePacket, BookReviewRawOutput, BookReviewActualWire } from '../book-closure/leaf-types.js';
import type { BookRepairWorkTransport, BookRepairWorkWirePacket, BookRepairWorkRawOutput, BookRepairWorkActualWire } from '../book-closure/repair-work-transport-types.js';
import type { ModelInvocationHooks } from './model-invocation-observer.js';
import type { MaterialUpdateTransport, MaterialUpdateRawOutput, MaterialUpdateActualWire } from '../creation/material-update-transport-types.js';
import type { MaterialUpdateWirePacket } from '../creation/material-update-task-types.js';
import type { MaterialApplicationPlanTransport, MaterialApplicationPlanRawOutput, MaterialApplicationPlanActualWire,
  MaterialApplicationPlanWirePacket } from '../creation/material-application-plan-types.js';

export interface ApiConnectionProfile {
  id: string;
  protocol: 'openai-completions' | 'openai-responses';
  baseUrl: string;
  modelId: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  /** User declaration for custom endpoints; catalog-derived for OpenRouter. */
  imageInput?: boolean;
  preset?: 'openrouter';
  pricing?: PriceSnapshot;
}
export interface ApiRequestPreparation {
  /** Exact prepared image in this request, not every image pending in the session. */
  image?: { scopeId: string; readId: string; viewHash: string };
  output?: ModelSubmissionBinding;
}
export interface ApiRequestHooks extends ModelInvocationHooks<ApiRequestPreparation> {
  /** Complete wire submissions are durable before SDK schema/tool validation. */
  receiveSubmission?(id: string, calls: ReceivedModelSubmissionCall[]): Promise<void>;
  /** Exact outgoing wire, observed by the transport after dispatch. */
  recordWritingDelivery?(id: string, wire: BookReviewActualWire): Promise<void>;
  /** Close only after every local complete-output writer has joined. */
  closeRequestOutput?(id: string): Promise<void>;
}
export interface ApiConnectionOptions {
  hooks: ApiRequestHooks; timeoutMs?: number;
  imageTransport?: LiteraryImageTransport;
  /** Trusted standalone book workflow; never accepted from a saved connection profile. */
  bookReview?: BookReviewTransport;
  /** Independent writing-job operation; mutually exclusive with bookReview. */
  bookRepairWork?: BookRepairWorkTransport;
  /** Independent material-update operation; exclusive with other host workflows. */
  materialUpdate?: MaterialUpdateTransport;
  /** Fixed application-owned planning operation; exclusive with other workflows. */
  materialApplicationPlan?: MaterialApplicationPlanTransport;
  /** Independent structural planning; not a material-update owner. */
  structurePlan?: StructurePlanTransport;
  /** Trusted host request serialization policy, never a saved API profile field. */
  requestPolicy?: 'chatgpt-plan';
  /** Trusted image director stage, exclusive with book workflows; never a profile setting. */
  imageDirectorStage?: 'brief' | 'review';
  /** Trusted local wire-fixture injection, never accepted in profiles or HTTP settings. */
  testOnly?: { openRouterBilling: true };
}
export interface ApiWorkerInput {
  type: 'novelcreater-api-request-v1';
  model: Model<'openai-completions' | 'openai-responses'>;
  context: TranscriptContext;
  apiKey: string;
  timeoutMs: number;
  maxTokens: number;
  requestPolicy?: 'chatgpt-plan';
  imageDirectorStage?: 'brief' | 'review';
  billingSource?: 'openrouter';
  captureWritingWire?: boolean;
  images?: ImageReadSpec[];
  bookReview?: BookReviewWirePacket;
  bookRepairWork?: BookRepairWorkWirePacket;
  materialUpdate?: MaterialUpdateWirePacket;
  materialApplicationPlan?: MaterialApplicationPlanWirePacket;
  structurePlan?: StructurePlanWirePacket;
}
export type ApiWorkerMessage =
  | { type: 'writing-delivery'; wire: BookReviewActualWire }
  | { type: 'book-delivery'; wire: BookReviewActualWire }
  | { type: 'book-raw'; raw: BookReviewRawOutput }
  | { type: 'repair-work-delivery'; wire: BookRepairWorkActualWire }
  | { type: 'repair-work-raw'; raw: BookRepairWorkRawOutput }
  | { type: 'material-update-delivery'; wire: MaterialUpdateActualWire }
  | { type: 'material-update-raw'; raw: MaterialUpdateRawOutput }
  | { type: 'material-application-plan-delivery'; wire: MaterialApplicationPlanActualWire }
  | { type: 'material-application-plan-raw'; raw: MaterialApplicationPlanRawOutput }
  | { type: 'structure-plan-delivery'; wire: StructurePlanActualWire }
  | { type: 'structure-plan-raw'; raw: StructurePlanRawOutput }
  | { type: 'event'; event: Exclude<AssistantMessageEvent, { type: 'done' | 'error' }> }
  | { type: 'usage'; usage: ModelUsage }
  | { type: 'billing'; observation: BillingObservationInput }
  | { type: 'result'; message: AssistantMessage; outcome: ModelRequestOutcome; images?: ImageReadSpec[]; submissions?: ReceivedModelSubmissionCall[] };
