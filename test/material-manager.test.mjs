import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable, PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { NovelStore } from '../dist/core/store.js';
import { MaterialManager } from '../dist/app/material-manager.js';
import { MATERIAL_LIMITS } from '../dist/materials/types.js';
import { materialRef } from '../dist/materials/domain.js';

const code = expected => error => error?.code === expected;
const options = { filename: '参考材料.md', format: 'md', encoding: 'utf-8' };
const metadata = { title: '人物备选', sourceNote: '本地原创夹具', purpose: 'idea', selected: true, hidden: false };
function upload(raw, id = randomUUID(), headers = {}) {
  const request = Readable.from([raw]); request.headers = { 'x-novel-inspection': id, 'content-type': 'application/octet-stream', 'content-length': String(raw.length), ...headers }; return request;
}
function fixture(t) {
  const store = new NovelStore(':memory:'), project = store.createProject({ title: '材料管理测试', genres: ['悬疑'], brief: '保存创作来源，不导入正文。' });
  const foreign = store.createProject({ title: '另一本书', genres: ['历史'], brief: '项目隔离。' });
  const state = { now: 100_000, generation: 0, saves: 0 };
  const manager = new MaterialManager({
    getProject: id => store.getProject(id), getProjectArchiveState: id => store.getProjectArchiveState(id),
    getRestorationState: () => ({ generation: state.generation }),
    saveMaterial: (id, input) => { state.saves++; return store.saveMaterial(id, input); },
  }, () => state.now);
  t.after(async () => { await manager.close(); store.close(); });
  const inspect = (raw = Buffer.from('# 想法\n甲𠮷乙。'), id = randomUUID(), more = {}) => manager.inspect(project.id, upload(raw, id, more), options, new AbortController().signal);
  return { store, project, foreign, state, manager, inspect };
}

test('material preview/confirm preserves bytes, is single-use, and never creates a manuscript job or accepted prose', async t => {
  const f = fixture(t), raw = Buffer.from('\uFEFF# 人物\r\n甲𠮷乙。'), inspected = await f.inspect(raw);
  assert.equal(inspected.preview.extraction.status, 'ready'); assert.equal(inspected.preview.rawBytes, raw.length);
  assert.equal((await f.manager.page(f.project.id, inspected.inspectionId, 6, 1)).text, '𠮷');
  assert.equal(f.store.listMaterials(f.project.id).total, 0);
  const result = await f.manager.confirm(f.project.id, inspected.inspectionId, metadata);
  assert.deepEqual(Buffer.from(f.store.getMaterialBytes(f.project.id, materialRef(result))), raw);
  assert.equal(f.state.saves, 1); assert.deepEqual(f.store.listJobs(f.project.id), []); assert.deepEqual(f.store.listAccepted(f.project.id), []);
  await assert.rejects(f.manager.confirm(f.project.id, inspected.inspectionId, metadata), code('MATERIAL_INSPECTION_EXPIRED'));
});

test('failed decoding remains savable as an unselected original with no fabricated extracted text', async t => {
  const f = fixture(t), raw = Buffer.from([0xff, 0xfe, 65, 0]), inspected = await f.inspect(raw);
  assert.equal(inspected.preview.extraction.status, 'failed');
  await assert.rejects(f.manager.page(f.project.id, inspected.inspectionId, 0), code('MATERIAL_EXTRACTION_FAILED'));
  const saved = await f.manager.confirm(f.project.id, inspected.inspectionId, metadata);
  assert.equal(saved.selected, false); assert.equal(saved.extraction.error, 'MATERIAL_ENCODING');
  assert.deepEqual(Buffer.from(f.store.getMaterialBytes(f.project.id, materialRef(saved))), raw);
  assert.deepEqual(f.store.getSelectedMaterials(f.project.id), []);
});

test('preview capacity, raw-byte limits and filename validation reject before any material is committed', async t => {
  const f = fixture(t), first = await f.inspect(), second = await f.inspect();
  await assert.rejects(f.inspect(), code('MATERIAL_INSPECTION_LIMIT'));
  await f.manager.cancel(f.project.id, first.inspectionId); await f.manager.cancel(f.project.id, second.inspectionId);
  await assert.rejects(f.inspect(Buffer.from('x'), randomUUID(), { 'content-length': String(MATERIAL_LIMITS.fileBytes + 1) }), code('MATERIAL_TOO_LARGE'));
  await assert.rejects(f.inspect(Buffer.alloc(MATERIAL_LIMITS.fileBytes + 1), randomUUID(), { 'content-length': undefined }), code('MATERIAL_TOO_LARGE'));
  await assert.rejects(f.inspect(Buffer.from('x'), randomUUID(), { 'content-length': '2' }), code('MATERIAL_UPLOAD_INCOMPLETE'));
  await assert.rejects(f.inspect(Buffer.from('x'), randomUUID(), { 'content-type': 'application/json' }), code('INVALID_MATERIAL'));
  await assert.rejects(f.manager.inspect(f.project.id, upload(Buffer.from('x')), { ...options, filename: '../outside.md' }, new AbortController().signal), code('INVALID_MATERIAL'));
  assert.equal(f.store.listMaterials(f.project.id).total, 0);
});

