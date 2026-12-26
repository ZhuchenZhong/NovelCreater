import type { DatabaseSync } from 'node:sqlite';
import type { MaterialVersion, MaterialVersionRef } from './types.js';
import { validateMaterialRef, validateMaterialVersion } from './domain.js';
import { materialFail as fail } from './parser.js';
import { isDocumentExtraction, isImageExtraction } from './image-material.js';

type Row = Record<string, unknown>;

/** Shared immutable row checks. No artifact or content bytes are read here. */
export function materialVersionFromRow(row: Row, projectId: string, ref: MaterialVersionRef): MaterialVersion {
  validateMaterialRef(ref);
  let value: unknown;
  try { value = JSON.parse(String(row.payload)); } catch { return fail('INVALID_MATERIAL'); }
  validateMaterialVersion(value);
  if (row.project_id !== projectId || row.material_id !== ref.materialId || row.version !== ref.version
    || value.projectId !== projectId || value.materialId !== ref.materialId || value.version !== ref.version || value.hash !== ref.hash
    || row.hash !== value.hash || row.previous_hash !== (value.previous?.hash ?? null) || row.raw_hash !== value.rawHash
    || row.text_hash !== (value.extraction.status === 'ready' ? value.extraction.textHash : null) || row.created_at !== value.createdAt) fail('INVALID_MATERIAL');
  return value;
}

/** Checks the index's exact references and declared lengths, without selecting
 * base64, extracted text, PNG bytes, or the potentially large document segment
 * manifest. This does not revalidate content or establish parser provenance.
 * Actual source reads and archive admission still use the full validators. */
export function materialMetadataFromRow(db: DatabaseSync, projectId: string, row: Row): MaterialVersion {
  const ref = { materialId: String(row.material_id), version: Number(row.version), hash: String(row.hash) };
  const value = materialVersionFromRow(row, projectId, ref);
  if (value.previous) {
    const previous = db.prepare('SELECT hash FROM material_versions WHERE project_id=? AND material_id=? AND version=?')
      .get(projectId, value.previous.materialId, value.previous.version);
    if (!previous || previous.hash !== value.previous.hash) fail('INVALID_MATERIAL');
  }
  const raw = db.prepare("SELECT bytes FROM material_blobs WHERE project_id=? AND kind='raw' AND hash=?").get(projectId, value.rawHash);
  if (!raw || raw.bytes !== value.rawBytes) fail('INVALID_MATERIAL');
  const extraction = value.extraction;
  if (extraction.status === 'ready') {
    const text = db.prepare("SELECT bytes FROM material_blobs WHERE project_id=? AND kind='text' AND hash=?").get(projectId, extraction.textHash);
    if (!text || text.bytes !== extraction.textBytes) fail('INVALID_MATERIAL');
  }
  if (isDocumentExtraction(extraction) && extraction.status !== 'unprocessed') {
    const artifact = db.prepare('SELECT format,recipe,raw_hash,text_hash FROM material_extractions WHERE project_id=? AND hash=?')
      .get(projectId, extraction.artifactHash);
    if (!artifact || artifact.format !== value.format || artifact.recipe !== extraction.recipe || artifact.raw_hash !== value.rawHash
      || artifact.text_hash !== (extraction.status === 'ready' ? extraction.textHash : null)) fail('INVALID_MATERIAL');
  }
  if (isImageExtraction(extraction)) {
    const artifact = db.prepare('SELECT format,recipe,raw_hash,view_hash FROM material_images WHERE project_id=? AND hash=?')
      .get(projectId, extraction.artifactHash);
    if (!artifact || artifact.format !== value.format || artifact.recipe !== extraction.recipe || artifact.raw_hash !== value.rawHash
      || artifact.view_hash !== (extraction.status === 'prepared' ? extraction.view.hash : null)) fail('INVALID_MATERIAL');
    if (extraction.status === 'prepared') {
      const view = db.prepare('SELECT bytes FROM material_image_views WHERE project_id=? AND hash=?').get(projectId, extraction.view.hash);
      if (!view || view.bytes !== extraction.view.bytes) fail('INVALID_MATERIAL');
    }
  }
  return value;
}
