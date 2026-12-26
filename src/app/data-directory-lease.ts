import { closeSync, lstatSync, openSync, realpathSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';

const APPLICATION_ID = 0x4e43444c; // NCDL; process ownership, never application data.
const FILENAME = '.novelcreater-instance.sqlite';
const fail = (code: 'DATA_DIRECTORY_IN_USE' | 'DATA_DIRECTORY_LOCK_FAILED'): never => {
  throw new DomainError(code, 'The local data directory could not be acquired.');
};
const samePath = (left: string, right: string) => process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
function busy(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'errcode' in error && typeof error.errcode === 'number'
    && [5, 6].includes(error.errcode & 0xff);
}
function checkFile(filename: string, optional = false): void {
  let file: ReturnType<typeof lstatSync>;
  try { file = lstatSync(filename); }
  catch (error) {
    if (optional && typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return;
    throw error;
  }
  if (!file.isFile() || file.isSymbolicLink() || file.nlink !== 1 || !samePath(filename, realpathSync.native(filename))) fail('DATA_DIRECTORY_LOCK_FAILED');
}

/** The caller resolves/validates the complete directory ancestry before opening any application store. */
export function acquireDataDirectoryLease(canonicalExistingDataDir: string): { close(): void } {
  let database: DatabaseSync | undefined;
  try {
    if (typeof canonicalExistingDataDir !== 'string' || !isAbsolute(canonicalExistingDataDir)
      || /^[\\/]{2}/u.test(canonicalExistingDataDir)) fail('DATA_DIRECTORY_LOCK_FAILED');
    const directory = resolve(canonicalExistingDataDir), info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || !samePath(directory, realpathSync.native(directory))) fail('DATA_DIRECTORY_LOCK_FAILED');
    const filename = join(directory, FILENAME);
    // SQLite may read/recover or replace sidecars while opening the main file.
    // lstat also rejects dangling aliases, which an existence check would miss.
    for (const suffix of ['-journal', '-wal', '-shm']) checkFile(`${filename}${suffix}`, true);
    try { const fd = openSync(filename, 'wx', 0o600); closeSync(fd); }
    catch (error) { if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST')) throw error; }
    // Another pathname to the same lock inode can create competing ownership domains.
    checkFile(filename);
    database = new DatabaseSync(filename, { timeout: 0, allowExtension: false, defensive: true });
    database.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
    if (database.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') fail('DATA_DIRECTORY_LOCK_FAILED');
    for (;;) {
      database.exec('BEGIN IMMEDIATE');
      const application = Number(database.prepare('PRAGMA application_id').get()?.application_id);
      const version = Number(database.prepare('PRAGMA user_version').get()?.user_version);
      const objects = database.prepare('SELECT name FROM sqlite_schema').all();
      if (objects.length !== 0) fail('DATA_DIRECTORY_LOCK_FAILED');
      if (application === 0 && version === 0) {
        database.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=1; COMMIT;`);
        // Reacquire after publishing the header; another initializer may win this gap.
        continue;
      }
      if (application !== APPLICATION_ID || version !== 1) fail('DATA_DIRECTORY_LOCK_FAILED');
      break;
    }
    const lease = database;
    let closed = false;
    return { close() {
      if (closed) return; closed = true;
      try {
        try { if (lease.isTransaction) lease.exec('ROLLBACK'); }
        finally { if (lease.isOpen) lease.close(); }
      } catch { fail('DATA_DIRECTORY_LOCK_FAILED'); }
      // Never unlink this file: a replacement inode would bypass another holder's OS lock.
    } };
  } catch (error) {
    try {
      try { if (database?.isTransaction) database.exec('ROLLBACK'); }
      finally { if (database?.isOpen) database.close(); }
    } catch { fail('DATA_DIRECTORY_LOCK_FAILED'); }
    if (busy(error)) fail('DATA_DIRECTORY_IN_USE');
    return fail('DATA_DIRECTORY_LOCK_FAILED');
  }
}
