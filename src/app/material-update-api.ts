import type { IncomingMessage, ServerResponse } from 'node:http';
import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import type { CreateMaterialUpdateTask } from '../creation/material-update-task-types.js';
import type { MaterialApplicationVerificationRetry } from '../creation/material-application-types.js';
import type { MaterialApplicationRunner, MaterialWorkflowExpectation } from './material-application-runner.js';
import type { materialConnectionRecovery } from './material-connection-recovery.js';

export const materialUpdateMessages: Record<string, string> = {
  MATERIAL_UPDATE_NOT_FOUND: '未找到这项材料更新，或它不属于当前小说。',
  MATERIAL_CONNECTION_UNSUPPORTED: '此历史连接不能由当前本机接入方式恢复。',
  MATERIAL_CONNECTION_NOT_RESTORABLE: '当前任务不能重建连接，请刷新状态；已有连接不会被覆盖。',
  MATERIAL_CONNECTION_MISMATCH: '请选择与历史请求服务类型、模型和协议一致的本机连接。',
  MATERIAL_CONNECTION_VERSION_EXHAUSTED: '历史连接版本已超出可恢复范围，原记录未改变。',
  MATERIAL_WORKFLOW_BUSY: '材料更新仍在运行或结算，请等待停止。',
  MATERIAL_WORKFLOW_OWNER_CHANGED: '材料更新进度已变化，请刷新后操作。',
  MATERIAL_WORKFLOW_NOT_RESUMABLE: '这项材料更新已取消，不能继续。',
  MATERIAL_WORKFLOW_EXECUTION_FAILED: '材料更新未能继续，已有材料、稿件和用量记录已保留。',
  MATERIAL_UPDATE_BUSY: '材料整理正在运行或已停止，请刷新进度。',
  MATERIAL_UPDATE_EXISTS: '本书已有未完成的材料更新，请继续或取消原任务。',
  MATERIAL_UPDATE_REQUEST_CONFLICT: '这次启动请求的内容已变化，请使用原设置重试或重新发起。',
  MATERIAL_UPDATE_CONNECTION_REQUIRED: '请选择支持材料更新的模型连接。',
  MATERIAL_UPDATE_CONNECTION_CHANGED: '本次使用的模型连接已变化，任务已停止。',
  MATERIAL_UPDATE_SOURCE_CHANGED: '这次材料更新的稿件或设定依据已改变，请重新发起。',
  MATERIAL_UPDATE_LEASE_LOST: '材料更新的执行权已变化，请刷新后继续。',
  MATERIAL_UPDATE_RESTORED: '本书已恢复到另一份备份，请刷新后继续。',
  MATERIAL_APPLICATION_EXISTS: '这本书已有材料应用任务，请继续原任务。',
  MATERIAL_APPLICATION_OWNER_CHANGED: '材料应用进度已变化，请刷新后继续。',
  MATERIAL_APPLICATION_RESTORED: '材料应用已随备份恢复，请刷新后继续。',
  MATERIAL_APPLICATION_SOURCE_CHANGED: '材料应用依据的正式稿或设定已经变化。',
  MATERIAL_APPLICATION_CONNECTION_FIXED: '材料更新及其子任务使用原定模型连接。',
  MATERIAL_APPLICATION_BUDGET_FIXED: '材料更新及其子任务共用固定总预算，不能单独重置。',
  MATERIAL_APPLICATION_HISTORY_MISSING: '材料应用缺少完整历史，请恢复较新的完整备份。',
  MATERIAL_APPLICATION_PARENT_NOT_READY: '新的设计候选尚未整理完成，不能应用。',
  MATERIAL_APPLICATION_SETTLEMENT_PENDING: '仍有请求或费用未完成结算，暂不能继续。',
  MATERIAL_APPLICATION_USAGE_UNKNOWN: '已有请求用量未知，请先处理费用与结算。',
  MATERIAL_APPLICATION_REQUEST_LIMIT: '本次材料更新的总请求预算已耗尽。',
  MATERIAL_APPLICATION_TOKEN_LIMIT: '本次材料更新的累计 token 已达到预算。',
  MATERIAL_APPLICATION_CHILD_BUSY: '材料更新的子任务仍在运行或停止中。',
  MATERIAL_APPLICATION_PLAN_BUSY: '材料改纲正在运行或等待原执行者释放。',
  MATERIAL_APPLICATION_PLAN_RECOVERY_UNAVAILABLE: '已付费的规划结果缺少可恢复依据，已停止，未自动重复请求。',
  BOOK_REVIEW_RECOVERY_UNAVAILABLE: '已有成功评审结果暂不能安全恢复，已停止，未自动重复请求。',
  BOOK_REPAIR_WORK_RECOVERY_UNAVAILABLE: '已有成功修订结果暂不能安全恢复，已停止，未自动重复请求。',
  BOOK_REPAIR_WORK_RETRY_CHANGED: '当前候选稿或核验记录已变化，请刷新后选择当前记录。',
  BOOK_REPAIR_WORK_RETRY_NOT_AVAILABLE: '当前不能新增核验尝试，请查看核验提示并先处理恢复、结算或预算限制。',
  BOOK_REPAIR_VERIFY_RETRY_CHANGED: '这次重核对应的候选稿或前次记录已经变化，请刷新。',
  BOOK_REPAIR_VERIFY_RETRY_LIMIT: '这份候选稿的两次额外核验已用完。',
};
type View = ReturnType<MaterialApplicationRunner['view']>;
/** Frequent polling does not carry source manuscripts, complete design inputs,
 * raw provider receipts or local execution capabilities. */
