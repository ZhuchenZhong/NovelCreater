import type { IncomingMessage } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import { MAX_BACKUP_BYTES, type BackupFileMetadata, type BackupPreview, type RestoreOptions } from '../backup/types.js';
import { BackupTasks } from './backup-tasks.js';
import { captureOwnedBackupFile, createOwnedBackupDirectory, type OwnedBackupDirectory, type OwnedBackupFile } from '../backup/owned-file.js';

const TTL_MS = 10 * 60_000;
interface Inspection { id: string; path: string; ownedFile: OwnedBackupFile; hash: string; createdAt: number; preview: BackupPreview }

/** Host-owned temporary files and tickets, with CPU/SQLite work on a separate connection. */
export class BackupManager {
  readonly #tickets = new Map<string, Inspection>();
  readonly #retired = new Map<string, number>();
  readonly #pending = new Map<string, AbortController>();
  readonly #exports = new Set<AbortController>();
  readonly #operations = new Set<Promise<void>>();
  readonly #files = new Set<OwnedBackupFile>();
  readonly #tasks: BackupTasks;
  #directory: Promise<OwnedBackupDirectory> | undefined;
  #directoryOwner: OwnedBackupDirectory | undefined;
  #closed = false;
  readonly #timer: ReturnType<typeof setInterval>;
  constructor(readonly store: NovelStoreApi) {
    this.#tasks = new BackupTasks(store);
    this.#timer = setInterval(() => { void this.#expire().catch(() => {}); }, 60_000); this.#timer.unref();
  }
  #open(): void { if (this.#closed) throw new DomainError('APP_CLOSING', 'Application is closing.'); }
  async #temporary(): Promise<OwnedBackupDirectory> {
    const directory = await (this.#directory ??= createOwnedBackupDirectory(join(tmpdir(), 'novelcreater-backups-')));
    directory.assertCurrent(); this.#directoryOwner = directory; return directory;
  }
  #remove(file: OwnedBackupFile): void { if (this.#directoryOwner?.isCurrent()) file.remove(); this.#files.delete(file); }
  async #tracked<T>(operation: () => Promise<T>): Promise<T> {
    this.#open(); let complete!: () => void;
    const done = new Promise<void>(resolve => { complete = resolve; }); this.#operations.add(done);
    try { return await operation(); } finally { this.#operations.delete(done); complete(); }
  }
  async #expire(): Promise<void> {
    for (const [id, at] of this.#retired) if (Date.now() - at > TTL_MS) this.#retired.delete(id);
    const expired = [...this.#tickets.values()].filter(ticket => Date.now() - ticket.createdAt > TTL_MS);
    for (const ticket of expired) this.#tickets.delete(ticket.id);
    await Promise.all(expired.map(async ticket => this.#remove(ticket.ownedFile)));
  }
  async inspect(request: IncomingMessage, signal: AbortSignal) {
    return this.#tracked(async () => {
      const id = this.#inspectionId(request.headers['x-novel-inspection']);
      await this.#expire(); this.#open(); this.#assertNotRetired(id);
      if (this.#tickets.has(id) || this.#pending.has(id)) throw new DomainError('BACKUP_INSPECTION_CONFLICT', 'Inspection identifier is already in use.');
      if (this.#tickets.size + this.#pending.size >= 2) throw new DomainError('BACKUP_INSPECTION_LIMIT', 'Finish or cancel previous inspections.');
      if (!['application/octet-stream', 'application/json', 'application/gzip'].includes((request.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase()))
        throw new DomainError('INVALID_BACKUP', 'Upload a backup file.');
      if (Number(request.headers['content-length']) > MAX_BACKUP_BYTES) throw new DomainError('BACKUP_TOO_LARGE', 'Backup exceeds the upload limit.');
      signal.throwIfAborted();
      const stop = new AbortController(), abort = () => stop.abort(), disconnect = () => { if (!request.complete) request.destroy(); };
      signal.addEventListener('abort', abort, { once: true }); stop.signal.addEventListener('abort', disconnect, { once: true });
      this.#pending.set(id, stop);
      let path: string | undefined, file: Awaited<ReturnType<typeof open>> | undefined, ownedFile: OwnedBackupFile | undefined;
      try {
        const directory = await this.#temporary(); path = join(directory.path, `${id}.upload`); stop.signal.throwIfAborted();
        let bytes = 0; const hash = createHash('sha256'); file = await open(path, 'wx', 0o600);
        ownedFile = captureOwnedBackupFile(path, file.fd); this.#files.add(ownedFile); directory.assertCurrent(); ownedFile.assertCurrent(file.fd);
        for await (const value of request) {
          stop.signal.throwIfAborted(); const chunk = Buffer.from(value); bytes += chunk.byteLength;
          if (bytes > MAX_BACKUP_BYTES) throw new DomainError('BACKUP_TOO_LARGE', 'Backup exceeds the upload limit.');
          hash.update(chunk); let offset = 0;
          while (offset < chunk.length) { const written = await file.write(chunk, offset, chunk.length - offset); if (!written.bytesWritten) throw new Error('Incomplete upload'); offset += written.bytesWritten; }
        }
        ownedFile.assertCurrent(file.fd); await file.close(); file = undefined; ownedFile.assertCurrent();
        const preview = await this.#tasks.run({ kind: 'inspect', path }, directory.path, stop.signal, undefined, ownedFile);
        stop.signal.throwIfAborted(); this.#assertNotRetired(id); this.#open();
        ownedFile.assertCurrent(); this.#tickets.set(id, { id, path, ownedFile, hash: hash.digest('hex'), createdAt: Date.now(), preview });
        return { inspectionId: id, preview };
      } catch (error) {
        await file?.close().catch(() => {}); if (ownedFile) { try { this.#remove(ownedFile); } catch { /* Preserve inspection failure; close retries owned cleanup. */ } }
        if (stop.signal.aborted) throw new DomainError('BACKUP_CANCELLED', 'Inspection cancelled.'); throw error;
      } finally { signal.removeEventListener('abort', abort); stop.signal.removeEventListener('abort', disconnect); this.#pending.delete(id); }
    });
  }
  #inspectionId(value: unknown): string {
    if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(value))
      throw new DomainError('INVALID_BACKUP', 'A UUID inspection identifier is required.');
    return value.toLowerCase();
  }
  #assertNotRetired(id: string): void { if (this.#retired.has(id)) throw new DomainError('BACKUP_INSPECTION_EXPIRED', 'Inspection was cancelled or consumed.'); }
  async cancel(id: string): Promise<void> {
    id = this.#inspectionId(id); this.#retired.set(id, Date.now()); this.#pending.get(id)?.abort();
    const ticket = this.#tickets.get(id); this.#tickets.delete(id); if (ticket) this.#remove(ticket.ownedFile);
  }
  async consume<T>(id: string, operation: (path: string, preview: BackupPreview) => T | Promise<T>): Promise<T> {
    return this.#tracked(async () => {
      await this.#expire(); this.#open();
      const ticket = this.#tickets.get(id); if (!ticket) throw new DomainError('BACKUP_INSPECTION_EXPIRED', 'Inspect the backup again.');
      this.#tickets.delete(id); this.#retired.set(id, Date.now());
      let dispatched = false, failure: unknown;
      try {
        const digest = createHash('sha256'); let bytes = 0;
        ticket.ownedFile.assertCurrent(); const input = await open(ticket.path, 'r');
        try {
          ticket.ownedFile.assertCurrent(input.fd);
          const buffer = Buffer.alloc(64 * 1024);
          for (;;) {
            const { bytesRead } = await input.read(buffer, 0, buffer.length, null); if (!bytesRead) break;
            bytes += bytesRead; if (bytes > MAX_BACKUP_BYTES) throw new DomainError('BACKUP_TOO_LARGE', 'Backup exceeds the limit.'); digest.update(buffer.subarray(0, bytesRead));
          }
        } finally { await input.close(); }
        ticket.ownedFile.assertCurrent();
        if (digest.digest('hex') !== ticket.hash) throw new DomainError('INVALID_BACKUP', 'Inspected file changed.');
        this.#open(); dispatched = true; return await operation(ticket.path, ticket.preview);
      } catch (error) { failure = error; throw error; }
      finally {
        try { this.#remove(ticket.ownedFile); }
        catch {
          if (!(failure instanceof DomainError)) throw new DomainError(dispatched ? 'BACKUP_OUTCOME_UNKNOWN' : 'BACKUP_IO_ERROR', 'Private backup cleanup did not complete normally.');
        }
      }
    });
  }
  async restore(path: string, options: RestoreOptions) {
    return this.#tracked(async () => this.#tasks.run({ kind: 'restore', path, options }, (await this.#temporary()).path, undefined, undefined,
      [...this.#files].find(file => file.path === path)));
  }
  async points(projectId: string, signal?: AbortSignal) { return this.#tracked(async () => this.#tasks.run({ kind: 'points', projectId }, (await this.#temporary()).path, signal)); }
  async restorePoint(projectId: string, pointId: string, expectedProjectFingerprint: string) {
    return this.#tracked(async () => this.#tasks.run({ kind: 'restore-point', projectId, pointId, options: { expectedProjectFingerprint } }, (await this.#temporary()).path));
  }
  async download(projectId: string, signal: AbortSignal, send: (path: string, metadata: BackupFileMetadata, signal: AbortSignal) => Promise<void>): Promise<void> {
    return this.#tracked(async () => {
      this.store.getProject(projectId);
      if (this.#exports.size >= 2) throw new DomainError('BACKUP_BUSY', 'Finish another download first.');
      signal.throwIfAborted(); const stop = new AbortController(), abort = () => stop.abort(); this.#exports.add(stop);
      signal.addEventListener('abort', abort, { once: true }); let path: string | undefined, ownedFile: OwnedBackupFile | undefined;
      try {
        const directory = await this.#temporary(); path = join(directory.path, `${randomUUID()}.novelbackup`);
        const metadata = await this.#tasks.run({ kind: 'export', projectId, destination: path }, directory.path, stop.signal, file => {
          if (file.path === path) { ownedFile = file; this.#files.add(file); directory.assertCurrent(); }
        });
        if (!ownedFile) throw new DomainError('BACKUP_IO_ERROR', 'Backup output ownership was not provided.');
        stop.signal.throwIfAborted(); directory.assertCurrent(); ownedFile.assertCurrent(); await send(path, metadata, stop.signal); ownedFile.assertCurrent();
      } finally { signal.removeEventListener('abort', abort); this.#exports.delete(stop); if (ownedFile) this.#remove(ownedFile); }
    });
  }
  async close(): Promise<void> {
    this.#closed = true; clearInterval(this.#timer);
    for (const stop of [...this.#pending.values(), ...this.#exports]) stop.abort();
    let failure: unknown;
    try { await this.#tasks.close(); } catch (error) { failure = error; }
    await Promise.allSettled([...this.#operations]);
    this.#tickets.clear(); this.#retired.clear();
    if (this.#directory) {
      const directory = await this.#directory;
      if (directory.isCurrent()) {
        for (const file of this.#files) {
          if (!directory.isCurrent()) break;
          try { this.#remove(file); } catch (error) { failure ??= error; }
        }
        try { directory.removeEmpty(); } catch (error) { failure ??= error; }
      }
    }
    if (failure) throw new DomainError('BACKUP_IO_ERROR', 'Private backup cleanup did not complete normally.');
  }
}
