import type { IncomingMessage, ServerResponse } from 'node:http';
import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { CreateStructurePlan, StructurePlanExpectation } from '../narrative/structure-plan-types.js';
import type { StructurePlanRunner } from './structure-plan-runner.js';

export const structurePlanMessages: Record<string, string> = {
  STRUCTURE_PLAN_NOT_FOUND: '未找到这项结构改稿。',
  STRUCTURE_PLAN_EXISTS: '这本书已有未完成的结构改稿，请继续或取消原任务。',
  STRUCTURE_PLAN_BUSY: '结构改稿仍在运行或结算，请等待停止。',
  STRUCTURE_PLAN_OWNER_CHANGED: '任务进度已变化，请刷新后操作。',
  STRUCTURE_PLAN_LEASE_LOST: '这次执行的任务归属已变化，请刷新。',
  STRUCTURE_PLAN_RESTORED: '小说已恢复到另一份备份，请刷新任务。',
  STRUCTURE_PLAN_SOURCE_CHANGED: '正式稿、规划或设定已变化，请重新发起改稿。',
  STRUCTURE_PLAN_REQUEST_CONFLICT: '这次启动请求的内容发生了变化，请刷新后重新发起。',
  STRUCTURE_PLAN_CONNECTION_REQUIRED: '请选择可用的改稿模型连接。',
  STRUCTURE_PLAN_CONNECTION_CHANGED: '改稿使用的模型连接发生了变化，已停止。',
  STRUCTURE_PLAN_CONNECTION_FIXED: '规划和写作使用本次改稿原定的模型连接。',
  STRUCTURE_PLAN_BUDGET_FIXED: '规划和写作共用本次改稿的总预算，不能单独重置。',
  STRUCTURE_PLAN_REQUEST_LIMIT: '本次改稿的总请求预算已用完。',
  STRUCTURE_PLAN_TOKEN_LIMIT: '本次改稿的累计 token 已达到预算。',
  STRUCTURE_PLAN_USAGE_UNKNOWN: '已有请求的用量未知，请先查看费用记录。',
  STRUCTURE_PLAN_SETTLEMENT_PENDING: '已有请求或费用尚未完成结算。',
  STRUCTURE_PLAN_RECOVERY_UNAVAILABLE: '已有付费结果缺少完整恢复依据，已停止，未自动重复请求。',
  STRUCTURE_PLAN_HISTORY_MISSING: '改稿缺少完整执行历史，请恢复较新的完整备份。',
  STRUCTURE_PLAN_EXECUTION_FAILED: '改稿未能继续，原稿、已有结果和用量记录已保留。',
  STRUCTURE_PLAN_NOT_RESUMABLE: '当前改稿不能继续，请查看任务状态。',
  STRUCTURE_PLAN_NOT_READY: '结构方案尚未准备完成。',
};

/** Polling carries no original manuscript, complete design or raw model reply. */
export function publicStructurePlan(view: ReturnType<StructurePlanRunner['view']>) {
  const { task, adoption, usage, active, expectation } = view;
  return { task: { id: task.id, projectId: task.projectId, instruction: task.input.instruction,
    connectionId: task.input.connectionId, minimumStartChapter: task.input.minimumStartChapter,
    sourceChapterCount: task.input.basis.chapterCount, budget: task.input.budget, status: task.status,
    reason: task.reason, current: task.current, createdAt: task.createdAt, updatedAt: task.updatedAt },
    adoption: adoption ? { preparationId: adoption.preparationId, manifestHash: adoption.manifestHash,
      writerJobId: adoption.writerJobId, publicationId: adoption.publicationId } : null,
    usage, active, expectation };
}

