import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, Columns2 } from 'lucide-react';
import { Modal } from './primitives';
import { time } from './labels';
import { chapterDiff } from './chapter-diff';
import type { AcceptedChapter, Candidate } from './types';
import './chapter-comparison.css';

type Edition = { label: string; text: string; date: number };
type Pair = { chapter: number; left: Edition; right: Edition };

function ComparisonDialog({ chapter, left, right, close }: Pair & { close: () => void }) {
  const { runs, count } = useMemo(() => chapterDiff(left.text, right.text), [left.text, right.text]);
  const [active, select] = useState(1);
  const [side, setSide] = useState<'left' | 'right'>('left');
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    for (const mark of body.current!.querySelectorAll<HTMLElement>('[data-active]')) {
      const pane = mark.parentElement!;
      pane.scrollTop = mark.offsetTop - pane.clientHeight / 3;
    }
  }, [active, side, runs]);
  function pane(key: 'left' | 'right', edition: Edition) {
    const Mark = key === 'left' ? 'del' : 'ins';
    return <section aria-label={edition.label} className="edition" data-visible={side === key}>
      <header><strong>{edition.label}</strong><time dateTime={new Date(edition.date).toISOString()}>{time(edition.date)}</time></header>
      <div className="edition-text" tabIndex={0} aria-label={edition.label + '正文'} role="region">
        {runs.map(run => run.change
          ? <Mark key={run.change} data-active={run.change === active || undefined}>{run[key]}</Mark>
          : run[key])}
      </div>
    </section>;
  }
  return <Modal title={`第 ${chapter} 章 · 版本对照`} close={close}>
    <div className="chapter-comparison" ref={body}>
      <div className="comparison-controls">
        <div className="edition-switch" role="group" aria-label="查看稿件">
          <button aria-pressed={side === 'left'} onClick={() => setSide('left')}>{left.label}</button>
          <button aria-pressed={side === 'right'} onClick={() => setSide('right')}>{right.label}</button>
        </div>
        <span role="status">{count ? `改动 ${active} / ${count}` : '两版正文相同'}</span>
        {count > 1 ? <>
          <button aria-label="上一处改动" title="上一处改动" onClick={() => select(active === 1 ? count : active - 1)}><ArrowUp size={16}/></button>
          <button aria-label="下一处改动" title="下一处改动" onClick={() => select(active === count ? 1 : active + 1)}><ArrowDown size={16}/></button>
        </> : null}
      </div>
      {pane('left', left)}
      {pane('right', right)}
    </div>
  </Modal>;
}

export function ChapterComparison({ current, other, label }: { current: AcceptedChapter; other: AcceptedChapter | Candidate; label: string }) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  function close() {
    setOpen(false);
    requestAnimationFrame(() => trigger.current?.focus({ preventScroll: true }));
  }
  const official = { label: '当前正式稿', text: current.text, date: current.committedAt };
  const historical = 'candidateId' in other;
  if (current.projectId !== other.projectId || current.chapter !== other.chapter ||
    current.candidateId === (historical ? other.candidateId : other.id)) return null;
  const selected = { label, text: other.text, date: historical ? other.committedAt : other.createdAt };
  return <>
    <button ref={trigger} type="button" className="compare-editions" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      <Columns2 size={15}/>与正式稿对照
    </button>
    {open ? <ComparisonDialog chapter={current.chapter} left={historical ? selected : official}
      right={historical ? official : selected} close={close}/> : null}
  </>;
}
