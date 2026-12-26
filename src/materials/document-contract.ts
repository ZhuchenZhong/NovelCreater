import { createHash } from 'node:crypto';
import { DOCUMENT_FAILURES, DOCUMENT_ISSUES, DOCUMENT_LIMITS, DOCUMENT_RECIPES, DocumentParseError } from './document-types.js';
import type { DocumentFormat, DocumentIssue, DocumentIssueCode, DocumentResult, DocumentSegment } from './document-types.js';

export const documentHash = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
export function documentCodePoints(value: string): number { let n = 0; for (const _ of value) n++; return n; }
const integer = (v: unknown, min: number, max: number): v is number => Number.isSafeInteger(v) && Number(v) >= min && Number(v) <= max;
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || keys.length !== Object.keys(value).length || keys.some(k => !Object.hasOwn(value, k))) throw Error('Invalid document result');
}
function validText(value: string): boolean {
  return !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff\ufffe\uffff\r]/u.test(value);
}
export function documentIssues(values: DocumentIssue[]): DocumentIssue[] {
  const counts = new Map<DocumentIssueCode, number>();
  for (const issue of values) {
    if (!DOCUMENT_ISSUES.includes(issue.code) || !integer(issue.count, 1, 1_000_000)) throw Error('Invalid document issue');
    counts.set(issue.code, Math.min(1_000_000, (counts.get(issue.code) ?? 0) + issue.count));
  }
  return DOCUMENT_ISSUES.filter(code => counts.has(code)).map(code => ({ code, count: counts.get(code)! }));
}
function base(format: DocumentFormat, bytes: Uint8Array, issues: DocumentIssue[]) {
  return { version: 'document-extraction-v1' as const, format, recipe: DOCUMENT_RECIPES[format], rawHash: documentHash(bytes),
    rawBytes: bytes.byteLength, coverage: 'text-only' as const, issues: documentIssues(issues) };
}
export function unreadableDocument(format: DocumentFormat, bytes: Uint8Array, reason: typeof DOCUMENT_FAILURES[number], issues: DocumentIssue[] = []): DocumentResult {
  return { ...base(format, bytes, issues), status: 'unreadable', reason };
}
/** Each input part is one actual PDF page or one extracted DOCX paragraph.
 * Separators are part of normalized text; offsets refer to Unicode code points. */
export function assembleDocument(format: DocumentFormat, bytes: Uint8Array, parts: { text: string; issues?: DocumentIssueCode[] }[], issues: DocumentIssue[] = []): DocumentResult {
  if (parts.length > DOCUMENT_LIMITS.segments) throw new DocumentParseError('segment-limit');
  const segments: DocumentSegment[] = []; const texts: string[] = []; let offset = 0;
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index]!, text = part.text.replace(/\r\n?/gu, '\n');
    if (!validText(text)) throw new DocumentParseError('invalid-document');
    if (index) offset += 2;
    const end = offset + documentCodePoints(text);
    if (end > DOCUMENT_LIMITS.codePoints) throw new DocumentParseError('text-limit');
    segments.push({ kind: format === 'pdf' ? 'pdf-page' : 'extracted-paragraph', index: index + 1, start: offset, end,
      issues: DOCUMENT_ISSUES.filter(code => part.issues?.includes(code)) });
    texts.push(text); offset = end;
  }
  const text = texts.join('\n\n');
  if (Buffer.byteLength(text) > DOCUMENT_LIMITS.textBytes) throw new DocumentParseError('text-limit');
  const allIssues = [...issues];
  for (const segment of segments) for (const code of segment.issues) allIssues.push({ code, count: 1 });
  if (!text.trim()) return unreadableDocument(format, bytes, 'empty-text', allIssues);
  return { ...base(format, bytes, allIssues), status: 'extracted', text, textHash: documentHash(text), textBytes: Buffer.byteLength(text), codePoints: offset, segments };
}
/** Strictly validate an isolated parser reply before admitting it to the host.
 * This is structural validation, not proof of provenance for caller-made JSON. */
