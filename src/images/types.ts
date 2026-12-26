import type { CreationDesignRef } from '../creation/types.js';
import type { BillingContextV2, BillingObservationInputV2 } from '../billing/types.js';
import type { ModelRequestOutcome } from '../core/model-usage.js';
import type { ImageArtifact, ImageFormat, PreparedImageView } from '../materials/image-types.js';
import type { MaterialVersionRef, MaterialImageReference } from '../materials/types.js';
import type { ImageParameters } from '../agent/image-provider.js';

export interface ImageRunSettings { directorConnectionId: string; imageConnectionId: string; parameters?: ImageParameters }

export type ImageTarget =
  | { kind: 'cover'; projectId: string; title: string; titleHash: string; creationRef: CreationDesignRef }
  | { kind: 'chapter'; projectId: string; visibility: 'official' | 'private'; chapter: number; candidateId: string;
      textHash: string; contextId: string | null; contextHash: string | null; revisionJobId: string | null };
/** UI selection names the exact chapter candidate. Host resolves all provenance. */
export type ImageTargetSelector = { kind: 'cover' } | { kind: 'chapter'; candidateId: string };
export interface ImageTargetResolution { target: ImageTarget; binding: ImageBinding | null }
export type ImageStage = 'brief' | 'generate' | 'review';
export type ImageTaskStatus = 'queued' | 'running' | 'paused' | 'blocked' | 'completed' | 'cancelled';
export type ImageJson = null | boolean | number | string | ImageJson[] | { [key: string]: ImageJson };
export interface ImageSourceRef { id: string; hash: string; kind: 'design' | 'text' | 'entity' | 'material-image' | 'generated-image'; purpose: string }
export type ImageReferenceSelection = { kind: 'material-image'; source: MaterialVersionRef } | { kind: 'generated-image'; outputId: string };
export interface ImageContextInput { intent: string; references: ImageReferenceSelection[] }
export interface ImageTaskContext extends ImageContextInput { version: 'image-task-context-v1'; target: ImageTarget; text: string; sources: ImageSourceRef[]; requirements: string[] }
export interface ImageTaskPolicy { maxBriefRequests: number; maxGenerationRequests: number; maxReviewRequests: number; autoAdopt: boolean;
  /** Omitted by historical tasks: no automatic semantic repair is authorized. */
  maxRevisions?: number }
