import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import { omitImageTables } from './helpers/backup-schema.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import sharp from 'sharp';
import { NovelStore } from '../dist/core/store.js';
import { materialDigest } from '../dist/materials/parser.js';
import { materialRef, materialVersionHash } from '../dist/materials/domain.js';
import { prepareImageMaterial } from '../dist/materials/image-admission.js';
import { imageArtifactHash, imageHash } from '../dist/materials/image-contract.js';
import { imageMaterialExtraction } from '../dist/materials/image-material.js';
import { prepareDocumentMaterial, preparedDocumentPreview } from '../dist/materials/document-admission.js';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { verifyArchivedMaterials } from '../dist/backup/document-validation.js';
import { makeDocx } from './helpers/docx-fixtures.mjs';

const code = expected => error => error?.code === expected;
const invalid = code('INVALID_BACKUP');
const seal = archive => { const { hash: _hash, ...body } = archive; return JSON.stringify({ ...body, hash: materialDigest(body) }); };
function fixture(t) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'image-backup-')), stores = [];
  const open = name => { const store = new NovelStore(join(directory, name), { now: () => 20_000 }); stores.push(store); return store; };
  t.after(() => { for (const store of stores) store.close(); const child = relative(root, directory); assert.ok(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  const store = open('source.sqlite'), project = store.createProject({ title: '桥南两位沈澄', brief: '人物参考图不自动证明人物身份或客观事实。', genres: ['悬疑'] });
  return { directory, options: { scratchDirectory: directory }, store, project, open };
}
const metadata = (format, extra = {}) => ({ filename: `人物𠮷参考.${format}`, title: '医生服装参考', sourceNote: '原创像素机制夹具', format, encoding: 'binary', purpose: 'idea', selected: true, hidden: false,
  imageReference: { target: 'character', description: '只借鉴服装，不据此认定同名人物是同一人。', focus: ['衣领', '雨水痕迹'] }, ...extra });
async function sourceImage(format = 'png', colour = { r: 210, g: 35, b: 60, alpha: 0.6 }) {
  return sharp({ create: { width: 17, height: 11, channels: 4, background: colour } }).toFormat(format, format === 'webp' ? { lossless: true } : {}).toBuffer();
}
async function saveImage(f, raw, format = 'png', extra = {}) {
  const cap = await prepareImageMaterial(f.project.id, f.store.getRestorationState(f.project.id).generation, raw, format);
  return f.store.savePreparedImageMaterial(f.project.id, metadata(format, { rawBase64: raw.toString('base64'), ...extra }), cap);
}
async function saveDocument(f) {
  const raw = await makeDocx(), cap = await prepareDocumentMaterial(f.project.id, f.store.getRestorationState(f.project.id).generation, raw, 'docx');
  const preview = preparedDocumentPreview(cap);
  return f.store.savePreparedMaterial(f.project.id, { filename: '书面设定.docx', title: '同名设定', sourceNote: '', format: 'docx', encoding: 'binary', purpose: 'requirement', selected: true, hidden: false,
    rawBase64: raw.toString('base64'), acceptedTextOnly: { artifactHash: preview.extraction.artifactHash } }, cap);
}
async function archiveFile(f, archive, name, gzip = true) {
  const path = join(f.directory, name + (gzip ? '.gz' : '.json'));
  if (!gzip) { writeFileSync(path, seal(archive)); return path; }
  const spool = join(f.directory, name + '.jsonl'), { schema, backupId, createdAt, projectId, archived } = archive;
  const writer = createBackupSpool(spool, { type: 'header', format: 'novelcreater-project-v2', schema, backupId, createdAt, projectId, archived, tables: Object.keys(archive.rows) });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) writer.write(table, row);
  writer.finish(); await encodeBackupFile(spool, path); return path;
}
function rewriteArtifact(archive, change) {
  const row = archive.rows.material_images[0], artifact = JSON.parse(row.payload); change(artifact);
  Object.assign(row, { hash: imageArtifactHash(artifact), raw_hash: artifact.rawHash, view_hash: artifact.status === 'prepared' ? artifact.view.hash : null, payload: JSON.stringify(artifact) });
  for (const version of archive.rows.material_versions) {
    const value = JSON.parse(version.payload); value.extraction = imageMaterialExtraction(artifact);
    const { hash: _hash, ...body } = value; value.hash = materialVersionHash(body);
    Object.assign(version, { hash: value.hash, payload: JSON.stringify(value) });
  }
}
const stageFiles = f => readdirSync(f.directory).filter(name => name.startsWith('novel-backup-'));
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]), result = Buffer.alloc(data.length + 12);
  result.writeUInt32BE(data.length); body.copy(result, 4); result.writeUInt32BE(crc32(body), data.length + 8); return result;
}
function recompressPng(png) {
  const idat = []; let ihdr;
  for (let offset = 8; offset < png.length;) {
    const n = png.readUInt32BE(offset), type = png.toString('ascii', offset + 4, offset + 8), data = png.subarray(offset + 8, offset + 8 + n);
    if (type === 'IHDR') ihdr = data; if (type === 'IDAT') idat.push(data); offset += n + 12;
  }
  return Buffer.concat([png.subarray(0, 8), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(inflateSync(Buffer.concat(idat)), { level: 0 })), chunk('IEND', Buffer.alloc(0))]);
}

