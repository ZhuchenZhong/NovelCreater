import { ApiError, authenticatedFetch, projectPath } from './api';

export async function backupResponse<T>(response: Response): Promise<T> {
  const result = await response.json();
  if (!response.ok) throw new ApiError(result.error?.code ?? 'BACKUP', result.error?.message ?? '备份操作未完成，请重试。');
  return result as T;
}

export async function inspectBackup<T>(file: File, signal: AbortSignal, inspectionId: string): Promise<T> {
  if (!file.size) throw new ApiError('EMPTY_BACKUP', '这个文件没有内容，请选择完整的小说备份。');
  return backupResponse<T>(await authenticatedFetch('/backups/inspect', {
    method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Novel-Inspection': inspectionId }, body: file, signal,
  }));
}

export async function downloadAttachment(path: string, fallback: string, signal?: AbortSignal): Promise<void> {
  const response = await authenticatedFetch(path, { signal });
  if (!response.ok) { await backupResponse(response); return; }
  const disposition = response.headers.get('Content-Disposition') ?? '';
  const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
  const quoted = /filename="([^"]+)"/i.exec(disposition)?.[1];
  let filename = fallback;
  try { filename = encoded ? decodeURIComponent(encoded) : quoted ?? filename; } catch { /* Use a safe fallback for malformed headers. */ }
  filename = filename.replace(/[\\/\u0000-\u001f]/gu, '_');
  const url = URL.createObjectURL(await response.blob()), link = document.createElement('a');
  link.href = url; link.download = filename; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
}
export async function downloadBackup(projectId: string, signal?: AbortSignal): Promise<void> { return downloadAttachment(`${projectPath(projectId)}/backup`, '小说.novelbackup', signal); }
