import { createHash } from 'node:crypto';
import { closeSync, fsyncSync, openSync, writeSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import { DomainError } from '../core/domain.js';
import { captureOwnedBackupFile, type OwnedBackupFile } from './owned-file.js';
import { isBackupFileSchema, type BackupFileSchema } from './format-version.js';

export interface BackupFileHeader {
  type: 'header';
  format: 'novelcreater-project-v2';
  schema: BackupFileSchema;
  backupId: string;
  createdAt: number;
  projectId: string;
  archived: boolean;
  tables: string[];
}

export interface BackupFileRow {
  type: 'row';
  table: string;
  row: Record<string, string | number | null>;
}

export interface BackupFileLimits {
  compressedBytes: number;
  expandedBytes: number;
  recordBytes: number;
  tableRows: number;
  totalRows: number;
  tables: number;
}

export const BACKUP_FILE_LIMITS: Readonly<BackupFileLimits> = Object.freeze({
  compressedBytes: 256 * 1024 * 1024,
  expandedBytes: 1024 * 1024 * 1024,
  recordBytes: 64 * 1024 * 1024,
  tableRows: 1_000_000,
  totalRows: 5_000_000,
  tables: 128,
});

export interface BackupSpoolReceipt {
  header: BackupFileHeader;
  /** All expanded UTF-8 JSONL bytes, including the footer and final LF. */
  logicalBytes: number;
  rows: number;
  counts: Record<string, number>;
  /** SHA-256 of the raw header/row lines, including their LF, excluding the footer. */
  contentHash: string;
}

export interface BackupFileReceipt extends BackupSpoolReceipt {
  /** Compressed file bytes and SHA-256, suitable for a host inspection ticket. */
  bytes: number;
  hash: string;
}

export interface BackupCodecOptions {
  signal?: AbortSignal;
  /** Local host lifecycle only; not part of a backup record or receipt. */
  onOwnedFile?: (file: OwnedBackupFile) => void;
  sourceOwnedFile?: OwnedBackupFile;
  /** Overrides can only tighten production limits. */
  limits?: Partial<BackupFileLimits>;
}

export interface BackupDecodeOptions extends BackupCodecOptions {
  /** Callbacks are provisional: publish their stage only after this promise succeeds. */
  onHeader?: (header: BackupFileHeader) => void;
  onRow?: (table: string, row: BackupFileRow['row']) => void;
}

export interface BackupSpoolWriter {
  /** Local lifetime/cleanup capability; excluded from portable receipts. */
  readonly ownedFile: OwnedBackupFile;
  write(table: string, row: BackupFileRow['row']): void;
  finish(): BackupSpoolReceipt;
  /** Removes only an unfinished spool created by this writer; never a finished spool. */
  abort(): void;
}

function fail(code: string, message: string): never { throw new DomainError(code, message); }
function invalid(): never { return fail('INVALID_BACKUP', 'Backup file is invalid or incomplete'); }
function tooLarge(): never { return fail('BACKUP_TOO_LARGE', 'Backup file exceeds a processing limit'); }
function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) fail('BACKUP_CANCELLED', 'Backup file processing was cancelled');
}

function errorFor(error: unknown, signal?: AbortSignal): Error {
  if (signal?.aborted) return new DomainError('BACKUP_CANCELLED', 'Backup file processing was cancelled');
  if (error instanceof DomainError) return error;
  const code = (error as { code?: string } | null)?.code;
  if (code === 'EEXIST') return new DomainError('BACKUP_FILE_EXISTS', 'Backup destination already exists');
  if (code?.startsWith('Z_') || code === 'ERR_TRAILING_JUNK_AFTER_STREAM_END') {
    return new DomainError('INVALID_BACKUP', 'Backup compression stream is invalid or incomplete');
  }
  return new DomainError('BACKUP_IO_ERROR', 'Backup file could not be processed');
}

function limitsFor(options: BackupCodecOptions): BackupFileLimits {
  const limits = { ...BACKUP_FILE_LIMITS };
  for (const [key, value] of Object.entries(options.limits ?? {})) {
    if (!Object.hasOwn(limits, key) || !Number.isSafeInteger(value) || value <= 0 || value > limits[key as keyof BackupFileLimits]) {
      fail('INVALID_BACKUP', 'Invalid backup processing limits');
    }
    limits[key as keyof BackupFileLimits] = value;
  }
  return limits;
}

function object(value: unknown): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) invalid();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) invalid();
}

function exactKeys(value: Record<string, unknown>, expected: string[]): void {
  if (Object.keys(value).length !== expected.length || expected.some(key => !Object.hasOwn(value, key))) invalid();
}