export function structurePlanApi(host: { store: NovelStoreApi; runner: StructurePlanRunner;
  assertOtherWorkIdle(projectId: string): void;
  body(request: IncomingMessage): Promise<unknown>;
  shape(value: unknown, required: string[], optional?: string[]): asserts value is Record<string, unknown>;
  json(response: ServerResponse, status: number, value: unknown): void }) {
  const expected = (value: unknown): StructurePlanExpectation => {
    host.shape(value, ['fence', 'restorationGeneration']);
    if (![value.fence, value.restorationGeneration].every(item => Number.isSafeInteger(item) && Number(item) >= 0))
      throw new DomainError('INVALID_INPUT', 'Choose the current structure planning owner.');
    return value as unknown as StructurePlanExpectation;
  };
  return async (request: IncomingMessage, response: ServerResponse, projectId: string, rest: string) => {
    const match = /^structure-plans(?:\/([^/]+)(?:\/(resume|pause|cancel|proposal))?)?$/u.exec(rest);
    if (!match) return false;
    host.store.getProject(projectId);
    const [, id, action] = match, params = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams;
    const names = [...params.keys()];
    if (names.length && (request.method !== 'GET' || !!id && action !== 'proposal'
      || names.some(name => name !== 'offset' && name !== 'limit') || new Set(names).size !== names.length))
      throw new DomainError('INVALID_INPUT', 'Invalid structural planning query.');
    const number = (name: string, fallback: number, max: number) => {
      const value = params.get(name); if (value === null) return fallback;
      if (!/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) > max)
        throw new DomainError('INVALID_INPUT', 'Invalid structural planning page.');
      return Number(value);
    };
    if (request.method === 'GET') {
      if (!id) {
        const page = host.store.listStructurePlans(projectId, { offset: number('offset', 0, 1000000), limit: number('limit', 10, 50) });
        host.json(response, 200, { ...page, items: page.items.map(task => publicStructurePlan(host.runner.view(projectId, task.id))) }); return true;
      }
      if (!action) { host.json(response, 200, publicStructurePlan(host.runner.view(projectId, id))); return true; }
      if (action === 'proposal') {
        const task = host.store.getStructurePlan(projectId, id), progress = host.store.getStructurePlanProgress(projectId, id);
        const checkpoint = progress.checkpoint, manifest = checkpoint?.manifest;
        const offset = number('offset', 0, 10000), limit = number('limit', 25, 100);
        if (limit < 1) throw new DomainError('INVALID_INPUT', 'A positive page size is required.');
        const sources = new Map(task.input.basis.originals.map(source => [source.candidateId, source.chapter]));
        const total = manifest?.outputs.length ?? 0;
        host.json(response, 200, { completedWork: progress.completedWork, status: checkpoint?.status ?? 'planning', reason: checkpoint?.reason ?? null,
          startChapter: manifest?.proposal.startChapter ?? null, sourceChapterCount: task.input.basis.chapterCount,
          finalChapterCount: manifest?.finalChapterCount ?? null, patchBatches: manifest?.proposal.patches.length ?? 0,
          deletedChapterCount: manifest?.proposal.deletedSourceIds.length ?? 0,
          items: (manifest?.outputs ?? []).slice(offset, offset + limit).map(output => ({ chapter: output.chapter, seed: output.seed,
            sourceChapters: [...new Set(output.sources.map(source => sources.get(source.revisionId)).filter((chapter): chapter is number => chapter !== undefined))] })),
          total, nextOffset: offset + limit < total ? offset + limit : null }); return true;
      }
    }
    if (request.method === 'POST') {
      const input = await host.body(request);
      if (!id) {
        host.shape(input, ['requestId', 'instruction', 'connectionId', 'budget'], ['startChapter']);
        if (typeof input.requestId !== 'string') throw new DomainError('INVALID_INPUT', 'A request identity is required.');
        if (!host.store.getStructurePlanByRequestId(projectId, input.requestId)) host.assertOtherWorkIdle(projectId);
        host.json(response, 200, publicStructurePlan(host.runner.start(projectId, input as unknown as CreateStructurePlan))); return true;
      }
      if (action === 'resume' || action === 'pause' || action === 'cancel') {
        host.shape(input, ['expected']); const expectation = expected(input.expected);
        if (action === 'resume') host.assertOtherWorkIdle(projectId);
        host.json(response, 200, publicStructurePlan(await host.runner[action](projectId, id, expectation))); return true;
      }
    }
    throw new DomainError('NOT_FOUND', 'Unknown structural planning route.');
  };
}
