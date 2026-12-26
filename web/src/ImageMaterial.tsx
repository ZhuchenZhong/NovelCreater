import { useEffect, useState } from 'react';
import type { MaterialImageReference, MaterialVersion } from '../../src/materials/types';
import { MATERIAL_IMAGE_READ_LIMITS } from '../../src/materials/types';
import { ApiError, authenticatedFetch, messageOf } from './api';
import './image-material.css';

export const imageTargets: Record<MaterialImageReference['target'], string> = { character: '人物', scene: '场景', item: '物品', mood: '氛围', other: '其他参考' };
export const isImageMaterial = (material: Pick<MaterialVersion, 'format'>) => ['png', 'jpeg', 'webp'].includes(material.format);
export const emptyImageReference = (): MaterialImageReference => ({ target: 'other', description: '', focus: [] });

export function ImageReferenceFields({ value, change }: { value: MaterialImageReference; change: (value: MaterialImageReference) => void }) {
  // Keep incomplete input while typing; trim only when the user saves.
  const [focus, setFocus] = useState(value.focus.join('\n'));
  return <div className="image-reference-fields"><label>图片参考对象<select value={value.target} onChange={event => change({ ...value, target: event.target.value as MaterialImageReference['target'] })}>{Object.entries(imageTargets).map(([key, label]) => <option key={key} value={key}>{label}</option>)}</select></label>
    <label>图片创作说明（可选）<textarea rows={3} maxLength={2000} value={value.description} onChange={event => change({ ...value, description: event.target.value })} placeholder="例如：这是我想象中的渡口，只参考建筑与光线，不采用画面中的人物。"/></label>
    <label>关注点（可选，每行一项，最多 8 项）<textarea rows={2} maxLength={647} value={focus} onChange={event => { setFocus(event.target.value); change({ ...value, focus: event.target.value.split('\n').map(item => item.trim()).filter(Boolean) }); }} placeholder="服装材质&#10;黄昏的光线"/></label>
    <p className="form-hint">每项最多 80 字符。图片中的细节将作为待取舍的参考；你的说明会与图片一起保留。</p></div>;
}

export function ImageMaterialPreview({ material, base, context = 'library' }: { material: MaterialVersion; base: string; context?: 'library' | 'evidence' }) {
  const [url, setUrl] = useState(''), [error, setError] = useState('');
  const prepared = material.extraction.status === 'prepared' ? material.extraction : undefined;
  useEffect(() => {
    if (!prepared) return;
    const stop = new AbortController(); let held = '';
    setUrl(''); setError('');
    const query = new URLSearchParams({ materialId: material.materialId, version: String(material.version), hash: material.hash });
    void (async () => {
      const response = await authenticatedFetch(`${base}/image?${query}`, { signal: stop.signal });
      if (!response.ok) { const data = await response.json(); throw new ApiError(data.error?.code ?? 'REQUEST', data.error?.message ?? '图片预览未能读取。'); }
      if (response.headers.get('content-type') !== 'image/png') throw new Error('图片预览格式不符。');
      const blob = await response.blob(); if (stop.signal.aborted) return;
      held = URL.createObjectURL(blob); setUrl(held);
    })().catch(err => { if (!stop.signal.aborted) setError(messageOf(err)); });
    return () => { stop.abort(); if (held) URL.revokeObjectURL(held); };
  }, [base, material.materialId, material.version, material.hash, !!prepared]);
  const reference = material.imageReference;
  return <section className="image-material-preview" aria-label="图片参考预览">{prepared ? <div className="image-material-canvas">{url ? <img src={url} alt={`${material.title}的参考图`} onError={() => setError('图片预览未能显示，请重新打开这份材料。')}/> : !error ? <p role="status">正在读取图片…</p> : null}</div> : null}
    {error ? <p role="alert" className="error-text">{error}</p> : null}
    {prepared ? <p className="form-hint">预览 {prepared.view.width} × {prepared.view.height} · 已校正方向并去除附带信息。原件单独保留，可下载。</p> : null}
    <p className="image-material-boundary">{context === 'evidence' ? '这是本次引用的确切图片版本。图片观察与创作提案分别记录，整理通过不代表每个视觉判断都正确。' : '保存或预览图片不代表 Agent 已读取。选择用于后续开书后，Agent 会先整理图片观察、创作提案和你的明确要求。'}</p>
    {prepared && prepared.view.bytes > MATERIAL_IMAGE_READ_LIMITS.viewBytes ? <p className="form-hint">此预览超过当前读图的 1 MiB 上限，可在材料库查看和下载。请先缩小原图后重新上传，再选入开书。</p> : null}
    {reference ? <div className="image-material-reference"><strong>{imageTargets[reference.target]}</strong>{reference.description ? <p>{reference.description}</p> : <p className="muted">尚未填写创作说明，可展开上方设置补充。</p>}{reference.focus.length ? <ul>{reference.focus.map((item, index) => <li key={index}>{item}</li>)}</ul> : null}</div> : null}
  </section>;
}
