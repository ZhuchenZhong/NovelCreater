import { Worker } from 'node:worker_threads';
import { join, relative, isAbsolute, resolve } from 'node:path';
import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { BackupFileMetadata, BackupPreview, ProjectRestoration, RestoreOptions, RestorePoint, RestoreResult } from '../backup/types.js';
import { createOwnedBackupDirectory, ownedBackupFileProof, receiveOwnedBackupFile, type OwnedBackupDirectory, type OwnedBackupFile, type OwnedBackupFileProof } from '../backup/owned-file.js';

export type BackupTask =
  | { kind: 'export'; projectId: string; destination: string }
  | { kind: 'inspect'; path: string }
  | { kind: 'points'; projectId: string }
  | { kind: 'restore'; path: string; options: RestoreOptions }
  | { kind: 'restore-point'; projectId: string; pointId: string; options: { expectedProjectFingerprint: string } };
type TaskResult<T extends BackupTask> = T extends { kind: 'export' } ? BackupFileMetadata : T extends { kind: 'inspect' } ? BackupPreview : T extends { kind: 'points' } ? { points: RestorePoint[]; restoration: ProjectRestoration } : RestoreResult;
interface Active { stop: AbortController; done: Promise<unknown>; readonly: boolean }

/** CPU/SQLite work runs on its own connection. Slow readers cannot freeze the UI.
 * Restore is deliberately drained after dispatch: a disconnect cannot undo COMMIT.
 */
export class BackupTasks {
  readonly #active = new Set<Active>();
  readonly #scratch = new Map<OwnedBackupDirectory, Set<OwnedBackupFile>>();
  #closed = false;
  constructor(readonly store: NovelStoreApi) {}

