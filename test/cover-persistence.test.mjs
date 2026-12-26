import test from 'node:test';
import { omitBookReviewTables } from './helpers/backup-schema.mjs';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { fixture, task, receive, adopt } from './helpers/cover-fixtures.mjs';
import { prepareCoverComposition } from '../dist/images/cover-admission.js';
import { imageTaskHash } from '../dist/images/domain.js';
import { coverManifestHash } from '../dist/images/cover-contract.js';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { verifyArchivedCovers } from '../dist/backup/validate-covers.js';
const code = expected => error => error?.code === expected;
const recipe = extra => ({ title: '雨后的渡口', author: '测试作者', layout: 'top', ink: 'light', width: 800, height: 1200, ...extra });
async function setup(t) { const f = fixture(t), run = task(f), received = await receive(f, run); adopt(f, run, received); return f; }
function source(f) { const w = f.store.getCoverWorkspace(f.project.id); return f.store.prepareCoverSource(f.project.id,
  { outputId: w.backgroundBinding.outputId, expectedBackgroundRevision: w.backgroundBinding.revision, targetHash: w.targetHash }); }
async function compose(f, extra) { return f.store.savePreparedCover(f.project.id, await prepareCoverComposition(source(f), recipe(extra))); }
async function archiveFile(f, archive, name) {
  const path = join(f.directory, `${name}.gz`), spool = join(f.directory, `${name}.jsonl`);
  const writer = createBackupSpool(spool, { type: 'header', format: 'novelcreater-project-v2', schema: archive.schema,
    backupId: archive.backupId, createdAt: archive.createdAt, projectId: archive.projectId, archived: archive.archived, tables: Object.keys(archive.rows) });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) writer.write(table, row);
  writer.finish(); await encodeBackupFile(spool, path); return path;
}

test('local composition saves immutable pixels and provenance; explicit CAS adoption never rewrites background or calls a provider', async t => {
  const f = await setup(t), before = f.store.exportProjectBackup(f.project.id), selection = source(f), raw = Buffer.from(selection.raw);
  const cap = await prepareCoverComposition(selection, recipe()), value = f.store.savePreparedCover(f.project.id, cap);
  assert.deepEqual(f.store.getCoverWorkspace(f.project.id).binding, null);
  assert.equal(value.manifest.recipe.author, '测试作者'); assert.equal(value.source.binding.id, selection.source.binding.id);
  const bytes = f.store.getCoverCompositionBytes(f.project.id, value.id);
  assert.equal(createHash('sha256').update(bytes.data).digest('hex'), value.manifest.view.hash);
  assert(Buffer.from(f.store.getImageOutputBytes(f.project.id, selection.source.outputId, 'raw').data).equals(raw));
  const binding = f.store.adoptCover(f.project.id, { compositionId: value.id, expectedRevision: 0, expectedGeneration: f.store.getCoverWorkspace(f.project.id).restorationGeneration }); assert.equal(binding.revision, 1);
  assert.equal(f.store.getCoverWorkspace(f.project.id).compositionCurrent, true);
  assert.equal(f.store.getIllustratedExportSnapshot(f.project.id).cover.id, value.id);
  assert.throws(() => f.store.adoptCover(f.project.id, { compositionId: value.id, expectedRevision: 0, expectedGeneration: f.store.getCoverWorkspace(f.project.id).restorationGeneration }), code('COVER_BINDING_CONFLICT'));
  const rows = JSON.parse(f.store.exportProjectBackup(f.project.id)).rows, old = JSON.parse(before).rows;
  assert.deepEqual(rows.billing_requests, old.billing_requests); assert.deepEqual(rows.image_asset_bytes, old.image_asset_bytes);
  assert.equal(rows.cover_compositions.length, 1); assert.equal(rows.cover_asset_bytes.length, 1); assert.equal(rows.cover_bindings.length, 1);
});

test('source and rendered capabilities cannot be serialized, forged or moved across projects; input mutation cannot rewrite captured pixels', async t => {
  const f = await setup(t), prepared = source(f);
  await assert.rejects(prepareCoverComposition(structuredClone(prepared), recipe()), code('COVER_SOURCE_CAPABILITY'));
  assert.throws(() => f.store.savePreparedCover(f.project.id, {}), code('COVER_OUTPUT_CAPABILITY'));
  const expected = prepared.source.rawHash; prepared.raw.fill(0); prepared.source.rawHash = '0'.repeat(64);
  const cap = await prepareCoverComposition(prepared, recipe()), other = f.store.createProject({ title: '另一本', brief: '不能跨项目采用图片。', genres: ['测试'] });
  assert.throws(() => f.store.savePreparedCover(other.id, cap), code('COVER_OUTPUT_CAPABILITY'));
  const value = f.store.savePreparedCover(f.project.id, cap); assert.equal(value.source.rawHash, expected);
  assert.throws(() => f.store.getCoverComposition(other.id, value.id), code('COVER_NOT_FOUND'));
  assert.throws(() => f.store.getCoverCompositionBytes(other.id, value.id), code('COVER_NOT_FOUND'));
});

