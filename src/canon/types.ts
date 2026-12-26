import type { CanonEntry, CanonLayer, CheckKind, Lease, SourceSpan } from '../core/types.js';
import type { TemporalInterpretation, TemporalPoint, TemporalRelation } from '../temporal/types.js';
import type { PlanNode, PlanLink } from '../narrative/types.js';
import type { FuturePlanReadBody } from '../narrative/future-planning-types.js';
import type { NetworkRecord, NetworkTarget } from '../network/types.js';

export type CanonOperation = 'plan' | 'replan' | 'draft' | 'review' | 'revise';
/** Host-selected audience. A scene query may narrow these scenes, never widen them. */
export type CanonAudience = { kind: 'author' } | { kind: 'scenes'; sceneIds: string[] };
export interface BeginCanonReadScope {
  operation: CanonOperation; checkKind?: CheckKind;
  chapter: number; canonRevision: number; policyHash: string;
  planRevision?: number | null; candidateId?: string | null; candidateTextHash?: string | null;
  contextId?: string | null; seed: CanonEntry[]; providedSources?: SourceSpan[]; inputHash: string; audience?: CanonAudience;
  /** Author planning only: read immutable unwritten plans without turning them into canon. */
  planningFrontier?: 'future-tail-v1' | 'future-amend-v1';
  planningRequestHash?: string;
  planningAmendment?: { originReceiptId: string; attempt: number };
}
export interface CanonReadScope {
  id: string; projectId: string; jobId: string; operation: CanonOperation; checkKind: CheckKind | null;
  chapter: number; canonRevision: number; policyHash: string; planRevision: number | null;
  candidateId: string | null; candidateTextHash: string | null; contextId: string | null;
  seed: CanonEntry[]; providedSources: SourceSpan[]; inputHash: string; audience: CanonAudience; basisHash: string;
  revisionJobId: string | null; recipeVersion: 'canon-read-v1' | 'canon-read-v2' | 'canon-read-v3' | 'canon-read-v4' | 'canon-read-v5' | 'canon-read-v6' | 'canon-read-v7'; createdAt: number; sealed: boolean;
  planningRequestHash?: string;
  planningAmendment?: { originReceiptId: string; attempt: number };
  limits: { maxCalls: number; maxPageUnits: number; maxTotalUnits: number; maxSourceUnits: number };
}
export interface CanonQuery {
  callId: string; query?: string; entryIds?: string[]; subjects?: string[]; layers?: CanonLayer[];
  sceneId?: string; cursor?: string; limit?: number;
  view?: 'history' | 'plan' | 'network' | 'plan-edit'; point?: TemporalPoint; assertionIds?: string[];
  part?: 'nodes' | 'links' | 'node-source' | 'record-source'; nodeId?: string; objectId?: string; start?: number;
  nodeIds?: string[]; chapterFrom?: number; chapterTo?: number;
  objectIds?: string[]; kinds?: NetworkRecord['content']['kind'][]; relatedTo?: string; status?: 'all' | 'active' | 'retracted';
}
export interface CanonSourceQuery { callId: string; revisionId: string; start: number; limit: number }
export interface CanonSkippedEntry {
  /** Null when the historical ID exceeds the query input limit; the preview is not an ID. */
  id: string | null; idPreview: string; idHash: string; entryUnits: number; reason: 'entry-too-large';
}
export interface CanonReadPage {
  readId: string; scopeId: string; basisHash: string; entries: CanonEntry[];
  skipped: CanonSkippedEntry[]; incomplete: boolean;
  nextCursor: string | null; truncated: boolean; resultHash: string;
  history?: CanonHistoryBody;
  /** Author intentions from the fixed plan; never canon entries or source evidence. */
  plan?: { revision: number | null; nodes: PlanNode[] };
  futurePlan?: FuturePlanReadBody;
  /** Author records from the fixed accepted prefix; never supplied to scene writers. */
  network?: CanonNetworkReadBody;
}
export interface CanonNetworkFragment {
  representation: 'canonical-network-item-json-v1'; target: NetworkTarget; itemHash: string;
  /** Unicode code-point offsets in the canonical record plus exact historical support JSON. */
  start: number; end: number; total: number; text: string;
}
export type CanonNetworkReadBody = { version: 1; items: CanonNetworkItem[] } |
  { version: 2; items: []; fragment: CanonNetworkFragment };
