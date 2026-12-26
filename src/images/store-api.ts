import type { ModelRequestOutcome } from '../core/model-usage.js';
import type { PreparedGeneratedImage, ImageReviewDeliveryCapability } from './admission.js';
import type { ImageTaskInput, ImageTask, ImageTaskLease, ImageRequestTicket, BeginImageAttempt, ImageRequestState, ImageObservation,
  ImageAttempt, ImageBrief, StoredImageBrief, ReceivedImageOutput, ImageOutputBytes, ImageReview, StoredImageReview, ImageBinding, ImageTaskHistory, ImageTaskReference, ImageOutputQuery, ImageOutputPage,
  ImageTargetSelector, ImageTargetResolution, ImageTaskQuery, ImageTaskPage, ImageRepairContext, ImageTaskProgress } from './types.js';

/** Trusted host contract. Request tickets and byte capabilities never enter model tools or public HTTP. */
export interface ImageStoreApi {
  getImageTarget(projectId: string, selector: ImageTargetSelector): ImageTargetResolution;
  createImageTask(projectId: string, input: ImageTaskInput): ImageTask;
  getImageTask(projectId: string, taskId: string): ImageTask;
  listImageTasks(projectId: string): ImageTask[];
  listImageTaskSummaries(projectId: string, query?: ImageTaskQuery): ImageTaskPage;
  getImageTaskHistory(projectId: string, taskId: string): ImageTaskHistory;
  getImageTaskProgress(projectId: string, taskId: string): ImageTaskProgress;
  getImageRepairContext(projectId: string, taskId: string, reviewId: string): ImageRepairContext;
  getImageTaskReferences(projectId: string, taskId: string): ImageTaskReference[];
  listImageOutputs(projectId: string, query?: ImageOutputQuery): ImageOutputPage;
  claimImageTask(projectId: string, taskId: string, leaseMs?: number): ImageTaskLease;
  heartbeatImageTask(lease: ImageTaskLease, leaseMs?: number): void;
  pauseImageTask(projectId: string, taskId: string, reason?: string): ImageTask;
  pauseOwnedImageTask(lease: ImageTaskLease, reason: string): ImageTask;
  cancelImageTask(projectId: string, taskId: string): ImageTask;
  blockImageTask(lease: ImageTaskLease, reason: string): ImageTask;
  resumeImageTask(projectId: string, taskId: string): ImageTask;
  beginImageRequest(lease: ImageTaskLease, input: BeginImageAttempt): ImageRequestState;
  observeImageRequest(ticket: ImageRequestTicket, input: ImageObservation): void;
  settleImageRequest(ticket: ImageRequestTicket, outcome: ModelRequestOutcome): void;
  closeImageRequest(ticket: ImageRequestTicket): void;
  getImageAttempt(projectId: string, requestId: string): ImageAttempt;
  getImageBrief(projectId: string, briefId: string): StoredImageBrief;
  saveImageBrief(lease: ImageTaskLease, requestId: string, brief: ImageBrief): StoredImageBrief;
  recordReceivedImage(ticket: ImageRequestTicket, image: PreparedGeneratedImage): ReceivedImageOutput;
  getImageOutput(projectId: string, outputId: string): ReceivedImageOutput;
  getImageOutputBytes(projectId: string, outputId: string, role: 'raw' | 'view'): ImageOutputBytes;
  getImageReviewBytes(ticket: ImageRequestTicket): ImageOutputBytes;
  recordImageReviewDelivery(ticket: ImageRequestTicket, capability: ImageReviewDeliveryCapability): void;
  saveImageReview(lease: ImageTaskLease, requestId: string, review: ImageReview): StoredImageReview;
  getImageBinding(projectId: string, targetKey: string): ImageBinding | null;
  adoptImage(lease: ImageTaskLease, input: { outputId: string; reviewId: string; expectedBindingRevision: number; mode: 'automatic' | 'manual' }): ImageBinding;
}