test('background change during local rendering rejects late save and old adoption but preserves browsable history', async t => {
  const f = await setup(t), old = await compose(f), cap = await prepareCoverComposition(source(f), recipe({ layout: 'bottom' }));
  f.store.adoptCover(f.project.id, { compositionId: old.id, expectedRevision: 0, expectedGeneration: f.store.getCoverWorkspace(f.project.id).restorationGeneration });
  const run = task(f), image = await receive(f, run); adopt(f, run, image);
  assert.throws(() => f.store.savePreparedCover(f.project.id, cap), code('COVER_SOURCE_CHANGED'));
  assert.throws(() => f.store.adoptCover(f.project.id, { compositionId: old.id, expectedRevision: 1, expectedGeneration: f.store.getCoverWorkspace(f.project.id).restorationGeneration }), code('COVER_SOURCE_CHANGED'));
  assert.equal(f.store.getCoverWorkspace(f.project.id).compositionCurrent, false);
  assert.equal(f.store.getIllustratedExportSnapshot(f.project.id).cover, null);
  assert(f.store.getCoverCompositionBytes(f.project.id, old.id).data.length > 0);
});

test('project title changing during rendering invalidates source and marks current artwork stale', async t => {
  const f = await setup(t), old = await compose(f), cap = await prepareCoverComposition(source(f), recipe());
  f.store.adoptCover(f.project.id, { compositionId: old.id, expectedRevision: 0, expectedGeneration: f.store.getCoverWorkspace(f.project.id).restorationGeneration });
  const db = new DatabaseSync(join(f.directory, 'source.sqlite'));
  try { db.prepare('UPDATE projects SET title=? WHERE id=?').run('另一个书名', f.project.id); } finally { db.close(); }
  assert.throws(() => f.store.savePreparedCover(f.project.id, cap), code('COVER_SOURCE_CHANGED'));
  assert.equal(f.store.getCoverWorkspace(f.project.id).compositionCurrent, false);
});

test('cover histories use bounded metadata pages; no PNG bytes are present in workspace or listing', async t => {
  const f = await setup(t), first = await compose(f), second = await compose(f, { layout: 'bottom' });
  const page = f.store.listCoverCompositions(f.project.id, { limit: 1 }); assert.equal(page.items.length, 1); assert(page.nextCursor);
  const next = f.store.listCoverCompositions(f.project.id, { limit: 1, before: page.nextCursor });
  assert.deepEqual(new Set([page.items[0].id, next.items[0].id]), new Set([first.id, second.id])); assert.equal(next.nextCursor, null);
  assert(!JSON.stringify(page).includes('dataBase64')); assert(!JSON.stringify(f.store.getCoverWorkspace(f.project.id)).includes('dataBase64'));
  assert.throws(() => f.store.listCoverCompositions(f.project.id, { limit: 101 }));
});

test('file backup keeps exact final pixels and font/runtime provenance; replacement follows archive and leaves a pre-restore point', async t => {
  const f = await setup(t), one = await compose(f); f.store.adoptCover(f.project.id, { compositionId: one.id, expectedRevision: 0, expectedGeneration: f.store.getCoverWorkspace(f.project.id).restorationGeneration });
  const oldGeneration = f.store.getCoverWorkspace(f.project.id).restorationGeneration;
  const cap = await prepareCoverComposition(source(f), recipe()), file = join(f.directory, 'cover.novelbackup');
  await f.store.exportProjectBackupFile(f.project.id, file, f.options);
  const two = await compose(f, { author: '另一作者' }); f.store.adoptCover(f.project.id, { compositionId: two.id, expectedRevision: 1, expectedGeneration: f.store.getCoverWorkspace(f.project.id).restorationGeneration });
  const preview = await f.store.inspectProjectBackupFile(file, f.options);
  const restored = await f.store.restoreProjectBackupFile(file, { mode: 'replace', expectedProjectFingerprint: preview.target.fingerprint }, f.options);
  assert(restored.restorePointId); assert.equal(f.store.getCoverWorkspace(f.project.id).composition.id, one.id);
  assert.throws(() => f.store.adoptCover(f.project.id, { compositionId: one.id, expectedRevision: 1, expectedGeneration: oldGeneration }), code('COVER_SOURCE_CHANGED'));
  assert.throws(() => f.store.getCoverComposition(f.project.id, two.id), code('COVER_NOT_FOUND'));
  assert.throws(() => f.store.savePreparedCover(f.project.id, cap), code('COVER_SOURCE_CHANGED'));
  const target = f.open('target.sqlite'); await target.restoreProjectBackupFile(file, { mode: 'import' }, f.options);
  assert.deepEqual(target.getCoverComposition(f.project.id, one.id), one);
  assert.deepEqual(target.getCoverCompositionBytes(f.project.id, one.id), f.store.getCoverCompositionBytes(f.project.id, one.id));
});