test('PNG, JPEG and WebP originals plus exact prepared PNG and user intent survive JSON-file and gzip restore', async t => {
  const f = fixture(t), saved = [];
  for (const format of ['png', 'jpeg', 'webp']) { const raw = await sourceImage(format), material = await saveImage(f, raw, format); saved.push({ raw, material, view: Buffer.from(f.store.getMaterialImageBytes(f.project.id, materialRef(material))) }); }
  const first = saved[0].material;
  const second = f.store.saveMaterial(f.project.id, { ...metadata('png', { title: '只变更参考用途', selected: false, hidden: true, imageReference: { target: 'mood', description: '只取雨夜色彩', focus: ['色彩'] } }), materialId: first.materialId, expected: materialRef(first) });
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(archive.rows.material_images.length, 3);
  assert.equal(first.extraction.artifactHash, second.extraction.artifactHash);
  assert.throws(() => f.store.inspectProjectBackup(seal(archive)), code('BACKUP_FILE_REQUIRED'));
  const empty = f.open('sync.sqlite'); assert.throws(() => empty.restoreProjectBackup(seal(archive), { mode: 'import' }), code('BACKUP_FILE_REQUIRED')); assert.deepEqual(empty.listProjects(), []);
  for (const gzip of [false, true]) {
    const path = await archiveFile(f, archive, `roundtrip-${gzip}`, gzip), target = f.open(`target-${gzip}.sqlite`);
    await target.inspectProjectBackupFile(path, f.options); await target.restoreProjectBackupFile(path, { mode: 'import' }, f.options);
    for (const { raw, material, view } of saved) {
      assert.deepEqual(target.getMaterialVersion(f.project.id, materialRef(material)), material);
      assert.deepEqual(Buffer.from(target.getMaterialBytes(f.project.id, materialRef(material))), raw);
      assert.deepEqual(Buffer.from(target.getMaterialImageBytes(f.project.id, materialRef(material))), view);
      assert.deepEqual(target.getMaterialImage(f.project.id, materialRef(material)), f.store.getMaterialImage(f.project.id, materialRef(material)));
      assert.throws(() => target.readMaterialText(f.project.id, materialRef(material), 0));
    }
    assert.deepEqual(target.getMaterialVersion(f.project.id, materialRef(second)), second);
  }
  assert.deepEqual(stageFiles(f), []);
});

test('a valid same-pixel PNG encoded by another recipe is rejected even after every stored hash is recomputed', async t => {
  const f = fixture(t); await saveImage(f, await sourceImage());
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), row = archive.rows.material_image_views[0], before = Buffer.from(row.payload, 'base64'), changed = recompressPng(before);
  assert.notDeepEqual(changed, before);
  assert.deepEqual(await sharp(changed).raw().toBuffer(), await sharp(before).raw().toBuffer());
  Object.assign(row, { hash: imageHash(changed), bytes: changed.length, payload: changed.toString('base64') });
  rewriteArtifact(archive, value => { value.view.hash = row.hash; value.view.bytes = row.bytes; });
  const unchanged = f.store.getRestoration(f.project.id), points = f.store.listRestorePoints(f.project.id), path = await archiveFile(f, archive, 'different-encoding');
  await assert.rejects(f.store.inspectProjectBackupFile(path, f.options), invalid);
  await assert.rejects(f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: unchanged.fingerprint }, f.options), invalid);
  assert.deepEqual(f.store.getRestoration(f.project.id), unchanged); assert.deepEqual(f.store.listRestorePoints(f.project.id), points); assert.deepEqual(stageFiles(f), []);
});

