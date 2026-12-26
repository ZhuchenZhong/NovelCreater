import { useEffect, useRef, useState } from 'react';
import { ChevronUp, ClipboardPenLine, Download, FilePlus2, Plus, RefreshCw } from 'lucide-react';
import { FilePicker } from './FilePicker';
import { ChoiceStrip } from './StudioControls';
import type { MaterialInspection } from '../../src/app/material-manager';
import type { MaterialEncoding, MaterialFormat, MaterialImageReference, MaterialListPage, MaterialPurpose, MaterialTextPage, MaterialVersion, MaterialVersionRef, SaveMaterialInput } from '../../src/materials/types';
import { MATERIAL_IMAGE_READ_LIMITS } from '../../src/materials/types';
import { api, ApiError, authenticatedFetch, messageOf, projectPath } from './api';
import { downloadAttachment } from './backup-api';
import { number, time } from './labels';
import { DocumentNotice, materialExtractionProblem } from './DocumentMaterial';
import { ImageMaterialPreview, ImageReferenceFields, isImageMaterial, emptyImageReference } from './ImageMaterial';
import './creation-materials.css';

const inputModes = [
  { id: 'files', label: '添加文件', icon: FilePlus2 },
  { id: 'paste', label: '粘贴想法', icon: ClipboardPenLine },
] as const;

const purposes: Record<MaterialPurpose, string> = { requirement: '必须遵守的设定', idea: '可取舍的想法', research: '背景参考', style: '语言与风格参考', 'existing-prose': '已有片段（仅供参考）' };
const ref = (v: MaterialVersion): MaterialVersionRef => ({ materialId: v.materialId, version: v.version, hash: v.hash });
const queryRef = (v: MaterialVersionRef) => new URLSearchParams({ materialId: v.materialId, version: String(v.version), hash: v.hash }).toString();
const problem = (error: unknown) => error instanceof Error && !(error instanceof ApiError) ? error.message : messageOf(error);
type BatchResult = { name: string; status: string; failed?: boolean };