test('client UUID cancellation before admission and during a partial upload suppresses late success', async t => {
  const f = fixture(t), id = randomUUID();
  await f.manager.cancel(f.project.id, id); await assert.rejects(f.inspect(Buffer.from('迟到正文'), id), code('MATERIAL_INSPECTION_EXPIRED'));
  const slowId = randomUUID(), request = new PassThrough(); request.headers = { 'x-novel-inspection': slowId, 'content-type': 'application/octet-stream' };
  const operation = f.manager.inspect(f.project.id, request, options, new AbortController().signal);
  const observed = assert.rejects(operation); await setImmediate(); request.write('半个文件'); await setImmediate();
  await f.manager.cancel(f.project.id, slowId); await observed;
  assert.equal(f.store.listMaterials(f.project.id).total, 0);
  const next = await f.inspect(); assert.equal(next.preview.extraction.status, 'ready');
});

test('project binding, restoration generation and expiry invalidate previews without adding materials', async t => {
  const f = fixture(t), first = await f.inspect();
  await assert.rejects(f.manager.confirm(f.foreign.id, first.inspectionId, metadata), code('MATERIAL_INSPECTION_EXPIRED'));
  await assert.rejects(f.manager.cancel(f.foreign.id, first.inspectionId), code('MATERIAL_INSPECTION_EXPIRED'));
  f.state.generation++;
  await assert.rejects(f.manager.confirm(f.project.id, first.inspectionId, metadata), code('MATERIAL_INSPECTION_CHANGED'));
  await f.manager.cancel(f.project.id, first.inspectionId);
  const second = await f.inspect(); f.state.now += 10 * 60_000;
  await assert.rejects(f.manager.confirm(f.project.id, second.inspectionId, metadata), code('MATERIAL_INSPECTION_EXPIRED'));
  assert.equal(f.state.saves, 0);
});

test('concurrent confirmations consume exactly once; replacement still requires the exact prior version', async t => {
  const f = fixture(t), preview = await f.inspect();
  const pair = await Promise.allSettled([f.manager.confirm(f.project.id, preview.inspectionId, metadata), f.manager.confirm(f.project.id, preview.inspectionId, metadata)]);
  assert.equal(pair.filter(v => v.status === 'fulfilled').length, 1); assert.equal(f.state.saves, 1);
  const original = pair.find(v => v.status === 'fulfilled').value;
  const replace = await f.inspect(Buffer.from('不同文本'));
  const changed = await f.manager.confirm(f.project.id, replace.inspectionId, { ...metadata, materialId: original.materialId, expected: materialRef(original) });
  assert.equal(changed.version, 2); assert.notEqual(changed.rawHash, original.rawHash);
  const stale = await f.inspect(Buffer.from('迟到替换'));
  await assert.rejects(f.manager.confirm(f.project.id, stale.inspectionId, { ...metadata, materialId: original.materialId, expected: materialRef(original) }), code('MATERIAL_VERSION_CONFLICT'));
  assert.equal(f.store.listMaterials(f.project.id).total, 1); assert.equal(f.store.listMaterials(f.project.id).items[0].version, 2);
});

test('close interrupts incomplete uploads, waits for cleanup and shares its completion promise', async t => {
  const f = fixture(t), request = new PassThrough(); request.headers = { 'x-novel-inspection': randomUUID(), 'content-type': 'application/octet-stream' };
  const operation = f.manager.inspect(f.project.id, request, options, new AbortController().signal), observed = assert.rejects(operation);
  await setImmediate(); request.write('未发送完'); await setImmediate();
  const first = f.manager.close(), second = f.manager.close(); assert.equal(first, second); await first; await observed;
  await assert.rejects(f.inspect(), code('APP_CLOSING')); assert.equal(f.state.saves, 0);
});

test('overflow cancellation barrier lasts from the newest cancellation, not earlier tombstone expiry', async t => {
  const f = fixture(t);
  for (let i = 0; i < 4096; i++) await f.manager.cancel(f.project.id, randomUUID());
  f.state.now += 9 * 60_000;
  await f.manager.cancel(f.project.id, randomUUID());
  f.state.now += 2 * 60_000;
  await assert.rejects(f.inspect(), code('MATERIAL_INSPECTION_EXPIRED'));
  f.state.now += 8 * 60_000 + 1;
  const inspection = await f.inspect(); assert.equal(inspection.preview.extraction.status, 'ready');
});
