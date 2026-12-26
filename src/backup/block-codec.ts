import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { constants, createGunzip, gzipSync } from 'node:zlib';
import { DomainError } from '../core/domain.js';
import { BACKUP_FILE_LIMITS } from './file-codec.js';
import type { BackupCodecOptions, BackupFileHeader, BackupFileLimits, BackupFileRow } from './file-codec.js';
import { captureOwnedBackupFile, type OwnedBackupFile } from './owned-file.js';
import { isBackupFileSchema } from './format-version.js';

/** Per-record transport used by current file exports; legacy codecs stay strict. */
export const BACKUP_BLOCK_FORMAT = 'novelcreater-project-v3' as const;
export const BACKUP_BLOCK_MAGIC = 'NCBK3\r\n\x1a';
export const BACKUP_BLOCK_PROFILE = `gzip-record-v1/level6/window15/mem8/default/zlib-${process.versions.zlib}`;
const MAGIC = Buffer.from(BACKUP_BLOCK_MAGIC, 'ascii');
const PREFIX_BYTES = 8;
const GZIP_OPTIONS = { level: 6, windowBits: 15 as const, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

export interface BackupBlockHeader extends Omit<BackupFileHeader, 'format'> { format: typeof BACKUP_BLOCK_FORMAT }
export interface BackupBlockFooter { type: 'footer'; rows: number; bytes: number; tableCounts: Record<string, number>; sha256: string }
export type BackupBlockRecord = BackupBlockHeader | BackupFileRow | BackupBlockFooter;
export interface BackupBlockCost {
  /** Both uint32 lengths plus the gzip member, excluding the once-per-file magic. */
  frameBytes: number;
  gzipBytes: number;
  /** UTF-8 JSON plus its terminating LF. */
  logicalBytes: number;
}
export interface BackupBlockReceipt {
  header: BackupBlockHeader; logicalBytes: number; rows: number; counts: Record<string, number>; contentHash: string;
  /** Entire physical file including magic, all frame prefixes and the footer. */
  bytes: number; hash: string;
}
export interface BackupBlockDecodeOptions extends BackupCodecOptions {
  /** Provisional callbacks: publish staged data only after successful EOF validation. */
  onHeader?: (header: BackupBlockHeader) => void;
  onRow?: (table: string, row: BackupFileRow['row']) => void;
}
export interface BackupBlockWriter {
  readonly ownedFile: OwnedBackupFile;
  write(table: string, row: BackupFileRow['row']): void;
  finish(): BackupBlockReceipt;
  abort(): void;
}

function invalid(): never { throw new DomainError('INVALID_BACKUP', 'Backup blocks are invalid or incomplete.'); }
function tooLarge(): never { throw new DomainError('BACKUP_TOO_LARGE', 'Backup blocks exceed a processing limit.'); }
function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DomainError('BACKUP_CANCELLED', 'Backup block processing was cancelled.');
}
function errorFor(error: unknown, signal?: AbortSignal): Error {
  if (signal?.aborted) return new DomainError('BACKUP_CANCELLED', 'Backup block processing was cancelled.');
  if (error instanceof DomainError) return error;
  const code = (error as { code?: string } | null)?.code;
  if (code === 'EEXIST') return new DomainError('BACKUP_FILE_EXISTS', 'Backup destination already exists.');
  if (code?.startsWith('Z_') || code === 'ERR_TRAILING_JUNK_AFTER_STREAM_END') return new DomainError('INVALID_BACKUP', 'Backup compression frame is invalid.');
  return new DomainError('BACKUP_IO_ERROR', 'Backup blocks could not be processed.');
}
function limitsFor(options: BackupCodecOptions): BackupFileLimits {
  const result = { ...BACKUP_FILE_LIMITS };
  for (const [key, value] of Object.entries(options.limits ?? {})) {
    if (!Object.hasOwn(result, key) || !Number.isSafeInteger(value) || value <= 0 || value > result[key as keyof BackupFileLimits]) invalid();
    result[key as keyof BackupFileLimits] = value;
  }
  return result;
}
function object(value: unknown): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) invalid();
}
function exact(value: Record<string, unknown>, keys: string[]): void {
  if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) invalid();
}
const integer = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
const tableName = (value: unknown): value is string => typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/u.test(value);
function validateRecord(value: unknown, limits: BackupFileLimits): asserts value is BackupBlockRecord {
  object(value);
  if (value.type === 'header') {
    exact(value, ['type', 'format', 'schema', 'backupId', 'createdAt', 'projectId', 'archived', 'tables']);
    if (value.format !== BACKUP_BLOCK_FORMAT || !isBackupFileSchema(value.schema)
      || typeof value.backupId !== 'string' || !value.backupId || value.backupId.length > 256
      || typeof value.projectId !== 'string' || !value.projectId || value.projectId.length > 256
      || !integer(value.createdAt) || typeof value.archived !== 'boolean' || !Array.isArray(value.tables)) invalid();
    if (value.tables.length > limits.tables) tooLarge();
    if (!value.tables.length || value.tables.some(table => !tableName(table)) || new Set(value.tables).size !== value.tables.length) invalid();
  } else if (value.type === 'row') {
    exact(value, ['type', 'table', 'row']);
    if (!tableName(value.table)) invalid();
    object(value.row);
    for (const item of Object.values(value.row)) if (item !== null && typeof item !== 'string' && !(typeof item === 'number' && Number.isFinite(item))) invalid();
  } else if (value.type === 'footer') {
    exact(value, ['type', 'rows', 'bytes', 'tableCounts', 'sha256']); object(value.tableCounts);
    if (!integer(value.rows) || !integer(value.bytes) || typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(value.sha256)
      || Object.entries(value.tableCounts).some(([table, count]) => !tableName(table) || !integer(count))) invalid();
    if (Object.keys(value.tableCounts).length > limits.tables || value.rows > limits.totalRows
      || Object.values(value.tableCounts).some(count => Number(count) > limits.tableRows)) tooLarge();
  } else invalid();
}
function recordLine(record: BackupBlockRecord, limits: BackupFileLimits): Buffer {
  validateRecord(record, limits);
  const raw = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8');
  if (raw.length > limits.recordBytes || raw.length > limits.expandedBytes) tooLarge();
  return raw;
}
function encodeLine(raw: Buffer, limits: BackupFileLimits): BackupBlockCost & { frame: Buffer } {
  const compressed = gzipSync(raw, GZIP_OPTIONS);
  if (compressed.length + PREFIX_BYTES > limits.compressedBytes) tooLarge();
  const frame = Buffer.allocUnsafe(PREFIX_BYTES + compressed.length);
  frame.writeUInt32LE(compressed.length, 0); frame.writeUInt32LE(raw.length, 4); compressed.copy(frame, PREFIX_BYTES);
  return { frame, frameBytes: frame.length, gzipBytes: compressed.length, logicalBytes: raw.length };
}
/** Uses the same byte encoder as the writer. This performs actual compression,
 * not a guessed ratio; callers may cache only under the complete encoding profile. */
