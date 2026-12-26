import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { ImageOutputCursor } from '../../src/images/types';
import { ApiError, messageOf } from './api';
import { downloadAttachment } from './backup-api';
import { ImageAsset } from './ImageAsset';
import { time } from './labels';
import { adoptCover, composeCover, coverHistory, coverPath, coverSourceReason, coverWorkspace, sameCoverSource } from './cover-api';
import type { CoverComposition, CoverRecipe, CoverWorkspace } from './cover-api';
import './cover-studio.css';

const layouts = { top: '上方', center: '居中', bottom: '下方' };
const inks = { light: '浅色文字', dark: '深色文字' };
const recipeIssue = (value: CoverRecipe) => !value.title.trim() ? '请填写封面书名。'
  : [...value.title.trim()].length > 80 || value.title.trim().split('\n').length > 4 ? '封面书名最多 80 字、4 行，请缩短或减少换行。'
    : [...value.author.trim()].length > 40 || /[\r\n]/u.test(value.author) ? '作者署名最多 40 字，请保持一行。' : '';

export default function CoverStudio({ projectId, projectTitle, readOnly, changed = () => {}, createBackground }: {
  projectId: string; projectTitle: string; readOnly: boolean; changed?: () => void; createBackground?: () => void;
}) {
  const [workspace, setWorkspace] = useState<CoverWorkspace>(), [items, setItems] = useState<CoverComposition[]>([]);
  const [cursor, setCursor] = useState<ImageOutputCursor | null>(null), [selected, setSelected] = useState<CoverComposition>();
  const [recipe, setRecipe] = useState<CoverRecipe>(() => ({ title: projectTitle, author: '', layout: 'top', ink: 'light', width: 800, height: 1200 }));
  const [loading, setLoading] = useState(true), [loadingMore, setLoadingMore] = useState(false), [busy, setBusy] = useState<'compose' | 'adopt' | ''>('');
  const [error, setError] = useState(''), [notice, setNotice] = useState(''), [uncertain, setUncertain] = useState(false), [checkedUncertain, setCheckedUncertain] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const read = useRef<AbortController | null>(null), more = useRef<AbortController | null>(null), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; read.current?.abort(); more.current?.abort(); }; }, []);
  async function refresh() {
    read.current?.abort(); more.current?.abort(); const abort = new AbortController(); read.current = abort;
    setLoading(true); setLoadingMore(false); setError(''); setCheckedUncertain(false);
    try {
      const [next, page] = await Promise.all([coverWorkspace(projectId, abort.signal), coverHistory(projectId, undefined, abort.signal)]);
      if (abort.signal.aborted) return;
      setWorkspace(next); setItems(page.items); setCursor(page.nextCursor);
      setSelected(previous => previous ? page.items.find(item => item.id === previous.id) ?? (next.current?.composition.id === previous.id ? next.current.composition : previous) : next.current?.composition ?? page.items[0]);
      setCheckedUncertain(true);
    } catch (reason) { if (!abort.signal.aborted) setError(messageOf(reason)); }
    finally { if (!abort.signal.aborted) setLoading(false); }
  }
  useEffect(() => { void refresh(); return () => { read.current?.abort(); more.current?.abort(); }; }, [projectId]);
  async function older() {
    if (!cursor || loadingMore) return;
    more.current?.abort(); const abort = new AbortController(); more.current = abort; setLoadingMore(true); setError('');
    try {
      const page = await coverHistory(projectId, cursor, abort.signal);
      if (!abort.signal.aborted) { setItems(previous => [...previous, ...page.items.filter(item => !previous.some(old => old.id === item.id))]); setCursor(page.nextCursor); }
    } catch (reason) { if (!abort.signal.aborted) setError(messageOf(reason)); }
    finally { if (!abort.signal.aborted) setLoadingMore(false); }
  }
  async function compose(event: FormEvent<HTMLFormElement>) {
    event.preventDefault(); if (!workspace?.source || busy || loading || readOnly || uncertain) return;
    const issue = recipeIssue(recipe); if (issue) { setError(issue); return; }
    setBusy('compose'); setError(''); setNotice('');
    try {
      const result = await composeCover(projectId, workspace.source, recipe);
      if (!mounted.current) return;
      setSelected(result.composition); setNotice('排版预览已保存到封面历史。检查文字与画面后，可以采用为当前封面。');
      await refresh(); changed();
    } catch (reason) {
      if (mounted.current) {
        setError(messageOf(reason));
        if (!(reason instanceof ApiError) || ['INTERNAL_ERROR', 'REQUEST'].includes(reason.code)) { setUncertain(true); setCheckedUncertain(false); }
      }
    } finally { if (mounted.current) setBusy(''); }
  }
  async function adopt() {
    if (!workspace || !selected || busy || readOnly || !sameCoverSource(selected.source, workspace.source)) return;
    setBusy('adopt'); setError(''); setNotice('');
    try {
      await adoptCover(projectId, selected.id, workspace.current?.revision ?? 0, workspace.restorationGeneration);
      if (!mounted.current) return;
      setNotice('已采用这版封面，带图导出时会使用它。'); await refresh(); changed();
    } catch (reason) { if (mounted.current) setError(messageOf(reason)); }
    finally { if (mounted.current) setBusy(''); }
  }
  async function download() {
    if (!selected || downloading) return; setDownloading(true); setError('');
    try { await downloadAttachment(`${coverPath(projectId)}/compositions/${encodeURIComponent(selected.id)}/raw`, '小说封面.png'); }
    catch (reason) { if (mounted.current) setError(messageOf(reason)); }
    finally { if (mounted.current) setDownloading(false); }
  }
  const current = workspace?.current, selectedCurrentSource = sameCoverSource(selected?.source, workspace?.source), adopted = !!selected && current?.composition.id === selected.id;
  return <section className="cover-studio" aria-label="封面排版">
    <div className="section-line"><div><h3>封面排版</h3><p className="muted">给采用的封面底图加上书名与作者署名。</p></div><button disabled={loading || !!busy} onClick={() => { void refresh(); }}>刷新封面历史</button></div>
    <p className="cover-local-note">在本机排版，不发出模型请求。每次预览都会保存为独立版本，采用后才成为当前封面。</p>
    {error ? <p role="alert" className="error-text">{error}</p> : null}{notice ? <p role="status" className="notice">{notice}</p> : null}
    {uncertain ? <div className="cover-state-note" role="status"><p>上次排版的保存结果尚未确认，请先刷新历史并检查最新成品，避免重复保存。</p><button disabled={!checkedUncertain || loading || !!error} onClick={() => { setUncertain(false); setCheckedUncertain(false); }}>已核对封面历史，允许再次排版</button></div> : null}
    {loading ? <p role="status">正在读取封面…</p> : workspace && !workspace.source ? <div className="cover-state-note"><p>{coverSourceReason(workspace.reason)}</p>{createBackground ? <button disabled={readOnly} onClick={createBackground}>前往生成封面底图</button> : null}</div> : null}
    {current ? <p className={current.current ? 'cover-current-note positive' : 'cover-state-note'}>{current.current ? `当前采用封面 · 第 ${current.revision} 版` : '之前采用的封面已不对应当前底图或创作设计，仍保留在历史中；带图导出不会把它作为当前封面。'}</p> : !loading ? <p className="muted">尚未采用排版成品；底图与排版成品分别保存。</p> : null}
    <div className="cover-edit-grid">
      <form className="cover-recipe" aria-label="设置封面排版" onSubmit={event => { void compose(event); }}>
        <fieldset disabled={!!busy || readOnly || loading || !workspace?.source || uncertain}>
          <legend>排版设置</legend>
          <label>封面书名<textarea rows={3} value={recipe.title} onChange={event => setRecipe(value => ({ ...value, title: event.target.value }))}/><small>最多 80 字、4 行；只改变封面上的文字。</small></label>
          <label>作者署名<input value={recipe.author} onChange={event => setRecipe(value => ({ ...value, author: event.target.value }))}/><small>选填，最多 40 字。</small></label>
          <div className="cover-recipe-row"><label>排字位置<select value={recipe.layout} onChange={event => setRecipe(value => ({ ...value, layout: event.target.value as CoverRecipe['layout'] }))}>{Object.entries(layouts).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label><label>文字颜色<select value={recipe.ink} onChange={event => setRecipe(value => ({ ...value, ink: event.target.value as CoverRecipe['ink'] }))}>{Object.entries(inks).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label></div>
          <label>成品尺寸<select value={recipe.width} onChange={event => { const width = Number(event.target.value) as CoverRecipe['width']; setRecipe(value => ({ ...value, width, height: (width * 1.5) as CoverRecipe['height'] })); }}><option value={800}>800 × 1200</option><option value={1200}>1200 × 1800</option><option value={1280}>1280 × 1920</option></select></label>
          <p className="form-hint">使用内置思源黑体，字号自动适配。底图按中心裁成 2:3；文字区会加衬底，让书名更清楚。</p>
          <button className="primary" type="submit">{busy === 'compose' ? '正在本机排版…' : '生成并保存排版预览'}</button>
        </fieldset>{readOnly ? <p className="muted">小说已归档，仍可查看和下载已保存封面。</p> : null}
      </form>
      <section className="cover-preview" aria-label="封面成品预览">
        {selected ? <><div className="section-line"><h4>{adopted && current?.current ? '当前封面' : '已保存的排版预览'}</h4><small>{time(selected.createdAt)}</small></div><ImageAsset path={`${coverPath(projectId)}/compositions/${encodeURIComponent(selected.id)}/view`} alt={`封面成品：${selected.manifest.recipe.title}`}/><div className="cover-preview-copy"><strong>{selected.manifest.recipe.title}</strong>{selected.manifest.recipe.author ? <p>{selected.manifest.recipe.author}</p> : null}<small>{selected.manifest.recipe.width} × {selected.manifest.recipe.height} · {layouts[selected.manifest.recipe.layout]} · {inks[selected.manifest.recipe.ink]}</small></div>
          {!selectedCurrentSource ? <p className="cover-state-note">这版成品来自旧底图或旧设计，可以下载，无法直接设为当前封面。可复用它的文字与排版设置，重新生成。</p> : null}
          <div className="cover-preview-actions"><button type="button" disabled={downloading} onClick={() => { void download(); }}>{downloading ? '正在下载…' : '下载封面 PNG'}</button><button type="button" disabled={!!busy || readOnly || !workspace?.source} onClick={() => { setRecipe({ ...selected.manifest.recipe }); setNotice('已载入此版本的排版设置。再次预览会使用当前采用的底图。'); }}>复用排版设置</button>{adopted && current?.current ? <span className="positive">已采用</span> : <button type="button" className="primary" disabled={!!busy || loading || readOnly || !selectedCurrentSource} onClick={() => { void adopt(); }}>{busy === 'adopt' ? '正在采用…' : '采用为当前封面'}</button>}</div>
        </> : <div className="cover-preview-empty"><h4>成品预览</h4><p>填写书名与署名后，生成一版封面。检查文字没有遮挡重要画面，再选择采用。</p></div>}
      </section>
    </div>
    <section className="cover-history" aria-label="封面成品历史"><h3>封面成品历史</h3><p className="muted">选择历史版本查看。旧成品不会覆盖底图，也不会因新版本而消失。</p><div className="cover-history-list">{items.map(item => <button key={item.id} data-cover-id={item.id} className={selected?.id === item.id ? 'selected' : ''} onClick={() => setSelected(item)} aria-pressed={selected?.id === item.id}><span><strong>{item.manifest.recipe.title}</strong><small>{item.manifest.recipe.author || '未署名'} · {time(item.createdAt)}</small></span><span>{current?.composition.id === item.id && current.current ? '当前采用' : sameCoverSource(item.source, workspace?.source) ? '当前底图' : '旧版成品'}</span></button>)}</div>{!loading && !items.length ? <p className="muted">还没有排版成品。</p> : null}{cursor ? <button disabled={loadingMore || loading} onClick={() => { void older(); }}>{loadingMore ? '正在读取…' : '更早的封面'}</button> : null}</section>
  </section>;
}
