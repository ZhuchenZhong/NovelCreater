import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Lease } from '../core/types.js';
import { MATERIAL_IMAGE_READ_LIMITS, MATERIAL_LIMITS, MATERIAL_PURPOSES } from './types.js';
import type { MaterialCreationBinding, MaterialEvidence, MaterialImageDelivery, MaterialImageDeliveryInput, MaterialImageReadBytes, MaterialImageView, MaterialListPage, MaterialListQuery, MaterialPersistenceHost, MaterialReadManifest, MaterialReadQuery, MaterialReadReceipt, MaterialReadScope, MaterialReadSeal, MaterialTextPage, MaterialVersion, MaterialVersionRef, SaveMaterialInput } from './types.js';
import { countCodePoints, decodeMaterial, materialBytes, materialDigest, materialFail as fail, materialHash, materialSlice, materialStable, materialUnits } from './parser.js';
import { materialExact, materialHashString, materialInteger, materialPointer, materialRef, materialString, materialVersionHash, validateMaterialBinding, validateMaterialEvidenceShape, validateMaterialInput, validateMaterialQuery, validateMaterialRef, validateMaterialScope, validateMaterialVersion } from './domain.js';
import { materialQueryResult, materialResultWindows, sameMaterialRef } from './query.js';
import { documentMaterialExtraction, validateDocumentArtifact, type DocumentExtractionArtifact } from './document-artifact.js';
import { consumePreparedDocumentMaterial, type PreparedDocumentMaterial } from './document-admission.js';
import { consumePreparedImageMaterial, type PreparedImageMaterial } from './image-admission.js';
import { IMAGE_LIMITS } from './image-types.js';
import type { ImageArtifact } from './image-types.js';
import { imageArtifactHash } from './image-contract.js';
import { defaultImageReference, imageMaterialExtraction, isDocumentExtraction, isImageExtraction, isImageFormat, validateStoredImageArtifact } from './image-material.js';
import { imageDeliveryRequest, imageRequestAnchor, storedMaterialImageDeliveries, validateImageReadAnchor, validateMaterialImageDelivery } from './image-read.js';
import { materialMetadataFromRow, materialVersionFromRow } from './metadata.js';
export { storedMaterialImageDeliveries, validateMaterialImageDelivery } from './image-read.js';

