import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../dist/core/domain.js';
import { MATERIAL_SCHEMA, MaterialPersistence, validateMaterialArchive } from '../dist/materials/persistence.js';
import { materialDigest, materialHash, materialUnits } from '../dist/materials/parser.js';
import { materialRef } from '../dist/materials/domain.js';

const code = value => error => error?.code === value;
function fixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`PRAGMA foreign_keys=ON; CREATE TABLE projects(id TEXT PRIMARY KEY) STRICT; CREATE TABLE jobs(id TEXT PRIMARY KEY,project_id TEXT NOT NULL) STRICT;
    CREATE TABLE events(sequence INTEGER PRIMARY KEY,project_id TEXT NOT NULL,job_id TEXT NOT NULL,type TEXT NOT NULL,data TEXT NOT NULL,created_at INTEGER NOT NULL) STRICT; ${MATERIAL_SCHEMA}`);
  for (const id of ['p', 'q']) { db.prepare('INSERT INTO projects VALUES (?)').run(id); db.prepare('INSERT INTO jobs VALUES (?,?)').run(`${id}-job`, id); }
  const lease = { projectId: 'p', jobId: 'p-job', token: 'current-worker', fence: 1 };
  const binding = { inputHash: materialHash('input'), creationRevision: 3, creationHash: materialHash('admission'), attemptKey: 'intake:item-1:1' };
  const state = { sources: [], generation: 0, archived: false, live: true, now: 1000, binding };
  const store = new MaterialPersistence(db, {
    now: () => state.now++, project: id => { if (!['p', 'q'].includes(id)) throw new DomainError('PROJECT_NOT_FOUND', 'missing'); return { id }; },
    assertAvailable: () => { if (state.archived) throw new DomainError('PROJECT_ARCHIVED', 'archived'); },
    assertLease: value => { if (!state.live || value.token !== lease.token || value.fence !== lease.fence) throw new DomainError('LEASE_LOST', 'lost'); return { id: value.jobId }; },
    assertCreationScope: (value, candidate) => { if (value.projectId !== 'p' || materialDigest(candidate) !== materialDigest(state.binding)) throw new DomainError('MATERIAL_SCOPE_CHANGED', 'changed'); return state.sources; },
    restorationGeneration: () => state.generation,
  });
  const tx = fn => { db.exec('BEGIN'); try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } };
  const input = (text = '甲𠮷乙\n铜钥匙交给阿弥。', overrides = {}) => ({ filename: '材料.txt', title: '渡口想法', sourceNote: '', format: 'txt', encoding: 'utf-8', purpose: 'idea', selected: true, hidden: false, rawBase64: Buffer.from(text).toString('base64'), ...overrides });
  const save = (text, overrides) => tx(() => store.save('p', input(text, overrides)));
  const begin = refs => { state.sources = refs; return tx(() => store.begin(lease, binding)); };
  return { db, store, lease, binding, state, tx, input, save, begin };
}

test('materials keep original bytes, Unicode normalization, separate equal-content identities and immutable metadata versions', t => {
  const f = fixture(t), raw = Buffer.from('\uFEFF甲𠮷乙\r\n铜钥匙。\r结尾');
  const first = f.save('', { rawBase64: raw.toString('base64') }), second = f.save('', { rawBase64: raw.toString('base64') });
  assert.notEqual(first.materialId, second.materialId); assert.equal(first.rawHash, second.rawHash);
  assert.deepEqual(Buffer.from(f.store.original('p', materialRef(first))), raw);
  assert.equal(f.store.text('p', materialRef(first), 1, 2).text, '𠮷乙');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_blobs').get().n, 2);
  const { rawBase64: _, ...metadata } = f.input();
  const changed = f.tx(() => f.store.save('p', { ...metadata, materialId: first.materialId, expected: materialRef(first), title: '明确要求', purpose: 'requirement', hidden: true }));
  assert.equal(changed.version, 2); assert.equal(changed.rawHash, first.rawHash); assert.equal(changed.previous.hash, first.hash);
  assert.equal(f.store.get('p', materialRef(first)).purpose, 'idea');
  assert.deepEqual(f.store.selected('p'), [materialRef(second)]);
  assert.throws(() => f.tx(() => f.store.save('p', { ...metadata, materialId: first.materialId, expected: materialRef(first) })), code('MATERIAL_VERSION_CONFLICT'));
  assert.throws(() => f.store.get('q', materialRef(first)), code('MATERIAL_NOT_FOUND'));
  validateMaterialArchive(f.db, 'p');
});

