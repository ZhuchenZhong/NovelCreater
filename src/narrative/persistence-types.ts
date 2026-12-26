import type { ContextBudget, ContextManifest, NarrativeRevisionScope, PlanLink, PlanNode } from './types.js';
import type { CreationDesignRef } from '../creation/types.js';

/** Model supplies story structure; trusted host supplies identity and revision numbers. */
export interface NarrativePlanDraft {
  nodes: PlanNode[];
  links: PlanLink[];
  baseCanonRevision: number;
  expectedRevision: number | null;
}
export interface JobPlanBinding {
  mode: 'required' | 'legacy' | 'source';
  planId: string | null;
  planRevision: number | null;
}
export interface ChapterContextManifest {
  version: 'chapter-context-v1';
  sceneManifests: ContextManifest[];
  budget: { maxUnits: number; reservedUnits: number; usedUnits: number; meterId: 'unicode-code-points-v1'; unit: 'unicode-code-points' };
  blockers: { id: string; reason: string }[];
  textHash: string | null;
  revisionScope?: NarrativeRevisionScope;
  creationRef?: CreationDesignRef;
}
export interface ChapterNarrativeContext {
  id: string;
  projectId: string;
  jobId: string;
  chapter: number;
  planId: string;
  planRevision: number;
  canonRevision: number;
  policyHash: string;
  ready: boolean;
  text: string | null;
  manifest: ChapterContextManifest;
  createdAt: number;
  /** Mutable validity metadata; the stored context payload and text remain immutable. */
  staleReason: string | null;
}
export interface CompileChapterContextOptions { budget: ContextBudget }
export interface NarrativeImpact {
  nodeIds: string[];
  contextIds: string[];
  candidateIds: string[];
  acceptedChapters: number[];
  unknownIds: string[];
}
