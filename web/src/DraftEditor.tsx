import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { RefObject } from 'react';
import { fieldText, sourceRange } from './text-position';
import { createPortal } from 'react-dom';
import { Bookmark, MessageSquareText, ArrowDown, ArrowUp, Check, CloudOff, Download, Eye, PencilLine, Redo2, RotateCcw, Search, Send, Undo2, X } from 'lucide-react';
import { ApiError, messageOf } from './api';
import { downloadText, useDesk } from './author-desk';
import { DraftBuffer, findInText, replaceText } from './draft-buffer';
import type { Entry } from './draft-buffer';
import { number } from './labels';
import { EditActions } from './SelectionEdit';

type Range = Pick<Entry, 'start' | 'end'>;
const rangeOf = (field: HTMLTextAreaElement) => ({ start: field.selectionStart, end: field.selectionEnd });

export function SaveStatus({ draft }: { draft: DraftBuffer }) {
  const { current, saving, error } = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const text = error ? '尚未保存' : saving ? '保存中' : current.body === draft.original ? '与正式稿一致' : '草稿已保存';
  return <span className={'save-status' + (error ? ' save-error' : '')}>{error ? <CloudOff size={14}/> : !saving && <Check size={13}/>}{text}</span>;
}
export function DraftButton({ draft, active, change }: { draft: DraftBuffer; active: boolean; change: (edit: boolean) => void }) {
  const state = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const label = active ? '看正式稿' : state.current.body !== draft.original ? '继续编辑' : '编辑正文';
  return <button type="button" className="edit-toggle" aria-pressed={active} title={label + ' (Ctrl+E)'} aria-label={label} onClick={() => change(!active)}>
    {active ? <Eye size={15}/> : <PencilLine size={15}/>}<span>{label}</span>{!active && (state.error || state.current.body !== draft.original) ? <i/> : null}
  </button>;
}