export function publicMaterialUpdate(view: View) {
  const { task: t, application: a, active, expectation, verificationRetry } = view;
  return { task: { id: t.id, projectId: t.projectId, requestId: t.requestId, inputHash: t.input.inputHash,
    connectionId: t.connectionId, budget: t.policy.budget, intent: t.input.intent, scope: t.input.scope,
    status: t.status, reason: t.reason, current: t.current, createdAt: t.createdAt, updatedAt: t.updatedAt },
  application: a ? { id: a.id, phase: a.phase, status: a.status, reason: a.reason, current: a.current,
    historyComplete: a.historyComplete, step: a.step ? { kind: a.step.kind, childId: a.step.childId } : null,
    usage: a.usage, publication: a.publication, createdAt: a.createdAt, updatedAt: a.updatedAt } : null,
  active, expectation, verificationRetry };
}
export function materialUpdateApi(host: { store: NovelStoreApi; runner: MaterialApplicationRunner;
  connectionRecovery?: ReturnType<typeof materialConnectionRecovery>;
  assertOtherWorkIdle(projectId: string): void;
  body(request: IncomingMessage): Promise<unknown>; shape(value: unknown, required: string[], optional?: string[]): asserts value is Record<string, unknown>;
  json(response: ServerResponse, status: number, value: unknown): void }) {
  const expectation = (value: unknown): MaterialWorkflowExpectation => {
    host.shape(value, ['task', 'application']);
    const part = (item: unknown, app = false) => {
      host.shape(item, app ? ['id', 'fence', 'restorationGeneration'] : ['fence', 'restorationGeneration']);
      if (![item.fence, item.restorationGeneration].every(n => Number.isSafeInteger(n) && Number(n) >= 0)
        || app && (typeof item.id !== 'string' || !item.id.length)) throw new DomainError('INVALID_INPUT', 'Invalid material update owner.');
    };
    part(value.task); if (value.application !== null) part(value.application, true);
    return value as unknown as MaterialWorkflowExpectation;
  };
  return async (request: IncomingMessage, response: ServerResponse, projectId: string, rest: string) => {
    const match = /^material-updates(?:\/([^/]+)(?:\/(resume|pause|cancel|progress|candidate|conflict|intake|connection|retry-repair-verification))?)?$/u.exec(rest);
    if (!match) return false;
    host.store.getProject(projectId);
    const [, taskId, action] = match, query = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams;
    const queryNames = [...query.keys()];
    if (queryNames.length && (request.method !== 'GET' || !!taskId || queryNames.some(key => !['offset', 'limit'].includes(key))
      || new Set(queryNames).size !== queryNames.length)) throw new DomainError('INVALID_INPUT', 'Invalid material update query.');
    if (request.method === 'GET') {
      if (!taskId) {
        const number = (key: string, fallback: number) => {
          const raw = query.get(key); if (raw === null) return fallback;
          if (!/^\d+$/u.test(raw) || !Number.isSafeInteger(Number(raw))) throw new DomainError('INVALID_INPUT', 'Invalid material update page.');
          return Number(raw);
        };
        const page = host.store.listMaterialUpdateTasks(projectId, { offset: number('offset', 0), limit: number('limit', 10) });
        host.json(response, 200, { ...page, items: page.items.map(t => publicMaterialUpdate(host.runner.view(projectId, t.id))) }); return true;
      }
      if (!action) { host.json(response, 200, publicMaterialUpdate(host.runner.view(projectId, taskId))); return true; }
      if (action === 'connection' && host.connectionRecovery) {
        host.json(response, 200, host.connectionRecovery.read(projectId, taskId)); return true;
      }
      if (action === 'intake') {
        host.json(response, 200, { intake: host.store.getMaterialUpdateIntakeEvidence(projectId, taskId) }); return true;
      }
      if (action === 'progress') {
        const { application } = host.runner.view(projectId, taskId);
        const { candidate, ...candidateProgress } = host.store.getMaterialUpdateProgress(projectId, taskId);
        host.json(response, 200, { candidate: { ...candidateProgress, ready: !!candidate },
          planning: application?.historyComplete ? host.store.getMaterialApplicationPlanProgress(projectId, application.id) : null }); return true;
      }
      if (action === 'candidate') {
        const candidate = host.store.getMaterialUpdateCandidate(projectId, taskId);
        host.json(response, 200, { candidate, evidence: candidate ? host.store.getMaterialUpdateDesignEvidence(projectId,
          { version: 'creation-updated-design-ref-v1', taskId, hash: candidate.hash, inputHash: candidate.inputHash }) : null }); return true;
      }
    }
    if (request.method === 'POST') {
      const input = await host.body(request);
      if (!taskId) {
        host.shape(input, ['requestId', 'changes', 'intent', 'scope', 'connectionId', 'budget']);
        if (typeof input.requestId !== 'string') throw new DomainError('INVALID_INPUT', 'Request identity required.');
        const old = host.store.getMaterialUpdateTaskByRequestId(projectId, input.requestId);
        if (old) {
          // Compare the original browser request against the frozen original,
          // even after publication changed the current official design/basis.
          if (hash({ changes: input.changes, intent: input.intent, scope: input.scope, connectionId: input.connectionId, budget: input.budget })
            !== hash({ changes: old.input.changeSet.changes, intent: old.input.intent, scope: old.input.scope,
              connectionId: old.initialConnectionId, budget: old.policy.budget })) throw new DomainError('MATERIAL_UPDATE_REQUEST_CONFLICT', 'The original request differs.');
          host.json(response, 200, publicMaterialUpdate(host.runner.view(projectId, old.id))); return true;
        }
        host.assertOtherWorkIdle(projectId);
        const frozen = host.store.prepareMaterialUpdateInput(projectId, { changes: input.changes, intent: input.intent, scope: input.scope } as Parameters<NovelStoreApi['prepareMaterialUpdateInput']>[1]);
        const value = host.runner.start(projectId, { requestId: input.requestId, input: frozen,
          connectionId: input.connectionId, budget: input.budget } as CreateMaterialUpdateTask);
        host.json(response, 200, publicMaterialUpdate(value)); return true;
      }
      if (action === 'resume' || action === 'pause' || action === 'cancel') {
        host.shape(input, ['expected']); const expected = expectation(input.expected);
        if (action === 'resume') host.assertOtherWorkIdle(projectId);
        host.json(response, 200, publicMaterialUpdate(await host.runner[action](projectId, taskId, expected))); return true;
      }
      if (action === 'retry-repair-verification') {
        host.shape(input, ['expected']);
        host.shape(input.expected, ['task', 'application', 'stepId', 'jobId', 'previousPassId', 'previousPassHash',
          'previousResultSetHash', 'currentCandidateId', 'textHash']);
        const selected = input.expected, workflow = expectation({ task: selected.task, application: selected.application });
        if (workflow.application === null) throw new DomainError('INVALID_INPUT', 'A material writer application is required.');
        host.assertOtherWorkIdle(projectId);
        host.json(response, 200, publicMaterialUpdate(host.runner.retryVerification(projectId, taskId,
          selected as unknown as MaterialApplicationVerificationRetry))); return true;
      }
      if (action === 'connection' && host.connectionRecovery) {
        host.shape(input, ['expected', 'sourceConnectionId', 'sourceVersion', 'acknowledgeUnverifiedIdentity']);
        const expected = expectation(input.expected);
        host.json(response, 200, await host.connectionRecovery.restore(projectId, taskId, { expected,
          sourceConnectionId: input.sourceConnectionId as string, sourceVersion: input.sourceVersion as number,
          acknowledgeUnverifiedIdentity: input.acknowledgeUnverifiedIdentity as true })); return true;
      }
      if (action === 'conflict') {
        host.shape(input, ['requestId', 'expected', 'value']); const expected = expectation(input.expected);
        if (host.runner.isActive(taskId) || expected.application !== null) throw new DomainError('MATERIAL_WORKFLOW_BUSY', 'Stop candidate work before resolving a conflict.');
        host.store.resolveMaterialUpdateConflict(projectId, taskId, { requestId: input.requestId as string, expected: expected.task, value: input.value });
        host.json(response, 200, publicMaterialUpdate(host.runner.view(projectId, taskId))); return true;
      }
    }
    throw new DomainError('NOT_FOUND', 'Unknown material update route.');
  };
}
