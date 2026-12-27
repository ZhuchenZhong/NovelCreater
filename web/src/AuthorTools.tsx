import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { Bookmark, BookOpen, Command, Download, FilePenLine, Feather, LocateFixed, MessageSquareText, Search, Trash2 } from 'lucide-react';
import { api, messageOf } from './api';
import { Modal } from './primitives';
import { scalarAtLine } from './reader-anchor';
import { number, time } from './labels';
import { AuthorDesk, deskUrl, downloadText, useDesk } from './author-desk';
import type { DeskContext, DeskIndex, EditSelection, Passage, SelectionRequest, Tool } from './author-desk';
import { Checks } from './CheckReports';
import type { WritingEntryRef } from './WorkspacePanels';
import type { AcceptedChapter, Candidate, CheckReport, Connection, JobDetail, ProjectDetail } from './types';
import { SelectionDialog, manuscriptHash } from './SelectionEdit';
import type { SavedDraft } from './draft-buffer';
import './authoring.css';

const panelNames: Record<Tool, string> = { search: '搜索正文', marks: '书签与批注', drafts: '我的草稿', commands: '命令面板' };
type Command = { name: string; shortcut?: string; run: () => void };

export function AuthorTools({ detail, jobDetail, entry, closeEntry, proposal, showProposal, jump, sections, children, current, switchMode, spaced, connections, allowFixture, started }: {
  proposal: string | null; showProposal: DeskContext['showProposal'];
  entry: WritingEntryRef | null; closeEntry: () => void;
  detail: ProjectDetail; jobDetail: JobDetail | null; jump: (n: number) => void; sections: Command[]; children: ReactNode;
  connections: Connection[]; allowFixture: boolean; started: (id: string) => void;
  current: number; switchMode: () => void; spaced: boolean;
}) {
  const [tool, open] = useState<Tool | null>(null);
  const [revisionOpen, setRevisionOpen] = useState(false);
  const [edit, suggest] = useState<EditSelection | null>(null);
  const [source, view] = useState<Passage | null>(null);
  const [note, annotate] = useState<{ passage: Passage; bookmark: boolean } | null>(null);
  const [request, select] = useState<SelectionRequest | null>(null);
  const serial = useRef(0), consumed = useRef(0);
  const [discarded, discard] = useState<{ source: string; version: number }>();
  const locked = detail.archive?.archived ?? detail.project.archive?.archived ?? false;
  const entries = detail.chapters;
  const navigate: DeskContext['navigate'] = (chapter, source, action, at = 0, end = at) => {
    open(null); view(null); annotate(null); closeEntry(); showProposal(null);
    select({ chapter, source, at, end, action, nonce: ++serial.current });
    jump(chapter);
  };
  const currentChapter = entries.find(item => item.chapter === current);
  function editHere() {
    if (!currentChapter || locked) return;
    const existing = document.querySelector<HTMLTextAreaElement>('.manuscript-view:not([hidden]) .author-input');
    if (existing) { open(null); existing.focus({ preventScroll: true }); return; }
    const pane = document.querySelector<HTMLElement>('.document-scroll');
    const article = Array.from(pane?.querySelectorAll<HTMLElement>('.reading-pane[data-edition]') ?? [])
      .find(item => item.dataset.edition === currentChapter.candidateId);
    const prose = article?.querySelector<HTMLElement>('.prose');
    const at = pane && prose ? scalarAtLine(prose, pane.getBoundingClientRect().top + pane.clientHeight * .28) : 0;
    navigate(current, currentChapter.candidateId, 'edit', at);
  }
  const context: DeskContext = {
    projectId: detail.project.id, generation: detail.restoration?.generation ?? 0, title: detail.project.title,
    navigate, request, view, locked, open, spaced, proposal, showProposal, discarded, discard,
    suggest, revisionOpen, setRevisionOpen, canSuggest: !locked && !detail.jobs.some(job => !['completed', 'cancelled'].includes(job.status)),
    consume: nonce => {
      if (nonce <= consumed.current) return false;
      consumed.current = nonce; return true;
    },
    annotate: (passage, bookmark = false) => annotate({ passage, bookmark }),
    selection: value => { const el = document.getElementById('selection-status'); if (el) el.textContent = value; },
  };
  const commands: Command[] = [
    { name: '搜索正文', shortcut: 'Ctrl Shift F', run: () => open('search') },
    { name: '书签与批注', run: () => open('marks') },
    { name: '我的草稿', run: () => open('drafts') },
    ...(!locked && currentChapter ? [{ name: '编辑本章草稿', shortcut: 'Ctrl E', run: editHere }] : []),
    ...(currentChapter ? [{ name: '切换连读', run: switchMode }] : []),
    ...sections,
  ];
  useEffect(() => {
    function dispatch(event: KeyboardEvent) {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.defaultPrevented || event.isComposing || document.querySelector('dialog[open]')) return;
      const k = event.key.toLowerCase();
      if (k === 'k' && !event.shiftKey) { event.preventDefault(); open('commands'); }
      else if (k === 'f' && event.shiftKey) { event.preventDefault(); open('search'); }
      else if (k === 'e' && currentChapter && !locked) { event.preventDefault(); editHere(); }
    }
    window.addEventListener('keydown', dispatch); return () => window.removeEventListener('keydown', dispatch);
  });
  const close = () => open(null);
  return <AuthorDesk.Provider value={context}>
    {children}
    {tool && <Modal title={panelNames[tool]} close={close}>
      {tool === 'commands' ? <CommandList commands={commands} close={close}/> : tool === 'search'
        ? <FullTextSearch/> : <PersonalItems detail={detail} tool={tool}/>}
    </Modal>}
    {entry && <WritingEntry key={entry.jobId + ':' + entry.sequence} entry={entry} close={closeEntry}/>}
    {source && <SourceReader source={source} jobDetail={jobDetail} close={() => view(null)}/>}
    {edit && <SelectionDialog edit={edit} connections={connections} allowFixture={allowFixture} close={() => suggest(null)}
      started={id => { suggest(null); showProposal(id); jump(edit.chapter); started(id); }}/>}
    {note && <MarkForm {...note} close={() => annotate(null)}/>}
  </AuthorDesk.Provider>;
}

