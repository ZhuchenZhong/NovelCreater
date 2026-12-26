import { createHash } from 'node:crypto';
import { DomainError } from '../core/domain.js';
import { MAX_MANUSCRIPT_BYTES, MAX_MANUSCRIPT_SECTIONS, type ManuscriptEncoding, type ManuscriptFormat, type ManuscriptSection } from './types.js';

export type ManuscriptSplit = 'auto' | 'single' | 'markdown-h1' | 'markdown-h2' | 'markdown-h3';
export const MANUSCRIPT_SPLITS: readonly ManuscriptSplit[] = ['auto', 'single', 'markdown-h1', 'markdown-h2', 'markdown-h3'];
const digest = (value: Uint8Array | string): string => createHash('sha256').update(value).digest('hex');
export function countCodePoints(text: string): number { let count = 0; for (const _ of text) count++; return count; }

export function decodeManuscript(raw: Uint8Array, encoding: ManuscriptEncoding) {
  if (!(raw instanceof Uint8Array) || raw.byteLength === 0) throw new DomainError('MANUSCRIPT_EMPTY', 'The source file is empty.');
  if (raw.byteLength > MAX_MANUSCRIPT_BYTES) throw new DomainError('MANUSCRIPT_TOO_LARGE', 'Source exceeds 16 MiB.');
  if (!['utf-8', 'gb18030'].includes(encoding)) throw new DomainError('MANUSCRIPT_ENCODING', 'Choose a supported encoding.');
  if ((raw[0] === 0xff && raw[1] === 0xfe) || (raw[0] === 0xfe && raw[1] === 0xff)) throw new DomainError('MANUSCRIPT_ENCODING', 'UTF-16 files require explicit conversion before import.');
  let decoder: TextDecoder;
  try { decoder = new TextDecoder(encoding, { fatal: true, ignoreBOM: true }); }
  catch { throw new DomainError('MANUSCRIPT_ENCODING_UNAVAILABLE', 'This runtime does not support the selected encoding.'); }
  let decoded: string;
  try { decoded = decoder.decode(raw); }
  catch { throw new DomainError('MANUSCRIPT_ENCODING', 'Bytes cannot be decoded with the selected encoding.'); }
  const text = decoded.replace(/^\uFEFF/u, '').replace(/\r\n?/gu, '\n');
  if (!text.trim()) throw new DomainError('MANUSCRIPT_EMPTY', 'No manuscript text was found.');
  // Keep original bytes available separately. Do not silently erase control characters.
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u.test(text)) throw new DomainError('MANUSCRIPT_CONTROL_CHARACTER', 'Unsupported control character in source.');
  let codePoints = 0, hanCharacters = 0;
  for (const point of text) { codePoints++; if (/\p{Script=Han}/u.test(point)) hanCharacters++; }
  return { text, rawHash: digest(raw), textHash: digest(text), bytes: raw.byteLength, codePoints, hanCharacters };
}

/** One pass over source characters; does not allocate a per-character array. */
export function sliceCodePoints(text: string, start: number, end: number): string {
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) throw new DomainError('MANUSCRIPT_RANGE', 'Invalid text range.');
  let position = 0, offset = 0, from = -1, to = -1;
  for (const point of text) {
    if (position === start) from = offset;
    if (position === end) { to = offset; break; }
    position++; offset += point.length;
  }
  if (position === start && from < 0) from = offset;
  if (position === end && to < 0) to = offset;
  if (from < 0 || to < 0) throw new DomainError('MANUSCRIPT_RANGE', 'Text range exceeds source.');
  return text.slice(from, to);
}

export function textPage(text: string, offset: number, limit: number) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 40_000) throw new DomainError('MANUSCRIPT_RANGE', 'Invalid page range.');
  const total = countCodePoints(text), end = Math.min(total, offset + limit);
  if (offset > total) throw new DomainError('MANUSCRIPT_RANGE', 'Page exceeds source.');
  return { offset, text: sliceCodePoints(text, offset, end), length: end - offset, total, nextOffset: end < total ? end : null };
}

export function validateSections(text: string, sections: ManuscriptSection[]): void {
  if (!Array.isArray(sections) || sections.length < 1 || sections.length > MAX_MANUSCRIPT_SECTIONS) throw new DomainError('MANUSCRIPT_SECTIONS', 'Choose 1 to 2000 sections.');
  let expectedStart = 0;
  for (const section of sections) {
    if (!section || typeof section !== 'object' || Array.isArray(section) || Object.keys(section).sort().join(',') !== 'end,start,title'
      || typeof section.title !== 'string' || !section.title.trim() || countCodePoints(section.title) > 200 || /[\u0000-\u001f\ud800-\udfff\ufffe\uffff]/u.test(section.title)
      || !Number.isSafeInteger(section.start) || !Number.isSafeInteger(section.end) || section.start !== expectedStart || section.end <= section.start)
      throw new DomainError('MANUSCRIPT_SECTIONS', 'Sections must cover the source in order without gaps or overlaps.');
    expectedStart = section.end;
  }
  if (expectedStart !== countCodePoints(text)) throw new DomainError('MANUSCRIPT_SECTIONS', 'Sections must cover the entire source.');
  // Whitespace-only parts cannot become domain candidates; require an explicit merge.
  let part = 0, position = 0, hasText = false;
  for (const point of text) {
    if (!/\s/u.test(point)) hasText = true;
    position++;
    if (position === sections[part]!.end) {
      if (!hasText) throw new DomainError('MANUSCRIPT_EMPTY_SECTION', 'Merge empty sections with an adjacent section.');
      part++; hasText = false;
    }
  }
}

