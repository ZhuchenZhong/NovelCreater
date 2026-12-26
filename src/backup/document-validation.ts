import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { DomainError } from '../core/domain.js';
import { documentArtifact } from '../materials/document-artifact.js';
import { extractDocument, DocumentRuntimeError } from '../materials/document-host.js';
import { DOCUMENT_LIMITS } from '../materials/document-types.js';
import type { DocumentResult } from '../materials/document-types.js';
import { storedDocumentExtraction, storedImagePreparation } from '../materials/persistence.js';
import { prepareImage, ImageRuntimeError } from '../materials/image-host.js';
import { imageArtifact, imageArtifactHash } from '../materials/image-contract.js';
import { IMAGE_LIMITS, type ImageResult } from '../materials/image-types.js';
import type { validateMaterialArchive } from '../materials/persistence.js';
import type { BackupFileOptions } from './types.js';

type Verification = NonNullable<Parameters<typeof validateMaterialArchive>[2]>;
const TOTAL_TIMEOUT_MS = 300_000;
export function backupValidationDeadline(options: BackupFileOptions): number {
  const timeout = options.documentValidationTimeoutMs ?? TOTAL_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > TOTAL_TIMEOUT_MS)
    throw new DomainError('INVALID_BACKUP', 'Invalid material validation deadline.');
  return performance.now() + timeout;
}
function invalid(): never { throw new DomainError('INVALID_BACKUP', 'The material derivation does not match its archived original.'); }
function cancelled(options: BackupFileOptions): void {
  if (options.signal?.aborted) throw new DomainError('BACKUP_CANCELLED', 'The backup operation was cancelled before commit.');
}

/** Even raw-only runtime failures use the file path, keeping document archives
 * on one explicitly asynchronous restore surface. This is not a parsing proof. */
export function requireMaterialFileApi(db: DatabaseSync, projectId: string): void {
  if (db.prepare('SELECT 1 FROM material_extractions WHERE project_id=? LIMIT 1').get(projectId)
    || db.prepare('SELECT 1 FROM material_images WHERE project_id=? LIMIT 1').get(projectId)
    || db.prepare('SELECT 1 FROM material_image_views WHERE project_id=? LIMIT 1').get(projectId)
    || db.prepare("SELECT 1 FROM material_versions WHERE project_id=? AND json_extract(payload,'$.format') IN ('docx','pdf','png','jpeg','webp') LIMIT 1").get(projectId)) {
    throw new DomainError('BACKUP_FILE_REQUIRED', 'Document and image materials require the asynchronous backup file API.');
  }
}

/** The returned capability exists only in this call's closure; no archive field
 * or caller-supplied receipt can claim that parsing has happened. Rows are grouped
 * by raw bytes and recipe so only one full parser result stays in memory. */
export async function verifyArchivedMaterials(db: DatabaseSync, projectId: string, options: BackupFileOptions,
  deadline = backupValidationDeadline(options)): Promise<Verification> {
  // One deadline covers both kinds; a mixed archive cannot obtain another full
  // budget when it switches from document extraction to image preparation.
  const verified = new Set<string>(), verifiedImages = new Set<string>();
  let previousKey: string | undefined, parsed: DocumentResult | undefined;
  for (const row of db.prepare('SELECT hash FROM material_extractions WHERE project_id=? ORDER BY raw_hash,recipe,hash').iterate(projectId)) {
    cancelled(options);
    let stored: ReturnType<typeof storedDocumentExtraction>;
    try { stored = storedDocumentExtraction(db, projectId, String(row.hash)); } catch { invalid(); }
    const { artifact, raw, text } = stored;
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) throw new DomainError('BACKUP_DOCUMENT_TIMEOUT', 'Document validation exceeded its total deadline.');
    const key = JSON.stringify([artifact.rawHash, artifact.recipe]);
    if (key !== previousKey) {
      try { parsed = await extractDocument(raw, artifact.format, { signal: options.signal, timeoutMs: Math.min(DOCUMENT_LIMITS.timeoutMs, remaining) }); }
      catch (error) {
        cancelled(options);
        if (error instanceof DocumentRuntimeError) {
          throw new DomainError(`BACKUP_${error.code}`, 'The isolated document parser could not finish backup validation.');
        }
        throw new DomainError('BACKUP_DOCUMENT_RUNTIME_FAILED', 'The isolated document parser failed during backup validation.');
      }
      previousKey = key;
    }
    cancelled(options);
    if (performance.now() >= deadline) throw new DomainError('BACKUP_DOCUMENT_TIMEOUT', 'Document validation exceeded its total deadline.');
    if (!parsed || !isDeepStrictEqual(documentArtifact(parsed), artifact)
      || (parsed.status === 'extracted' ? parsed.text : null) !== text) invalid();
    verified.add(artifact.hash);
  }
  // Drop the last potentially large document result before decoding any image.
  parsed = undefined; previousKey = undefined;
  let image: ImageResult | undefined;
  for (const row of db.prepare('SELECT hash FROM material_images WHERE project_id=? ORDER BY raw_hash,recipe,format,hash').iterate(projectId)) {
    cancelled(options);
    let stored: ReturnType<typeof storedImagePreparation>;
    try { stored = storedImagePreparation(db, projectId, String(row.hash)); } catch { invalid(); }
    const { artifact, raw, view } = stored;
    const remaining = Math.floor(deadline - performance.now());
    if (remaining < 1) throw new DomainError('BACKUP_IMAGE_TIMEOUT', 'Material validation exceeded its total deadline.');
    // The image recipe covers all three formats. Identical bytes uploaded with
    // another declared format may legitimately yield a format-mismatch result.
    const key = JSON.stringify([artifact.rawHash, artifact.recipe, artifact.format]);
    if (key !== previousKey) {
      try { image = await prepareImage(raw, artifact.format, { signal: options.signal, timeoutMs: Math.min(IMAGE_LIMITS.timeoutMs, remaining) }); }
      catch (error) {
        cancelled(options);
        if (error instanceof ImageRuntimeError) throw new DomainError(`BACKUP_${error.code}`, 'The isolated image converter could not finish backup validation.');
        throw new DomainError('BACKUP_IMAGE_RUNTIME_FAILED', 'The isolated image converter failed during backup validation.');
      }
      previousKey = key;
    }
    cancelled(options);
    if (performance.now() >= deadline) throw new DomainError('BACKUP_IMAGE_TIMEOUT', 'Material validation exceeded its total deadline.');
    if (!image || !isDeepStrictEqual(imageArtifact(image), artifact)
      || (image.status === 'prepared' ? view === null || !Buffer.from(image.dataBase64, 'base64').equals(view) : view !== null)) invalid();
    verifiedImages.add(imageArtifactHash(artifact));
  }
  cancelled(options);
  return {
    verifyDocument: artifact => { if (!verified.has(artifact.hash)) invalid(); },
    verifyImage: artifact => { if (!verifiedImages.has(imageArtifactHash(artifact))) invalid(); },
  };
}
