import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AgentWorkspace } from './WorkspacePanels';
import { useDesk, useDraft } from './author-desk';
import { fieldPosition, fieldText, matchPosition, sourcePosition } from './text-position';
import { rememberPlace } from './reading-place';
import { scalarAtLine, textRange, useChapterAnchor } from './reader-anchor';
import { ProposalReview } from './SelectionEdit';
import type { JobDetail } from './types';
import { DraftButton, DraftEditor } from './DraftEditor';
import type { FormEvent, ReactNode, RefObject } from 'react';
import { ArrowUpRight, History, MessageSquareText, Pencil, Sparkles, X } from 'lucide-react';
import type { AcceptedChapter, ChapterSummary, Connection, PublicJob } from './types';
import { api, messageOf, projectPath } from './api';
import { time } from './labels';
import { readBudget } from './WritingControl';
import { ChapterModelFields, useRevisionModel } from './RevisionModelFields';
import type { RevisionSettings } from './RevisionModelFields';
import { ChapterComparison } from './ChapterComparison';
import { ChapterQuoteAction, quoteInstruction } from './ChapterQuote';
import type { ChapterQuote } from './ChapterQuote';

export type RevisionDraft = { settings: RevisionSettings; mode: 'agent' | 'text'; instruction: string; replacement: string; quote: ChapterQuote | null; editing: boolean };
type Version = ChapterSummary & { current: boolean };
export function ChapterRevision({ jobDetail, children, refresh, generation, active = true, draftCache, actionsHost, chapter, textRef, finalChapter, hasOpenJob, connections, allowFixture, started, readOnly = false }: {
  refresh: () => void; generation: number; active?: boolean; draftCache?: RefObject<Map<string, RevisionDraft>>; actionsHost?: HTMLDivElement | null; chapter: AcceptedChapter; finalChapter: number; hasOpenJob: boolean; connections: Connection[];
  textRef: RefObject<HTMLDivElement | null>; children?: ReactNode; jobDetail: JobDetail | null;
  allowFixture: boolean; readOnly?: boolean; started: (id: string) => void;
}) {
  const desk = useDesk(), { draft, error: draftError, reload } = useDraft(chapter, generation);
  const [authoring, setAuthoring] = useState(false);
  const [cursor, setCursor] = useState<{ start: number; end: number } | null>(null);
  const suggestion = jobDetail?.selection;
  const eligible = !!draft && !!suggestion?.replacement && suggestion.source === chapter.candidateId && !readOnly;
  // Opening a book or browsing old jobs must not hide the author's draft.
  const preview = eligible && desk.proposal === jobDetail?.job.id;
  useChapterAnchor(textRef, chapter, generation, active && !authoring && !preview, readOnly);
  const draftKey = [chapter.projectId, generation, chapter.candidateId].join(':');
  const savedDraft = draftCache?.current.get(draftKey);
  const model = useRevisionModel(connections, allowFixture, savedDraft?.settings);
  const agent = useContext(AgentWorkspace);
  const [focusRequest, setFocusRequest] = useState(0);
  const compactForm = !savedDraft && !desk.revisionOpen;
  const [editing, setEditing] = useState(savedDraft?.editing ?? true), [history, setHistory] = useState(false);
  const [mode, setMode] = useState<'agent' | 'text'>(savedDraft?.mode ?? 'agent'), [instruction, setInstruction] = useState(savedDraft?.instruction ?? '');
  const [replacement, setReplacement] = useState(savedDraft?.replacement ?? chapter.text), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [versions, setVersions] = useState<Version[]>([]), [historical, setHistorical] = useState<AcceptedChapter | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false), [historyError, setHistoryError] = useState('');
  const [quote, setQuote] = useState<ChapterQuote | null>(savedDraft?.quote ?? null);
  useEffect(() => {
    if (model.edited || instruction || quote || replacement !== chapter.text) {
      draftCache?.current.set(draftKey, { mode, instruction, replacement, quote, editing, settings: model.settings });
    } else draftCache?.current.delete(draftKey);
  }, [draftKey, chapter.text, draftCache, model.edited, model.settings, mode, instruction, replacement, quote, editing]);
  const instructionField = useRef<HTMLTextAreaElement>(null);
  const [focusModel, setFocusModel] = useState(false);
  useEffect(() => {
    if (!focusModel || busy) return;
    // Wait for the fieldset to be enabled. A failed refresh must not leave
    // a pending focus request that fires on an unrelated update.
    setFocusModel(false);
    const picker = model.picker.current;
    const details = picker?.closest('details');
    if (active && !hasOpenJob && !readOnly && picker && details) { details.open = true; picker.focus(); }
  }, [focusModel, active, busy, model.picker, hasOpenJob, readOnly]);
  const quotedInstruction = quoteInstruction(chapter.chapter, quote);
  const instructionLimit = 4000 - quotedInstruction.length;
  const epoch = useRef(0), mounted = useRef(true);
  const base = `${projectPath(chapter.projectId)}/chapters/${chapter.chapter}/versions`;
  useEffect(() => {
    if (!history) return;
    const abort = new AbortController(); let current = true;
    setHistoryLoading(true); setHistoryError('');
    void api<{ versions: Version[] }>(base, { signal: abort.signal }).then(result => {
      if (current) { setVersions([...result.versions].sort((a, b) => a.canonRevision - b.canonRevision)); }
    }).catch(err => { if (current) setHistoryError(messageOf(err)); }).finally(() => { if (current) setHistoryLoading(false); });
    return () => { current = false; abort.abort(); };
  }, [history, base, chapter.candidateId]);
  useEffect(() => { mounted.current = true; return () => { epoch.current++; mounted.current = false; }; }, []);
  useEffect(() => {
    if (!editing || !active || focusRequest === 0) return;
    const frame = requestAnimationFrame(() => { instructionField.current?.focus(); instructionField.current?.scrollIntoView({ block: 'nearest' }); });
    return () => cancelAnimationFrame(frame);
  }, [active, editing, quote, focusRequest]);
  async function readVersion(id: string) {
    const current = ++epoch.current; setHistoryLoading(true); setHistorical(null); setHistoryError('');
    try {
      const result = await api<{ chapter: AcceptedChapter }>(`${base}/${encodeURIComponent(id)}`);
      if (current === epoch.current) setHistorical(result.chapter);
    } catch (err) { if (current === epoch.current) setHistoryError(messageOf(err)); }
    finally { if (current === epoch.current) setHistoryLoading(false); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!instruction.trim()) { setError('请填写修订要求。'); instructionField.current?.focus(); return; }
    if (instruction.length > instructionLimit) { setError('引用原文与修订要求合计最多4000字符，请缩短选段或要求。'); return; }
    if (quote && quote.candidateId !== chapter.candidateId) { setError('正文版本已改变，请重新选择引用。'); return; }
    if (readOnly || busy || hasOpenJob || !model.selected) return;
    const data = new FormData(event.currentTarget);
    if (data.get('connectionId') !== model.selected.id) return;
    setBusy(true); setError('');
    try {
      if (model.selected.id !== 'fixture') {
        const latest = await api<{ connections: Connection[] }>('/connections');
        if (!mounted.current) return;
        if (!model.matches(latest.connections)) { setFocusModel(true); refresh(); return; }
      }
      const result = await api<{ job: PublicJob }>(`${projectPath(chapter.projectId)}/revisions`, { method: 'POST', body: {
        chapter: chapter.chapter, expectedCandidateId: chapter.candidateId, instruction: quotedInstruction + instruction,
        ...(mode === 'text' ? { replacementText: replacement } : {}),
        connectionId: model.selected.id, budget: readBudget(data),
      } });
      draftCache?.current.delete(draftKey);
      if (mounted.current) { model.reset(); setInstruction(''); setQuote(null); setReplacement(chapter.text); setEditing(false); desk.setRevisionOpen(false); started(result.job.id); }
    } catch (err) { if (mounted.current) setError(messageOf(err)); } finally { if (mounted.current) setBusy(false); }
  }
  const draftField = useRef<HTMLTextAreaElement>(null);
  function position(start: number, end = start) {
    if (!draft) return;
    const match = matchPosition(fieldText(chapter.text), fieldText(draft.snapshot().current.body),
      fieldPosition(chapter.text, start), fieldPosition(chapter.text, end));
    setCursor(match);
    if (!match.exact && end > start) setError('草稿里的原句已经改动或有多处相同。请核对后再选。');
  }
  function changeView(edit: boolean) {
    if (!draft) return;
    const root = textRef.current, field = draftField.current;
    const pane = (root || field)?.closest<HTMLElement>('.document-scroll');
    if (edit && pane && root) {
      const at = pane.scrollTop <= 1 ? 0 : scalarAtLine(root, pane.getBoundingClientRect().top + pane.clientHeight * .28);
      position([...chapter.text].slice(0, at).join('').length);
    } else if (!edit && field && pane && !readOnly) {
      const mirror = document.createElement('div');
      mirror.className = 'author-input measure-input';
      mirror.style.width = field.clientWidth + 'px'; mirror.textContent = field.value;
      field.parentElement!.appendChild(mirror);
      const y = pane.getBoundingClientRect().top + pane.clientHeight * .28;
      const at = pane.scrollTop <= 1 ? 0 : scalarAtLine(mirror, y - field.getBoundingClientRect().top + mirror.getBoundingClientRect().top);
      mirror.remove();
      const source = fieldText(chapter.text);
      const mapped = matchPosition(field.value, source, [...field.value].slice(0, at).join('').length);
      const offset = [...chapter.text.slice(0, sourcePosition(chapter.text, mapped.start))].length;
      rememberPlace(chapter.projectId, generation, chapter.chapter, { source: chapter.candidateId, offset, continuous: false });
      setCursor(null);
    }
    setAuthoring(edit);
  }
  function openEditor() { desk.setRevisionOpen(true); setEditing(true); agent.open(); setFocusRequest(value => value + 1); }
  useLayoutEffect(() => {
    const req = desk.request;
    if (!req || !active || req.source !== chapter.candidateId || (req.action === 'edit' && !draft) || !desk.consume(req.nonce)) return;
    const chars = [...chapter.text];
    const start = chars.slice(0, req.at).join('').length, end = chars.slice(0, req.end).join('').length;
    if (req.action === 'edit' && !readOnly && draft) {
      position(start, end);
      setAuthoring(true);
      return;
    }
    setAuthoring(false);
    if (req.action === 'quote' && !readOnly && !hasOpenJob) {
      setQuote({ candidateId: req.source, start: req.at, end: req.end, text: chapter.text.slice(start, end) });
      openEditor(); return;
    }
    const id = requestAnimationFrame(() => {
      const node = textRef.current;
      if (!node || node.textContent !== chapter.text) return;
      const range = textRange(node, start, end);
      if (!range) return;
      const pane = textRef.current?.closest('.document-scroll');
      if (pane) pane.scrollTop += range.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientHeight / 3;
      if (start !== end) { document.getSelection()?.removeAllRanges(); document.getSelection()?.addRange(range); }
    });
    return () => cancelAnimationFrame(id);
  }, [desk.request, chapter, desk.request?.action === 'edit' ? draft : null, active, readOnly, textRef]);
  function reviewDraft(body: string) {
    setMode('text'); setQuote(null); setReplacement(body); setInstruction(value => value || '按我的改稿复核本章，保留措辞，并检查后文是否需要同步调整。');
    setError(''); openEditor();
  }
  const actions = <div className="revision-actions">
    {eligible && <button className="toggle-advice" aria-label={preview ? '返回正文' : '查看选段建议'} title={preview ? '返回正文' : '查看选段建议'} onClick={() => desk.showProposal(preview ? null : jobDetail!.job.id)}>
      {preview ? '返回正文' : <><Sparkles size={15}/><span>查看选段建议</span></>}</button>}
    {!preview && <>
    {!readOnly && draft ? <DraftButton draft={draft} active={authoring} change={changeView}/> : null}<button aria-label="修订本章" title="修订本章" disabled={readOnly || hasOpenJob || busy} onClick={openEditor}><MessageSquareText size={15}/><span>修订本章</span></button>
      <button aria-label="版本记录" title="版本记录" onClick={() => setHistory(!history)} aria-expanded={history}><History size={15}/><span>版本记录</span></button></>}</div>;
  const composer = <div className="revision-composer" hidden={!active}>{compactForm && editing ?
    <button className="revision-invite" disabled={readOnly || busy || hasOpenJob} onClick={openEditor}>
      <MessageSquareText size={15}/><span>修订第 {chapter.chapter} 章</span><ArrowUpRight size={15}/>
    </button> : editing ? <form className="stack-form revision-form" onSubmit={submit} aria-label="修订本章">
      <div className="section-line"><h3>修订第 {chapter.chapter} 章</h3><button type="button" className="icon-button" aria-label="关闭修订" onClick={() => { setEditing(false); desk.setRevisionOpen(false); }} disabled={busy}><X size={18}/></button></div>
      <p className="form-hint">{chapter.chapter < finalChapter
        ? <>复核第 {chapter.chapter}–{finalChapter} 章，全部通过后一起替换正式稿件。</>
        : '复核通过后替换本章正式稿。'}</p>
      <fieldset disabled={readOnly || busy || hasOpenJob}>
        {quote ? <div className="revision-quote"><div className="section-line"><span>第 {chapter.chapter} 章正式稿 · 第 {quote.start + 1}–{quote.end} 字符</span><button type="button" onClick={() => setQuote(null)}>移除引用</button></div><blockquote tabIndex={0} aria-label="引用原文">{quote.text}</blockquote></div> : null}
        <label className="revision-input"><span className="sr-only">修订要求</span><textarea ref={instructionField} aria-label="修订要求" required maxLength={instructionLimit} rows={4} value={instruction} onChange={event => setInstruction(event.target.value)} placeholder="输入修订要求…"/></label>
        {instruction.length > instructionLimit ? <p className="error-text" role="alert">引用原文与修订要求合计最多4000字符，请缩短选段或要求。</p> : null}
        <label className="revision-mode"><span className="sr-only">修订方式</span><select aria-label="修订方式" value={mode} onChange={event => setMode(event.target.value as 'agent' | 'text')}><option value="agent">Agent 修订</option><option value="text">手动改稿</option></select></label>
        {mode === 'text' ? <label>待审正文<textarea aria-label="待审正文" className="revision-text" required maxLength={100000} rows={12} value={replacement} onChange={event => setReplacement(event.target.value)}/></label> : null}
        <ChapterModelFields model={model}/>
        <button className="primary" disabled={busy || instruction.length > instructionLimit || !model.selected}>{busy ? '正在创建修订…' : '开始修订并复核后文'}</button>
      </fieldset>
    </form> : null}{!editing ? <button className="full-width" onClick={openEditor}><Pencil size={15}/>继续修订本章</button> : null}{error ? <p className="error-text" role="alert">{error}</p> : null}</div>;
  return <><section hidden={!active} className="revision-tools" aria-label="章节修订与版本">
    <ChapterQuoteAction chapter={chapter} textRef={textRef} disabled={!active || authoring || preview || readOnly || busy} choose={value => { setQuote(value); openEditor(); setError(''); }}/>
    {active ? actionsHost ? createPortal(actions, actionsHost) : actions : null}
    {hasOpenJob ? <p className="form-hint">当前任务结束后可修订。</p> : null}
    {!preview && (agent.host ? createPortal(composer, agent.host) : composer)}
    {history ? <div className="revision-history"><h3>已发布的章节版本</h3>
      <div className="version-list">{versions.map((version, index) => <button key={version.candidateId} onClick={() => { void readVersion(version.candidateId); }} className={historical?.candidateId === version.candidateId ? 'selected' : ''}><strong>版本 {index + 1}{version.current ? ' · 当前正式稿' : ''}</strong><small>{time(version.committedAt)}</small></button>)}</div>
      {historyError ? <p className="error-text" role="alert">{historyError}</p> : null}
      {historyLoading ? <p className="muted" role="status">正在读取版本…</p> : null}
      {historical ? <div className="historical-preview"><h4>{historical.candidateId === chapter.candidateId ? '当前正式稿' : '历史稿件（只读）'}</h4><div className="prose">{historical.text}</div>
        {historical.candidateId !== chapter.candidateId ? <div className="edition-actions">
          <ChapterComparison current={chapter} other={historical} label={`版本 ${versions.findIndex(item => item.candidateId === historical.candidateId) + 1}`}/>
          <button disabled={readOnly || hasOpenJob || busy} onClick={() => { setQuote(null); setReplacement(historical.text); setInstruction('恢复所选历史版本的正文，并重新处理后续章节的连续性与设定。'); setMode('text'); openEditor(); }}>以此版本发起修订</button></div> : null}</div> : null}
    </div> : null}
    {draftError ? <p role="alert" className="draft-error">{draftError}<button onClick={reload}>重新读取草稿</button></p> : null}
  </section>
  {active && (preview && suggestion && draft && jobDetail ? <ProposalReview key={jobDetail.job.id}
    edit={suggestion} draft={draft} close={() => desk.showProposal(null)}
    applied={(start, end) => {
      const next = draft.snapshot().current.body;
      desk.showProposal(null); setCursor({ start: fieldPosition(next, start), end: fieldPosition(next, end) }); setAuthoring(true);
    }}/> : authoring && draft && !readOnly ? <DraftEditor editor={draftField} key={cursor ? cursor.start + ':' + cursor.end : 'draft'} active={active} draft={draft}
    source={chapter.candidateId} chapter={chapter.chapter} reload={reload} initial={cursor} submit={reviewDraft} canSubmit={!busy && !hasOpenJob}/> : children)}
  </>;
}