export default function CreationMaterials({ projectId, readOnly, changed }: { projectId: string; readOnly: boolean; changed: () => void }) {
  const base = `${projectPath(projectId)}/materials`;
  const [items, setItems] = useState<MaterialVersion[]>([]), [page, setPage] = useState<MaterialListPage>();
  const [search, setSearch] = useState(''), [query, setQuery] = useState(''), [hidden, setHidden] = useState(false), [epoch, setEpoch] = useState(0);
  const [loading, setLoading] = useState(false), [error, setError] = useState(''), [notice, setNotice] = useState('');
  const [purpose, setPurpose] = useState<MaterialPurpose>('idea'), [sourceNote, setSourceNote] = useState(''), [encoding, setEncoding] = useState<MaterialEncoding>('utf-8');
  const [acceptDocuments, setAcceptDocuments] = useState(false);
  const [adding, setAdding] = useState(true);
  const [mode, setMode] = useState<'files' | 'paste'>('files');
  const [paste, setPaste] = useState(''), [pasteTitle, setPasteTitle] = useState(''), [batch, setBatch] = useState<BatchResult[]>([]), [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<MaterialVersion>(), [head, setHead] = useState<MaterialVersion>();
  const mounted = useRef(true), pending = useRef<AbortController | null>(null), held = useRef<string | null>(null), run = useRef(0), listing = useRef<AbortController | null>(null);
  function release(id = held.current) { if (held.current === id) held.current = null; if (id) void api(`${base}/inspections/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined); }
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; run.current++; pending.current?.abort(); listing.current?.abort(); release(); }; }, []);
  useEffect(() => {
    const controller = new AbortController(); listing.current?.abort(); listing.current = controller; setLoading(true); setError('');
    void api<MaterialListPage>(`${base}?${new URLSearchParams({ ...(query ? { query } : {}), includeHidden: String(hidden) })}`, { signal: controller.signal })
      .then(result => { if (!controller.signal.aborted) { setPage(result); setItems(result.items); } })
      .catch(err => { if (!controller.signal.aborted) setError(messageOf(err)); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [base, query, hidden, epoch]);
  async function more() {
    if (!page?.nextCursor || loading) return;
    const controller = new AbortController(); listing.current?.abort(); listing.current = controller; setLoading(true); setError('');
    try { const result = await api<MaterialListPage>(`${base}?${new URLSearchParams({ ...(query ? { query } : {}), includeHidden: String(hidden), cursor: page.nextCursor })}`, { signal: controller.signal });
      if (mounted.current && !controller.signal.aborted) { setPage(result); setItems(old => [...old, ...result.items]); }
    } catch (err) { if (!controller.signal.aborted) setError(messageOf(err)); } finally { if (mounted.current && !controller.signal.aborted) setLoading(false); }
  }
  function saved(material: MaterialVersion) { setSelection(material); setHead(material); setEpoch(value => value + 1); changed(); }
  function cancel() {
    run.current++; pending.current?.abort(); release(); setBusy(false); setAcceptDocuments(false); setEpoch(value => value + 1);
    setBatch(old => old.map(item => item.status === '等待处理' ? { ...item, status: '未处理' } : /…$/u.test(item.status) ? { ...item, status: '已停止，请核对列表' } : item));
    setNotice('已停止后续处理。已完成的材料会保留；若保存请求刚刚发出，请刷新材料列表确认。'); changed();
  }
  async function upload(files: File[], existing?: MaterialVersion, origin: 'paste' | 'files' = 'files') {
    const inputEncoding = origin === 'paste' ? 'utf-8' : encoding;
    if (busy || readOnly || !files.length) return;
    if (files.length > 100) { setError('每批最多选择 100 份材料，请分批添加。'); return; }
    const controller = new AbortController(), current = ++run.current; pending.current = controller;
    const active = () => mounted.current && current === run.current && !controller.signal.aborted;
    setBusy(true); setError(''); setNotice(''); setBatch(files.map(file => ({ name: file.name, status: '等待处理' })));
    let count = 0;
    for (let index = 0; index < files.length && active(); index++) {
      const file = files[index]!, id = crypto.randomUUID(); held.current = id;
      const row = (status: string, failed = false) => { if (active()) setBatch(old => old.map((item, i) => i === index ? { ...item, status, failed } : item)); };
      try {
        if (!/\.(txt|md|docx|pdf|png|jpe?g|webp)$/iu.test(file.name)) throw new Error('目前支持 TXT、Markdown、DOCX、PDF 及静态 PNG、JPEG、WebP；这份文件未保存。');
        if (file.size > 16 * 1024 * 1024) throw new Error('单份材料不能超过 16 MiB；这份文件未保存。');
        row('检查原件…');
        const extension = file.name.split('.').at(-1)!.toLowerCase(), format = (extension === 'jpg' ? 'jpeg' : extension) as MaterialFormat;
        const document = format === 'docx' || format === 'pdf', image = isImageMaterial({ format });
        if (image && (existing?.purpose ?? purpose) === 'existing-prose') throw new Error('图片不能作为已有正文片段，请先将用途改为设定、想法、背景或风格参考。');
        const response = await authenticatedFetch(`${base}/inspect?${new URLSearchParams({ filename: file.name, format, encoding: document || image ? 'binary' : inputEncoding })}`, {
          method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Novel-Inspection': id }, body: file, signal: controller.signal,
        });
        const result = await response.json() as { inspectionId: string; preview: MaterialInspection; error?: { code: string; message: string } };
        if (!response.ok) throw new ApiError(result.error?.code ?? 'REQUEST', result.error?.message ?? '材料检查未完成。');
        if (!active()) { release(id); break; }
        if (result.inspectionId !== id) throw new Error('检查编号不一致，请重试。');
        row('保存材料…'); const ready = result.preview.extraction.status === 'ready' || result.preview.extraction.status === 'prepared';
        const acceptance = document && acceptDocuments && ready && 'artifactHash' in result.preview.extraction ? { artifactHash: result.preview.extraction.artifactHash } : null;
        const metadata = { title: existing?.title ?? file.name.replace(/\.(txt|md|docx|pdf|png|jpe?g|webp)$/iu, ''), sourceNote: existing?.sourceNote ?? sourceNote,
          purpose: existing?.purpose ?? purpose, selected: ready && !image && (document ? !!acceptance : (existing?.selected ?? true)), hidden: existing?.hidden ?? false,
          ...(document ? { acceptedTextOnly: acceptance } : {}),
          ...(image ? { imageReference: emptyImageReference() } : {}),
          ...(existing ? { materialId: existing.materialId, expected: ref(existing) } : {}) };
        const stored = await api<{ material: MaterialVersion }>(`${base}/save`, { method: 'POST', body: { inspectionId: id, metadata }, signal: controller.signal });
        release(id); if (!active()) break; count++; row(ready ? `已保存 · 版本 ${stored.material.version}${image ? ` · 图片待整理${existing ? '，请为新图填写参考说明' : ''}` : document && !acceptance ? ' · 仅存入材料库，尚未选入开书' : ''}` : result.preview.extraction.status === 'unprocessed' ? '原件已保存，解析未完成，可稍后重试' : image ? '原件已保存，无法准备图片预览' : '原件已保存，未能提取文本，未选入开书', !ready);
        if (existing) saved(stored.material);
      } catch (err) { release(id); if (active()) row(err instanceof ApiError && err.code === 'MATERIAL_OUTCOME_UNKNOWN' ? '材料可能已保存，请先检查列表再重试。' : problem(err), true); }
    }
    if (active()) {
      setBusy(false); setAcceptDocuments(false); pending.current = null; setEpoch(value => value + 1);
      setNotice(`本批已保存 ${count} 份材料。`);
      if (count) {
        if (origin === 'paste') { setPaste(''); setPasteTitle(''); }
        changed();
      }
    }
  }
  return <div className="page-padding creation-material-library">
    <div className="materials-head">
      <h2>创作材料</h2>
      <button className="icon-button" aria-label="刷新列表" title="刷新列表" disabled={loading || busy}
        onClick={() => setEpoch(value => value + 1)}><RefreshCw size={15}/></button>
      {!readOnly ? <button className="materials-toggle" aria-expanded={adding} aria-controls="material-input"
        disabled={busy} onClick={() => { setAdding(!adding); setAcceptDocuments(false); }}>
        {adding ? <ChevronUp size={15}/> : <Plus size={15}/>}{adding ? '收起' : '添加材料'}
      </button> : null}
    </div>
    <details className="materials-boundary">
      <summary>保存材料时不会调用模型</summary>
      <p>新开书时，Agent 会分批整理选中的材料。图片需要注明参考对象和关注点，整部稿件请从“导入稿件”送审。</p>
      <p>正在进行的任务仍用原版本。已有开书设计可用新材料<a href="#material-updates">更新本书设定</a>。</p>
    </details>
    {!readOnly ? <>
      <section className="materials-add" id="material-input" aria-label="添加材料" hidden={!adding}>
        <ChoiceStrip label="添加方式" className="materials-mode" disabled={busy} choices={inputModes} value={mode}
          onChoose={next => { if (next !== mode) { setAcceptDocuments(false); setMode(next); } }}/>
        <div className="materials-settings">
          <label>这批材料的用途<select value={purpose} onChange={event => setPurpose(event.target.value as MaterialPurpose)} disabled={busy}>{Object.entries(purposes).map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label>
          {mode === 'files' ?
            <label>文本编码<select value={encoding} onChange={event => setEncoding(event.target.value as MaterialEncoding)} disabled={busy}><option value="utf-8">UTF-8（通常使用）</option><option value="gb18030">GB18030（旧中文文本）</option></select></label> :
            <label>材料标题<input value={pasteTitle} onChange={event => setPasteTitle(event.target.value)} maxLength={200} disabled={busy} placeholder="渡口与两封信"/></label>}
          <label className="materials-wide">来源说明（可选）<input value={sourceNote} maxLength={2000} disabled={busy}
            onChange={event => setSourceNote(event.target.value)} placeholder="笔记、参考作品名或出处"/></label>
        </div>
        <div key={mode} className="material-entry" data-mode={mode}>
          {mode === 'files' ? <>
            <div className="materials-consent">
              <label className="materials-check"><input type="checkbox" checked={acceptDocuments} disabled={busy}
                onChange={event => setAcceptDocuments(event.target.checked)}/>将本批 DOCX / PDF 的提取文字用于后续开书</label>
              <p className="form-hint">只用提取的文字，不读取图片、批注或扫描件。也可保存后逐份选择。</p>
            </div>
            <FilePicker multiple label="选择材料文件" hint="TXT、Markdown、DOCX、PDF、PNG、JPEG、WebP · 每份上限 16 MiB"
              accept=".txt,.md,.docx,.pdf,.png,.jpg,.jpeg,.webp" disabled={busy} choose={files => void upload(files)}/>
          </> : <div className="materials-paste">
            <label>设定或想法<textarea value={paste} onChange={event => setPaste(event.target.value)} disabled={busy} rows={5}/></label>
            <button className="primary" disabled={busy || !paste.trim()} onClick={() => { const name = (pasteTitle.trim() || '粘贴的想法').replace(/[/\\\r\n\t]/gu, ' '); void upload([new File([paste], `${name}.txt`, { type: 'text/plain' })], undefined, 'paste'); }}>保存这份想法</button>
          </div>}
        </div>
      </section>
    {busy ? <div className="materials-actions"><span role="status">正在逐份处理材料…</span><button onClick={cancel}>停止后续处理</button></div> : null}
    {batch.length ? <ol className="materials-batch" aria-label="本批材料处理结果">{batch.map((item, index) => <li key={index}><span>{item.name}</span><small className={item.failed ? 'warning' : ''}>{item.status}</small></li>)}</ol> : null}</> : <p className="muted">小说已归档，材料可阅读和下载；取消归档后可继续添加。</p>}
    {notice ? <p className="notice" role="status">{notice}</p> : null}{error ? <p className="error-text" role="alert">{error}</p> : null}
    <form className="materials-search" onSubmit={event => { event.preventDefault(); setQuery(search.trim()); }}><label>查找材料<input value={search} onChange={event => setSearch(event.target.value)} maxLength={200} placeholder="标题、文件名或来源说明"/></label><button disabled={loading}>搜索</button><label className="materials-check"><input type="checkbox" checked={hidden} onChange={event => setHidden(event.target.checked)}/> 包含已隐藏材料</label></form>
    <div className="materials-layout">
      <section className="materials-list" aria-label="材料列表">
        <p className="muted">{!page ? '正在读取材料…' : page.total ? number(page.total) + ' 份材料' :
          query ? '没有匹配的材料' : '暂无可显示的材料'}</p>
        {page && !page.total && query ? <button className="text-button" onClick={() => { setSearch(''); setQuery(''); }}>清空搜索</button> : null}
        {items.map(item => <button type="button" key={item.materialId} data-material-id={item.materialId} className={head?.materialId === item.materialId ? 'selected' : ''} onClick={() => { setSelection(item); setHead(item); }}><strong>{item.title}</strong><small>{purposes[item.purpose]} · 版本 {item.version}</small><small>{item.extraction.status === 'prepared' ? '图片已保存 · 待整理' : item.extraction.status === 'failed' ? (isImageMaterial(item) ? '图片无法预览' : '文本提取失败') : item.extraction.status === 'unprocessed' ? '解析未完成，原件已保存' : item.hidden ? '已隐藏' : item.selected ? '已选入后续开书' : '未选入开书'}</small></button>)}
        {page?.skipped ? <p className="form-hint">有 {page.skipped} 份记录超出本页显示预算；可调整搜索后查看。</p> : null}
        {page?.nextCursor ? <button disabled={loading} onClick={() => void more()}>{loading ? '读取中…' : '更多材料'}</button> : null}
      </section>
      {selection && head ? <MaterialDetails key={selection.hash} material={selection} head={head} base={base} readOnly={readOnly || busy} choose={setSelection} saved={saved} replace={file => void upload([file], head)}/>
        : items.length ? <p className="materials-placeholder">选择一份材料查看详情</p> : null}
    </div>
  </div>;
}

function MaterialDetails({ material, head, base, readOnly, choose, saved, replace }: { material: MaterialVersion; head: MaterialVersion; base: string; readOnly: boolean; choose: (value: MaterialVersion) => void; saved: (value: MaterialVersion) => void; replace: (file: File) => void }) {
  const [page, setPage] = useState<MaterialTextPage>(), [offset, setOffset] = useState(0), [error, setError] = useState(''), [busy, setBusy] = useState(false);
  const [offsets, setOffsets] = useState<number[]>([]);
  const document = 'coverage' in material.extraction ? material.extraction : undefined;
  const isDocument = material.format === 'pdf' || material.format === 'docx';
  const isImage = isImageMaterial(material);
  const mounted = useRef(true), action = useRef<AbortController | null>(null);
  const current = material.hash === head.hash;
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; action.current?.abort(); }; }, []);
  useEffect(() => { if (material.extraction.status !== 'ready') return; const controller = new AbortController(); setPage(undefined);
    void api<MaterialTextPage>(`${base}/text?${queryRef(material)}&offset=${offset}&limit=4000`, { signal: controller.signal }).then(value => { if (!controller.signal.aborted) setPage(value); }).catch(err => { if (!controller.signal.aborted) setError(messageOf(err)); }); return () => controller.abort();
  }, [base, material.hash, offset]);
  async function previous() { if (!material.previous) return; const controller = new AbortController(); action.current = controller; setBusy(true); setError('');
    try { const result = await api<{ material: MaterialVersion }>(`${base}/version?${queryRef(material.previous)}`, { signal: controller.signal }); if (mounted.current && !controller.signal.aborted) choose(result.material); }
    catch (err) { if (!controller.signal.aborted) setError(messageOf(err)); } finally { if (mounted.current) setBusy(false); }
  }
  async function download() { const controller = new AbortController(); action.current = controller; setBusy(true); setError('');
    try { await downloadAttachment(`${base}/original?${queryRef(material)}`, material.filename, controller.signal); } catch (err) { if (!controller.signal.aborted) setError(messageOf(err)); } finally { if (mounted.current) setBusy(false); }
  }
  return <section className="materials-detail" aria-label="材料详情"><div className="section-line"><div><h3>{material.title}</h3><p className="muted">{material.filename} · 版本 {material.version}{current ? '（当前）' : '（历史，只读）'}</p></div><button disabled={busy} onClick={() => void download()}><Download size={14}/> 下载原件</button></div><p className="form-hint">保存于 {time(material.createdAt)} · 原件 {number(material.rawBytes)} 字节 · {(isDocument || isImage ? material.format : material.encoding).toUpperCase()}</p>
    <div className="materials-actions">{material.previous ? <button disabled={busy} onClick={() => void previous()}>查看上一版本</button> : null}{!current ? <button disabled={busy} onClick={() => choose(head)}>返回当前版本</button> : null}</div>
    {current && !readOnly ? <MaterialMetadata material={material} base={base} saved={saved}/> : <p className="muted">{purposes[material.purpose]} · {material.selected ? '已选入开书' : '未选入开书'}{material.hidden ? ' · 已隐藏' : ''}{material.sourceNote ? ` · ${material.sourceNote}` : ''}</p>}
    {document ? <DocumentNotice document={document} segments={page?.document?.segments}/> : null}
    {isImage ? <><ImageMaterialPreview material={material} base={base}/>{material.extraction.status !== 'prepared' ? <p className="error-text">{materialExtractionProblem(material)}</p> : null}</> : material.extraction.status === 'ready' ? <><pre className="materials-text" aria-label={isDocument ? '文档提取文字' : '材料原文'}>{page?.text ?? '正在读取文字…'}</pre><div className="source-pages"><button disabled={!page || !offsets.length} onClick={() => { setOffset(offsets.at(-1)!); setOffsets(old => old.slice(0, -1)); }}>上一段</button><small>{page ? `${number(page.start + 1)}–${number(page.end)} / ${number(page.total)} 字符` : '读取中'}</small><button disabled={!page || page.nextOffset === null} onClick={() => { if (page?.nextOffset !== undefined && page.nextOffset !== null) { setOffsets(old => [...old, offset]); setOffset(page.nextOffset); } }}>下一段</button></div></> : <p className="error-text">{materialExtractionProblem(material)}</p>}
    {current && !readOnly ? <label className="materials-file-button">替换原件并保存为新版本<input type="file" aria-label="替换材料原件" accept=".txt,.md,.docx,.pdf,.png,.jpg,.jpeg,.webp" disabled={busy} onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) replace(file); }}/></label> : null}
    <details className="source-hashes"><summary>确切版本与来源标识</summary><p>材料：{material.materialId}</p><p>版本摘要：{material.hash}</p><p>原件摘要：{material.rawHash}</p>{material.extraction.status === 'ready' ? <p>文本摘要：{material.extraction.textHash}</p> : material.extraction.status === 'prepared' ? <><p>图片处理摘要：{material.extraction.artifactHash}</p><p>预览摘要：{material.extraction.view.hash}</p></> : <p>提取结果：{material.extraction.error}</p>}</details>{error ? <p className="error-text" role="alert">{error}</p> : null}
  </section>;
}

function MaterialMetadata({ material, base, saved }: { material: MaterialVersion; base: string; saved: (value: MaterialVersion) => void }) {
  const [title, setTitle] = useState(material.title), [purpose, setPurpose] = useState(material.purpose), [sourceNote, setSourceNote] = useState(material.sourceNote);
  const [selected, setSelected] = useState(material.selected), [hidden, setHidden] = useState(material.hidden), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const isDocument = material.format === 'pdf' || material.format === 'docx';
  const isImage = isImageMaterial(material);
  const [imageReference, setImageReference] = useState<MaterialImageReference>(material.imageReference ?? emptyImageReference());
  const imageReady = material.extraction.status === 'prepared' && material.extraction.view.bytes <= MATERIAL_IMAGE_READ_LIMITS.viewBytes;
  const artifactHash = 'artifactHash' in material.extraction ? material.extraction.artifactHash : undefined;
  const [accepted, setAccepted] = useState(!!artifactHash && material.acceptedTextOnly?.artifactHash === artifactHash);
  const pending = useRef<AbortController | null>(null), mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; pending.current?.abort(); }; }, []);
  async function save() { const controller = new AbortController(); pending.current = controller; setBusy(true); setError('');
    const body: SaveMaterialInput = { materialId: material.materialId, expected: ref(material), filename: material.filename, title, sourceNote, format: material.format, encoding: material.encoding, purpose, selected, hidden,
      ...(isDocument ? { acceptedTextOnly: accepted && artifactHash ? { artifactHash } : null } : {}), ...(isImage ? { imageReference } : {}) };
    try { const result = await api<{ material: MaterialVersion }>(`${base}/update`, { method: 'POST', body, signal: controller.signal }); if (mounted.current && !controller.signal.aborted) saved(result.material); }
    catch (err) { if (!controller.signal.aborted) setError(messageOf(err)); } finally { if (mounted.current) setBusy(false); }
  }
  return <details className="materials-metadata"><summary>调整标题、用途与后续选择</summary><form onSubmit={event => { event.preventDefault(); void save(); }}><fieldset disabled={busy}><label>标题<input value={title} maxLength={240} onChange={event => setTitle(event.target.value)}/></label><label>用途<select value={purpose} onChange={event => setPurpose(event.target.value as MaterialPurpose)}>{Object.entries(purposes).filter(([value]) => !isImage || value !== 'existing-prose').map(([value, label]) => <option key={value} value={value}>{label}</option>)}</select></label><label>来源说明<textarea value={sourceNote} maxLength={2000} rows={2} onChange={event => setSourceNote(event.target.value)}/></label>{isImage ? <ImageReferenceFields value={imageReference} change={setImageReference}/> : null}{isDocument && material.extraction.status === 'ready' ? <label className="materials-check"><input type="checkbox" checked={accepted} onChange={event => { setAccepted(event.target.checked); if (!event.target.checked) setSelected(false); }}/> 接受仅使用这个版本的提取文字</label> : null}<label className="materials-check"><input type="checkbox" checked={selected} disabled={isImage ? !imageReady && !selected : material.extraction.status !== 'ready' || isDocument && !accepted} onChange={event => setSelected(event.target.checked)}/> 用于后续开书</label><label className="materials-check"><input type="checkbox" checked={hidden} onChange={event => setHidden(event.target.checked)}/> 从默认列表隐藏</label><p className="form-hint">保存为新版本，历史任务引用的旧版本保留。若版本已被其他操作更改，请刷新后再保存。</p><button disabled={!title.trim() || isImage && (imageReference.focus.length > 8 || imageReference.focus.some(item => item.length > 80))}>{busy ? '保存中…' : '保存为新版本'}</button></fieldset></form>{error ? <p className="error-text" role="alert">{error}</p> : null}</details>;
}
