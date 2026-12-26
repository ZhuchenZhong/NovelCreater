import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { backupRecordText } from './helpers/backup-records.mjs';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
import { makeDocx, docxParagraph, docxRun } from './helpers/docx-fixtures.mjs';
import { textPdf } from './helpers/pdf-fixtures.mjs';
import sharp from 'sharp';

const testRoot = resolve('.test-runs'), metadata = { title: '渡口人物', sourceNote: '确定性原创材料', purpose: 'idea', selected: true, hidden: false };
async function fixture(t) {
  await mkdir(testRoot, { recursive: true }); const directory = await mkdtemp(join(testRoot, 'material-http-'));
  const store = new NovelStore(join(directory, 'novels.sqlite')), connections = new ConnectionStore(':memory:');
  const app = await startWorkbench({ store, connections, port: 0, allowFixture: true });
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  const project = store.createProject({ title: '材料 HTTP', genres: ['悬疑'], brief: '验证材料入口，不调用模型。' });
  const other = store.createProject({ title: '他书', genres: ['现实'], brief: '隔离。' });
  t.after(async () => { await app.close(); connections.close(); store.close(); const path = relative(testRoot, resolve(directory)); assert.ok(path && !path.startsWith('..') && !isAbsolute(path)); await rm(directory, { recursive: true, force: true }); });
  const base = `/projects/${project.id}`, response = (path, options = {}) => fetch(app.url + '/api' + path, { ...options, headers: { 'X-Novel-Session': token, ...options.headers } });
  const api = async (path, method = 'GET', body) => { const r = await response(path, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) }); return { status: r.status, value: await r.json() }; };
  const inspect = async (raw = Buffer.from('\uFEFF# 渡口\r\n甲𠮷乙。'), { id = randomUUID(), projectId = project.id, params = {} } = {}) => {
    const q = new URLSearchParams({ filename: '原件.md', format: 'md', encoding: 'utf-8', ...params });
    const r = await response(`/projects/${projectId}/materials/inspect?${q}`, { method: 'POST', headers: { 'X-Novel-Inspection': id, 'Content-Type': 'application/octet-stream' }, body: raw });
    return { status: r.status, value: await r.json() };
  };
  const save = async (raw, fields = {}) => { const inspected = await inspect(raw); assert.equal(inspected.status, 200, JSON.stringify(inspected.value)); const saved = await api(base + '/materials/save', 'POST', { inspectionId: inspected.value.inspectionId, metadata: { ...metadata, ...fields } }); assert.equal(saved.status, 201, JSON.stringify(saved.value)); return saved.value.material; };
  return { store, connections, app, token, project, other, base, api, response, inspect, save };
}
const ref = material => ({ materialId: material.materialId, version: material.version, hash: material.hash });
const sourceQuery = material => new URLSearchParams(ref(material));
const update = (material, overrides = {}) => ({ ...metadata, filename: material.filename, format: material.format, encoding: material.encoding, materialId: material.materialId, expected: ref(material), ...overrides });

