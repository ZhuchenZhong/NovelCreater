import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { useDesk } from './author-desk';
import { EditActions } from './SelectionEdit';
import { Bookmark, MessageSquareText, Quote, X } from 'lucide-react';
import type { AcceptedChapter } from './types';
import './chapter-quote.css';

export type ChapterQuote = { candidateId: string; start: number; end: number; text: string };

export function quoteInstruction(chapter: number, quote: ChapterQuote | null) {
  return quote ? `引用第${chapter}章当前正式稿，第${quote.start + 1}–${quote.end}个字符：\n${quote.text}\n\n修订要求：\n` : '';
}

export function ChapterQuoteAction({ chapter, textRef, disabled, choose }: {
  chapter: AcceptedChapter; textRef: RefObject<HTMLDivElement | null>; disabled: boolean; choose: (quote: ChapterQuote) => void;
}) {
  const desk = useDesk();
  const [selected, setSelected] = useState<ChapterQuote | null>(null);
  const actions = useRef<HTMLDivElement>(null);
  const rect = useRef<Range | null>(null);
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
      rect.current = range.cloneRange();
      setSelected({ candidateId: chapter.candidateId, start, end, text });
    }
    document.addEventListener('selectionchange', readSelection);
    return () => document.removeEventListener('selectionchange', readSelection);
  }, [chapter.candidateId, chapter.text, disabled, textRef]);
  useLayoutEffect(() => {
    const bar = actions.current, pane = textRef.current?.closest('.document-scroll');
    if (!selected || !bar || !pane) return;
    const position = () => {
      const range = rect.current?.getBoundingClientRect(), area = pane.getBoundingClientRect();
      if (!range || !range.width) return;
      const x = Math.max(10, Math.min(innerWidth - bar.offsetWidth - 10, range.left + (range.width - bar.offsetWidth) / 2));
      const top = range.top - bar.offsetHeight - 8;
      const y = Math.min(area.bottom - bar.offsetHeight - 8, top < area.top + 6 ? range.bottom + 8 : top);
      bar.style.left = x + 'px'; bar.style.top = Math.max(area.top + 6, y) + 'px';
      bar.style.bottom = 'auto'; bar.style.transform = 'none';
    };
    position();
    pane.addEventListener('scroll', position, { passive: true });
    const observer = new ResizeObserver(position); observer.observe(pane); observer.observe(bar);
    return () => { observer.disconnect(); pane.removeEventListener('scroll', position); };
  }, [selected, textRef]);
  function clear() { setSelected(null); document.getSelection()?.removeAllRanges(); }
  const selection = desk.selection;
  useEffect(() => {
    selection(selected ? '选中 ' + (selected.end - selected.start) + ' 字' : '');
    return () => selection('');
  }, [selected, selection]);
  if (disabled || !selected || selected.candidateId !== chapter.candidateId) return null;
  const tooLong = selected.text.length > 3000;
  const passage = { source: chapter.candidateId, start: selected.start, end: selected.end, quote: selected.text, chapter: chapter.chapter };
  return <div className="chapter-quote-actions" ref={actions} role="group" aria-label="正文选段操作" onKeyDown={event => { if (event.key === 'Escape') clear(); }}>
    <span>{tooLong ? '选段过长，请少选一些' : `已选 ${selected.end - selected.start} 字符`}</span>
    {!tooLong && desk.canSuggest && <EditActions open={mode => {
      desk.suggest({ source: selected.candidateId, chapter: chapter.chapter, body: chapter.text, start: selected.start, end: selected.end, mode });
      clear();
    }}/>}
    <button type="button" disabled={tooLong} onClick={() => { choose(selected); clear(); }}><Quote size={16}/>引用到修订</button>
    <button type="button" aria-label="加书签" title="加书签" disabled={tooLong || desk.locked} onClick={() => { desk.annotate(passage, true); clear(); }}><Bookmark size={15}/></button>
    <button type="button" aria-label="添加批注" title="添加批注" disabled={tooLong || desk.locked} onClick={() => { desk.annotate(passage); clear(); }}><MessageSquareText size={15}/></button>
    <button type="button" className="icon-button" aria-label="取消选段" onClick={clear}><X size={16}/></button>
  </div>;
}
