import type { PreparedCoverComposition } from './cover-admission.js';
import type { CoverWorkspace, CoverSourceSelection, CoverPreparedSource, CoverComposition, CoverCompositionQuery,
  CoverCompositionPage, CoverCompositionBytes, CoverBinding } from './cover-types.js';
export interface CoverStoreApi {
  getCoverWorkspace(projectId: string): CoverWorkspace;
  prepareCoverSource(projectId: string, selection: CoverSourceSelection): CoverPreparedSource;
  savePreparedCover(projectId: string, capability: PreparedCoverComposition): CoverComposition;
  getCoverComposition(projectId: string, id: string): CoverComposition;
  listCoverCompositions(projectId: string, query?: CoverCompositionQuery): CoverCompositionPage;
  getCoverCompositionBytes(projectId: string, id: string): CoverCompositionBytes;
  adoptCover(projectId: string, input: { compositionId: string; expectedRevision: number; expectedGeneration: number }): CoverBinding;
}
