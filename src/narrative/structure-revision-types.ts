import type { Candidate, SourceSpan } from '../core/types.js';
import type { CreationDesignRef } from '../creation/types.js';
import type { FuturePlanPatch, PlanProtection } from './future-planning-types.js';
import type { PlanPatchAuthority, PlanPatchLimits } from './plan-patch.js';
import type { NarrativePlan } from './types.js';

export interface StructureRevisionOriginal {
  chapter: number; candidateId: string; textHash: string;
  canonRevision: number; baseCanonRevision: number; codePoints: number;
}
/** Host-captured official ancestry, never model-supplied state. Publication ID
 * is an optional future host binding, not a new global publication epoch. */
export interface StructureRevisionBasis {
  projectId: string; canonRevision: number; chapterCount: number; policyHash: string;
  designRef: CreationDesignRef | null; publicationId: string | null; restorationGeneration: number;
  plan: NarrativePlan; originals: StructureRevisionOriginal[];
}
export interface StructureRevisionRange extends Pick<SourceSpan, 'revisionId' | 'start' | 'end'> { textHash: string }
export interface StructureRevisionOutput {
  chapter: number; nodeId: string; seed: 'draft' | 'reuse'; sources: StructureRevisionRange[];
}
export interface StructureRevisionProposal {
  version: 'structure-revision-proposal-v1'; basisHash: string; startChapter: number;
  patches: FuturePlanPatch[]; outputs: StructureRevisionOutput[]; deletedSourceIds: string[];
}
export interface StructureRevisionLimits extends PlanPatchLimits {
  maxPatchBatches: number; maxOutputChapters: number; maxSourceRanges: number;
  maxManifestCodePoints: number; maxManifestBytes: number;
}
/** The runtime/archive adapter reconstructs these from actual retained reads.
 * This pure module checks their content; JSON alone cannot prove delivery.
 * Resolve only the frozen originals, never an arbitrary current candidate. */
export interface StructureRevisionAuthority {
  nodeNamespace: string; limits: StructureRevisionLimits; protection: PlanProtection[];
  planReads: PlanPatchAuthority; sourceReads: (SourceSpan & { textHash: string })[];
  targetDesignRef: CreationDesignRef | null;
  resolveOriginal(candidateId: string): Pick<Candidate, 'id' | 'projectId' | 'chapter' | 'text' | 'textHash' | 'baseCanonRevision'> | undefined;
}
export interface StructureRevisionManifest {
  version: 'structure-revision-manifest-v1'; basisHash: string;
  proposal: StructureRevisionProposal; nodeNamespace: string; limits: StructureRevisionLimits;
  targetDesignRef: CreationDesignRef | null; protectionHash: string; readSetHash: string;
  planHash: string; outputs: StructureRevisionOutput[]; finalChapterCount: number;
  futureChapters: { chapter: number; nodeId: string }[]; planAffectedChapters: number[];
  manuscriptRange: { startChapter: number; endChapter: number } | null; hash: string;
}