test('HTTP image inspection and stored preview preserve exact pixels, reference versions and session isolation', async t => {
  const f = await fixture(t);
  for (const format of ['png', 'jpeg', 'webp']) {
    const raw = await sharp({ create: { width: 23, height: 17, channels: 4, background: '#567890' } })[format]().toBuffer();
    const inspected = await f.inspect(raw, { params: { filename: `渡口.${format}`, format, encoding: 'binary' } });
    assert.equal(inspected.status, 200, JSON.stringify(inspected.value)); const { inspectionId, preview } = inspected.value;
    assert.equal(preview.extraction.status, 'prepared'); assert.equal('textHash' in preview.extraction, false);
    const path = `${f.base}/materials/inspections/${inspectionId}/image`;
    const view = await f.response(path); assert.equal(view.status, 200); assert.equal(view.headers.get('content-type'), 'image/png');
    assert.equal(view.headers.get('cache-control'), 'no-store'); assert.equal(view.headers.get('x-content-type-options'), 'nosniff');
    const bytes = Buffer.from(await view.arrayBuffer()); assert.equal((await sharp(bytes).metadata()).width, 23);
    assert.equal((await fetch(f.app.url + '/api' + path)).status, 403);
    assert.equal((await f.api(path.replace(f.base, `/projects/${f.other.id}`))).value.error.code, 'MATERIAL_INSPECTION_EXPIRED');
    assert.equal((await f.api(path + '?path=elsewhere')).status, 400);
    assert.equal((await f.api(path.replace('/image', '/text'))).value.error.code, 'MATERIAL_NOT_TEXT');
    const imageReference = { target: 'scene', description: '只参考光线，不采用人物。', focus: ['光线'] };
    const saved = await f.api(f.base + '/materials/save', 'POST', { inspectionId, metadata: { ...metadata, selected: false, imageReference } });
    assert.equal(saved.status, 201, JSON.stringify(saved.value)); const material = saved.value.material, source = sourceQuery(material);
    assert.deepEqual(material.imageReference, imageReference);
    assert.deepEqual(Buffer.from(await (await f.response(`${f.base}/materials/image?${source}`)).arrayBuffer()), bytes);
    assert.deepEqual(Buffer.from(await (await f.response(`${f.base}/materials/original?${source}`)).arrayBuffer()), raw);
    assert.equal((await f.api(path)).value.error.code, 'MATERIAL_INSPECTION_EXPIRED');
    for (const suffix of ['&offset=0', '&hash=' + material.hash]) assert.equal((await f.api(`${f.base}/materials/image?${source}${suffix}`)).status, 400);
    assert.equal((await f.response(`/projects/${f.other.id}/materials/image?${source}`)).status, 404);
    assert.equal((await f.api(`${f.base}/materials/text?${source}`)).value.error.code, 'MATERIAL_NOT_TEXT');
    const changed = await f.api(f.base + '/materials/update', 'POST', update(material, { selected: false, imageReference: { ...imageReference, target: 'item', focus: ['材质'] } }));
    assert.equal(changed.status, 200, JSON.stringify(changed.value)); assert.equal(changed.value.material.version, 2);
    assert.deepEqual((await f.api(`${f.base}/materials/version?${source}`)).value.material.imageReference, imageReference);
    assert.deepEqual(Buffer.from(await (await f.response(`${f.base}/materials/image?${sourceQuery(changed.value.material)}`)).arrayBuffer()), bytes);
  }
  assert.equal(f.store.listJobs(f.project.id).length, 0); assert.equal(f.store.listAccepted(f.project.id).length, 0);
});

test('HTTP failed images retain originals without preview and cancellation invalidates pending image inspection', async t => {
  const f = await fixture(t), raw = Buffer.from('not an image');
  const inspected = await f.inspect(raw, { params: { filename: '损坏.png', format: 'png', encoding: 'binary' } });
  assert.equal(inspected.status, 200); assert.equal(inspected.value.preview.extraction.status, 'failed');
  assert.equal((await f.api(`${f.base}/materials/inspections/${inspected.value.inspectionId}/image`)).value.error.code, 'IMAGE_NOT_PREPARED');
  const saved = await f.api(f.base + '/materials/save', 'POST', { inspectionId: inspected.value.inspectionId, metadata });
  assert.equal(saved.status, 201); assert.equal(saved.value.material.selected, false);
  assert.equal((await f.api(`${f.base}/materials/image?${sourceQuery(saved.value.material)}`)).value.error.code, 'MATERIAL_IMAGE_NOT_PREPARED');
  assert.deepEqual(Buffer.from(await (await f.response(`${f.base}/materials/original?${sourceQuery(saved.value.material)}`)).arrayBuffer()), raw);
  const next = await f.inspect(raw, { params: { filename: '取消.webp', format: 'webp', encoding: 'binary' } });
  assert.equal((await f.api(`${f.base}/materials/inspections/${next.value.inspectionId}`, 'DELETE')).status, 200);
  assert.equal((await f.api(f.base + '/materials/save', 'POST', { inspectionId: next.value.inspectionId, metadata })).value.error.code, 'MATERIAL_INSPECTION_EXPIRED');
  assert.equal(f.store.listMaterials(f.project.id).total, 1);
});