function validateHeader(value: unknown, limits: BackupFileLimits): BackupFileHeader {
  object(value);
  exactKeys(value, ['type', 'format', 'schema', 'backupId', 'createdAt', 'projectId', 'archived', 'tables']);
  if (value.type !== 'header' || value.format !== 'novelcreater-project-v2' || !isBackupFileSchema(value.schema)
    || typeof value.backupId !== 'string' || !value.backupId || value.backupId.length > 256
    || typeof value.projectId !== 'string' || !value.projectId || value.projectId.length > 256
    || !Number.isSafeInteger(value.createdAt) || (value.createdAt as number) < 0
    || typeof value.archived !== 'boolean' || !Array.isArray(value.tables)) invalid();
  if (value.tables.length > limits.tables) tooLarge();
  if (!value.tables.length || value.tables.some(table => typeof table !== 'string' || !/^[a-z][a-z0-9_]{0,63}$/u.test(table))
    || new Set(value.tables).size !== value.tables.length) invalid();
  return value as unknown as BackupFileHeader;
}

function validateRow(value: unknown, counts: Record<string, number>): BackupFileRow {
  object(value);
  exactKeys(value, ['type', 'table', 'row']);
  if (value.type !== 'row' || typeof value.table !== 'string' || !Object.hasOwn(counts, value.table)) invalid();
  object(value.row);
  for (const entry of Object.values(value.row)) {
    if (entry !== null && typeof entry !== 'string' && !(typeof entry === 'number' && Number.isFinite(entry))) invalid();
  }
  return value as unknown as BackupFileRow;
}

/** Bounded, byte-oriented parser. LF is safe to find before decoding UTF-8. */
class Records {
  private readonly digest = createHash('sha256');
  private readonly decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  private parts: Buffer[] = [];
  private lineBytes = 0;
  private prefixBytes = 0;
  private complete = false;
  private header?: BackupFileHeader;
  private counts: Record<string, number> = Object.create(null) as Record<string, number>;
  private rows = 0;
  private tablePosition = -1;
  private logicalBytes = 0;
  private contentHash = '';

  constructor(private readonly limits: BackupFileLimits, private readonly options: BackupDecodeOptions) {}

  accept(chunk: Buffer): void {
    cancelled(this.options.signal);
    this.logicalBytes += chunk.length;
    if (this.logicalBytes > this.limits.expandedBytes) tooLarge();
    let offset = 0;
    while (offset < chunk.length) {
      if (this.complete) invalid();
      const lf = chunk.indexOf(10, offset);
      const end = lf < 0 ? chunk.length : lf + 1;
      const piece = chunk.subarray(offset, end);
      this.lineBytes += piece.length;
      if (this.lineBytes > this.limits.recordBytes) tooLarge();
      this.parts.push(piece);
      if (lf >= 0) {
        const line = this.parts.length === 1 ? this.parts[0]! : Buffer.concat(this.parts, this.lineBytes);
        this.parts = [];
        this.lineBytes = 0;
        this.record(line);
      }
      offset = end;
    }
  }

  private record(line: Buffer): void {
    cancelled(this.options.signal);
    let value: unknown;
    try { value = JSON.parse(this.decoder.decode(line.subarray(0, -1))); }
    catch { invalid(); }
    object(value);
    if (!this.header) {
      this.header = validateHeader(value, this.limits);
      for (const table of this.header.tables) this.counts[table] = 0;
      this.options.onHeader?.(structuredClone(this.header));
    } else if (value.type === 'footer') {
      exactKeys(value, ['type', 'rows', 'bytes', 'tableCounts', 'sha256']);
      object(value.tableCounts);
      const tableCounts = value.tableCounts;
      if (value.rows !== this.rows || value.bytes !== this.prefixBytes
        || Object.keys(tableCounts).length !== Object.keys(this.counts).length
        || Object.entries(this.counts).some(([table, count]) => tableCounts[table] !== count)) invalid();
      this.contentHash = this.digest.digest('hex');
      if (value.sha256 !== this.contentHash) invalid();
      this.complete = true;
      return;
    } else {
      const item = validateRow(value, this.counts);
      const position = this.header.tables.indexOf(item.table);
      if (position < this.tablePosition) invalid();
      this.tablePosition = position;
      this.rows += 1;
      this.counts[item.table]! += 1;
      if (this.rows > this.limits.totalRows || this.counts[item.table]! > this.limits.tableRows) tooLarge();
      this.options.onRow?.(item.table, item.row);
    }
    this.prefixBytes += line.length;
    this.digest.update(line);
  }

