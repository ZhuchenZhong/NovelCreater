import test from 'node:test';
import assert from 'node:assert/strict';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
import { receivedResultFixture } from './helpers/received-results-fixture.mjs';

async function setup(t) {
  let now = 100_000;
  const store = new NovelStore(':memory:', { now: () => ++now }), connections = new ConnectionStore(':memory:');
  const app = await startWorkbench({ store, connections, port: 0, allowFixture: true });
  t.after(async () => { await app.close(); connections.close(); store.close(); });
  const session = await (await fetch(`${app.url}/api/session`)).json();
  const headers = { 'X-Novel-Session': session.token };
  const request = (path, extra = {}) => fetch(app.url + path, { headers, ...extra });
  const json = async path => { const response = await request(path); return { status: response.status, body: await response.json() }; };
  return { store, app, headers, request, json };
}

test('received result HTTP is local-session and project scoped; original JSON and text downloads never adopt it', async t => {
  const f = await setup(t), novel = receivedResultFixture(f.store), other = receivedResultFixture(f.store, '另外一本');
  const text = '𠮷在门上写着：<script>globalThis.bad=true</script>\r\n第二行。';
  const receipt = novel.receive({ text }), structured = novel.receive({ arbitrary: '尚未验证的设计' }, { operation: 'design', toolName: 'submit_design' });
  const path = `/api/projects/${novel.project.id}/received-results`;
  f.store.cancelJob(novel.project.id, novel.job.id);
  const before = f.store.getRunSnapshot(novel.project.id, novel.job.id);
  for (const route of [path, `${path}/${receipt.id}`, `${path}/${receipt.id}/export`]) {
    assert.equal((await fetch(f.app.url + route)).status, 403);
    assert.equal((await f.request(route, { headers: { ...f.headers, Origin: 'https://example.invalid' } })).status, 403);
    assert.equal((await f.request(route, { headers: { ...f.headers, 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  }
  const detail = await f.json(`${path}/${receipt.id}`);
  assert.equal(detail.status, 200); assert.deepEqual(detail.body.receipt, receipt);
  assert.equal(JSON.stringify(detail.body).includes(novel.lease.token), false);
  assert.equal(JSON.stringify(detail.body).includes('owner_token'), false);
  const download = await f.request(`${path}/${receipt.id}/export?format=txt`);
  assert.equal(download.status, 200); assert.equal(await download.text(), text);
  assert.equal(download.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(download.headers.get('content-length'), String(Buffer.byteLength(text)));
  assert.equal(download.headers.get('cache-control'), 'no-store');
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
  assert.match(download.headers.get('content-disposition'), /^attachment; filename="manuscript"; filename\*=UTF-8''/u);
  const jsonDownload = await f.request(`${path}/${structured.id}/export?format=json`);
  assert.equal(jsonDownload.status, 200); assert.deepEqual(await jsonDownload.json(), structured);
  assert.equal((await f.json(`${path}/${structured.id}/export?format=txt`)).body.error.code, 'MODEL_SUBMISSION_TEXT_UNAVAILABLE');
  assert.equal((await f.json(`${path}/${receipt.id}/export?format=html`)).status, 400);
  for (const suffix of ['', '/export?format=json', '/export?format=txt']) {
    assert.equal((await f.json(`/api/projects/${other.project.id}/received-results/${receipt.id}${suffix}`)).status, 404);
    assert.equal((await f.json(`${path}/missing${suffix}`)).status, 404);
  }
  assert.equal((await f.request(`${path}/${receipt.id}`, { method: 'POST' })).status, 404);
  assert.deepEqual(f.store.getRunSnapshot(novel.project.id, novel.job.id), before);
});

test('received result lists have bounded metadata-only pages, strict query parsing and project-scoped job filters', async t => {
  const f = await setup(t), novel = receivedResultFixture(f.store), other = receivedResultFixture(f.store, '其他范围');
  const marker = '绝不进入摘要的完整正文';
  for (let index = 0; index < 23; index++) novel.receive({ text: marker + '甲'.repeat(4000) + index });
  const path = `/api/projects/${novel.project.id}/received-results`, first = await f.json(path);
  assert.equal(first.status, 200); assert.equal(first.body.items.length, 20); assert.equal(first.body.total, 23);
  assert.equal(first.body.offset, 0); assert.equal(first.body.limit, 20);
  assert.equal(JSON.stringify(first.body).includes(marker), false);
  for (const row of first.body.items) {
    assert.equal('calls' in row, false); assert.equal('binding' in row, false); assert.equal('payload' in row, false);
    assert.deepEqual(row.toolNames, ['submit_text']); assert.equal(row.callCount, 1);
  }
  assert.ok(Buffer.byteLength(JSON.stringify(first.body)) < 20_000);
  const last = await f.json(`${path}?offset=20&limit=20`);
  assert.equal(last.body.items.length, 3);
  assert.equal(new Set([...first.body.items, ...last.body.items].map(item => item.id)).size, 23);
  assert.equal((await f.json(`${path}?offset=23`)).body.items.length, 0);
  assert.equal((await f.json(`${path}?jobId=${novel.job.id}&limit=50`)).body.items.length, 23);
  assert.equal((await f.json(`${path}?jobId=${other.job.id}`)).status, 404);
  assert.equal((await f.json(`/api/projects/${other.project.id}/received-results`)).body.items.length, 0);
  assert.equal((await f.json('/api/projects/missing/received-results')).status, 404);
  for (const query of ['limit=0', 'limit=51', 'limit=-1', 'limit=2.5', 'limit=1e1', 'limit=01', 'offset=-1', 'offset=9007199254740992', 'offset=', 'limit=10&limit=20', 'offset=1&offset=2', 'unknown=x'])
    assert.equal((await f.json(`${path}?${query}`)).status, 400, query);
  assert.equal((await f.json(`${path}/${first.body.items[0].id}?payload=true`)).status, 400);
  assert.equal((await f.json(`${path}/${first.body.items[0].id}/export?format=json&format=txt`)).status, 400);
});