test('HTTP material preview, exact version text/original and schema-17 backup form a zero-model source path', async t => {
  const f = await fixture(t), raw = Buffer.from('\uFEFF# 渡口\r\n甲𠮷乙。'), inspected = await f.inspect(raw);
  assert.equal(inspected.status, 200, JSON.stringify(inspected.value)); assert.equal(inspected.value.preview.extraction.status, 'ready');
  const preview = await f.api(`${f.base}/materials/inspections/${inspected.value.inspectionId}/text?offset=6&limit=1`);
  assert.equal(preview.status, 200, JSON.stringify(preview.value)); assert.equal(preview.value.text, '𠮷');
  const saved = await f.api(f.base + '/materials/save', 'POST', { inspectionId: inspected.value.inspectionId, metadata }); assert.equal(saved.status, 201, JSON.stringify(saved.value));
  const material = saved.value.material, query = sourceQuery(material);
  const version = await f.api(`${f.base}/materials/version?${query}`); assert.equal(version.status, 200); assert.deepEqual(version.value.material, material);
  const text = await f.api(`${f.base}/materials/text?${query}`); assert.equal(text.status, 200, JSON.stringify(text.value)); assert.equal(text.value.text, '# 渡口\n甲𠮷乙。');
  const original = await f.response(`${f.base}/materials/original?${query}`); assert.equal(original.status, 200); assert.deepEqual(Buffer.from(await original.arrayBuffer()), raw);
  assert.match(original.headers.get('content-disposition'), /^attachment;/u); assert.equal(original.headers.get('content-type'), 'application/octet-stream'); assert.equal(original.headers.get('cache-control'), 'no-store');
  const download = await f.response(f.base + '/backup'); assert.equal(download.status, 200); const records = backupRecordText(Buffer.from(await download.arrayBuffer())).trimEnd().split('\n').map(JSON.parse);
  assert.equal(records[0].schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.ok(records.some(r => r.table === 'material_versions'));
  assert.deepEqual(f.store.listJobs(f.project.id), []); assert.deepEqual(f.store.listAccepted(f.project.id), []);
});

test('HTTP metadata edits use expected immutable versions and cannot smuggle replacement bytes or author scope fields', async t => {
  const f = await fixture(t), material = await f.save(Buffer.from('旧原文。'));
  const changed = await f.api(f.base + '/materials/update', 'POST', update(material, { purpose: 'requirement', selected: false, title: '明确要求' }));
  assert.equal(changed.status, 200, JSON.stringify(changed.value)); assert.equal(changed.value.material.version, 2); assert.equal(changed.value.material.rawHash, material.rawHash);
  const old = await f.api(`${f.base}/materials/version?${sourceQuery(material)}`); assert.equal(old.value.material.purpose, 'idea');
  const stale = await f.api(f.base + '/materials/update', 'POST', update(material)); assert.ok(stale.status >= 400 && stale.status < 500);
  for (const forbidden of [{ rawBase64: Buffer.from('注入').toString('base64') }, { projectId: f.other.id }, { readScopeId: randomUUID() }, { hash: '0'.repeat(64) }]) {
    assert.equal((await f.api(f.base + '/materials/update', 'POST', { ...update(changed.value.material), ...forbidden })).status, 400);
  }
  const malformed = await f.inspect(Buffer.from('保存前字段检查')); assert.equal(malformed.status, 200);
  const reject = await f.api(f.base + '/materials/save', 'POST', { inspectionId: malformed.value.inspectionId, metadata: { ...metadata, arbitrary: true } }); assert.equal(reject.status, 400);
  assert.equal((await f.api(f.base + '/materials')).value.items[0].version, 2);
});

test('failed extraction can be retained but metadata updates cannot select it for creation', async t => {
  const f = await fixture(t), raw = Buffer.from([0xff]), material = await f.save(raw);
  assert.equal(material.extraction.status, 'failed'); assert.equal(material.selected, false);
  const rejected = await f.api(f.base + '/materials/update', 'POST', update(material, { selected: true }));
  assert.equal(rejected.status, 400, JSON.stringify(rejected.value)); assert.equal(rejected.value.error.code, 'MATERIAL_EXTRACTION_FAILED');
  const page = await f.api(f.base + '/materials'); assert.equal(page.value.total, 1); assert.deepEqual(page.value.items, [material]);
  const original = await f.response(`${f.base}/materials/original?${sourceQuery(material)}`);
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), raw);
});

