import test from 'node:test';
import assert from 'node:assert/strict';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';

test('canonical reading history requires the local session, stays within project and task, and never exposes ownership', async t => {
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:');
  const app = await startWorkbench({ store, connections, port: 0, allowFixture: true });
  t.after(async () => { await app.close(); connections.close(); store.close(); });
  const session = await (await fetch(`${app.url}/api/session`)).json();
  const api = async path => {
    const response = await fetch(app.url + path, { headers: { 'X-Novel-Session': session.token } });
    return { status: response.status, body: await response.json() };
  };
  const project = store.createProject({ title: '查证记录', brief: '确定性本机测试', genres: ['现实'] });
  const other = store.createProject({ title: '其他小说', brief: '隔离测试', genres: ['科幻'] });
  const job = store.createJob(project.id, 1, { planningMode: 'legacy' });
  let ownerToken;
  assert.equal((await new ChapterWorker(store, lease => {
    ownerToken = lease.token;
    return {
      async draft(context) {
        store.readCanon(lease, context.retrieval.scopeId, { callId: 'empty-query', query: '不存在的事' });
        return '屋檐下没有回信。';
      },
      async review(_context, _candidate, kind) { return { status: 'pass', issues: [], summary: 'mechanism fixture', ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) }; },
      async revise() { throw Error('unexpected'); },
    };
  }).run(project.id, job.id)).status, 'completed');
  const path = `/api/projects/${project.id}/jobs/${job.id}/canon-reads`;
  assert.equal((await fetch(app.url + path)).status, 403);
  const list = await api(path);
  assert.equal(list.status, 200); assert.equal(list.body.scopes.length, 3);
  assert.ok(list.body.scopes.every(scope => scope.sealed && scope.binding));
  const draft = list.body.scopes.find(scope => scope.operation === 'draft');
  assert.equal(draft.readCount, 1); assert.equal(draft.providedEntryCount, 0);
  const detail = await api(`${path}/${draft.id}`);
  assert.equal(detail.status, 200); assert.equal(detail.body.manifest.reads.length, 1);
  const serialized = JSON.stringify([list.body, detail.body]);
  assert.ok(!serialized.includes(ownerToken)); assert.ok(!serialized.includes('owner_token')); assert.ok(!serialized.includes('owner_fence'));
  assert.equal((await api(`${path}?before=${Math.min(...list.body.scopes.map(scope => scope.sequence))}`)).body.scopes.length, 0);
  assert.equal((await api(`${path}?before=0`)).status, 400);
  assert.equal((await api(`${path}?before=nope`)).status, 400);
  assert.equal((await api(`${path}/missing`)).status, 404);
  assert.equal((await api(`/api/projects/${other.id}/jobs/${job.id}/canon-reads/${draft.id}`)).status, 404);
  const second = store.createJob(project.id, 1, { planningMode: 'legacy' });
  assert.equal((await api(`/api/projects/${project.id}/jobs/${second.id}/canon-reads/${draft.id}`)).status, 404);
});
