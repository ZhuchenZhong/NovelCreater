import type { CanonEntry, SourceSpan } from '../core/types.js';
import type { TemporalExtent, TemporalRelation, TemporalTarget, TimeFrame } from '../temporal/types.js';
import type { EntityType, NetworkContent, NetworkRecord, NetworkTarget } from './types.js';

/** Author-facing browsing only. This is not an Agent or character knowledge scope. */
export type NetworkBrowseScopeInput = ({ kind: 'official' } | { kind: 'revision'; jobId: string }) & { readingThroughChapter?: number };
export interface NetworkBrowseScope {
  kind: 'official' | 'revision'; jobId: string | null; revisionStatus: 'staging' | 'published' | 'discarded' | null;
  headCanonRevision: number; headChapter: number; readingThroughChapter: number; canonRevision: number;
  restorationGeneration: number; scopeKey: string;
}
/** Author browsing of exact cited interpretations, not character knowledge grants. */
export interface NetworkEvidenceFilter {
  layers?: CanonEntry['layer'][];
  holderId?: string;
  time?: { frame: TimeFrame; at?: number; relations?: TemporalRelation[]; order?: 'world' | 'reading' };
}
export type NetworkBrowseQuery =
  | { kind: 'entities'; text?: string; status?: 'all' | 'active' | 'retracted'; entityType?: EntityType }
  | { kind: 'storylines'; text?: string; status?: 'all' | 'active' | 'retracted' }
  | { kind: 'neighborhood'; id: string; filter?: NetworkEvidenceFilter }
  | { kind: 'progress'; storylineId: string; filter?: NetworkEvidenceFilter };
export interface NetworkQueryRequest {
  scope: NetworkBrowseScopeInput; query: NetworkBrowseQuery;
  /** Required for continuation; optional first-page compare-and-swap. */
  scopeKey?: string; cursor?: string; limit?: number; maxBytes?: number;
}
export type NetworkSourceOrigin = { kind: 'network'; target: NetworkTarget } | { kind: 'temporal'; target: TemporalTarget };
export interface NetworkSourceRef {
  origin: NetworkSourceOrigin; revisionId: string; textHash: string; chapter: number; start: number; end: number;
  preview: string; previewTruncated: boolean;
}
type WithoutEvidence<T> = T extends { evidence: SourceSpan[] } ? Omit<T, 'evidence'> : T;
export type NetworkTimeView = WithoutEvidence<TemporalExtent>;
export interface NetworkSupportView {
  status: 'not-applicable' | 'current' | 'stale' | 'retracted' | 'missing';
  target?: TemporalTarget;
  /** Exact historical target only. Never substitute the latest corrected body. */
  exact?: { layer: CanonEntry['layer']; holder?: string; subject: string; value: string;
    nature: 'state' | 'event' | 'intention' | 'rule'; time: NetworkTimeView; about?: NetworkTimeView; evidence: NetworkSourceRef[] };
}
export interface NetworkEndpoint { id: string; status: 'active' | 'retracted' | 'missing'; kind?: NetworkContent['kind']; label: string }
export interface NetworkBrowseItem {
  target: NetworkTarget; candidateId: string; recordedChapter: number;
  operation: NetworkRecord['operation']; status: NetworkRecord['status']; content: NetworkContent;
  endpoints: NetworkEndpoint[]; support: NetworkSupportView; evidence: NetworkSourceRef[];
  omitted: { endpoints: number; evidence: number; supportEvidence: number };
  timeSelection?: { relation?: TemporalRelation; group: 'positioned' | 'timeless' | 'uncertain' | 'incomparable' | 'missing'; coordinate?: number };
}
export interface NetworkCoverage {
  records: number; entities: number; storylines: number; relations: number; progress: number;
  chaptersInScope: number; chaptersWithNetworkChanges: number;
  /** Missing annotations and semantic extraction quality are not measured here. */
  completeness: 'not-verified';
}
export interface NetworkQueryPage {
  scope: NetworkBrowseScope; query: NetworkBrowseQuery; coverage: NetworkCoverage;
  items: NetworkBrowseItem[]; focus: NetworkEndpoint | null;
  /** The focus is the first ordinary item on the first neighborhood page, with
   * the same row/body budget. Oversized focus records are explicitly skipped. */
  page: { limit: number; maxBytes: number; returned: number; matched: number; skipped: number; omitted: number; truncated: boolean; nextCursor: string | null };
}
export interface NetworkSourceRequest {
  scope: NetworkBrowseScopeInput; scopeKey: string; source: NetworkSourceRef;
  /** Offset within the exact cited span, in Unicode code points. */
  offset?: number; limit?: number;
}
export interface NetworkFilterOptionsRequest {
  scope: NetworkBrowseScopeInput; scopeKey?: string; kind: 'holders' | 'timeframes'; text?: string;
  cursor?: string; limit?: number; maxBytes?: number;
}
export type NetworkFilterOption = { kind: 'holder'; holder: NetworkEndpoint; description: string } | { kind: 'timeframe'; frame: TimeFrame };
export interface NetworkFilterOptionsPage {
  scope: NetworkBrowseScope; kind: NetworkFilterOptionsRequest['kind']; options: NetworkFilterOption[];
  page: NetworkQueryPage['page'];
}
export interface NetworkSourcePage {
  scope: NetworkBrowseScope; source: NetworkSourceRef; text: string; start: number; end: number;
  nextOffset: number | null; truncated: boolean;
}
export const NETWORK_QUERY_LIMITS = { defaultLimit: 20, maxLimit: 50, defaultBytes: 64 * 1024, minBytes: 4096,
  maxBytes: 128 * 1024, text: 200, sourcePreview: 120, sourceDefault: 1200, sourceMax: 4096, requestBytes: 16 * 1024,
  itemEndpoints: 32, itemEvidence: 16, pageScan: 500 } as const;