  async run<T extends BackupTask>(task: T, directory: string, signal?: AbortSignal, onOwnedFile?: (file: OwnedBackupFile) => void, sourceOwnedFile?: OwnedBackupFile): Promise<TaskResult<T>> {
    if (this.#closed) throw new DomainError('APP_CLOSING', 'Application is closing.');
    if (this.#active.size >= 2) throw new DomainError('BACKUP_BUSY', 'Finish another backup operation first.');
    const readonly = !['restore', 'restore-point'].includes(task.kind);
    if (signal?.aborted) throw new DomainError('BACKUP_CANCELLED', 'Backup operation cancelled before dispatch.');
    const stop = new AbortController(), forward = () => stop.abort();
    if (readonly) signal?.addEventListener('abort', forward, { once: true });
    // Reserve capacity before the first await.
    let finish!: () => void;
    const marker: Active = { stop, readonly, done: new Promise<void>(done => { finish = done; }) };
    this.#active.add(marker);
    let scratch: OwnedBackupDirectory | undefined, failure: unknown;
    try {
      scratch = await createOwnedBackupDirectory(join(directory, 'task-'));
      const ownDirectory = scratch, files = new Set<OwnedBackupFile>(); this.#scratch.set(scratch, files);
      const register = (file: OwnedBackupFile) => {
        ownDirectory.assertCurrent();
        const inside = relative(ownDirectory.path, file.path);
        if (inside && !inside.startsWith('..') && !isAbsolute(inside)) files.add(file);
        else if (task.kind !== 'export' || file.path !== resolve(task.destination)) throw new DomainError('BACKUP_IO_ERROR', 'Unexpected backup file ownership.');
        onOwnedFile?.(file);
      };
      if (stop.signal.aborted) throw new DomainError('BACKUP_CANCELLED', 'Backup operation cancelled before dispatch.');
      sourceOwnedFile?.assertCurrent();
      if (this.store.databasePath) return await this.#worker<T>(task, scratch.path, stop.signal, readonly, register, sourceOwnedFile && ownedBackupFileProof(sourceOwnedFile));
      // In-memory stores are used only by isolated tests/embedders; they cannot be
      // opened on a second connection. File-backed workbenches always use workers.
      const options = { scratchDirectory: scratch.path, signal: stop.signal, onOwnedFile: register, sourceOwnedFile };
      if (task.kind === 'export') return await this.store.exportProjectBackupFile(task.projectId, task.destination, options) as TaskResult<T>;
      if (task.kind === 'inspect') return await this.store.inspectProjectBackupFile(task.path, options) as TaskResult<T>;
      if (task.kind === 'points') return { points: this.store.listRestorePoints(task.projectId), restoration: this.store.getRestoration(task.projectId) } as TaskResult<T>;
      if (task.kind === 'restore') return await this.store.restoreProjectBackupFile(task.path, task.options, options) as TaskResult<T>;
      return await this.store.restoreProjectPointFile(task.projectId, task.pointId, task.options, options) as TaskResult<T>;
    } catch (error) { failure = error; throw error; }
    finally {
      signal?.removeEventListener('abort', forward);
      try {
        if (scratch) {
          const inside = relative(resolve(directory), scratch.path);
          if (!inside || inside.startsWith('..') || isAbsolute(inside)) throw new Error('Invalid private backup directory');
          try { this.#cleanup(scratch); }
          catch {
            if (!(failure instanceof DomainError)) throw new DomainError(readonly ? 'BACKUP_IO_ERROR' : 'BACKUP_OUTCOME_UNKNOWN', 'Private backup cleanup did not complete normally.');
          }
        }
      } finally { this.#active.delete(marker); finish(); }
    }
  }
  #cleanup(directory: OwnedBackupDirectory): void {
    const files = this.#scratch.get(directory); if (!files) return;
    let failure: unknown;
    if (directory.isCurrent()) {
      for (const file of files) {
        if (!directory.isCurrent()) break;
        try { file.remove(); files.delete(file); } catch (error) { failure ??= error; }
      }
      try { directory.removeEmpty(); } catch (error) { failure ??= error; }
    }
    if (!directory.isCurrent()) this.#scratch.delete(directory);
    if (failure) throw failure;
  }
  #worker<T extends BackupTask>(task: T, scratchDirectory: string, signal: AbortSignal, readonly: boolean, register: (file: OwnedBackupFile) => void, sourceOwnership?: OwnedBackupFileProof): Promise<TaskResult<T>> {
    return new Promise((fulfill, reject) => {
      const worker = new Worker(new URL('./backup-worker.js', import.meta.url), {
        workerData: { databasePath: this.store.databasePath, scratchDirectory, task, sourceOwnership },
        resourceLimits: { maxOldGenerationSizeMb: 768 },
      });
      let reply: { result?: TaskResult<T>; code?: string } | undefined, transportError = false, timedOut = false, ownershipError = false;
      let terminate: ReturnType<typeof setTimeout> | undefined;
      const abort = () => {
        worker.postMessage('cancel');
        terminate ??= setTimeout(() => { void worker.terminate(); }, 250);
      };
      if (readonly) signal.addEventListener('abort', abort, { once: true });
      const deadline = readonly ? setTimeout(() => { timedOut = true; abort(); }, 10 * 60_000) : undefined;
      worker.on('message', message => {
        if (message?.type === 'result') reply = { result: message.result };
        else if (message?.type === 'error') reply = { code: message.code };
        else if (message?.type === 'owned-file') {
          try { register(receiveOwnedBackupFile(message.file)); }
          catch { ownershipError = true; if (readonly) abort(); }
        }
      });
      worker.once('error', () => { transportError = true; });
      worker.once('exit', code => {
        if (deadline) clearTimeout(deadline); if (terminate) clearTimeout(terminate);
        signal.removeEventListener('abort', abort);
        const error = ownershipError ? readonly ? 'BACKUP_IO_ERROR' : 'BACKUP_OUTCOME_UNKNOWN' : timedOut ? 'BACKUP_TIMEOUT' : readonly && signal.aborted ? 'BACKUP_CANCELLED' : reply?.code ??
          (code !== 0 || transportError || !reply ? readonly ? 'BACKUP_IO_ERROR' : 'BACKUP_OUTCOME_UNKNOWN' : undefined);
        if (error) reject(new DomainError(error, 'The backup operation did not complete normally.'));
        else fulfill(reply!.result!);
      });
      if (readonly && signal.aborted) abort();
    });
  }
  async close(): Promise<void> {
    this.#closed = true;
    for (const task of this.#active) if (task.readonly) task.stop.abort();
    await Promise.allSettled([...this.#active].map(task => task.done));
    let failure: unknown;
    for (const directory of this.#scratch.keys()) { try { this.#cleanup(directory); } catch (error) { failure ??= error; } }
    if (failure) throw failure;
  }
}
