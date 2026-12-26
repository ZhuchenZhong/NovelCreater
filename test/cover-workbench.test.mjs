import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate } from 'node:timers/promises';
import { CoverManager } from '../dist/app/cover-manager.js';
import { ManuscriptManager } from '../dist/app/manuscript-manager.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { readZip } from '../experiments/manuscript-export/zip-reader.mjs';
import { fixture, task, receive, adopt } from './helpers/cover-fixtures.mjs';

const recipe = { title: '渡口的雨', author: '测试作者', width: 800, height: 1200, layout: 'top', ink: 'light' };
const code = expected => error => error?.code === expected;
async function appFixture(t) {
  const cleanups = [], f = fixture({ after: cleanup => cleanups.push(cleanup) });
  const connections = new ConnectionStore(':memory:');
  const app = await startWorkbench({ store: f.store, connections, port: 0 });
  t.after(async () => { await app.close(); connections.close(); for (const cleanup of cleanups) await cleanup(); });
  const session = await (await fetch(`${app.url}/api/session`)).json();
  const request = (path, method = 'GET', body, extra = {}) => fetch(`${app.url}/api/projects/${f.project.id}/${path}`, {
    method, headers: { 'x-novel-session': session.token, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const run = task(f), image = await receive(f, run); adopt(f, run, image);
  const state = f.store.getCoverWorkspace(f.project.id);
  const source = { outputId: image.output.id, expectedBackgroundRevision: state.backgroundBinding.revision, targetHash: state.targetHash };
  return { ...f, app, request, source, session, connections };
}

test('cover HTTP renders locally without configured providers, isolates bytes and separates saving from adoption', async t => {
  const f = await appFixture(t), before = f.store.listBillingRequests().summary.totalRequests;
  assert.deepEqual(f.connections.list(), []);
  assert.equal((await fetch(`${f.app.url}/api/projects/${f.project.id}/covers`)).status, 403);
  assert.equal((await f.request('covers', 'GET', undefined, { origin: 'https://outside.invalid' })).status, 403);
  const response = await f.request('covers/compositions', 'POST', { source: f.source, recipe });
  assert.equal(response.status, 201); const { composition } = await response.json();
  assert.equal(f.store.getCoverWorkspace(f.project.id).binding, null);
  assert.equal(composition.manifest.recipe.author, recipe.author);
  assert.doesNotMatch(JSON.stringify(composition), /dataBase64|lease_token|restorationGeneration/);
  const bytes = await f.request(`covers/compositions/${composition.id}/raw`);
  assert.equal(bytes.status, 200); assert.equal(bytes.headers.get('content-type'), 'image/png');
  assert.match(bytes.headers.get('content-disposition'), /attachment/);
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), Buffer.from(f.store.getCoverCompositionBytes(f.project.id, composition.id).data));
  const expectedGeneration = f.store.getCoverWorkspace(f.project.id).restorationGeneration;
  assert.equal((await f.request('covers/adopt', 'POST', { compositionId: composition.id, expectedRevision: 0 })).status, 400);
  assert.equal((await f.request('covers/adopt', 'POST', { compositionId: composition.id, expectedRevision: 0, expectedGeneration })).status, 200);
  assert.equal((await f.request('covers/adopt', 'POST', { compositionId: composition.id, expectedRevision: 0, expectedGeneration })).status, 409);
  const other = f.store.createProject({ title: '另一部小说', brief: '隔离验证', genres: ['现实'] });
  const cross = await fetch(`${f.app.url}/api/projects/${other.id}/covers/compositions/${composition.id}/raw`, { headers: { 'x-novel-session': f.session.token } });
  assert.equal(cross.status, 404);
  for (const query of ['limit=0', 'limit=101', 'beforeAt=1', 'limit=1&limit=2', 'extra=1'])
    assert.equal((await f.request(`covers/compositions?${query}`)).status, 400);
  assert.equal((await f.request('covers/compositions', 'POST', { source: f.source, recipe, result: {} })).status, 400);
  assert.equal((await f.request('archive', 'POST', { archived: true })).status, 200);
  assert.equal((await f.request('covers/compositions', 'POST', { source: f.source, recipe })).status, 409);
  assert.equal((await f.request(`covers/compositions/${composition.id}/view`)).status, 200);
  assert.equal(f.store.listBillingRequests().summary.totalRequests, before);
});

test('illustrated HTTP export uses adopted final cover, preserves text-only routes and rejects ambiguous options', async t => {
  const f = await appFixture(t), writing = f.store.listJobs(f.project.id)[0];
  f.store.resumeJob(f.project.id, writing.id);
  await new ChapterWorker(f.store, new FixtureProvider()).run(f.project.id, writing.id);
  assert.equal(f.store.getJob(f.project.id, writing.id).status, 'completed');
  const { composition } = await (await f.request('covers/compositions', 'POST', { source: f.source, recipe })).json();
  await f.request('covers/adopt', 'POST', { compositionId: composition.id, expectedRevision: 0, expectedGeneration: f.store.getCoverWorkspace(f.project.id).restorationGeneration });
  const before = f.store.listBillingRequests().summary.totalRequests;
  for (const format of ['md', 'epub']) {
    const response = await f.request(`export?format=${format}&images=1`); assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer()), coverBytes = Buffer.from(f.store.getCoverCompositionBytes(f.project.id, composition.id).data);
    if (format === 'md') {
      assert.match(response.headers.get('content-type'), /application\/zip/);
      assert(bytes.includes(coverBytes)); assert(bytes.includes(Buffer.from('作者：测试作者')));
    } else {
      const entries = readZip(bytes); assert.deepEqual(entries.get('EPUB/assets/cover.png').data, coverBytes);
      assert.match(entries.get('EPUB/package.opf').data.toString(), /properties="cover-image"/);
    }
  }
  const plain = await f.request('export?format=md'); assert.match(plain.headers.get('content-type'), /text\/markdown/); assert.doesNotMatch(await plain.text(), /assets\/cover/);
  assert.equal((await f.request('export')).status, 200);
  for (const query of ['images=1', 'format=txt&images=1', 'format=md&images=0', 'format=md&images=1&images=1', 'format=md&format=epub', 'format=md&unknown=1'])
    assert.equal((await f.request(`export?${query}`)).status, 400);
  assert.equal(f.store.listBillingRequests().summary.totalRequests, before);
});