export interface CanonNetworkItem {
  record: NetworkRecord;
  /** An interpretation, when present, is the exact support version, never a replacement with today's value. */
  support: { status: 'not-applicable' | 'current' | 'stale' | 'retracted' | 'missing'; interpretation?: TemporalInterpretation };
}
export interface CanonHistoryItem { interpretation: TemporalInterpretation; relation: TemporalRelation | 'unfiltered' | 'retracted' }
export interface CanonHistoryBody {
  version: 1; point: TemporalPoint | null; items: CanonHistoryItem[];
  sceneId?: string;
  /** Active legacy entries without an assertion binding; never invented as timeless. */
  unannotatedLegacyCount: number;
  /** Matching lexical/identity filters, but this statement is outside the requested coordinate. */
  outsideCount: number;
  unresolvedCount: number;
}
export interface CanonSourceWindow {
  revisionId: string; chapter: number; textHash: string; start: number; end: number; text: string;
}
export interface CanonSourcePage extends CanonSourceWindow {
  readId: string; scopeId: string; basisHash: string; resultHash: string;
}
export interface CanonReadSummary {
  sequence: number; id: string; scopeId: string; kind: 'search' | 'source';
  operation: CanonOperation; chapter: number; createdAt: number; resultUnits: number; resultHash: string;
}
export type CanonReadDetail = CanonReadSummary & (
  { kind: 'search'; query: CanonQuery; returnedEntries: number; returnedAssertions?: number; returnedPlanNodes?: number; returnedPlanLinks?: number; planFragment?: { nodeId: string; start: number; end: number; total: number }; networkFragment?: Omit<CanonNetworkFragment, 'text'>; returnedNetworkRecords?: number; planRevision?: number | null; history?: Omit<CanonHistoryBody, 'items'>; skipped: CanonSkippedEntry[]; incomplete: boolean; nextCursor: string | null; truncated: boolean } |
  { kind: 'source'; query: CanonSourceQuery; start: number; end: number }
);
export interface CanonReadManifest {
  scope: CanonReadScope;
  /** All entries in this immutable snapshot; some may be outside this audience. */
  totalEntries: number;
  /** Exact host seed plus successfully returned entries. No unreturned matches. */
  entries: CanonEntry[];
  /** Full evidence spans are included as source windows, plus explicit source pages. */
  windows: CanonSourceWindow[];
  reads: CanonReadDetail[];
  /** Separately keyed by assertion/version; never flattened into current entry IDs. */
  assertions?: TemporalInterpretation[];
  /** Complete actual nodes or assembled source fragments. Skipped IDs grant no access. */
  planNodes?: PlanNode[];
  planLinks?: PlanLink[];
  /** Complete actual returned records. Endpoints, counts and skipped IDs grant no mutation authority. */
  networkRecords?: NetworkRecord[];
}
export interface CanonScopeSummary {
  id: string; sequence: number; operation: CanonOperation; checkKind: CheckKind | null;
  chapter: number; canonRevision: number; createdAt: number; sealed: boolean;
  seedCount: number; readCount: number; providedEntryCount: number; resultUnits: number;
  providedAssertionCount?: number;
  providedPlanNodeCount?: number;
  providedPlanLinkCount?: number;
  providedNetworkRecordCount?: number;
  binding?: { kind: 'candidate' | 'report' | 'plan' | 'coverage'; id: string | number };
}
export interface CanonStoreApi {
  beginCanonReadScope(lease: Lease, input: BeginCanonReadScope): CanonReadScope;
  readCanon(lease: Lease, scopeId: string, query: CanonQuery): CanonReadPage;
  readCanonSource(lease: Lease, scopeId: string, query: CanonSourceQuery): CanonSourcePage;
  getCanonReadManifest(projectId: string, scopeId: string): CanonReadManifest;
  listCanonReadSummaries(projectId: string, jobId: string, options?: { before?: number; limit?: number }): CanonReadSummary[];
  listCanonReadScopes(projectId: string, jobId: string, options?: { before?: number; limit?: number }): CanonScopeSummary[];
}
export const CANON_READ_LIMITS = Object.freeze({ maxCalls: 24, maxPageUnits: 8000, maxTotalUnits: 48000, maxSourceUnits: 4000 });
export const MAX_CANON_SEED_UNITS = 12000;
/** Exact or contained source window; never turns knowledge of one source ID into whole-book access. */
export function spanInWindows(span: SourceSpan, windows: CanonSourceWindow[]): boolean {
  return windows.some(window => window.revisionId === span.revisionId && span.start >= window.start && span.end <= window.end &&
    [...window.text].slice(span.start - window.start, span.end - window.start).join('') === span.quote);
}
