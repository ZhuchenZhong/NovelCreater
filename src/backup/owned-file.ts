import { fstatSync, lstatSync, rmdirSync, unlinkSync } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { DomainError } from '../core/domain.js';

/** Local cleanup authority, captured from the descriptor which created a file.
 * Never serialize this as part of a portable backup receipt. */
export interface OwnedBackupFile {
  readonly path: string;
  /** Reject missing, replaced and symlink paths; optionally bind a newly opened fd. */
  assertCurrent(fd?: number): void;
  /** A missing/replaced path is deliberately left alone. */
  remove(): void;
}
/** Only exchanged with our own backup worker, never accepted from an archive or HTTP. */
export interface OwnedBackupFileProof { path: string; dev: string; ino: string; birthtimeNs: string }
export interface OwnedBackupDirectory {
  readonly path: string;
  isCurrent(): boolean;
  assertCurrent(): void;
  /** Never recurse; unknown children and replacements are preserved. */
  removeEmpty(): void;
}

const ioError = (): DomainError => new DomainError('BACKUP_IO_ERROR', 'Backup file ownership could not be verified.');
// Creation time distinguishes ordinary inode reuse after a worker has already
// removed its copy. It is not a universally unique generation (some filesystems
// return zero/coarse timestamps). Path check + unlink is not an atomic operation;
// this protects observed replacements, not hostile concurrent filesystem changes.
const sameIdentity = (a: Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs'>, b: BigIntStats): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
const same = (a: Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs'>, b: BigIntStats): boolean => b.isFile() && !b.isSymbolicLink() && sameIdentity(a, b);
const proofs = new WeakMap<OwnedBackupFile, OwnedBackupFileProof>();

export function captureOwnedBackupFile(path: string, fd: number, notify?: (file: OwnedBackupFile) => void): OwnedBackupFile {
  let owner: BigIntStats;
  try { owner = fstatSync(fd, { bigint: true }); } catch { throw ioError(); }
  if (!owner.isFile()) throw ioError();
  const file = makeFile({ path: resolve(path), dev: owner.dev.toString(), ino: owner.ino.toString(), birthtimeNs: owner.birthtimeNs.toString() });
  try { notify?.(file); } catch (error) { try { file.remove(); } catch { /* Preserve observer failure. */ } throw error; }
  return file;
}

export function ownedBackupFileProof(file: OwnedBackupFile): OwnedBackupFileProof {
  const proof = proofs.get(file); if (!proof) throw ioError(); return { ...proof };
}
export function receiveOwnedBackupFile(value: unknown): OwnedBackupFile {
  const proof = value as OwnedBackupFileProof;
  if (!proof || typeof proof !== 'object' || Array.isArray(proof) || Object.keys(proof).length !== 4
    || !['path', 'dev', 'ino', 'birthtimeNs'].every(key => Object.hasOwn(proof, key))
    || typeof proof.path !== 'string' || proof.path.length > 4096 || proof.path.includes('\0') || !isAbsolute(proof.path) || resolve(proof.path) !== proof.path
    || typeof proof.dev !== 'string' || !/^\d{1,40}$/u.test(proof.dev) || typeof proof.ino !== 'string' || !/^\d{1,40}$/u.test(proof.ino)
    || typeof proof.birthtimeNs !== 'string' || !/^-?\d{1,40}$/u.test(proof.birthtimeNs)) throw ioError();
  return makeFile({ ...proof });
}
function makeFile(proof: OwnedBackupFileProof): OwnedBackupFile {
  const fixedPath = proof.path, owner = { dev: BigInt(proof.dev), ino: BigInt(proof.ino), birthtimeNs: BigInt(proof.birthtimeNs) };
  let released = false;
  function matches(): boolean {
    try { return same(owner, lstatSync(fixedPath, { bigint: true })); }
    catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
      throw ioError();
    }
  }
  const file = Object.freeze({
    path: fixedPath,
    assertCurrent(fd?: number): void {
      if (released || !matches()) throw ioError();
      if (fd !== undefined) {
        try { if (!same(owner, fstatSync(fd, { bigint: true }))) throw ioError(); }
        catch { throw ioError(); }
      }
    },
    remove(): void {
      if (released) return;
      if (!matches()) { released = true; return; }
      try { unlinkSync(fixedPath); released = true; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw ioError();
        released = true;
      }
    },
  });
  proofs.set(file, proof); return file;
}

/** mkdtemp does not return a creation descriptor. Capture its directory identity
 * immediately and only ever remove that same EMPTY directory. Child files still
 * require their own creation-descriptor proofs; directory ownership alone is not
 * authority to delete arbitrary contents after a crash or external replacement. */
export async function createOwnedBackupDirectory(prefix: string): Promise<OwnedBackupDirectory> {
  const path = resolve(await mkdtemp(prefix));
  const owner = lstatSync(path, { bigint: true });
  if (!owner.isDirectory() || owner.isSymbolicLink()) throw ioError();
  let released = false;
  const isCurrent = (): boolean => {
    if (released) return false;
    try { const current = lstatSync(path, { bigint: true }); return current.isDirectory() && !current.isSymbolicLink() && sameIdentity(owner, current); }
    catch (error) { if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false; throw ioError(); }
  };
  return Object.freeze({
    path, isCurrent,
    assertCurrent(): void { if (!isCurrent()) throw ioError(); },
    removeEmpty(): void {
      if (!isCurrent()) { released = true; return; }
      try { rmdirSync(path); released = true; }
      catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') released = true;
        else if (!['ENOTEMPTY', 'EEXIST'].includes(code ?? '')) throw ioError();
      }
    },
  });
}
