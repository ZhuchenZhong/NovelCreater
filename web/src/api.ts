import type { Session } from './types';

let sessionPromise: Promise<Session> | undefined;
export class ApiError extends Error {
  constructor(public readonly code: string, message: string) { super(message); }
}
export function session(): Promise<Session> {
  sessionPromise ??= fetch('/api/session', { cache: 'no-store' }).then(async response => {
    if (!response.ok) throw new ApiError('SESSION', '无法连接本机工作台，请确认服务正在运行。');
    return await response.json() as Session;
  }).catch(error => { sessionPromise = undefined; throw error; });
  return sessionPromise;
}
export async function api<T>(path: string, options: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const response = await authenticatedFetch(path, {
    method: options.method ?? 'GET', cache: 'no-store', signal: options.signal,
    headers: options.body === undefined ? {} : { 'Content-Type': 'application/json' },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  const result = await response.json();
  if (!response.ok) throw new ApiError(result.error?.code ?? 'REQUEST', result.error?.message ?? '操作未完成，请稍后重试。');
  return result as T;
}
export async function authenticatedFetch(path: string, options: RequestInit = {}): Promise<Response> {
  const { token } = await session();
  const headers = new Headers(options.headers); headers.set('X-Novel-Session', token);
  const response = await fetch(`/api${path}`, { ...options, headers, cache: 'no-store' });
  if (response.status === 403) sessionPromise = undefined;
  return response;
}
const errorMessages: Record<string, string> = {
  STAGES_UNAVAILABLE: '找不到原来的模型分工。请检查本机数据目录，或取消这批任务再重新选择模型。',
  DESK_CONFLICT: '另一处已经修改了草稿。请先下载手上的版本，再重新打开。',
  DESK_CHANGED: '稿件版本已变动。请重新打开作品。',
  BOOK_VISUAL_REQUIREMENT_DESCRIPTION_REQUIRED: '这张必需参考图没有明确的作者要求，无法核查；请补充要求并在创作设计中采用相应材料版本。',
};
export const messageOf = (error: unknown) => error instanceof ApiError ? errorMessages[error.code] ?? error.message : '暂时无法连接本机服务，请检查服务状态后重试。';
export const projectPath = (projectId: string) => `/projects/${encodeURIComponent(projectId)}`;
