import type { IncomingMessage } from 'node:http';
import { mkdtemp, open, rm, rmdir } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { DomainError } from '../core/domain.js';
import type { MaterialEncoding, MaterialFormat, MaterialVersion, SaveMaterialInput } from '../materials/types.js';
import { MATERIAL_ENCODINGS, MATERIAL_FORMATS, MATERIAL_LIMITS } from '../materials/types.js';
import { countCodePoints, decodeMaterial, materialHash, materialSlice } from '../materials/parser.js';
import { materialExact, materialInteger, materialString, validateMaterialInput } from '../materials/domain.js';
import { prepareDocumentMaterial, preparedDocumentPreview, preparedDocumentPage, type PreparedDocumentMaterial } from '../materials/document-admission.js';
import { prepareImageMaterial, preparedImagePreview, preparedImageBytes, type PreparedImageMaterial } from '../materials/image-admission.js';
import { isImageFormat, imageMaterialExtraction } from '../materials/image-material.js';

const TTL = 10 * 60_000, TOMBSTONES = 4096;
export interface MaterialUploadOptions { filename: string; format: MaterialFormat; encoding: MaterialEncoding }
export type ConfirmMaterialInput = Pick<SaveMaterialInput, 'title' | 'sourceNote' | 'purpose' | 'selected' | 'hidden' | 'materialId' | 'expected' | 'acceptedTextOnly' | 'imageReference'>;
export interface MaterialInspection {
  filename: string; format: MaterialFormat; encoding: MaterialEncoding; rawBytes: number; rawHash: string;
  extraction: MaterialVersion['extraction']; generation: number; warnings: string[];
}
interface Store {
  getProject(projectId: string): unknown; getProjectArchiveState(projectId: string): { archived: boolean };
  getRestorationState(projectId: string): { generation: number };
  saveMaterial(projectId: string, input: SaveMaterialInput): MaterialVersion;
  savePreparedMaterial(projectId: string, input: SaveMaterialInput, prepared: PreparedDocumentMaterial): MaterialVersion;
  savePreparedImageMaterial(projectId: string, input: SaveMaterialInput, prepared: PreparedImageMaterial): MaterialVersion;
}
interface Ticket { id: string; projectId: string; path: string; text: string | null; prepared?: PreparedDocumentMaterial; preparedImage?: PreparedImageMaterial; preview: MaterialInspection; createdAt: number }
interface Active { projectId: string; stop: AbortController; done: Promise<void>; finish(): void }

