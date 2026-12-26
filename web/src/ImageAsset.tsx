import { useEffect, useState } from 'react';
import { ApiError, authenticatedFetch, messageOf } from './api';
import { downloadAttachment } from './backup-api';

/** Authenticated previews live only while this visible asset is mounted. */
export function useImagePreview(path: string) {
  const [url, setUrl] = useState(''), [error, setError] = useState('');
  useEffect(() => {
    const abort = new AbortController(); let held = '';
    setUrl(''); setError('');
    if (!path) return;
    void (async () => {
      const response = await authenticatedFetch(path, { signal: abort.signal });
      if (!response.ok) { const value = await response.json(); throw new ApiError(value.error?.code ?? 'IMAGE', value.error?.message ?? '图片未能读取。'); }
      if (response.headers.get('Content-Type') !== 'image/png') throw new ApiError('IMAGE', '图片预览格式不符。');
      const blob = await response.blob(); if (abort.signal.aborted) return;
      held = URL.createObjectURL(blob); setUrl(held);
    })().catch(reason => { if (!abort.signal.aborted) setError(messageOf(reason)); });
    return () => { abort.abort(); if (held) URL.revokeObjectURL(held); };
  }, [path]);
  return { url, error, setError };
}

export function ImageAsset({ path, alt, downloadPath, compact = false }: { path: string; alt: string; downloadPath?: string; compact?: boolean }) {
  const { url, error, setError } = useImagePreview(path);
  const [downloading, setDownloading] = useState(false);
  async function download() {
    if (!downloadPath || downloading) return; setDownloading(true); setError('');
    try { await downloadAttachment(downloadPath, '小说配图.png'); } catch (reason) { setError(messageOf(reason)); } finally { setDownloading(false); }
  }
  return <figure className={`image-asset ${compact ? 'compact' : ''}`}><div className="image-asset-canvas">{url ? <img src={url} alt={alt} onError={() => setError('图片未能显示，请重新打开。')}/> : !error ? <p role="status">正在读取图片…</p> : null}</div>{error ? <p role="alert" className="error-text">{error}</p> : null}{downloadPath ? <figcaption><button type="button" disabled={downloading} onClick={() => { void download(); }}>{downloading ? '正在下载…' : '下载原图'}</button></figcaption> : null}</figure>;
}
