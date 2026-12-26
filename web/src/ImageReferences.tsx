import { useEffect, useRef, useState } from 'react';
import type { MaterialListPage, MaterialVersion } from '../../src/materials/types';
import type { ImageOutputCursor, ReceivedImageOutput } from '../../src/images/types';
import { api, messageOf, projectPath } from './api';
import { ImageAsset } from './ImageAsset';
import { imageOutputs, imagePath, referenceKey, targetLabel, type SelectedImageReference } from './image-api';

const kinds = { character: '人物', scene: '场景', item: '物品', mood: '氛围', other: '其他参考' };
export function materialReference(projectId: string, item: MaterialVersion): SelectedImageReference | null {
  if (item.extraction.status !== 'prepared') return null;
  const source = { materialId: item.materialId, version: item.version, hash: item.hash };
  return { selection: { kind: 'material-image', source }, title: `${item.title} · 版本 ${item.version}`, bytes: item.extraction.view.bytes,
    path: `${projectPath(projectId)}/materials/image?${new URLSearchParams({ ...source, version: String(source.version) })}`,
    description: item.imageReference?.description ?? '', focus: item.imageReference?.focus ?? [], kindLabel: kinds[item.imageReference?.target ?? 'other'] };
}
export function outputReference(projectId: string, output: ReceivedImageOutput): SelectedImageReference {
  return { selection: { kind: 'generated-image', outputId: output.id }, title: `${targetLabel(output.target)} · ${new Date(output.createdAt).toLocaleString('zh-CN')}`,
    bytes: output.artifact.view.bytes, path: `${imagePath(projectId)}/${encodeURIComponent(output.id)}/view`, description: output.brief.purpose, focus: [], kindLabel: '已生成图片' };
}

export function ImageReferences({ projectId, selected, change, disabled }: { projectId: string; selected: SelectedImageReference[]; change: (items: SelectedImageReference[]) => void; disabled: boolean }) {
  const [tab, setTab] = useState<'materials' | 'outputs'>('materials'), [items, setItems] = useState<SelectedImageReference[]>([]);
  const [cursor, setCursor] = useState<string | ImageOutputCursor | null>(null), [loading, setLoading] = useState(false), [error, setError] = useState('');
  const [preview, setPreview] = useState<SelectedImageReference>(), [epoch, setEpoch] = useState(0);
  const request = useRef<AbortController | null>(null);
  async function load(next?: string | ImageOutputCursor) {
    request.current?.abort(); const abort = new AbortController(); request.current = abort; setLoading(true); setError('');
    try {
      let values: SelectedImageReference[], after: typeof cursor;
      if (tab === 'materials') {
        const page = await api<MaterialListPage>(`${projectPath(projectId)}/materials?${new URLSearchParams({ limit: '20', ...(typeof next === 'string' ? { cursor: next } : {}) })}`, { signal: abort.signal });
        values = page.items.map(item => materialReference(projectId, item)).filter((v): v is SelectedImageReference => v !== null); after = page.nextCursor;
      } else {
        const page = await imageOutputs(projectId, typeof next === 'object' ? next : undefined, abort.signal);
        values = page.items.map(item => outputReference(projectId, item)); after = page.nextCursor;
      }
      if (!abort.signal.aborted) { setItems(old => next ? [...old, ...values] : values); setCursor(after); }
    } catch (reason) { if (!abort.signal.aborted) setError(messageOf(reason)); } finally { if (!abort.signal.aborted) setLoading(false); }
  }
  useEffect(() => { setItems([]); setCursor(null); setPreview(undefined); void load(); return () => request.current?.abort(); }, [projectId, tab, epoch]);
  function toggle(item: SelectedImageReference) {
    const key = referenceKey(item.selection), exists = selected.some(value => referenceKey(value.selection) === key);
    if (exists) change(selected.filter(value => referenceKey(value.selection) !== key));
    else if (selected.length < 16 && item.bytes <= 14 * 1024 * 1024 && selected.reduce((n, value) => n + value.bytes, item.bytes) <= 32 * 1024 * 1024) change([...selected, item]);
    else setError('参考图最多 16 张，单张预览最多 14 MiB，总计最多 32 MiB。请减少图片或先缩小原图。');
  }
  return <section className="image-references" aria-label="参考图片"><div className="section-line"><h3>参考图片 <small>已选 {selected.length} 张</small></h3><button type="button" disabled={loading} onClick={() => setEpoch(value => value + 1)}>刷新参考</button></div><p className="form-hint">可选。Agent 会读取所选版本及其创作说明；后续修改材料不会替换本次选择。</p>
    {selected.length ? <ul className="image-selected-refs">{selected.map(item => <li key={referenceKey(item.selection)}><div><strong>{item.title}</strong><small>{item.kindLabel}{item.description ? ` · ${item.description}` : ''}</small>{item.focus.length ? <small>关注：{item.focus.join('、')}</small> : null}</div><button type="button" disabled={disabled} aria-label={`移除${item.title}`} onClick={() => toggle(item)}>移除</button></li>)}</ul> : null}
    <div className="segmented"><button type="button" className={tab === 'materials' ? 'active' : ''} onClick={() => setTab('materials')}>材料图片</button><button type="button" className={tab === 'outputs' ? 'active' : ''} onClick={() => setTab('outputs')}>已生成图片</button></div>
    <div className="image-reference-list">{items.map(item => <div className="image-reference-row" key={referenceKey(item.selection)}><label><input type="checkbox" disabled={disabled || item.bytes > 14 * 1024 * 1024} checked={selected.some(value => referenceKey(value.selection) === referenceKey(item.selection))} onChange={() => toggle(item)}/><span>{item.title}<small>{item.kindLabel} · {(item.bytes / 1024).toFixed(0)} KiB{item.bytes > 14 * 1024 * 1024 ? ' · 超过绘图参考上限' : ''}</small></span></label><button type="button" aria-label={`预览${item.title}`} onClick={() => setPreview(preview?.path === item.path ? undefined : item)}>预览</button></div>)}</div>
    {!loading && !items.length ? <p className="muted">{tab === 'materials' ? '本页没有可用图片。可先在创作材料中上传图片并补充参考说明。' : '暂无已生成图片。'}</p> : null}{cursor ? <button type="button" disabled={loading} onClick={() => { void load(cursor); }}>更多参考</button> : null}{loading ? <p role="status" className="muted">正在读取参考列表…</p> : null}{error ? <p className="error-text" role="alert">{error}</p> : null}
    {preview ? <div className="image-reference-preview"><ImageAsset path={preview.path} alt={`${preview.title}预览`} compact/><p>{preview.kindLabel} · {preview.description || '尚未填写创作说明'}</p>{preview.focus.length ? <p>关注：{preview.focus.join('、')}</p> : null}</div> : null}
  </section>;
}