test('missing image provenance or schema downgrade cannot preserve a selected image as legacy material', async t => {
  const f = fixture(t); await saveImage(f, await sourceImage()); const original = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const changes = [a => { a.rows.material_image_views = []; }, a => { a.rows.material_images = []; },
    a => { a.schema = 15; omitImageTables(a); delete a.rows.received_model_submissions; delete a.rows.material_image_views; delete a.rows.material_images; delete a.rows.material_image_deliveries; },
    a => rewriteArtifact(a, value => { value.source.orientation = 2; })];
  for (let i = 0; i < changes.length; i++) { const a = structuredClone(original); changes[i](a); await assert.rejects(f.store.inspectProjectBackupFile(await archiveFile(f, a, `stripped-${i}`, i % 2 === 0), f.options), invalid); }
  assert.deepEqual(stageFiles(f), []);
});

test('deterministic unreadable images are replayed and cannot be substituted for usable reference images', async t => {
  const f = fixture(t), bad = await saveImage(f, Buffer.from('不是PNG'), 'png', { selected: false });
  assert.equal(bad.extraction.status, 'failed'); const original = JSON.parse(f.store.exportProjectBackup(f.project.id)), target = f.open('bad-original.sqlite');
  await target.restoreProjectBackupFile(await archiveFile(f, original, 'bad-original'), { mode: 'import' }, f.options);
  assert.deepEqual(target.getMaterialVersion(f.project.id, materialRef(bad)), bad); assert.deepEqual(target.getSelectedMaterials(f.project.id), []);
  assert.throws(() => target.getMaterialImageBytes(f.project.id, materialRef(bad)));
  const altered = structuredClone(original); rewriteArtifact(altered, value => { value.reason = 'animated-image'; });
  await assert.rejects(target.inspectProjectBackupFile(await archiveFile(f, altered, 'false-reason'), f.options), invalid);
  const g = fixture(t); await saveImage(g, await sourceImage(), 'png', { selected: false }); const hidden = JSON.parse(g.store.exportProjectBackup(g.project.id));
  rewriteArtifact(hidden, value => { value.status = 'unreadable'; value.reason = 'invalid-image'; delete value.source; delete value.view; }); hidden.rows.material_image_views = [];
  await assert.rejects(g.store.inspectProjectBackupFile(await archiveFile(g, hidden, 'hidden-ready'), g.options), invalid);
});

test('one original used under correct and incorrect declared formats retains both independent preparation results', async t => {
  const f = fixture(t), raw = await sourceImage('png');
  const prepared = await saveImage(f, raw, 'png'), mismatch = await saveImage(f, raw, 'jpeg', { selected: false });
  assert.equal(prepared.extraction.status, 'prepared'); assert.equal(mismatch.extraction.error, 'format-mismatch');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.equal(archive.rows.material_blobs.length, 1); assert.equal(archive.rows.material_images.length, 2);
  const target = f.open('same-raw.sqlite'); await target.restoreProjectBackupFile(await archiveFile(f, archive, 'same-raw'), { mode: 'import' }, f.options);
  for (const version of [prepared, mismatch]) assert.deepEqual(target.getMaterialVersion(f.project.id, materialRef(version)), version);
});

test('restoring a project invalidates pre-restore prepared capabilities using the local monotonic generation', async t => {
  const f = fixture(t), raw = await sourceImage(); await saveImage(f, raw); const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), path = await archiveFile(f, archive, 'generation');
  const cap0 = await prepareImageMaterial(f.project.id, 0, raw, 'png');
  await f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint }, f.options);
  assert.equal(f.store.getRestorationState(f.project.id).generation, 1);
  const input = metadata('png', { rawBase64: raw.toString('base64') });
  assert.throws(() => f.store.savePreparedImageMaterial(f.project.id, input, cap0), code('IMAGE_PREPARATION_CHANGED'));
  const cap1 = await prepareImageMaterial(f.project.id, 1, raw, 'png');
  await f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint }, f.options);
  assert.equal(f.store.getRestorationState(f.project.id).generation, 2);
  assert.throws(() => f.store.savePreparedImageMaterial(f.project.id, input, cap1), code('IMAGE_PREPARATION_CHANGED'));
  const current = await prepareImageMaterial(f.project.id, 2, raw, 'png'); assert.equal(f.store.savePreparedImageMaterial(f.project.id, input, current).extraction.status, 'prepared');
});

