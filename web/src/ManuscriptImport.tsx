import { useEffect, useRef, useState } from 'react';
import type { ManuscriptEncoding, ManuscriptFormat, ManuscriptSection } from '../../src/manuscript/types';
import { MAX_MANUSCRIPT_BYTES, MAX_MANUSCRIPT_SECTIONS } from '../../src/manuscript/types';
import type { PublicJob } from './types';
import { api, messageOf } from './api';
import { Modal } from './primitives';
import { FilePicker } from './FilePicker';
import { inspectManuscript, manuscriptPath } from './manuscript-api';
import type { ManuscriptInspection, SplitRule, TextPage } from './manuscript-api';
import { number } from './labels';

const PAGE = 12_000, LIST_PAGE = 40;
export function ManuscriptImport({ projectId, close, saved }: { projectId: string; close: () => void; saved: (job: PublicJob) => void }) {
  const [file, setFile] = useState<File>(), [encoding, setEncoding] = useState<ManuscriptEncoding>('utf-8'), [format, setFormat] = useState<ManuscriptFormat>('txt'), [split, setSplit] = useState<SplitRule>('auto');
  const [inspection, setInspection] = useState<ManuscriptInspection>(), [sections, setSections] = useState<ManuscriptSection[]>([]), [selected, setSelected] = useState(0);
  const [pageOffset, setPageOffset] = useState(0), [page, setPage] = useState<TextPage>(), [cursor, setCursor] = useState<number>();
  const [checking, setChecking] = useState(false), [saving, setSaving] = useState(false), [error, setError] = useState('');
  const alive = useRef(true), generation = useRef(0), pending = useRef<AbortController | null>(null), held = useRef<string | undefined>(undefined);
  const base = manuscriptPath(projectId), section = sections[selected];
  function release(id = held.current) { if (id === held.current) held.current = undefined; if (id) void api(`${base}/inspections/${encodeURIComponent(id)}`, { method: 'DELETE' }).catch(() => undefined); }
  function invalidate() { pending.current?.abort(); generation.current++; release(); setInspection(undefined); setSections([]); setPage(undefined); setChecking(false); setCursor(undefined); }
  useEffect(() => { alive.current = true; return () => { alive.current = false; generation.current++; pending.current?.abort(); release(); }; }, []);
  async function inspect(next = file, nextFormat = format, nextEncoding = encoding, nextSplit = split) {
    if (!next) return; invalidate(); const current = ++generation.current, abort = new AbortController(), id = crypto.randomUUID(); pending.current = abort; held.current = id;
    setChecking(true); setError('');
    try {
      if (!next.size) throw new Error('这个文件没有内容。');
      if (next.size > MAX_MANUSCRIPT_BYTES) throw new Error('单份来源稿暂支持 16 MiB 以内的 TXT 或 Markdown 文件。');
      const result = await inspectManuscript(projectId, next, { encoding: nextEncoding, format: nextFormat, split: nextSplit }, id, abort.signal);
      if (!alive.current || current !== generation.current) { release(id); return; }
      if (result.inspectionId !== id) throw new Error('检查编号不一致，请重新预览。');
      setInspection(result); setSections(result.preview.sections); setSelected(0); setPageOffset(result.preview.sections[0]?.start ?? 0);
    } catch (err) { release(id); if (alive.current && current === generation.current && !abort.signal.aborted) setError(err instanceof Error ? err.message : messageOf(err)); }
    finally { if (alive.current && current === generation.current) setChecking(false); }
  }
  useEffect(() => {
    setPage(undefined); setCursor(undefined); if (!inspection || !section) return;
    const abort = new AbortController(), offset = Math.max(section.start, Math.min(pageOffset, section.end)), limit = Math.max(1, Math.min(PAGE, section.end - offset));
    void api<TextPage>(`${base}/inspections/${encodeURIComponent(inspection.inspectionId)}/text?offset=${offset}&limit=${limit}`, { signal: abort.signal }).then(result => { if (!abort.signal.aborted) setPage(result); }).catch(err => { if (!abort.signal.aborted) setError(messageOf(err)); });
    return () => abort.abort();
  }, [base, inspection?.inspectionId, section?.start, section?.end, pageOffset]);
  function choose(index: number) { setSelected(index); setPageOffset(sections[index]!.start); }
  function merge() { if (!section || !sections[selected + 1]) return; setSections(items => items.flatMap((item, index) => index === selected ? [{ ...item, end: items[index + 1]!.end }] : index === selected + 1 ? [] : [item])); setCursor(undefined); }
  function divide() { if (!section || cursor === undefined || cursor <= section.start || cursor >= section.end || sections.length >= MAX_MANUSCRIPT_SECTIONS) return; setSections(items => items.flatMap((item, index) => index === selected ? [{ ...item, end: cursor }, { title: [...`${item.title}（续）`].slice(0, 200).join(''), start: cursor, end: item.end }] : [item])); setPageOffset(section.start); setCursor(undefined); }
  async function confirm() {
    if (!inspection) return; setSaving(true); setError('');
    try { const result = await api<{ job: PublicJob }>(`${base}/import`, { method: 'POST', body: { inspectionId: inspection.inspectionId, sections } }); held.current = undefined; if (alive.current) saved(result.job); }
    catch (err) { release(inspection.inspectionId); if (alive.current) { setInspection(undefined); setSections([]); setError(`${messageOf(err)} 请重新检查文件后继续。`); } } finally { if (alive.current) setSaving(false); }
  }
  const listStart = Math.floor(selected / LIST_PAGE) * LIST_PAGE;
  return <Modal variant="backup" title="导入稿件" close={close} locked={saving}>
    <p className="muted">导入后保存为来源稿。逐章审查后再收录为正式稿。</p>
    <div className="manuscript-import-settings">
      <FilePicker label="选择原始稿件" hint="TXT 或 Markdown · 上限 16 MiB"
        accept=".txt,.md,text/plain,text/markdown" disabled={saving} selection={file?.name}
        choose={next => {
          const nextFormat = /\.md$/iu.test(next.name) ? 'md' : 'txt';
          setFile(next); setFormat(nextFormat); void inspect(next, nextFormat);
        }}/>
      <label>文件编码<select aria-label="文件编码" value={encoding} disabled={saving} onChange={event => { invalidate(); setEncoding(event.target.value as ManuscriptEncoding); }}><option value="utf-8">UTF-8（严格解码）</option><option value="gb18030">GB18030（严格解码）</option></select></label><label>文本格式<select aria-label="文本格式" value={format} disabled={saving} onChange={event => { invalidate(); setFormat(event.target.value as ManuscriptFormat); }}><option value="txt">TXT</option><option value="md">Markdown</option></select></label><label>拆章方式<select aria-label="拆章方式" value={split} disabled={saving} onChange={event => { invalidate(); setSplit(event.target.value as SplitRule); }}><option value="auto">识别章节标题</option><option value="single">保留为一章</option><option value="markdown-h1">Markdown 一级标题</option><option value="markdown-h2">Markdown 二级标题</option><option value="markdown-h3">Markdown 三级标题</option></select></label></div>
    <p className="form-hint">只统一换行和开头编码标记。短前言、空章、标题行和 Markdown 标记都保留；不执行 HTML 或抓取链接。编码无法解读时请切换后重新检查。</p>
    {checking ? <p role="status">正在解码并识别章节… <button onClick={() => { invalidate(); setError('已取消检查，小说内容未改变。'); }}>取消检查</button></p> : file ? <button disabled={saving} onClick={() => void inspect()}>重新检查稿件</button> : null}
    {inspection ? <section className="source-split-preview" aria-label="拆章预览"><div className="section-line"><h3>{inspection.preview.filename}</h3><span>{number(sections.length)} 章 · {number(inspection.preview.codePoints)} 字符 · {number(inspection.preview.hanCharacters)} 汉字</span></div>{inspection.preview.warnings.length ? <ul className="backup-warnings">{inspection.preview.warnings.map((warning, index) => <li key={index}>{warning}</li>)}</ul> : null}<p className="notice">所有原文连续保留。调整标题只改章节名称，不改正文中的原有标题。</p>
      <div className="source-split-layout"><div className="source-sections" aria-label="来源稿章节"><div className="source-pages"><button disabled={saving || !listStart} onClick={() => choose(Math.max(0, listStart - LIST_PAGE))}>上一组</button><small>{listStart + 1}–{Math.min(listStart + LIST_PAGE, sections.length)}</small><button disabled={saving || listStart + LIST_PAGE >= sections.length} onClick={() => choose(listStart + LIST_PAGE)}>下一组</button></div>{sections.slice(listStart, listStart + LIST_PAGE).map((item, index) => <button key={`${item.start}:${item.end}`} disabled={saving} className={selected === listStart + index ? 'selected' : ''} onClick={() => choose(listStart + index)}><strong>{listStart + index + 1}. {item.title}</strong><small>{number(item.end - item.start)} 字符</small></button>)}</div>
      {section ? <div className="source-section-editor"><label>章节名称<input aria-label="来源章节名称" maxLength={200} value={section.title} disabled={saving} onChange={event => setSections(items => items.map((item, index) => index === selected ? { ...item, title: event.target.value } : item))}/></label><div className="source-edit-actions"><button disabled={saving || !sections[selected + 1]} onClick={merge}>与下一章合并</button><button disabled={saving || cursor === undefined || cursor <= section.start || cursor >= section.end || sections.length >= MAX_MANUSCRIPT_SECTIONS} onClick={divide}>在光标处拆分</button></div><p className="form-hint">点击下方原文选择拆分位置。只能合并相邻章节，所有文字保持原顺序。</p>{page ? <textarea aria-label="拆章原文预览" className="source-text-preview" readOnly value={page.text} onSelect={event => { const position = event.currentTarget.selectionStart, previous = page.text.charCodeAt(position - 1), next = page.text.charCodeAt(position); setCursor(previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? undefined : page.offset + [...page.text.slice(0, position)].length); }}/> : <p role="status">正在读取原文…</p>}<div className="source-pages"><button disabled={saving || pageOffset <= section.start} onClick={() => setPageOffset(Math.max(section.start, pageOffset - PAGE))}>上一段原文</button><small>第 {number(Math.max(0, pageOffset - section.start) + 1)}–{number(Math.min(section.end, pageOffset + PAGE) - section.start)} 字符</small><button disabled={saving || pageOffset + PAGE >= section.end} onClick={() => setPageOffset(pageOffset + PAGE)}>下一段原文</button></div></div> : null}</div>
    </section> : null}{error ? <p role="alert" className="error-text">{error}</p> : null}<div className="modal-actions"><button disabled={saving} onClick={close}>取消</button><button className="primary" disabled={saving || checking || !inspection || !sections.length || sections.some(item => !item.title.trim())} onClick={() => void confirm()}>{saving ? '正在保存来源稿…' : '保存来源稿，暂不审查'}</button></div>
  </Modal>;
}