export function DraftEditor({ editor, draft, source, chapter, reload, submit, canSubmit, initial, active }: {
  editor: RefObject<HTMLTextAreaElement | null>; source: string;
  draft: DraftBuffer; chapter: number; reload: () => void; submit: (body: string) => void; canSubmit: boolean;
  initial: Range | null; active: boolean;
}) {
  const desk = useDesk();
  const state = useSyncExternalStore(draft.subscribe, draft.snapshot);
  const { current, saving, error } = state;
  const body = useMemo(() => fieldText(current.body), [current.body]);
  const composing = useRef(false);
  const prior = useRef<Range>({ start: 0, end: 0 });
  const [selection, setSelection] = useState<Range>(prior.current);
  const [finding, setFinding] = useState(false);
  const [notice, setNotice] = useState('');
  const find = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(''), [replace, setReplace] = useState('');
  const hits = useMemo(() => findInText(body, finding ? query : ''), [body, query, finding]);
  const selected = hits.indexOf(selection.start);
  const chars = useMemo(() => [...body].length, [body]);
  const selectedCount = [...body.slice(selection.start, selection.end)].length;
  const [focused, setFocused] = useState(false);
  const range = body.slice(selection.start, selection.end);
  useEffect(() => {
    const field = editor.current!;
    const update = () => {
      if (document.activeElement !== field || composing.current) return;
      setFocused(true);
      const pos = rangeOf(field);
      setSelection(old => old.start === pos.start && old.end === pos.end ? old : pos);
    };
    field.addEventListener('select', update);
    field.addEventListener('selectionchange', update);
    return () => { field.removeEventListener('select', update); field.removeEventListener('selectionchange', update); };
  }, []);
  const showRange = useCallback((target: Range, focus = true) => {
    const field = editor.current;
    if (!field) return;
    if (focus) field.focus({ preventScroll: true });
    field.setSelectionRange(target.start, target.end);
    setSelection(rangeOf(field));
    if (!focus) return;
    // Native textarea caret positioning does not scroll a growing outer pane.
    // Measure the same shaped prefix rather than assuming a fixed line length.
    const box = document.createElement('div');
    box.className = 'author-input measure-input';
    box.style.width = field.clientWidth + 'px';
    box.textContent = field.value.slice(0, target.start) + '\u200b';
    field.parentElement!.appendChild(box);
    const bottom = field.getBoundingClientRect().top + box.offsetHeight;
    const pane = field.closest('.document-scroll');
    box.remove();
    if (!pane) return;
    const rect = pane.getBoundingClientRect();
    if (bottom < rect.top + 108 || bottom > rect.bottom - 50) pane.scrollTop += bottom - rect.top - rect.height / 2;
  }, []);
  const restore = useRef<Range | null>(initial);
  const opened = useRef(false);
  useLayoutEffect(() => {
    if (!active) return;
    const field = editor.current!;
    function grow() {
      // Temporarily shrinking a long textarea can reset the outer scroll.
      const pane = field.closest('.document-scroll');
      const top = pane?.scrollTop;
      field.style.height = '0px';
      field.style.height = field.scrollHeight + 2 + 'px';
      if (pane && top !== undefined && pane.scrollTop !== top) pane.scrollTop = top;
    }
    grow();
    let width = field.clientWidth;
    const observer = new ResizeObserver(() => { if (width !== field.clientWidth && field.clientWidth) { width = field.clientWidth; grow(); } });
    observer.observe(field);
    const typography = new MutationObserver(grow);
    const pane = field.closest('.document-scroll');
    if (pane) typography.observe(pane, { attributes: true, attributeFilter: ['style'] });
    if (restore.current) { showRange(restore.current); restore.current = null; }
    else if (!opened.current) { field.focus({ preventScroll: true }); }
    opened.current = true;
    return () => { observer.disconnect(); typography.disconnect(); };
  }, [editor, active, body, showRange]);
  function write(next: Entry | null) {
    if (!next) { setNotice('替换后的草稿过长，请缩短到 10 万字符以内。'); return; }
    if (next.body === body) { showRange(next); return; }
    setNotice(''); restore.current = next; draft.edit(next, selection);
  }
  function undo(back: boolean) {
    if (composing.current) return;
    draft.step(back);
    const entry = draft.snapshot().current;
    if (entry.body === body) showRange(entry); else restore.current = entry;
  }
  const openFind = useCallback(() => {
    const field = editor.current!;
    const selectedText = field.value.slice(field.selectionStart, field.selectionEnd);
    if (selectedText && !/[\r\n]/u.test(selectedText)) setQuery(selectedText.slice(0, 200));
    setFinding(true);
    requestAnimationFrame(() => { find.current?.focus(); find.current?.select(); });
  }, []);
  useEffect(() => {
    if (!active) return;
    const down = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || document.querySelector('dialog[open]')) return;
      if (event.key === 'Escape' && finding) { event.preventDefault(); event.stopPropagation(); setFinding(false); editor.current?.focus(); }
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (['h', 'f'].includes(event.key.toLowerCase()) && (event.target === editor.current || finding)) { event.preventDefault(); openFind(); }
      if (event.key.toLowerCase() === 's' && event.target === editor.current) { event.preventDefault(); void draft.flush(true); }
    };
    document.addEventListener('keydown', down, true);
    return () => document.removeEventListener('keydown', down, true);
  }, [active, draft, finding, openFind]);
  function hit(direction: number) {
    if (!hits.length) return;
    const next = direction > 0 ? hits.find(p => p >= selection.end) ?? hits[0] : hits.findLast(p => p < selection.start) ?? hits.at(-1)!;
    showRange({ start: next, end: next + query.length });
  }
  function one() {
    const start = selected >= 0 ? hits[selected] : hits.find(p => p >= selection.end) ?? hits[0];
    if (start !== undefined) write(replaceText(body, start, start + query.length, replace));
  }
  function all() {
    if (body.length + hits.length * (replace.length - query.length) > 100000) { write(null); return; }
    const next = body.replaceAll(query, () => replace);
    write({ body: next, start: hits[0], end: hits[0] + replace.length });
  }
  const status = document.getElementById('writer-status');
  const exportDraft = () => downloadText(desk.title + '-第' + chapter + '章-草稿', current.body);
  function annotate(bookmark = false) {
    const copy = current.body === draft.original ? undefined : { draft, body: current.body };
    desk.annotate({ source, chapter, ...sourceRange(current.body, selection), copy }, bookmark);
  }
  const conflict = error instanceof ApiError && ['DESK_CHANGED','DESK_CONFLICT'].includes(error.code);
  return <section className="editor-sheet" aria-label={'第 ' + chapter + ' 章草稿'}>
    <div className="draft-tools">
      <div className="draft-tools-line">
        <button aria-label="撤销" title="撤销 (Ctrl+Z)" disabled={!draft.canUndo} onClick={() => undo(true)}><Undo2 size={15}/></button>
        <button aria-label="重做" title="重做 (Ctrl+Y)" disabled={!draft.canRedo} onClick={() => undo(false)}><Redo2 size={15}/></button>
        <button aria-label="查找和替换" title="查找和替换 (Ctrl+H)" aria-expanded={finding} onClick={() => finding ? setFinding(false) : openFind()}><Search size={15}/></button>
        <button aria-label="下载草稿" title="下载草稿" onClick={exportDraft}><Download size={15}/></button>
        <button aria-label="还原为正式稿" title="还原为正式稿（可撤销）" disabled={current.body === draft.original} onClick={() => write({ body: draft.original, start: 0, end: 0 })}><RotateCcw size={15}/></button>
        <SaveStatus draft={draft}/>
        <button className="submit-copy" disabled={!canSubmit || !!error || saving || !body.trim() || current.body === draft.original}
          title={canSubmit ? '在右栏确认修订要求与预算' : '等当前任务结束后再送审'} onClick={() => submit(current.body)}><Send size={14}/>送审</button>
      </div>
      {!finding && focused && !!range.trim() && range.length <= 3000 && sourceRange(current.body, selection).quote.length <= 3000 &&
        <div className="selection-strip" role="group" aria-label="草稿选段操作" onMouseDown={e => e.preventDefault()}>
          {desk.canSuggest && <EditActions open={mode => {
            const { start, end } = sourceRange(current.body, selection);
            desk.suggest({ chapter, source, mode, body: current.body, start, end, draft });
          }}/>}
          <button type="button" aria-label="加书签" title="加书签" onClick={() => annotate(true)}><Bookmark size={15}/></button>
          <button type="button" aria-label="添加批注" title="添加批注" onClick={() => annotate()}><MessageSquareText size={15}/></button>
        </div>}
      {finding && <div className="draft-find">
        <input type="text" ref={find} aria-label="查找文字" placeholder="查找" maxLength={200} value={query} onChange={e => setQuery(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); hit(e.shiftKey ? -1 : 1); } }}/>
        <span>{selected >= 0 ? (selected + 1) + ' / ' : ''}{hits.length} 处</span>
        <button disabled={!hits.length} aria-label="上一处匹配" onClick={() => hit(-1)}><ArrowUp size={14}/></button>
        <button disabled={!hits.length} aria-label="下一处匹配" onClick={() => hit(1)}><ArrowDown size={14}/></button>
        <button aria-label="关闭查找" onClick={() => setFinding(false)}><X size={14}/></button>
        <input type="text" aria-label="替换文字" placeholder="替换为" value={replace} maxLength={10000} onChange={e => setReplace(e.target.value)}/>
        <button className="replace-one" disabled={!hits.length} onClick={one}>替换</button>
        <button className="replace-all" disabled={!hits.length} onClick={all}>全部替换</button>
      </div>}
      {!!error && <div role="alert" className="draft-error">{messageOf(error)} <button onClick={exportDraft}>另存 TXT</button>
        {conflict ? <button onClick={reload}>重新读取</button> : <button onClick={() => void draft.flush(true)}>重试保存</button>}</div>}
      {notice && <div role="alert" className="draft-error">{notice}</div>}
    </div>
    <article className="reading-pane editing-pane">
      <div className="reading-meta">草稿 · 第 {chapter} 章 <span>{number(chars)} 字{selectedCount ? ' · 选中 ' + number(selectedCount) : ''}</span></div>
      <textarea ref={editor} aria-label="编辑正文草稿" className="author-input" value={body} spellCheck={false} maxLength={100000} rows={2}
        onFocus={() => setFocused(true)}
        onBlur={e => { if (!composing.current) void draft.flush(); if (!e.relatedTarget?.closest('.selection-strip')) setFocused(false); }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || !(e.ctrlKey || e.metaKey)) return;
          const key = e.key.toLowerCase();
          if (key === 'z' || key === 'y') { e.preventDefault(); undo(key === 'z' && !e.shiftKey); }
        }}
        onBeforeInput={e => { prior.current = rangeOf(e.currentTarget); }}
        onCompositionStart={e => { composing.current = true; prior.current = rangeOf(e.currentTarget); }}
        onCompositionEnd={() => { composing.current = false; void draft.flush(); }}
        onChange={e => {
          const field = e.currentTarget, pos = rangeOf(field);
          const type = (e.nativeEvent as InputEvent).inputType;
          draft.edit({ ...pos, body: field.value }, prior.current, composing.current || type === 'insertText' || type === 'deleteContentBackward', composing.current);
          prior.current = pos; setSelection(pos);
        }}/>
      {chars >= 98000 && <small className="form-hint">草稿最多 10 万字符</small>}
    </article>
    {active && status && createPortal(<span>{number(chars)} 字{selectedCount ? ' · 选中 ' + number(selectedCount) : ''} · <SaveStatus draft={draft}/></span>, status)}
  </section>;
}