interface Line { text: string; start: number; end: number; utf16Start: number; utf16End: number }
function* lines(text: string): Generator<Line> {
  let start = 0, utf16Start = 0;
  while (utf16Start < text.length) {
    const newline = text.indexOf('\n', utf16Start), utf16End = newline < 0 ? text.length : newline + 1;
    const content = text.slice(utf16Start, newline < 0 ? text.length : newline);
    const end = start + countCodePoints(content) + (newline < 0 ? 0 : 1);
    yield { text: content, start, end, utf16Start, utf16End };
    start = end; utf16Start = utf16End;
  }
}
const chapterHeading = /^(?:第[零〇一二两三四五六七八九十百千万億亿壹贰叁肆伍陆柒捌玖拾佰仟\d]{1,16}[章回节集][^\n]{0,120}|chapter[ \t]+(?:\d{1,8}|[ivxlcdm]{1,15})(?:[ \t.:：—-].{0,120})?|(?:序章|楔子|引子|终章|尾声|后记|番外)(?:[ \t：:·—-].{0,120}|[一二三四五六七八九十\d].{0,120})?)$/iu;
const volumeHeading = /^第[零〇一二两三四五六七八九十百千万\d]{1,16}[卷部][^\n]{0,120}$/u;

export function suggestSections(text: string, format: ManuscriptFormat, split: ManuscriptSplit = 'auto'): ManuscriptSection[] {
  if (!['txt', 'md'].includes(format) || !MANUSCRIPT_SPLITS.includes(split)) throw new DomainError('MANUSCRIPT_FORMAT', 'Unsupported format or split rule.');
  if (format === 'txt' && split.startsWith('markdown-')) throw new DomainError('MANUSCRIPT_FORMAT', 'Markdown heading rules require Markdown format.');
  const total = countCodePoints(text);
  if (!text.trim()) throw new DomainError('MANUSCRIPT_EMPTY', 'No manuscript text was found.');
  if (split === 'single') return [{ title: '全文', start: 0, end: total }];
  const found: { start: number; title: string; level?: number; utf16Start: number }[] = [];
  let fence: { marker: string; size: number } | undefined;
  let pendingVolume: Line | undefined;
  for (const line of lines(text)) {
    const clean = line.text.trim();
    if (format === 'md') {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line.text);
      if (fence) {
        if (marker && marker[1]![0] === fence.marker && marker[1]!.length >= fence.size && !marker[2]!.trim()) fence = undefined;
        continue;
      }
      if (marker && (marker[1]![0] !== '`' || !marker[2]!.includes('`'))) { fence = { marker: marker[1]![0]!, size: marker[1]!.length }; continue; }
      const heading = /^ {0,3}(#{1,6})(?:[ \t]+(.+?)|[ \t]*)$/u.exec(line.text);
      if (heading && heading[2]?.trim()) found.push({ start: line.start, title: heading[2].replace(/[ \t]+#+[ \t]*$/u, '').trim(), level: heading[1]!.length, utf16Start: line.utf16Start });
    } else {
      if (volumeHeading.test(clean)) { pendingVolume = line; continue; }
      if (chapterHeading.test(clean)) {
        const volume = pendingVolume && !text.slice(pendingVolume.utf16End, line.utf16Start).trim() ? pendingVolume : undefined;
        found.push({ start: volume?.start ?? line.start, title: clean, utf16Start: volume?.utf16Start ?? line.utf16Start });
      }
      if (clean) pendingVolume = undefined;
    }
    if (found.length > 20_000) throw new DomainError('MANUSCRIPT_SECTIONS', 'Too many headings; choose a different split rule.');
  }
  const level = split.startsWith('markdown-h') ? Number(split.at(-1)) : found.some(item => item.level === 2) ? 2 : Math.min(...found.map(item => item.level ?? 1));
  const selected = format === 'md' ? found.filter(item => item.level === level) : found;
  if (!selected.length) return [{ title: '全文', start: 0, end: total }];
  const first = selected[0]!;
  const preface = first.start > 0 && text.slice(0, first.utf16Start).trim();
  const headings = preface ? [{ start: 0, title: '前言' }, ...selected] : selected.map((item, index) => ({ ...item, start: index === 0 ? 0 : item.start }));
  const sections = headings.map((item, index) => ({ title: [...item.title.replace(/\t/gu, ' ')].slice(0, 200).join(''), start: item.start, end: headings[index + 1]?.start ?? total }));
  validateSections(text, sections);
  return sections;
}
