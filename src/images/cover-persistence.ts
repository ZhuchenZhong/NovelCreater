import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/domain.js';
import type { Project } from '../core/types.js';
import { resolveImageTarget } from './context.js';
import { storedImageOutput, imageOutputBytes } from './persistence.js';
import { preparedCoverComposition, registerCoverSource } from './cover-admission.js';
import type { PreparedCoverComposition } from './cover-admission.js';
import { validateCoverResult } from './cover-contract.js';
import { imageTaskHash as hash, imageBytesHash, imageId, imageInteger, imageKeys, imageDigest, imageTaskFail as fail } from './domain.js';
import type { ImageBinding } from './types.js';
import type { CoverBinding, CoverComposition, CoverCompositionBytes, CoverCompositionPage, CoverCompositionQuery,
  CoverSourceSelection, CoverPreparedSource, CoverWorkspace, CoverSource } from './cover-types.js';

/** Local derived artwork follows ordinary project restore semantics. The
 * automatic recovery point preserves displaced versions; none is a paid row. */
export const COVER_SCHEMA = `
CREATE TABLE IF NOT EXISTS cover_compositions (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), source TEXT NOT NULL,
 manifest TEXT NOT NULL, manifest_hash TEXT NOT NULL, created_at INTEGER NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS cover_compositions_by_project ON cover_compositions(project_id,created_at,id);
CREATE TABLE IF NOT EXISTS cover_asset_bytes (
 composition_id TEXT PRIMARY KEY REFERENCES cover_compositions(id), project_id TEXT NOT NULL,
 hash TEXT NOT NULL, data_base64 TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS cover_bindings (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), composition_id TEXT NOT NULL REFERENCES cover_compositions(id),
 revision INTEGER NOT NULL, adopted_at INTEGER NOT NULL, UNIQUE(project_id,revision)
) STRICT;
`;
export const COVER_PORTABLE_TABLES = ['cover_compositions', 'cover_asset_bytes', 'cover_bindings'] as const;
type Row = Record<string, unknown>;
const parse = <T>(v: unknown): T => JSON.parse(String(v)) as T;
function composition(row: Row): CoverComposition {
  return { id: String(row.id), projectId: String(row.project_id), source: parse(row.source), manifest: parse(row.manifest),
    manifestHash: String(row.manifest_hash), createdAt: Number(row.created_at) };
}
function binding(row: Row): CoverBinding {
  return { id: String(row.id), projectId: String(row.project_id), compositionId: String(row.composition_id), revision: Number(row.revision), adoptedAt: Number(row.adopted_at) };
}
function imageBinding(row: Row): ImageBinding {
  return { id: String(row.id), projectId: String(row.project_id), targetKey: String(row.target_key), target: parse(row.target),
    outputId: String(row.output_id), reviewId: String(row.review_id), revision: Number(row.revision), adoptedAt: Number(row.adopted_at) };
}
export function storedCoverComposition(db: DatabaseSync, projectId: string, id: string): CoverComposition {
  imageId(projectId); imageId(id);
  const row = db.prepare('SELECT * FROM cover_compositions WHERE project_id=? AND id=?').get(projectId, id);
  if (!row) fail('COVER_NOT_FOUND'); return composition(row);
}
export function storedCoverBytes(db: DatabaseSync, projectId: string, id: string): CoverCompositionBytes {
  const value = storedCoverComposition(db, projectId, id);
  const row = db.prepare('SELECT * FROM cover_asset_bytes WHERE project_id=? AND composition_id=?').get(projectId, id);
  if (!row || typeof row.data_base64 !== 'string' || row.data_base64.length > 4 * Math.ceil(16 * 1024 * 1024 / 3)) fail('COVER_OUTPUT_INVALID');
  const bytes = Buffer.from(row.data_base64, 'base64');
  if (bytes.toString('base64') !== row.data_base64 || bytes.length !== value.manifest.view.bytes
    || imageBytesHash(bytes) !== row.hash || row.hash !== value.manifest.view.hash) fail('COVER_OUTPUT_INVALID');
  return { compositionId: id, hash: String(row.hash), mimeType: 'image/png', data: bytes };
}
export interface CoverPersistenceHost { project(id: string): Project; now(): number; assertAvailable(id: string): void; generation(id: string): number }
export class CoverPersistence {
  constructor(readonly db: DatabaseSync, readonly host: CoverPersistenceHost) {}
  private write(): void { if (!this.db.isTransaction) fail('COVER_TRANSACTION_REQUIRED'); }
  workspace(projectId: string): CoverWorkspace {
    const project = this.host.project(projectId);
    const br = this.db.prepare("SELECT * FROM image_bindings WHERE project_id=? AND target_key='cover' ORDER BY revision DESC LIMIT 1").get(projectId);
    const cr = this.db.prepare('SELECT * FROM cover_bindings WHERE project_id=? ORDER BY revision DESC LIMIT 1').get(projectId);
    const backgroundBinding = br ? imageBinding(br) : null, bound = cr ? binding(cr) : null;
    const current = bound ? storedCoverComposition(this.db, projectId, bound.compositionId) : null;
    let currentTarget: CoverWorkspace['currentTarget'] = null;
    try { currentTarget = resolveImageTarget(this.db, project, { kind: 'cover' }) as CoverWorkspace['currentTarget']; }
    catch (error) { if (!(error instanceof DomainError) || !['IMAGE_COVER_DESIGN_REQUIRED', 'IMAGE_TARGET_CHANGED', 'CREATION_INPUT_CHANGED'].includes(error.code)) throw error; }
    const targetHash = currentTarget ? hash(currentTarget) : null;
    const status = !currentTarget ? 'design-required' : !backgroundBinding ? 'background-required'
      : hash(backgroundBinding.target) !== targetHash ? 'background-stale' : 'ready';
    return { currentTarget, targetHash, backgroundBinding, binding: bound, composition: current, restorationGeneration: this.host.generation(projectId),
      compositionCurrent: status === 'ready' && !!current && hash(current.source.binding) === hash(backgroundBinding) && current.source.targetHash === targetHash,
      status };
  }
  prepare(projectId: string, selection: CoverSourceSelection): CoverPreparedSource {
    this.host.assertAvailable(projectId); imageKeys(selection, ['outputId', 'expectedBackgroundRevision', 'targetHash']);
    imageId(selection.outputId); imageInteger(selection.expectedBackgroundRevision, 1); imageDigest(selection.targetHash);
    const state = this.workspace(projectId), b = state.backgroundBinding;
    if (state.status !== 'ready' || !state.currentTarget || !b || b.outputId !== selection.outputId
      || b.revision !== selection.expectedBackgroundRevision || state.targetHash !== selection.targetHash) fail('COVER_SOURCE_CHANGED');
    const output = storedImageOutput(this.db, projectId, b.outputId), raw = imageOutputBytes(this.db, projectId, b.outputId, 'raw');
    if (hash(output.target) !== state.targetHash || raw.hash !== output.artifact.rawHash) fail('COVER_SOURCE_CHANGED');
    return registerCoverSource({ projectId, source: { target: state.currentTarget, targetHash: state.targetHash!, binding: b,
      outputId: b.outputId, rawHash: raw.hash }, raw: raw.data, format: output.artifact.format, restorationGeneration: this.host.generation(projectId) });
  }
  private assertCurrent(projectId: string, source: CoverSource): void {
    this.host.assertAvailable(projectId); const state = this.workspace(projectId);
    if (state.status !== 'ready' || state.targetHash !== source.targetHash || hash(state.backgroundBinding) !== hash(source.binding)) fail('COVER_SOURCE_CHANGED');
  }
  save(projectId: string, capability: PreparedCoverComposition): CoverComposition {
    this.write(); const { input, result } = preparedCoverComposition(capability, projectId);
    this.assertCurrent(projectId, input.source);
    if (this.host.generation(projectId) !== input.restorationGeneration) fail('COVER_SOURCE_CHANGED');
    const raw = imageOutputBytes(this.db, projectId, input.source.outputId, 'raw');
    if (raw.hash !== input.source.rawHash || !Buffer.from(raw.data).equals(input.raw)) fail('COVER_SOURCE_CHANGED');
    validateCoverResult(result, raw.data, input.format, result.manifest.recipe);
    const output = storedImageOutput(this.db, projectId, input.source.outputId);
    if (result.manifest.background.preparedHash !== output.artifact.view.hash) fail('COVER_OUTPUT_INVALID');
    const value: CoverComposition = { id: randomUUID(), projectId, source: input.source, manifest: result.manifest, manifestHash: result.manifestHash, createdAt: this.host.now() };
    imageInteger(value.createdAt);
    this.db.prepare('INSERT INTO cover_compositions VALUES(?,?,?,?,?,?)').run(value.id, projectId, JSON.stringify(value.source), JSON.stringify(value.manifest), value.manifestHash, value.createdAt);
    this.db.prepare('INSERT INTO cover_asset_bytes VALUES(?,?,?,?)').run(value.id, projectId, value.manifest.view.hash, result.dataBase64);
    return value;
  }
  get(projectId: string, id: string): CoverComposition { this.host.project(projectId); return storedCoverComposition(this.db, projectId, id); }
  bytes(projectId: string, id: string): CoverCompositionBytes { this.host.project(projectId); return storedCoverBytes(this.db, projectId, id); }
  list(projectId: string, query: CoverCompositionQuery = {}): CoverCompositionPage {
    this.host.project(projectId); imageKeys(query, [], ['limit', 'before']); const limit = query.limit ?? 20; imageInteger(limit, 1, 100);
    let before: { createdAt: number; id: string } | undefined;
    if (query.before !== undefined) { const cursor = query.before; imageKeys(cursor, ['createdAt', 'id']); imageInteger(cursor.createdAt); imageId(cursor.id); before = { createdAt: cursor.createdAt, id: cursor.id }; }
    const rows = before === undefined ? this.db.prepare('SELECT * FROM cover_compositions WHERE project_id=? ORDER BY created_at DESC,id DESC LIMIT ?').all(projectId, limit + 1)
      : this.db.prepare('SELECT * FROM cover_compositions WHERE project_id=? AND (created_at<? OR (created_at=? AND id<?)) ORDER BY created_at DESC,id DESC LIMIT ?').all(projectId, before.createdAt, before.createdAt, before.id, limit + 1);
    const items = rows.slice(0, limit).map(composition), last = items.at(-1);
    return { items, nextCursor: rows.length > limit && last ? { createdAt: last.createdAt, id: last.id } : null };
  }
  adopt(projectId: string, input: { compositionId: string; expectedRevision: number; expectedGeneration: number }): CoverBinding {
    this.write(); imageKeys(input, ['compositionId', 'expectedRevision', 'expectedGeneration']); imageId(input.compositionId); imageInteger(input.expectedRevision, 0, Number.MAX_SAFE_INTEGER - 1);
    imageInteger(input.expectedGeneration);
    if (this.host.generation(projectId) !== input.expectedGeneration) fail('COVER_SOURCE_CHANGED');
    const value = this.get(projectId, input.compositionId); this.assertCurrent(projectId, value.source);
    const state = this.workspace(projectId);
    if ((state.binding?.revision ?? 0) !== input.expectedRevision) fail('COVER_BINDING_CONFLICT');
    const next = { id: randomUUID(), projectId, compositionId: value.id, revision: input.expectedRevision + 1, adoptedAt: this.host.now() };
    imageInteger(next.adoptedAt); this.db.prepare('INSERT INTO cover_bindings VALUES(?,?,?,?,?)').run(next.id, projectId, next.compositionId, next.revision, next.adoptedAt); return next;
  }
}
/** Structural/provenance checks plus a private proof of full pixel decoding.
 * Restoring stored typography never rerenders it with the current platform. */
