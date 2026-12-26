import { createHash } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import type { ImageBinding } from '../images/types.js';
import { MAX_ACCEPTED_EXPORT_BYTES, type AcceptedExportSnapshot } from './types.js';
import { ManuscriptExportError, type ManuscriptExportResult,
  captureAcceptedExportSnapshot as capture, exportChapterTitle as title, exportXml as xml,
  exportMarkdown as markdown, exportFilename as filename, exportTextChunks as chunks,
  exportPublicationId as publicationId, exportChapterPath as chapterPath,
  exportXhtmlStart as xhtmlStart } from './export.js';

export type IllustratedExportFormat = 'md-zip' | 'epub';
/** Only host-prepared PNG bytes, never URLs, source files or provider response bodies. */
export interface ManuscriptPng {
  hash: string; mimeType: 'image/png'; bytes: number;
  /** Captures an immutable output identity. Must never resolve a latest pointer. */
  load: (signal?: AbortSignal) => Uint8Array | Promise<Uint8Array>;
}
export interface ManuscriptIllustration {
  projectId: string; chapter: number; candidateId: string; textHash: string; outputId: string;
  png: ManuscriptPng; alt?: string;
}
export interface ManuscriptExportArtwork {
  chapters: ManuscriptIllustration[];
  /** The host supplies the chosen final cover. A generated background is not implicitly a final cover. */
  cover?: { png: ManuscriptPng; alt?: string };
  author?: string;
}
export const MANUSCRIPT_ARTWORK_LIMITS = Object.freeze({ imageBytes: 16 * 1024 * 1024, totalBytes: 256 * 1024 * 1024 });
const OUTPUT_LIMIT = MAX_ACCEPTED_EXPORT_BYTES * 8 + MANUSCRIPT_ARTWORK_LIMITS.totalBytes + 16 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const fail = (code: 'MANUSCRIPT_EXPORT_INVALID' | 'MANUSCRIPT_EXPORT_TOO_LARGE' | 'MANUSCRIPT_EXPORT_CANCELLED'): never => { throw new ManuscriptExportError(code); };
const imagePath = (chapter: number) => `assets/chapter-${String(chapter).padStart(6, '0')}.png`;
const text = (value: unknown): value is string => typeof value === 'string' && !/[\u0000-\u001f\u007f\ud800-\udfff\ufffe\uffff]/u.test(value);

/** Logical chapter slots may still point at a superseded version. Select exact
 * current official identities before the host loads any image bytes. */
export function selectAcceptedIllustrationBindings(snapshot: AcceptedExportSnapshot, bindings: readonly ImageBinding[]): ImageBinding[] {
  const accepted = new Map(snapshot.chapters.map(chapter => [chapter.chapter, chapter]));
  const seen = new Set<number>();
  return bindings.filter(binding => {
    const target = binding.target;
    if (binding.projectId !== snapshot.project.id || target.kind !== 'chapter' || target.projectId !== snapshot.project.id
      || target.visibility !== 'official' || target.revisionJobId !== null || binding.targetKey !== `chapter:${target.chapter}`) return false;
    const chapter = accepted.get(target.chapter);
    if (!chapter || chapter.candidateId !== target.candidateId || chapter.textHash !== target.textHash) return false;
    if (seen.has(target.chapter)) fail('MANUSCRIPT_EXPORT_INVALID');
    seen.add(target.chapter); return true;
  }).map(binding => structuredClone(binding));
}

