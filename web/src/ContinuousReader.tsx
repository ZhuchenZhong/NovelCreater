import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import { Feather } from 'lucide-react';
import { api, messageOf, projectPath } from './api';
import { useDesk } from './author-desk';
import { alignLine, scalarAtLine } from './reader-anchor';
import { anchorFor, rememberPlace } from './reading-place';
import { ChapterQuoteAction } from './ChapterQuote';
import { ReaderText } from './ReaderText';
import type { AcceptedChapter, ProjectDetail } from './types';

type Edition = ProjectDetail['chapters'][number];
type Leaf = { chapter: AcceptedChapter; error?: never } | { error: string; chapter?: never };
const radius = 3;

// A sliding window, including the preceding chapters for reverse scrolling.
// Capture the actual screen position before a window shift or an async insert.
// No average chapter height, and no full-book cache of manuscript text.
export function ContinuousReader({ pane, detail, initial, activeChapter, typography }: {
  pane: RefObject<HTMLDivElement | null>; detail: ProjectDetail; initial: number;
  activeChapter: (chapter: number) => void; typography: CSSProperties;
}) {
  const { projectId, locked, generation } = useDesk();
  const chapters = detail.chapters;
  const [center, setCenter] = useState(initial);
  const index = Math.max(0, chapters.findIndex(ch => ch.chapter === center));
  const windowChapters = chapters.slice(Math.max(0, index - radius), index + radius + 1);
  const [leaves, setLeaves] = useState<Map<string, Leaf>>(() => new Map());
  const [attempt, retry] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const pin = useRef<{ key: string; top: number } | null>(null);
  const started = useRef(false);
  const active = useRef(center);
  const edition = chapters[index];
  const key = JSON.stringify(windowChapters.map(ch => ch.candidateId));
  const line = useRef(anchorFor(projectId, generation, edition.candidateId)?.offset ?? 0);
  const signature = JSON.stringify(typography);
  const previous = useRef(signature);
  const find = (id: string) => Array.from(root.current?.querySelectorAll<HTMLElement>('article[data-edition]') ?? [])
    .find(el => el.dataset.edition === id);
  function freeze() {
    if (pin.current || !started.current) return;
    const ch = chapters.find(item => item.chapter === active.current);
    const el = ch && find(ch.candidateId);
    if (el) pin.current = { key: ch!.candidateId, top: el.getBoundingClientRect().top };
  }
  useEffect(() => {
    const ctrl = new AbortController();
    const ids = new Set(windowChapters.map(ch => ch.candidateId));
    setLeaves(old => new Map(Array.from(old).filter(([id]) => ids.has(id))));
    async function load(ch: Edition) {
      let leaf: Leaf;
      try {
        const { chapter } = await api<{ chapter: AcceptedChapter }>(projectPath(projectId) + '/chapters/' + ch.chapter, { signal: ctrl.signal });
        if (chapter.candidateId !== ch.candidateId) throw new Error('章节已有新版本，请刷新。');
        leaf = { chapter };
      } catch (err) { leaf = { error: messageOf(err) }; }
      if (ctrl.signal.aborted) return;
      freeze();
      setLeaves(old => new Map(old).set(ch.candidateId, leaf));
    }
    for (const ch of [edition, ...windowChapters.filter(c => c !== edition)]) {
      if (!leaves.has(ch.candidateId)) void load(ch);
    }
    return () => ctrl.abort();
  }, [projectId, key, attempt]);
  useLayoutEffect(() => {
    const scroller = pane.current;
    if (!scroller) return;
    const frozen = pin.current;
    pin.current = null;
    if (frozen) {
      const article = find(frozen.key);
      if (article) scroller.scrollTop += article.getBoundingClientRect().top - frozen.top;
    }
    const article = find(edition.candidateId);
    const text = article?.querySelector<HTMLElement>('.prose');
    if (!article) return;
    if (!started.current || signature !== previous.current) {
      previous.current = signature;
      if (text) alignLine(scroller, text, line.current);
      else scroller.scrollTop += article.getBoundingClientRect().top - scroller.getBoundingClientRect().top;
      started.current = !!text || !!leaves.get(edition.candidateId)?.error;
      if (started.current && !locked) rememberPlace(projectId, generation, edition.chapter,
        { source: edition.candidateId, offset: line.current, continuous: true });
    }
  }, [edition.candidateId, leaves, pane, signature]);
  useEffect(() => {
    const scroller = pane.current!;
    let frame = 0, timer: ReturnType<typeof setTimeout> | undefined;
    function track() {
      if (!started.current) return;
      const y = scroller.getBoundingClientRect().top + scroller.clientHeight * .28;
      const ch = windowChapters.find(item => (find(item.candidateId)?.getBoundingClientRect().bottom ?? 0) > y) ?? windowChapters.at(-1)!;
      const text = find(ch.candidateId)?.querySelector<HTMLElement>('.prose');
      if (!text) return;
      if (ch.chapter !== active.current) {
        active.current = ch.chapter; freeze();
        setCenter(ch.chapter); activeChapter(ch.chapter);
      }
      line.current = scalarAtLine(text, y);
      const remember = () => !locked && rememberPlace(projectId, generation, ch.chapter,
        { source: ch.candidateId, offset: line.current, continuous: true });
      clearTimeout(timer); timer = setTimeout(remember, 120);
    }
    const update = () => { cancelAnimationFrame(frame); frame = requestAnimationFrame(track); };
    scroller.addEventListener('scroll', update, { passive: true });
    update();
    return () => {
      scroller.removeEventListener('scroll', update); cancelAnimationFrame(frame); clearTimeout(timer);
    };
  }, [key, leaves, locked, projectId, generation, pane, activeChapter]);

  return <div className="continuous-reader" aria-label="连读" ref={root}>
    {windowChapters.map(ch => {
      const leaf = leaves.get(ch.candidateId);
      return <article className="reading-pane" data-edition={ch.candidateId} key={ch.candidateId}>
        {leaf?.chapter ? <ReadingLeaf chapter={leaf.chapter} active={ch.chapter === center}/> :
          <div className="leaf-placeholder">第 {ch.chapter} 章
            {leaf?.error ? <p role="alert">{leaf.error} <button onClick={() => {
              freeze(); setLeaves(old => { const map = new Map(old); map.delete(ch.candidateId); return map; }); retry(n => n + 1);
            }}>重试</button></p> : <span>读取中…</span>}</div>}
      </article>;
    })}
  </div>;
}

function ReadingLeaf({ chapter, active }: { chapter: AcceptedChapter; active: boolean }) {
  const desk = useDesk();
  const text = useRef<HTMLDivElement>(null);
  const numbered = Number(chapter.text.match(/^[ \t]*第[ \t]*(\d+)[ \t]*章[ \t]*\r?\n/u)?.[1]) === chapter.chapter;
  return <>
    <div className="reading-meta">第 {chapter.chapter} 章{!desk.locked &&
      <button onClick={() => desk.navigate(chapter.chapter, chapter.candidateId, 'edit', scalarAtLine(text.current!,
        text.current!.closest('.document-scroll')!.getBoundingClientRect().top + 80))}><Feather size={14}/>编辑</button>}</div>
    {!numbered && <h2>第 {chapter.chapter} 章</h2>}
    <div ref={text} className={numbered ? 'prose numbered' : 'prose'}><ReaderText body={chapter.text}/></div>
    {active && <ChapterQuoteAction chapter={chapter} textRef={text} disabled={desk.locked}
      choose={quote => desk.navigate(chapter.chapter, chapter.candidateId, 'quote', quote.start, quote.end)}/>}
  </>;
}