export function encodeBackupBlockRecord(record: BackupBlockRecord, options: BackupCodecOptions = {}): BackupBlockCost & { frame: Buffer } {
  cancelled(options.signal); const limits = limitsFor(options);
  const result = encodeLine(recordLine(record, limits), limits); cancelled(options.signal); return result;
}
export function measureBackupBlockRecord(record: BackupBlockRecord, options: BackupCodecOptions = {}): BackupBlockCost {
  const { frame: _frame, ...cost } = encodeBackupBlockRecord(record, options); return cost;
}

/** Shared record semantics for the writer and the decoder, independent of frame sizes. */
class RecordSequence {
  private readonly digest = createHash('sha256');
  private first?: BackupBlockHeader;
  private counts: Record<string, number> = Object.create(null) as Record<string, number>;
  private position = -1;
  private rows = 0;
  private prefixBytes = 0;
  private logicalBytes = 0;
  private contentHash?: string;
  constructor(private readonly limits: BackupFileLimits, private readonly options: BackupBlockDecodeOptions = {}) {}
  get complete(): boolean { return this.contentHash !== undefined; }
  accept(record: BackupBlockRecord, raw: Buffer): void {
    cancelled(this.options.signal); validateRecord(record, this.limits);
    if (this.contentHash !== undefined) invalid();
    if (raw.length > this.limits.recordBytes || this.logicalBytes + raw.length > this.limits.expandedBytes) tooLarge();
    this.logicalBytes += raw.length;
    if (!this.first) {
      if (record.type !== 'header') invalid();
      this.first = structuredClone(record); for (const table of record.tables) this.counts[table] = 0;
      this.options.onHeader?.(structuredClone(record));
    } else if (record.type === 'row') {
      if (!Object.hasOwn(this.counts, record.table)) invalid();
      const position = this.first.tables.indexOf(record.table);
      if (position < this.position) invalid(); this.position = position;
      if (this.rows + 1 > this.limits.totalRows || this.counts[record.table]! + 1 > this.limits.tableRows) tooLarge();
      this.rows++; this.counts[record.table]!++;
      this.options.onRow?.(record.table, record.row);
    } else if (record.type === 'footer') {
      if (record.rows !== this.rows || record.bytes !== this.prefixBytes
        || Object.keys(record.tableCounts).length !== Object.keys(this.counts).length
        || Object.entries(this.counts).some(([table, count]) => !Object.hasOwn(record.tableCounts, table) || record.tableCounts[table] !== count)) invalid();
      const hash = this.digest.digest('hex'); if (record.sha256 !== hash) invalid(); this.contentHash = hash; return;
    } else invalid();
    this.prefixBytes += raw.length; this.digest.update(raw);
  }
  footer(): BackupBlockFooter {
    if (!this.first || this.contentHash !== undefined) invalid();
    return { type: 'footer', rows: this.rows, bytes: this.prefixBytes, tableCounts: { ...this.counts }, sha256: this.digest.copy().digest('hex') };
  }
  finish(): Omit<BackupBlockReceipt, 'bytes' | 'hash'> {
    cancelled(this.options.signal); if (!this.first || this.contentHash === undefined) invalid();
    return { header: structuredClone(this.first), logicalBytes: this.logicalBytes, rows: this.rows, counts: { ...this.counts }, contentHash: this.contentHash };
  }
}