function captureArtwork(snapshot: AcceptedExportSnapshot, input: ManuscriptExportArtwork): ManuscriptExportArtwork {
  if (!input || !Array.isArray(input.chapters) || input.chapters.length > snapshot.chapters.length) fail('MANUSCRIPT_EXPORT_INVALID');
  let bytes = 0;
  const png = (value: ManuscriptPng): ManuscriptPng => {
    if (!value || value.mimeType !== 'image/png' || !Number.isSafeInteger(value.bytes) || value.bytes < 45
      || typeof value.load !== 'function' || !/^[a-f0-9]{64}$/u.test(value.hash)) fail('MANUSCRIPT_EXPORT_INVALID');
    bytes += value.bytes;
    if (value.bytes > MANUSCRIPT_ARTWORK_LIMITS.imageBytes || bytes > MANUSCRIPT_ARTWORK_LIMITS.totalBytes) fail('MANUSCRIPT_EXPORT_TOO_LARGE');
    return { bytes: value.bytes, load: value.load, hash: value.hash, mimeType: 'image/png' };
  };
  const label = (value: unknown): string | undefined => {
    if (value === undefined) return undefined;
    if (!text(value) || Buffer.byteLength(value) > 4096) return fail('MANUSCRIPT_EXPORT_INVALID');
    return value;
  };
  const seen = new Set<number>();
  const chapters = input.chapters.map(image => {
    if (!image || !Number.isSafeInteger(image.chapter) || image.chapter < 1 || seen.has(image.chapter)
      || image.projectId !== snapshot.project.id || !text(image.outputId) || !image.outputId || image.outputId.length > 512) fail('MANUSCRIPT_EXPORT_INVALID');
    const chapter = snapshot.chapters[image.chapter - 1];
    if (!chapter || chapter.candidateId !== image.candidateId || chapter.textHash !== image.textHash) fail('MANUSCRIPT_EXPORT_INVALID');
    seen.add(image.chapter);
    return { projectId: image.projectId, chapter: image.chapter, candidateId: image.candidateId, textHash: image.textHash,
      outputId: image.outputId, png: png(image.png), alt: label(image.alt) };
  }).sort((a, b) => a.chapter - b.chapter);
  if (input.cover !== undefined && (!input.cover || typeof input.cover !== 'object')) fail('MANUSCRIPT_EXPORT_INVALID');
  return { chapters, ...(input.cover ? { cover: { png: png(input.cover.png), alt: label(input.cover.alt) } } : {}), author: label(input.author) };
}

async function* pngChunks(png: ManuscriptPng, signal?: AbortSignal): AsyncGenerator<Buffer> {
  if (signal?.aborted) fail('MANUSCRIPT_EXPORT_CANCELLED');
  const loaded = await png.load(signal);
  if (signal?.aborted) fail('MANUSCRIPT_EXPORT_CANCELLED');
  if (!(loaded instanceof Uint8Array) || loaded.byteLength !== png.bytes) fail('MANUSCRIPT_EXPORT_INVALID');
  // Only this image is resident. Clone the host bytes before yielding so a later
  // mutation cannot change the image after its digest has been verified.
  const data = Buffer.from(loaded);
  if (!data.subarray(0, 8).equals(PNG_SIGNATURE) || data.readUInt32BE(8) !== 13
    || data.subarray(12, 16).toString('ascii') !== 'IHDR' || !data.readUInt32BE(16) || !data.readUInt32BE(20)
    || data.subarray(-8, -4).toString('ascii') !== 'IEND'
    || createHash('sha256').update(data).digest('hex') !== png.hash) fail('MANUSCRIPT_EXPORT_INVALID');
  for (let offset = 0; offset < data.length; offset += 64 * 1024) {
    if (signal?.aborted) fail('MANUSCRIPT_EXPORT_CANCELLED');
    yield data.subarray(offset, offset + 64 * 1024);
  }
}

