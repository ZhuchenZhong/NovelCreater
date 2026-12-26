import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { DomainError } from '../core/domain.js';
import { storedImageOutput, imageOutputBytes } from '../images/persistence.js';
import type { ReceivedImageOutput } from '../images/types.js';
import { imageTaskHash } from '../images/domain.js';
import { prepareImage, ImageRuntimeError } from '../materials/image-host.js';
import { imageArtifact, imageArtifactHash } from '../materials/image-contract.js';
import { IMAGE_LIMITS } from '../materials/image-types.js';
import type { BackupFileOptions } from './types.js';

function invalid(): never { throw new DomainError('INVALID_BACKUP', 'A received image does not match its archived original and preview.'); }
function cancelled(options: BackupFileOptions): void {
  if (options.signal?.aborted) throw new DomainError('BACKUP_CANCELLED', 'The backup operation was cancelled before commit.');
}
export function requireImageTaskFileApi(db: DatabaseSync, projectId: string): void {
  if (db.prepare('SELECT 1 FROM image_received_outputs WHERE project_id=? LIMIT 1').get(projectId)
    || db.prepare('SELECT 1 FROM image_asset_bytes WHERE project_id=? LIMIT 1').get(projectId))
    throw new DomainError('BACKUP_FILE_REQUIRED', 'Received images require the asynchronous backup file API.');
}

/** Re-decode every received original in an isolated worker, using the same total
 * deadline as document/material replay. The capability remains in this closure;
 * neither a JSON flag nor matching hashes alone can certify decoded pixels. */
export async function verifyArchivedImageOutputs(db: DatabaseSync, projectId: string, options: BackupFileOptions,
  deadline: number): Promise<(output: ReceivedImageOutput) => void> {
  const verified = new Map<string, string>();
  for (const row of db.prepare('SELECT id FROM image_received_outputs WHERE project_id=? ORDER BY id').iterate(projectId)) {
    cancelled(options);
    let output: ReceivedImageOutput, raw: ReturnType<typeof imageOutputBytes>, view: ReturnType<typeof imageOutputBytes>;
    try {
      output = storedImageOutput(db, projectId, String(row.id));
      raw = imageOutputBytes(db, projectId, output.id, 'raw'); view = imageOutputBytes(db, projectId, output.id, 'view');
    } catch { invalid(); }
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) throw new DomainError('BACKUP_IMAGE_TIMEOUT', 'Image validation exceeded the total backup validation deadline.');
    let parsed: Awaited<ReturnType<typeof prepareImage>>;
    try { parsed = await prepareImage(raw.data, output.artifact.format, { signal: options.signal, timeoutMs: Math.min(IMAGE_LIMITS.timeoutMs, remaining) }); }
    catch (error) {
      cancelled(options);
      if (error instanceof ImageRuntimeError) throw new DomainError(`BACKUP_${error.code}`, 'The isolated image converter could not finish backup validation.');
      throw new DomainError('BACKUP_IMAGE_RUNTIME_FAILED', 'The isolated image converter failed during backup validation.');
    }
    cancelled(options);
    if (performance.now() >= deadline) throw new DomainError('BACKUP_IMAGE_TIMEOUT', 'Image validation exceeded the total backup validation deadline.');
    if (parsed.status !== 'prepared' || !isDeepStrictEqual(imageArtifact(parsed), output.artifact)
      || imageArtifactHash(output.artifact) !== output.artifactHash || !Buffer.from(parsed.dataBase64, 'base64').equals(view.data)) invalid();
    verified.set(output.id, imageTaskHash(output));
  }
  cancelled(options);
  return output => { if (verified.get(output.id) !== imageTaskHash(output)) invalid(); };
}
