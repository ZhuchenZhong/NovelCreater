import type { IncomingMessage, ServerResponse } from 'node:http';
import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { BookReviewRunner, BookReviewRunSettings } from './book-review-runner.js';
import { validateModelBudget } from '../core/model-usage.js';
import type { BookReviewPageQuery, CreateBookReviewTask } from '../book-closure/task-types.js';

export const bookReviewMessages: Record<string, string> = {
  BOOK_REVIEW_BUSY: '整本审读仍在运行或收尾，请暂停并等待结束。',
  BOOK_REVIEW_CONNECTION_REQUIRED: '请选择可用于整本审读的模型连接。',
  BOOK_REVIEW_NOT_FOUND: '未找到这项整本审读任务。',
  BOOK_REVIEW_SOURCE_CHANGED: '正文或设定已变化，请针对当前版本新建审读。',
  BOOK_REVIEW_BUDGET_FIXED: '这项审读的预算已经固定，恢复备份不会重置已发生的用量。',
  BOOK_REVIEW_EXECUTION_CONFLICT: '审读配置或运行状态已变化，请刷新后重试。',
  BOOK_REVIEW_NO_CHAPTERS: '请先写作或导入正文，再开始整本审读。',
  BOOK_REVIEW_LEASE_LOST: '这项审读已经暂停或由新任务接手，请刷新状态。',
  BOOK_REVIEW_TERMINAL: '这项审读已取消或来源过期，请新建任务。',
  BOOK_REVIEW_NOT_CLAIMABLE: '这项审读尚不能运行，请刷新状态。',
  BOOK_REVIEW_NOT_RESUMABLE: '这项审读当前不能继续，请查看任务状态。',
  BOOK_REVIEW_REQUEST_CONFLICT: '同一启动请求已绑定另一份审读设置，请刷新后新建任务。',
  BOOK_REVIEW_CURSOR_CHANGED: '审读列表已经变化，请从第一页重新读取。',
  BOOK_REVIEW_PAYLOAD_TOO_LARGE: '当前审读单元超出分页预算，请使用较大的单元预算重新建立任务。',
  BOOK_REVIEW_ITEM_FRAGMENT_REQUIRED: '所选来源暂时无法装入当前审读预算，请调整预算后重试。',
  BOOK_REVIEW_PAGE_LIMIT: '审读记录超出本页读取预算，请缩小分页范围。',
  BOOK_REVIEW_RESTORED: '小说已从备份恢复，请重新选择本机连接后继续。',
  SESSION_DRAIN_FAILED: '请求的清理或费用保存尚未确认完成，本次关闭或切换未完成，已保留原运行状态。',
  INVALID_BOOK_REVIEW_QUERY: '审读分页或查询参数无效。',
};
interface Host {
  store: NovelStoreApi; runner: BookReviewRunner;
  body(request: IncomingMessage): Promise<unknown>;
  shape(value: unknown, required: string[], optional?: string[]): asserts value is Record<string, unknown>;
  json(response: ServerResponse, status: number, value: unknown): void;
}
function page(url: URL): BookReviewPageQuery {
  const result: BookReviewPageQuery = {}, seen = new Set<string>();
  for (const [key, value] of url.searchParams) {
    if (!['offset', 'limit'].includes(key) || seen.has(key) || !/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value)))
      throw new DomainError('INVALID_BOOK_REVIEW_QUERY', 'Invalid page.');
    seen.add(key); result[key as keyof BookReviewPageQuery] = Number(value);
  }
  return result;
}
export function bookReviewApi(host: Host) {
  return async (request: IncomingMessage, response: ServerResponse, projectId: string, rest: string): Promise<boolean> => {
    const match = /^book-reviews(?:\/([^/]+)(?:\/(resume|pause|cancel|units|assessments|requests|issues))?)?$/u.exec(rest);
    if (!match) return false;
    const method = request.method ?? 'GET', taskId = match[1], action = match[2];
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (method === 'POST') {
      if (url.search) throw new DomainError('INVALID_BOOK_REVIEW_QUERY', 'Query parameters are not accepted here.');
      const input = await host.body(request);
      if (!taskId) {
        host.shape(input, ['requestId', 'connectionId', 'budget'], ['readingLimits', 'inventoryLimits']);
        validateModelBudget(input.budget);
        host.json(response, 200, { task: host.runner.start(projectId, input as unknown as CreateBookReviewTask & BookReviewRunSettings) }); return true;
      }
      if (action === 'resume') {
        host.shape(input, ['connectionId', 'budget']); validateModelBudget(input.budget);
        host.json(response, 200, { task: host.runner.resume(projectId, taskId, input as unknown as BookReviewRunSettings) }); return true;
      }
      if (action === 'pause' || action === 'cancel') {
        host.shape(input, []); host.json(response, 200, { task: host.runner[action](projectId, taskId) }); return true;
      }
    }
    if (method === 'GET') {
      const query = page(url);
      if (!taskId) { host.json(response, 200, host.store.listBookReviewTasks(projectId, query)); return true; }
      if (!action) {
        if (url.search) throw new DomainError('INVALID_BOOK_REVIEW_QUERY', 'No detail query.');
        const synthesis = host.store.getBookReviewSynthesis(projectId, taskId), task = host.store.getBookReviewTask(projectId, taskId);
        host.json(response, 200, { task, bookCompletionTaskId: task.bookCompletionTaskId ?? null,
          materialUpdateTaskId: host.store.getMaterialUpdateTaskIdForChild(projectId, 'review', taskId), active: host.runner.isActive(taskId),
          runtime: host.store.getBookReviewRuntime(projectId, taskId), progress: host.store.getBookReviewExecutionProgress(projectId, taskId),
          issues: synthesis ? host.store.getBookIssueReviewProgress(projectId, synthesis.id) : null,
          aggregate: synthesis ? host.store.getBookAggregateReviewProgress(projectId, synthesis.id) : null,
          repairPlanning: synthesis ? host.store.getBookRepairPlanningProgress(projectId, synthesis.id) : null,
          sources: synthesis ? host.store.getBookSourceReviewProgress(projectId, synthesis.id) : null }); return true;
      }
      if (action === 'units') { host.json(response, 200, host.store.listBookReviewUnits(projectId, taskId, query)); return true; }
      if (action === 'assessments') { host.json(response, 200, host.store.listBookReviewAssessments(projectId, taskId, query)); return true; }
      if (action === 'issues') {
        const synthesis = host.store.getBookReviewSynthesis(projectId, taskId);
        host.json(response, 200, synthesis ? host.store.listBookReviewIssueHeads(projectId, synthesis.id, query) : { items: [], total: 0, nextOffset: null }); return true;
      }
      if (action === 'requests') {
        const result = host.store.listBookReviewRequests(projectId, taskId, query);
        host.json(response, 200, { ...result, items: result.items.map(({ binding, ...row }) => ({ ...row,
          stage: binding.version === 'book-review-request-v1' ? 'leaf' : binding.stage,
          purpose: binding.version === 'book-review-request-v4' || binding.version === 'book-review-request-v3' || binding.version === 'book-review-request-v2' && binding.stage === 'synthesis' ? binding.input.scope.purpose : null,
          unitId: binding.version === 'book-review-request-v1' || binding.version === 'book-review-request-v5' ? binding.unitId : null,
          unitHash: binding.version === 'book-review-request-v1' || binding.version === 'book-review-request-v5' ? binding.unitHash : null,
          modelId: binding.metadata.modelId })) }); return true;
      }
    }
    throw new DomainError('NOT_FOUND', 'Unknown whole-book route.');
  };
}
