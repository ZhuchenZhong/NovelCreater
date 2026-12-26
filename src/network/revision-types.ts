import type { ModelBudget } from '../core/model-usage.js';
import type { NovelJob } from '../core/types.js';
import type { TemporalInterpretation } from '../temporal/types.js';
import type { NetworkBrowseScope, NetworkBrowseScopeInput, NetworkSourceOrigin } from './query-types.js';
import type { NetworkRecord, NetworkTarget } from './types.js';

export interface NetworkRevisionRequest {
  requestId: string; scope: NetworkBrowseScopeInput; scopeKey: string; target: NetworkTarget;
  chapter: number; expectedCandidateId: string; instruction: string; connectionId: string; budget: ModelBudget;
}
/** Complete cited text, not the browser's shortened source preview. */
export interface NetworkRevisionEvidence {
  origin: NetworkSourceOrigin; revisionId: string; textHash: string; chapter: number;
  start: number; end: number; quote: string;
}
export interface NetworkRevisionReference {
  record: NetworkRecord; support: TemporalInterpretation | null;
  supportStatus: 'not-applicable' | 'current' | 'stale' | 'retracted';
  sources: NetworkRevisionEvidence[];
}
/** Historical editorial reference only. This grants no Agent reading authority. */
export interface NetworkRevisionSource {
  version: 'network-revision-source-v1'; projectId: string; jobId: string;
  requestId: string; requestHash: string; scope: NetworkBrowseScope; target: NetworkTarget;
  chapter: number; expectedCandidateId: string; instruction: string; instructionHash: string;
  connectionId: string; budget: ModelBudget; reference: NetworkRevisionReference; hash: string;
}
export interface NetworkRevisionCreation { job: NovelJob; replayed: boolean }
export const NETWORK_REVISION_LIMITS = {
  instructionCodePoints: 8000, instructionBytes: 32000,
  referenceCodePoints: 40000, referenceBytes: 120000,
  requestBytes: 40000, sourceCodePoints: 52000, sourceBytes: 160000,
} as const;