test('invalid extraction preserves raw bytes and records a material error without manufacturing text', t => {
  const f = fixture(t);
  for (const [bytes, expected] of [[Buffer.from([0xff, 0xfe, 65, 0]), 'MATERIAL_ENCODING'], [Buffer.from([0xff]), 'MATERIAL_ENCODING'], [Buffer.from('a\0b'), 'MATERIAL_CONTROL_CHARACTER'], [Buffer.alloc(0), 'MATERIAL_EMPTY']]) {
    const value = f.save('', { rawBase64: bytes.toString('base64'), selected: false });
    assert.deepEqual(value.extraction, { recipe: 'text-lf-bom-v1', status: 'failed', error: expected });
    assert.deepEqual(Buffer.from(f.store.original('p', materialRef(value))), bytes);
    assert.throws(() => f.store.text('p', materialRef(value), 0), code('MATERIAL_EXTRACTION_FAILED'));
  }
  assert.throws(() => f.save('', { rawBase64: 'YQ' }), code('INVALID_MATERIAL'));
  assert.throws(() => f.save('', { filename: '../材料.txt' }), code('INVALID_MATERIAL'));
  validateMaterialArchive(f.db, 'p');
});

test('failed sources cannot be selected by direct save, metadata update or a self-rehashed archived version', t => {
  const f = fixture(t), rawBase64 = Buffer.from([0xff]).toString('base64');
  assert.throws(() => f.save('', { rawBase64 }), code('MATERIAL_EXTRACTION_FAILED'));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM material_blobs').get().n, 0);
  const value = f.save('', { rawBase64, selected: false });
  const { rawBase64: _, ...metadata } = f.input();
  assert.throws(() => f.tx(() => f.store.save('p', { ...metadata, materialId: value.materialId, expected: materialRef(value) })), code('MATERIAL_EXTRACTION_FAILED'));
  assert.equal(f.store.list('p').items[0].version, 1);
  const { hash: _hash, ...body } = value, forged = { ...body, selected: true };
  const hash = materialDigest(forged);
  f.db.prepare('UPDATE material_versions SET hash=?,payload=? WHERE material_id=?').run(hash, JSON.stringify({ ...forged, hash }), value.materialId);
  assert.throws(() => validateMaterialArchive(f.db, 'p'), code('MATERIAL_EXTRACTION_FAILED'));
});

test('metadata pages do not lose ordinary records at the serialized budget boundary and cursors reject changed heads/restoration', t => {
  const f = fixture(t), records = [];
  for (let i = 0; i < 18; i++) records.push(f.save(`正文${i}`, { title: `条目${i}`, sourceNote: '来源说明'.repeat(500) }));
  let page = f.store.list('p', { limit: 20 }), ids = [];
  const oldCursor = page.nextCursor; assert.ok(oldCursor); assert.ok(page.items.length < 18);
  for (let n = 0; n < 20; n++) { ids.push(...page.items.map(v => v.materialId)); assert.equal(page.skipped, 0); assert.ok(materialUnits(page) <= 16000); if (!page.nextCursor) break; page = f.store.list('p', { limit: 20, cursor: page.nextCursor }); }
  assert.deepEqual(new Set(ids), new Set(records.map(v => v.materialId))); assert.equal(ids.length, 18);
  f.state.generation++;
  assert.throws(() => f.store.list('p', { limit: 20, cursor: oldCursor }), code('MATERIAL_CURSOR_CHANGED'));
  f.state.generation--;
  f.save('新文件'); assert.throws(() => f.store.list('p', { limit: 20, cursor: oldCursor }), code('MATERIAL_CURSOR_CHANGED'));
});