export function DeskButtons({ commands = false }: { commands?: boolean }) {
  const { open } = useDesk();
  if (commands) return <button className="icon-button desk-command" title="命令面板 (Ctrl+K)" aria-label="命令面板" onClick={() => open('commands')}><Command size={15}/></button>;
  return <div className="desk-buttons">
    <button onClick={() => open('search')} aria-label="搜索正文" title="搜索正文 (Ctrl+Shift+F)"><Search size={14}/>正文</button>
    <button onClick={() => open('marks')} aria-label="书签与批注" title="书签与批注"><Bookmark size={14}/>书签</button>
    <button onClick={() => open('drafts')} aria-label="我的草稿" title="我的草稿"><FilePenLine size={14}/>草稿</button>
  </div>;
}

function CommandList({ commands, close }: { commands: Command[]; close: () => void }) {
  const [query, change] = useState(''), [index, setIndex] = useState(0);
  const matches = commands.filter(c => c.name.includes(query.trim()));
  const run = (command: Command) => { close(); command.run(); };
  return <div className="desk-list command-list">
    <input autoFocus value={query} aria-label="查找命令" placeholder="输入命令名称" onChange={e => { change(e.target.value); setIndex(0); }}
      onKeyDown={e => {
        if (!matches.length || e.nativeEvent.isComposing) return;
        if (e.key === 'Enter') { e.preventDefault(); run(matches[index]); return; }
        if (!['ArrowDown','ArrowUp'].includes(e.key)) return;
        e.preventDefault(); const next = (index + (e.key === 'ArrowUp' ? -1 : 1) + matches.length) % matches.length;
        setIndex(next); e.currentTarget.parentElement?.querySelectorAll('button')[next]?.scrollIntoView({ block: 'nearest' });
      }}/>
    {matches.map((c, i) => <button key={c.name} className={i === index ? 'suggested' : ''} onClick={() => run(c)}>{c.name}{c.shortcut && <kbd>{c.shortcut}</kbd>}</button>)}
    {!matches.length && <p className="muted">没有匹配的命令</p>}
  </div>;
}

