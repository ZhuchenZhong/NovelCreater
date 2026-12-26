import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { storedCoverBytes, storedCoverComposition } from '../images/cover-persistence.js';
import type { CoverComposition } from '../images/cover-types.js';
import { imageTaskHash } from '../images/domain.js';
import { prepareImage, ImageRuntimeError } from '../materials/image-host.js';
import { IMAGE_LIMITS } from '../materials/image-types.js';
import type { BackupFileOptions } from './types.js';

export function requireCoverFileApi(db: DatabaseSync, projectId: string): void {
  if (db.prepare('SELECT 1 FROM cover_compositions WHERE project_id=? LIMIT 1').get(projectId)
    || db.prepare('SELECT 1 FROM cover_asset_bytes WHERE project_id=? LIMIT 1').get(projectId))
    throw new DomainError('BACKUP_FILE_REQUIRED', 'Cover compositions require the asynchronous backup file API.');
}
/** Decode the stored immutable PNG; never recompute typography using another
 * operating system or replace the archived font/runtime provenance. */
export async function verifyArchivedCovers(db: DatabaseSync, projectId: string, options: BackupFileOptions,
  deadline: number): Promise<(value: CoverComposition) => void> {
  const verified = new Map<string, string>();
  const cancelled = () => { if (options.signal?.aborted) throw new DomainError('BACKUP_CANCELLED', 'Cover validation cancelled before commit.'); };
  for (const row of db.prepare('SELECT id FROM cover_compositions WHERE project_id=? ORDER BY id').iterate(projectId)) {
    cancelled(); const value = storedCoverComposition(db, projectId, String(row.id)), bytes = storedCoverBytes(db, projectId, value.id);
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) throw new DomainError('BACKUP_COVER_TIMEOUT', 'Cover validation exceeded the shared backup deadline.');
    let parsed;
    try { parsed = await prepareImage(bytes.data, 'png', { signal: options.signal, timeoutMs: Math.min(IMAGE_LIMITS.timeoutMs, remaining) }); }
    catch (error) {
      cancelled(); if (error instanceof ImageRuntimeError) throw new DomainError(`BACKUP_${error.code}`, 'Stored cover pixels could not be decoded.');
      throw new DomainError('INVALID_BACKUP', 'Stored cover pixels could not be decoded.');
    }
    cancelled(); if (performance.now() >= deadline) throw new DomainError('BACKUP_COVER_TIMEOUT', 'Cover validation exceeded the shared backup deadline.');
    if (parsed.status !== 'prepared' || parsed.rawHash !== value.manifest.view.hash || parsed.source.width !== value.manifest.view.width
      || parsed.source.height !== value.manifest.view.height || parsed.source.orientation !== 1)
      throw new DomainError('INVALID_BACKUP', 'Stored cover pixels do not match their immutable manifest.');
    verified.set(value.id, imageTaskHash(value));
  }
  cancelled(); return value => { if (verified.get(value.id) !== imageTaskHash(value)) throw new DomainError('INVALID_BACKUP', 'Cover validation does not match the stored composition.'); };
}
