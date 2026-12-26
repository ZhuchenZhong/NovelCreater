import type { CreationDesignRef } from '../creation/types.js';
import type { SourceSpan } from '../core/types.js';
import type { NarrativePlan, PlanLink, PlanNode } from './types.js';
import type { PlanningAmendmentProof } from './future-planning-types.js';

/** Counts describe accepted prose. Planned chapter targets use Unicode code points. */
export interface PlanningAcceptedPrefix {
  chapterCount: number;
  hash: string;
  codePoints: number;
  hanCharacters: number;
}
export interface PlanningCoverageBasis {
  projectId: string;
  jobId: string;
  chapter: number;
  creationRef: CreationDesignRef;
  canonRevision: number;
  planRevision: number | null;
  restorationGeneration: number;
  accepted: PlanningAcceptedPrefix;
  previousReceiptId: string | null;
}
export type PlanningTrigger = 'initial' | 'current-chapter-missing' | 'basis-changed' | 'coverage-low'
  | 'review-due' | 'pending-coverage' | 'setup-due' | 'length-drift';
export interface AdaptivePlanningRequest {
  version: 1;
  basis: PlanningCoverageBasis;
  triggers: PlanningTrigger[];
  append: { fromChapter: number; maxAddedChapters: number; targetUnit: 'unicode-codepoints' };
  progress: { plannedThroughChapter: number; remainingPlannedCodePoints: number; acceptedCodePointsSinceReview: number };
  requirements: { phaseKeys: string[]; setupKeys: string[]; reviewConditions: string[] };
  limits: { maxNodes: number; maxLinks: number; maxResponseCodePoints: number; maxResponseBytes: number };
  /** An immutable prior assessment, without recursively embedding previous requests. */
  previous: { id: string; usable: boolean; decision: PlanningCoverageDecision } | null;
}
export interface PlanningEvidence extends SourceSpan { textHash: string }
export interface PlanningCoverageDecision {
  action: 'extend' | 'keep' | 'needs-replan';
  stopReason: 'coverage-ready' | 'phase-boundary' | 'response-budget' | 'needs-replan';
  rationale: string;
  /** Author intention only. Covered never means the event has happened in prose. */
  phases: { phaseKey: string; coverage: 'partial' | 'covered'; sceneIds: string[]; reason: string }[];
  setups: { setupKey: string; disposition: 'pending' | 'planned'; sceneIds: string[]; reason: string }[];
  /** Evidence-backed author assessments, not additions to canon or character knowledge. */
  observations: { kind: 'phase-entered' | 'phase-exited' | 'setup-observed'; key: string; statement: string; evidence: PlanningEvidence[] }[];
  pending: { key: string; reason: string; reviewWhen: string }[];
  review: { afterAcceptedCodePoints: number; minRemainingPlannedCodePoints: number; conditions: string[] };
}
export interface AdaptivePlanSubmission {
  nodes: PlanNode[];
  links: PlanLink[];
  coverage: PlanningCoverageDecision;
}
interface PlanningCoverageReceiptBase {
  id: string;
  projectId: string;
  jobId: string;
  createdAt: number;
  basis: PlanningCoverageBasis;
  scopeId: string;
  resultPlanRevision: number | null;
  triggers: PlanningTrigger[];
  /** All IDs below are host-renamed stored IDs, never model-local symbols. */
  decision: PlanningCoverageDecision;
}
export type PlanningCoverageReceipt = PlanningCoverageReceiptBase & (
  { version: 1; amendment?: never } | { version: 2; amendment: PlanningAmendmentProof }
);
export interface PlanningCoverageState {
  basis: PlanningCoverageBasis;
  previous: PlanningCoverageReceipt | null;
  previousUsable: boolean;
  plannedThroughChapter: number;
  appendFromChapter: number;
  remainingPlannedCodePoints: number;
  acceptedCodePointsSinceReview: number;
  /** Actual / planned total for chapters accepted since the last assessment. */
  recentLengthRatio: number | null;
}
export interface SavePlanningCoverageInput {
  request: AdaptivePlanningRequest;
  decision: PlanningCoverageDecision;
  /** Complete, merged plan with host-renamed IDs. Required only for extend. */
  plan?: { nodes: PlanNode[]; links: PlanLink[] };
}
export interface SavedPlanningCoverage { plan: NarrativePlan | null; receipt: PlanningCoverageReceipt }

export interface PlanningCoverageView {
  currentChapter: number;
  accepted: PlanningAcceptedPrefix;
  target: { unit: 'unicode-codepoints' | 'han-characters'; min: number; max: number } | null;
  plannedThroughChapter: number;
  remainingPlannedCodePoints: number;
  latest: PlanningCoverageReceipt | null;
  usable: boolean;
  due: PlanningTrigger[];
  phaseLabels: { key: string; title: string }[];
  setupLabels: { key: string; seed: string }[];
}
