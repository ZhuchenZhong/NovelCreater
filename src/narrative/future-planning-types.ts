import type { SourceSpan } from '../core/types.js';
import type { PlanningCoverageDecision, PlanningCoverageReceipt, PlanningCoverageState, AdaptivePlanningRequest } from './planning-coverage-types.js';
import type { NarrativePlan, PlanLink, PlanNode } from './types.js';

export type PlanningObservation = PlanningCoverageDecision['observations'][number];
/** Immutable current official-prefix context, not a globally locked historic branch. */
export interface PlanProtectionReason { chapter: number; candidateId: string; contextId: string }
export interface PlanProtection { nodeId: string; reasons: PlanProtectionReason[] }
export interface FuturePlanAmendmentState {
  coverage: PlanningCoverageState;
  originReceipt: PlanningCoverageReceipt;
  sourcePlanHash: string;
  protection: PlanProtection[];
  /** Includes challenged observations omitted by needs-replan, until explicitly resolved. */
  inheritedObservations: PlanningObservation[];
  challengedObservationKeys: string[];
  attemptsUsed: number;
}
export interface FuturePlanAmendmentRequest {
  version: 1;
  coverage: AdaptivePlanningRequest;
  originReceiptId: string;
  sourcePlanHash: string;
  protection: { hash: string; nodeCount: number };
  inheritedObservations: PlanningObservation[];
  challengedObservationKeys: string[];
  attempt: number;
  nodeNamespace: string;
  limits: { maxAttempts: 2; maxChangedNodes: 96; maxChangedLinks: 128; maxAffectedChapters: 24; maxResponseCodePoints: 50000; maxResponseBytes: 200000 };
}
/** Every removal is explicit; no recursive delete or implicit sibling renumbering. */
export interface FuturePlanPatch {
  upsertNodes: { node: PlanNode; expectedHash: string | null }[];
  removeNodes: { id: string; expectedHash: string }[];
  addLinks: PlanLink[];
  removeLinks: { link: PlanLink; expectedHash: string }[];
}
export interface PlanningObservationRetraction {
  kind: PlanningObservation['kind']; key: string; expectedHash: string; reason: string;
  evidence: (SourceSpan & { textHash: string })[];
}
export interface FuturePlanAmendmentSubmission {
  status: 'applied' | 'unavailable';
  rationale: string;
  patch: FuturePlanPatch;
  coverage: PlanningCoverageDecision;
  observationRetractions: PlanningObservationRetraction[];
}
/** v2 receipt stores this non-recursive proof; the request is reconstructed from immutable history. */
export interface PlanningAmendmentProof {
  version: 1;
  originReceiptId: string;
  attempt: number;
  sourcePlanHash: string;
  protectionHash: string;
  status: FuturePlanAmendmentSubmission['status'];
  rationale: string;
  /** Raw model-local additions retained so archive replay can reproduce host names. */
  patch: FuturePlanPatch;
  observationRetractions: PlanningObservationRetraction[];
}
export interface FuturePlanReadNode {
  node: PlanNode;
  hash: string;
  protected: boolean;
  protectionCount: number;
  /** Bounded preview only. Host validation uses the complete reconstructed set. */
  protection: PlanProtectionReason[];
}
export interface FuturePlanReadLink { link: PlanLink; hash: string; protected: boolean }
export interface FuturePlanReadBody {
  version: 1; revision: number;
  nodes: FuturePlanReadNode[]; links: FuturePlanReadLink[];
  fragment?: { nodeId: string; hash: string; start: number; end: number; total: number; text: string;
    protected: boolean; protectionCount: number; protection: PlanProtectionReason[] };
}
export interface SavePlanningAmendmentInput { request: FuturePlanAmendmentRequest; submission: FuturePlanAmendmentSubmission }
export interface PreparedFutureAmendment {
  plan: Pick<NarrativePlan, 'nodes' | 'links'>;
  decision: PlanningCoverageDecision;
  changed: boolean;
}
export interface PlanningAmendmentSummary {
  id: string; sequence: number; jobId: string; createdAt: number;
  originReceiptId: string; sourcePlanRevision: number; resultPlanRevision: number;
  status: 'applied' | 'unavailable'; rationale: string; attempt: number;
  affectedChapters: number[]; changedNodes: number; changedLinks: number;
}
export interface PlanningAmendmentDetail {
  summary: PlanningAmendmentSummary;
  receipt: PlanningCoverageReceipt;
  current: boolean;
  nodes: { id: string; before: PlanNode | null; after: PlanNode | null; beforeChapter: number | null; afterChapter: number | null; changedFields: string[] }[];
  addedLinks: PlanLink[]; removedLinks: PlanLink[];
  linkNodes: { id: string; before: { title: string; chapter: number | null } | null; after: { title: string; chapter: number | null } | null }[];
  protected: { nodeId: string; title: string; reasons: PlanProtectionReason[] }[];
}
export interface PlanningAmendmentPage { items: PlanningAmendmentSummary[]; nextCursor: number | null }