  finish(): BackupSpoolReceipt {
    cancelled(this.options.signal);
    if (!this.complete || !this.header || this.lineBytes) invalid();
    return { header: structuredClone(this.header), logicalBytes: this.logicalBytes, rows: this.rows,
      counts: { ...this.counts }, contentHash: this.contentHash };
  }
}

/** Caller runs the synchronous writer inside its consistent domain read transaction. */
export function createBackupSpool(path: string, header: BackupFileHeader, options: BackupCodecOptions = {}): BackupSpoolWriter {
  const limits = limitsFor(options);
  cancelled(options.signal);
  validateHeader(header, limits);
  const fixedHeader = structuredClone(header);
  const counts: Record<string, number> = Object.create(null) as Record<string, number>;
  for (const table of fixedHeader.tables) counts[table] = 0;
  let fd: number;
  try { fd = openSync(path, 'wx', 0o600); } catch (error) { throw errorFor(error, options.signal); }
  let ownedFile: OwnedBackupFile;
  try { ownedFile = captureOwnedBackupFile(path, fd, options.onOwnedFile); }
  catch (error) { try { closeSync(fd); } catch { /* Preserve original failure. */ } throw errorFor(error, options.signal); }
  let closed = false;
  let aborted = false;
  let finished: BackupSpoolReceipt | undefined;
  let rows = 0;
  let tablePosition = -1;
  let bytes = 0;
  const digest = createHash('sha256');

  function abort(): void {
    if (finished || aborted) return;
    aborted = true;
    let failure: unknown;
    if (!closed) { try { closeSync(fd); } catch (error) { failure = error; } finally { closed = true; } }
    try { ownedFile.remove(); } catch (error) { failure ??= error; }
    if (failure) throw errorFor(failure, options.signal);
  }
  function guarded<T>(action: () => T): T {
    try { cancelled(options.signal); if (closed) invalid(); return action(); }
    catch (error) { try { abort(); } catch { /* Original processing failure wins. */ } throw errorFor(error, options.signal); }
  }
  function line(value: unknown, hash: boolean): void {
    const raw = Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
    if (raw.length > limits.recordBytes || bytes + raw.length > limits.expandedBytes) tooLarge();
    let offset = 0;
    while (offset < raw.length) {
      const written = writeSync(fd, raw, offset, raw.length - offset);
      if (written <= 0) fail('BACKUP_IO_ERROR', 'Backup file could not be written');
      offset += written;
    }
    bytes += raw.length;
    if (hash) digest.update(raw);
  }
  guarded(() => line(fixedHeader, true));
  return {
    ownedFile,
    write(table, row) {
      guarded(() => {
        const item = validateRow({ type: 'row', table, row }, counts);
        const position = fixedHeader.tables.indexOf(table);
        if (position < tablePosition) invalid();
        tablePosition = position;
        if (rows + 1 > limits.totalRows || counts[table]! + 1 > limits.tableRows) tooLarge();
        line(item, true);
        rows += 1;
        counts[table]! += 1;
      });
    },
    finish() {
      if (finished) { ownedFile.assertCurrent(); return structuredClone(finished); }
      return guarded(() => {
        ownedFile.assertCurrent(fd);
        const contentHash = digest.digest('hex');
        line({ type: 'footer', rows, bytes, tableCounts: counts, sha256: contentHash }, false);
        fsyncSync(fd);
        closeSync(fd);
        closed = true;
        ownedFile.assertCurrent();
        finished = { header: fixedHeader, logicalBytes: bytes, rows, counts: { ...counts }, contentHash };
        return structuredClone(finished);
      });
    },
    abort,
  };
}

async function* chunks(handle: FileHandle, signal?: AbortSignal): AsyncGenerator<Buffer> {
  while (true) {
    cancelled(signal);
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
    if (!bytesRead) return;
    yield buffer.subarray(0, bytesRead);
  }
}

async function sourceFile(path: string, cap: number, signal?: AbortSignal): Promise<FileHandle> {
  cancelled(signal);
  const handle = await open(path, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) invalid();
    if (stat.size > cap) tooLarge();
    return handle;
  } catch (error) { await handle.close(); throw error; }
}

function compressedCounter(limits: BackupFileLimits): { stream: Transform; receipt: () => { bytes: number; hash: string } } {
  let bytes = 0;
  const digest = createHash('sha256');
  return {
    stream: new Transform({ transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > limits.compressedBytes) { callback(new DomainError('BACKUP_TOO_LARGE', 'Compressed backup exceeds its limit')); return; }
      digest.update(chunk);
      callback(null, chunk);
    } }),
    receipt: () => ({ bytes, hash: digest.digest('hex') }),
  };
}

