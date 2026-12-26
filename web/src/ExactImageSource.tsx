import { useEffect, useState } from 'react';
import type { MaterialVersion, MaterialVersionRef } from '../../src/materials/types';
import { api, messageOf, projectPath } from './api';
import { ImageMaterialPreview } from './ImageMaterial';

/** Human preview of the frozen reference. Never substitutes the latest image,
 * creates a model read receipt, or changes a review result. */
export function ExactImageSource({ projectId, source, artifactHash, viewHash }: {
  projectId: string; source: MaterialVersionRef; artifactHash: string; viewHash: string;
}) {
  const [open, setOpen] = useState(false), [material, setMaterial] = useState<MaterialVersion>(), [error, setError] = useState('');
  useEffect(() => {
    if (!open) return;
    const stop = new AbortController(); setMaterial(undefined); setError('');
    const query = new URLSearchParams({ materialId: source.materialId, version: String(source.version), hash: source.hash });
    void api<{ material: MaterialVersion }>(`${projectPath(projectId)}/materials/version?${query}`, { signal: stop.signal }).then(value => {
      if (stop.signal.aborted) return;
      if (value.material.extraction.status !== 'prepared' || value.material.extraction.artifactHash !== artifactHash || value.material.extraction.view.hash !== viewHash) {
        setError('这个图片版本与本次引用不一致，未改用当前版本。'); return;
      }
      setMaterial(value.material);
    }).catch(reason => { if (!stop.signal.aborted) setError(messageOf(reason)); });
    return () => stop.abort();
  }, [open, projectId, source.materialId, source.version, source.hash, artifactHash, viewHash]);
  return <div><button className="text-button" onClick={() => setOpen(value => !value)}>{open ? '收起参考图' : '查看参考图'}</button>{open ? error ? <p role="alert">{error}</p> : material ? <div><strong>{material.title} · 版本 {material.version}</strong><ImageMaterialPreview material={material} base={`${projectPath(projectId)}/materials`} context="evidence"/></div> : <p>正在读取确切图片版本…</p> : null}</div>;
}
