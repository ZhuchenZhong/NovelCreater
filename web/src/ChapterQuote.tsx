import { useEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Quote, X } from 'lucide-react';
import type { AcceptedChapter } from './types';
import './chapter-quote.css';

export type ChapterQuote = { candidateId: string; start: number; end: number; text: string };

export function quoteInstruction(chapter: number, quote: ChapterQuote | null) {
  return quote ? `引用第${chapter}章当前正式稿，第${quote.start + 1}–${quote.end}个字符：\n${quote.text}\n\n修订要求：\n` : '';
}

export function ChapterQuoteAction({ chapter, textRef, disabled, choose }: {
  chapter: AcceptedChapter; textRef: RefObject<HTMLDivElement | null>; disabled: boolean; choose: (quote: ChapterQuote) => void;
}) {
  const [selected, setSelected] = useState<ChapterQuote | null>(null);
  const actions = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (disabled) { setSelected(null); return; }
    function readSelection() {
      // Clicking or tabbing into the action must not discard the selection
      // before the button's click event can use its frozen text.
      const selection = document.getSelection(), root = textRef.current;
      if (!root || !selection || selection.isCollapsed || selection.rangeCount !== 1) {
        if (!actions.current?.contains(document.activeElement)) setSelected(null);
        return;
      }
      const range = selection.getRangeAt(0);
      if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) { setSelected(null); return; }
      const text = range.toString();
      if (!text.trim()) { setSelected(null); return; }
      const prefix = range.cloneRange(); prefix.selectNodeContents(root); prefix.setEnd(range.startContainer, range.startOffset);
      const start = [...prefix.toString()].length, end = start + [...text].length;
      if ([...chapter.text].slice(start, end).join('') !== text) { setSelected(null); return; }
      setSelected({ candidateId: chapter.candidateId, start, end, text });
    }
    document.addEventListener('selectionchange', readSelection);
    return () => document.removeEventListener('selectionchange', readSelection);
  }, [chapter.candidateId, chapter.text, disabled, textRef]);
  function clear() { setSelected(null); document.getSelection()?.removeAllRanges(); }
  if (disabled || !selected || selected.candidateId !== chapter.candidateId) return null;
  const tooLong = selected.text.length > 3000;
  return <div className="chapter-quote-actions" ref={actions} role="group" aria-label="正文选段操作" onKeyDown={event => { if (event.key === 'Escape') clear(); }}>
    <span>{tooLong ? '选段过长，请少选一些' : `已选 ${selected.end - selected.start} 字符`}</span>
    <button type="button" disabled={tooLong} onClick={() => { choose(selected); clear(); }}><Quote size={16}/>引用到修订</button>
    <button type="button" className="icon-button" aria-label="取消选段" onClick={clear}><X size={16}/></button>
  </div>;
}
