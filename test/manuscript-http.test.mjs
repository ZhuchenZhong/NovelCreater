import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
import { ManuscriptManager } from '../dist/app/manuscript-manager.js';
import { PassThrough } from 'node:stream';

const root = resolve('.test-runs'), budget = { maxRequests: 100, unknownUsagePolicy: 'stop' };
async function fixture(t) {
  await mkdir(root, { recursive: true }); const directory = await mkdtemp(join(root, 'manuscript-http-'));
  const vault = { async protect(value) { return value; }, async unprotect(value) { return value; } };
  const store = new NovelStore(join(directory, 'novels.sqlite')), connections = new ConnectionStore(join(directory, 'connections.sqlite'), { vault });
  const app = await startWorkbench({ store, connections, allowFixture: true, port: 0 });
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  t.after(async () => { await app.close(); connections.close(); store.close(); const inside = relative(root, resolve(directory)); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); await rm(directory, { recursive: true, force: true }); });
  const project = store.createProject({ title: '河岸 <书>', genres: ['悬疑'], brief: '稿件上传到成书的本机协议验证。' });
  const response = (path, options = {}) => fetch(app.url + '/api' + path, { ...options, headers: { 'X-Novel-Session': token, ...options.headers } });
  return { store, connections, app, project, token, response,
    async api(path, method = 'GET', body) {
      const r = await response(path, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
      return { status: r.status, value: await r.json() };
    },
    async inspect(raw, { id = randomUUID(), projectId = project.id, query = {} } = {}) {
      const params = new URLSearchParams({ filename: '原稿.txt', format: 'txt', encoding: 'utf-8', split: 'auto', ...query });
      const r = await response(`/projects/${projectId}/manuscripts/inspect?${params}`, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Novel-Inspection': id }, body: raw });
      return { status: r.status, value: await r.json() };
    },
  };
}
const prefix = f => `/projects/${f.project.id}`;
async function save(f, raw) {
  const inspected = await f.inspect(raw); assert.equal(inspected.status, 200, JSON.stringify(inspected.value));
  const result = await f.api(prefix(f) + '/manuscripts/import', 'POST', { inspectionId: inspected.value.inspectionId, sections: inspected.value.preview.sections });
  assert.equal(result.status, 201, JSON.stringify(result.value)); return { ...result.value, preview: inspected.value.preview };
}
async function configure(f, job, allowRewrite = false) {
  const detail = await f.api(prefix(f) + `/jobs/${job.id}`);
  return f.api(prefix(f) + `/jobs/${job.id}/import-config`, 'POST', { expectedFence: detail.value.importExpectedFence, connectionId: 'fixture', budget, allowRewrite });
}
async function run(f, job) {
  const resumed = await f.api(prefix(f) + `/jobs/${job.id}/resume`, 'POST', {}); assert.equal(resumed.status, 200, JSON.stringify(resumed.value));
  for (let i = 0; i < 200; i++) {
    const result = await f.api(prefix(f) + `/jobs/${job.id}`);
    if (!result.value.active && ['completed', 'blocked', 'paused', 'cancelled'].includes(result.value.job.status)) return result.value;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw Error('Offline source review did not settle');
}

test('HTTP source import preserves original bytes, requires explicit model configuration and exports only gate-accepted text', async t => {
  const f = await fixture(t), raw = Buffer.from('\ufeff第一章 雨\r\n林青把账本留在书房。😀\r\n第二章 码头\r\n【待修复】她随手翻开一直拿在手里的账本。\r\n');
  const { job } = await save(f, raw); assert.equal(job.kind, 'import'); assert.equal(job.status, 'paused');
  const detail = (await f.api(prefix(f) + `/jobs/${job.id}`)).value;
  assert.equal(detail.import.configured, false); assert.equal(detail.import.allowRewrite, false); assert.equal(detail.connectionId, null);
  assert.equal(f.store.listModelRequests(f.project.id, job.id).length, 0); assert.equal(f.store.listAccepted(f.project.id).length, 0);
  assert.equal((await f.api(prefix(f) + '/export?format=epub')).value.error.code, 'MANUSCRIPT_EXPORT_EMPTY');
  const source = (await f.api(prefix(f) + '/manuscripts')).value.sources[0];
  assert.equal((await f.api(prefix(f) + `/manuscripts/${source.id}`)).value.source.text, undefined);
  const original = await f.response(prefix(f) + `/manuscripts/${source.id}/original`);
  assert.deepEqual(Buffer.from(await original.arrayBuffer()), raw); assert.match(original.headers.get('content-disposition'), /filename\*=UTF-8''/u);
  assert.equal(original.headers.get('cache-control'), 'no-store');
  const configured = await configure(f, job); assert.equal(configured.status, 200); assert.equal(configured.value.job.status, 'paused');
  const blocked = await run(f, job); assert.equal(blocked.job.reason, 'import-review-failed'); assert.equal(blocked.job.completedChapters, 1);
  for (const [format, mime] of [['txt', 'text/plain'], ['md', 'text/markdown'], ['epub', 'application/epub+zip']]) {
    const r = await f.response(prefix(f) + `/export?format=${format}`); assert.equal(r.status, 200); assert.ok(r.headers.get('content-type').startsWith(mime));
    const bytes = Buffer.from(await r.arrayBuffer()); assert.equal(bytes.length, Number(r.headers.get('content-length')));
    assert.equal(bytes.includes(Buffer.from('【待修复】')), false, 'Unaccepted chapter must not enter any export');
    if (format === 'epub') assert.equal(bytes.readUInt32LE(), 0x04034b50); else assert.match(bytes.toString('utf8'), /林青把账本留在书房/u);
  }
  assert.equal((await f.api(prefix(f) + '/export')).status, 200, 'Legacy endpoint remains compatible');
  assert.equal((await configure(f, job, true)).status, 200);
  const complete = await run(f, job); assert.equal(complete.job.status, 'completed'); assert.equal(complete.job.completedChapters, 2);
  assert.equal(f.store.getManuscriptSource(f.project.id, source.id).rawHash, source.rawHash);
  assert.match(f.store.listAccepted(f.project.id)[1].text, /转身回书房/u);
});

test('inspection cancellation, one-use tickets and project binding reject late or foreign requests without creating sources', async t => {
  const f = await fixture(t), id = randomUUID(), raw = Buffer.from('第一章\n原文。');
  assert.equal((await f.api(prefix(f) + `/manuscripts/inspections/${id}`, 'DELETE')).status, 200);
  assert.equal((await f.inspect(raw, { id })).value.error.code, 'MANUSCRIPT_INSPECTION_EXPIRED');
  const inspected = await f.inspect(raw); assert.equal(inspected.status, 200);
  const foreign = f.store.createProject({ title: '异项目', brief: '隔离边界', genres: ['历史'] }), foreignPrefix = `/projects/${foreign.id}`;
  for (const [path, method, body] of [
    [`${foreignPrefix}/manuscripts/inspections/${inspected.value.inspectionId}/text`, 'GET'],
    [`${foreignPrefix}/manuscripts/inspections/${inspected.value.inspectionId}`, 'DELETE'],
    [`${foreignPrefix}/manuscripts/import`, 'POST', { inspectionId: inspected.value.inspectionId, sections: inspected.value.preview.sections }],
  ]) assert.equal((await f.api(path, method, body)).value.error.code, 'MANUSCRIPT_INSPECTION_EXPIRED');
  const saved = await f.api(prefix(f) + '/manuscripts/import', 'POST', { inspectionId: inspected.value.inspectionId, sections: inspected.value.preview.sections }); assert.equal(saved.status, 201);
  assert.equal((await f.api(prefix(f) + '/manuscripts/import', 'POST', { inspectionId: inspected.value.inspectionId, sections: inspected.value.preview.sections })).value.error.code, 'MANUSCRIPT_INSPECTION_EXPIRED');
  const source = f.store.listManuscriptSources(f.project.id)[0];
  assert.equal((await f.api(`${foreignPrefix}/manuscripts/${source.id}`)).status, 404);
  assert.equal((await f.api(`${foreignPrefix}/manuscripts/${source.id}/original`)).status, 404);
  assert.deepEqual(f.store.listManuscriptSources(foreign.id), []);
});

test('inspection rejects invalid encoding, format, origin and stale confirmation without partial imports; pages use code points', async t => {
  const f = await fixture(t), raw = Buffer.from('\ufeff😀甲\r\n第一章\r\n乙。');
  const forbidden = await fetch(f.app.url + '/api' + prefix(f) + '/manuscripts'); assert.equal(forbidden.status, 403);
  const foreignOrigin = await f.response(prefix(f) + '/manuscripts', { headers: { Origin: 'https://example.invalid' } }); assert.equal(foreignOrigin.status, 403);
  assert.equal((await f.inspect(Buffer.from([0xff, 0xff]))).value.error.code, 'MANUSCRIPT_ENCODING');
  assert.equal((await f.inspect(raw, { query: { filename: '../原稿.txt' } })).value.error.code, 'MANUSCRIPT_FILENAME');
  assert.equal((await f.inspect(raw, { query: { format: 'pdf' } })).value.error.code, 'MANUSCRIPT_FORMAT');
  const inspected = await f.inspect(raw); assert.equal(inspected.status, 200);
  const page = (await f.api(prefix(f) + `/manuscripts/inspections/${inspected.value.inspectionId}/text?offset=0&limit=2`)).value;
  assert.equal(page.text, '😀甲'); assert.equal(page.nextOffset, 2);
  const next = (await f.api(prefix(f) + `/manuscripts/inspections/${inspected.value.inspectionId}/text?offset=2&limit=2`)).value;
  assert.equal(next.text, '\n第');
  f.store.updatePolicy(f.project.id, { ...f.project.policy, maxRevisions: 4 });
  const stale = await f.api(prefix(f) + '/manuscripts/import', 'POST', { inspectionId: inspected.value.inspectionId, sections: inspected.value.preview.sections });
  assert.equal(stale.status, 409); assert.equal(stale.value.error.code, 'BACKUP_CONFLICT');
  assert.deepEqual(f.store.listManuscriptSources(f.project.id), []); assert.deepEqual(f.store.listJobs(f.project.id), []);
  const broken = await f.inspect(raw); broken.value.preview.sections[0].start = 1;
  assert.equal((await f.api(prefix(f) + '/manuscripts/import', 'POST', { inspectionId: broken.value.inspectionId, sections: broken.value.preview.sections })).status, 400);
  assert.deepEqual(f.store.listManuscriptSources(f.project.id), []);
});

test('preview slots recover after cancellation and failure; archived sources stay readable but cannot be imported or reconfigured', async t => {
  const f = await fixture(t), raw = Buffer.from('第一章\n原文。');
  const first = await f.inspect(raw), second = await f.inspect(raw);
  assert.equal((await f.inspect(raw)).value.error.code, 'MANUSCRIPT_INSPECTION_LIMIT');
  await f.api(prefix(f) + `/manuscripts/inspections/${first.value.inspectionId}`, 'DELETE');
  assert.equal((await f.inspect(Buffer.from([0xff]))).value.error.code, 'MANUSCRIPT_ENCODING');
  const saved = await save(f, raw); assert.equal(saved.job.status, 'paused');
  await f.api(prefix(f) + `/manuscripts/inspections/${second.value.inspectionId}`, 'DELETE');
  await f.api(prefix(f) + '/archive', 'POST', { archived: true });
  assert.equal((await f.inspect(raw)).value.error.code, 'PROJECT_ARCHIVED');
  assert.equal((await configure(f, saved.job)).value.error.code, 'PROJECT_ARCHIVED');
  const source = f.store.listManuscriptSources(f.project.id)[0];
  const r = await f.response(prefix(f) + `/manuscripts/${source.id}/original`); assert.equal(r.status, 200); assert.deepEqual(Buffer.from(await r.arrayBuffer()), raw);
});

test('export manager tracks concurrent downloads, releases failed callbacks and aborts active work before close', async t => {
  const f = await fixture(t), { job } = await save(f, Buffer.from('第一章\n原文。')); await configure(f, job); await run(f, job);
  const manager = new ManuscriptManager(f.store); t.after(() => manager.close());
  const paths = [], ready = []; let reached; const barrier = new Promise(resolve => { reached = resolve; });
  const hold = async (path, metadata, signal) => {
    paths.push(path); assert.equal((await stat(path)).size, metadata.bytes);
    ready.push(true); if (ready.length === 2) reached();
    return new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason), { once: true }); if (signal.aborted) reject(signal.reason); });
  };
  const a = manager.withExport(f.project.id, 'txt', hold, new AbortController().signal);
  const b = manager.withExport(f.project.id, 'epub', hold, new AbortController().signal);
  const settled = Promise.allSettled([a, b]); await barrier;
  await assert.rejects(manager.withExport(f.project.id, 'md', async () => {}, new AbortController().signal), error => error.code === 'MANUSCRIPT_EXPORT_BUSY');
  await manager.close(); assert.ok((await settled).every(r => r.status === 'rejected'));
  for (const path of paths) await assert.rejects(stat(path), error => error.code === 'ENOENT');
  await assert.rejects(manager.withExport(f.project.id, 'txt', async () => {}, new AbortController().signal), error => error.code === 'APP_CLOSING');
  const fresh = new ManuscriptManager(f.store); t.after(() => fresh.close());
  let failedPath;
  await assert.rejects(fresh.withExport(f.project.id, 'txt', async path => { failedPath = path; throw Error('Synthetic consumer disconnected'); }, new AbortController().signal));
  await assert.rejects(stat(failedPath), error => error.code === 'ENOENT');
  assert.equal(await fresh.withExport(f.project.id, 'txt', async () => 'recovered', new AbortController().signal), 'recovered');
});