/** Bounded private upload previews. Confirmation saves material only, never a prose import job. */
export class MaterialManager {
  readonly #tickets = new Map<string, Ticket>();
  readonly #retired = new Map<string, number>();
  readonly #active = new Map<string, Active>();
  readonly #owned = new Set<string>();
  readonly #cleanup = new Set<Promise<void>>();
  readonly #timer: ReturnType<typeof setInterval>;
  #directory: Promise<string> | undefined;
  #cancelBarrierUntil = 0;
  #closed = false;
  #closing: Promise<void> | undefined;
  constructor(readonly store: Store, private readonly now: () => number = Date.now) {
    this.#timer = setInterval(() => { void this.#expire().catch(() => {}); }, 60_000); this.#timer.unref();
  }
  #id(value: unknown): string {
    if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value)) throw new DomainError('MATERIAL_INSPECTION_INVALID', 'A UUID inspection ID is required.');
    return value.toLowerCase();
  }
  #open(): void { if (this.#closed) throw new DomainError('APP_CLOSING', 'Application is closing.'); }
  #temporary(): Promise<string> { return this.#directory ??= mkdtemp(join(tmpdir(), 'novelcreater-materials-')); }
  #retire(projectId: string, id: string): void {
    const key = `${projectId}:${id}`, now = this.now();
    for (const [item, until] of this.#retired) if (until <= now) this.#retired.delete(item);
    if (this.#retired.has(key) || this.#retired.size < TOMBSTONES) this.#retired.set(key, now + TTL);
    else this.#cancelBarrierUntil = Math.max(this.#cancelBarrierUntil, now + TTL);
  }
  #activeOperation(id: string, projectId: string): Active {
    let finish!: () => void;
    const active = { projectId, stop: new AbortController(), done: new Promise<void>(resolve => { finish = resolve; }), finish: () => finish() };
    this.#active.set(id, active); return active;
  }
  async #remove(path: string): Promise<void> {
    const cleanup = rm(path, { force: true, maxRetries: 3, retryDelay: 25 }).then(() => { this.#owned.delete(path); });
    this.#cleanup.add(cleanup); try { await cleanup; } finally { this.#cleanup.delete(cleanup); }
  }
  async #expire(): Promise<void> {
    const now = this.now();
    for (const [key, until] of this.#retired) if (until <= now) this.#retired.delete(key);
    const expired = [...this.#tickets.values()].filter(v => now - v.createdAt >= TTL);
    for (const ticket of expired) { this.#tickets.delete(ticket.id); this.#retire(ticket.projectId, ticket.id); }
    await Promise.all(expired.map(ticket => this.#remove(ticket.path)));
  }
  async #bytes(path: string, signal?: AbortSignal): Promise<Buffer> {
    const file = await open(path, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MATERIAL_LIMITS.fileBytes) throw new DomainError('MATERIAL_TOO_LARGE', 'Source exceeds 16 MiB.');
      const chunks: Buffer[] = []; let total = 0;
      for (;;) {
        signal?.throwIfAborted(); const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, MATERIAL_LIMITS.fileBytes - total + 1));
        const result = await file.read(chunk, 0, chunk.length, null); if (!result.bytesRead) break;
        total += result.bytesRead; if (total > MATERIAL_LIMITS.fileBytes) throw new DomainError('MATERIAL_TOO_LARGE', 'Source exceeds 16 MiB.');
        chunks.push(chunk.subarray(0, result.bytesRead));
      }
      return Buffer.concat(chunks, total);
    } finally { await file.close(); }
  }
  async inspect(projectId: string, request: IncomingMessage, options: MaterialUploadOptions, signal: AbortSignal): Promise<{ inspectionId: string; preview: MaterialInspection }> {
    this.#open(); this.store.getProject(projectId);
    if (this.store.getProjectArchiveState(projectId).archived) throw new DomainError('PROJECT_ARCHIVED', 'Unarchive before adding materials.');
    materialExact(options, ['filename', 'format', 'encoding']);
    if (!materialString(options.filename, 240) || /[/\\\r\n\t]/u.test(options.filename) || !MATERIAL_FORMATS.includes(options.format as never) || !MATERIAL_ENCODINGS.includes(options.encoding as never)
      || ((['docx', 'pdf'].includes(options.format) || isImageFormat(options.format)) !== (options.encoding === 'binary'))) throw new DomainError('INVALID_MATERIAL', 'Choose a supported format and matching encoding.');
    const id = this.#id(request.headers['x-novel-inspection']); await this.#expire(); this.#open();
    if (this.#cancelBarrierUntil > this.now() || this.#retired.has(`${projectId}:${id}`)) throw new DomainError('MATERIAL_INSPECTION_EXPIRED', 'This inspection is no longer available.');
    if (this.#tickets.has(id) || this.#active.has(id)) throw new DomainError('MATERIAL_INSPECTION_CONFLICT', 'Inspection ID is in use.');
    if (this.#tickets.size + this.#active.size >= 2) throw new DomainError('MATERIAL_INSPECTION_LIMIT', 'Finish or cancel another material preview.');
    const type = request.headers['content-type']; if (typeof type !== 'string' || type.split(';')[0]?.trim().toLowerCase() !== 'application/octet-stream') throw new DomainError('INVALID_MATERIAL', 'Upload raw material bytes.');
    const length = request.headers['content-length'];
    if (length !== undefined && (typeof length !== 'string' || !/^\d+$/u.test(length) || !Number.isSafeInteger(Number(length)))) throw new DomainError('INVALID_MATERIAL', 'Invalid upload length.');
    if (Number(length) > MATERIAL_LIMITS.fileBytes) throw new DomainError('MATERIAL_TOO_LARGE', 'Source exceeds 16 MiB.');
    signal.throwIfAborted(); const generation = this.store.getRestorationState(projectId).generation, active = this.#activeOperation(id, projectId);
    const abort = () => active.stop.abort(signal.reason), stopRequest = () => request.destroy();
    signal.addEventListener('abort', abort, { once: true }); active.stop.signal.addEventListener('abort', stopRequest, { once: true });
    let path: string | undefined, file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      path = join(await this.#temporary(), `${id}.source`); active.stop.signal.throwIfAborted(); file = await open(path, 'wx', 0o600); this.#owned.add(path); let size = 0;
      for await (const value of request) {
        active.stop.signal.throwIfAborted(); const chunk = Buffer.from(value); size += chunk.length;
        if (size > MATERIAL_LIMITS.fileBytes) throw new DomainError('MATERIAL_TOO_LARGE', 'Source exceeds 16 MiB.');
        for (let offset = 0; offset < chunk.length;) { const wrote = await file.write(chunk, offset, chunk.length - offset); if (!wrote.bytesWritten) throw Error('Incomplete material upload'); offset += wrote.bytesWritten; }
      }
      await file.close(); file = undefined;
      if (length !== undefined && size !== Number(length)) throw new DomainError('MATERIAL_UPLOAD_INCOMPLETE', 'Source upload is incomplete.');
      const raw = await this.#bytes(path, active.stop.signal);
      const prepared = options.format === 'docx' || options.format === 'pdf' ? await prepareDocumentMaterial(projectId, generation, raw, options.format, { signal: active.stop.signal }) : undefined;
      const preparedImage = isImageFormat(options.format) ? await prepareImageMaterial(projectId, generation, raw, options.format, { signal: active.stop.signal }) : undefined;
      const parsed = preparedImage ? { extraction: imageMaterialExtraction(preparedImagePreview(preparedImage).artifact), text: null }
        : prepared ? { extraction: preparedDocumentPreview(prepared).extraction, text: null } : decodeMaterial(raw, options.encoding);
      await nextTurn(); active.stop.signal.throwIfAborted(); this.#open();
      if (this.#retired.has(`${projectId}:${id}`)) throw new DomainError('MATERIAL_INSPECTION_EXPIRED', 'This inspection was cancelled.');
      if (this.store.getRestorationState(projectId).generation !== generation) throw new DomainError('MATERIAL_INSPECTION_CHANGED', 'The novel was restored during upload.');
      const warnings = preparedImage ? [parsed.extraction.status === 'prepared'
        ? '图片原件与整理后的预览分开保存；预览已校正方向、按需缩小并去除附带信息。保存不代表 Agent 已读图或采用。'
        : '图片未得到可用预览。保存原件不代表 Agent 已读图或采用。']
        : prepared ? ['仅提取文档文字，未读取图片、批注等内容；排版与阅读顺序可能变化。确认接受这一范围后才可选入开书。'] : ['材料不会自动成为正式正文或正史；仅规范化开头编码标记与换行。'];
      if (options.encoding === 'gb18030') warnings.push('能够按 GB18030 解码不等于编码判断准确，请核对预览。');
      if (parsed.extraction.status === 'failed') warnings.push(preparedImage ? '无法准备图片预览；可保存原件，但不会选入开书。' : '文字提取失败；可保存原件，但不会选入开书。');
      if (parsed.extraction.status === 'unprocessed') warnings.push('解析未完成；可保存原件，稍后重新上传重试。此结果不代表文档没有文字。');
      const preview: MaterialInspection = { ...options, rawBytes: raw.length, rawHash: materialHash(raw), extraction: parsed.extraction, generation, warnings };
      this.#tickets.set(id, { id, projectId, path, text: parsed.text, ...(prepared ? { prepared } : {}), ...(preparedImage ? { preparedImage } : {}), preview, createdAt: this.now() });
      return { inspectionId: id, preview };
    } catch (error) {
      await file?.close().catch(() => {}); if (path && this.#owned.has(path)) await this.#remove(path).catch(() => {}); throw error;
    } finally { signal.removeEventListener('abort', abort); active.stop.signal.removeEventListener('abort', stopRequest); this.#active.delete(id); active.finish(); }
  }
  async #ticket(projectId: string, id: string): Promise<Ticket> {
    this.#open(); await this.#expire(); this.#open();
    const value = this.#tickets.get(this.#id(id)); if (!value || value.projectId !== projectId) throw new DomainError('MATERIAL_INSPECTION_EXPIRED', 'Inspect this material again.');
    if (this.store.getRestorationState(projectId).generation !== value.preview.generation) throw new DomainError('MATERIAL_INSPECTION_CHANGED', 'The novel was restored after preview.');
    return value;
  }
  async page(projectId: string, id: string, offset: number, limit: number = MATERIAL_LIMITS.textCodePoints) {
    const ticket = await this.#ticket(projectId, id);
    if (ticket.preparedImage) throw new DomainError('MATERIAL_NOT_TEXT', 'Image material is not text.');
    if (ticket.prepared) return preparedDocumentPage(ticket.prepared, offset, limit);
    if (ticket.text === null) throw new DomainError('MATERIAL_EXTRACTION_FAILED', 'Text extraction failed.');
    if (!materialInteger(offset) || !materialInteger(limit, 1, MATERIAL_LIMITS.textCodePoints)) throw new DomainError('MATERIAL_RANGE', 'Invalid text range.');
    const total = countCodePoints(ticket.text), end = Math.min(total, offset + limit);
    if (offset > total) throw new DomainError('MATERIAL_RANGE', 'Invalid text range.');
    return { offset, text: materialSlice(ticket.text, offset, end), length: end - offset, total, nextOffset: end < total ? end : null };
  }
  async image(projectId: string, id: string): Promise<Uint8Array> {
    const ticket = await this.#ticket(projectId, id);
    if (!ticket.preparedImage) throw new DomainError('MATERIAL_NOT_IMAGE', 'This material is not an image.');
    return preparedImageBytes(ticket.preparedImage);
  }
  async cancel(projectId: string, rawId: string): Promise<void> {
    this.store.getProject(projectId); const id = this.#id(rawId), ticket = this.#tickets.get(id), active = this.#active.get(id);
    if (ticket && ticket.projectId !== projectId || active && active.projectId !== projectId) throw new DomainError('MATERIAL_INSPECTION_EXPIRED', 'Unknown material preview.');
    this.#retire(projectId, id); this.#tickets.delete(id); active?.stop.abort(); if (ticket) await this.#remove(ticket.path);
  }
  async confirm(projectId: string, id: string, input: ConfirmMaterialInput): Promise<MaterialVersion> {
    materialExact(input, ['title', 'sourceNote', 'purpose', 'selected', 'hidden'], ['materialId', 'expected', 'acceptedTextOnly', 'imageReference']);
    const ticket = await this.#ticket(projectId, id);
    // No await between consumption and admission: two confirmations cannot save twice.
    if (!this.#tickets.delete(ticket.id)) throw new DomainError('MATERIAL_INSPECTION_EXPIRED', 'This preview was already consumed.');
    this.#retire(projectId, ticket.id); const active = this.#activeOperation(ticket.id, projectId);
    let committed = false, failed = false;
    try {
      const raw = await this.#bytes(ticket.path, active.stop.signal); active.stop.signal.throwIfAborted(); this.#open();
      if (materialHash(raw) !== ticket.preview.rawHash) throw new DomainError('MATERIAL_SOURCE_CHANGED', 'Source bytes changed after preview.');
      if (this.store.getRestorationState(projectId).generation !== ticket.preview.generation) throw new DomainError('MATERIAL_INSPECTION_CHANGED', 'The novel was restored after preview.');
      const options: SaveMaterialInput = { ...input, filename: ticket.preview.filename, format: ticket.preview.format, encoding: ticket.preview.encoding,
        rawBase64: raw.toString('base64'), selected: ['ready', 'prepared'].includes(ticket.preview.extraction.status) && input.selected };
      validateMaterialInput(options);
      // Document parsing finishes before the writer transaction; only the private admission crosses it.
      const result = ticket.preparedImage ? this.store.savePreparedImageMaterial(projectId, options, ticket.preparedImage)
        : ticket.prepared ? this.store.savePreparedMaterial(projectId, options, ticket.prepared) : this.store.saveMaterial(projectId, options); committed = true; return result;
    } catch (error) { failed = true; throw error;
    } finally {
      try { await this.#remove(ticket.path); }
      catch (error) {
        if (!failed) { if (committed) throw new DomainError('MATERIAL_OUTCOME_UNKNOWN', 'Material was saved but temporary cleanup failed; inspect the material list before retrying.'); throw error; }
      } finally { this.#active.delete(ticket.id); active.finish(); }
    }
  }
  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closed = true; clearInterval(this.#timer);
    this.#closing = (async () => {
      for (const active of this.#active.values()) active.stop.abort();
      await Promise.all([...this.#active.values()].map(v => v.done));
      this.#tickets.clear(); this.#retired.clear();
      await Promise.allSettled([...this.#cleanup]);
      const results = await Promise.allSettled([...this.#owned].map(path => this.#remove(path)));
      if (this.#directory) await rmdir(await this.#directory);
      const failure = results.find(v => v.status === 'rejected'); if (failure?.status === 'rejected') throw failure.reason;
    })(); return this.#closing;
  }
}
