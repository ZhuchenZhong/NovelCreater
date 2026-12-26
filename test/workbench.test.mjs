import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { createServer, request as httpRequest } from 'node:http';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), tempRoot = join(root, '.test-runs');
const budget = { maxRequests: 12, unknownUsagePolicy: 'stop' };
const profile = { protocol: 'openai-responses', baseUrl: 'https://fixture.invalid/v1', modelId: 'test-model' };
function memoryVault() {
  const secrets = new Map();
  return { async protect(value, scope) { const id = randomUUID(); secrets.set(id, { value, scope }); return id; },
    async unprotect(id, scope) { const s = secrets.get(id); if (!s || s.scope !== scope) throw Error('BAD_SECRET'); return s.value; } };
}
async function setup(t) {
  await mkdir(tempRoot, { recursive: true }); const directory = await mkdtemp(join(tempRoot, 'workbench-'));
  const database = join(directory, 'novels.sqlite'), settings = join(directory, 'connections.sqlite'), vault = memoryVault();
  const webRoot = join(directory, 'web'); await mkdir(webRoot); await writeFile(join(webRoot, 'index.html'), '<h1>fixture</h1>');
  let store = new NovelStore(database), connections = new ConnectionStore(settings, { vault });
  let app = await startWorkbench({ store, connections, webRoot, port: 0, allowFixture: true });
  let token = (await (await fetch(`${app.url}/api/session`)).json()).token;
  const f = { directory, get store() { return store; }, get app() { return app; }, get connections() { return connections; },
    async api(path, method = 'GET', input) {
      const response = await fetch(app.url + path, { method, headers: { 'X-Novel-Session': token, ...(input !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        ...(input !== undefined ? { body: JSON.stringify(input) } : {}) });
      return { status: response.status, value: await response.json() };
    },
    async reopen() {
      await app.close(); connections.close(); store.close();
      store = new NovelStore(database); connections = new ConnectionStore(settings, { vault });
      app = await startWorkbench({ store, connections, webRoot, port: 0, allowFixture: true });
      token = (await (await fetch(`${app.url}/api/session`)).json()).token;
    },
  };
  t.after(async () => {
    await app.close(); connections.close(); store.close();
    const inside = relative(tempRoot, directory); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
    await rm(directory, { recursive: true, force: true });
  });
  return f;
}
async function project(f) { return (await f.api('/api/projects', 'POST', { title: '港口来信', brief: '一位邮差收到未来的来信。', genres: ['悬疑', '科幻'] })).value.project; }
async function until(check) { for (let i = 0; i < 100; i++) { const result = await check(); if (result) return result; await new Promise(r => setTimeout(r, 20)); } throw Error('Timed out waiting for local job'); }

test('local workbench guards API with instance token, host and origin and sends no permissive CORS', async t => {
  const f = await setup(t);
  assert.equal((await fetch(f.app.url + '/api/projects')).status, 403);
  assert.equal((await fetch(f.app.url + '/api/projects', { headers: { 'X-Novel-Session': '\u00e9'.repeat(64) } })).status, 403);
  assert.equal((await fetch(f.app.url + '/api/session', { headers: { Origin: 'https://elsewhere.invalid' } })).status, 403);
  const hostileHostStatus = await new Promise((fulfill, reject) => {
    const request = httpRequest(f.app.url + '/api/session', { headers: { Host: 'elsewhere.invalid' } }, response => { response.resume(); fulfill(response.statusCode); });
    request.on('error', reject); request.end();
  });
  assert.equal(hostileHostStatus, 403);
  const response = await fetch(f.app.url + '/');
  assert.equal(response.status, 200); assert.equal(response.headers.get('access-control-allow-origin'), null);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await fetch(f.app.url + '/%2e%2e%2fconnections.sqlite')).status, 404);
});
test('project, fixture background writing, on-demand chapter and export remain usable after app restart', async t => {
  const f = await setup(t), p = await project(f);
  const start = await f.api(`/api/projects/${p.id}/jobs`, 'POST', { connectionId: 'fixture', targetChapters: 2, budget });
  assert.equal(start.status, 201); const jobId = start.value.job.id;
  await until(async () => (await f.api(`/api/projects/${p.id}/jobs/${jobId}`)).value.job.status === 'completed');
  let detail = (await f.api(`/api/projects/${p.id}`)).value;
  assert.equal(detail.chapters.length, 2); assert.equal(Object.hasOwn(detail.chapters[0], 'text'), false); assert.ok(detail.chapters[0].characters > 0);
  assert.equal(Object.hasOwn(detail.jobs[0], 'leaseToken'), false); assert.equal(Object.hasOwn(detail.jobs[0], 'fence'), false);
  const chapterResponse = (await f.api(`/api/projects/${p.id}/chapters/1`)).value;
  const chapter = chapterResponse.chapter;
  assert.equal(chapter.textHash, detail.chapters[0].textHash); assert.ok(chapter.text.length > 0);
  assert.equal(chapterResponse.checks.length, 2); assert.ok(chapterResponse.checks.every(check => check.candidateId === chapter.candidateId));
  const task = (await f.api(`/api/projects/${p.id}/jobs/${jobId}`)).value;
  assert.equal(task.candidateAccepted, true); assert.equal(task.candidate.chapter, 2);
  assert.equal(task.checks.length, 2); assert.ok(task.checks.every(check => check.candidateId === task.candidate.id));
  const exported = (await f.api(`/api/projects/${p.id}/export`)).value; assert.ok(exported.text.includes(chapter.text)); assert.equal(exported.filename, '港口来信.txt');
  await f.reopen(); detail = (await f.api(`/api/projects/${p.id}`)).value;
  assert.equal(detail.project.acceptedChapterCount, 2); assert.equal(detail.jobs[0].status, 'completed');
  assert.equal(f.store.getJobConnectionId(p.id, jobId), 'fixture');
  assert.equal((await f.api(`/api/projects/${p.id}/jobs/${jobId}/resume`, 'POST', {})).status, 409);
});
test('model connection CRUD never returns keys and preserves omitted key on edit', async t => {
  const f = await setup(t), secret = 'synthetic-secret-server-canary';
  const added = await f.api('/api/connections', 'POST', { displayName: '测试连接', profile, apiKey: secret });
  assert.equal(added.status, 200); assert.equal(JSON.stringify(added.value).includes(secret), false);
  const id = added.value.connection.id;
  assert.equal((await f.api('/api/connections', 'POST', { id, displayName: '已修改', profile })).status, 200);
  assert.equal((await f.connections.getResolved(id)).apiKey, secret);
  const listed = await f.api('/api/connections'); assert.equal(JSON.stringify(listed).includes(secret), false); assert.equal(listed.value.connections[0].hasCredential, true);
  assert.equal((await f.api(`/api/connections/${id}`, 'DELETE')).status, 200);
  assert.equal((await f.api('/api/connections')).value.connections.length, 0);
});
test('queued job binding and budget are persisted atomically; active connections cannot be changed or deleted', async t => {
  const f = await setup(t), p = await project(f);
  const c = await f.connections.upsert({ displayName: '绑定测试', profile, apiKey: 'synthetic-binding-key' });
  const j = f.store.createJob(p.id, 3, { inceptionMode: 'legacy', connectionId: c.id, budget: { maxRequests: 7, unknownUsagePolicy: 'stop' } });
  assert.equal((await f.api(`/api/connections/${c.id}`, 'DELETE')).status, 409);
  assert.equal((await f.api('/api/connections', 'POST', { id: c.id, displayName: '不可修改', profile })).status, 409);
  await f.reopen(); assert.equal(f.store.getJobConnectionId(p.id, j.id), c.id); assert.equal(f.store.getModelBudget(p.id, j.id).maxRequests, 7);
  assert.equal((await f.api(`/api/projects/${p.id}/jobs/${j.id}/pause`, 'POST', {})).status, 200);
  assert.equal((await f.api(`/api/projects/${p.id}/jobs/${j.id}/cancel`, 'POST', {})).status, 200);
  assert.equal((await f.api(`/api/connections/${c.id}`, 'DELETE')).status, 200);
  assert.equal(f.store.listAccepted(p.id).length, 0);
});
test('API refuses forged project/job combinations and malformed input without raw text leakage', async t => {
  const f = await setup(t), one = await project(f), two = await project(f);
  const job = f.store.createJob(one.id, 1, { inceptionMode: 'legacy', connectionId: 'fixture', budget });
  assert.equal((await f.api(`/api/projects/${two.id}/jobs/${job.id}/cancel`, 'POST', {})).status, 404);
  assert.equal(f.store.getJob(one.id, job.id).status, 'queued');
  const result = await f.api(`/api/projects/${one.id}/jobs`, 'POST', { connectionId: 'fixture', targetChapters: 1, budget, unauthorized: 'PRIVATE_CANARY' });
  assert.equal(result.status, 400); assert.equal(JSON.stringify(result).includes('PRIVATE_CANARY'), false);
  assert.equal((await f.api('/api/projects', 'POST', { title: '', genres: [], brief: '' })).status, 400);
});
test('explicit recovery after interrupted app continues the same paused fixture job and keeps accepted chapters', async t => {
  const f = await setup(t), p = await project(f);
  const job = f.store.createJob(p.id, 1, { inceptionMode: 'legacy', connectionId: 'fixture', budget });
  f.store.pauseJob(p.id, job.id, 'fixture-pause');
  await f.reopen();
  const resumed = await f.api(`/api/projects/${p.id}/jobs/${job.id}/resume`, 'POST', { budget });
  assert.equal(resumed.status, 200);
  await until(async () => (await f.api(`/api/projects/${p.id}/jobs/${job.id}`)).value.job.status === 'completed');
  assert.equal(f.store.listJobs(p.id).length, 1); assert.equal(f.store.listAccepted(p.id).length, 1);
});

