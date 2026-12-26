import type { summarizeReadingReviews } from '../../src/evaluation/reading-review';
import { ApiError, api, authenticatedFetch, projectPath } from './api';

export interface ReadingPackageSummary {
  ticketId: string; packageId: string; chapter: number; contextChapters: number;
  createdAt: number; expiresAt: number; identical: boolean; firstAttempt: number; finalAttempt: number;
  sourceKind: 'append' | 'revision' | 'import'; historical: boolean;
}
export type ReadingSummary = ReturnType<typeof summarizeReadingReviews>;
export const MAX_READING_MODERATOR_BYTES = 64 * 1024 * 1024;
export const MAX_READING_REVIEW_BYTES = 1024 * 1024;
export const MAX_READING_REVIEW_TOTAL_BYTES = 8 * 1024 * 1024;
export const readingPath = (projectId: string) => `${projectPath(projectId)}/reading/packages`;
export const readingTicketPath = (projectId: string, ticketId: string) => `${readingPath(projectId)}/${encodeURIComponent(ticketId)}`;

export async function createReadingPackage(projectId: string, selection: { chapter: number; contextChapters: number; expectedCandidateId: string }, signal: AbortSignal): Promise<{ package: ReadingPackageSummary }> {
  const ticketId = crypto.randomUUID();
  try {
    const response = await authenticatedFetch(readingPath(projectId), {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Novel-Reading': ticketId }, body: JSON.stringify(selection), signal,
    });
    const result = await response.json();
    if (!response.ok) throw new ApiError(result.error?.code ?? 'READING_CREATE', result.error?.message ?? '无法准备阅读包，请稍后重试。');
    signal.throwIfAborted();
    if (result.package?.ticketId !== ticketId) throw new ApiError('READING_TICKET_MISMATCH', '阅读包编号不一致，请重新准备。');
    return result as { package: ReadingPackageSummary };
  } catch (error) { releaseReadingPackage(projectId, ticketId); throw error; }
}
export async function openReadingPackage(projectId: string, file: File, signal: AbortSignal): Promise<{ package: ReadingPackageSummary }> {
  const ticketId = crypto.randomUUID();
  if (!file.size) throw new ApiError('READING_EMPTY_FILE', '这份文件没有内容，请选择已下载的主持记录 JSON。');
  if (file.size > MAX_READING_MODERATOR_BYTES) throw new ApiError('READING_MODERATOR_TOO_LARGE', '主持记录不能超过 64 MiB。');
  if (/\.html?$/iu.test(file.name)) throw new ApiError('READING_WRONG_FILE', '这是读者页面，请选择主持记录 JSON。读者页面不含恢复汇总所需的信息。');
  try {
    const response = await authenticatedFetch(`${readingPath(projectId)}/import`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Novel-Reading': ticketId }, body: file, signal,
    });
    const result = await response.json();
    if (!response.ok) throw new ApiError(result.error?.code ?? 'READING_IMPORT', result.error?.message ?? '无法打开这份主持记录，请检查是否选择了完整的主持记录 JSON。');
    signal.throwIfAborted();
    if (result.package?.ticketId !== ticketId) throw new ApiError('READING_TICKET_MISMATCH', '阅读包编号不一致，请重新打开主持记录。');
    return result as { package: ReadingPackageSummary };
  } catch (error) { releaseReadingPackage(projectId, ticketId); throw error; }
}
export function validateReviewFiles(files: readonly File[]): void {
  if (!files.length || files.length > 100) throw new ApiError('READING_REVIEW_FILE_COUNT', '一次选择 1–100 份同一阅读包的评审 JSON。');
  if (files.some(file => !file.size || file.size > MAX_READING_REVIEW_BYTES)) throw new ApiError('READING_REVIEW_FILE_SIZE', '每份评审须有内容，且不超过 1 MiB。');
  if (files.reduce((total, file) => total + file.size, 0) > MAX_READING_REVIEW_TOTAL_BYTES) throw new ApiError('READING_REVIEW_TOTAL_SIZE', '本次评审文件合计不能超过 8 MiB，请减少文件数量。');
}
export async function readReviewFiles(files: readonly File[], signal: AbortSignal): Promise<unknown[]> {
  validateReviewFiles(files);
  const reviews: unknown[] = [];
  // Bound simultaneous allocations and allow cancellation between local file reads.
  for (const file of files) {
    signal.throwIfAborted();
    const bytes = await file.arrayBuffer(); signal.throwIfAborted();
    let value: unknown;
    try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
    catch { throw new ApiError('READING_REVIEW_JSON', '有文件无法作为 UTF-8 JSON 读取。请选择读者导出的评审 JSON，不是读者 HTML。'); }
    if (!value || typeof value !== 'object' || Array.isArray(value) || !('format' in value) || value.format !== 'novelcreater-reading-review-v1') {
      throw new ApiError('READING_REVIEW_WRONG_FILE', '请选择读者导出的评审 JSON。主持记录或读者页面不能作为评审意见上传。');
    }
    reviews.push(value);
  }
  return reviews;
}
export function collectReadingReviews(projectId: string, ticketId: string, reviews: unknown[], signal: AbortSignal) {
  return api<{ summary: ReadingSummary }>(`${readingTicketPath(projectId, ticketId)}/reviews`, { method: 'POST', body: { reviews }, signal });
}
export function releaseReadingPackage(projectId: string, ticketId: string): void {
  void api(readingTicketPath(projectId, ticketId), { method: 'DELETE' }).catch(() => undefined);
}
export function downloadReadingSummary(summary: ReadingSummary): void {
  const blob = new Blob([JSON.stringify(summary, null, 2)], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob), link = document.createElement('a');
  link.href = url; link.download = `reading-summary-${summary.packageId.replace(/[^a-zA-Z0-9_-]/gu, '_')}.json`;
  link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