function illustratedPublicationId(snapshot: AcceptedExportSnapshot, artwork: ManuscriptExportArtwork): string {
  const identity = JSON.stringify([publicationId(snapshot), artwork.author ?? null, artwork.cover ? [artwork.cover.png.hash, artwork.cover.alt ?? '封面'] : null,
    artwork.chapters.map(image => [image.chapter, image.png.hash, image.alt ?? `第 ${image.chapter} 章插图`])]);
  const bytes = createHash('sha1').update(Buffer.from('6ba7b8109dad11d180b400c04fd430c8', 'hex')).update(identity).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50; bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const h = bytes.toString('hex'); return `urn:uuid:${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function archive(snapshot: AcceptedExportSnapshot, artwork: ManuscriptExportArtwork, format: IllustratedExportFormat, signal?: AbortSignal) {
  const zip = new ZipFile(), stream = zip.outputStream as Readable, inputs = new Set<Readable>();
  zip.on('error', error => stream.destroy(error instanceof ManuscriptExportError ? error : new ManuscriptExportError('MANUSCRIPT_EXPORT_IO')));
  const options = { compress: false, forceDosTimestamp: true, mtime: new Date(1980, 0, 1), mode: 0o100600 };
  const add = (path: string, content: string | Uint8Array) => zip.addBuffer(typeof content === 'string' ? Buffer.from(content) : Buffer.from(content.buffer, content.byteOffset, content.byteLength), path, options);
  const lazy = (path: string, make: () => AsyncGenerator<string | Buffer>, size?: number) => zip.addReadStreamLazy(path, { ...options, ...(size === undefined ? {} : { size }) }, callback => {
    if (signal?.aborted) { callback(new ManuscriptExportError('MANUSCRIPT_EXPORT_CANCELLED'), undefined as never); return; }
    const input = Readable.from(make(), { objectMode: false });
    inputs.add(input); input.on('close', () => inputs.delete(input));
    input.on('error', error => zip.emit('error', error));
    callback(null, input);
  });
  const illustrations = new Map(artwork.chapters.map(image => [image.chapter, image]));
  if (format === 'md-zip') {
    lazy('正文.md', async function* () {
      yield `# ${markdown(snapshot.project.title)}\n\n`;
      if (artwork.author) yield `作者：${markdown(artwork.author)}\n\n`;
      if (artwork.cover) yield `![${markdown(artwork.cover.alt ?? '封面')}](assets/cover.png)\n\n`;
      for (const chapter of snapshot.chapters) {
        if (signal?.aborted) fail('MANUSCRIPT_EXPORT_CANCELLED');
        yield `## ${markdown(title(chapter))}\n\n`;
        yield* chunks(chapter.text, value => markdown(value).replace(/\r\n|\r|\n/gu, newline => `  ${newline}`), signal);
        yield '\n\n';
        const image = illustrations.get(chapter.chapter);
        if (image) yield `![${markdown(image.alt ?? `第 ${chapter.chapter} 章插图`)}](${imagePath(chapter.chapter)})\n\n`;
      }
    });
  } else {
    add('mimetype', 'application/epub+zip');
    add('META-INF/container.xml', '<?xml version="1.0" encoding="utf-8"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="EPUB/package.opf" media-type="application/oebps-package+xml"/></rootfiles></container>');
    const manifest = snapshot.chapters.map(chapter => `<item id="c${chapter.chapter}" href="${chapterPath(chapter.chapter)}" media-type="application/xhtml+xml"/>`).join('')
      + artwork.chapters.map(image => `<item id="i${image.chapter}" href="${imagePath(image.chapter)}" media-type="image/png"/>`).join('')
      + (artwork.cover ? '<item id="cover-page" href="cover.xhtml" media-type="application/xhtml+xml"/><item id="cover-image" href="assets/cover.png" media-type="image/png" properties="cover-image"/>' : '');
    const spine = (artwork.cover ? '<itemref idref="cover-page"/>' : '') + snapshot.chapters.map(chapter => `<itemref idref="c${chapter.chapter}"/>`).join('');
    add('EPUB/package.opf', `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" unique-identifier="publication-id" version="3.0" xml:lang="zh-CN"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="publication-id">${illustratedPublicationId(snapshot, artwork)}</dc:identifier><dc:title>${xml(snapshot.project.title)}</dc:title><dc:language>zh-CN</dc:language>${artwork.author ? `<dc:creator>${xml(artwork.author)}</dc:creator>` : ''}<meta property="dcterms:modified">${new Date(snapshot.createdAt).toISOString().replace(/\.\d{3}Z$/u, 'Z')}</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="style" href="style.css" media-type="text/css"/>${manifest}</manifest><spine>${spine}</spine></package>`);
    add('EPUB/nav.xhtml', `${xhtmlStart('目录')}<nav epub:type="toc" id="toc"><h1>目录</h1><ol>${artwork.cover ? '<li><a href="cover.xhtml">封面</a></li>' : ''}${snapshot.chapters.map(chapter => `<li><a href="${chapterPath(chapter.chapter)}">${xml(title(chapter))}</a></li>`).join('')}</ol></nav></body></html>`);
    add('EPUB/style.css', 'body{margin:5%;line-height:1.8;font-family:serif}h1{font-size:1.4em;font-weight:bold}.prose{white-space:pre-wrap;overflow-wrap:break-word;word-wrap:break-word}.illustration{margin:1.5em 0;break-inside:avoid;page-break-inside:avoid;text-align:center}.illustration img,.cover img{display:block;max-width:100%;height:auto;margin:0 auto}.cover{margin:0;text-align:center}');
    if (artwork.cover) add('EPUB/cover.xhtml', `${xhtmlStart('封面')}<section epub:type="cover" class="cover"><img src="assets/cover.png" alt="${xml(artwork.cover.alt ?? '封面')}"/></section></body></html>`);
    for (const chapter of snapshot.chapters) lazy(`EPUB/${chapterPath(chapter.chapter)}`, async function* () {
      yield `${xhtmlStart(title(chapter))}<section epub:type="chapter"><h1>${xml(title(chapter))}</h1><div class="prose" id="manuscript">`;
      yield* chunks(chapter.text, xml, signal); yield '</div>';
      const image = illustrations.get(chapter.chapter);
      if (image) yield `<figure class="illustration"><img src="${imagePath(chapter.chapter)}" alt="${xml(image.alt ?? `第 ${chapter.chapter} 章插图`)}"/></figure>`;
      yield '</section></body></html>';
    });
  }
  const prefix = format === 'epub' ? 'EPUB/' : '';
  for (const image of artwork.chapters) lazy(`${prefix}${imagePath(image.chapter)}`, () => pngChunks(image.png, signal), image.png.bytes);
  if (artwork.cover) {
    const png = artwork.cover.png;
    lazy(`${prefix}assets/cover.png`, () => pngChunks(png, signal), png.bytes);
  }
  zip.end();
  return { stream, stop: () => {
    zip.emit('error', new ManuscriptExportError('MANUSCRIPT_EXPORT_CANCELLED'));
    for (const input of inputs) input.destroy(); stream.destroy();
  } };
}

