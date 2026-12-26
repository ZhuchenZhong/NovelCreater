import assert from 'node:assert/strict';
import test from 'node:test';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';

const budget = { maxRequests: 100, unknownUsagePolicy: 'stop' };
async function setup(t) {
  const store = new NovelStore(':memory:');
  const connections = new ConnectionStore(':memory:', { vault: { async protect() { throw Error('unused'); }, async unprotect() { throw Error('unused'); } } });
  const app = await startWorkbench({ store, connections, port: 0, allowFixture: true });
  t.after(async () => { await app.close(); connections.close(); store.close(); });
  const token = (await (await fetch(`${app.url}/api/session`)).json()).token;
  const api = async (path, method = 'GET', body) => {
    const response = await fetch(`${app.url}/api${path}`, { method, headers: { 'X-Novel-Session': token,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, value: await response.json() };
  };
  const project = store.createProject({ title: '港口来信', genres: ['悬疑'], brief: '邮差在港口发现一封旧信。' });
  const path = `/projects/${project.id}`;
  async function wait(id) {
    for (let i = 0; i < 200; i++) {
      const result = await api(`${path}/jobs/${id}`);
      if (['completed', 'blocked', 'paused', 'cancelled'].includes(result.value.job.status) && !result.value.active) return result.value;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw Error('Local revision did not settle');
  }
  const append = await api(`${path}/jobs`, 'POST', { connectionId: 'fixture', targetChapters: 3, budget });
  assert.equal(append.status, 201); assert.equal((await wait(append.value.job.id)).job.status, 'completed');
  return { store, app, api, path, project, appendId: append.value.job.id, wait };
}

test('HTTP revision publishes reviewed suffix, keeps historical versions and old job provenance', async t => {
  const f = await setup(t), original = f.store.listAccepted(f.project.id);
  const text = '【离线验证样本】邮差将铜钥匙留在柜中，带着那封旧信独自离开港口。';
  const created = await f.api(`${f.path}/revisions`, 'POST', { chapter: 2, expectedCandidateId: original[1].candidateId,
    instruction: '修改第二章，保留旧信并复核后文。', replacementText: text, connectionId: 'fixture', budget });
  assert.equal(created.status, 201); assert.equal(created.value.job.kind, 'revision');
  assert.equal(Object.hasOwn(created.value.job, 'leaseToken'), false);
  const result = await f.wait(created.value.job.id);
  assert.equal(result.job.status, 'completed', JSON.stringify(result.job));
  assert.equal(result.job.revision.status, 'published'); assert.equal(result.job.completedChapters, 2);
  const next = f.store.listAccepted(f.project.id);
  assert.equal(next[0].candidateId, original[0].candidateId);
  assert.equal(next[1].text, text); assert.notEqual(next[2].candidateId, original[2].candidateId);
  assert.equal(result.candidateStatus, 'accepted'); assert.equal(result.candidate.id, next[2].candidateId);
  const versions = await f.api(`${f.path}/chapters/2/versions`);
  assert.equal(versions.status, 200); assert.equal(versions.value.versions.length, 2);
  assert.equal(versions.value.versions.filter(item => item.current).length, 1);
  assert.ok(versions.value.versions.every(item => !Object.hasOwn(item, 'text')));
  const historical = await f.api(`${f.path}/chapters/2/versions/${original[1].candidateId}`);
  assert.equal(historical.value.chapter.text, original[1].text);
  assert.ok(historical.value.checks.every(item => item.candidateId === original[1].candidateId));
  const oldJob = (await f.api(`${f.path}/jobs/${f.appendId}`)).value;
  assert.equal(oldJob.candidate.id, original[2].candidateId); assert.equal(oldJob.candidateStatus, 'historical');
  const exported = (await f.api(`${f.path}/export`)).value;
  assert.ok(exported.text.includes(text)); assert.equal(f.store.getProject(f.project.id).acceptedChapterCount, 3);
});

test('HTTP restore submits historical prose through fresh checks instead of reviving old evidence', async t => {
  const f = await setup(t), old = f.store.getAcceptedChapter(f.project.id, 2);
  const first = await f.api(`${f.path}/revisions`, 'POST', { chapter: 2, expectedCandidateId: old.candidateId, instruction: '保留旧信。',
    replacementText: '【离线验证样本】邮差在灯下读完旧信，将它放回抽屉。', connectionId: 'fixture', budget });
  assert.equal((await f.wait(first.value.job.id)).job.status, 'completed');
  const current = f.store.getAcceptedChapter(f.project.id, 2);
  const historical = (await f.api(`${f.path}/chapters/2/versions/${old.candidateId}`)).value.chapter;
  const second = await f.api(`${f.path}/revisions`, 'POST', { chapter: 2, expectedCandidateId: current.candidateId,
    instruction: '恢复历史正文并复核后文。', replacementText: historical.text, connectionId: 'fixture', budget });
  const result = await f.wait(second.value.job.id); assert.equal(result.job.status, 'completed', JSON.stringify(result.job));
  const restored = f.store.getAcceptedChapter(f.project.id, 2);
  assert.equal(restored.text, old.text); assert.notEqual(restored.candidateId, old.candidateId);
  assert.ok(f.store.getChecks(f.project.id, restored.candidateId).every(report => report.candidateId === restored.candidateId));
  assert.equal((await f.api(`${f.path}/chapters/2/versions`)).value.versions.length, 3);
});

test('HTTP revision rejects stale bases, extra authority, invalid input and cross-project history', async t => {
  const f = await setup(t), old = f.store.getAcceptedChapter(f.project.id, 2);
  const input = { chapter: 2, expectedCandidateId: old.candidateId, instruction: '调整本章。', connectionId: 'fixture', budget };
  for (const extra of [{ scope: { expectedOfficialCanonRevision: 0 } }, { expectedCandidateId: 'not-current' },
    { instruction: '' }, { chapter: 2.5 }, { replacementText: 123 }, { connectionId: 'missing' }]) {
    const response = await f.api(`${f.path}/revisions`, 'POST', { ...input, ...extra });
    assert.ok(response.status >= 400 && response.status < 500, JSON.stringify(response));
  }
  assert.equal(f.store.listJobs(f.project.id).length, 1);
  const other = f.store.createProject({ title: '隔离项目', genres: ['科幻'], brief: '不能读到港口来信。' });
  assert.equal((await f.api(`/projects/${other.id}/chapters/2/versions/${old.candidateId}`)).status, 404);
  assert.equal((await f.api(`${f.path}/chapters/1/versions/${old.candidateId}`)).status, 404);
});

test('HTTP cancellation preserves official edition and allows a subsequent revision job', async t => {
  const f = await setup(t), before = f.store.listAccepted(f.project.id);
  const input = { chapter: 2, expectedCandidateId: before[1].candidateId, instruction: '调整旧信位置。', connectionId: 'fixture', budget };
  const queued = f.store.createRevisionJob(f.project.id, input);
  const blocked = await f.api(`${f.path}/revisions`, 'POST', input); assert.equal(blocked.status, 409);
  assert.equal((await f.api(`${f.path}/jobs/${queued.id}/cancel`, 'POST', {})).status, 200);
  assert.deepEqual(f.store.listAccepted(f.project.id), before);
  const cancelled = (await f.api(`${f.path}/jobs/${queued.id}`)).value;
  assert.equal(cancelled.job.revision.status, 'discarded');
  const next = await f.api(`${f.path}/revisions`, 'POST', input); assert.equal(next.status, 201);
  assert.equal((await f.wait(next.value.job.id)).job.status, 'completed');
});
