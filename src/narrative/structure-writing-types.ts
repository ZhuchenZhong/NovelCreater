import type { Candidate, Lease } from '../core/types.js';
import type { StructureRevisionOutput } from './structure-revision-types.js';
import type { BookReviewActualWire } from '../book-closure/transport-types.js';

export interface StructureRevisionRunInput {
  version: 'structure-revision-run-v1'; requestId: string; instruction: string; targetChapter: number;
  manifestRef: { preparationId: string; hash: string }; output: StructureRevisionOutput;
}
export type StructureWritingOperation = 'draft' | 'replan' | 'review' | 'revise';
export interface StructureSourceDescriptor { version: 'structure-source-scope-v1'; id: string; hash: string }
export interface StructureWritingInput {
  operation: StructureWritingOperation; context: Record<string, unknown>;
  candidate?: Candidate; kind?: string; reports?: unknown[];
}
export interface StructureWritingScope {
  version: 'structure-writing-scope-v1'; id: string; projectId: string; jobId: string; chapter: number;
  operation: StructureWritingOperation; generation: number; revision: StructureRevisionRunInput;
  input: StructureWritingInput; contextHash: string; hash: string;
}
export interface StructureSourceQuery { callId: string; revisionId: string; start: number; limit: number }
export interface StructureSourcePage {
  version: 'structure-source-page-v1'; scopeId: string; id: string; revisionId: string; textHash: string;
  start: number; end: number; text: string; nextStart: number | null;
}
export interface StructureWritingDelivery {
  version: 'structure-writing-delivery-v1'; scopeId: string; requestId: string;
  wire: BookReviewActualWire; contextSeen: boolean; readIds: string[];
}
export interface StructureWritingHost {
  now(): number; generation(projectId: string): number; assertLease(lease: Lease): void;
  /** Verify immutable writer binding, output mapping and frozen context. Live also checks the current private head. */
  validate(scope: StructureWritingScope, live: boolean): void;
  /** Resolve an original from this exact structural writer; never a chapter-number fallback. */
  source(scope: StructureWritingScope, revisionId: string): { text: string; textHash: string };
}
export const STRUCTURE_WRITING_LIMITS = Object.freeze({ scopeBytes: 1024 * 1024, pageCodePoints: 4000,
  pageBytes: 32000, readsPerScope: 256, wireBytes: 4 * 1024 * 1024 });