test('all material reads and mutations require the local session, exact project and exact source hash', async t => {
  const f = await fixture(t), material = await f.save(), query = sourceQuery(material);
  for (const path of [f.base + '/materials', `${f.base}/materials/version?${query}`, `${f.base}/materials/text?${query}`, `${f.base}/materials/original?${query}`]) assert.equal((await fetch(f.app.url + '/api' + path)).status, 403);
  assert.equal((await fetch(f.app.url + '/api' + f.base + '/materials/update', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(update(material)) })).status, 403);
  for (const operation of ['version', 'text', 'original']) {
    const foreign = await f.response(`/projects/${f.other.id}/materials/${operation}?${query}`); assert.equal(foreign.status, 404);
    const wrong = new URLSearchParams({ ...ref(material), hash: '0'.repeat(64) }); const mismatch = await f.response(`${f.base}/materials/${operation}?${wrong}`); assert.ok(mismatch.status >= 400 && mismatch.status < 500);
  }
  const otherOrigin = await f.response(f.base + '/materials', { headers: { Origin: 'https://untrusted.invalid' } }); assert.equal(otherOrigin.status, 403);
  const full = await f.api(f.base); assert.equal(JSON.stringify(full.value).includes('rawBase64'), false); assert.equal(JSON.stringify(full.value).includes(material.materialId), false);
});

test('HTTP filters and text windows are bounded, typed, and reject unknown or duplicate parameters', async t => {
  const f = await fixture(t), first = await f.save(Buffer.from('𠮷甲乙丙'), { title: '首份' });
  await f.save(Buffer.from('另一个来源'), { title: '第二份' });
  const page = await f.api(f.base + '/materials?limit=1'); assert.equal(page.status, 200); assert.equal(page.value.items.length, 1); assert.ok(page.value.nextCursor);
  const next = await f.api(f.base + '/materials?limit=1&cursor=' + encodeURIComponent(page.value.nextCursor)); assert.equal(next.status, 200); assert.notEqual(next.value.items[0].materialId, page.value.items[0].materialId);
  const source = sourceQuery(first), window = await f.api(`${f.base}/materials/text?${source}&offset=0&limit=1`); assert.equal(window.value.text, '𠮷'); assert.equal(window.value.end, 1);
  for (const suffix of ['limit=21', 'selected=maybe', 'unknown=1', 'limit=1&limit=2']) assert.equal((await f.api(f.base + '/materials?' + suffix)).status, 400);
  for (const suffix of ['&offset=-1', '&offset=999999', '&limit=12001', '&path=C%3A%2Fsecret', '&hash=' + first.hash]) assert.equal((await f.api(`${f.base}/materials/text?${source}${suffix}`)).status, 400);
  const malformed = await f.inspect(Buffer.from('来源'), { params: { ignored: 'not-allowed' } }); assert.equal(malformed.status, 400);
});

test('HTTP cancellation reaches a pending upload without waiting for its incomplete request body', async t => {
  const f = await fixture(t), id = randomUUID();
  await f.api(`${f.base}/materials/inspections/${id}`, 'DELETE');
  assert.equal((await f.inspect(Buffer.from('迟到'), { id })).value.error.code, 'MATERIAL_INSPECTION_EXPIRED');
  const partialId = randomUUID(), query = new URLSearchParams({ filename: 'partial.txt', format: 'txt', encoding: 'utf-8' });
  const request = httpRequest(f.app.url + '/api' + f.base + '/materials/inspect?' + query, { method: 'POST', headers: { 'X-Novel-Session': f.token, 'X-Novel-Inspection': partialId, 'Content-Type': 'application/octet-stream', 'Content-Length': '10000' } });
  request.on('error', () => {}); request.on('response', response => response.resume()); t.after(() => request.destroy());
  request.write(Buffer.from('只发送开头'));
  // GET is independently handled and establishes a live server round trip while POST is incomplete.
  assert.equal((await f.api(f.base + '/materials')).status, 200);
  const cancel = f.api(`${f.base}/materials/inspections/${partialId}`, 'DELETE');
  let timer; const outcome = await Promise.race([cancel, new Promise(resolve => { timer = setTimeout(() => resolve({ status: 'timeout' }), 1500); })]); clearTimeout(timer);
  request.destroy(); await cancel.catch(() => {}); assert.equal(outcome.status, 200, 'DELETE must not queue behind the incomplete POST');
  assert.equal((await f.api(f.base + '/materials')).value.total, 0);
});