/** Converts a validated raw spool into one gzip member; destination is always opened wx. */
export async function encodeBackupFile(spoolPath: string, destination: string, options: BackupCodecOptions = {}): Promise<BackupFileReceipt> {
  return (await encodeOwnedBackupFile(spoolPath, destination, options)).receipt;
}

/** Host-facing variant keeps the exact creation identity across outer cleanup.
 * A spool owner, when supplied, also binds the input descriptor and final path. */
export async function encodeOwnedBackupFile(spoolPath: string, destination: string,
  options: BackupCodecOptions & { sourceOwnedFile?: OwnedBackupFile } = {}): Promise<{ receipt: BackupFileReceipt; ownedFile: OwnedBackupFile }> {
  const limits = limitsFor(options);
  let source: FileHandle | undefined;
  let output: FileHandle | undefined;
  let ownedFile: OwnedBackupFile | undefined;
  try {
    options.sourceOwnedFile?.assertCurrent();
    source = await sourceFile(spoolPath, limits.expandedBytes, options.signal);
    options.sourceOwnedFile?.assertCurrent(source.fd);
    cancelled(options.signal);
    output = await open(destination, 'wx', 0o600);
    ownedFile = captureOwnedBackupFile(destination, output.fd, options.onOwnedFile);
    ownedFile.assertCurrent(output.fd);
    const parser = new Records(limits, options);
    const verify = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        try { parser.accept(chunk); callback(null, chunk); } catch (error) { callback(error as Error); }
      },
      flush(callback) { try { parser.finish(); callback(); } catch (error) { callback(error as Error); } },
    });
    const counter = compressedCounter(limits);
    const target = output;
    const sink = new Writable({ write(chunk: Buffer, _encoding, callback) {
      void (async () => {
        let offset = 0;
        while (offset < chunk.length) {
          cancelled(options.signal);
          const result = await target.write(chunk, offset, chunk.length - offset);
          if (result.bytesWritten <= 0) fail('BACKUP_IO_ERROR', 'Backup file could not be written');
          offset += result.bytesWritten;
        }
      })().then(() => callback(), error => callback(error as Error));
    } });
    await pipeline(chunks(source, options.signal), verify, createGzip(), counter.stream, sink, { signal: options.signal });
    cancelled(options.signal);
    ownedFile.assertCurrent(output.fd); options.sourceOwnedFile?.assertCurrent(source.fd);
    await output.sync();
    await output.close();
    output = undefined;
    await source.close();
    source = undefined;
    cancelled(options.signal);
    ownedFile.assertCurrent(); options.sourceOwnedFile?.assertCurrent();
    return { receipt: { ...parser.finish(), ...counter.receipt() }, ownedFile };
  } catch (error) {
    if (output) { await output.close().catch(() => undefined); output = undefined; }
    try { ownedFile?.remove(); } catch { /* Original processing failure wins. */ }
    throw errorFor(error, options.signal);
  } finally {
    if (source) await source.close().catch(() => undefined);
  }
}

/** Decode to caller-owned provisional stage. No caller callbacks execute SQL on our behalf.
 * A supplied handle is borrowed at position zero; the caller closes it. */
export async function decodeBackupFile(sourcePath: string | FileHandle, options: BackupDecodeOptions = {}): Promise<BackupFileReceipt> {
  const limits = limitsFor(options);
  let source: FileHandle | undefined;
  try {
    options.sourceOwnedFile?.assertCurrent();
    source = typeof sourcePath === 'string' ? await sourceFile(sourcePath, limits.compressedBytes, options.signal) : sourcePath;
    if (typeof sourcePath !== 'string') {
      const stat = await source.stat(); if (!stat.isFile()) invalid(); if (stat.size > limits.compressedBytes) tooLarge();
    }
    options.sourceOwnedFile?.assertCurrent(source.fd);
    const counter = compressedCounter(limits);
    const parser = new Records(limits, options);
    const sink = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        try { parser.accept(chunk); callback(); } catch (error) { callback(error as Error); }
      },
      final(callback) { try { parser.finish(); callback(); } catch (error) { callback(error as Error); } },
    });
    // Node >=26.10.0: this also rejects concatenated gzip members and zero padding.
    await pipeline(chunks(source, options.signal), counter.stream, createGunzip({ rejectGarbageAfterEnd: true }), sink,
      { signal: options.signal });
    cancelled(options.signal);
    options.sourceOwnedFile?.assertCurrent(source.fd);
    return { ...parser.finish(), ...counter.receipt() };
  } catch (error) { throw errorFor(error, options.signal); }
  finally { if (source && typeof sourcePath === 'string') await source.close().catch(() => undefined); }
}