export interface ImageTaskInput extends ImageContextInput { target: ImageTarget; policy: ImageTaskPolicy }
export interface ImageTaskLease { projectId: string; taskId: string; token: string; fence: number; restorationGeneration: number }
export interface ImageTask {
  id: string; projectId: string; targetKey: string; target: ImageTarget; context: ImageTaskContext; contextHash: string;
  policy: ImageTaskPolicy; status: ImageTaskStatus; phase: ImageStage | 'done'; reason: string | null;
  fence: number; generation: number; createdAt: number; updatedAt: number;
}
/** Bounded task browser rows deliberately omit source prose and execution state. */
export type ImageTaskSummary = Pick<ImageTask, 'id' | 'projectId' | 'target' | 'targetKey' | 'status' | 'phase' | 'reason' | 'createdAt' | 'updatedAt'>;
export interface ImageTaskQuery { limit?: number; before?: ImageOutputCursor }
export interface ImageTaskPage { tasks: ImageTaskSummary[]; nextCursor: ImageOutputCursor | null }
export interface ImageSceneRef { candidateId: string; textHash: string; start: number; end: number; quoteHash: string }
export interface ImageBrief {
  version: 'image-brief-v1'; purpose: string; composition: string; prompt: string;
  required: string[]; excluded: string[]; sourceUses: { id: string; hash: string; rationale: string }[];
  references: { id: string; hash: string; purpose: string }[];
  scene: ImageSceneRef | null; output: { aspectRatio: string; leaveTitleSpace: boolean };
}
export interface StoredImageBrief { id: string; projectId: string; taskId: string; requestId: string; hash: string; payload: ImageBrief; createdAt: number }
export interface ImageReview { version: 'image-review-v1'; status: 'pass' | 'fail' | 'unavailable'; summary: string; issues: { code: string; severity: 'major' | 'minor'; message: string }[] }
export interface StoredImageReview { id: string; projectId: string; taskId: string; requestId: string; outputId: string; briefHash: string; payload: ImageReview; createdAt: number }
export interface ImageRepairContext {
  version: 'image-repair-v1'; revision: number; previousBrief: StoredImageBrief;
  output: { id: string; requestId: string; artifactHash: string; view: PreparedImageView };
  review: StoredImageReview;
}
export interface ImageTaskProgress {
  round: number; maxRevisions: number; generated: number; maxGenerations: number;
  next: 'brief' | 'generate' | 'review' | 'repair' | 'adopt' | 'stopped'; canResume: boolean; reason: string | null;
}
export interface ImageRequestMetadata {
  connectionId: string; modelId: string; protocol: 'openai-completions' | 'openai-responses' | 'copilot-sdk' | 'openrouter-images' | 'openai-images'; billing: BillingContextV2;
}
export interface BeginImageAttempt { stage: ImageStage; metadata: ImageRequestMetadata; briefId?: string; outputId?: string; request?: ImageJson; repairReviewId?: string }
export interface ImageRequestTicket { requestId: string; projectId: string; taskId: string; attemptId: string; token: string }
/** Stored in the host authority row so late output does not depend on a restorable task. */
export interface ImageRequestBindingV1 {
  version: 'image-request-binding-v1'; target: ImageTarget; targetKey: string; contextHash: string; metadata: ImageRequestMetadata;
  stage: ImageStage; brief: StoredImageBrief | null; outputId: string | null; request: ImageJson | null;
}
export interface ImageRequestBindingV2 extends Omit<ImageRequestBindingV1, 'version'> {
  version: 'image-request-binding-v2'; repair: ImageRepairContext | null; execution: { fence: number; generation: number };
}
export type ImageRequestBinding = ImageRequestBindingV1 | ImageRequestBindingV2;
export interface ImageAttempt { id: string; projectId: string; taskId: string; requestId: string; stage: ImageStage; briefId: string | null; outputId: string | null;
  snapshot: ImageRequestBinding; createdAt: number; outcome: ModelRequestOutcome | null; finishedAt: number | null }
export interface ReceivedImageOutput {
  id: string; projectId: string; requestId: string; targetKey: string; target: ImageTarget; contextHash: string;
  briefId: string; briefHash: string; brief: ImageBrief; artifact: Extract<ImageArtifact, { status: 'prepared' }>; artifactHash: string; createdAt: number;
}
export interface ImageBinding { id: string; projectId: string; targetKey: string; target: ImageTarget; outputId: string; reviewId: string; revision: number; adoptedAt: number }
export interface ImageOutputBytes { outputId: string; role: 'raw' | 'view'; hash: string; mimeType: string; data: Uint8Array }
export interface ImageRequestState { ticket: ImageRequestTicket; attempt: ImageAttempt }
/** Bounded host history. Includes retained paid outputs even when restore removed
 * their corresponding execution attempt; never returns execution capabilities. */
export interface ImageTaskHistory {
  attempts: ImageAttempt[]; briefs: StoredImageBrief[]; outputs: ReceivedImageOutput[]; reviews: StoredImageReview[];
  openRequests: { requestId: string; stage: ImageStage }[];
  /** Cumulative billing counts survive restore even without an attempt/output. */
  requestCounts: Record<ImageStage, number>;
}
export interface ImageOutputCursor { createdAt: number; id: string }
export interface ImageOutputQuery { limit?: number; before?: ImageOutputCursor }
export interface ImageOutputPage { items: ReceivedImageOutput[]; nextCursor: ImageOutputCursor | null }
export interface ImageTaskReference {
  selection: ImageReferenceSelection; source: ImageSourceRef; intent: MaterialImageReference | null;
  bytes: Uint8Array; mimeType: 'image/png';
}
export type ImageObservation = BillingObservationInputV2;
export type ImageOutputFormat = ImageFormat;
export const IMAGE_TASK_LIMITS = Object.freeze({ contextCharacters: 64_000, contextBytes: 384_000, sources: 128,
  briefBytes: 128_000, requestBytes: 384_000, reviewBytes: 32_000, promptCharacters: 32_000, reasonCharacters: 2000,
  leaseMs: 300_000, maxLeaseMs: 600_000, maxStageRequests: 100, rawBytes: 16 * 1024 * 1024, viewBytes: 16 * 1024 * 1024 });
