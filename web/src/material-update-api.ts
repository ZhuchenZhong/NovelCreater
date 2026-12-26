import type { CreationMaterialChange } from '../../src/creation/material-change-types';
import type { CreationMaterialUpdateCandidate, CreationMaterialUpdateScope } from '../../src/creation/material-update-types';
import type { MaterialUpdateDesignEvidence } from '../../src/creation/material-update-design';
import type { MaterialUpdateProgress, MaterialUpdateTask, MaterialUpdateExpectation } from '../../src/creation/material-update-task-types';
import type { MaterialApplication, MaterialApplicationExpectation, MaterialApplicationVerificationRetryState } from '../../src/creation/material-application-types';
import type { MaterialApplicationPlanProgress } from '../../src/creation/material-application-plan-types';
import type { MaterialUpdateIntakeResult } from '../../src/creation/material-update-intake-types';
import type { MaterialConstraintConflict } from '../../src/creation/types';
import type { Budget } from './types';
import { api, ApiError, messageOf, projectPath } from './api';
import type { ConnectionRecoveryView } from './connection-recovery';

export interface MaterialUpdateView {
  task: Pick<MaterialUpdateTask, 'id' | 'projectId' | 'requestId' | 'connectionId' | 'status' | 'reason' | 'current' | 'createdAt' | 'updatedAt'> & {
    inputHash: string; budget: Budget; intent: string; scope: CreationMaterialUpdateScope;
  };
  application: (Pick<MaterialApplication, 'id' | 'phase' | 'status' | 'reason' | 'current' | 'historyComplete' | 'usage' | 'publication' | 'createdAt' | 'updatedAt'> & {
    step: { kind: 'review' | 'write'; childId: string } | null;
  }) | null;
  active: boolean;
  verificationRetry: MaterialApplicationVerificationRetryState | null;
  expectation: { task: MaterialUpdateExpectation; application: ({ id: string } & MaterialApplicationExpectation) | null };
}
export interface MaterialUpdatePage { items: MaterialUpdateView[]; total: number; nextOffset: number | null }
export interface StartMaterialUpdate {
  requestId: string; changes: CreationMaterialChange[]; intent: string;
  scope: CreationMaterialUpdateScope; connectionId: string; budget: Budget;
}
export interface MaterialUpdateProgressView {
  candidate: Omit<MaterialUpdateProgress, 'candidate'> & { ready: boolean };
  planning: MaterialApplicationPlanProgress | null;
}
export interface MaterialUpdateCandidateView { candidate: CreationMaterialUpdateCandidate | null; evidence: MaterialUpdateDesignEvidence | null }
export interface MaterialUpdateIntakeView { intake: { results: MaterialUpdateIntakeResult[]; conflicts: MaterialConstraintConflict[] } }
export type MaterialConnectionRecoveryView = ConnectionRecoveryView<MaterialUpdateView['expectation']>;
export const materialUpdatesPath = (projectId: string) => `${projectPath(projectId)}/material-updates`;
export const materialUpdatePath = (projectId: string, taskId: string) => `${materialUpdatesPath(projectId)}/${encodeURIComponent(taskId)}`;
export function listMaterialUpdates(projectId: string, offset: number, signal?: AbortSignal) {
  return api<MaterialUpdatePage>(`${materialUpdatesPath(projectId)}?offset=${offset}&limit=10`, { signal });
}
export function materialUpdateError(error: unknown) {
  return error instanceof ApiError ? `${messageOf(error)}（${error.code}）` : messageOf(error);
}
export function materialUpdateStatus(view: MaterialUpdateView) {
  if (view.application?.status === 'applied' && view.application.publication) return '本次更新已正式采用';
  const status = view.application?.status ?? view.task.status;
  if (view.active && status !== 'running' && status !== 'queued' && status !== 'ready') return '正在停止或等待结算';
  if (status === 'cancelled') return '已取消';
  if (status === 'blocked') return '需要处理';
  if (status === 'stale') return '创作依据已变化';
  if (status === 'paused') return '已暂停';
  if (!view.active) return '等待继续执行';
  return '后台进行中';
}
export function materialUpdateStage(view: MaterialUpdateView) {
  if (view.application) return { 'impact-review': '检查对已有故事的影响', planning: '调整全书规划', writing: '重写并核查受影响的章节',
    applied: view.application.publication?.writerJobId || view.application.publication?.version === 'material-application-publication-v2'
      ? '正式设计、规划与正文已切换' : '正式设计与规划已切换' }[view.application.phase];
  return view.task.status === 'ready' ? '新设计候选已就绪 · 尚未正式采用' : '整理材料与构思新设计';
}
