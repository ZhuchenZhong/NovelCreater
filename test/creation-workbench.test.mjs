import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DomainError } from '../dist/core/domain.js';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
import { creationContext } from '../dist/creation/persistence.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';

// Real loopback + durable domain transitions, hand-authored design; no model or credentials.
async function fixture(t, options = {}) {
  const { material = false, ...jobOptions } = options;
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:');
  const app = await startWorkbench({ store, connections, port: 0, allowFixture: true });
  const token = (await (await fetch(`${app.url}/api/session`)).json()).token;
  const project = store.createProject({ title: '开书界面边界', genres: ['关系', '悬疑'], brief: '两位同名者各有不能交错的信。' });
  const source = material ? store.saveMaterial(project.id, { filename: '要求.txt', title: '原轮要求', sourceNote: '', format: 'txt', encoding: 'utf-8',
    purpose: 'requirement', selected: true, hidden: false, rawBase64: Buffer.from('旧要求：保留寄信人的秘密。').toString('base64') }) : null;
  const job = store.createJob(project.id, 1, { planningMode: 'required', connectionId: 'fixture', budget: { maxRequests: 100, unknownUsagePolicy: 'stop' }, ...jobOptions });
  let lease = store.claimJob(project.id, job.id, 300000);
  const root = `/api/projects/${project.id}`, task = `${root}/jobs/${job.id}`;
  const f = { store, app, project, job, source, root, task, get lease() { return lease; },
    async api(path, method = 'GET', body) {
      const response = await fetch(`${app.url}${path}`, { method, headers: { 'X-Novel-Session': token, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, value: await response.json() };
    },
    state() { return store.getJobCreation(project.id, job.id).state; },
    submit(status = 'ready') {
      let state = f.state(); state = store.beginCreationAttempt(lease, { revision: state.revision, hash: state.hash }).state;
      return store.submitCreation(lease, { revision: state.revision, hash: state.hash }, creationSubmission(creationContext(state, project), status));
    },
    reclaim() { store.resumeJob(project.id, job.id); lease = store.claimJob(project.id, job.id, 300000); },
  };
  t.after(async () => { await app.close(); connections.close(); store.close(); });
  return f;
}

test('creation HTTP reads persisted stages without marking draft as prose or polling full author materials', async t => {
  const f = await fixture(t);
  for (const stage of ['direction', 'foundation', 'architecture', 'review']) {
    const task = await f.api(f.task), full = await f.api(`${f.task}/creation`), project = await f.api(f.root);
    assert.equal(task.status, 200); assert.equal(task.value.job.phase, 'draft');
    assert.equal(task.value.job.activity, `creation-${stage}`);
    assert.equal(task.value.creation.state.hash, f.state().hash);
    assert.equal(project.value.creationSummary.stage, stage);
    assert.equal(project.value.activeDesignRef, null); assert.equal(task.value.job.materialUpdateTaskId, null);
    assert.equal(Object.hasOwn(project.value.creationSummary, 'materials'), false);
    assert.equal(Object.hasOwn(task.value.creation.state, 'materials'), false);
    assert.equal(JSON.stringify(task.value).includes('AUTHOR_SECRET_'), false);
    assert.equal(Object.hasOwn(task.value.job, 'leaseToken'), false);
    assert.equal(full.value.state.stage, stage); assert.equal(full.value.design, null);
    assert.equal(project.value.chapters.length, 0); assert.equal(task.value.candidate, null);
    f.submit();
  }
  const task = (await f.api(f.task)).value, full = (await f.api(`${f.task}/creation`)).value;
  assert.equal(task.job.activity, 'draft'); assert.equal(task.creation.state.status, 'ready');
  assert.deepEqual(full.design.ref, task.creation.design);
  assert.deepEqual(full.design, f.store.getRunCreativeDesign(f.project.id, f.job.id));
  const current = (await f.api(`${f.root}/creation`)).value, project = (await f.api(f.root)).value;
  assert.deepEqual(current.design, full.design); assert.equal(current.updateEvidence, null);
  assert.deepEqual(project.activeDesignRef, full.design.ref);
  assert.deepEqual(f.store.getCurrentCreationDesignRef(f.project.id), full.design.ref);
  assert.deepEqual(f.store.getCurrentApprovedCreationDesign(f.project.id), full.design);
  assert.equal(full.state.materials[1].content.characters.filter(c => c.name === '沈澄').length, 2);
  assert.equal(full.state.materials[1].content.samples[0].text, '𠮷把钥匙放下。她没有催。');
  assert.ok(JSON.stringify(full).includes('AUTHOR_SECRET_'));
});

test('creation HTTP exposes exact prior review evidence during revision and resumable unavailable review', async t => {
  const f = await fixture(t); f.submit(); f.submit(); f.submit(); f.submit('revise');
  let full = (await f.api(`${f.root}/creation`)).value.state;
  assert.equal(full.cycle, 2); assert.equal(full.stage, 'direction'); assert.equal(full.materials.length, 0);
  assert.equal(full.review.issues[0].evidence[0].quote, '𠮷');
  f.submit(); f.submit(); f.submit(); f.submit('unavailable');
  f.store.blockJob(f.lease, 'creation-review-unavailable');
  const task = (await f.api(f.task)).value;
  assert.equal(task.job.activity, 'creation-review'); assert.equal(task.recoverable, true);
  assert.equal(task.creation.state.reviewStatus, 'unavailable');
  f.reclaim(); f.submit();
  full = (await f.api(`${f.task}/creation`)).value;
  assert.equal(full.state.status, 'ready'); assert.ok(full.design);
});

test('creation HTTP marks exhausted shared design nonrecoverable and preserves the materials', async t => {
  const f = await fixture(t);
  for (let cycle = 0; cycle < 3; cycle++) { f.submit(); f.submit(); f.submit(); f.submit('revise'); }
  f.store.blockJob(f.lease, 'creation-revision-limit');
  const task = (await f.api(f.task)).value, full = (await f.api(`${f.task}/creation`)).value;
  assert.equal(task.recoverable, false); assert.equal(task.creation.state.blockReason, 'revision-limit');
  assert.equal(full.state.materials.length, 3); assert.equal(full.state.review.issues[0].evidence[0].quote, '𠮷');
  f.store.cancelJob(f.project.id, f.job.id);
  const next = f.store.createJob(f.project.id, 1, { planningMode: 'required', connectionId: 'fixture' });
  const nextRead = (await f.api(`${f.root}/jobs/${next.id}`)).value;
  assert.equal(nextRead.recoverable, false); assert.equal(nextRead.creation.state.hash, full.state.hash);
});

test('creation routes remain session protected, read only and project scoped', async t => {
  const f = await fixture(t), before = f.state();
  assert.equal((await fetch(`${f.app.url}${f.root}/creation`)).status, 403);
  assert.equal((await f.api(`${f.root}/creation`, 'POST', { state: { status: 'ready' } })).status, 404);
  assert.equal((await f.api(`${f.task}/creation`, 'POST', {})).status, 404);
  const other = f.store.createProject({ title: '另一部书', brief: '没有前书资料。', genres: ['生活'] });
  assert.equal((await f.api(`/api/projects/${other.id}/jobs/${f.job.id}/creation`)).status, 404);
  assert.equal((await f.api('/api/projects/missing/creation')).status, 404);
  assert.deepEqual(f.state(), before);
});

test('historical legacy jobs expose absence of opening design without silently upgrading', async t => {
  const f = await fixture(t, { inceptionMode: 'legacy' });
  assert.deepEqual((await f.api(`${f.root}/creation`)).value, { state: null, design: null, updateEvidence: null });
  assert.deepEqual((await f.api(`${f.task}/creation`)).value, { mode: 'legacy', state: null, design: null, updateEvidence: null });
  const task = (await f.api(f.task)).value;
  assert.equal(task.job.activity, 'draft'); assert.equal(task.creation.mode, 'legacy');
  assert.deepEqual((await f.api(`${f.task}/creation/restart`)).value, { restart: null, currentMaterials: [], selectedMaterials: [] });
});

test('creation restart HTTP saves one paused round in the original job and preserves paged exact history without dispatch', async t => {
  const f = await fixture(t);
  for (let cycle = 0; cycle < 3; cycle++) { f.submit(); f.submit(); f.submit(); f.submit('revise'); }
  f.store.blockJob(f.lease, 'creation-revision-limit');
  const old = structuredClone(f.state()), budget = f.store.getModelBudget(f.project.id, f.job.id), usage = f.store.getModelUsage(f.project.id, f.job.id);
  const endpoint = `${f.task}/creation/restart`, read = await f.api(endpoint);
  assert.equal(read.status, 200); assert.equal(read.value.restart.allowed, true); assert.deepEqual(f.state(), old, 'GET never begins a round');
  const input = { requestId: randomUUID(), expected: read.value.restart.expected,
    project: { title: '仍是这一本小说', genres: ['现实', '悬疑'], brief: '新要求：邮差如实交付两封信，允许安静结尾。' }, sources: [] };
  const result = await f.api(endpoint, 'POST', input);
  assert.equal(result.status, 200); assert.equal(result.value.replayed, false); assert.equal(result.value.job.id, f.job.id); assert.equal(result.value.job.status, 'paused');
  assert.equal(result.value.creation.state.round.number, 2); assert.equal(Object.hasOwn(result.value.creation.state, 'input'), false);
  assert.equal(f.store.listJobs(f.project.id).length, 1); assert.equal((await f.api(f.task)).value.active, false);
  assert.deepEqual(f.store.getModelBudget(f.project.id, f.job.id), budget); assert.deepEqual(f.store.getModelUsage(f.project.id, f.job.id), usage);
  assert.deepEqual(f.store.listModelRequests(f.project.id, f.job.id), []);
  const second = structuredClone(f.state());
  assert.equal((await f.api(endpoint, 'POST', input)).value.replayed, true); assert.deepEqual(f.state(), second);
  assert.equal((await f.api(endpoint, 'POST', { ...input, requestId: randomUUID() })).status, 409);
  assert.equal((await f.api(endpoint, 'POST', { ...input, project: { ...input.project, brief: '同一请求不能更换内容。' } })).status, 409);
  const recent = await f.api(`${f.root}/creation/rounds?limit=1`);
  assert.equal(recent.status, 200); assert.equal(recent.value.items[0].number, 2); assert.equal(recent.value.nextBefore, second.round.startRevision);
  const earlier = await f.api(`${f.root}/creation/rounds?limit=1&before=${recent.value.nextBefore}`);
  assert.equal(earlier.value.items[0].number, 1); assert.equal(earlier.value.nextBefore, null);
  const historical = await f.api(`${f.root}/creation/rounds/${earlier.value.items[0].endRevision}`);
  assert.deepEqual(historical.value.state, old); assert.deepEqual(historical.value.intake, []);
  assert.equal((await f.api(`${f.root}/creation/rounds?limit=0`)).status, 400);
  assert.equal((await f.api(`${f.root}/creation/rounds?limit=1&limit=2`)).status, 400);
  assert.equal((await f.api(`${f.root}/creation/rounds/${old.revision}`, 'POST', {})).status, 404);
  f.store.cancelJob(f.project.id, f.job.id);
  const escape = await f.api(`${f.root}/jobs`, 'POST', { connectionId: 'fixture', targetChapters: 1, budget: { maxRequests: 1000, unknownUsagePolicy: 'stop' } });
  assert.equal(escape.status, 409); assert.equal(escape.value.error.code, 'CREATION_RESTART_OWNER'); assert.match(escape.value.error.message, /原开书任务/u);
  const cancelledRead = (await f.api(endpoint)).value.restart; assert.equal(cancelledRead.allowed, true);
  const third = await f.api(endpoint, 'POST', { ...input, requestId: randomUUID(), expected: cancelledRead.expected });
  assert.equal(third.status, 200); assert.equal(third.value.creation.state.round.number, 3); assert.equal(third.value.job.status, 'paused');
  assert.deepEqual(f.store.getModelUsage(f.project.id, f.job.id), usage); assert.deepEqual(f.store.getModelBudget(f.project.id, f.job.id), budget);
});

test('creation restart HTTP keeps exact source versions and refuses stale, active, archived and foreign requests', async t => {
  const f = await fixture(t, { material: true });
  for (let attempt = 0; attempt < 4; attempt++) { const state = f.state(); f.store.beginMaterialIntake(f.lease, { revision: state.revision, hash: state.hash }); }
  f.store.blockJob(f.lease, 'creation-intake-attempt-limit');
  const old = structuredClone(f.state()), sourceRef = value => ({ materialId: value.materialId, version: value.version, hash: value.hash });
  const updated = f.store.saveMaterial(f.project.id, { materialId: f.source.materialId, expected: sourceRef(f.source), filename: f.source.filename,
    title: '材料箱的新名称', sourceNote: '', format: 'txt', encoding: 'utf-8', purpose: 'idea', selected: true, hidden: false });
  const endpoint = `${f.task}/creation/restart`, read = (await f.api(endpoint)).value;
  assert.equal(read.currentMaterials[0].title, '原轮要求'); assert.equal(read.currentMaterials[0].purpose, 'requirement');
  assert.deepEqual(read.currentMaterials[0].source, sourceRef(f.source)); assert.equal(read.selectedMaterials[0].title, '材料箱的新名称');
  assert.deepEqual(read.selectedMaterials[0].source, sourceRef(updated)); assert.deepEqual(read.restart.selectedSources, [sourceRef(f.source)]);
  const { id: _id, ...project } = read.restart.input.project;
  const input = { requestId: randomUUID(), expected: read.restart.expected, project, sources: [sourceRef(updated)] };
  assert.equal((await fetch(`${f.app.url}${endpoint}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) })).status, 403);
  const other = f.store.createProject({ title: '其他小说', genres: ['关系'], brief: '不允许取前一本书的输入。' });
  assert.equal((await f.api(`/api/projects/${other.id}/jobs/${f.job.id}/creation/restart`)).status, 404);
  assert.equal((await f.api(endpoint, 'POST', { ...input, budget: { maxRequests: 1000 } })).status, 400);
  // A retained transport may still be draining after the durable job is blocked.
  // This is a host guard probe, not a substitute for a real provider drain test.
  const originalIdle = f.app.runner.assertProjectIdle;
  f.app.runner.assertProjectIdle = () => { throw new DomainError('JOB_BUSY', 'Synthetic retained transport'); };
  try { assert.equal((await f.api(endpoint, 'POST', input)).status, 409); assert.deepEqual(f.state(), old); }
  finally { f.app.runner.assertProjectIdle = originalIdle; }
  f.store.setProjectArchived(f.project.id, true);
  assert.equal((await f.api(endpoint)).value.restart.allowed, false); assert.equal((await f.api(endpoint, 'POST', input)).status, 409);
  f.store.setProjectArchived(f.project.id, false);
  const fresh = (await f.api(endpoint)).value.restart;
  const saved = await f.api(endpoint, 'POST', { ...input, expected: fresh.expected }); assert.equal(saved.status, 200);
  assert.deepEqual(f.state().input.sources.map(item => item.source), [sourceRef(updated)]);
  assert.deepEqual((await f.api(`${f.root}/creation/rounds/${old.revision}`)).value.state, old);
  assert.equal((await f.api(f.task)).value.active, false);
});