test('cover cancellation and shutdown await the renderer join and never save a late result', async () => {
  for (const trigger of ['disconnect', 'archive', 'shutdown']) {
    let release, observedSignal, saved = 0;
    const gate = new Promise(resolve => { release = resolve; });
    const manager = new CoverManager({ prepareCoverSource: () => ({}), savePreparedCover: () => { saved++; } }, async (_source, _recipe, options) => {
      observedSignal = options.signal; await gate; return {};
    });
    const stop = new AbortController(), running = manager.compose('project', {}, recipe, stop.signal);
    const rejected = assert.rejects(running, code('COVER_CANCELLED'));
    assert.throws(() => manager.assertProjectIdle('project'), code('COVER_BUSY'));
    await assert.rejects(manager.compose('project', {}, recipe, new AbortController().signal), code('COVER_BUSY'));
    let joined = false;
    if (trigger === 'disconnect') stop.abort();
    const draining = (trigger === 'shutdown' ? manager.close() : manager.stopProjectRuns('project')).then(() => { joined = true; });
    await setImmediate(); assert.equal(observedSignal.aborted, true); assert.equal(joined, false); assert.equal(saved, 0);
    release(); await rejected; await draining; assert.equal(saved, 0); manager.assertProjectIdle('project'); await manager.close();
    await assert.rejects(manager.compose('project', {}, recipe, new AbortController().signal), code('APP_CLOSING'));
  }
});

test('illustrated manager fixes asset IDs before async output and aborts delivery on missing snapshot assets', async t => {
  const f = await appFixture(t), writing = f.store.listJobs(f.project.id)[0];
  f.store.resumeJob(f.project.id, writing.id); await new ChapterWorker(f.store, new FixtureProvider()).run(f.project.id, writing.id);
  const { composition } = await (await f.request('covers/compositions', 'POST', { source: f.source, recipe })).json();
  const expectedGeneration = f.store.getCoverWorkspace(f.project.id).restorationGeneration;
  f.store.adoptCover(f.project.id, { compositionId: composition.id, expectedRevision: 0, expectedGeneration });
  const snapshot = f.store.getIllustratedExportSnapshot(f.project.id), requested = [];
  let missing = false, delivered = false;
  const manager = new ManuscriptManager({
    getIllustratedExportSnapshot: () => structuredClone(snapshot),
    getCoverCompositionBytes: (pid, id) => { requested.push(id); if (missing) throw Error('snapshot asset removed'); return f.store.getCoverCompositionBytes(pid, id); },
  });
  try {
    const writing = manager.withExport(f.project.id, 'epub', async path => readFile(path), new AbortController().signal, true);
    // A new adoption is deliberately visible before lazy PNG reading begins.
    f.store.adoptCover(f.project.id, { compositionId: composition.id, expectedRevision: 1, expectedGeneration });
    const bytes = await writing; assert(readZip(bytes).has('EPUB/assets/cover.png')); assert.deepEqual(requested, [composition.id]);
    missing = true;
    await assert.rejects(manager.withExport(f.project.id, 'epub', async () => { delivered = true; }, new AbortController().signal, true));
    assert.equal(delivered, false);
  } finally { await manager.close(); }
});
