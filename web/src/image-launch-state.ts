import { useSyncExternalStore } from 'react';
import type { ImageTask } from '../../src/images/types';
import { ApiError, authenticatedFetch, projectPath } from './api';

// A browser-page guard, not server idempotency. Only an opaque launch marker is
// persisted; prompts, references, credentials and manuscript text never are.
type Marker = { version: 1; id: string; status: 'pending' | 'uncertain' };
export interface ImageLaunchState { phase: 'clear' | 'pending' | 'uncertain' | 'unavailable'; snapshot: string }
const listeners = new Set<() => void>(), active = new Set<string>();
const key = (projectId: string) => `novelcreater:image-launch:${encodeURIComponent(projectId)}`;
const notify = () => { for (const listener of listeners) listener(); };
function marker(raw: string): Marker | null {
  try {
    const value = JSON.parse(raw) as Marker;
    return value?.version === 1 && typeof value.id === 'string' && /^[0-9a-f-]{36}$/u.test(value.id)
      && ['pending', 'uncertain'].includes(value.status) ? value : null;
  } catch { return null; }
}
function snapshot(projectId: string): string {
  try {
    const raw = sessionStorage.getItem(key(projectId));
    if (raw === null) return '';
    const value = marker(raw);
    return `${value && active.has(value.id) ? 'pending' : 'uncertain'}:${raw}`;
  } catch { return 'unavailable'; }
}
function subscribe(listener: () => void) {
  listeners.add(listener); window.addEventListener('storage', listener);
  return () => { listeners.delete(listener); window.removeEventListener('storage', listener); };
}
export function useImageLaunchState(projectId: string): ImageLaunchState {
  const value = useSyncExternalStore(subscribe, () => snapshot(projectId), () => 'unavailable');
  return { phase: value === '' ? 'clear' : value === 'unavailable' ? 'unavailable' : value.startsWith('pending:') ? 'pending' : 'uncertain', snapshot: value };
}
function begin(projectId: string): Marker {
  if (snapshot(projectId) !== '') throw new ApiError('IMAGE_LAUNCH_UNCONFIRMED', '此前图片任务的启动尚未确认，请先核对最新任务列表。');
  const value: Marker = { version: 1, id: crypto.randomUUID(), status: 'pending' }, raw = JSON.stringify(value);
  try {
    sessionStorage.setItem(key(projectId), raw);
    if (sessionStorage.getItem(key(projectId)) !== raw) throw Error('Marker was not retained.');
  } catch {
    notify(); throw new ApiError('IMAGE_LAUNCH_STORAGE', '无法保存本次启动记录，尚未发送生成请求。请检查浏览器存储后重试。');
  }
  active.add(value.id); notify(); return value;
}
function finish(projectId: string, value: Marker, confirmed: boolean) {
  active.delete(value.id);
  try {
    const raw = sessionStorage.getItem(key(projectId));
    if (raw !== null && marker(raw)?.id === value.id) {
      if (confirmed) sessionStorage.removeItem(key(projectId));
      else sessionStorage.setItem(key(projectId), JSON.stringify({ ...value, status: 'uncertain' }));
    }
  } catch { /* An inaccessible or retained marker continues to block new starts. */ }
  notify();
}

/** A definite response updates the marker even after the originating UI unmounts. */
export async function launchImageTask(projectId: string, body: unknown): Promise<ImageTask> {
  const operation = begin(projectId); let confirmed = false;
  try {
    const response = await authenticatedFetch(`${projectPath(projectId)}/image-tasks`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) {
      confirmed = response.status >= 400 && response.status < 500;
      const result = await response.json().catch(() => null);
      throw new ApiError(result?.error?.code ?? 'REQUEST', result?.error?.message ?? '图片任务未能启动，请检查任务列表。');
    }
    const result = await response.json() as { task?: ImageTask };
    if (!result.task || typeof result.task.id !== 'string' || !result.task.id || result.task.projectId !== projectId) throw new ApiError('REQUEST', '启动回执不完整，请先核对最新图片任务。');
    confirmed = true; return result.task;
  } catch (reason) {
    if (!confirmed) throw new ApiError('IMAGE_LAUNCH_UNCONFIRMED', '启动结果尚未确认，请先核对最新图片任务，避免重复生成。');
    throw reason;
  } finally { finish(projectId, operation, confirmed); }
}

/** Caller must have successfully shown the latest, unpaginated task list. */
export function acknowledgeImageLaunch(projectId: string, checkedSnapshot: string): void {
  const current = snapshot(projectId);
  if (!current.startsWith('uncertain:') || current !== checkedSnapshot) throw new ApiError('IMAGE_LAUNCH_CHANGED', '启动状态已变化，请重新读取最新任务后再确认。');
  try {
    sessionStorage.removeItem(key(projectId));
    if (sessionStorage.getItem(key(projectId)) !== null) throw Error('Marker was not cleared.');
  } catch { throw new ApiError('IMAGE_LAUNCH_STORAGE', '无法更新启动记录，暂不能新建图片任务。'); }
  notify();
}
