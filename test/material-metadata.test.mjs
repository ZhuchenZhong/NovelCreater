import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { MATERIAL_SCHEMA, MaterialPersistence, storedMaterialVersion, validateMaterialArchive } from '../dist/materials/persistence.js';
import { prepareImageMaterial } from '../dist/materials/image-admission.js';
import { prepareDocumentMaterial } from '../dist/materials/document-admission.js';
import { materialRef } from '../dist/materials/domain.js';
import { materialDigest, materialHash, materialUnits } from '../dist/materials/parser.js';
import { materialQueryResult } from '../dist/materials/query.js';
import { makeDocx, docxParagraph as p, docxRun as r } from './helpers/docx-fixtures.mjs';

const code = expected => error => error?.code === expected;
const image = await sharp({ create: { width: 240, height: 160, channels: 4, background: '#aabbcc' } }).png().toBuffer();
function fixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys=ON; CREATE TABLE projects(id TEXT PRIMARY KEY) STRICT; CREATE TABLE jobs(id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE events(sequence INTEGER PRIMARY KEY,project_id TEXT NOT NULL,job_id TEXT NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL,created_at INTEGER NOT NULL) STRICT; ${MATERIAL_SCHEMA}`);
  db.exec("INSERT INTO projects VALUES ('p'),('q'); INSERT INTO jobs VALUES ('j');");
  let guarded = null;
  const observed = { prepare(sql) {
    if (guarded) {
      guarded.push(sql);
      if (/\bFROM\s+(?:material_blobs|material_image_views|material_images|material_extractions)\b/iu.test(sql)) {
        const columns = sql.slice(0, sql.toUpperCase().indexOf('FROM'));
        assert.doesNotMatch(columns, /\bpayload\b|\*/iu, 'Metadata queries must not fetch content or document manifests.');
      }
    }
    return db.prepare(sql);
  } };
  const state = { generation: 0, sources: [], version: 'material-read-v1', admitted: new Map() }, lease = { projectId: 'p', jobId: 'j', token: 'owner', fence: 1 };
  const store = new MaterialPersistence(observed, { now: () => 1000, project: id => ({ id }), assertAvailable: () => {}, assertLease: () => ({ id: 'j' }),
    assertCreationScope: (_lease, binding) => state.admitted.get(binding.attemptKey) ?? state.sources, creationScopeVersion: () => state.version, restorationGeneration: () => state.generation });
  const tx = fn => { db.exec('BEGIN'); try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } };
  const input = (format, extra = {}) => ({ filename: `材料.${format}`, title: '材料', sourceNote: '', format, encoding: ['txt', 'md'].includes(format) ? 'utf-8' : 'binary',
    purpose: 'research', selected: false, hidden: false, ...extra });
  const saveText = (text, extra = {}) => tx(() => store.save('p', input('txt', { rawBase64: Buffer.from(text).toString('base64'), ...extra })));
  const saveImage = async (extra = {}) => { const cap = await prepareImageMaterial('p', state.generation, image, 'png'); return tx(() => store.savePreparedImage('p', input('png', { rawBase64: image.toString('base64'), ...extra }), cap)); };
  const saveDocument = async (extra = {}) => { const bytes = await makeDocx(p(r('甲𠮷乙。')) + p(r('尾段。'))), cap = await prepareDocumentMaterial('p', state.generation, bytes, 'docx'); return tx(() => store.savePrepared('p', input('docx', { rawBase64: bytes.toString('base64'), ...extra }), cap)); };
  const update = (v, extra = {}) => tx(() => store.save('p', input(v.format, { materialId: v.materialId, expected: materialRef(v), ...extra })));
  const guard = fn => { const queries = []; guarded = queries; try { return { value: fn(), queries }; } finally { guarded = null; } };
  const rollback = fn => { db.exec('SAVEPOINT probe'); try { fn(); } finally { db.exec('ROLLBACK TO probe; RELEASE probe;'); } };
  function begin(sources, version = 'material-read-v1') {
    state.sources = sources.map(materialRef); state.version = version;
    const binding = { inputHash: materialHash('input'), creationRevision: 1, creationHash: materialHash('admission'), attemptKey: `intake:${sources[0].materialId}:1` };
    state.admitted.set(binding.attemptKey, state.sources); return tx(() => store.begin(lease, binding));
  }
  return { db, store, state, lease, tx, input, saveText, saveImage, saveDocument, update, guard, rollback, begin };
}

// Retains the old full-content loading route as a result oracle. No metadata
// optimization participates in this independent page/cursor comparison.
function previousList(f, query = {}) {
  const heads = f.db.prepare(`SELECT v.material_id,v.version,v.hash FROM material_versions v WHERE project_id='p' AND NOT EXISTS
    (SELECT 1 FROM material_versions n WHERE n.project_id=v.project_id AND n.material_id=v.material_id AND n.version>v.version) ORDER BY v.material_id COLLATE BINARY`)
    .all().map(row => storedMaterialVersion(f.db, 'p', { materialId: row.material_id, version: row.version, hash: row.hash }));
  const sources = heads.filter(v => (query.includeHidden || !v.hidden) && (query.selected === undefined || v.selected === query.selected));
  const { selected, includeHidden, ...readQuery } = query;
  const { kind, ...page } = materialQueryResult(sources, () => assert.fail('List must not resolve text'), materialDigest({ projectId: 'p', heads: heads.map(materialRef),
    generation: f.state.generation, selected: selected ?? null, hidden: !!includeHidden }), { kind: 'list', ...readQuery });
  assert.equal(kind, 'list'); return page;
}

test('mixed metadata pages avoid binary and document manifest SQL while retaining exact pages, order and cursor invalidation', async t => {
  const f = fixture(t), first = await f.saveImage(), doc = await f.saveDocument(), text = f.saveText('正文𠮷', { selected: true });
  const head = f.update(first, { title: '新图', selected: true });
  let cursor, ids = [], firstCursor;
  do {
    const query = { limit: 1, ...(cursor ? { cursor } : {}) }, expected = previousList(f, query);
    const { value: page, queries } = f.guard(() => f.store.list('p', query));
    assert.deepEqual(page, expected); assert.equal(page.skipped, 0); assert.ok(materialUnits(page) <= 16_000);
    assert.equal(queries.filter(sql => /SELECT v\.\* FROM material_versions/u.test(sql)).length, 1);
    ids.push(...page.items.map(materialRef)); cursor = page.nextCursor; firstCursor ??= cursor;
  } while (cursor);
  assert.equal(ids.length, 3); assert.deepEqual(new Set(ids.map(v => v.hash)), new Set([head, doc, text].map(v => v.hash)));
  assert.deepEqual(new Set(f.guard(() => f.store.selected('p')).value.map(v => v.hash)), new Set([head.hash, text.hash]));
  f.state.generation++;
  assert.throws(() => f.store.list('p', { limit: 1, cursor: firstCursor }), code('MATERIAL_CURSOR_CHANGED'));
  f.state.generation--; f.update(text, { title: '新文字' });
  assert.throws(() => f.store.list('p', { limit: 1, cursor: firstCursor }), code('MATERIAL_CURSOR_CHANGED'));
});

test('metadata rejects corrupted version identity, dangling or cross-project artifact refs and incorrect declared lengths', async t => {
  const f = fixture(t), first = await f.saveImage(), img = f.update(first), doc = await f.saveDocument();
  const cases = [
    ['version hash', () => f.db.prepare('UPDATE material_versions SET payload=? WHERE material_id=? AND version=?').run(JSON.stringify({ ...img, title: 'tampered' }), img.materialId, img.version)],
    ['row source', () => f.db.prepare('UPDATE material_versions SET raw_hash=? WHERE material_id=?').run(materialHash('wrong'), img.materialId)],
    ['row timestamp', () => f.db.prepare('UPDATE material_versions SET created_at=0 WHERE material_id=?').run(img.materialId)],
    ['raw length', () => f.db.prepare("UPDATE material_blobs SET bytes=bytes+1 WHERE kind='raw' AND hash=?").run(img.rawHash)],
    ['text length', () => f.db.prepare("UPDATE material_blobs SET bytes=bytes+1 WHERE kind='text' AND hash=?").run(doc.extraction.textHash)],
    ['missing raw', () => f.db.prepare("DELETE FROM material_blobs WHERE kind='raw' AND hash=?").run(doc.rawHash)],
    ['missing artifact', () => f.db.prepare('DELETE FROM material_extractions WHERE hash=?').run(doc.extraction.artifactHash)],
    ['other project artifact', () => f.db.prepare("UPDATE material_images SET project_id='q' WHERE hash=?").run(img.extraction.artifactHash)],
    ['artifact source', () => f.db.prepare('UPDATE material_extractions SET raw_hash=? WHERE hash=?').run(img.rawHash, doc.extraction.artifactHash)],
    ['artifact view', () => f.db.prepare('UPDATE material_images SET view_hash=? WHERE hash=?').run(materialHash('different'), img.extraction.artifactHash)],
    ['view length', () => f.db.prepare('UPDATE material_image_views SET bytes=bytes+1 WHERE hash=?').run(img.extraction.view.hash)],
    ['missing previous', () => f.db.prepare('DELETE FROM material_versions WHERE material_id=? AND version=1').run(img.materialId)],
  ];
  for (const [label, mutate] of cases) f.rollback(() => { mutate(); assert.throws(() => f.guard(() => f.store.list('p')), code('INVALID_MATERIAL'), label); });
  assert.equal(f.guard(() => f.store.list('p')).value.total, 2);
});

test('metadata does not claim content verification: corrupted original, PNG, text or document artifact still fails actual reads and archive validation', async t => {
  const f = fixture(t), img = await f.saveImage(), doc = await f.saveDocument(), imageScope = f.begin([img], 'material-read-v2'), docScope = f.begin([doc]);
  const expected = f.store.list('p');
  const cases = [
    ["UPDATE material_blobs SET payload='AAAA' WHERE kind='raw' AND hash=?", img.rawHash,
      () => f.store.imageBytes('p', materialRef(img)), () => f.store.read(f.lease, imageScope.id, 'bad-image', { kind: 'image', source: materialRef(img) })],
    ["UPDATE material_image_views SET payload='AAAA' WHERE hash=?", img.extraction.view.hash,
      () => f.store.imageBytes('p', materialRef(img)), () => f.store.read(f.lease, imageScope.id, 'bad-pixels', { kind: 'image', source: materialRef(img) })],
    ["UPDATE material_blobs SET payload='tampered' WHERE kind='text' AND hash=?", doc.extraction.textHash,
      () => f.store.text('p', materialRef(doc), 0), () => f.store.read(f.lease, docScope.id, 'bad-text', { kind: 'text', source: materialRef(doc), offset: 0 })],
  ];
  for (const [sql, hash, preview, read] of cases) f.rollback(() => {
    f.db.prepare(sql).run(hash); assert.deepEqual(f.guard(() => f.store.list('p')).value, expected);
    assert.throws(preview, code('INVALID_MATERIAL')); assert.throws(read, code('INVALID_MATERIAL'));
    assert.throws(() => validateMaterialArchive(f.db, 'p'), code('INVALID_MATERIAL'));
    assert.equal(f.db.prepare('SELECT count(*) n FROM material_reads').get().n, 0);
  });
  f.rollback(() => {
    f.db.prepare("UPDATE material_extractions SET payload='{}' WHERE hash=?").run(doc.extraction.artifactHash);
    assert.deepEqual(f.guard(() => f.store.list('p')).value, expected);
    assert.throws(() => f.store.get('p', materialRef(doc)), code('INVALID_MATERIAL'));
    assert.throws(() => f.store.text('p', materialRef(doc), 0), code('INVALID_MATERIAL'));
  });
});

test('legacy TXT and MD list and actual Unicode read receipts retain their original bytes and evidence boundaries', t => {
  const f = fixture(t), txt = f.saveText('\uFEFF甲𠮷乙。\r\n末行', { selected: true }), md = f.saveText('# 来源\n正文', { format: 'md', filename: '来源.md', selected: true });
  for (const query of [{}, { limit: 1 }, { query: '来源' }, { selected: true }, { purpose: 'research', includeHidden: true }]) {
    assert.deepEqual(f.guard(() => f.store.list('p', query)).value, previousList(f, query));
  }
  const scope = f.begin([txt, md]), receipt = f.tx(() => f.store.read(f.lease, scope.id, 'unicode', { kind: 'text', source: materialRef(txt), offset: 1, limit: 1 }));
  assert.deepEqual(receipt.result, { kind: 'text', source: materialRef(txt), textHash: txt.extraction.textHash, start: 1, end: 2, text: '𠮷', total: 7, nextOffset: 2 });
  assert.equal(receipt.resultHash, materialDigest(receipt.result)); assert.equal(receipt.units, materialUnits(receipt));
  assert.deepEqual(Object.keys(receipt), ['id', 'scopeId', 'toolCallId', 'query', 'result', 'resultHash', 'units', 'createdAt']);
  assert.deepEqual(f.store.manifest('p', scope.id), { scope, reads: [receipt] });
  assert.deepEqual(f.tx(() => f.store.read(f.lease, scope.id, 'unicode', receipt.query)), receipt);
  assert.throws(() => f.store.validateEvidence(f.lease, scope.id, [{ readId: receipt.id, source: materialRef(txt), textHash: txt.extraction.textHash,
    start: 0, end: 1, quote: '甲', path: '/summary' }], { summary: '未读位置' }), code('MATERIAL_EVIDENCE'));
});