for (const action of ['pause', 'cancel', 'close']) {
  test(`workbench ${action} stops an actual loopback model stream and settles its request before disposal`, async t => {
    const f = await setup(t), p = await project(f);
    let received = false, disconnected = false;
    const model = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        received = true;
        response.writeHead(200, { 'Content-Type': 'text/event-stream' });
        response.flushHeaders();
        response.write('data: {"type":"response.created","response":{"id":"slow-local-test","object":"response","status":"in_progress","output":[]}}\n\n');
        response.on('close', () => { disconnected = true; });
      });
    });
    await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
    t.after(async () => { model.closeAllConnections(); await new Promise(resolve => model.close(resolve)); });
    const connection = await f.connections.upsert({ displayName: '仅本机慢响应测试',
      profile: { ...profile, baseUrl: `http://127.0.0.1:${model.address().port}/v1` }, apiKey: 'synthetic-stream-key' });
    const started = await f.api(`/api/projects/${p.id}/jobs`, 'POST', { connectionId: connection.id, targetChapters: 1, budget });
    assert.equal(started.status, 201); const id = started.value.job.id;
    await until(() => received);
    assert.equal(f.store.getModelUsage(p.id, id).pendingRequests, 1);
    if (action === 'close') await f.app.close();
    else assert.equal((await f.api(`/api/projects/${p.id}/jobs/${id}/${action}`, 'POST', {})).status, 200);
    await until(() => !f.app.runner.isActive(id));
    await until(() => disconnected);
    assert.equal(f.store.getJob(p.id, id).status, action === 'cancel' ? 'cancelled' : 'paused');
    assert.equal(f.store.listAccepted(p.id).length, 0);
    const usage = f.store.getModelUsage(p.id, id);
    assert.equal(usage.totalRequests, 1); assert.equal(usage.pendingRequests, 0); assert.equal(usage.unknownRequests, 1);
    assert.deepEqual(f.store.listModelRequests(p.id, id)[0].outcome,
      { status: 'cancelled', usage: { status: 'unknown' }, errorCode: 'CANCELLED' });
    await f.reopen();
    assert.equal(f.store.getModelUsage(p.id, id).unknownRequests, 1);
    assert.equal(f.store.listAccepted(p.id).length, 0);
  });
}