export function validateCoverArchive(db: DatabaseSync, projectId: string, verified?: (value: CoverComposition) => void): void {
  const ids = new Set<string>();
  for (const row of db.prepare('SELECT * FROM cover_compositions WHERE project_id=? ORDER BY id').iterate(projectId)) {
    const value = composition(row); imageId(value.id); imageInteger(value.createdAt); imageDigest(value.manifestHash);
    imageKeys(value.source, ['target', 'targetHash', 'binding', 'outputId', 'rawHash']); imageDigest(value.source.targetHash); imageDigest(value.source.rawHash);
    const source = value.source, original = db.prepare('SELECT * FROM image_bindings WHERE project_id=? AND id=?').get(projectId, source.binding.id);
    if (!original || hash(imageBinding(original)) !== hash(source.binding) || source.binding.targetKey !== 'cover' || source.target.kind !== 'cover'
      || source.target.projectId !== projectId || hash(source.target) !== source.targetHash || hash(source.binding.target) !== source.targetHash || source.binding.outputId !== source.outputId) fail('COVER_ARCHIVE_SOURCE');
    const output = storedImageOutput(db, projectId, source.outputId), raw = imageOutputBytes(db, projectId, source.outputId, 'raw'), bytes = storedCoverBytes(db, projectId, value.id);
    if (hash(output.target) !== source.targetHash || source.rawHash !== raw.hash || value.manifest.background.preparedHash !== output.artifact.view.hash) fail('COVER_ARCHIVE_SOURCE');
    validateCoverResult({ manifest: value.manifest, manifestHash: value.manifestHash, dataBase64: Buffer.from(bytes.data).toString('base64') }, raw.data, output.artifact.format, value.manifest.recipe, true);
    if (!verified) fail('COVER_OUTPUT_VERIFICATION_REQUIRED'); verified(value); ids.add(value.id);
  }
  if (Number(db.prepare('SELECT COUNT(*) n FROM cover_asset_bytes WHERE project_id=?').get(projectId)!.n) !== ids.size) fail('COVER_ARCHIVE_CONFLICT');
  for (const row of db.prepare('SELECT composition_id FROM cover_asset_bytes WHERE project_id=?').iterate(projectId)) if (!ids.has(String(row.composition_id))) fail('COVER_ARCHIVE_CONFLICT');
  let revision = 0;
  for (const row of db.prepare('SELECT * FROM cover_bindings WHERE project_id=? ORDER BY revision').iterate(projectId)) {
    const value = binding(row); imageId(value.id); imageInteger(value.adoptedAt);
    if (!ids.has(value.compositionId) || value.revision !== ++revision) fail('COVER_ARCHIVE_CONFLICT');
  }
}