/** Synchronous per-record writer for an existing consistent read transaction.
 * Memory is bounded by one record; compression must not encompass the whole book. */
export function createBackupBlockWriter(path: string, header: BackupBlockHeader, options: BackupCodecOptions = {}): BackupBlockWriter {
  const limits = limitsFor(options); cancelled(options.signal); validateRecord(header, limits);
  if (header.type !== 'header') invalid();
  let fd: number;
  try { fd = openSync(path, 'wx', 0o600); } catch (error) { throw errorFor(error, options.signal); }
  let ownedFile: OwnedBackupFile;
  try { ownedFile = captureOwnedBackupFile(path, fd, options.onOwnedFile); }
  catch (error) { try { closeSync(fd); } catch { /* Preserve the initiating error. */ } throw errorFor(error, options.signal); }
  const sequence = new RecordSequence(limits, options), digest = createHash('sha256');
  let bytes = 0, closed = false, aborted = false, finished: BackupBlockReceipt | undefined;
  function abort(): void {
    if (finished || aborted) return; aborted = true; let failure: unknown;
    if (!closed) { try { closeSync(fd); } catch (error) { failure = error; } finally { closed = true; } }
    try { ownedFile.remove(); } catch (error) { failure ??= error; }
    if (failure) throw errorFor(failure, options.signal);
  }
  function guarded<T>(action: () => T): T {
    try { cancelled(options.signal); if (closed) invalid(); return action(); }
    catch (error) { try { abort(); } catch { /* Preserve the initiating error. */ } throw errorFor(error, options.signal); }
  }
  function write(raw: Buffer): void {
    if (bytes + raw.length > limits.compressedBytes) tooLarge();
    for (let offset = 0; offset < raw.length;) {
      cancelled(options.signal); const n = writeSync(fd, raw, offset, Math.min(64 * 1024, raw.length - offset));
      if (n <= 0) throw new DomainError('BACKUP_IO_ERROR', 'Backup frame could not be written.'); offset += n;
    }
    bytes += raw.length; digest.update(raw);
  }
  function record(value: BackupBlockRecord): void {
    const raw = recordLine(value, limits); sequence.accept(value, raw); const encoded = encodeLine(raw, limits); write(encoded.frame);
  }
  guarded(() => { write(MAGIC); record(structuredClone(header)); });
  return {
    ownedFile,
    write(table, row) { guarded(() => record({ type: 'row', table, row })); },
    finish() {
      if (finished) { ownedFile.assertCurrent(); return structuredClone(finished); }
      return guarded(() => {
        ownedFile.assertCurrent(fd);
        record(sequence.footer()); const result = { ...sequence.finish(), bytes, hash: digest.digest('hex') };
        fsyncSync(fd); closeSync(fd); closed = true; ownedFile.assertCurrent(); finished = result; return structuredClone(result);
      });
    },
    abort,
  };
}

