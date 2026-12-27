/** SelectionStart/End are UTF-16 offsets into a textarea's LF value.
 * Manuscript evidence uses Unicode scalars in the unmodified source. */
export const fieldText = (body: string) => body.replace(/\r\n?/gu, '\n');

export function fieldPosition(raw: string, at: number) {
  return fieldText(raw.slice(0, at)).length;
}
export function sourcePosition(raw: string, fieldAt: number) {
  if (!raw.includes('\r')) return Math.min(raw.length, fieldAt);
  let index = 0;
  while (fieldAt-- > 0 && index < raw.length) {
    if (raw[index++] === '\r' && raw[index] === '\n') index++;
  }
  return index;
}
export function sourceRange(raw: string, range: { start: number; end: number }) {
  const a = sourcePosition(raw, range.start), b = sourcePosition(raw, range.end);
  const start = [...raw.slice(0, a)].length, quote = raw.slice(a, b);
  return { start, end: start + [...quote].length, quote };
}

function single(text: string, needle: string) {
  const start = text.indexOf(needle);
  return start >= 0 && text.indexOf(needle, start + 1) < 0 ? start : -1;
}

/** When a working copy diverged, select a quote only with an unambiguous
 * match. For a changed or ambiguous passage we can still place the caret
 * near the same paragraph without selecting or overwriting other prose. */
export function matchPosition(from: string, to: string, start: number, end = start) {
  if (from === to) return { start, end, exact: true };
  const quote = from.slice(start, end);
  for (const width of [80, 32, 12, 0]) {
    const left = Math.max(0, start - width);
    const excerpt = from.slice(left, end + width);
    if (!excerpt || single(from, excerpt) !== left) continue;
    const position = single(to, excerpt);
    if (position < 0) continue;
    const at = position + start - left;
    return { start: at, end: at + quote.length, exact: true };
  }
  const lineStart = start > 0 ? from.lastIndexOf('\n', start - 1) + 1 : 0;
  const prefix = from.slice(0, lineStart);
  let line = 0;
  for (const c of prefix) if (c === '\n') {
    const next = to.indexOf('\n', line);
    if (next < 0) break;
    line = next + 1;
  }
  const lineEnd = to.indexOf('\n', line);
  let at = Math.min(line + start - lineStart, lineEnd === -1 ? to.length : lineEnd);
  if (at && /[\udc00-\udfff]/u.test(to[at] ?? '')) at--;
  return { start: at, end: at, exact: false };
}
