import type { ModelBudget, ModelUsageSummary } from '../core/model-usage.js';
import type { BookReviewTask } from '../book-closure/task-types.js';
import type { MaterialUpdateApplicationInput } from './material-update-application.js';
import type { CreationMaterialChangeBasis } from './material-change-types.js';
import type { CreationMaterialUpdateScope } from './material-update-types.js';
import type { MaterialUpdatePolicy } from './material-update-task-types.js';
import type { CreationDesignRef, UpdatedCreationDesignRef } from './types.js';
import type { MaterialImpactEvidence } from './material-impact-evidence.js';
import type { MaterialApplicationPublication } from './material-application-adoption-types.js';
import type { MaterialUpdateExpectation } from './material-update-task-types.js';
import type { BookRepairVerifyRetryExpectation } from '../book-closure/repair-work-types.js';

/** A compact immutable source identity. Full manuscript/material originals stay
 * in their existing stores and the review child's bounded source pages. */
interface MaterialApplicationSourceFields {
  applicationHash: string;
  candidateRef: UpdatedCreationDesignRef; parentRef: CreationDesignRef;
  scope: CreationMaterialUpdateScope; sourceBasis: CreationMaterialChangeBasis;
  policyHash: string; planRef: { id: string; revision: number; hash: string } | null;
  canonRevision: number; chapterCount: number; restorationGeneration: number;
}
export type MaterialApplicationSourceBinding = MaterialApplicationSourceFields & (
  | { version: 'material-application-source-v1' }
  | { version: 'material-application-source-v2'; publicationId: string | null });
export interface MaterialApplicationHeader {
  version: 'material-application-header-v1' | 'material-application-header-v2';
  /** Absent on historical headers: replay their original single-page input. */
  plannerInputVersion?: 'material-application-plan-input-v3';
  applicationId: string; projectId: string; taskId: string; requestId: string; requestHash: string;
  candidateRef: UpdatedCreationDesignRef; applicationHash: string; sourceBasisHash: string;
  parent: { requestHash: string; policy: MaterialUpdatePolicy; policyHash: string; connectionId: string };
  /** The original source epoch, not the current execution authority. */
  restorationGeneration: number;
}
export type MaterialApplicationStatus = 'running' | 'paused' | 'blocked' | 'cancelled' | 'applied';
export interface MaterialApplicationStepPayload {
  version: 'material-application-step-v1'; header: MaterialApplicationHeader;
  kind: 'review' | 'write'; childId: string; basisHash: string;
}
export interface MaterialApplicationStep {
  id: string; projectId: string; applicationId: string; parentTaskId: string; ordinal: number;
  kind: 'review' | 'write'; childId: string; payload: MaterialApplicationStepPayload; hash: string; createdAt: number;
}
export interface MaterialApplication {
  id: string; projectId: string; parentTaskId: string; requestId: string; requestHash: string;
  header: MaterialApplicationHeader; source: MaterialApplicationSourceBinding;
  status: MaterialApplicationStatus; reason: string | null; fence: number; restorationGeneration: number;
  current: boolean; historyComplete: boolean; step: MaterialApplicationStep | null;
  phase: 'impact-review' | 'planning' | 'writing' | 'applied'; impactEvidence: MaterialImpactEvidence | null;
  publication: MaterialApplicationPublication | null;
  usage: ModelUsageSummary; createdAt: number; updatedAt: number;
}
export interface CreateMaterialApplication { requestId: string; candidateRef: UpdatedCreationDesignRef }
export interface MaterialApplicationExpectation { fence: number; restorationGeneration: number }
/** Explicit authorization of one additional verification of the saved writer
 * candidate. Both workflow owners are selected; no source or budget is supplied. */
export interface MaterialApplicationVerificationRetry extends BookRepairVerifyRetryExpectation {
  task: MaterialUpdateExpectation;
  application: MaterialApplicationExpectation & { id: string };
  stepId: string; jobId: string;
}
export interface MaterialApplicationVerificationRetryState {
  available: boolean; reason: string | null; chapter: number; candidateId: string;
  attempt: number; maxRetries: number; expected: MaterialApplicationVerificationRetry;
}
/** Mutations and child creation/revocation run in the caller's one transaction.
 * The owner controls child execution; Store separately proves adoption and
 * atomic publication before recording the terminal application state. */
export interface MaterialApplicationHost {
  now(): number; generation(projectId: string): number; assertAvailable(projectId: string): void;
  prepare(projectId: string, ref: UpdatedCreationDesignRef): MaterialUpdateApplicationInput;
  createReview(projectId: string, applicationId: string, requestId: string,
    input: MaterialUpdateApplicationInput): BookReviewTask;
  stopReview(projectId: string, childId: string, action: 'pause' | 'cancel', reason: string): void;
  resumeReview(projectId: string, childId: string): void;
  stopWriter(projectId: string, childId: string, action: 'pause' | 'cancel', reason: string): void;
  resumeWriter(projectId: string, childId: string): void;
  compileImpactEvidence(projectId: string, applicationId: string): MaterialImpactEvidence;
  replayImpactEvidence(evidence: MaterialImpactEvidence): void;
}
export type MaterialApplicationBudget = ModelBudget;