test('archival and successful project restoration invalidate pending material confirmation while keeping immutable originals readable', async t => {
  const f = await fixture(t), material = await f.save(Buffer.from('持久材料。'));
  const archived = await f.api(f.base + '/archive', 'POST', { archived: true }); assert.equal(archived.status, 200);
  assert.ok((await f.inspect()).status >= 400); assert.ok((await f.api(f.base + '/materials/update', 'POST', update(material))).status >= 400);
  assert.equal((await f.response(`${f.base}/materials/original?${sourceQuery(material)}`)).status, 200);
  assert.equal((await f.api(f.base + '/archive', 'POST', { archived: false })).status, 200);
  const backup = await f.response(f.base + '/backup'); assert.equal(backup.status, 200); const bytes = Buffer.from(await backup.arrayBuffer());
  const pending = await f.inspect(Buffer.from('恢复前尚未确认')); assert.equal(pending.status, 200);
  const inspected = await f.response('/backups/inspect', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Novel-Inspection': randomUUID() }, body: bytes });
  assert.equal(inspected.status, 200); const check = await inspected.json();
  const restored = await f.api('/backups/import', 'POST', { inspectionId: check.inspectionId, mode: 'replace' }); assert.equal(restored.status, 200, JSON.stringify(restored.value));
  const save = await f.api(f.base + '/materials/save', 'POST', { inspectionId: pending.value.inspectionId, metadata }); assert.equal(save.value.error.code, 'MATERIAL_INSPECTION_CHANGED');
  assert.equal((await f.api(f.base + '/materials')).value.total, 1);
  const original = await f.response(`${f.base}/materials/original?${sourceQuery(material)}`); assert.equal(original.status, 200); assert.equal(await original.text(), '持久材料。');
});

test('DOCX and mixed PDF HTTP uploads preserve originals, explicit coverage acceptance, locations and historical versions', async t => {
  const f = await fixture(t);
  for (const [format, raw, expected] of [
    ['docx', await makeDocx(docxParagraph(docxRun('甲𠮷乙。')) + docxParagraph(docxRun('渡口留有两封信。'))), '甲𠮷乙。'],
    ['pdf', textPdf([{ text: 'River ferry', image: true }, { text: 'Two letters' }]), 'River ferry'],
  ]) {
    const inspect = () => f.inspect(raw, { params: { filename: `参考.${format}`, format, encoding: 'binary' } });
    const rejected = await inspect(); assert.equal(rejected.status, 200);
    const missing = await f.api(f.base + '/materials/save', 'POST', { inspectionId: rejected.value.inspectionId, metadata });
    assert.equal(missing.status, 400); assert.equal(missing.value.error.code, 'MATERIAL_TEXT_ONLY_REQUIRED');
    const inspected = await inspect(), preview = inspected.value.preview;
    assert.equal(preview.extraction.status, 'ready'); assert.equal(preview.extraction.coverage, 'text-only');
    const window = await f.api(`${f.base}/materials/inspections/${inspected.value.inspectionId}/text?offset=0&limit=12000`);
    assert.equal(window.status, 200); assert.ok(window.value.text.includes(expected));
    assert.equal(window.value.document.artifactHash, preview.extraction.artifactHash);
    assert.equal(window.value.document.segments[0].kind, format === 'pdf' ? 'pdf-page' : 'extracted-paragraph');
    const acceptedTextOnly = { artifactHash: preview.extraction.artifactHash };
    const saved = await f.api(f.base + '/materials/save', 'POST', { inspectionId: inspected.value.inspectionId, metadata: { ...metadata, acceptedTextOnly } });
    assert.equal(saved.status, 201, JSON.stringify(saved.value)); const first = saved.value.material;
    assert.deepEqual(first.acceptedTextOnly, acceptedTextOnly); assert.equal(first.selected, true);
    const original = await f.response(`${f.base}/materials/original?${sourceQuery(first)}`); assert.deepEqual(Buffer.from(await original.arrayBuffer()), raw);
    const text = await f.api(`${f.base}/materials/text?${sourceQuery(first)}&offset=0&limit=12000`);
    assert.equal(text.value.text, window.value.text); assert.deepEqual(text.value.document, window.value.document);
    if (format === 'pdf') assert.ok(text.value.document.issues.some(issue => issue.code === 'images-not-read'));
    const changed = await f.api(f.base + '/materials/update', 'POST', { ...update(first), selected: false, acceptedTextOnly: null });
    assert.equal(changed.status, 200, JSON.stringify(changed.value)); assert.equal(changed.value.material.acceptedTextOnly, undefined);
    assert.equal((await f.api(`${f.base}/materials/version?${sourceQuery(first)}`)).value.material.selected, true);
    const bypass = await f.api(f.base + '/materials/update', 'POST', { ...update(changed.value.material), selected: true });
    assert.equal(bypass.value.error.code, 'MATERIAL_TEXT_ONLY_REQUIRED');
    const shape = await f.api(f.base + '/materials/update', 'POST', { ...update(changed.value.material), extraction: preview.extraction });
    assert.equal(shape.status, 400, 'The HTTP client cannot supply extraction artifacts');
  }
  assert.equal(f.store.listJobs(f.project.id).length, 0); assert.equal(f.store.listBillingRequests({ projectId: f.project.id }).summary.totalRequests, 0);
});

test('image-only PDF and malformed DOCX remain unselected originals; binary/text mismatches fail before parsing', async t => {
  const f = await fixture(t);
  for (const [format, raw, reason] of [['pdf', textPdf([{ image: true }]), 'empty-text'], ['docx', Buffer.from('invalid zip'), 'unsupported-document']]) {
    const inspected = await f.inspect(raw, { params: { filename: `原件.${format}`, format, encoding: 'binary' } });
    assert.equal(inspected.status, 200); assert.equal(inspected.value.preview.extraction.status, 'failed'); assert.equal(inspected.value.preview.extraction.error, reason);
    const stored = await f.api(f.base + '/materials/save', 'POST', { inspectionId: inspected.value.inspectionId, metadata });
    assert.equal(stored.status, 201, JSON.stringify(stored.value)); assert.equal(stored.value.material.selected, false);
    assert.equal((await f.api(`${f.base}/materials/text?${sourceQuery(stored.value.material)}&offset=0`)).value.error.code, 'MATERIAL_EXTRACTION_FAILED');
  }
  for (const [format, encoding] of [['pdf', 'utf-8'], ['txt', 'binary'], ['docx', 'gb18030']]) {
    assert.equal((await f.inspect(Buffer.from('not parsed'), { params: { format, encoding } })).status, 400);
  }
});

test('HTTP document backup restoration revalidates originals and invalidates an outstanding document preview', async t => {
  const f = await fixture(t), raw = textPdf([{ text: 'A fixed source', image: true }]);
  const inspect = () => f.inspect(raw, { params: { filename: '来源.pdf', format: 'pdf', encoding: 'binary' } });
  const upload = await inspect();
  const stored = await f.api(f.base + '/materials/save', 'POST', { inspectionId: upload.value.inspectionId, metadata: { ...metadata, selected: false } });
  assert.equal(stored.status, 201);
  const backup = await f.response(f.base + '/backup'); assert.equal(backup.status, 200); const bytes = Buffer.from(await backup.arrayBuffer());
  const pending = await inspect(); assert.equal(pending.status, 200);
  const inspected = await f.response('/backups/inspect', { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Novel-Inspection': randomUUID() }, body: bytes });
  assert.equal(inspected.status, 200); const check = await inspected.json();
  const restored = await f.api('/backups/import', 'POST', { inspectionId: check.inspectionId, mode: 'replace' });
  assert.equal(restored.status, 200, JSON.stringify(restored.value));
  const rejected = await f.api(f.base + '/materials/save', 'POST', { inspectionId: pending.value.inspectionId, metadata: { ...metadata, selected: false } });
  assert.equal(rejected.value.error.code, 'MATERIAL_INSPECTION_CHANGED');
  assert.deepEqual(Buffer.from(await (await f.response(`${f.base}/materials/original?${sourceQuery(stored.value.material)}`)).arrayBuffer()), raw);
});
