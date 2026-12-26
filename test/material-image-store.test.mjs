import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { MaterialPersistence, MATERIAL_SCHEMA, storedImagePreparation, validateMaterialArchive } from '../dist/materials/persistence.js';
import { prepareImageMaterial, preparedImagePreview, preparedImageBytes } from '../dist/materials/image-admission.js';
import { materialRef } from '../dist/materials/domain.js';
import { materialHash, materialDigest } from '../dist/materials/parser.js';
import { MATERIAL_LIMITS } from '../dist/materials/types.js';

const code = expected => error => error?.code === expected;
const picture = (format = 'png', colour = 'red') => sharp({ create: { width: 30, height: 20, channels: 4, background: colour } })[format]().toBuffer();
function fixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys=ON; CREATE TABLE projects(id TEXT PRIMARY KEY) STRICT; CREATE TABLE jobs(id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE events(sequence INTEGER PRIMARY KEY,project_id TEXT NOT NULL,job_id TEXT NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL,created_at INTEGER NOT NULL) STRICT; ${MATERIAL_SCHEMA}`);
  for (const id of ['p', 'q']) db.prepare('INSERT INTO projects VALUES (?)').run(id);
  db.exec("INSERT INTO jobs VALUES ('j')");
  const state = { generation: 0, sources: [] }, lease = { projectId: 'p', jobId: 'j', token: 'worker', fence: 1 };
  const binding = { inputHash: materialHash('input'), creationRevision: 1, creationHash: materialHash('admission'), attemptKey: 'intake:item:1' };
  const store = new MaterialPersistence(db, { now: () => 1000, project: id => ({ id }), assertAvailable: () => {}, assertLease: () => ({ id: 'j' }),
    assertCreationScope: () => state.sources, restorationGeneration: () => state.generation });
  const tx = run => { db.exec('BEGIN'); try { const value = run(); db.exec('COMMIT'); return value; } catch (error) { db.exec('ROLLBACK'); throw error; } };
  const input = (raw, format = 'png', extra = {}) => ({ filename: `参考.${format}`, title: '参考图', sourceNote: '', format, encoding: 'binary', purpose: 'research',
    selected: false, hidden: false, ...(raw ? { rawBase64: raw.toString('base64') } : {}), ...extra });
  const prepare = (raw, format = 'png') => prepareImageMaterial('p', state.generation, raw, format);
  const save = (raw, cap, extra = {}) => tx(() => store.savePreparedImage('p', input(raw, preparedImagePreview(cap).artifact.format, extra), cap));
  const metadata = (value, extra = {}) => tx(() => store.save('p', input(undefined, value.format, { materialId: value.materialId, expected: materialRef(value), ...extra })));
  return { db, store, state, tx, input, prepare, save, metadata, lease, binding };
}

test('real isolated PNG/JPEG/WebP preparation stores exact original and PNG with no invented text', async t => {
  const f = fixture(t);
  for (const format of ['png', 'jpeg', 'webp']) {
    const raw = await picture(format), cap = await f.prepare(raw, format), preview = preparedImagePreview(cap), view = preparedImageBytes(cap);
    const value = f.save(raw, cap, { selected: true }), source = materialRef(value);
    assert.equal(value.extraction.status, 'prepared'); assert.equal(Object.hasOwn(value.extraction, 'textHash'), false);
    assert.equal(Object.hasOwn(value.extraction, 'codePoints'), false); assert.deepEqual(value.imageReference, { target: 'other', description: '', focus: [] });
    assert.deepEqual(Buffer.from(f.store.original('p', source)), raw); assert.deepEqual(Buffer.from(f.store.imageBytes('p', source)), view);
    assert.deepEqual(f.store.image('p', source), { source, artifactHash: preview.artifactHash, artifact: preview.artifact });
    const stored = storedImagePreparation(f.db, 'p', preview.artifactHash);
    assert.deepEqual(stored.raw, raw); assert.deepEqual(stored.view, view); assert.equal(Object.hasOwn(stored.artifact, 'dataBase64'), false);
    assert.throws(() => preparedImagePreview(cap), code('IMAGE_PREPARATION_REQUIRED'));
  }
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM material_blobs WHERE kind='text'").get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_extractions').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_versions WHERE text_hash IS NOT NULL').get().n, 0);
  assert.throws(() => validateMaterialArchive(f.db, 'p'), code('BACKUP_FILE_REQUIRED'));
});

test('image capability rejects JSON forging and binds original snapshot, format, project and restoration generation', async t => {
  const f = fixture(t), bytes = await picture(), original = Buffer.from(bytes), pending = f.prepare(bytes); bytes.fill(0);
  const cap = await pending, preview = preparedImagePreview(cap), view = preparedImageBytes(cap); view.fill(0);
  assert.equal(preview.artifact.rawHash, materialHash(original));
  assert.throws(() => f.tx(() => f.store.save('p', f.input(original))), code('IMAGE_PREPARATION_REQUIRED'));
  assert.throws(() => f.tx(() => f.store.savePreparedImage('p', f.input(original), structuredClone(preview))), code('IMAGE_PREPARATION_REQUIRED'));
  assert.throws(() => f.tx(() => f.store.savePreparedImage('q', f.input(original), cap)), code('IMAGE_PREPARATION_CHANGED'));
  assert.throws(() => f.tx(() => f.store.savePreparedImage('p', f.input(bytes), cap)), code('IMAGE_PREPARATION_CHANGED'));
  assert.throws(() => f.tx(() => f.store.savePreparedImage('p', f.input(original, 'jpeg'), cap)), code('IMAGE_PREPARATION_CHANGED'));
  f.state.generation++;
  assert.throws(() => f.tx(() => f.store.savePreparedImage('p', f.input(original), cap)), code('IMAGE_PREPARATION_CHANGED'));
  f.state.generation--; preview.artifact.source.width = 1;
  const value = f.save(original, cap); assert.equal(value.extraction.source.width, 30); assert.notDeepEqual(Buffer.from(f.store.imageBytes('p', materialRef(value))), view);
  assert.throws(() => f.tx(() => f.store.savePreparedImage('p', f.input(original), cap)), code('IMAGE_PREPARATION_REQUIRED'));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_versions').get().n, 1);
});

test('metadata versions inherit or reset image references, preserve preparation, and reject stale CAS or format changes', async t => {
  const f = fixture(t), raw = await picture();
  const reference = { target: 'scene', description: '雨夜渡口𠮷', focus: ['灯的反光', '雨后的屋顶'] };
  const first = f.save(raw, await f.prepare(raw), { imageReference: reference, selected: true });
  const changed = f.metadata(first, { title: '山雨', selected: true });
  assert.deepEqual(changed.imageReference, reference); assert.deepEqual(changed.extraction, first.extraction); assert.notEqual(changed.hash, first.hash);
  assert.equal(f.store.list('p', { query: '灯的反光' }).items[0].hash, changed.hash);
  assert.deepEqual(f.store.get('p', materialRef(first)).imageReference, reference);
  assert.throws(() => f.metadata(first), code('MATERIAL_VERSION_CONFLICT'));
  assert.throws(() => f.metadata(changed, { format: 'jpeg' }), code('INVALID_MATERIAL'));
  assert.throws(() => f.metadata(changed, { encoding: 'utf-8' }), code('INVALID_MATERIAL'));
  assert.throws(() => f.metadata(changed, { purpose: 'existing-prose' }), code('INVALID_MATERIAL'));
  assert.throws(() => f.metadata(changed, { acceptedTextOnly: { artifactHash: changed.extraction.artifactHash } }), code('INVALID_MATERIAL'));
  assert.throws(() => f.metadata(changed, { imageReference: { ...reference, focus: Array(9).fill('too many') } }), code('INVALID_MATERIAL'));
  const cleared = f.metadata(changed, { imageReference: null }); assert.deepEqual(cleared.imageReference, { target: 'other', description: '', focus: [] });
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_images').get().n, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_image_views').get().n, 1);
});

test('new bytes reset omitted reference and equal-byte files keep separate identities with one stored view', async t => {
  const f = fixture(t), raw = await picture();
  const first = f.save(raw, await f.prepare(raw), { imageReference: { target: 'character', description: '旧人物', focus: [] } });
  const updated = f.save(raw, await f.prepare(raw), { materialId: first.materialId, expected: materialRef(first) });
  assert.deepEqual(updated.imageReference, { target: 'other', description: '', focus: [] });
  const second = f.save(raw, await f.prepare(raw)); assert.notEqual(first.materialId, second.materialId);
  assert.equal(first.extraction.artifactHash, second.extraction.artifactHash);
  assert.equal(f.db.prepare("SELECT COUNT(*) AS n FROM material_blobs WHERE kind='raw'").get().n, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_image_views').get().n, 1);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_versions').get().n, 3);
});

test('unreadable originals remain inspectable without selected state, image bytes or fabricated text', async t => {
  const f = fixture(t), raw = Buffer.from('not a PNG'), cap = await f.prepare(raw);
  assert.equal(preparedImagePreview(cap).artifact.status, 'unreadable'); const value = f.save(raw, cap), source = materialRef(value);
  assert.equal(value.extraction.status, 'failed'); assert.equal(value.extraction.error, 'unsupported-image');
  assert.equal(f.store.image('p', source).artifact.status, 'unreadable'); assert.deepEqual(Buffer.from(f.store.original('p', source)), raw);
  assert.throws(() => f.store.imageBytes('p', source), code('MATERIAL_IMAGE_NOT_PREPARED'));
  assert.throws(() => f.metadata(value, { selected: true }), code('MATERIAL_EXTRACTION_FAILED'));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_image_views').get().n, 0);
});

test('text reads and text evidence cannot be manufactured from image previews or metadata receipts', async t => {
  const f = fixture(t), raw = await picture(), value = f.save(raw, await f.prepare(raw), { selected: true }), source = materialRef(value);
  f.state.sources = [source]; const scope = f.tx(() => f.store.begin(f.lease, f.binding));
  f.store.image('p', source); f.store.imageBytes('p', source);
  assert.equal(f.store.manifest('p', scope.id).reads.length, 0);
  const receipt = f.tx(() => f.store.read(f.lease, scope.id, 'list', { kind: 'list' }));
  assert.throws(() => f.store.text('p', source, 0), code('MATERIAL_NOT_TEXT'));
  assert.throws(() => f.tx(() => f.store.read(f.lease, scope.id, 'text', { kind: 'text', source, offset: 0 })), code('MATERIAL_NOT_TEXT'));
  assert.throws(() => f.tx(() => f.store.read(f.lease, scope.id, 'search-one', { kind: 'search', query: '人物', source })), code('MATERIAL_NOT_TEXT'));
  const search = f.tx(() => f.store.read(f.lease, scope.id, 'search', { kind: 'search', query: '人物' }));
  assert.deepEqual(search.result.items, []); assert.equal(search.result.skipped, 1);
  assert.throws(() => f.store.validateEvidence(f.lease, scope.id, [{ readId: receipt.id, source, textHash: value.rawHash, start: 0, end: 1, quote: '人', path: '/summary' }], { summary: '不能伪造' }), code('MATERIAL_EVIDENCE'));
  assert.throws(() => f.store.image('q', source), code('MATERIAL_NOT_FOUND'));
});

test('raw and view capacity are separately charged; a full view budget rolls back without partial blobs (accounting boundary probe)', async t => {
  const f = fixture(t), raw = await picture(), cap = await f.prepare(raw), before = f.db.prepare.bind(f.db);
  const calls = [];
  t.mock.method(f.db, 'prepare', sql => {
    if (sql === 'SELECT COALESCE(SUM(bytes),0) AS n FROM material_image_views WHERE project_id=?') return { get: () => ({ n: MATERIAL_LIMITS.projectImageViewBytes }) };
    if (sql.includes('SUM(bytes)')) calls.push(sql);
    return before(sql);
  });
  assert.throws(() => f.save(raw, cap), code('MATERIAL_CAPACITY'));
  for (const table of ['material_versions', 'material_blobs', 'material_images', 'material_image_views']) assert.equal(f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
  assert.ok(calls.some(sql => sql.includes('material_blobs')));
});

test('SQLite write failure rolls back both originals and images; consumed admission cannot be reused', async t => {
  const f = fixture(t), raw = await picture(), cap = await f.prepare(raw);
  f.db.exec("CREATE TRIGGER fail_version BEFORE INSERT ON material_versions BEGIN SELECT RAISE(ABORT,'fixture write failure'); END");
  assert.throws(() => f.save(raw, cap), /fixture write failure/u);
  for (const table of ['material_versions', 'material_blobs', 'material_images', 'material_image_views']) assert.equal(f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
  assert.throws(() => preparedImagePreview(cap), code('IMAGE_PREPARATION_REQUIRED'));
});

test('stored image summaries reject self-rehashed mismatches; archive structure requires exact image verifier and no orphans', async t => {
  const f = fixture(t), raw = await picture(), cap = await f.prepare(raw), preview = preparedImagePreview(cap), pixels = preparedImageBytes(cap);
  const value = f.save(raw, cap); let checked = 0;
  validateMaterialArchive(f.db, 'p', { verifyImage: (artifact, actualRaw, actualView) => { checked++; assert.deepEqual(artifact, preview.artifact); assert.deepEqual(Buffer.from(actualRaw), raw); assert.deepEqual(Buffer.from(actualView), pixels); } });
  assert.equal(checked, 1);
  const { hash, ...body } = structuredClone(value); body.extraction.source.hasAlpha = !body.extraction.source.hasAlpha;
  const forged = { ...body, hash: materialDigest(body) };
  f.db.prepare('UPDATE material_versions SET hash=?,payload=? WHERE material_id=?').run(forged.hash, JSON.stringify(forged), value.materialId);
  assert.throws(() => f.store.get('p', materialRef(forged)), code('INVALID_MATERIAL'));
  f.db.prepare('UPDATE material_versions SET hash=?,payload=? WHERE material_id=?').run(value.hash, JSON.stringify(value), value.materialId);
  const extra = Buffer.from('orphan'); f.db.prepare('INSERT INTO material_image_views VALUES (?,?,?,?)').run('p', materialHash(extra), extra.length, extra.toString('base64'));
  assert.throws(() => validateMaterialArchive(f.db, 'p', { verifyImage: () => {} }), code('INVALID_MATERIAL'));
});
