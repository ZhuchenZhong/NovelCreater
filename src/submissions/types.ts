import type { UpdatedCreationDesignRef } from '../creation/types.js';

export const SUBMISSION_LIMITS = Object.freeze({ calls: 32, codePoints: 50_000, bytes: 200_000, toolCallIdCodePoints: 512 });
export type SubmissionOperation = 'organize' | 'design' | 'plan' | 'replan' | 'draft' | 'review' | 'revise' | 'book-intent';
/** Immutable host-selected basis; never read from model tool arguments. */
export interface ModelSubmissionBinding {
  operation: SubmissionOperation; contextHash: string; chapter: number; policyHash: string; canonRevision: number;
  candidateId?: string; checkKind?: 'continuity' | 'state' | 'style'; readScopeId?: string;
  creationRevision?: number; creationHash?: string; materialScopeId?: string; planRevision?: number;
  /** Activated updated design identity. The legacy C0 pair remains unchanged. */
  creationRef?: UpdatedCreationDesignRef;
  intentScopeId?: string;
  structureScopeId?: string;
}
export interface ReceivedModelSubmissionCall { toolCallId: string; toolName: string; payload: unknown }
/** Receipt of a complete bounded response, not proof of validation or adoption. */
export interface ReceivedModelSubmission {
  id: string; projectId: string; jobId: string; requestId: string; chapter: number;
  operation: SubmissionOperation; contextHash: string; binding: ModelSubmissionBinding;
  calls: ReceivedModelSubmissionCall[]; payloadHash: string; codePoints: number; bytes: number;
  createdAt: number; status: 'received';
}
export interface ReceivedModelSubmissionSummary extends Omit<ReceivedModelSubmission, 'calls'> { toolNames: string[]; callCount: number }
export interface ReceivedModelSubmissionQuery { offset?: number; limit?: number; jobId?: string }
export interface ReceivedModelSubmissionPage { items: ReceivedModelSubmissionSummary[]; total: number; offset: number; limit: number }