type Hit = Passage & { chapter: number; before: string; after: string };
type Cursor = { chapter: number; offset: number };
function FullTextSearch() {
  const desk = useDesk();
  const [text, setText] = useState(''), [page, setPage] = useState(0);
  const [results, setResults] = useState<Hit[]>([]), [more, setMore] = useState(false);
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const cursor = useRef<Cursor | null>(null);
  const query = text.trim();
  useEffect(() => {
    const abort = new AbortController();
    const signal = abort.signal;
    if (!page) { cursor.current = null; setResults([]); }
    setBusy(!!query); setError(''); setMore(false);
    if (!query) return;
    async function run() {
      try {
        let count = 0;
        do {
          const result = await api<{ matches: Hit[]; next: Cursor | null }>(deskUrl(desk.projectId) + '/search', {
            method: 'POST', signal, body: { generation: desk.generation, query, ...(cursor.current ?? { chapter: 1, offset: 0 }) },
          });
          if (signal.aborted) return;
          cursor.current = result.next;
          count += result.matches.length;
          if (result.matches.length) setResults(items => [...items, ...result.matches]);
        } while (cursor.current && count < 40);
        setMore(!!cursor.current);
      } catch (err) { if (!signal.aborted) setError(messageOf(err)); }
      finally { if (!signal.aborted) setBusy(false); }
    }
    const timer = setTimeout(() => { void run(); }, page ? 0 : 220);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [query, page, desk.projectId, desk.generation]);
  return <div className="desk-list">
    <input autoFocus type="search" aria-label="全文搜索" placeholder="在全书正式稿中查找…" maxLength={200} value={text} onChange={e => { setText(e.target.value); setPage(0); }}/>
    {error && <p role="alert" className="error-text">{error}</p>}
    {query && !error ? <small role="status">{busy ? '正在查找…' : results.length ? '找到 ' + results.length + (more ? ' 处以上' : ' 处') : '没有找到匹配的正文'}</small> : null}
    {results.map(item => <button className="passage-link" key={item.source + ':' + item.start} onClick={() => desk.view(item)}>
      <small>第 {item.chapter} 章</small><span>{item.before}<mark>{item.quote}</mark>{item.after}</span></button>)}
    {more && <button onClick={() => setPage(page + 1)}>加载更多</button>}
  </div>;
}

function MarkForm({ passage, bookmark, close }: { passage: Passage; bookmark: boolean; close: () => void }) {
  const desk = useDesk(), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [note, setNote] = useState('');
  async function save() {
    setBusy(true); setError('');
    const { source, start, end, quote, chapter } = passage;
    try {
      const copy = passage.copy;
      if (copy) {
        await copy.draft.flush();
        if (copy.draft.dirty || copy.body !== copy.draft.snapshot().current.body) {
          setError('草稿已变化，请确认保存后再选一次。'); setBusy(false); return;
        }
      }
      const draftHash = copy ? await manuscriptHash(copy.body) : undefined;
      await api(deskUrl(desk.projectId) + '/mark', { method: 'POST', body: { source, start, end, quote, chapter, note, draftHash, generation: desk.generation } });
      close();
    } catch (reason) { setError(messageOf(reason)); setBusy(false); }
  }
  return <Modal title={bookmark ? '加书签' : '添加批注'} locked={busy} close={close}>
    <div className="desk-list"><blockquote>{passage.quote}</blockquote>
    <textarea autoFocus aria-label="批注内容" rows={4} maxLength={1000} placeholder={bookmark ? '写点备注（可选）' : '记下这一处的想法…'} value={note} onChange={e => setNote(e.target.value)}/>
    {error && <p role="alert" className="error-text">{error}</p>}
    <button className="primary" disabled={busy || (!bookmark && !note.trim())} onClick={() => void save()}>{bookmark ? '保存书签' : '保存批注'}</button></div>
  </Modal>;
}

function PersonalItems({ detail, tool }: { detail: ProjectDetail; tool: 'marks' | 'drafts' }) {
  const desk = useDesk(), [data, setData] = useState<DeskIndex>(), [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const path = deskUrl(desk.projectId);
  useEffect(() => {
    const abort = new AbortController();
    void api<DeskIndex>(path, { signal: abort.signal }).then(info => {
      if (info.generation === desk.generation) setData(info);
      else setError('本书已恢复，请刷新后重新打开。');
    }).catch(reason => { if (!abort.signal.aborted) setError(messageOf(reason)); });
    return () => abort.abort();
  }, [path, desk.generation]);
  async function act(operation: () => Promise<void>) {
    setBusy(true); setError('');
    try { await operation(); } catch (reason) { setError(messageOf(reason)); } finally { setBusy(false); }
  }
  async function download(chapter: number, source: string) {
    const result = await api<SavedDraft & { generation: number }>(path + '/draft/' + encodeURIComponent(source));
    if (result.generation !== desk.generation || result.body === null) { setError('这份草稿已经变化，请重新打开列表。'); return; }
    downloadText(desk.title + '-第' + chapter + '章-草稿', result.body);
  }
  return <div className="desk-list">
    {error && <p role="alert" className="error-text">{error}</p>}
    {!data ? !error && <p>读取中…</p> : !data[tool].length ? <p className="muted">{tool === 'marks' ? '选中正文，就能添加书签或批注。' : '编辑过的草稿会保存在这里。'}</p> :
      tool === 'marks' ? <>
        <button onClick={() => downloadText(desk.title + '-书签与批注', JSON.stringify(data.marks, null, 2), true)}><Download size={14}/>导出 JSON</button>
        {data.marks.map(item => <div className="desk-item" key={item.id}>
          <button className="passage-link" onClick={() => desk.view(item)}><small>{item.note ? <MessageSquareText size={14}/> : <Bookmark size={14}/>}第 {item.chapter} 章{item.draftHash && ' · 草稿'} · {time(item.created)}</small>
            <span>{item.quote}</span>{item.note && <strong>{item.note}</strong>}</button>
          {!desk.locked && <button aria-label="删除标记" title="删除标记" disabled={busy} onClick={() => {
            if (confirm('删除这条书签或批注？')) void act(async () => {
              await api(path + '/unmark', { method: 'POST', body: { id: item.id, generation: desk.generation } });
              setData({ ...data, marks: data.marks.filter(m => m.id !== item.id) });
            });
          }}><Trash2 size={14}/></button>}
        </div>)}
      </> : <>
        <small>换电脑时可到「备份与归档」一起下载草稿和标记。</small>
        {data.drafts.map(item => {
          const current = detail.chapters.some(c => c.candidateId === item.source);
          return <div className="desk-item" key={item.source}>
            <button className="passage-link" disabled={busy} onClick={() => current && !desk.locked
              ? desk.navigate(item.chapter, item.source, 'edit') : void act(() => download(item.chapter, item.source))}>
              <small>{time(item.modified)} · {number(item.characters)} 字</small><strong>第 {item.chapter} 章{!current && ' · 旧版草稿'}</strong></button>
            <button disabled={busy} aria-label="下载此草稿" title="下载此草稿" onClick={() => void act(() => download(item.chapter, item.source))}><Download size={15}/></button>
            {!desk.locked && <button disabled={busy} aria-label="删除此草稿" title="删除此草稿" onClick={() => {
              if (confirm('删除本地草稿？正式稿不会变化。')) void act(async () => {
                const saved = await api<SavedDraft>(path + '/draft', { method: 'POST', body: { generation: desk.generation, chapter: item.chapter, source: item.source, version: item.version, body: null } });
                desk.discard({ source: item.source, version: saved.version });
                setData({ ...data, drafts: data.drafts.filter(d => d.source !== item.source) });
              });
            }}><Trash2 size={14}/></button>}
          </div>;
        })}
      </>}
  </div>;
}

function WritingEntry({ entry, close }: { entry: WritingEntryRef; close: () => void }) {
  const desk = useDesk();
  const [result, setResult] = useState<{ candidate: Candidate; report: CheckReport | null; current: boolean }>();
  const [source, view] = useState<Passage | null>(null);
  const [error, fail] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    void api<NonNullable<typeof result>>(deskUrl(desk.projectId) + '/history/' + encodeURIComponent(entry.jobId) + '/' + entry.sequence, { signal: abort.signal })
      .then(value => { if (!abort.signal.aborted) setResult(value); })
      .catch(reason => { if (!abort.signal.aborted) fail(messageOf(reason)); });
    return () => abort.abort();
  }, [desk.projectId, entry.jobId, entry.sequence]);
  const candidate = result?.candidate;
  const title = candidate ? '第 ' + candidate.chapter + ' 章 · ' + (result?.report ? '审稿记录' : '当时的稿件') : '写作记录';
  return <AuthorDesk.Provider value={{ ...desk, view }}>
    <Modal title={title} close={close} variant="wide">
      {error ? <p role="alert">{error}</p> : !result || !candidate ? <p>正在读取稿件…</p> : <>
        <p className="muted">第 {candidate.attempt + 1} 稿 · {time(result.report?.createdAt ?? candidate.createdAt)} · {result.current ? '当前正式稿' : '只读'}</p>
        {result.report && <Checks checks={[result.report]} standalone/>}
        <details open={!result.report} className="event-manuscript">
          <summary>查看当时的正文</summary><div className="source-passage prose">{candidate.text}</div>
        </details>
        <div className="source-actions">
          <button onClick={close}>返回记录</button>
          {result.current && <button onClick={() => desk.navigate(candidate.chapter, candidate.id, 'locate')}><BookOpen size={14}/>打开本章</button>}
        </div>
      </>}
    </Modal>
    {source && <SourceReader source={source} jobDetail={null} historical={result?.current ? undefined : candidate} close={() => view(null)}/>}
  </AuthorDesk.Provider>;
}