test('actual receipts are exact Unicode windows; metadata/UI reads grant no source evidence and tool IDs are idempotent', t => {
  const f = fixture(t), first = f.save(), hidden = f.save('不能偷读');
  const scope = f.begin([materialRef(first)]); assert.equal(f.tx(() => f.store.begin(f.lease, f.binding)).id, scope.id);
  f.store.text('p', materialRef(first), 0);
  const list = f.tx(() => f.store.read(f.lease, scope.id, 'list-1', { kind: 'list' }));
  const source = materialRef(first), textHash = first.extraction.textHash, evidence = { readId: list.id, source, textHash, start: 1, end: 2, quote: '𠮷', path: '/summary' };
  assert.throws(() => f.store.validateEvidence(f.lease, scope.id, [evidence], { summary: '使用原句' }), code('MATERIAL_EVIDENCE'));
  const query = { kind: 'text', source, offset: 1, limit: 2 }, read = f.tx(() => f.store.read(f.lease, scope.id, 'read-1', query));
  assert.equal(read.result.text, '𠮷乙'); assert.equal(read.units, materialUnits(read));
  assert.deepEqual(f.tx(() => f.store.read(f.lease, scope.id, 'read-1', query)), read);
  assert.throws(() => f.tx(() => f.store.read(f.lease, scope.id, 'read-1', { ...query, offset: 0 })), code('MATERIAL_CALL_CONFLICT'));
  assert.throws(() => f.tx(() => f.store.read(f.lease, scope.id, 'hidden', { ...query, source: materialRef(hidden) })), code('MATERIAL_SOURCE_NOT_ALLOWED'));
  evidence.readId = read.id;
  assert.doesNotThrow(() => f.store.validateEvidence(f.lease, scope.id, [evidence], { summary: '使用原句' }));
  for (const mutation of [{ quote: '甲' }, { start: 0, end: 1, quote: '甲' }, { path: '/absent' }, { source: materialRef(hidden) }]) assert.throws(() => f.store.validateEvidence(f.lease, scope.id, [{ ...evidence, ...mutation }], { summary: '使用原句' }), code('MATERIAL_EVIDENCE'));
  validateMaterialArchive(f.db, 'p');
});

test('search grants only returned snippets and respects fixed old versions after the library changes', t => {
  const f = fixture(t), old = f.save('甲'.repeat(500) + '铜钥匙𠮷' + '乙'.repeat(600));
  const scope = f.begin([materialRef(old)]);
  const changed = f.save('新稿没有关键词', { materialId: old.materialId, expected: materialRef(old) });
  assert.equal(changed.version, 2);
  const read = f.tx(() => f.store.read(f.lease, scope.id, 'find', { kind: 'search', query: '铜钥匙' }));
  assert.equal(read.result.items.length, 1); const hit = read.result.items[0]; assert.equal(hit.source.hash, old.hash); assert.ok(hit.start > 0); assert.ok(hit.end < 1105);
  assert.throws(() => f.store.validateEvidence(f.lease, scope.id, [{ readId: read.id, source: materialRef(old), textHash: old.extraction.textHash, start: 0, end: 1, quote: '甲', path: '/summary' }], { summary: '不应可用' }), code('MATERIAL_EVIDENCE'));
  validateMaterialArchive(f.db, 'p');
});

test('scope sealing and its output are atomic, require current admission/lease, and cannot be reused after restoration', t => {
  const f = fixture(t), source = f.save(), scope = f.begin([materialRef(source)]), result = { summary: '原文依据' };
  const read = f.tx(() => f.store.read(f.lease, scope.id, 'text', { kind: 'text', source: materialRef(source), offset: 0 }));
  const evidence = [{ readId: read.id, source: materialRef(source), textHash: source.extraction.textHash, start: 0, end: 1, quote: '甲', path: '/summary' }], target = { revision: 4, hash: materialHash('output') };
  assert.throws(() => f.tx(() => { f.store.seal(f.lease, scope.id, f.binding, evidence, result, target); throw Error('transaction failed'); }), /transaction failed/u);
  assert.equal(f.store.scope('p', scope.id).sealed, false);
  f.state.generation++;
  assert.throws(() => f.store.validateEvidence(f.lease, scope.id, evidence, result), code('MATERIAL_SCOPE_CHANGED')); f.state.generation--;
  f.state.live = false; assert.throws(() => f.store.read(f.lease, scope.id, 'late', { kind: 'list' }), code('LEASE_LOST')); f.state.live = true;
  f.tx(() => f.store.seal(f.lease, scope.id, f.binding, evidence, result, target));
  assert.equal(f.store.scope('p', scope.id).sealed, true);
  assert.throws(() => f.store.read(f.lease, scope.id, 'late', { kind: 'list' }), code('MATERIAL_SCOPE_CHANGED'));
  assert.ok(!JSON.stringify(f.store.manifest('p', scope.id)).includes('current-worker'));
  validateMaterialArchive(f.db, 'p');
});

