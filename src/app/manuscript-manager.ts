import type { IncomingMessage } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, open, readFile, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import { MAX_MANUSCRIPT_BYTES, type ManuscriptEncoding, type ManuscriptFormat, type ManuscriptSection } from '../manuscript/types.js';
import { decodeManuscript, suggestSections, textPage, type ManuscriptSplit } from '../manuscript/parser.js';
import { writeManuscriptExport, type ExportFormat } from '../manuscript/export.js';
import { writeIllustratedManuscriptExport, type ManuscriptExportArtwork } from '../manuscript/image-export.js';

const TTL = 10 * 60_000;
interface Inspection {
  id: string; projectId: string; path: string; text: string; createdAt: number;
  preview: { filename: string; format: ManuscriptFormat; encoding: ManuscriptEncoding; rawBytes: number;
    rawHash: string; textHash: string; codePoints: number; hanCharacters: number; sections: ManuscriptSection[];
    warnings: string[]; projectFingerprint: string };
}
interface UploadOptions { filename: string; format: ManuscriptFormat; encoding: ManuscriptEncoding; split: ManuscriptSplit }
interface ActiveExport { stop: AbortController; done: Promise<void> }

/** Private temporary source files; stored names never come from the uploaded filename. */
export class ManuscriptManager {
  readonly #tickets = new Map<string, Inspection>();
  readonly #retired = new Map<string, number>();
  readonly #pending = new Map<string, string>();
  readonly #exports = new Set<ActiveExport>();
  readonly #timer: ReturnType<typeof setInterval>;
  #directory: Promise<string> | undefined;
  #closed = false;
  constructor(readonly store: NovelStoreApi) {
    this.#timer = setInterval(() => { void this.#expire().catch(() => {}); }, 60_000); this.#timer.unref();
  }
  #id(value: unknown): string {
    if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) throw new DomainError('MANUSCRIPT_INSPECTION_INVALID', 'A UUID inspection ID is required.');
    return value.toLowerCase();
  }
  #open(): void { if (this.#closed) throw new DomainError('APP_CLOSING', 'Application is closing.'); }
  #retiredKey(projectId: string, id: string): string { return `${projectId}:${id}`; }
  #temporary(): Promise<string> { return this.#directory ??= mkdtemp(join(tmpdir(), 'novelcreater-manuscripts-')); }
  async #expire(): Promise<void> {
    for (const [id, at] of this.#retired) if (Date.now() - at > TTL) this.#retired.delete(id);
    const expired = [...this.#tickets.values()].filter(ticket => Date.now() - ticket.createdAt > TTL);
    for (const ticket of expired) this.#tickets.delete(ticket.id);
    await Promise.all(expired.map(ticket => rm(ticket.path, { force: true })));
  }
  async inspect(projectId: string, request: IncomingMessage, options: UploadOptions, signal: AbortSignal) {
    this.#open(); this.store.getProject(projectId);
    if (this.store.getProjectArchiveState(projectId).archived) throw new DomainError('PROJECT_ARCHIVED', 'Unarchive before importing.');
    const id = this.#id(request.headers['x-novel-inspection']); await this.#expire();
    if (this.#retired.has(this.#retiredKey(projectId, id))) throw new DomainError('MANUSCRIPT_INSPECTION_EXPIRED', 'This inspection was cancelled.');
    if (this.#tickets.has(id) || this.#pending.has(id)) throw new DomainError('MANUSCRIPT_INSPECTION_CONFLICT', 'Inspection ID is in use.');
    if (this.#tickets.size + this.#pending.size >= 2) throw new DomainError('MANUSCRIPT_INSPECTION_LIMIT', 'Finish or cancel another source preview.');
    if ((request.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase() !== 'application/octet-stream') throw new DomainError('MANUSCRIPT_FORMAT', 'Upload raw manuscript bytes.');
    if (typeof options.filename !== 'string' || !options.filename.trim() || options.filename.length > 240 || /[\u0000-\u001f\u007f\ud800-\udfff/\\]/u.test(options.filename)) throw new DomainError('MANUSCRIPT_FILENAME', 'Invalid source filename.');
    if (Number(request.headers['content-length']) > MAX_MANUSCRIPT_BYTES) throw new DomainError('MANUSCRIPT_TOO_LARGE', 'Source exceeds 16 MiB.');
    signal.throwIfAborted(); this.#pending.set(id, projectId);
    let path: string | undefined, file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      path = join(await this.#temporary(), `${id}.source`); file = await open(path, 'wx', 0o600); let size = 0;
      for await (const value of request) {
        signal.throwIfAborted(); const chunk = Buffer.from(value); size += chunk.length;
        if (size > MAX_MANUSCRIPT_BYTES) throw new DomainError('MANUSCRIPT_TOO_LARGE', 'Source exceeds 16 MiB.');
        for (let offset = 0; offset < chunk.length;) { const result = await file.write(chunk, offset, chunk.length - offset); if (!result.bytesWritten) throw Error('Incomplete source upload'); offset += result.bytesWritten; }
      }
      await file.close();
      const decoded = decodeManuscript(await readFile(path, { signal }), options.encoding);
      const sections = suggestSections(decoded.text, options.format, options.split);
      await nextTurn(); signal.throwIfAborted(); this.#open();
      if (this.#retired.has(this.#retiredKey(projectId, id))) throw new DomainError('MANUSCRIPT_INSPECTION_EXPIRED', 'This inspection was cancelled.');
      const warnings = ['仅规范化开头的编码标记和换行；正文、标题行和空白均保留。章节标题只作为目录元数据。'];
      if (options.encoding === 'gb18030') warnings.push('当前按 GB18030 解码。能够解码不等于编码判断准确，请核对正文预览。');
      if (options.format === 'md') warnings.push('按所选 ATX 标题层级拆分，忽略围栏代码中的标题。Markdown 内容作为原文保留，不执行 HTML 或获取链接资源。');
      if (sections.length === 1 && options.split !== 'single') warnings.push('没有识别到多个分章位置，当前保留为一章，可在预览中手动拆分。');
      if (sections.some(section => section.end - section.start > 40_000)) warnings.push('存在较长章节，预览按页读取。请在保存前检查是否需要拆分，以适应所选模型。');
      const preview = { filename: options.filename, format: options.format, encoding: options.encoding, rawBytes: decoded.bytes,
        rawHash: decoded.rawHash, textHash: decoded.textHash, codePoints: decoded.codePoints, hanCharacters: decoded.hanCharacters,
        sections, warnings, projectFingerprint: this.store.getRestoration(projectId).fingerprint };
      this.#tickets.set(id, { id, projectId, path, text: decoded.text, preview, createdAt: Date.now() });
      return { inspectionId: id, preview };
    } catch (error) { await file?.close().catch(() => {}); if (path) await rm(path, { force: true }); throw error; }
    finally { this.#pending.delete(id); }
  }
  async #ticket(projectId: string, id: string): Promise<Inspection> {
    this.#open(); await this.#expire();
    const ticket = this.#tickets.get(this.#id(id));
    if (!ticket || ticket.projectId !== projectId) throw new DomainError('MANUSCRIPT_INSPECTION_EXPIRED', 'Inspect this source again.');
    return ticket;
  }
  async page(projectId: string, id: string, offset: number, limit: number) { return textPage((await this.#ticket(projectId, id)).text, offset, limit); }
  async cancel(projectId: string, id: string): Promise<void> {
    this.store.getProject(projectId); id = this.#id(id);
    const ticket = this.#tickets.get(id);
    const pendingProject = this.#pending.get(id);
    if (ticket && ticket.projectId !== projectId || pendingProject !== undefined && pendingProject !== projectId) throw new DomainError('MANUSCRIPT_INSPECTION_EXPIRED', 'Unknown source preview.');
    this.#retired.set(this.#retiredKey(projectId, id), Date.now()); this.#tickets.delete(id); if (ticket) await rm(ticket.path, { force: true });
  }
  async confirm(projectId: string, id: string, sections: ManuscriptSection[]) {
    const ticket = await this.#ticket(projectId, id); this.#tickets.delete(ticket.id); this.#retired.set(this.#retiredKey(projectId, ticket.id), Date.now());
    try {
      const raw = await readFile(ticket.path);
      if (raw.length > MAX_MANUSCRIPT_BYTES || createHash('sha256').update(raw).digest('hex') !== ticket.preview.rawHash) throw new DomainError('MANUSCRIPT_SOURCE_CHANGED', 'Source bytes changed after inspection.');
      return this.store.createImportJob(projectId, { filename: ticket.preview.filename, format: ticket.preview.format, encoding: ticket.preview.encoding,
        rawBase64: raw.toString('base64'), sections, expectedProjectFingerprint: ticket.preview.projectFingerprint });
    } finally { await rm(ticket.path, { force: true }); }
  }
  async withExport<T>(projectId: string, format: ExportFormat, operation: (path: string, metadata: Awaited<ReturnType<typeof writeManuscriptExport>>, signal: AbortSignal) => Promise<T>, signal: AbortSignal, includeImages = false): Promise<T> {
    this.#open(); if (this.#exports.size >= 2) throw new DomainError('MANUSCRIPT_EXPORT_BUSY', 'Two exports are already in progress.');
    if (includeImages && format === 'txt') throw new DomainError('MANUSCRIPT_EXPORT_INVALID', 'Plain text cannot contain images.');
    const stop = new AbortController(), relay = () => stop.abort(signal.reason); signal.addEventListener('abort', relay, { once: true });
    if (signal.aborted) relay();
    let finish!: () => void;
    const active = { stop, done: new Promise<void>(resolve => { finish = resolve; }) }; this.#exports.add(active);
    let path: string | undefined;
    try {
      stop.signal.throwIfAborted();
      // Capture prose and adopted asset identities together. Later byte reads
      // use these exact IDs and hashes, never the latest adoption pointers.
      const illustrated = includeImages ? this.store.getIllustratedExportSnapshot(projectId) : null;
      const snapshot = illustrated?.manuscript ?? this.store.getAcceptedExportSnapshot(projectId);
      path = join(await this.#temporary(), `${randomUUID()}.${format}`);
      let metadata: Awaited<ReturnType<typeof writeManuscriptExport>>;
      if (illustrated) {
        const artwork: ManuscriptExportArtwork = { chapters: illustrated.illustrations.map(({ binding, view }) => {
          if (binding.target.kind !== 'chapter') throw new DomainError('MANUSCRIPT_EXPORT_INVALID', 'Invalid illustration target.');
          const { chapter, candidateId, textHash } = binding.target, outputId = binding.outputId;
          return { projectId, chapter, candidateId, textHash, outputId,
            png: { ...view, mimeType: 'image/png', load: signal => {
              signal?.throwIfAborted();
              const image = this.store.getImageOutputBytes(projectId, outputId, 'view');
              if (image.hash !== view.hash || image.mimeType !== 'image/png') throw new DomainError('MANUSCRIPT_EXPORT_INVALID', 'Illustration changed after capture.');
              return image.data;
            } } };
        }) };
        const cover = illustrated.cover;
        if (cover) {
          const compositionId = cover.id, { hash, bytes } = cover.manifest.view;
          artwork.cover = { png: { hash, bytes, mimeType: 'image/png', load: signal => {
            signal?.throwIfAborted();
            const image = this.store.getCoverCompositionBytes(projectId, compositionId);
            if (image.hash !== hash || image.mimeType !== 'image/png') throw new DomainError('MANUSCRIPT_EXPORT_INVALID', 'Cover changed after capture.');
            return image.data;
          } } };
          artwork.author = cover.manifest.recipe.author;
        }
        metadata = await writeIllustratedManuscriptExport(snapshot, artwork, format === 'md' ? 'md-zip' : 'epub', path, stop.signal);
      } else metadata = await writeManuscriptExport(snapshot, format, path, stop.signal);
      return await operation(path, metadata, stop.signal);
    } finally {
      signal.removeEventListener('abort', relay);
      try { if (path) await rm(path, { force: true }); } finally { this.#exports.delete(active); finish(); }
    }
  }
  async close(): Promise<void> {
    this.#closed = true; clearInterval(this.#timer);
    for (const active of this.#exports) active.stop.abort(); await Promise.all([...this.#exports].map(active => active.done));
    const tickets = [...this.#tickets.values()]; this.#tickets.clear(); this.#retired.clear();
    await Promise.all(tickets.map(ticket => rm(ticket.path, { force: true })));
    if (this.#directory) await rmdir(await this.#directory).catch(() => {});
  }
}