/** Host must capture official prose and selected artwork within one read
 * transaction, then supply a new private destination. Inputs are frozen before
 * the first await; an interrupted export never exposes an incomplete archive. */
export async function writeIllustratedManuscriptExport(input: AcceptedExportSnapshot, inputArtwork: ManuscriptExportArtwork,
  format: IllustratedExportFormat, destination: string, signal?: AbortSignal): Promise<ManuscriptExportResult> {
  if (signal?.aborted) fail('MANUSCRIPT_EXPORT_CANCELLED');
  if (format !== 'md-zip' && format !== 'epub') fail('MANUSCRIPT_EXPORT_INVALID');
  const snapshot = capture(input, format === 'epub'), artwork = captureArtwork(snapshot, inputArtwork);
  let created = false, completed = false, bytes = 0, handle: Awaited<ReturnType<typeof open>> | undefined, stop: (() => void) | undefined;
  try {
    handle = await open(destination, 'wx', 0o600); created = true;
    if (signal?.aborted) fail('MANUSCRIPT_EXPORT_CANCELLED');
    const source = archive(snapshot, artwork, format, signal); stop = source.stop;
    const counter = new Transform({ transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length; callback(bytes > OUTPUT_LIMIT ? new ManuscriptExportError('MANUSCRIPT_EXPORT_TOO_LARGE') : null, chunk);
    } });
    signal?.addEventListener('abort', stop, { once: true });
    try { await pipeline(source.stream, counter, handle.createWriteStream(), { signal }); }
    finally { signal?.removeEventListener('abort', stop); }
    if (signal?.aborted) fail('MANUSCRIPT_EXPORT_CANCELLED');
    completed = true;
    return { bytes, contentType: format === 'epub' ? 'application/epub+zip' : 'application/zip',
      filename: format === 'epub' ? filename(snapshot.project.title, 'epub') : filename(snapshot.project.title, 'md').replace(/\.md$/u, '.markdown.zip') };
  } catch (error) {
    if (signal?.aborted) throw new ManuscriptExportError('MANUSCRIPT_EXPORT_CANCELLED');
    if (error instanceof ManuscriptExportError) throw error;
    throw new ManuscriptExportError('MANUSCRIPT_EXPORT_IO');
  } finally {
    if (!completed) stop?.();
    let cleanupFailed = false;
    try { await handle?.close(); } catch { cleanupFailed = true; }
    if (created && !completed) try { await unlink(destination); } catch { cleanupFailed = true; }
    if (cleanupFailed) throw new ManuscriptExportError('MANUSCRIPT_EXPORT_IO');
  }
}
