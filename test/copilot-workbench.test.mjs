import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { CopilotOAuthService } from '../dist/auth/copilot-oauth.js';
import { CopilotHost } from '../dist/app/copilot-host.js';
import { CopilotConnectionStore } from '../dist/app/copilot-connections.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { startWorkbench } from '../dist/app/server.js';
import { DomainError } from '../dist/core/domain.js';
import { connect } from 'node:net';
import { createCopilotWorkbench } from '../dist/app/copilot-workbench.js';
import { imageWorkbenchConnections, imageWorkbenchRequest, unusedImageHooks } from './helpers/image-workbench-fixture.mjs';

const budget = { maxRequests: 20, unknownUsagePolicy: 'stop' };
const model = { id: 'local-copilot-fixture', displayName: '本机 Copilot 测试模型' };
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; };
async function until(check) {
  for (let n = 0; n < 300; n++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.fail('Local workbench operation did not settle');
}
async function setup(t, { closeError, imageMode = false } = {}) {
  let state, now = Date.now(), tail = Promise.resolve(), deviceRound = 0, tokenMode = 'authorized';
  let catalog = async () => [{ id: model.id, name: model.displayName }], tokenGate, identityGate;
  const calls = [], sessions = [], secrets = new Map();
  const store = new NovelStore(':memory:');
  const connections = new ConnectionStore(':memory:', { vault: {
    async protect(value) { const id = randomUUID(); secrets.set(id, value); return id; },
    async unprotect(id) { return secrets.get(id); },
  } });
  const subscriptions = new CopilotConnectionStore(':memory:');
  const auth = new CopilotOAuthService({ clientId: 'novel-owned-fixture', now: () => now, storage: {
    runExclusive(operation) {
      const next = tail.then(() => operation({ read: async () => structuredClone(state),
        write: async (value, signal) => { assert.ok(!signal?.aborted); state = structuredClone(value); } }));
      tail = next.catch(() => {}); return next;
    },
  }, fetch: async (url, init) => {
    calls.push(String(url)); assert.equal(init.redirect, 'manual');
    const json = value => new Response(JSON.stringify(value));
    if (String(url) === 'https://github.com/login/device/code') return json({ device_code: `private-device-canary-${++deviceRound}`,
      user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 600, interval: 5 });
    if (String(url) === 'https://github.com/login/oauth/access_token') {
      if (tokenGate) await tokenGate(init.signal);
      if (tokenMode !== 'authorized') return json({ error: tokenMode, error_description: 'private-error-canary' });
      return json({ access_token: 'gho_private-access-canary', refresh_token: 'private-refresh-canary',
        token_type: 'bearer', expires_in: 28_800, refresh_token_expires_in: 86_400, scope: 'offline_access' });
    }
    if (String(url) === 'https://api.github.com/user') {
      if (identityGate) await identityGate(init.signal);
      return json({ id: 424242, login: 'novel-fixture', name: '本机测试账号' });
    }
    assert.fail('Unexpected synthetic GitHub request');
  } });
  const host = new CopilotHost(auth, subscriptions, (id, signal) => catalog(id, signal));
  let sessionFactory = async () => ({ worker: new ChapterWorker(store, new FixtureProvider()), drain: async () => {} });
  const images = imageMode ? imageWorkbenchConnections() : undefined;
  let imageFactory = async () => { assert.fail('Unexpected image director factory'); };
  const app = await startWorkbench({ store, connections, port: 0, ...(images ? { imageConnections: images } : {}), copilot: { host, createSession: (id, signal) => {
    sessions.push(id); return sessionFactory(id, signal);
  }, ...(images ? { createImageDirector: (...args) => imageFactory(...args) } : {}) } });
  const session = await (await fetch(app.url + '/api/session')).json();
  const f = { app, store, auth, host, subscriptions, connections, calls, sessions, session, images,
    advance(ms) { now += ms; }, setMode(value) { tokenMode = value; }, setCatalog(fn) { catalog = fn; },
    setSession(fn) { sessionFactory = fn; }, setTokenGate(fn) { tokenGate = fn; }, setIdentityGate(fn) { identityGate = fn; },
    setImageFactory(fn) { imageFactory = fn; },
    get state() { return state; },
    async api(path, method = 'GET', input) {
      const response = await fetch(app.url + '/api' + path, { method, headers: { 'X-Novel-Session': session.token,
        ...(input === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
      const value = await response.json();
      assert.doesNotMatch(JSON.stringify(value), /private-device-canary|private-access-canary|private-refresh-canary|private-error-canary/u);
      return { status: response.status, value };
    },
    async login() {
      const begin = await f.api('/copilot/login', 'POST', {}); assert.equal(begin.status, 200);
      f.advance(5001); const poll = await f.api(`/copilot/login/${begin.value.attemptId}/poll`, 'POST', {});
      assert.equal(poll.value.status, 'authorized'); return poll.value.accountId;
    },
    async connection(accountId) {
      assert.equal((await f.api(`/copilot/accounts/${accountId}/acknowledge`, 'POST', { experimental: true, subscriptionUsage: true })).status, 200);
      const result = await f.api('/copilot/connections', 'POST', { displayName: '我的 Copilot', accountId, modelId: model.id });
      assert.equal(result.status, 200); return result.value.connection;
    },
  };
  t.after(async () => {
    try {
      if (closeError) await assert.rejects(app.close(), error => error.code === closeError);
      else await app.close();
    } finally { images?.close(); subscriptions.close(); connections.close(); store.close(); }
  });
  return f;
}

test('Copilot local HTTP device flow exposes only user code and enforces explicit subscription consent', async t => {
  const f = await setup(t); assert.equal(f.session.capabilities.copilot, true);
  assert.equal((await fetch(f.app.url + '/api/copilot/accounts')).status, 403);
  assert.equal((await f.api('/copilot/login', 'POST', { clientId: 'borrowed-id' })).status, 400);
  const begin = await f.api('/copilot/login', 'POST', {});
  assert.equal(begin.value.verificationUri, 'https://github.com/login/device'); assert.equal(begin.value.userCode, 'ABCD-1234');
  const route = `/copilot/login/${begin.value.attemptId}`;
  assert.equal((await f.api(route + '/poll', 'POST', {})).value.status, 'pending');
  assert.equal(f.calls.filter(url => url.endsWith('/access_token')).length, 0);
  f.advance(5001); const completed = await f.api(route + '/poll', 'POST', {}), id = completed.value.accountId;
  assert.equal(completed.value.status, 'authorized');
  assert.equal((await f.api(route)).value.status, 'authorized');
  const account = (await f.api('/copilot/accounts')).value.accounts[0];
  assert.equal(account.signedIn, true); assert.equal(account.needsConsent, true);
  assert.equal((await f.api(`/copilot/accounts/${id}/models`)).value.error.code, 'EXPERIMENTAL_REQUIRED');
  assert.equal((await f.api(`/copilot/accounts/${id}/acknowledge`, 'POST', {})).status, 400);
  assert.equal((await f.api(`/copilot/accounts/${id}/acknowledge`, 'POST', { experimental: false, subscriptionUsage: true })).status, 400);
  await f.connection(id);
  assert.deepEqual((await f.api(`/copilot/accounts/${id}/models`)).value.models, [model]);
  assert.equal((await f.api('/copilot/accounts')).value.accounts[0].needsConsent, false);
});

test('production Copilot material factories defer account checks until new request preparation and preserve frozen connections', async t => {
  const f = await setup(t), id = await f.login(); let connection = await f.connection(id);
  const workbench = createCopilotWorkbench(f.store, f.auth, f.subscriptions);
  let catalogCalls = 0;
  workbench.host.models = (...args) => { catalogCalls++; return f.host.models(...args); };
  const factories = ['createMaterialUpdateSession', 'createMaterialApplicationPlanSession'];
  for (const factory of factories) {
    f.setCatalog(async () => [{ id: model.id, name: model.displayName, supportsVision: true }]);
    const before = { catalogs: catalogCalls, authorization: f.calls.length };
    const session = await workbench[factory](connection, new AbortController().signal);
    assert.equal(typeof session.worker.run, 'function'); session.worker.options.assertConnectionCurrent();
    assert.deepEqual({ catalogs: catalogCalls, authorization: f.calls.length }, before);
    // Exercise the factory's actual new-request hook, without starting native
    // inference or replacing the separate persisted recovery integration tests.
    assert.deepEqual(await session.worker.options.prepareRequest(new AbortController().signal), { supportsVision: true });
    f.setCatalog(async () => [{ id: model.id, name: model.displayName }]);
    assert.deepEqual(await session.worker.options.prepareRequest(new AbortController().signal), { supportsVision: false }, 'Missing capability cannot reuse the previous true result');
    await session.drain();
    const stop = new AbortController(); stop.abort();
    await assert.rejects(workbench[factory](connection, stop.signal), { code: 'CANCELLED' });
    const beforeCancelled = catalogCalls;
    await assert.rejects(session.worker.options.prepareRequest(stop.signal), { code: 'CANCELLED' }); assert.equal(catalogCalls, beforeCancelled);
    f.setCatalog(async () => []);
    const missing = await workbench[factory](connection, new AbortController().signal);
    await assert.rejects(missing.worker.options.prepareRequest(new AbortController().signal), { code: 'MODEL_NOT_AVAILABLE' }); await missing.drain();
    const consent = t.mock.method(f.subscriptions, 'needsConsent', () => true);
    const unconfirmed = await workbench[factory](connection, new AbortController().signal);
    unconfirmed.worker.options.assertConnectionCurrent();
    await assert.rejects(unconfirmed.worker.options.prepareRequest(new AbortController().signal), { code: 'EXPERIMENTAL_REQUIRED' });
    await unconfirmed.drain(); consent.mock.restore();
    f.setCatalog(async () => {
      f.subscriptions.upsert({ ...connection.profile, displayName: factory });
      return [{ id: model.id, name: model.displayName, supportsVision: true }];
    });
    const changed = await workbench[factory](connection, new AbortController().signal);
    await assert.rejects(changed.worker.options.prepareRequest(new AbortController().signal), { code: 'CONNECTION_CONFLICT' });
    await assert.rejects(workbench[factory](connection, new AbortController().signal), { code: 'CONNECTION_CONFLICT' }); await changed.drain();
    connection = f.subscriptions.get(connection.id);
    const during = new AbortController();
    f.setCatalog(async () => { during.abort(); return [{ id: model.id, name: model.displayName, supportsVision: true }]; });
    const interrupted = await workbench[factory](connection, new AbortController().signal);
    await assert.rejects(interrupted.worker.options.prepareRequest(during.signal), { code: 'CANCELLED' }); await interrupted.drain();
  }
  assert.equal((await f.api(`/copilot/accounts/${id}/logout`, 'POST', {})).status, 200);
  for (const factory of factories) {
    const before = { catalogs: catalogCalls, authorization: f.calls.length };
    const offline = await workbench[factory](connection, new AbortController().signal);
    offline.worker.options.assertConnectionCurrent();
    assert.deepEqual({ catalogs: catalogCalls, authorization: f.calls.length }, before);
    await assert.rejects(offline.worker.options.prepareRequest(new AbortController().signal), { code: 'SIGN_IN_REQUIRED' }); await offline.drain();
  }
  assert.equal(f.store.listBillingRequests().summary.totalRequests, 0);
});

test('production Copilot image factory requires current catalog vision, unchanged snapshot and a signed-in account', async t => {
  const f = await setup(t), id = await f.login(), connection = await f.connection(id);
  const workbench = createCopilotWorkbench(f.store, f.auth, f.subscriptions), hooks = unusedImageHooks(), signal = new AbortController().signal;
  workbench.host.models = (...args) => f.host.models(...args);
  await assert.rejects(workbench.createImageDirector(connection, hooks, signal), { code: 'IMAGE_DIRECTOR_VISION_REQUIRED' });
  f.setCatalog(async () => [{ id: model.id, name: model.displayName, supportsVision: true }]);
  const director = await workbench.createImageDirector(connection, hooks, signal);
  assert.equal(typeof director.brief, 'function'); assert.equal(typeof director.review, 'function');
  f.setCatalog(async () => {
    f.subscriptions.upsert({ ...connection.profile, displayName: '目录等待中已修改' });
    return [{ id: model.id, name: model.displayName, supportsVision: true }];
  });
  await assert.rejects(workbench.createImageDirector(connection, hooks, signal), { code: 'CONNECTION_CONFLICT' });
  assert.equal((await f.api(`/copilot/accounts/${id}/logout`, 'POST', {})).status, 200);
  await assert.rejects(workbench.createImageDirector(f.subscriptions.get(connection.id), hooks, signal), { code: 'SIGN_IN_REQUIRED' });
  assert.equal(f.store.listBillingRequests().summary.totalRequests, 0);
});

for (const failedCleanup of [false, true]) test(`Copilot HTTP logout ${failedCleanup ? 'refuses account clearing after unconfirmed' : 'waits for'} image director cleanup`, async t => {
  const f = await setup(t, { imageMode: true, ...(failedCleanup ? { closeError: 'SESSION_DRAIN_FAILED' } : {}) });
  const id = await f.login(), connection = await f.connection(id), { project, input } = await imageWorkbenchRequest(f.store, f.images, connection.id);
  const entered = deferred(), aborted = deferred(), release = deferred();
  f.setImageFactory(async expected => { assert.deepEqual(expected, connection); return {
    async brief(_input, signal) { entered.resolve(); await new Promise(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', resolve, { once: true }); });
      aborted.resolve(); await release.promise; throw new DomainError(failedCleanup ? 'SESSION_DRAIN_FAILED' : 'ABORTED', 'Synthetic image cleanup'); },
    async review() { assert.fail('No image review in control-only fixture'); },
  }; });
  const created = await f.api(`/projects/${project.id}/image-tasks`, 'POST', input); assert.equal(created.status, 201, JSON.stringify(created.value));
  await entered.promise; const taskId = created.value.task.id;
  assert.equal((await f.api(`/connections/${connection.id}`, 'DELETE')).value.error.code, 'CONNECTION_IN_USE');
  let logoutSettled = false; const logout = f.api(`/copilot/accounts/${id}/logout`, 'POST', {}).then(value => { logoutSettled = true; return value; });
  try {
    await aborted.promise; assert.equal(logoutSettled, false);
    assert.equal(f.app.imageRunner.isActive(taskId), true); assert.equal((await f.auth.listAccounts())[0].signedIn, true);
  } finally { release.resolve(); }
  const result = await logout;
  if (failedCleanup) {
    assert.ok(result.status >= 400); assert.equal(result.value.error.code, 'SESSION_DRAIN_FAILED');
    assert.equal((await f.auth.listAccounts())[0].signedIn, true); assert.equal(f.app.imageRunner.isActive(taskId), true);
    await assert.rejects(f.app.imageRunner.wait(taskId), { code: 'SESSION_DRAIN_FAILED' });
  } else {
    assert.equal(result.status, 200); assert.equal((await f.auth.listAccounts())[0].signedIn, false); assert.equal(f.app.imageRunner.isActive(taskId), false);
  }
  assert.equal(f.store.getImageTask(project.id, taskId).status, 'paused'); assert.equal(f.store.listBillingRequests().summary.totalRequests, 0);
});

test('Copilot HTTP poll respects slow_down, denial and explicit cancellation without leaking provider errors', async t => {
  const f = await setup(t), start = await f.api('/copilot/login', 'POST', {}), route = `/copilot/login/${start.value.attemptId}`;
  f.setMode('slow_down'); f.advance(5001);
  const slowed = await f.api(route + '/poll', 'POST', {}); assert.equal(slowed.value.intervalSeconds, 10);
  assert.equal((await f.api(route + '/cancel', 'POST', {})).value.status, 'cancelled');
  f.advance(10001); assert.equal((await f.api(route + '/poll', 'POST', {})).value.status, 'cancelled');
  const next = await f.api('/copilot/login', 'POST', {}); f.setMode('access_denied'); f.advance(5001);
  const denied = await f.api(`/copilot/login/${next.value.attemptId}/poll`, 'POST', {});
  assert.equal(denied.value.status, 'denied'); assert.equal(denied.value.errorCode, 'ACCESS_DENIED');
  assert.deepEqual((await f.api('/copilot/accounts')).value.accounts, []);
});

test('Copilot connection routes preserve billing identity and dispatch required-plan jobs to Copilot only', async t => {
  const f = await setup(t), id = await f.login(), connection = await f.connection(id);
  assert.equal(connection.kind, 'copilot'); assert.equal(connection.profile.accountId, id);
  const saved = (await f.api('/connections')).value.connections; assert.deepEqual(saved, [connection]);
  assert.equal((await f.api('/copilot/connections', 'POST', { displayName: '未知模型', accountId: id, modelId: 'invented-model' })).value.error.code, 'MODEL_NOT_AVAILABLE');
  const project = (await f.api('/projects', 'POST', { title: '海港来信', brief: '邮差收到未来的信。', genres: ['悬疑'] })).value.project;
  const created = await f.api(`/projects/${project.id}/jobs`, 'POST', { connectionId: connection.id, targetChapters: 1, budget });
  assert.equal(created.status, 201); assert.equal(created.value.job.planningMode, 'required');
  await until(() => !f.app.runner.isActive(created.value.job.id));
  const detail = (await f.api(`/projects/${project.id}/jobs/${created.value.job.id}`)).value;
  assert.equal(detail.job.status, 'completed'); assert.equal(detail.connectionId, connection.id); assert.deepEqual(f.sessions, [connection.id]);
  const plan = (await f.api(`/projects/${project.id}/plan`)).value.plan;
  const chapters = plan.nodes.filter(node => node.kind === 'chapter');
  assert.deepEqual(chapters.map(node => node.chapter), [1, 2, 3, 4]);
  assert.equal(chapters.reduce((total, node) => total + node.targetCharacters, 0), 10000);
  assert.equal(f.store.getPlanningCoverageView(project.id).latest.decision.action, 'extend');
  assert.equal(f.connections.list().length, 0);
  assert.equal((await f.api(`/connections/${connection.id}`, 'DELETE')).status, 200);
  assert.equal(f.store.listAccepted(project.id).length, 1);
});

test('Copilot logout interrupts a blocked catalog without waiting for serialized saves or reviving a connection', async t => {
  const f = await setup(t), id = await f.login(), connection = await f.connection(id);
  const entered = deferred(), release = deferred(); let aborted = false;
  f.setCatalog(async (_id, signal) => {
    signal.addEventListener('abort', () => { aborted = true; }, { once: true }); entered.resolve();
    await release.promise; return [{ id: model.id, name: model.displayName }];
  });
  const saving = f.api('/copilot/connections', 'POST', { displayName: '迟到连接', accountId: id, modelId: model.id });
  let logout;
  try {
    await entered.promise;
    logout = f.api(`/copilot/accounts/${id}/logout`, 'POST', {});
    await until(() => f.state.accounts[0].credentials === null);
    assert.equal(aborted, true);
    assert.equal((await saving).status, 400);
  } finally { release.resolve(); }
  const result = await logout;
  assert.equal(result.status, 200); assert.equal(result.value.localCleared, true); assert.equal(result.value.remoteRevocationConfirmed, false);
  assert.deepEqual(f.subscriptions.list().map(item => item.id), [connection.id]);
  assert.equal((await f.api('/copilot/accounts')).value.accounts[0].signedIn, false);
});

test('Copilot start, pause, resume and logout cancel only the saved connection preflight without API fallback', async t => {
  const f = await setup(t), id = await f.login(), connection = await f.connection(id);
  const project = f.store.createProject({ title: '等待目录', brief: '暂停等待中的写作。', genres: ['现实'] });
  let waiting = 0, drains = 0;
  f.setSession(async (_id, signal) => {
    waiting++;
    await new Promise(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', resolve, { once: true }); });
    return { worker: { async run() { assert.fail('Aborted preflight must not write'); } }, async drain() { drains++; } };
  });
  const started = await f.api(`/projects/${project.id}/jobs`, 'POST', { connectionId: connection.id, targetChapters: 1, budget });
  const route = `/projects/${project.id}/jobs/${started.value.job.id}`; await until(() => waiting === 1);
  assert.equal((await f.api(`/connections/${connection.id}`, 'DELETE')).value.error.code, 'CONNECTION_IN_USE');
  assert.equal((await f.api(route + '/pause', 'POST', {})).value.job.status, 'paused');
  await until(() => !f.app.runner.isActive(started.value.job.id)); assert.equal(drains, 1);
  assert.equal((await f.api(route + '/resume', 'POST', {})).status, 200); await until(() => waiting === 2);
  assert.equal((await f.api(`/copilot/accounts/${id}/logout`, 'POST', {})).status, 200);
  assert.equal((await f.api(route)).value.job.status, 'paused'); assert.equal(drains, 2); assert.equal(f.store.listAccepted(project.id).length, 0);
  assert.deepEqual(f.sessions, [connection.id, connection.id]); assert.equal(f.connections.list().length, 0);
});

test('Copilot polling cancellation is reachable while token exchange is still pending', async t => {
  const f = await setup(t), begin = await f.api('/copilot/login', 'POST', {}), entered = deferred(), release = deferred();
  f.setTokenGate(async () => { entered.resolve(); await release.promise; }); f.advance(5001);
  const route = `/copilot/login/${begin.value.attemptId}`, polling = f.api(route + '/poll', 'POST', {});
  try {
    await entered.promise;
    assert.equal((await f.api(route + '/cancel', 'POST', {})).value.status, 'cancelled');
    assert.equal((await polling).value.status, 'cancelled');
    assert.deepEqual((await f.api('/copilot/accounts')).value.accounts, []);
  } finally { release.resolve(); }
});

test('application shutdown closes HTTP sockets even when Copilot cleanup reports failure', async t => {
  // Concurrent and later close callers observe the same completed failure.
  const f = await setup(t, { closeError: 'PROVIDER_ERROR' }), url = new URL(f.app.url);
  const socket = connect({ host: '127.0.0.1', port: Number(url.port) });
  socket.on('error', () => {});
  await new Promise(resolve => socket.once('connect', resolve));
  socket.write('GET /api/session HTTP/1.1\r\nHost: ' + url.host + '\r\n');
  f.host.drain = async () => { throw new DomainError('PROVIDER_ERROR', 'Synthetic cleanup failure'); };
  try {
    await assert.rejects(f.app.close(), error => error.code === 'PROVIDER_ERROR');
    await until(() => socket.destroyed);
    await assert.rejects(fetch(f.app.url + '/api/session'));
  } finally { socket.destroy(); }
});

test('trusted missing Copilot connection recovery copies preferences only and fences the source and host', t => {
  const store = new CopilotConnectionStore(':memory:'); t.after(() => store.close());
  const accountId = `copilot-${'a'.repeat(32)}`;
  const source = store.upsert({ displayName: '恢复来源', accountId, modelId: model.id });
  const targetId = `copilot-${randomUUID()}`, next = source.updatedAt + 1000;
  assert.throws(() => store.upsert({ id: targetId, displayName: '不能指定新ID', accountId, modelId: model.id }), { code: 'CONNECTION_NOT_FOUND' });
  let checked = 0;
  const restored = store.restoreMissingFrom(source.id, targetId, source.updatedAt, next, () => { checked++; });
  assert.equal(checked, 1); assert.equal(restored.updatedAt, next);
  assert.deepEqual(restored.profile, { ...source.profile, id: targetId });
  assert.deepEqual(store.get(source.id), source);
  assert.equal(store.needsConsent(accountId), true, 'Recovery must not manufacture subscription consent');
  assert.throws(() => store.restoreMissingFrom(source.id, targetId, source.updatedAt, next + 1), { code: 'CONNECTION_CONFLICT' });
  assert.throws(() => store.restoreMissingFrom(source.id, `copilot-${randomUUID()}`, source.updatedAt - 1, next), { code: 'CONNECTION_CONFLICT' });
  for (const [id, version] of [[source.id, next], [`chatgpt-${randomUUID()}`, next], [`copilot-${randomUUID()}`, source.updatedAt]])
    assert.throws(() => store.restoreMissingFrom(source.id, id, source.updatedAt, version), { code: 'INVALID_CONNECTION' });
  const rejectedId = `copilot-${randomUUID()}`, rejected = new Error('Task owner changed');
  assert.throws(() => store.restoreMissingFrom(source.id, rejectedId, source.updatedAt, next, () => { throw rejected; }), error => error === rejected);
  assert.throws(() => store.get(rejectedId), { code: 'CONNECTION_NOT_FOUND' });
  assert.throws(() => store.restoreMissingFrom(source.id, rejectedId, source.updatedAt, next, () => { store.delete(source.id); }), { code: 'CONNECTION_CONFLICT' });
  assert.deepEqual(store.get(source.id), source, 'The host-check race rolls back without losing the source');
  assert.throws(() => store.get(rejectedId), { code: 'CONNECTION_NOT_FOUND' });
  const edited = store.upsert({ id: targetId, displayName: restored.displayName, accountId, modelId: restored.profile.modelId });
  assert.ok(edited.updatedAt > next, 'Editing a recovered future-version preference cannot reuse its local version');
});