/** Reads exactly a frame's compressed body without allocating its claimed size. */
async function decodeFrame(handle: FileHandle, gzipBytes: number, logicalBytes: number, digest: ReturnType<typeof createHash>, signal?: AbortSignal): Promise<Buffer> {
  const parts: Buffer[] = []; let expanded = 0;
  async function* compressed(): AsyncGenerator<Buffer> {
    let remaining = gzipBytes;
    while (remaining) {
      cancelled(signal); const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
      const result = await handle.read(chunk, 0, chunk.length, null); if (!result.bytesRead) invalid();
      const bytes = chunk.subarray(0, result.bytesRead); remaining -= bytes.length; digest.update(bytes); yield bytes;
    }
  }
  const sink = new Writable({ write(chunk: Buffer, _encoding, callback) {
    try {
      cancelled(signal); expanded += chunk.length;
      if (expanded > logicalBytes) invalid(); parts.push(chunk); callback();
    } catch (error) { callback(error as Error); }
  } });
  // Keep the v2 rejection policy inside EACH frame: concatenated members, junk
  // and zero padding never become legitimate framing merely by claiming a length.
  await pipeline(compressed(), createGunzip({ rejectGarbageAfterEnd: true }), sink, { signal });
  cancelled(signal); if (expanded !== logicalBytes) invalid();
  return Buffer.concat(parts, expanded);
}

/** A supplied handle is borrowed at position zero; the caller closes it. */
export async function decodeBackupBlockFile(path: string | FileHandle, options: BackupBlockDecodeOptions = {}): Promise<BackupBlockReceipt> {
  const limits = limitsFor(options); let source: FileHandle | undefined;
  try {
    cancelled(options.signal); options.sourceOwnedFile?.assertCurrent(); source = typeof path === 'string' ? await open(path, 'r') : path; options.sourceOwnedFile?.assertCurrent(source.fd); const stat = await source.stat();
    if (!stat.isFile()) invalid(); if (stat.size > limits.compressedBytes) tooLarge();
    const digest = createHash('sha256'), sequence = new RecordSequence(limits, options);
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }); let bytes = 0, logicalBytes = 0;
    async function readExactly(length: number, allowEof = false): Promise<Buffer | undefined> {
      const buffer = Buffer.allocUnsafe(length); let read = 0;
      while (read < length) {
        cancelled(options.signal); const next = await source!.read(buffer, read, length - read, null);
        if (!next.bytesRead) { if (allowEof && read === 0) return; invalid(); } read += next.bytesRead;
      }
      return buffer;
    }
    const magic = (await readExactly(MAGIC.length))!; if (!magic.equals(MAGIC)) invalid(); digest.update(magic); bytes += magic.length;
    for (;;) {
      const prefix = await readExactly(PREFIX_BYTES, true); if (!prefix) break;
      if (sequence.complete) invalid();
      const gzipBytes = prefix.readUInt32LE(0), expanded = prefix.readUInt32LE(4);
      if (!gzipBytes || !expanded) invalid();
      if (expanded > limits.recordBytes || logicalBytes + expanded > limits.expandedBytes || bytes + PREFIX_BYTES + gzipBytes > limits.compressedBytes) tooLarge();
      // Truncation is rejected before starting a decompressor for this frame.
      if (bytes + PREFIX_BYTES + gzipBytes > stat.size) invalid(); digest.update(prefix);
      const raw = await decodeFrame(source, gzipBytes, expanded, digest, options.signal);
      bytes += PREFIX_BYTES + gzipBytes; logicalBytes += expanded;
      if (raw[raw.length - 1] !== 10 || raw.indexOf(10) !== raw.length - 1) invalid();
      let record: unknown;
      try { record = JSON.parse(decoder.decode(raw.subarray(0, -1))); } catch { invalid(); }
      validateRecord(record, limits); sequence.accept(record, raw);
    }
    cancelled(options.signal); options.sourceOwnedFile?.assertCurrent(source.fd); if (bytes !== stat.size) invalid();
    return { ...sequence.finish(), bytes, hash: digest.digest('hex') };
  } catch (error) { throw errorFor(error, options.signal); }
  finally { if (typeof path === 'string') await source?.close().catch(() => undefined); }
}

