import { createHash } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';
import { ZipFile } from 'yazl';
import { hashText } from '../core/domain.js';
import { MAX_ACCEPTED_EXPORT_BYTES, type AcceptedExportSnapshot } from './types.js';

export type ExportFormat = 'txt' | 'md' | 'epub';
export type ManuscriptExportCode = 'MANUSCRIPT_EXPORT_EMPTY' | 'MANUSCRIPT_EXPORT_INVALID'
  | 'MANUSCRIPT_EXPORT_CANCELLED' | 'MANUSCRIPT_EXPORT_IO' | 'MANUSCRIPT_EXPORT_TOO_LARGE';
export class ManuscriptExportError extends Error {
  constructor(readonly code: ManuscriptExportCode) { super(code); this.name = 'ManuscriptExportError'; }
}
export interface ManuscriptExportResult { bytes: number; contentType: string; filename: string }
const fail = (code: ManuscriptExportCode): never => { throw new ManuscriptExportError(code); };
const XML_INVALID = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/u;
const MAX_CHAPTERS = 10_000;
const OUTPUT_LIMIT = MAX_ACCEPTED_EXPORT_BYTES * 8 + 8 * 1024 * 1024;
const CONTENT_TYPES = { txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', epub: 'application/epub+zip' };

function validText(value: unknown, xml: boolean): asserts value is string {
  if (typeof value !== 'string' || /[\ud800-\udfff]/u.test(value) || xml && XML_INVALID.test(value)) fail('MANUSCRIPT_EXPORT_INVALID');
}
function capture(input: AcceptedExportSnapshot, xml: boolean): AcceptedExportSnapshot {
  if (!input || !input.project || !Array.isArray(input.chapters) || !Number.isSafeInteger(input.createdAt)
    || input.createdAt < 0 || !Number.isFinite(new Date(input.createdAt).getTime())) fail('MANUSCRIPT_EXPORT_INVALID');
  validText(input.project.id, false); validText(input.project.title, xml);
  if (!input.project.id || !input.project.title.trim() || Buffer.byteLength(input.project.title) > 4096) fail('MANUSCRIPT_EXPORT_INVALID');
  if (!input.chapters.length) fail('MANUSCRIPT_EXPORT_EMPTY');
  if (input.chapters.length > MAX_CHAPTERS) fail('MANUSCRIPT_EXPORT_TOO_LARGE');
  let bytes = 0;
  const seen = new Set<string>();
  const chapters = input.chapters.map((chapter, index) => {
    if (!chapter || chapter.projectId !== input.project.id || chapter.chapter !== index + 1
      || typeof chapter.candidateId !== 'string' || !chapter.candidateId || seen.has(chapter.candidateId)) fail('MANUSCRIPT_EXPORT_INVALID');
    validText(chapter.text, xml);
    if (hashText(chapter.text) !== chapter.textHash) fail('MANUSCRIPT_EXPORT_INVALID');
    if (chapter.title !== undefined) {
      validText(chapter.title, xml);
      if (Buffer.byteLength(chapter.title) > 4096) fail('MANUSCRIPT_EXPORT_TOO_LARGE');
    }
    bytes += Buffer.byteLength(chapter.text);
    if (bytes > MAX_ACCEPTED_EXPORT_BYTES) fail('MANUSCRIPT_EXPORT_TOO_LARGE');
    seen.add(chapter.candidateId);
    return { ...chapter };
  });
  return { project: { ...input.project }, chapters, createdAt: input.createdAt };
}
function title(chapter: AcceptedExportSnapshot['chapters'][number]): string { return chapter.title?.trim() ? chapter.title : `第 ${chapter.chapter} 章`; }
function xml(text: string): string {
  return text.replace(/[&<>"'\r]/gu, character => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;', '\r': '&#13;' })[character]!);
}
function markdown(text: string): string {
  return text.replace(/[!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~]/gu, '\\$&');
}
function filename(name: string, format: ExportFormat): string {
  let safe = [...name.replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/gu, '_')].slice(0, 80).join('').replace(/[. ]+$/u, '').trim();
  if (!safe || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(safe)) safe = `小说_${safe || '导出'}`;
  return `${safe}.${format}`;
}
async function* chunks(text: string, convert: (text: string) => string, signal?: AbortSignal): AsyncGenerator<string> {
  for (let offset = 0; offset < text.length;) {
    if (signal?.aborted) fail('MANUSCRIPT_EXPORT_CANCELLED');
    let end = Math.min(offset + 16_384, text.length);
    if (end < text.length && (/[\ud800-\udbff]/u.test(text[end - 1]!) || text[end - 1] === '\r' && text[end] === '\n')) end--;
    yield convert(text.slice(offset, end)); offset = end;
    await setImmediate();
  }
}
async function* textExport(snapshot: AcceptedExportSnapshot, format: 'txt' | 'md', signal?: AbortSignal) {
  yield `${format === 'md' ? '# ' + markdown(snapshot.project.title) : snapshot.project.title}\n\n`;
  for (const chapter of snapshot.chapters) {
    if (signal?.aborted) fail('MANUSCRIPT_EXPORT_CANCELLED');
    yield `${format === 'md' ? '## ' + markdown(title(chapter)) : title(chapter)}\n\n`;
    // Source line endings and whitespace remain; explicit Markdown breaks preserve poetry lines.
    yield* chunks(chapter.text, format === 'md' ? value => markdown(value).replace(/\r\n|\r|\n/gu, value => `  ${value}`) : value => value, signal);
    yield '\n\n';
  }
}
function publicationId(snapshot: AcceptedExportSnapshot): string {
  // UUIDv5, DNS namespace, stable for this publication content rather than each download.
  const bytes = createHash('sha1').update(Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex'))
    .update(JSON.stringify([snapshot.project.id, snapshot.project.title, snapshot.chapters.map(c => [c.chapter, title(c), c.textHash])])).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50; bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const h = bytes.toString('hex'); return `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
const chapterPath = (number: number) => `chapter-${String(number).padStart(6, '0')}.xhtml`;
const xhtmlStart = (heading: string) => `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" lang="zh-CN" xml:lang="zh-CN"><head><meta charset="utf-8"/><title>${xml(heading)}</title><link rel="stylesheet" type="text/css" href="style.css"/></head><body>`;

function epub(snapshot: AcceptedExportSnapshot, signal?: AbortSignal): { stream: Readable; stop: () => void } {
  const zip = new ZipFile(), stream = zip.outputStream as Readable;
  const inputs = new Set<Readable>();
  zip.on('error', () => stream.destroy(new ManuscriptExportError('MANUSCRIPT_EXPORT_IO')));
  const options = { compress: false, forceDosTimestamp: true, mtime: new Date(1980, 0, 1), mode: 0o100600 };
  const add = (path: string, text: string) => zip.addBuffer(Buffer.from(text, 'utf8'), path, options);
  add('mimetype', 'application/epub+zip');
  add('META-INF/container.xml', '<?xml version="1.0" encoding="utf-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
  const manifest = snapshot.chapters.map(c => `<item id="c${c.chapter}" href="${chapterPath(c.chapter)}" media-type="application/xhtml+xml"/>`).join('');
  const spine = snapshot.chapters.map(c => `<itemref idref="c${c.chapter}"/>`).join('');
  add('EPUB/package.opf', `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="publication-id" version="3.0" xml:lang="zh-CN"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="publication-id">${publicationId(snapshot)}</dc:identifier><dc:title>${xml(snapshot.project.title)}</dc:title><dc:language>zh-CN</dc:language><meta property="dcterms:modified">${new Date(snapshot.createdAt).toISOString().replace(/\.\d{3}Z$/u, 'Z')}</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="style" href="style.css" media-type="text/css"/>${manifest}</manifest><spine>${spine}</spine></package>`);
  add('EPUB/nav.xhtml', `${xhtmlStart('目录')}<nav epub:type="toc" id="toc"><h1>目录</h1><ol>${snapshot.chapters.map(c => `<li><a href="${chapterPath(c.chapter)}">${xml(title(c))}</a></li>`).join('')}</ol></nav></body></html>`);
  add('EPUB/style.css', 'body{margin:5%;line-height:1.8;font-family:serif}h1{font-size:1.4em;font-weight:bold}.prose{white-space:pre-wrap;overflow-wrap:break-word;word-wrap:break-word}');
  for (const chapter of snapshot.chapters) {
    zip.addReadStreamLazy(`EPUB/${chapterPath(chapter.chapter)}`, options, callback => {
      if (signal?.aborted) { callback(new ManuscriptExportError('MANUSCRIPT_EXPORT_CANCELLED'), undefined as never); return; }
      const input = Readable.from((async function* () {
        yield `${xhtmlStart(title(chapter))}<section epub:type="chapter"><h1>${xml(title(chapter))}</h1><div class="prose" id="manuscript">`;
        yield* chunks(chapter.text, xml, signal);
        yield '</div></section></body></html>';
      })(), { objectMode: false });
      inputs.add(input); input.on('close', () => inputs.delete(input)); input.on('error', () => zip.emit('error', new ManuscriptExportError('MANUSCRIPT_EXPORT_IO')));
      callback(null, input);
    });
  }
  zip.end();
  return { stream, stop: () => {
    // yazl has no public close: error stops entry admission, then close our bounded in-memory inputs.
    zip.emit('error', new ManuscriptExportError('MANUSCRIPT_EXPORT_CANCELLED'));
    for (const input of inputs) input.destroy();
    stream.destroy();
  } };
}

/** Destination must be a new private host file; publish/download only after this promise succeeds. */
export async function writeManuscriptExport(input: AcceptedExportSnapshot, format: ExportFormat, destination: string, signal?: AbortSignal): Promise<ManuscriptExportResult> {
  if (signal?.aborted) fail('MANUSCRIPT_EXPORT_CANCELLED');
  if (!Object.hasOwn(CONTENT_TYPES, format)) fail('MANUSCRIPT_EXPORT_INVALID');
  // All references copied before the first await; later caller mutation cannot alter this export.
  const snapshot = capture(input, format === 'epub');
  let created = false, handle: Awaited<ReturnType<typeof open>> | undefined, stop: (() => void) | undefined;
  let bytes = 0, completed = false;
  try {
    handle = await open(destination, 'wx', 0o600); created = true;
    if (signal?.aborted) fail('MANUSCRIPT_EXPORT_CANCELLED');
    const source = format === 'epub' ? epub(snapshot, signal) : { stream: Readable.from(textExport(snapshot, format, signal), { objectMode: false }), stop: undefined };
    stop = source.stop;
    const counter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      callback(bytes > OUTPUT_LIMIT ? new ManuscriptExportError('MANUSCRIPT_EXPORT_TOO_LARGE') : null, chunk);
    } });
    if (stop) signal?.addEventListener('abort', stop, { once: true });
    try { await pipeline(source.stream, counter, handle.createWriteStream(), { signal }); }
    finally { if (stop) signal?.removeEventListener('abort', stop); }
    if (signal?.aborted) fail('MANUSCRIPT_EXPORT_CANCELLED');
    completed = true;
    return { bytes, contentType: CONTENT_TYPES[format], filename: filename(snapshot.project.title, format) };
  } catch (error) {
    if (signal?.aborted) throw new ManuscriptExportError('MANUSCRIPT_EXPORT_CANCELLED');
    if (error instanceof ManuscriptExportError) throw error;
    throw new ManuscriptExportError('MANUSCRIPT_EXPORT_IO');
  } finally {
    if (!completed) stop?.();
    let cleanupFailed = false;
    try { await handle?.close(); } catch { cleanupFailed = true; }
    if (created && !completed) { try { await unlink(destination); } catch { cleanupFailed = true; } }
    if (cleanupFailed) throw new ManuscriptExportError('MANUSCRIPT_EXPORT_IO');
  }
}

// Shared text semantics for the illustrated archive writer. Plain-text exports
// keep their existing format and behavior.
export { capture as captureAcceptedExportSnapshot, title as exportChapterTitle, xml as exportXml,
  markdown as exportMarkdown, filename as exportFilename, chunks as exportTextChunks,
  publicationId as exportPublicationId, chapterPath as exportChapterPath, xhtmlStart as exportXhtmlStart };