test('genuine archive 15 keeps document v3 input and exact Unicode read history unchanged', async t => {
  const f = fixture(t), document = await saveDocument(f), job = f.store.createJob(f.project.id, 1), lease = f.store.claimJob(f.project.id, job.id);
  const initial = f.store.getJobCreation(f.project.id, job.id).state;
  f.store.beginMaterialIntake(lease, { revision: initial.revision, hash: initial.hash });
  const context = f.store.getMaterialIntakeContext(lease), span = context.creation.workItem.spans[0];
  f.store.readCreationMaterial(lease, context.materialScope.id, 'read-old-doc', { kind: 'text', source: span.source, offset: span.start, limit: span.end - span.start });
  const creation = f.store.getJobCreation(f.project.id, job.id), manifest = f.store.getMaterialReadManifest(f.project.id, context.materialScope.id);
  assert.equal(creation.state.input.version, 'creation-input-v3');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); archive.schema = 15; omitImageTables(archive); delete archive.rows.received_model_submissions; delete archive.rows.material_images; delete archive.rows.material_image_deliveries; delete archive.rows.material_image_views; for (const row of archive.rows.material_reads) delete row.request_anchor;
  for (const gzip of [false, true]) {
    const target = f.open(`legacy-${gzip}.sqlite`); await target.restoreProjectBackupFile(await archiveFile(f, archive, `legacy-${gzip}`, gzip), { mode: 'import' }, f.options);
    assert.deepEqual(target.getJobCreation(f.project.id, job.id), creation); assert.deepEqual(target.getMaterialReadManifest(f.project.id, context.materialScope.id), manifest);
    assert.deepEqual(target.getMaterialVersion(f.project.id, materialRef(document)), document);
    const current = JSON.parse(target.exportProjectBackup(f.project.id)); assert.deepEqual(current.rows.material_images, []); assert.equal(current.rows.creation_projects[0].input, archive.rows.creation_projects[0].input);
  }
});

test('database 16 gains only empty image storage while retaining document versions and v3 input bytes', async t => {
  const f = fixture(t), document = await saveDocument(f), job = f.store.createJob(f.project.id, 1);
  const before = JSON.parse(f.store.exportProjectBackup(f.project.id)); f.store.close();
  const path = join(f.directory, 'source.sqlite'), db = new DatabaseSync(path);
  try { db.exec('DROP TABLE material_image_deliveries; DROP TABLE material_images; DROP TABLE material_image_views; ALTER TABLE material_reads DROP COLUMN request_anchor; PRAGMA user_version=16;'); }
  finally { db.close(); }
  const migrated = f.open('source.sqlite'), probe = new DatabaseSync(path, { readOnly: true });
  try { assert.equal(probe.prepare('PRAGMA user_version').get().user_version, 50); }
  finally { probe.close(); }
  assert.deepEqual(migrated.getMaterialVersion(f.project.id, materialRef(document)), document);
  assert.equal(migrated.getJobCreation(f.project.id, job.id).state.input.version, 'creation-input-v3');
  const after = JSON.parse(migrated.exportProjectBackup(f.project.id));
  for (const name of ['material_versions', 'material_blobs', 'material_extractions', 'creation_projects']) assert.deepEqual(after.rows[name], before.rows[name]);
  assert.deepEqual(after.rows.material_images, []); assert.deepEqual(after.rows.material_image_views, []);
});

test('image validation cancellation and deadline cannot mutate the project or retain scratch stages', async t => {
  const f = fixture(t); await saveImage(f, await sourceImage()); const path = await archiveFile(f, JSON.parse(f.store.exportProjectBackup(f.project.id)), 'abort');
  const before = f.store.getRestoration(f.project.id), points = f.store.listRestorePoints(f.project.id);
  await assert.rejects(f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: before.fingerprint }, { ...f.options, documentValidationTimeoutMs: 1 }), code('BACKUP_IMAGE_TIMEOUT'));
  const controller = new AbortController(), pending = f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: before.fingerprint }, { ...f.options, signal: controller.signal });
  setTimeout(() => controller.abort(), 20); await assert.rejects(pending, code('BACKUP_CANCELLED'));
  assert.deepEqual(f.store.getRestoration(f.project.id), before); assert.deepEqual(f.store.listRestorePoints(f.project.id), points); assert.deepEqual(stageFiles(f), []);
  await f.store.inspectProjectBackupFile(path, f.options);
});

test('document replay consumes the same total deadline as subsequent image replay', async t => {
  const f = fixture(t); await saveDocument(f); await saveImage(f, await sourceImage());
  const db = new DatabaseSync(join(f.directory, 'source.sqlite'), { readOnly: true });
  // Advance only the host's monotonic clock: the real document worker still
  // runs. Images cannot receive a fresh budget after the document succeeds.
  const ticks = [0, 100_000, 299_999, 300_001];
  const clock = t.mock.method(performance, 'now', () => ticks.shift() ?? 300_001);
  try { await assert.rejects(verifyArchivedMaterials(db, f.project.id, f.options), code('BACKUP_IMAGE_TIMEOUT')); }
  finally { clock.mock.restore(); db.close(); }
});
