import type { IncomingMessage, ServerResponse } from 'node:http';
import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { BookCompletionRunner } from './book-completion-runner.js';
import type { CreateBookCompletion, BookCompletionVerificationRetry, BookCompletionCreationRestartInput } from '../book-closure/completion-types.js';
import type { bookCompletionConnectionRecovery } from './book-completion-connection-recovery.js';

export const bookCompletionMessages: Record<string, string> = {
  BOOK_COMPLETION_CONNECTION_UNSUPPORTED: '此历史连接不能由当前本机接入方式恢复。',
  BOOK_COMPLETION_CONNECTION_NOT_RESTORABLE: '当前任务不能重建连接，请刷新状态；已有连接不会被覆盖。',
  BOOK_COMPLETION_CONNECTION_MISMATCH: '请选择与历史请求服务类型、模型和协议一致的本机连接。',
  BOOK_COMPLETION_CONNECTION_VERSION_EXHAUSTED: '历史连接版本已超出可恢复范围，原记录未改变。',
  BOOK_COMPLETION_BUSY: '整书任务仍在运行或结算，请等待停止。',
  BOOK_COMPLETION_EXISTS: '这本小说已有整书任务，请继续或取消原任务。',
  BOOK_COMPLETION_HISTORY_MISSING: '恢复的进度缺少已经发生的子任务；已保留历史用量，请恢复较新的完整备份。',
  BOOK_COMPLETION_REQUEST_LIMIT: '整书任务的总请求预算已耗尽。',
  BOOK_COMPLETION_BUDGET_FIXED: '整书任务及其子任务使用固定总预算，不能单独重置。',
  BOOK_COMPLETION_CONNECTION_FIXED: '这项整书任务使用原定模型连接，请选择相同连接恢复。',
  BOOK_COMPLETION_REQUEST_CONFLICT: '这次启动请求的设置已变化，请查看原任务或重新打开创建表单。',
  BOOK_COMPLETION_TOKEN_LIMIT: '整书任务的累计 token 已达到预算阈值。',
  BOOK_COMPLETION_USAGE_UNKNOWN: '已有请求的用量未知，请先处理费用与结算。',
  BOOK_COMPLETION_SETTLEMENT_PENDING: '子任务的请求或费用还未完成结算，暂不能进入下一轮。',
  BOOK_COMPLETION_NOT_RESUMABLE: '这项整书任务当前不能继续。',
  BOOK_COMPLETION_OWNER_CHANGED: '任务状态已变化，请刷新。',
  BOOK_COMPLETION_RESTORED: '小说已恢复到另一份进度，请刷新后继续恢复的任务。',
  BOOK_COMPLETION_REPAIR_SOURCE_CHANGED: '修订依据与原始评审记录不一致，已停止执行，请检查备份和评审记录。',
  BOOK_COMPLETION_INPUT_LIMIT: '修订上下文过大，任务已保留全部问题并停止，未截断内容。',
  BOOK_INTENT_INPUT_LIMIT: '本次写作判断的完整上下文超出容量，任务已暂停并保留原稿与资料。',
  BOOK_INTENT_SCOPE_CHANGED: '写作判断所依据的稿本或设定已改变，需要重新判断。',
  BOOK_INTENT_RAW_REQUIRED: '没有可用于本次判断的原始模型回执，任务已停止。',
  BOOK_COMPLETION_INTENT_SOURCE_CHANGED: '续写依据与已保存的模型判断不一致，任务已停止。',
  BOOK_REPAIR_WORK_RETRY_CHANGED: '核验记录或任务状态已变化，请刷新后重新选择。',
  BOOK_REPAIR_WORK_RETRY_NOT_AVAILABLE: '当前候选稿暂不能重新核验，请查看任务中的原因。',
  BOOK_REPAIR_WORK_RETRY_LIMIT: '这份候选稿的两次额外核验已用完。',
  BOOK_REPAIR_WORK_NOT_FOUND: '所选核验记录已不存在，请刷新后重新选择。',
  BOOK_REPAIR_WORK_INVALID: '核验记录或重试参数无效，请刷新后重新选择。',
  BOOK_REPAIR_VERIFY_RETRY_CHANGED: '核验记录或候选稿已经变化，请刷新后重新选择。',
  BOOK_REPAIR_VERIFY_RETRY_LIMIT: '这份候选稿的两次额外核验已用完。',
  BOOK_REPAIR_VERIFY_RETRY_REQUIRED: '请从整书任务中选择明确的重新核验操作。',
};
export function bookCompletionApi(host: { store: NovelStoreApi; runner: BookCompletionRunner;
  connectionRecovery?: ReturnType<typeof bookCompletionConnectionRecovery>;
  body(request: IncomingMessage): Promise<unknown>; shape(value: unknown, required: string[], optional?: string[]): asserts value is Record<string, unknown>;
  json(response: ServerResponse, status: number, value: unknown): void }) {
  return async (request: IncomingMessage, response: ServerResponse, projectId: string, rest: string) => {
    const match = /^book-completions(?:\/([^/]+)(?:\/(resume|pause|cancel|retry-repair-verification|connection|creation\/restart))?)?$/u.exec(rest); if (!match) return false;
    const [, taskId, action] = match, url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.search) throw new DomainError('INVALID_INPUT', 'No query parameters.');
    if (taskId && action === 'creation/restart' && request.method === 'GET') {
      const restart = host.store.getBookCompletionCreationRestart(projectId, taskId);
      const describe = (value: ReturnType<NovelStoreApi['getMaterialVersion']>) => ({
        source: { materialId: value.materialId, version: value.version, hash: value.hash }, title: value.title, purpose: value.purpose,
      });
      host.json(response, 200, { restart,
        currentMaterials: restart?.restart.selectedSources.map(ref => describe(host.store.getMaterialVersion(projectId, ref))) ?? [],
        selectedMaterials: restart ? host.store.getSelectedMaterials(projectId).map(describe) : [] }); return true;
    }
    if (taskId && action === 'connection' && request.method === 'GET' && host.connectionRecovery) {
      host.json(response, 200, host.connectionRecovery.read(projectId, taskId)); return true;
    }
    if (request.method === 'GET' && !action) {
      host.json(response, 200, taskId ? { task: host.store.getBookCompletion(projectId, taskId), active: host.runner.isActive(taskId), latestRepair: host.store.getBookCompletionLatestRepair(projectId, taskId),
        verificationRetry: host.store.getBookCompletionVerificationRetry(projectId, taskId),
        localPublicationReady: host.store.getBookCompletionLocalPublicationReady(projectId, taskId) }
        : { items: host.store.listBookCompletions(projectId) }); return true;
    }
    if (request.method === 'POST') {
      const input = await host.body(request);
      if (!taskId) {
        host.shape(input, ['requestId', 'connectionId', 'budget', 'maxRepairRounds', 'maxNoProgressRounds'], ['goal']);
        host.json(response, 200, { task: host.runner.start(projectId, input as unknown as CreateBookCompletion) }); return true;
      }
      if (action === 'creation/restart') {
        host.shape(input, ['expected', 'restart']);
        host.shape(input.expected, ['fence', 'generation', 'stepId', 'stepHash', 'jobId']);
        host.shape(input.restart, ['requestId', 'expected', 'project', 'sources']);
        const result = host.runner.restartCreation(projectId, taskId, input as unknown as BookCompletionCreationRestartInput);
        host.json(response, 200, { task: result.task, replayed: result.replayed }); return true;
      }
      if (action === 'connection' && host.connectionRecovery) {
        host.shape(input, ['expected', 'sourceConnectionId', 'sourceVersion', 'acknowledgeUnverifiedIdentity']);
        host.shape(input.expected, ['fence', 'generation']);
        const { fence, generation } = input.expected;
        if (!Number.isSafeInteger(fence) || Number(fence) < 0 || !Number.isSafeInteger(generation) || Number(generation) < 0)
          throw new DomainError('INVALID_INPUT', 'Provide the exact completion task version.');
        host.json(response, 200, await host.connectionRecovery.restore(projectId, taskId, {
          expected: { fence: fence as number, generation: generation as number }, sourceConnectionId: input.sourceConnectionId as string,
          sourceVersion: input.sourceVersion as number, acknowledgeUnverifiedIdentity: input.acknowledgeUnverifiedIdentity as true,
        })); return true;
      }
      if (action === 'resume' || action === 'pause' || action === 'cancel') { host.shape(input, []); host.json(response, 200, { task: await host.runner[action](projectId, taskId) }); return true; }
      if (action === 'retry-repair-verification') {
        host.shape(input, ['fence', 'generation', 'stepId', 'jobId', 'previousPassId', 'previousPassHash', 'previousResultSetHash', 'currentCandidateId', 'textHash']);
        host.json(response, 200, { task: host.runner.retryVerification(projectId, taskId, input as unknown as BookCompletionVerificationRetry) }); return true;
      }
    }
    throw new DomainError('NOT_FOUND', 'Unknown completion route.');
  };
}