/** Publish a completed host-owned spool without recompressing its records.
 * The receipt comes from the writer; the copy rechecks exact bytes/hash and both
 * creation identities. This is not an archive validation shortcut for imports. */
export async function publishBackupBlockFile(sourcePath: string, destination: string, receipt: BackupBlockReceipt,
  options: BackupCodecOptions & { sourceOwnedFile: OwnedBackupFile }): Promise<OwnedBackupFile> {
  const limits = limitsFor(options); let source: FileHandle | undefined, output: FileHandle | undefined, ownedFile: OwnedBackupFile | undefined;
  try {
    cancelled(options.signal);
    if (!integer(receipt.bytes) || receipt.bytes > limits.compressedBytes || !/^[a-f0-9]{64}$/u.test(receipt.hash)) invalid();
    options.sourceOwnedFile.assertCurrent(); source = await open(sourcePath, 'r'); options.sourceOwnedFile.assertCurrent(source.fd);
    const stat = await source.stat(); if (!stat.isFile() || stat.size !== receipt.bytes) invalid();
    cancelled(options.signal); output = await open(destination, 'wx', 0o600);
    ownedFile = captureOwnedBackupFile(destination, output.fd, options.onOwnedFile); ownedFile.assertCurrent(output.fd);
    const digest = createHash('sha256'), buffer = Buffer.allocUnsafe(64 * 1024); let bytes = 0;
    for (;;) {
      cancelled(options.signal); const { bytesRead } = await source.read(buffer, 0, buffer.length, null); if (!bytesRead) break;
      bytes += bytesRead; if (bytes > receipt.bytes || bytes > limits.compressedBytes) tooLarge(); digest.update(buffer.subarray(0, bytesRead));
      for (let offset = 0; offset < bytesRead;) {
        cancelled(options.signal); const result = await output.write(buffer, offset, bytesRead - offset);
        if (!result.bytesWritten) throw new DomainError('BACKUP_IO_ERROR', 'Backup file could not be written.'); offset += result.bytesWritten;
      }
    }
    if (bytes !== receipt.bytes || digest.digest('hex') !== receipt.hash) invalid();
    options.sourceOwnedFile.assertCurrent(source.fd); ownedFile.assertCurrent(output.fd); await output.sync();
    await output.close(); output = undefined; await source.close(); source = undefined;
    cancelled(options.signal); options.sourceOwnedFile.assertCurrent(); ownedFile.assertCurrent(); return ownedFile;
  } catch (error) {
    await output?.close().catch(() => undefined); try { ownedFile?.remove(); } catch { /* Preserve publication failure. */ }
    throw errorFor(error, options.signal);
  } finally { await source?.close().catch(() => undefined); }
}