export function validateDocumentResult(value: unknown, format: DocumentFormat, bytes: Uint8Array): asserts value is DocumentResult {
  if (!value || typeof value !== 'object') throw Error('Invalid document result');
  const v = value as Record<string, unknown>, extracted = v.status === 'extracted';
  exact(v, ['version', 'format', 'recipe', 'rawHash', 'rawBytes', 'coverage', 'issues', 'status', ...(extracted ? ['text', 'textHash', 'textBytes', 'codePoints', 'segments'] : ['reason'])]);
  if (v.version !== 'document-extraction-v1' || v.format !== format || v.recipe !== DOCUMENT_RECIPES[format] || v.rawHash !== documentHash(bytes)
      || v.rawBytes !== bytes.byteLength || v.coverage !== 'text-only' || !Array.isArray(v.issues) || v.issues.length > DOCUMENT_ISSUES.length) throw Error('Invalid document result');
  for (const issue of v.issues) { exact(issue, ['code', 'count']); if (!DOCUMENT_ISSUES.includes(issue.code as never) || !integer(issue.count, 1, 1_000_000)) throw Error('Invalid document result'); }
  if (JSON.stringify(documentIssues(v.issues as DocumentIssue[])) !== JSON.stringify(v.issues)) throw Error('Invalid document result');
  if (!extracted) { if (v.status !== 'unreadable' || !DOCUMENT_FAILURES.includes(v.reason as never)) throw Error('Invalid document result'); return; }
  if (typeof v.text !== 'string' || !v.text.trim() || !validText(v.text) || v.textHash !== documentHash(v.text) || v.textBytes !== Buffer.byteLength(v.text)
      || !integer(v.textBytes, 1, DOCUMENT_LIMITS.textBytes) || v.codePoints !== documentCodePoints(v.text) || !integer(v.codePoints, 1, DOCUMENT_LIMITS.codePoints)
      || !Array.isArray(v.segments) || !v.segments.length || v.segments.length > (format === 'pdf' ? DOCUMENT_LIMITS.pdfPages : DOCUMENT_LIMITS.segments)) throw Error('Invalid document result');
  let previous = 0, utf16 = 0, position = 0;
  const segmentCounts = new Map<DocumentIssueCode, number>();
  const points = v.text[Symbol.iterator]();
  for (let i = 0; i < v.segments.length; i++) {
    const s = v.segments[i]; exact(s, ['kind', 'index', 'start', 'end', 'issues']);
    const segmentIssues = s.issues;
    if (s.kind !== (format === 'pdf' ? 'pdf-page' : 'extracted-paragraph') || s.index !== i + 1 || s.start !== previous + (i ? 2 : 0)
        || !integer(s.end, Number(s.start), Number(v.codePoints)) || !Array.isArray(segmentIssues) || JSON.stringify(segmentIssues) !== JSON.stringify(DOCUMENT_ISSUES.filter(code => segmentIssues.includes(code)))) throw Error('Invalid document result');
    while (position < Number(s.start)) { const char = points.next().value!; if (position >= previous && char !== '\n') throw Error('Invalid document separator'); utf16 += char.length; position++; }
    while (position < Number(s.end)) { const char = points.next().value!; utf16 += char.length; position++; }
    for (const code of segmentIssues) {
      if (!v.issues.some(issue => issue.code === code)) throw Error('Invalid document issue');
      segmentCounts.set(code, (segmentCounts.get(code) ?? 0) + 1);
    }
    previous = Number(s.end);
  }
  if (previous !== v.codePoints || utf16 !== v.text.length) throw Error('Invalid document extent');
  for (const [code, count] of segmentCounts) if (!v.issues.some(issue => issue.code === code && issue.count >= count)) throw Error('Invalid document issue count');
}