test('archived source/PNG tampering is rejected after rehashing; portable runtime provenance remains portable', async t => {
  const f = await setup(t), value = await compose(f), original = JSON.parse(f.store.exportProjectBackup(f.project.id));
  for (const tamper of ['source', 'pixels']) {
    const archive = structuredClone(original), row = archive.rows.cover_compositions[0];
    if (tamper === 'source') { const source = JSON.parse(row.source); source.binding.revision++; row.source = JSON.stringify(source); }
    else {
      const byteRow = archive.rows.cover_asset_bytes[0], bytes = Buffer.from(byteRow.data_base64, 'base64'); bytes[45] ^= 1;
      const manifest = JSON.parse(row.manifest); manifest.view.hash = createHash('sha256').update(bytes).digest('hex');
      row.manifest = JSON.stringify(manifest); row.manifest_hash = coverManifestHash(manifest); byteRow.hash = manifest.view.hash; byteRow.data_base64 = bytes.toString('base64');
    }
    const path = await archiveFile(f, archive, tamper); await assert.rejects(f.store.inspectProjectBackupFile(path, f.options), code('INVALID_BACKUP'));
  }
  const portable = structuredClone(original), row = portable.rows.cover_compositions[0], manifest = JSON.parse(row.manifest);
  manifest.runtime.platform = process.platform === 'win32' ? 'linux' : 'win32'; manifest.runtime.arch = 'arm64';
  row.manifest = JSON.stringify(manifest); row.manifest_hash = coverManifestHash(manifest);
  const file = await archiveFile(f, portable, 'portable'), target = f.open('portable.sqlite');
  await target.restoreProjectBackupFile(file, { mode: 'import' }, f.options);
  assert.equal(target.getCoverComposition(f.project.id, value.id).manifest.runtime.platform, manifest.runtime.platform);
});

test('schema 19 imports with no invented composition and new table injection is rejected', async t => {
  const f = await setup(t), archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); archive.schema = 19; omitBookReviewTables(archive);
  for (const table of ['cover_compositions', 'cover_asset_bytes', 'cover_bindings']) delete archive.rows[table];
  delete archive.rows.planning_coverage_receipts;
  const file = await archiveFile(f, archive, 'legacy'), target = f.open('legacy.sqlite');
  await target.restoreProjectBackupFile(file, { mode: 'import' }, f.options); assert.equal(target.getCoverWorkspace(f.project.id).composition, null);
  archive.rows.cover_compositions = []; const injected = await archiveFile(f, archive, 'injected');
  await assert.rejects(f.store.inspectProjectBackupFile(injected, f.options), code('INVALID_BACKUP'));
});

test('local cover save rolls back both rows when project capacity is exhausted', async t => {
  const f = await setup(t), cap = await prepareCoverComposition(source(f), recipe());
  const constrained = f.open('source.sqlite', { capacityLimits: { totalRows: 1 } });
  assert.throws(() => constrained.savePreparedCover(f.project.id, cap), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.equal(constrained.listCoverCompositions(f.project.id).items.length, 0); assert.equal(constrained.getCoverWorkspace(f.project.id).binding, null);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.equal(archive.rows.cover_asset_bytes.length, 0);
  assert.equal(imageTaskHash(archive.rows.image_received_outputs), imageTaskHash(JSON.parse(constrained.exportProjectBackup(f.project.id)).rows.image_received_outputs));
});

test('cover backup pixel validation shares a bounded deadline and cancellation never produces a verification capability', async t => {
  const f = await setup(t), value = await compose(f), db = new DatabaseSync(join(f.directory, 'source.sqlite'), { readOnly: true });
  try {
    await assert.rejects(verifyArchivedCovers(db, f.project.id, f.options, performance.now() - 1), code('BACKUP_COVER_TIMEOUT'));
    await assert.rejects(verifyArchivedCovers(db, f.project.id, { ...f.options, signal: AbortSignal.abort() }, performance.now() + 10000), code('BACKUP_CANCELLED'));
    const verified = await verifyArchivedCovers(db, f.project.id, f.options, performance.now() + 10000);
    verified(value); assert.throws(() => verified({ ...value, manifestHash: '0'.repeat(64) }), code('INVALID_BACKUP'));
  } finally { db.close(); }
});
