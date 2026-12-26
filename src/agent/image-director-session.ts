import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { ApiRequestHooks, ApiRequestPreparation } from './api-types.js';
import type { LiteraryImageTransport } from './material-image-transport.js';
import type { ModelRequestOutcome } from '../core/model-usage.js';
import type { BillingObservationInput } from '../billing/types.js';
import type { ImageReviewDeliveryCapability } from '../images/admission.js';
import type { ImageBrief, ImageOutputBytes, ImageReferenceSelection, ImageRepairContext, ImageReview, ImageSourceRef, ImageTaskContext, ReceivedImageOutput, StoredImageBrief, StoredImageReview } from '../images/types.js';
import type { MaterialImageReference } from '../materials/types.js';
export type ImageDirectorStage = 'brief' | 'review';
export interface ImageDirectorReference {
  selection: ImageReferenceSelection; source: ImageSourceRef; intent: MaterialImageReference | null;
  bytes: Uint8Array; mimeType: 'image/png';
}
export interface ImageDirectorConnection {
  model: Model<Api>; streamFn: StreamFn;
  /** Must join transport shutdown, observation writes and terminal settlement. */
  drain(): Promise<void>;
}
export interface ImageDirectorHooks {
  beforeRequest(stage: ImageDirectorStage, preparation?: ApiRequestPreparation): Promise<string>;
  afterRequest(id: string, outcome: ModelRequestOutcome): Promise<void>;
  observeBilling?(id: string, observation: BillingObservationInput): Promise<void>;
  recordReviewDelivery(id: string, capability: ImageReviewDeliveryCapability): Promise<void>;
  recordRepairDelivery?(id: string, capability: ImageReviewDeliveryCapability): Promise<void>;
  saveBrief(id: string, brief: ImageBrief): Promise<StoredImageBrief>;
  saveReview(id: string, review: ImageReview): Promise<StoredImageReview>;
  closeRequest(id: string): Promise<void>;
}
export interface PiImageDirectorOptions {
  /** Explicit trusted transport only. The factory must defer secrets until its
   * beforeRequest hook succeeds; no ambient Pi authentication is consulted. */
  connect(input: { stage: ImageDirectorStage; hooks: ApiRequestHooks; imageTransport: LiteraryImageTransport }): ImageDirectorConnection | Promise<ImageDirectorConnection>;
  hooks: ImageDirectorHooks;
  maxModelTurns?: number; maxToolCalls?: number; maxInputChars?: number; maxOutputChars?: number;
}
export interface ImageBriefInput { taskId: string; context: ImageTaskContext; references: ImageDirectorReference[];
  /** Host-resolved failed output and report; never a new novel source or a
   * silently selected reference for the image generation endpoint. */
  repair?: { context: ImageRepairContext; view: ImageOutputBytes };
  /** Runtime endpoint constraints, distinct from the frozen novel context. */
  outputOptions?: { aspectRatios: string[] } }
export interface ImageReviewInput { taskId: string; context: ImageTaskContext; brief: StoredImageBrief; output: ReceivedImageOutput; view: ImageOutputBytes }
export type PiImageDirectorErrorCode = 'ABORTED' | 'INVALID_INPUT' | 'MODEL_TURN_LIMIT' | 'TOOL_CALL_LIMIT' | 'INPUT_LIMIT' | 'OUTPUT_LIMIT' | 'NO_SUBMISSION' | 'PROVIDER_ERROR' | 'PERSISTENCE_ERROR' | 'IMAGE_INPUT_UNAVAILABLE' | 'IMAGE_REVIEW_UNSEEN';
export class PiImageDirectorError extends Error {
  constructor(readonly code: PiImageDirectorErrorCode) { super(`Image director failed: ${code}`); this.name = 'PiImageDirectorError'; }
}

export interface ImageDirectorSession {
  brief(input: ImageBriefInput, signal?: AbortSignal): Promise<StoredImageBrief>;
  review(input: ImageReviewInput, signal?: AbortSignal): Promise<StoredImageReview>;
}
