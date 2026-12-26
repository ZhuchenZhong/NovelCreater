import type { CoverComposition, CoverCompositionPage, CoverRecipe, CoverSourceSelection, CoverWorkspace as StoredCoverWorkspace } from '../../src/images/cover-types';
import type { ImageOutputCursor } from '../../src/images/types';
import { api, projectPath } from './api';

export type { CoverRecipe, CoverComposition };
export interface CoverWorkspace {
  source: CoverSourceSelection | null; reason: StoredCoverWorkspace['status'];
  restorationGeneration: number;
  current: { composition: CoverComposition; revision: number; current: boolean } | null;
}
export const coverPath = (projectId: string) => `${projectPath(projectId)}/covers`;
/** Project a host-resolved workspace; no target identity is reconstructed here. */
export async function coverWorkspace(projectId: string, signal?: AbortSignal): Promise<CoverWorkspace> {
  const value = await api<StoredCoverWorkspace>(coverPath(projectId), { signal });
  return {
    restorationGeneration: value.restorationGeneration,
    source: value.status === 'ready' && value.backgroundBinding && value.targetHash ? { outputId: value.backgroundBinding.outputId, expectedBackgroundRevision: value.backgroundBinding.revision, targetHash: value.targetHash } : null,
    reason: value.status,
    current: value.binding && value.composition ? { composition: value.composition, revision: value.binding.revision, current: value.compositionCurrent } : null,
  };
}
export const coverHistory = (projectId: string, before?: ImageOutputCursor, signal?: AbortSignal) => api<CoverCompositionPage>(`${coverPath(projectId)}/compositions?${new URLSearchParams({ limit: '20', ...(before ? { beforeAt: String(before.createdAt), beforeId: before.id } : {}) })}`, { signal });
export const composeCover = (projectId: string, source: CoverSourceSelection, recipe: CoverRecipe) => api<{ composition: CoverComposition }>(`${coverPath(projectId)}/compositions`, { method: 'POST', body: { source, recipe } });
export const adoptCover = (projectId: string, id: string, expectedRevision: number, expectedGeneration: number) => api(`${coverPath(projectId)}/adopt`, { method: 'POST', body: { compositionId: id, expectedRevision, expectedGeneration } });
export const sameCoverSource = (a: CoverComposition['source'] | null | undefined, b: CoverSourceSelection | null | undefined) => !!a && !!b && a.outputId === b.outputId && a.targetHash === b.targetHash && a.binding.revision === b.expectedBackgroundRevision;
const sourceReasons: Record<string, string> = {
  'design-required': '先完成创作设计审定，再制作封面。',
  'background-required': '先在“新的配图”生成封面底图，并在审图通过后采用。',
  'background-stale': '底图或创作设计已变化。请为当前版本采用封面底图，再进行排版。',
};
export const coverSourceReason = (reason: string | null) => reason ? sourceReasons[reason] ?? '当前版本还没有可用于排版的已采用封面底图。历史封面仍可查看与下载。' : '请先采用当前版本的封面底图。';