test('JSON escaping reduces a text page without dropping bytes and receipt budgets survive archive replay', t => {
  const f = fixture(t), text = ('\\\n\t𠮷').repeat(5000), source = f.save(text), scope = f.begin([materialRef(source)]);
  let offset = 0, restored = '';
  for (let i = 0; i < 20; i++) {
    const read = f.tx(() => f.store.read(f.lease, scope.id, `page-${i}`, { kind: 'text', source: materialRef(source), offset, limit: 12000 }));
    assert.ok(read.units <= 16000); assert.equal(materialUnits(read), read.units); restored += read.result.text;
    if (read.result.nextOffset === null) break; assert.ok(read.result.nextOffset > offset); offset = read.result.nextOffset;
  }
  assert.equal(restored, text); validateMaterialArchive(f.db, 'p');
});

test('rehashed derived text or receipt payload still fails replay against immutable originals', t => {
  const f = fixture(t), source = f.save(), scope = f.begin([materialRef(source)]);
  const read = f.tx(() => f.store.read(f.lease, scope.id, 'read', { kind: 'text', source: materialRef(source), offset: 0 }));
  const tampered = structuredClone(read.result); tampered.text = tampered.text.replace('甲', '丙');
  f.db.prepare('UPDATE material_reads SET result=?,result_hash=? WHERE id=?').run(JSON.stringify(tampered), materialDigest(tampered), read.id);
  assert.throws(() => validateMaterialArchive(f.db, 'p'));
  assert.throws(() => f.store.validateEvidence(f.lease, scope.id, [{ readId: read.id, source: materialRef(source), textHash: source.extraction.textHash, start: 0, end: 1, quote: '丙', path: '/summary' }], { summary: '伪造' }), code('MATERIAL_EVIDENCE'));
  f.db.prepare('UPDATE material_reads SET result=?,result_hash=? WHERE id=?').run(JSON.stringify(read.result), read.resultHash, read.id);
  const body = structuredClone(source); body.extraction.textHash = materialHash('伪造文本'); body.extraction.textBytes = Buffer.byteLength('伪造文本'); body.extraction.codePoints = 4;
  const { hash: _, ...withoutHash } = body; body.hash = materialDigest(withoutHash);
  f.db.prepare('INSERT INTO material_blobs VALUES (?,?,?,?,?)').run('p', 'text', body.extraction.textHash, body.extraction.textBytes, '伪造文本');
  f.db.prepare('UPDATE material_versions SET payload=?,hash=?,text_hash=? WHERE project_id=? AND material_id=?').run(JSON.stringify(body), body.hash, body.extraction.textHash, 'p', source.materialId);
  assert.throws(() => validateMaterialArchive(f.db, 'p'), code('INVALID_MATERIAL'));
});

test('bounded read admissions cannot be reset by beginning another identical scope', t => {
  const f = fixture(t), source = f.save(), scope = f.begin([materialRef(source)]);
  for (let i = 0; i < 64; i++) f.tx(() => f.store.read(f.lease, scope.id, `call-${i}`, { kind: 'text', source: materialRef(source), offset: 0, limit: 1 }));
  assert.equal(f.tx(() => f.store.begin(f.lease, f.binding)).id, scope.id);
  assert.throws(() => f.tx(() => f.store.read(f.lease, scope.id, 'call-65', { kind: 'list' })), code('MATERIAL_READ_BUDGET'));
  assert.equal(f.store.manifest('p', scope.id).reads.length, 64); validateMaterialArchive(f.db, 'p');
});