type SourcePreview = { chapter: Pick<AcceptedChapter, 'candidateId' | 'chapter' | 'projectId' | 'textHash' | 'text'>; current: boolean; candidate?: boolean; working?: boolean };
function SourceReader({ source, close, jobDetail, historical }: { source: Passage; jobDetail: JobDetail | null; historical?: Candidate; close: () => void }) {
  const desk = useDesk(), target = useRef<HTMLElement>(null);
  const [data, setData] = useState<SourcePreview>(), [error, setError] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    const candidate = historical ?? jobDetail?.candidate;
    const lookup: Promise<SourcePreview> = source.draftHash ? api<SavedDraft & { generation: number; chapter: number }>(
      deskUrl(desk.projectId) + '/draft/' + encodeURIComponent(source.source), { signal: abort.signal }).then(async value => {
        if (!value.body || value.generation !== desk.generation || source.draftHash !== await manuscriptHash(value.body))
          throw new Error('DRAFT_VERSION');
        return { chapter: { text: value.body, textHash: source.draftHash!, candidateId: source.source, chapter: value.chapter, projectId: desk.projectId },
          working: true, current: false };
      }) : candidate?.id === source.source && (historical || (jobDetail && ['pending','staged','discarded'].includes(jobDetail.candidateStatus)))
      ? Promise.resolve({ chapter: { ...candidate, candidateId: candidate.id }, candidate: true, current: false })
      : api<SourcePreview>(deskUrl(desk.projectId) + '/source/' + encodeURIComponent(source.source), { signal: abort.signal });
    setData(undefined); setError('');
    void lookup.then(value => {
        if (abort.signal.aborted) return;
        const ch = value.chapter;
        if (ch.candidateId !== source.source || ch.projectId !== desk.projectId || (source.textHash && source.textHash !== ch.textHash)
          || source.start < 0 || source.end <= source.start || [...ch.text].slice(source.start, source.end).join('') !== source.quote) {
          setError('这条引文与保存的稿件不一致，已停止定位。'); return;
        }
        setData(value);
      }).catch(reason => {
        if (!abort.signal.aborted) setError(reason instanceof Error && reason.message === 'DRAFT_VERSION'
          ? '批注后草稿有改动。这里只保留当时选中的原句。' : messageOf(reason));
      });
    return () => abort.abort();
  }, [desk.projectId, desk.generation, source, historical, jobDetail?.candidate?.id, jobDetail?.candidateStatus]);
  useLayoutEffect(() => { target.current?.scrollIntoView({ block: 'center' }); }, [data]);
  const chars = data ? [...data.chapter.text] : [];
  return <Modal title={data ? '第 ' + data.chapter.chapter + ' 章 · ' + (data.working ? '草稿' : data.current ? '正式稿件' : data.candidate ? '候选稿（只读）' : '历史稿件（只读）') : '查看原文'} close={close} variant="wide">
    {error ? <><p role="alert" className="error-text">{error}</p>{source.draftHash && <blockquote>{source.quote}</blockquote>}</> : !data ? <p>正在定位原文…</p> : <>
      <div className="source-passage prose">{chars.slice(0, source.start).join('')}<mark ref={target}>{source.quote}</mark>{chars.slice(source.end).join('')}</div>
      <div className="source-actions">
        <button onClick={close}><LocateFixed size={14}/>返回原处</button>
        {data.current && <button onClick={() => desk.navigate(data.chapter.chapter, source.source, 'locate', source.start, source.end)}><BookOpen size={14}/>打开本章</button>}
        {data.current && !desk.locked && <button className="primary" onClick={() => desk.navigate(data.chapter.chapter, source.source, 'edit', source.start, source.end)}><Feather size={14}/>编辑本段</button>}
      </div>
    </>}
  </Modal>;
}
