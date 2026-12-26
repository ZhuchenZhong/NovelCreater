import type { CanonEntry, DependencyEdge, DependencyNode, SourceSpan } from '../core/types.js';
import type { TemporalPoint, TemporalState, TemporalTarget, TimeFrame } from '../temporal/types.js';
import type { NetworkTarget } from '../network/types.js';
import type { CreationDesignRef } from '../creation/types.js';

export type ActorIdentity = { kind: 'entity'; target: NetworkTarget } | { kind: 'unbound'; reason: 'new' | 'unresolved' };
export interface SceneActor { id: string; desire: string; identity?: ActorIdentity }
export type ActorIdentityMode = 'stable-v1';
export interface ActorBinding { actorId: string; entityId: string | null }

/** A plan is author intent only. No field in this tree asserts an event occurred. */
interface PlanBase {
  id: string;
  parentId: string | null;
  order: number;
  title: string;
  intent: string;
}
export type PlanNode =
  | (PlanBase & { kind: 'book' | 'volume' })
  | (PlanBase & { kind: 'chapter'; chapter: number; targetCharacters: number })
  | (PlanBase & {
      kind: 'scene';
      /** Host-defined ordinal in story time, independent of narrative chapter order. */
      storyTime: number;
      actors: SceneActor[];
      viewpoint: string | null;
      intendedChange: string;
      requiredMemoryIds: string[];
      timeFrame?: TimeFrame;
      requiredAssertions?: TemporalTarget[];
    });
export interface PlanLink {
  from: string;
  to: string;
  relation: 'causes' | 'enables' | 'setup-payoff';
}
export interface NarrativePlan {
  id: string;
  projectId: string;
  revision: number;
  createdAgainstCanonRevision: number;
  nodes: PlanNode[];
  links: PlanLink[];
  /** Host-owned immutable opening design; never a canon fact. */
  creationRef?: CreationDesignRef;
  /** Host-owned structural origin. Later plan revisions may retain this
   * reference; the publication receipt identifies the exact initial plan. */
  structureRevision?: { preparationId: string; manifestHash: string };
}
export type ScenePlan = Extract<PlanNode, { kind: 'scene' }>;
export interface SceneSelection {
  path: PlanNode[]; scene: ScenePlan; chapter: number;
  /** Transitive planned predecessors and their hierarchy ancestors, for host invalidation. */
  readNodes: PlanNode[];
  links: PlanLink[];
}

/** Additional retrieval metadata; the CanonEntry remains the existing domain type. */
export interface NarrativeMemory {
  entry: CanonEntry;
  entityIds: string[];
  /** First narrative chapter in which this information was available in accepted text. */
  availableFromChapter: number;
  /** Optional world-time interval [from, until), not a narrative chapter interval. */
  validDuring?: { from: number; until?: number };
  /** If selected, these entries must be included together; no dangling support. */
  dependsOn: string[];
}
export interface NarrativeMemorySnapshot {
  projectId: string;
  canonRevision: number;
  items: NarrativeMemory[];
}
/** Host-owned replay boundary. The historical snapshot is never relabelled as the official head. */
export interface NarrativeRevisionScope {
  kind: 'revision';
  scopeId: string;
  targetChapter: number;
  originalChapterCount: number;
  officialCanonRevision: number;
  officialPlanRevision: number | null;
  workingCanonRevision: number;
  planRevision: number;
  structure?: { preparationId: string; manifestHash: string; finalChapterCount: number; initialPlanRevision: number };
}
export interface NarrativeSource {
  projectId: string;
  revisionId: string;
  chapter: number;
  accepted: boolean;
  text: string;
  /** Required in replay: host resolved this revision within the exact staged prefix. */
  scopeId?: string;
}
export interface ContextBudget {
  /** Covers the serialized package text plus reservedUnits. */
  maxUnits: number;
  /** Reserve outside this package for system/tools/history/output; owned by the host. */
  reservedUnits: number;
  /** Caps optional root candidates; each may bring dependencies. Required entries are never silently capped. */
  maxOptionalCandidates?: number;
}
export interface ContextMeter {
  id: string;
  unit: 'unicode-code-points' | 'tokens';
  /** Must deterministically count the entire supplied string. Use the actual tokenizer for tokens. */
  count(text: string): number;
}
export interface SceneContextInput {
  projectId: string;
  plan: NarrativePlan;
  sceneId: string;
  memory: NarrativeMemorySnapshot;
  temporal?: TemporalState;
  /** New host compilation only; absent for byte-compatible historical replay. */
  actorIdentityMode?: ActorIdentityMode;
  contract: string;
  budget: ContextBudget;
  query?: string;
  staleMemoryIds?: string[];
  stalePlanNodeIds?: string[];
  meter?: ContextMeter;
  /** Set only by a trusted host after checking its persisted revision job and official fence. */
  revisionScope?: NarrativeRevisionScope;
  /** Host resolver must read an immutable accepted revision from this project snapshot. */
  resolveSource(revisionId: string): NarrativeSource | undefined;
}
export interface SelectedMemory {
  id: string;
  entryId?: string;
  assertion?: TemporalTarget;
  layer: CanonEntry['layer'];
  entryHash: string;
  reasons: string[];
  dependsOn: string[];
  evidence: SourceSpan[];
}
export interface ContextManifest {
  version: 'scene-context-v1' | 'scene-context-v2' | 'scene-context-v3';
  actorBindings?: ActorBinding[];
  point?: TemporalPoint;
  temporalBasisHash?: string;
  projectId: string;
  planId: string;
  planRevision: number;
  canonRevision: number;
  sceneId: string;
  chapter: number;
  revisionScope?: NarrativeRevisionScope;
  planReads: { id: string; hash: string }[];
  planDependencies: { from: string; to: string }[];
  selected: SelectedMemory[];
  sourceReads: { revisionId: string; hash: string }[];
  omitted: { id: string; reason: string }[];
  /** V2 audit details are bounded; counts include every excluded declaration. */
  omissionSummary?: { total: number; counts: Record<string, number>; detailsTruncated: boolean };
  blockers: { id: string; reason: string }[];
  budget: {
    maxUnits: number; reservedUnits: number; usedUnits: number;
    meterId: string; unit: ContextMeter['unit']; optionalCandidatesExamined: number;
  };
  textHash: string | null;
}
export interface SceneContextResult { ready: boolean; text: string | null; manifest: ContextManifest }
export interface ContextDependencies { nodes: DependencyNode[]; edges: DependencyEdge[] }
