import type { Project, CanonSnapshot } from '../core/types.js';
import type { CreativeRunContext } from '../agent/creative-context.js';
import type { CanonSourceWindow } from '../canon/types.js';
import type { CreationDesignRef } from '../creation/types.js';
import type { PlanningAcceptedPrefix, PlanningCoverageView, PlanningEvidence } from '../narrative/planning-coverage-types.js';

/** A decision about the next operation, never a whole-book assessment. */
export interface BookIntentSubmission {
  version: 'book-intent-submission-v1'; scopeId: string; scopeHash: string;
  action: 'continue-writing' | 'begin-review' | 'unavailable';
  chapters: number | null; instruction: string; reason: string;
  evidence: PlanningEvidence[]; limitations: string[];
}
export interface BookIntentInput {
  version: 'book-intent-input-v1'; scopeId: string; scopeHash: string;
  completionTaskId: string; stepId: string; batch: number;
  basis: {
    canonRevision: number; policyHash: string; restorationGeneration: number;
    accepted: PlanningAcceptedPrefix; creationRef: CreationDesignRef | null; planRevision: number | null;
  };
  /** Actual prior planning assessment; its observations are author judgments. */
  coverage: PlanningCoverageView | null;
  windows: CanonSourceWindow[]; coverageMode: 'selected-published-windows';
  /** Chapters absent from every window; code points outside the window union,
   * including unprovided portions of partially supplied chapters. */
  omitted: { chapters: number; codePoints: number };
  maxContinueChapters: number;
  previous: { id: string; hash: string; submission: BookIntentSubmission } | null;
}
export interface BookIntentContext {
  project: Project; canon: CanonSnapshot; chapter: number; creative?: CreativeRunContext;
  intent: BookIntentInput;
}
/** scopeId and scopeHash are excluded from the semantic scope hash. The raw
 * request contextHash remains the separate writer submissionBinding hash. */
export type BookIntentHashInput = Omit<BookIntentContext, 'intent'> & {
  intent: Omit<BookIntentInput, 'scopeId' | 'scopeHash'> & Partial<Pick<BookIntentInput, 'scopeId' | 'scopeHash'>>;
};
export interface BookIntentResult {
  id: string; projectId: string; jobId: string; scopeId: string; requestId: string;
  receivedSubmissionId: string; contextHash: string; submission: BookIntentSubmission;
  hash: string; createdAt: number;
}