test('cancellation belongs to its novel both before upload and while another novel is streaming the same inspection ID', async t => {
  const f = await fixture(t), manager = new ManuscriptManager(f.store); t.after(() => manager.close());
  const foreign = f.store.createProject({ title: '另一本', brief: '不能取消异项目原稿', genres: ['科幻'] });
  const id = randomUUID(); await manager.cancel(foreign.id, id);
  const request = new PassThrough(); request.headers = { 'content-type': 'application/octet-stream', 'x-novel-inspection': id };
  const pending = manager.inspect(f.project.id, request, { filename: '稿件😀.txt', encoding: 'utf-8', format: 'txt', split: 'auto' }, new AbortController().signal);
  request.write(Buffer.from('第一章\n'));
  // Await one event-loop turn so the upload has reserved its pending identity.
  await new Promise(resolve => setImmediate(resolve));
  await assert.rejects(manager.cancel(foreign.id, id), error => error.code === 'MANUSCRIPT_INSPECTION_EXPIRED');
  request.end(Buffer.from('原稿不受别的小说取消影响。'));
  const result = await pending; assert.equal(result.inspectionId, id);
  assert.equal((await manager.page(f.project.id, id, 0, 100)).text, '第一章\n原稿不受别的小说取消影响。');
  await manager.cancel(f.project.id, id);
  await assert.rejects(manager.page(f.project.id, id, 0, 100), error => error.code === 'MANUSCRIPT_INSPECTION_EXPIRED');
});

test('invalid Unicode directory metadata cannot enter SQLite and break a newly imported project backup', async t => {
  const f = await fixture(t), raw = Buffer.from('第一章\n𠀀保留原文。');
  for (const title of ['\ud800', '错误\uffff']) {
    const inspected = await f.inspect(raw); const sections = inspected.value.preview.sections; sections[0].title = title;
    const rejected = await f.api(prefix(f) + '/manuscripts/import', 'POST', { inspectionId: inspected.value.inspectionId, sections });
    assert.equal(rejected.value.error.code, 'MANUSCRIPT_SECTIONS'); assert.equal(f.store.listManuscriptSources(f.project.id).length, 0);
  }
  const inspected = await f.inspect(raw); inspected.value.preview.sections[0].title = '𠀀😀';
  const saved = await f.api(prefix(f) + '/manuscripts/import', 'POST', { inspectionId: inspected.value.inspectionId, sections: inspected.value.preview.sections });
  assert.equal(saved.status, 201);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});