export const MATERIAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS material_blobs (
 project_id TEXT NOT NULL REFERENCES projects(id), kind TEXT NOT NULL CHECK(kind IN('raw','text')),
 hash TEXT NOT NULL, bytes INTEGER NOT NULL, payload TEXT NOT NULL,
 PRIMARY KEY(project_id,kind,hash)
) STRICT;
CREATE TABLE IF NOT EXISTS material_versions (
 project_id TEXT NOT NULL REFERENCES projects(id), material_id TEXT NOT NULL, version INTEGER NOT NULL,
 hash TEXT NOT NULL, previous_hash TEXT, raw_hash TEXT NOT NULL, text_hash TEXT,
 payload TEXT NOT NULL, created_at INTEGER NOT NULL,
 PRIMARY KEY(project_id,material_id,version), UNIQUE(project_id,material_id,hash)
) STRICT;
CREATE TABLE IF NOT EXISTS material_extractions (
 project_id TEXT NOT NULL REFERENCES projects(id), hash TEXT NOT NULL,
 format TEXT NOT NULL, recipe TEXT NOT NULL, raw_hash TEXT NOT NULL, text_hash TEXT,
 payload TEXT NOT NULL, PRIMARY KEY(project_id,hash)
) STRICT;
CREATE TABLE IF NOT EXISTS material_image_views (
 project_id TEXT NOT NULL REFERENCES projects(id), hash TEXT NOT NULL, bytes INTEGER NOT NULL, payload TEXT NOT NULL,
 PRIMARY KEY(project_id,hash)
) STRICT;
CREATE TABLE IF NOT EXISTS material_images (
 project_id TEXT NOT NULL REFERENCES projects(id), hash TEXT NOT NULL,
 format TEXT NOT NULL, recipe TEXT NOT NULL, raw_hash TEXT NOT NULL, view_hash TEXT,
 payload TEXT NOT NULL, PRIMARY KEY(project_id,hash)
) STRICT;
CREATE TABLE IF NOT EXISTS material_read_scopes (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), job_id TEXT NOT NULL REFERENCES jobs(id),
 owner_token TEXT NOT NULL, owner_fence INTEGER NOT NULL, binding_key TEXT NOT NULL,
 payload TEXT NOT NULL, sealed INTEGER NOT NULL CHECK(sealed IN(0,1)), seal_revision INTEGER, seal_hash TEXT,
 created_at INTEGER NOT NULL, UNIQUE(id,project_id), UNIQUE(project_id,job_id,binding_key)
) STRICT;
CREATE TABLE IF NOT EXISTS material_reads (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(id), scope_id TEXT NOT NULL,
 call_id TEXT NOT NULL, query TEXT NOT NULL, result TEXT NOT NULL, result_units INTEGER NOT NULL,
 result_hash TEXT NOT NULL, created_at INTEGER NOT NULL, request_anchor TEXT,
 UNIQUE(scope_id,call_id), FOREIGN KEY(scope_id,project_id) REFERENCES material_read_scopes(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS material_image_deliveries (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL REFERENCES jobs(id),
 scope_id TEXT NOT NULL, read_id TEXT NOT NULL REFERENCES material_reads(id), request_id TEXT NOT NULL,
 payload TEXT NOT NULL, hash TEXT NOT NULL, created_at INTEGER NOT NULL,
 UNIQUE(scope_id,read_id,request_id), FOREIGN KEY(scope_id,project_id) REFERENCES material_read_scopes(id,project_id)
) STRICT;
CREATE INDEX IF NOT EXISTS material_scopes_by_job ON material_read_scopes(project_id,job_id);
CREATE INDEX IF NOT EXISTS material_reads_by_scope ON material_reads(scope_id,created_at,id);
`;
type Row = Record<string, unknown>;
function parse<T>(value: unknown): T { try { return JSON.parse(String(value)) as T; } catch { return fail('INVALID_MATERIAL'); } }
const json = JSON.stringify;

export function storedImagePreparation(db: DatabaseSync, projectId: string, hash: string): { artifact: ImageArtifact; raw: Buffer; view: Buffer | null } {
  if (!materialHashString(hash)) fail('INVALID_MATERIAL');
  const row = db.prepare('SELECT * FROM material_images WHERE project_id=? AND hash=?').get(projectId, hash);
  if (!row) fail('INVALID_MATERIAL');
  const artifact = parse<ImageArtifact>(row.payload);
  const original = db.prepare("SELECT bytes,payload FROM material_blobs WHERE project_id=? AND kind='raw' AND hash=?").get(projectId, String(row.raw_hash));
  if (!original) fail('INVALID_MATERIAL');
  const raw = materialBytes(original.payload); if (raw.length !== original.bytes) fail('INVALID_MATERIAL');
  let view: Buffer | null = null;
  if (row.view_hash !== null) {
    const rendered = db.prepare('SELECT bytes,payload FROM material_image_views WHERE project_id=? AND hash=?').get(projectId, String(row.view_hash));
    if (!rendered) fail('INVALID_MATERIAL');
    view = materialBytes(rendered.payload, IMAGE_LIMITS.viewBytes); if (view.length !== rendered.bytes) fail('INVALID_MATERIAL');
  }
  try { validateStoredImageArtifact(artifact, raw, view); } catch { return fail('INVALID_MATERIAL'); }
  if (imageArtifactHash(artifact) !== hash || artifact.format !== row.format || artifact.recipe !== row.recipe || artifact.rawHash !== row.raw_hash
    || (artifact.status === 'prepared' ? artifact.view.hash : null) !== row.view_hash) fail('INVALID_MATERIAL');
  return { artifact, raw, view };
}

export function storedDocumentExtraction(db: DatabaseSync, projectId: string, hash: string): { artifact: DocumentExtractionArtifact; raw: Buffer; text: string | null } {
  if (!materialHashString(hash)) fail('INVALID_MATERIAL');
  const row = db.prepare('SELECT * FROM material_extractions WHERE project_id=? AND hash=?').get(projectId, hash);
  if (!row) fail('INVALID_MATERIAL');
  const artifact = parse<DocumentExtractionArtifact>(row.payload);
  const original = db.prepare("SELECT bytes,payload FROM material_blobs WHERE project_id=? AND kind='raw' AND hash=?").get(projectId, String(row.raw_hash));
  if (!original) fail('INVALID_MATERIAL');
  const raw = materialBytes(original.payload);
  if (raw.length !== original.bytes) fail('INVALID_MATERIAL');
  let text: string | null = null;
  if (row.text_hash !== null) {
    const extracted = db.prepare("SELECT bytes,payload FROM material_blobs WHERE project_id=? AND kind='text' AND hash=?").get(projectId, String(row.text_hash));
    if (!extracted || typeof extracted.payload !== 'string' || extracted.bytes !== Buffer.byteLength(extracted.payload)) fail('INVALID_MATERIAL');
    text = extracted.payload;
  }
  validateDocumentArtifact(artifact, raw, text);
  if (artifact.hash !== hash || artifact.rawHash !== row.raw_hash || artifact.format !== row.format || artifact.recipe !== row.recipe
      || (artifact.status === 'extracted' ? artifact.textHash : null) !== row.text_hash) fail('INVALID_MATERIAL');
  return { artifact, raw, text };
}

export function storedMaterialVersion(db: DatabaseSync, projectId: string, ref: MaterialVersionRef): MaterialVersion {
  validateMaterialRef(ref);
  const row = db.prepare('SELECT * FROM material_versions WHERE project_id=? AND material_id=? AND version=?').get(projectId, ref.materialId, ref.version);
  if (!row) fail('MATERIAL_NOT_FOUND');
  const value = materialVersionFromRow(row, projectId, ref);
  if (isDocumentExtraction(value.extraction) && value.extraction.status !== 'unprocessed') {
    const { artifact } = storedDocumentExtraction(db, projectId, value.extraction.artifactHash);
    if (artifact.format !== value.format || artifact.rawHash !== value.rawHash || artifact.rawBytes !== value.rawBytes
        || materialStable(documentMaterialExtraction(artifact)) !== materialStable(value.extraction)) fail('INVALID_MATERIAL');
  }
  if (isImageExtraction(value.extraction)) {
    const { artifact } = storedImagePreparation(db, projectId, value.extraction.artifactHash);
    if (artifact.format !== value.format || artifact.rawHash !== value.rawHash || artifact.rawBytes !== value.rawBytes
      || materialStable(imageMaterialExtraction(artifact)) !== materialStable(value.extraction)) fail('INVALID_MATERIAL');
  }
  return value;
}
export function storedMaterialText(db: DatabaseSync, version: MaterialVersion): string {
  if (isImageFormat(version.format)) fail('MATERIAL_NOT_TEXT');
  if (version.extraction.status !== 'ready') fail('MATERIAL_EXTRACTION_FAILED');
  const e = version.extraction, row = db.prepare("SELECT bytes,payload FROM material_blobs WHERE project_id=? AND kind='text' AND hash=?").get(version.projectId, e.textHash);
  if (!row || typeof row.payload !== 'string' || row.bytes !== e.textBytes || Buffer.byteLength(row.payload, 'utf8') !== e.textBytes || materialHash(row.payload) !== e.textHash || countCodePoints(row.payload) !== e.codePoints) fail('INVALID_MATERIAL');
  return row.payload;
}
export function storedMaterialBytes(db: DatabaseSync, version: MaterialVersion): Buffer {
  const row = db.prepare("SELECT bytes,payload FROM material_blobs WHERE project_id=? AND kind='raw' AND hash=?").get(version.projectId, version.rawHash);
  if (!row) fail('INVALID_MATERIAL');
  const raw = materialBytes(row.payload); if (row.bytes !== raw.length || raw.length !== version.rawBytes || materialHash(raw) !== version.rawHash) fail('INVALID_MATERIAL'); return raw;
}
export function materialScopeBasis(scope: MaterialReadScope): string {
  const { sealed: _sealed, ...body } = scope; return materialDigest(body);
}
export function replayMaterialRead(db: DatabaseSync, scope: MaterialReadScope, query: MaterialReadQuery) {
  const sources = scope.sources.map(ref => storedMaterialVersion(db, scope.projectId, ref)), texts = new Map<string, string>();
  if (query.kind === 'image' && (scope.version !== 'material-read-v2' || sources.length !== 1 || !isImageFormat(sources[0]!.format))) fail('MATERIAL_SOURCE_NOT_ALLOWED');
  return materialQueryResult(sources, version => {
    if (!texts.has(version.hash)) texts.set(version.hash, storedMaterialText(db, version)); return texts.get(version.hash)!;
  }, materialScopeBasis(scope), query, version => isDocumentExtraction(version.extraction) && version.extraction.status !== 'unprocessed'
    ? storedDocumentExtraction(db, scope.projectId, version.extraction.artifactHash).artifact : undefined);
}
function receipt(row: Row): MaterialReadReceipt {
  return { id: String(row.id), scopeId: String(row.scope_id), toolCallId: String(row.call_id), query: parse(row.query), result: parse(row.result), resultHash: String(row.result_hash), units: Number(row.result_units), createdAt: Number(row.created_at),
    ...(row.request_anchor !== null && row.request_anchor !== undefined ? { requestAnchor: parse<NonNullable<MaterialReadReceipt['requestAnchor']>>(row.request_anchor) } : {}) };
}
function receiptUnits(value: MaterialReadReceipt): number {
  const copy = { ...value }; for (let i = 0; i < 5; i++) { const next = materialUnits(copy); if (next === copy.units) return next; copy.units = next; } return fail('INVALID_MATERIAL');
}
export function storedMaterialReceipts(db: DatabaseSync, projectId: string, scopeId: string): MaterialReadReceipt[] {
  return db.prepare('SELECT * FROM material_reads WHERE scope_id=? AND project_id=? ORDER BY rowid').all(scopeId, projectId).map(receipt);
}
export function evidenceAgainst(scope: MaterialReadScope, reads: MaterialReadReceipt[], evidence: MaterialEvidence[], submission: unknown, imageDeliveries: MaterialImageDelivery[] = []): void {
  if (!Array.isArray(evidence) || evidence.length > 256 || materialUnits(evidence) > 64_000) fail('MATERIAL_EVIDENCE');
  const byId = new Map(reads.map(r => [r.id, r]));
  for (const item of evidence) {
    validateMaterialEvidenceShape(item);
    if (!scope.sources.some(ref => sameMaterialRef(ref, item.source)) || typeof materialPointer(submission, item.path) !== 'string' || !String(materialPointer(submission, item.path)).trim()) fail('MATERIAL_EVIDENCE');
    const read = byId.get(item.readId);
    if ('kind' in item) {
      if (scope.version !== 'material-read-v2' || !read || read.scopeId !== scope.id || read.result.kind !== 'image'
        || !sameMaterialRef(read.result.source, item.source) || read.result.artifactHash !== item.artifactHash || read.result.view.hash !== item.viewHash
        || !imageDeliveries.some(value => value.scopeId === scope.id && value.readId === read.id && value.viewHash === item.viewHash && value.wireHash === item.viewHash)) fail('MATERIAL_EVIDENCE');
      if (item.basis === 'user-description' && (item.end > countCodePoints(read.result.reference.description)
        || materialSlice(read.result.reference.description, item.start, item.end) !== item.quote)) fail('MATERIAL_EVIDENCE');
      continue;
    }
    if (!read || read.scopeId !== scope.id || !materialResultWindows(read.result).some(window => sameMaterialRef(window.source, item.source) && window.textHash === item.textHash
      && window.start <= item.start && window.end >= item.end && materialSlice(window.text, item.start - window.start, item.end - window.start) === item.quote)) fail('MATERIAL_EVIDENCE');
  }
}

/** Every mutation joins the caller's transaction. No filesystem I/O or model calls. */
export class MaterialPersistence {
  constructor(private readonly db: DatabaseSync, private readonly host: MaterialPersistenceHost) {}
  get(projectId: string, ref: MaterialVersionRef): MaterialVersion { this.host.project(projectId); return storedMaterialVersion(this.db, projectId, ref); }
  private heads(projectId: string): MaterialVersion[] {
    return this.db.prepare(`SELECT v.* FROM material_versions v WHERE v.project_id=? AND NOT EXISTS
      (SELECT 1 FROM material_versions n WHERE n.project_id=v.project_id AND n.material_id=v.material_id AND n.version>v.version)
      ORDER BY v.material_id COLLATE BINARY`).all(projectId).map(row => materialMetadataFromRow(this.db, projectId, row));
  }
  selected(projectId: string): MaterialVersionRef[] { this.host.project(projectId); return this.heads(projectId).filter(v => v.selected && !v.hidden).map(materialRef); }
  save(projectId: string, input: SaveMaterialInput): MaterialVersion {
    return this.saveInternal(projectId, input);
  }
  savePrepared(projectId: string, input: SaveMaterialInput, prepared: PreparedDocumentMaterial): MaterialVersion {
    return this.saveInternal(projectId, input, prepared);
  }
  savePreparedImage(projectId: string, input: SaveMaterialInput, prepared: PreparedImageMaterial): MaterialVersion {
    return this.saveInternal(projectId, input, undefined, prepared);
  }
  private saveInternal(projectId: string, input: SaveMaterialInput, prepared?: PreparedDocumentMaterial, preparedImage?: PreparedImageMaterial): MaterialVersion {
    validateMaterialInput(input); this.host.assertAvailable(projectId); this.host.project(projectId);
    let previous: MaterialVersion | null = null;
    if (input.expected) {
      previous = storedMaterialVersion(this.db, projectId, input.expected);
      const head = this.db.prepare('SELECT MAX(version) AS version FROM material_versions WHERE project_id=? AND material_id=?').get(projectId, input.materialId!)!;
      if (head.version !== previous.version) fail('MATERIAL_VERSION_CONFLICT');
    } else {
      const count = Number(this.db.prepare('SELECT COUNT(DISTINCT material_id) AS n FROM material_versions WHERE project_id=?').get(projectId)!.n);
      if (count >= MATERIAL_LIMITS.projectFiles) fail('MATERIAL_CAPACITY');
    }
    if (Number(this.db.prepare('SELECT COUNT(*) AS n FROM material_versions WHERE project_id=?').get(projectId)!.n) >= MATERIAL_LIMITS.projectVersions) fail('MATERIAL_CAPACITY');
    const replacing = input.rawBase64 !== undefined, document = input.format === 'docx' || input.format === 'pdf', image = isImageFormat(input.format);
    if (preparedImage && (!image || !replacing) || prepared && (!document || !replacing)) fail('INVALID_MATERIAL');
    if (!replacing && previous && (document || image || previous.encoding === 'binary')
      && (input.format !== previous.format || input.encoding !== previous.encoding)) fail('INVALID_MATERIAL');
    const raw = replacing ? materialBytes(input.rawBase64) : storedMaterialBytes(this.db, previous!), rawHash = materialHash(raw);
    let parsed: { extraction: MaterialVersion['extraction']; text: string | null }, artifact: DocumentExtractionArtifact | null = null;
    let imageArtifact: ImageArtifact | null = null, imageView: Buffer | null = null;
    if (image) {
      if (replacing) {
        if (!preparedImage) fail('IMAGE_PREPARATION_REQUIRED');
        const value = consumePreparedImageMaterial(preparedImage, projectId, this.host.restorationGeneration(projectId), raw, input.format as 'png' | 'jpeg' | 'webp');
        imageArtifact = value.artifact; imageView = value.view;
      } else {
        if (!previous || !isImageExtraction(previous.extraction)) fail('INVALID_MATERIAL');
        const value = storedImagePreparation(this.db, projectId, previous.extraction.artifactHash); imageArtifact = value.artifact; imageView = value.view;
      }
      parsed = { extraction: imageMaterialExtraction(imageArtifact), text: null };
    } else if (document) {
      if (replacing) {
        if (!prepared) fail('MATERIAL_PREPARATION_REQUIRED');
        const value = consumePreparedDocumentMaterial(prepared, projectId, this.host.restorationGeneration(projectId), raw, input.format as 'docx' | 'pdf');
        parsed = { extraction: value.extraction, text: value.text }; artifact = value.artifact;
      } else {
        if (prepared) fail('INVALID_MATERIAL');
        parsed = { extraction: structuredClone(previous!.extraction), text: previous!.extraction.status === 'ready' ? storedMaterialText(this.db, previous!) : null };
        if (isDocumentExtraction(previous!.extraction) && previous!.extraction.status !== 'unprocessed') artifact = storedDocumentExtraction(this.db, projectId, previous!.extraction.artifactHash).artifact;
      }
    } else {
      if (prepared) fail('INVALID_MATERIAL');
      parsed = decodeMaterial(raw, input.encoding);
    }
    if (parsed.extraction.status !== 'ready' && parsed.extraction.status !== 'prepared' && input.selected) fail('MATERIAL_EXTRACTION_FAILED');
    const acceptedTextOnly = input.acceptedTextOnly === undefined ? (!replacing ? previous?.acceptedTextOnly : undefined) : input.acceptedTextOnly ?? undefined;
    const imageReference = image ? (input.imageReference === undefined ? (!replacing ? previous?.imageReference : undefined) : input.imageReference) ?? defaultImageReference() : undefined;
    // Capacity is checked before inserting either blob; historical versions remain charged.
    const blobs = [{ kind: 'raw', hash: rawHash, bytes: raw.length, payload: raw.toString('base64'), limit: MATERIAL_LIMITS.projectRawBytes }];
    if (parsed.text !== null && parsed.extraction.status === 'ready') blobs.push({ kind: 'text', hash: parsed.extraction.textHash, bytes: parsed.extraction.textBytes, payload: parsed.text, limit: MATERIAL_LIMITS.projectTextBytes });
    for (const blob of blobs) {
      const exists = this.db.prepare('SELECT bytes,payload FROM material_blobs WHERE project_id=? AND kind=? AND hash=?').get(projectId, blob.kind, blob.hash);
      if (exists) { if (exists.bytes !== blob.bytes || exists.payload !== blob.payload) fail('INVALID_MATERIAL'); continue; }
      const total = Number(this.db.prepare('SELECT COALESCE(SUM(bytes),0) AS n FROM material_blobs WHERE project_id=? AND kind=?').get(projectId, blob.kind)!.n);
      if (total + blob.bytes > blob.limit) fail('MATERIAL_CAPACITY');
    }
    if (imageView && imageArtifact?.status === 'prepared') {
      const exists = this.db.prepare('SELECT bytes,payload FROM material_image_views WHERE project_id=? AND hash=?').get(projectId, imageArtifact.view.hash);
      if (exists) { if (exists.bytes !== imageView.length || exists.payload !== imageView.toString('base64')) fail('INVALID_MATERIAL'); }
      else if (Number(this.db.prepare('SELECT COALESCE(SUM(bytes),0) AS n FROM material_image_views WHERE project_id=?').get(projectId)!.n) + imageView.length > MATERIAL_LIMITS.projectImageViewBytes) fail('MATERIAL_CAPACITY');
    }
    const body: Omit<MaterialVersion, 'hash'> = { projectId, materialId: previous?.materialId ?? randomUUID(), version: (previous?.version ?? 0) + 1,
      previous: previous ? materialRef(previous) : null, filename: input.filename, title: input.title, sourceNote: input.sourceNote,
      format: input.format, encoding: input.encoding, purpose: input.purpose, selected: input.selected, hidden: input.hidden,
      rawHash, rawBytes: raw.length, extraction: parsed.extraction, createdAt: this.host.now(), ...(acceptedTextOnly ? { acceptedTextOnly: structuredClone(acceptedTextOnly) } : {}),
      ...(imageReference ? { imageReference: structuredClone(imageReference) } : {}) };
    const value: MaterialVersion = { ...body, hash: materialVersionHash(body) }; validateMaterialVersion(value);
    for (const blob of blobs) this.db.prepare('INSERT INTO material_blobs VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING').run(projectId, blob.kind, blob.hash, blob.bytes, blob.payload);
    if (artifact) {
      const existing = this.db.prepare('SELECT payload FROM material_extractions WHERE project_id=? AND hash=?').get(projectId, artifact.hash);
      if (existing && materialStable(parse(existing.payload)) !== materialStable(artifact)) fail('INVALID_MATERIAL');
      this.db.prepare('INSERT INTO material_extractions VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING').run(projectId, artifact.hash, artifact.format, artifact.recipe,
        artifact.rawHash, artifact.status === 'extracted' ? artifact.textHash : null, json(artifact));
    }
    if (imageArtifact) {
      const hash = imageArtifactHash(imageArtifact), existing = this.db.prepare('SELECT payload FROM material_images WHERE project_id=? AND hash=?').get(projectId, hash);
      if (existing && materialStable(parse(existing.payload)) !== materialStable(imageArtifact)) fail('INVALID_MATERIAL');
      if (imageView && imageArtifact.status === 'prepared') this.db.prepare('INSERT INTO material_image_views VALUES (?,?,?,?) ON CONFLICT DO NOTHING').run(projectId, imageArtifact.view.hash, imageView.length, imageView.toString('base64'));
      this.db.prepare('INSERT INTO material_images VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING').run(projectId, hash, imageArtifact.format, imageArtifact.recipe,
        imageArtifact.rawHash, imageArtifact.status === 'prepared' ? imageArtifact.view.hash : null, json(imageArtifact));
    }
    this.db.prepare('INSERT INTO material_versions VALUES (?,?,?,?,?,?,?,?,?)').run(projectId, value.materialId, value.version, value.hash, value.previous?.hash ?? null, rawHash,
      value.extraction.status === 'ready' ? value.extraction.textHash : null, json(value), value.createdAt);
    return value;
  }
  list(projectId: string, query: MaterialListQuery = {}): MaterialListPage {
    this.host.project(projectId); materialExact(query, [], ['query', 'purpose', 'selected', 'includeHidden', 'limit', 'cursor']);
    if (query.selected !== undefined && typeof query.selected !== 'boolean' || query.includeHidden !== undefined && typeof query.includeHidden !== 'boolean'
      || query.purpose !== undefined && !MATERIAL_PURPOSES.includes(query.purpose as never)) fail('INVALID_MATERIAL_QUERY');
    const heads = this.heads(projectId), sources = heads.filter(v => (query.includeHidden || !v.hidden) && (query.selected === undefined || v.selected === query.selected));
    const { selected: _selected, includeHidden: _hidden, ...readQuery } = query;
    const result = materialQueryResult(sources, () => fail('INVALID_MATERIAL_QUERY'), materialDigest({ projectId, heads: heads.map(materialRef), generation: this.host.restorationGeneration(projectId), selected: query.selected ?? null, hidden: !!query.includeHidden }), { kind: 'list', ...readQuery });
    if (result.kind !== 'list') return fail('INVALID_MATERIAL_QUERY');
    const { kind: _kind, ...page } = result; return page;
  }
  text(projectId: string, ref: MaterialVersionRef, offset: number, limit: number = MATERIAL_LIMITS.textCodePoints): MaterialTextPage {
    const version = this.get(projectId, ref), result = materialQueryResult([version], v => storedMaterialText(this.db, v), '', { kind: 'text', source: ref, offset, limit },
      v => isDocumentExtraction(v.extraction) && v.extraction.status !== 'unprocessed' ? storedDocumentExtraction(this.db, projectId, v.extraction.artifactHash).artifact : undefined);
    if (result.kind !== 'text') return fail('INVALID_MATERIAL_QUERY'); const { kind: _kind, ...page } = result; return page;
  }
  original(projectId: string, ref: MaterialVersionRef): Uint8Array { return storedMaterialBytes(this.db, this.get(projectId, ref)); }
  image(projectId: string, ref: MaterialVersionRef): MaterialImageView {
    const version = this.get(projectId, ref); if (!isImageExtraction(version.extraction)) fail('MATERIAL_NOT_IMAGE');
    const { artifact } = storedImagePreparation(this.db, projectId, version.extraction.artifactHash);
    return { source: materialRef(version), artifactHash: version.extraction.artifactHash, artifact };
  }
  imageBytes(projectId: string, ref: MaterialVersionRef): Uint8Array {
    const version = this.get(projectId, ref); if (!isImageExtraction(version.extraction)) fail('MATERIAL_NOT_IMAGE');
    const { view } = storedImagePreparation(this.db, projectId, version.extraction.artifactHash);
    if (!view) fail('MATERIAL_IMAGE_NOT_PREPARED'); return view;
  }
  scope(projectId: string, id: string): MaterialReadScope {
    this.host.project(projectId);
    const row = this.db.prepare('SELECT payload,sealed FROM material_read_scopes WHERE id=? AND project_id=?').get(id, projectId); if (!row) fail('MATERIAL_SCOPE_NOT_FOUND');
    const value = parse<MaterialReadScope>(row.payload); validateMaterialScope(value);
    if (value.id !== id || value.projectId !== projectId || value.sealed) fail('INVALID_MATERIAL_SCOPE');
    return { ...value, sealed: !!row.sealed };
  }
  manifest(projectId: string, id: string): MaterialReadManifest {
    const scope = this.scope(projectId, id);
    return { scope, reads: storedMaterialReceipts(this.db, projectId, id), ...(scope.version === 'material-read-v2' ? { imageDeliveries: storedMaterialImageDeliveries(this.db, projectId, id) } : {}) };
  }
  private current(lease: Lease, id: string): MaterialReadScope {
    this.host.assertLease(lease);
    const row = this.db.prepare('SELECT * FROM material_read_scopes WHERE id=? AND project_id=? AND job_id=?').get(id, lease.projectId, lease.jobId);
    if (!row || row.owner_token !== lease.token || row.owner_fence !== lease.fence) fail('MATERIAL_SCOPE_OWNER');
    const scope = this.scope(lease.projectId, id);
    if (scope.sealed || scope.generation !== this.host.restorationGeneration(lease.projectId)) fail('MATERIAL_SCOPE_CHANGED');
    const sources = this.host.assertCreationScope(lease, scope.binding);
    if (materialStable(sources) !== materialStable(scope.sources) || row.binding_key !== materialDigest(scope.binding)) fail('MATERIAL_SCOPE_CHANGED');
    return scope;
  }
  begin(lease: Lease, binding: MaterialCreationBinding): MaterialReadScope {
    validateMaterialBinding(binding); this.host.assertLease(lease);
    const sources = structuredClone(this.host.assertCreationScope(lease, binding)), bindingKey = materialDigest(binding);
    const existing = this.db.prepare('SELECT id FROM material_read_scopes WHERE project_id=? AND job_id=? AND binding_key=?').get(lease.projectId, lease.jobId, bindingKey);
    if (existing) return this.current(lease, String(existing.id));
    const { pageItems, pageUnits, textCodePoints, reads, readUnits } = MATERIAL_LIMITS;
    const scope: MaterialReadScope = { version: this.host.creationScopeVersion?.(lease, binding) ?? 'material-read-v1', id: randomUUID(), projectId: lease.projectId, jobId: lease.jobId, binding: structuredClone(binding), sources,
      generation: this.host.restorationGeneration(lease.projectId), createdAt: this.host.now(), sealed: false, limits: { pageItems, pageUnits, textCodePoints, reads, readUnits } };
    validateMaterialScope(scope); for (const ref of sources) storedMaterialVersion(this.db, lease.projectId, ref);
    this.db.prepare('INSERT INTO material_read_scopes VALUES (?,?,?,?,?,?,?,0,NULL,NULL,?)').run(scope.id, scope.projectId, scope.jobId, lease.token, lease.fence, bindingKey, json(scope), scope.createdAt);
    return scope;
  }
  read(lease: Lease, scopeId: string, toolCallId: string, query: MaterialReadQuery): MaterialReadReceipt {
    validateMaterialQuery(query); if (!materialString(toolCallId, 200)) fail('INVALID_MATERIAL_QUERY');
    const scope = this.current(lease, scopeId);
    const previous = this.db.prepare('SELECT * FROM material_reads WHERE scope_id=? AND call_id=?').get(scopeId, toolCallId);
    if (previous) { const saved = receipt(previous); if (materialStable(saved.query) !== materialStable(query)) fail('MATERIAL_CALL_CONFLICT'); return saved; }
    const totals = this.db.prepare('SELECT COUNT(*) AS n,COALESCE(SUM(result_units),0) AS units FROM material_reads WHERE scope_id=?').get(scopeId)!;
    if (Number(totals.n) >= scope.limits.reads) fail('MATERIAL_READ_BUDGET');
    const result = replayMaterialRead(this.db, scope, query), value: MaterialReadReceipt = { id: randomUUID(), scopeId, toolCallId, query: structuredClone(query), result, resultHash: materialDigest(result), units: 0, createdAt: this.host.now(),
      ...(result.kind === 'image' ? { requestAnchor: imageRequestAnchor(this.db, scope.projectId, scope.jobId) } : {}) };
    value.units = receiptUnits(value);
    if (value.units > scope.limits.pageUnits || value.units + Number(totals.units) > scope.limits.readUnits) fail('MATERIAL_READ_BUDGET');
    this.db.prepare('INSERT INTO material_reads(id,project_id,job_id,scope_id,call_id,query,result,result_units,result_hash,created_at,request_anchor) VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(value.id, lease.projectId, lease.jobId, scopeId, toolCallId, json(query), json(result), value.units, value.resultHash, value.createdAt, value.requestAnchor ? json(value.requestAnchor) : null);
    if (result.kind === 'image') {
      // The caller's read transaction commits the receipt and its position together.
      // No global event sequence enters the receipt or its immutable hash.
      this.db.prepare('INSERT INTO events(project_id,job_id,type,data,created_at) VALUES (?,?,?,?,?)').run(lease.projectId, lease.jobId, 'material.image-read',
        json({ scopeId, readId: value.id, toolCallId, resultHash: value.resultHash, requestAnchor: value.requestAnchor }), value.createdAt);
    }
    return value;
  }
  imageForRead(lease: Lease, scopeId: string, readId: string): MaterialImageReadBytes {
    const scope = this.current(lease, scopeId), read = storedMaterialReceipts(this.db, lease.projectId, scopeId).find(value => value.id === readId);
    if (!read || read.result.kind !== 'image' || read.query.kind !== 'image' || materialDigest(read.result) !== read.resultHash
      || materialStable(replayMaterialRead(this.db, scope, read.query)) !== materialStable(read.result)) fail('MATERIAL_SOURCE_NOT_ALLOWED');
    validateImageReadAnchor(this.db, scope, read);
    const bytes = this.imageBytes(lease.projectId, read.result.source);
    if (bytes.length > MATERIAL_IMAGE_READ_LIMITS.viewBytes || materialHash(bytes) !== read.result.view.hash) fail('MATERIAL_IMAGE_READ_LIMIT');
    return { mimeType: 'image/png', dataBase64: Buffer.from(bytes).toString('base64'), hash: read.result.view.hash };
  }
  recordImageDelivery(lease: Lease, scopeId: string, input: MaterialImageDeliveryInput): MaterialImageDelivery {
    materialExact(input, ['readId', 'requestId', 'viewHash', 'wireHash']);
    if (!materialString(input.readId, 120) || !materialString(input.requestId, 120) || !materialHashString(input.viewHash) || input.wireHash !== input.viewHash) fail('MATERIAL_IMAGE_DELIVERY');
    const scope = this.current(lease, scopeId), reads = storedMaterialReceipts(this.db, lease.projectId, scopeId), read = reads.find(value => value.id === input.readId);
    if (!read || read.result.kind !== 'image' || read.result.view.hash !== input.viewHash || !read.requestAnchor) fail('MATERIAL_IMAGE_DELIVERY');
    this.imageForRead(lease, scopeId, input.readId);
    const proof = imageDeliveryRequest(this.db, lease, input.requestId, read.requestAnchor);
    const existing = storedMaterialImageDeliveries(this.db, lease.projectId, scopeId);
    const previous = existing.find(value => value.readId === input.readId && value.requestId === input.requestId);
    if (previous) { validateMaterialImageDelivery(this.db, scope, reads, previous); return previous; }
    if (existing.length >= MATERIAL_IMAGE_READ_LIMITS.deliveries) fail('MATERIAL_READ_BUDGET');
    const body: Omit<MaterialImageDelivery, 'hash'> = { version: 'material-image-delivery-v1', id: randomUUID(), projectId: lease.projectId, jobId: lease.jobId,
      scopeId, ...structuredClone(input), requestAnchor: structuredClone(read.requestAnchor), ...proof, stage: 'response-acknowledged', createdAt: this.host.now() };
    const value = { ...body, hash: materialDigest(body) }; validateMaterialImageDelivery(this.db, scope, reads, value);
    this.db.prepare('INSERT INTO material_image_deliveries VALUES (?,?,?,?,?,?,?,?,?)').run(value.id, value.projectId, value.jobId, scopeId, value.readId, value.requestId, json(value), value.hash, value.createdAt);
    return value;
  }
  validateEvidence(lease: Lease, scopeId: string, evidence: MaterialEvidence[], submission: unknown): void {
    if (!Array.isArray(evidence) || evidence.length > 256) fail('MATERIAL_EVIDENCE');
    for (const item of evidence) validateMaterialEvidenceShape(item);
    const scope = this.current(lease, scopeId), manifest = this.manifest(lease.projectId, scopeId), reads = manifest.reads;
    // Recompute every referenced receipt against the immutable source, not the UI preview.
    const referenced = new Set(evidence?.map(e => e.readId));
    for (const read of reads) if (referenced.has(read.id) && (read.resultHash !== materialDigest(read.result) || materialStable(replayMaterialRead(this.db, scope, read.query)) !== materialStable(read.result))) fail('MATERIAL_EVIDENCE');
    for (const delivery of manifest.imageDeliveries ?? []) validateMaterialImageDelivery(this.db, scope, reads, delivery);
    evidenceAgainst(scope, reads, evidence, submission, manifest.imageDeliveries);
  }
  seal(lease: Lease, scopeId: string, binding: MaterialCreationBinding, evidence: MaterialEvidence[], submission: unknown, target: MaterialReadSeal): void {
    validateMaterialBinding(binding); materialExact(target, ['revision', 'hash']);
    if (!materialInteger(target.revision, binding.creationRevision + 1) || !materialHashString(target.hash)) fail('INVALID_MATERIAL_SCOPE');
    const scope = this.current(lease, scopeId); if (materialStable(scope.binding) !== materialStable(binding)) fail('MATERIAL_SCOPE_CHANGED');
    this.validateEvidence(lease, scopeId, evidence, submission);
    this.db.prepare('UPDATE material_read_scopes SET sealed=1,seal_revision=?,seal_hash=? WHERE id=? AND sealed=0').run(target.revision, target.hash, scopeId);
  }
}

/** Read-only archive validation. Creation replay separately validates scope admissions and sealed output revisions. */
export function validateMaterialArchive(db: DatabaseSync, projectId: string,
  options: { verifyDocument?: (artifact: DocumentExtractionArtifact, raw: Uint8Array, text: string | null) => void;
    verifyImage?: (artifact: ImageArtifact, raw: Uint8Array, view: Uint8Array | null) => void } = {}): void {
  const used = new Set<string>(); let rawBytes = 0, textBytes = 0;
  for (const row of db.prepare('SELECT * FROM material_blobs WHERE project_id=?').iterate(projectId)) {
    if (!materialHashString(row.hash) || !materialInteger(row.bytes) || typeof row.payload !== 'string') fail('INVALID_MATERIAL');
    if (row.kind === 'raw') { const raw = materialBytes(row.payload); if (raw.length !== row.bytes || materialHash(raw) !== row.hash) fail('INVALID_MATERIAL'); rawBytes += raw.length; }
    else if (row.kind === 'text') { if (Buffer.byteLength(row.payload, 'utf8') !== row.bytes || materialHash(row.payload) !== row.hash) fail('INVALID_MATERIAL'); textBytes += Number(row.bytes); }
    else fail('INVALID_MATERIAL');
  }
  if (rawBytes > MATERIAL_LIMITS.projectRawBytes || textBytes > MATERIAL_LIMITS.projectTextBytes) fail('MATERIAL_CAPACITY');
  let imageViewBytes = 0;
  for (const row of db.prepare('SELECT * FROM material_image_views WHERE project_id=?').iterate(projectId)) {
    if (!materialHashString(row.hash) || !materialInteger(row.bytes, 1, IMAGE_LIMITS.viewBytes)) fail('INVALID_MATERIAL');
    const bytes = materialBytes(row.payload, IMAGE_LIMITS.viewBytes);
    if (bytes.length !== row.bytes || materialHash(bytes) !== row.hash) fail('INVALID_MATERIAL'); imageViewBytes += bytes.length;
  }
  if (imageViewBytes > MATERIAL_LIMITS.projectImageViewBytes) fail('MATERIAL_CAPACITY');
  const checkedImages = new Set<string>(), usedImages = new Set<string>(), usedViews = new Set<string>();
  for (const row of db.prepare('SELECT hash FROM material_images WHERE project_id=?').iterate(projectId)) {
    const hash = String(row.hash), { artifact, raw, view } = storedImagePreparation(db, projectId, hash);
    if (!options.verifyImage) fail('BACKUP_FILE_REQUIRED'); options.verifyImage(artifact, raw, view); checkedImages.add(hash);
  }
  const checkedArtifacts = new Set<string>(), usedArtifacts = new Set<string>();
  for (const row of db.prepare('SELECT hash FROM material_extractions WHERE project_id=?').iterate(projectId)) {
    const { artifact, raw, text } = storedDocumentExtraction(db, projectId, String(row.hash));
    if (!options.verifyDocument) fail('BACKUP_FILE_REQUIRED');
    options.verifyDocument(artifact, raw, text); checkedArtifacts.add(artifact.hash);
  }
  const heads = new Map<string, MaterialVersionRef>(); let versions = 0;
  for (const row of db.prepare('SELECT material_id,version,hash FROM material_versions WHERE project_id=? ORDER BY material_id COLLATE BINARY,version').iterate(projectId)) {
    const version = storedMaterialVersion(db, projectId, { materialId: String(row.material_id), version: Number(row.version), hash: String(row.hash) }), previous = heads.get(version.materialId) ?? null;
    if (materialStable(previous) !== materialStable(version.previous)) fail('INVALID_MATERIAL');
    const raw = storedMaterialBytes(db, version);
    if (version.extraction.recipe === 'text-lf-bom-v1') {
      const decoded = decodeMaterial(raw, version.encoding);
      if (materialStable(decoded.extraction) !== materialStable(version.extraction)) fail('INVALID_MATERIAL');
      if (version.extraction.status === 'ready' && storedMaterialText(db, version) !== decoded.text) fail('INVALID_MATERIAL');
    } else if (isImageExtraction(version.extraction)) {
      if (!checkedImages.has(version.extraction.artifactHash)) fail('INVALID_MATERIAL'); usedImages.add(version.extraction.artifactHash);
      if (version.extraction.status === 'prepared') usedViews.add(version.extraction.view.hash);
    } else if (isDocumentExtraction(version.extraction) && version.extraction.status !== 'unprocessed') {
      if (!checkedArtifacts.has(version.extraction.artifactHash)) fail('INVALID_MATERIAL');
      usedArtifacts.add(version.extraction.artifactHash);
    }
    used.add(`raw:${version.rawHash}`);
    if (version.extraction.status === 'ready') { storedMaterialText(db, version); used.add(`text:${version.extraction.textHash}`); }
    heads.set(version.materialId, materialRef(version)); versions++;
  }
  if (heads.size > MATERIAL_LIMITS.projectFiles || versions > MATERIAL_LIMITS.projectVersions) fail('MATERIAL_CAPACITY');
  for (const hash of checkedArtifacts) if (!usedArtifacts.has(hash)) fail('INVALID_MATERIAL');
  for (const hash of checkedImages) if (!usedImages.has(hash)) fail('INVALID_MATERIAL');
  for (const row of db.prepare('SELECT hash FROM material_image_views WHERE project_id=?').iterate(projectId)) if (!usedViews.has(String(row.hash))) fail('INVALID_MATERIAL');
  for (const row of db.prepare('SELECT kind,hash FROM material_blobs WHERE project_id=?').iterate(projectId)) if (!used.has(`${row.kind}:${row.hash}`)) fail('INVALID_MATERIAL');
  for (const row of db.prepare('SELECT * FROM material_read_scopes WHERE project_id=?').iterate(projectId)) {
    const scope = parse<MaterialReadScope>(row.payload); validateMaterialScope(scope);
    if (scope.id !== row.id || scope.projectId !== projectId || scope.jobId !== row.job_id || scope.createdAt !== row.created_at || scope.sealed
      || materialDigest(scope.binding) !== row.binding_key || !materialString(row.owner_token, 200) || !materialInteger(row.owner_fence)
      || ![0, 1].includes(Number(row.sealed))) fail('INVALID_MATERIAL_SCOPE');
    if (row.sealed ? !materialInteger(row.seal_revision, scope.binding.creationRevision + 1) || !materialHashString(row.seal_hash) : row.seal_revision !== null || row.seal_hash !== null) fail('INVALID_MATERIAL_SCOPE');
    for (const ref of scope.sources) storedMaterialVersion(db, projectId, ref);
    let count = 0, units = 0;
    for (const saved of db.prepare('SELECT * FROM material_reads WHERE scope_id=? ORDER BY rowid').iterate(scope.id)) {
      const read = receipt(saved); validateMaterialQuery(read.query);
      if (saved.project_id !== projectId || saved.job_id !== scope.jobId || !materialString(read.id, 120) || !materialString(read.toolCallId, 200) || !materialInteger(read.createdAt, scope.createdAt)
        || materialDigest(read.result) !== read.resultHash || materialUnits(read) !== read.units || materialStable(replayMaterialRead(db, scope, read.query)) !== materialStable(read.result)) fail('INVALID_MATERIAL');
      validateImageReadAnchor(db, scope, read);
      if (++count > scope.limits.reads || read.units > scope.limits.pageUnits || (units += read.units) > scope.limits.readUnits) fail('MATERIAL_READ_BUDGET');
    }
    const deliveries = storedMaterialImageDeliveries(db, projectId, scope.id);
    if (deliveries.length > MATERIAL_IMAGE_READ_LIMITS.deliveries || scope.version === 'material-read-v1' && deliveries.length) fail('MATERIAL_IMAGE_DELIVERY');
    const reads = storedMaterialReceipts(db, projectId, scope.id);
    for (const delivery of deliveries) validateMaterialImageDelivery(db, scope, reads, delivery);
  }
  if (db.prepare('SELECT 1 FROM material_reads r WHERE r.project_id=? AND NOT EXISTS (SELECT 1 FROM material_read_scopes s WHERE s.id=r.scope_id AND s.project_id=r.project_id)').get(projectId)) fail('INVALID_MATERIAL');
  if (db.prepare('SELECT 1 FROM material_image_deliveries d WHERE d.project_id=? AND NOT EXISTS (SELECT 1 FROM material_read_scopes s WHERE s.id=d.scope_id AND s.project_id=d.project_id)').get(projectId)) fail('MATERIAL_IMAGE_DELIVERY');
  if (db.prepare("SELECT 1 FROM events e WHERE e.project_id=? AND e.type='material.image-read' AND NOT EXISTS (SELECT 1 FROM material_reads r WHERE r.id=json_extract(e.data,'$.readId') AND r.project_id=e.project_id AND r.job_id=e.job_id AND json_extract(r.result,'$.kind')='image')").get(projectId)) fail('MATERIAL_IMAGE_DELIVERY');
}
