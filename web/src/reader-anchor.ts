import { useEffect, useRef } from 'react';
import type { RefObject } from 'react';
import { anchorFor, rememberPlace } from './reading-place';
import type { AcceptedChapter } from './types';

// A paragraph gap may split the prose into spans. Offsets always refer to
// the underlying manuscript rather than individual lines or DOM children.
function textPieces(root: HTMLElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const parts: { node: Text; start: number; end: number }[] = [];
  let next: Node | null, total = 0;
  while ((next = walker.nextNode())) {
    const node = next as Text;
    parts.push({ node, start: total, end: total + node.length });
    total += node.length;
  }
  return { parts, total };
}
function point({ parts, total }: ReturnType<typeof textPieces>, at: number) {
  let lo = 0, hi = parts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (parts[mid].end <= at) lo = mid + 1; else hi = mid;
  }
  const piece = parts[lo];
  return { node: piece.node, at: Math.min(at, total) - piece.start };
}
export function textRange(root: HTMLElement, start: number, end: number) {
  const pieces = textPieces(root);
  if (!pieces.parts.length) return;
  const from = point(pieces, start), to = point(pieces, end);
  const range = document.createRange();
  range.setStart(from.node, from.at); range.setEnd(to.node, to.at);
  return range;
}
// DOM ranges are UTF-16. Persistent offsets and evidence are Unicode scalars.
export function scalarAtLine(el: HTMLElement, y: number) {
  if (y <= el.getBoundingClientRect().top) return 0;
  const pieces = textPieces(el);
  const range = document.createRange();
  let low = 0, high = pieces.total;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const { node, at } = point(pieces, mid);
    range.setStart(node, at); range.setEnd(node, at + 1);
    if (range.getBoundingClientRect().bottom < y) low = mid + 1;
    else high = mid;
  }
  const body = el.textContent ?? '';
  if (low && /[\uDC00-\uDFFF]/u.test(body[low] ?? '')) low--;
  return Array.from(body.slice(0, low)).length;
}

export function alignLine(pane: HTMLElement, el: HTMLElement, offset: number) {
  const at = Array.from(el.textContent ?? '').slice(0, offset).join('').length;
  const range = textRange(el, at, at + 1);
  if (!range) return;
  const top = offset ? range.getBoundingClientRect().top : el.closest('article')!.getBoundingClientRect().top;
  pane.scrollTop += top - pane.getBoundingClientRect().top - (offset ? pane.clientHeight * .28 - 6 : 0);
}

export function useChapterAnchor(text: RefObject<HTMLDivElement | null>, chapter: AcceptedChapter, generation: number, active: boolean, locked: boolean) {
  const frame = useRef(0);
  useEffect(() => {
    const root = text.current, pane = root?.closest<HTMLElement>('.document-scroll');
    if (!active || !root || !pane || locked) return;
    const { projectId, candidateId: source } = chapter;
    const place = anchorFor(projectId, generation, source);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const remember = () => {
      if (!root.clientWidth) return;
      const offset = pane.scrollTop <= 1 ? 0 : scalarAtLine(root, pane.getBoundingClientRect().top + pane.clientHeight * .28);
      rememberPlace(projectId, generation, chapter.chapter, { source, offset, continuous: false });
    };
    const schedule = () => { clearTimeout(timer); timer = setTimeout(remember, 120); };
    const restore = () => {
      if (place?.offset) alignLine(pane, root, place.offset);
      remember(); pane.addEventListener('scroll', schedule);
    };
    frame.current = requestAnimationFrame(restore);
    return () => {
      cancelAnimationFrame(frame.current); clearTimeout(timer);
      pane.removeEventListener('scroll', schedule);
    };
  }, [text, chapter.projectId, chapter.chapter, chapter.candidateId, active, generation, locked]);
}
