import { parentPort, workerData } from 'node:worker_threads';
import { NovelStore } from '../core/store.js';
import { DomainError } from '../core/domain.js';
import type { BackupTask } from './backup-tasks.js';
import { ownedBackupFileProof, receiveOwnedBackupFile, type OwnedBackupFile, type OwnedBackupFileProof } from '../backup/owned-file.js';

// This worker receives host-created paths only. It has no network or account adapter.
const input = workerData as { databasePath: string; scratchDirectory: string; task: BackupTask; sourceOwnership?: OwnedBackupFileProof };
const readonly = !['restore', 'restore-point'].includes(input.task.kind);
const stop = new AbortController();
parentPort!.on('message', value => { if (value === 'cancel') stop.abort(); });
let store: NovelStore | undefined, result: unknown, failure: { code: string } | undefined;
try {
  store = new NovelStore(input.databasePath);
  const options = { scratchDirectory: input.scratchDirectory, signal: stop.signal,
    sourceOwnedFile: input.sourceOwnership && receiveOwnedBackupFile(input.sourceOwnership),
    onOwnedFile: (file: OwnedBackupFile) => parentPort!.postMessage({ type: 'owned-file', file: ownedBackupFileProof(file) }) }, task = input.task;
  parentPort!.postMessage({ type: 'started' });
  if (task.kind === 'export') result = await store.exportProjectBackupFile(task.projectId, task.destination, options);
  else if (task.kind === 'inspect') result = await store.inspectProjectBackupFile(task.path, options);
  else if (task.kind === 'points') result = { points: store.listRestorePoints(task.projectId), restoration: store.getRestoration(task.projectId) };
  else if (task.kind === 'restore') result = await store.restoreProjectBackupFile(task.path, task.options, options);
  else result = await store.restoreProjectPointFile(task.projectId, task.pointId, task.options, options);
} catch (error) {
  // An unexpected write failure can happen after COMMIT (for example while
  // removing staged files). Never present that as a confirmed failed restore.
  failure = { code: readonly && stop.signal.aborted ? 'BACKUP_CANCELLED' : error instanceof DomainError ? error.code : readonly ? 'BACKUP_IO_ERROR' : 'BACKUP_OUTCOME_UNKNOWN' };
} finally {
  try { store?.close(); } catch { failure ??= { code: readonly ? 'BACKUP_IO_ERROR' : 'BACKUP_OUTCOME_UNKNOWN' }; }
}
parentPort!.postMessage(failure ? { type: 'error', ...failure } : { type: 'result', result });
parentPort!.close();
