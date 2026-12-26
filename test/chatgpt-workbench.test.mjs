import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, relative, isAbsolute, join } from 'node:path';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { ChatGptOAuthService } from '../dist/auth/chatgpt-oauth.js';
import { ChatGptHost } from '../dist/app/chatgpt-host.js';
import { ChatGptConnectionStore } from '../dist/app/chatgpt-connections.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { startWorkbench } from '../dist/app/server.js';
import { createChatGptWorkbench } from '../dist/app/chatgpt-workbench.js';
import { imageWorkbenchConnections, imageWorkbenchRequest, unusedImageHooks } from './helpers/image-workbench-fixture.mjs';

const issuer = 'https://auth.openai.com', registrationId = 'oaiapp_workbench_fixture';
const key = await generateKeyPair('RS256');
const jwk = { ...await exportJWK(key.publicKey), kid: 'workbench', alg: 'RS256', use: 'sig' };
const budget = { maxRequests: 12, unknownUsagePolicy: 'stop' };
async function setup(t, { imageMode = false, closeError } = {}) {
  let state, tail = Promise.resolve(), authorize, now = Date.now(), plan = true, deny = false, modelError, catalog;
  const calls = [], modelCalls = [], secrets = new Map();
  const store = new NovelStore(':memory:');
  const connections = new ConnectionStore(':memory:', { vault: {
    async protect(value) { const id = randomUUID(); secrets.set(id, value); return id; },
    async unprotect(id) { return secrets.get(id); },
  } });
  const subscriptions = new ChatGptConnectionStore(':memory:');
  const auth = new ChatGptOAuthService({ now: () => now, storage: { runExclusive(operation) {
    const result = tail.then(() => operation({ read: async () => structuredClone(state), write: async (value, signal) => {
      assert.ok(!signal?.aborted); state = structuredClone(value);
    } })); tail = result.catch(() => {}); return result;
  } }, fetch: async (url, init) => {
    calls.push(String(url)); assert.equal(new URL(url).origin, issuer); assert.equal(init.redirect, 'manual');
    const json = value => new Response(JSON.stringify(value));
    if (String(url).endsWith('/openid-configuration')) return json({ issuer, authorization_endpoint: `${issuer}/api/accounts/authorize`,
      token_endpoint: `${issuer}/api/accounts/oauth/token`, jwks_uri: `${issuer}/.well-known/jwks.json`, revocation_endpoint: `${issuer}/api/accounts/oauth/revoke` });
    if (String(url).endsWith('/jwks.json')) return json({ keys: [jwk] });
    if (String(url).endsWith('/oauth/revoke')) return new Response(null, { status: 200 });
    if (String(url).endsWith('/oauth/token')) {
      if (deny) return new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'secret-error-canary' }), { status: 400 });
      const idToken = await new SignJWT({ sub: 'fixture-subject', email: 'fixture@example.invalid', nonce: authorize.searchParams.get('nonce') })
        .setProtectedHeader({ alg: 'RS256', kid: 'workbench' }).setIssuer(issuer).setAudience(registrationId)
        .setIssuedAt(Math.floor(now / 1000)).setExpirationTime(Math.floor(now / 1000) + 3600).sign(key.privateKey);
      return json({ access_token: 'workbench-access-canary', refresh_token: 'workbench-refresh-canary', id_token: idToken,
        token_type: 'Bearer', expires_in: 3600, scope: `openid profile email offline_access resource.invoke${plan ? ' chatgpt.tokens.use.direct' : ''}` });
    }
    assert.fail('Unexpected synthetic OAuth URL');
  } });
  const host = new ChatGptHost(auth, subscriptions, async (id, signal) => {
    assert.ok(!signal.aborted); modelCalls.push(id);
    if (modelError) throw modelError;
    if (catalog) return catalog(id, signal);
    return [{ slug: 'fixture-plan-model', displayName: '本地合约模型' }];
  }, () => now);
  let sessionFactory = async () => ({ worker: new ChapterWorker(store, new FixtureProvider()), drain: async () => {} });
  const images = imageMode ? imageWorkbenchConnections() : undefined;
  let imageFactory = async () => { assert.fail('Unexpected image director factory'); };
  const app = await startWorkbench({ store, connections, port: 0, ...(images ? { imageConnections: images } : {}), chatgpt: { host, createSession: (id, signal) => sessionFactory(id, signal),
    ...(images ? { createImageDirector: (...args) => imageFactory(...args) } : {}) } });
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  const f = { app, store, connections, subscriptions, auth, host, calls, modelCalls, images,
    get state() { return state; }, get authorize() { return authorize; },
    setPlan(value) { plan = value; }, setDenied(value) { deny = value; }, setModelError(value) { modelError = value; },
    setCatalog(fn) { catalog = fn; },
    setImageFactory(fn) { imageFactory = fn; },
    advance(ms) { now += ms; }, setSession(fn) { sessionFactory = fn; },
    async api(path, method = 'GET', input) {
      const response = await fetch(app.url + '/api' + path, { method, headers: { 'X-Novel-Session': token,
        ...(input === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
      const value = await response.json();
      assert.doesNotMatch(JSON.stringify(value), /workbench-access-canary|workbench-refresh-canary|secret-error-canary|idToken|id_token_hint/u);
      return { status: response.status, headers: response.headers, value };
    },
    async begin(input = {}) {
      const start = await f.api('/chatgpt/sign-in', 'POST', input); assert.equal(start.status, 200);
      assert.deepEqual(Object.keys(start.value).sort(), ['attemptId', 'expiresAt', 'launchUrl']);
      const launched = await fetch(app.url + start.value.launchUrl, { redirect: 'manual' }); assert.equal(launched.status, 302);
      authorize = new URL(launched.headers.get('location'));
      assert.equal(authorize.origin, issuer);
      const cookie = start.headers.get('set-cookie').split(';')[0];
      return { ...start.value, cookie, callback: `${app.url}/auth/callback?${new URLSearchParams({
        state: authorize.searchParams.get('state'), code: 'workbench-code-canary', client_id: registrationId,
      })}` };
    },
    async callback(attempt, cookie = attempt.cookie) {
      const response = await fetch(attempt.callback, { redirect: 'manual', headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' } });
      assert.equal(response.status, 303); assert.equal(response.headers.get('location'), '/auth/chatgpt/complete');
      assert.doesNotMatch(await response.text(), /workbench-code|state=/u); return response;
    },
    async login(input) { const attempt = await f.begin(input); await f.callback(attempt); return attempt; },
    async connection() {
      await f.api(`/chatgpt/accounts/${registrationId}/welcome`, 'POST', {});
      const result = await f.api('/chatgpt/connections', 'POST', { displayName: '套餐测试', registrationId, modelId: 'fixture-plan-model' });
      assert.equal(result.status, 200); return result.value.connection;
    },
  };
  t.after(async () => { try { if (closeError) await assert.rejects(app.close(), { code: closeError }); else await app.close(); }
    finally { images?.close(); subscriptions.close(); connections.close(); store.close(); } });
  return f;
}
async function until(check) { for (let i = 0; i < 200; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 10)); } assert.fail('Local operation did not settle'); }

test('production ChatGPT material factories defer account checks until new request preparation and preserve frozen connections', async t => {
  const f = await setup(t); await f.login(); let connection = await f.connection();
  const workbench = createChatGptWorkbench(f.store, f.auth, f.subscriptions);
  workbench.host.models = (...args) => f.host.models(...args);
  const factories = ['createMaterialUpdateSession', 'createMaterialApplicationPlanSession'];
  for (const factory of factories) {
    f.setCatalog(async () => [{ slug: connection.profile.modelId, displayName: '本地合约模型' }]);
    const before = { catalogs: f.modelCalls.length, authorization: f.calls.length };
    const session = await workbench[factory](connection, new AbortController().signal);
    assert.equal(typeof session.worker.run, 'function'); session.worker.options.assertConnectionCurrent();
    assert.deepEqual({ catalogs: f.modelCalls.length, authorization: f.calls.length }, before);
    // This narrow factory contract invokes its actual wired preparation hook;
    // persisted paid-result recovery is exercised by the worker/Store tests.
    assert.deepEqual(await session.worker.options.prepareRequest(new AbortController().signal), { supportsVision: connection.profile.imageInput === true });
    assert.equal(f.modelCalls.length, before.catalogs + 1); await session.drain();
    const beforeBlock = { catalogs: f.modelCalls.length, authorization: f.calls.length };
    const unblock = workbench.host.blockAccount(connection.profile.registrationId);
    try {
      assert.throws(() => session.worker.options.assertConnectionCurrent(), { code: 'SIGN_IN_REQUIRED' });
      await assert.rejects(workbench[factory](connection, new AbortController().signal), { code: 'SIGN_IN_REQUIRED' });
      assert.deepEqual({ catalogs: f.modelCalls.length, authorization: f.calls.length }, beforeBlock, 'Logout fencing stays local');
    } finally { unblock(); }
    session.worker.options.assertConnectionCurrent();
    const catalogs = f.modelCalls.length, stop = new AbortController(); stop.abort();
    await assert.rejects(workbench[factory](connection, stop.signal), { code: 'CANCELLED' });
    await assert.rejects(session.worker.options.prepareRequest(stop.signal), { code: 'CANCELLED' });
    assert.equal(f.modelCalls.length, catalogs);
    f.setCatalog(async () => []);
    const missing = await workbench[factory](connection, new AbortController().signal);
    await assert.rejects(missing.worker.options.prepareRequest(new AbortController().signal), { code: 'MODEL_NOT_AVAILABLE' });
    await missing.drain();
    const consent = t.mock.method(f.subscriptions, 'needsWelcome', () => true);
    const unconfirmed = await workbench[factory](connection, new AbortController().signal);
    unconfirmed.worker.options.assertConnectionCurrent();
    await assert.rejects(unconfirmed.worker.options.prepareRequest(new AbortController().signal), { code: 'WELCOME_REQUIRED' });
    await unconfirmed.drain(); consent.mock.restore();
    f.setCatalog(async () => {
      f.subscriptions.upsert({ ...connection.profile, displayName: factory });
      return [{ slug: connection.profile.modelId, displayName: '本地合约模型' }];
    });
    const changed = await workbench[factory](connection, new AbortController().signal);
    await assert.rejects(changed.worker.options.prepareRequest(new AbortController().signal), { code: 'CONNECTION_CONFLICT' });
    await assert.rejects(workbench[factory](connection, new AbortController().signal), { code: 'CONNECTION_CONFLICT' }); await changed.drain();
    connection = f.subscriptions.get(connection.id);
    const during = new AbortController();
    f.setCatalog(async () => { during.abort(); return [{ slug: connection.profile.modelId, displayName: '本地合约模型' }]; });
    const interrupted = await workbench[factory](connection, new AbortController().signal);
    await assert.rejects(interrupted.worker.options.prepareRequest(during.signal), { code: 'CANCELLED' }); await interrupted.drain();
  }
  assert.equal((await f.api(`/chatgpt/accounts/${registrationId}/logout`, 'POST', {})).status, 200);
  for (const factory of factories) {
    const before = { catalogs: f.modelCalls.length, authorization: f.calls.length };
    const offline = await workbench[factory](connection, new AbortController().signal);
    offline.worker.options.assertConnectionCurrent();
    assert.deepEqual({ catalogs: f.modelCalls.length, authorization: f.calls.length }, before);
    await assert.rejects(offline.worker.options.prepareRequest(new AbortController().signal), { code: 'SIGN_IN_REQUIRED' }); await offline.drain();
  }
  assert.equal(f.store.listBillingRequests().summary.totalRequests, 0);
});

test('production ChatGPT image factory checks vision, the full connection snapshot and signed-in catalog before returning a director', async t => {
  const f = await setup(t); await f.login(); let connection = await f.connection();
  const workbench = createChatGptWorkbench(f.store, f.auth, f.subscriptions), hooks = unusedImageHooks(), signal = new AbortController().signal;
  workbench.host.models = (...args) => f.host.models(...args);
  const catalogs = f.modelCalls.length;
  await assert.rejects(workbench.createImageDirector(connection, hooks, signal), { code: 'IMAGE_DIRECTOR_VISION_REQUIRED' });
  assert.equal(f.modelCalls.length, catalogs);
  connection = f.subscriptions.upsert({ ...connection.profile, displayName: connection.displayName, imageInput: true });
  const director = await workbench.createImageDirector(connection, hooks, signal);
  assert.equal(typeof director.brief, 'function'); assert.equal(typeof director.review, 'function');
  f.setCatalog(async () => {
    f.subscriptions.upsert({ ...connection.profile, displayName: '目录等待中已修改', imageInput: true });
    return [{ slug: connection.profile.modelId, displayName: '夹具' }];
  });
  await assert.rejects(workbench.createImageDirector(connection, hooks, signal), { code: 'CONNECTION_CONFLICT' });
  assert.equal((await f.api(`/chatgpt/accounts/${registrationId}/logout`, 'POST', {})).status, 200);
  await assert.rejects(workbench.createImageDirector(f.subscriptions.get(connection.id), hooks, signal), { code: 'SIGN_IN_REQUIRED' });
  assert.equal(f.store.listBillingRequests().summary.totalRequests, 0);
});

for (const failedCleanup of [false, true]) test(`ChatGPT HTTP logout ${failedCleanup ? 'refuses account clearing after unconfirmed' : 'waits for'} image director cleanup`, async t => {
  const f = await setup(t, { imageMode: true, ...(failedCleanup ? { closeError: 'SESSION_DRAIN_FAILED' } : {}) });
  await f.login(); const original = await f.connection();
  const connection = f.subscriptions.upsert({ ...original.profile, displayName: original.displayName, imageInput: true });
  const { project, input } = await imageWorkbenchRequest(f.store, f.images, connection.id);
  let entered = false, aborted = false, release;
  const held = new Promise(resolve => { release = resolve; });
  f.setImageFactory(async expected => { assert.deepEqual(expected, connection); return {
    async brief(_input, signal) { entered = true; await new Promise(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', resolve, { once: true }); });
      aborted = true; await held; throw Object.assign(new Error('Synthetic image cleanup'), { code: failedCleanup ? 'SESSION_DRAIN_FAILED' : 'ABORTED' }); },
    async review() { assert.fail('No image review in control-only fixture'); },
  }; });
  const created = await f.api(`/projects/${project.id}/image-tasks`, 'POST', input); assert.equal(created.status, 201, JSON.stringify(created.value));
  await until(() => entered); const taskId = created.value.task.id;
  assert.equal((await f.api(`/connections/${connection.id}`, 'DELETE')).value.error.code, 'CONNECTION_IN_USE');
  let logoutSettled = false; const logout = f.api(`/chatgpt/accounts/${registrationId}/logout`, 'POST', {}).then(value => { logoutSettled = true; return value; });
  try {
    await until(() => aborted); assert.equal(logoutSettled, false);
    assert.equal(f.app.imageRunner.isActive(taskId), true); assert.equal((await f.auth.listAccounts())[0].signedIn, true);
  } finally { release(); }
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

test('signed OAuth through real local HTTP binds browser, cleans callback, and consumes launch/callback only once', async t => {
  const f = await setup(t), attempt = await f.begin();
  assert.equal((await fetch(f.app.url + attempt.launchUrl, { redirect: 'manual' })).status, 400);
  await f.callback(attempt, '');
  assert.equal((await f.api(`/chatgpt/attempts/${attempt.attemptId}`)).value.status, 'pending');
  assert.equal(f.calls.filter(url => url.endsWith('/oauth/token')).length, 0);
  await f.callback(attempt);
  assert.equal((await f.api(`/chatgpt/attempts/${attempt.attemptId}`)).value.status, 'authorized');
  await f.callback(attempt);
  assert.equal(f.calls.filter(url => url.endsWith('/oauth/token')).length, 1);
  const account = (await f.api('/chatgpt/accounts')).value.accounts[0];
  assert.equal(account.signedIn, true); assert.equal(account.planEnabled, true); assert.equal(account.needsWelcome, true);
  const result = await fetch(f.app.url + '/auth/chatgpt/complete', { headers: { 'Sec-Fetch-Site': 'cross-site', Origin: issuer } });
  assert.equal(result.status, 200); assert.match(await result.text(), /查看登录结果/);
  assert.equal((await fetch(f.app.url + '/api/session', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
  assert.equal((await fetch(f.app.url + '/auth/callback', { method: 'POST', headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 403);
});

test('late cancel preserves already committed authorization instead of falsely reporting a signed-out account', async t => {
  const f = await setup(t), attempt = await f.begin();
  const complete = f.auth.complete.bind(f.auth); let committed = false, release;
  const held = new Promise(resolve => { release = resolve; });
  f.auth.complete = async (...args) => { const account = await complete(...args); committed = true; await held; return account; };
  const callback = f.callback(attempt); let cancelling;
  try {
    await until(() => committed);
    cancelling = f.api(`/chatgpt/attempts/${attempt.attemptId}/cancel`, 'POST', {});
  } finally { release(); }
  await callback;
  assert.equal((await cancelling).value.status, 'authorized');
  const cancelled = await f.api(`/chatgpt/attempts/${attempt.attemptId}/cancel`, 'POST', {});
  assert.equal(cancelled.value.status, 'authorized');
  assert.equal((await f.api('/chatgpt/accounts')).value.accounts[0].signedIn, true);
});

test('blocked connection catalog never queues pause or logout; late catalog cannot save a signed-out connection', async t => {
  const f = await setup(t); await f.login(); const connection = await f.connection();
  const project = f.store.createProject({ title: '目录等待', brief: '退出不能排在网络查询之后。', genres: ['现实'] });
  const job = f.store.createJob(project.id, 1, { inceptionMode: 'legacy', connectionId: connection.id, budget });
  let entered = false, release, aborted = false;
  const held = new Promise(resolve => { release = resolve; });
  f.setCatalog(async (_id, signal) => {
    entered = true; signal.addEventListener('abort', () => { aborted = true; }, { once: true });
    await held; return [{ slug: 'fixture-plan-model', displayName: '迟到目录' }];
  });
  const saving = f.api('/chatgpt/connections', 'POST', { displayName: '不应保存', registrationId, modelId: 'fixture-plan-model' });
  let deadline;
  try {
    await until(() => entered);
    const control = async () => {
      const paused = await f.api(`/projects/${project.id}/jobs/${job.id}/pause`, 'POST', {});
      assert.equal(paused.value.job.status, 'paused');
      return f.api(`/chatgpt/accounts/${registrationId}/logout`, 'POST', {});
    };
    const logout = await Promise.race([control(), new Promise((_, reject) => { deadline = setTimeout(() => reject(Error('Control queued behind catalog')), 2000); })]);
    assert.equal(logout.value.remoteRevocationConfirmed, true); assert.equal(aborted, true);
  } finally { clearTimeout(deadline); release(); }
  assert.equal((await saving).value.error.code, 'CANCELLED');
  assert.equal(f.subscriptions.list().length, 1); assert.equal(f.state.registrations[0].credentials, null);
});

test('state mismatch does not consume another browser attempt; cancel, expiry and failed exchange never authorize', async t => {
  const f = await setup(t); const wrong = await f.begin();
  await f.callback({ ...wrong, callback: wrong.callback.replace(/state=[^&]+/u, 'state=invalid') });
  assert.equal((await f.api(`/chatgpt/attempts/${wrong.attemptId}`)).value.status, 'pending');
  await f.api(`/chatgpt/attempts/${wrong.attemptId}/cancel`, 'POST', {}); await f.callback(wrong);
  assert.equal((await f.api(`/chatgpt/attempts/${wrong.attemptId}`)).value.status, 'cancelled');
  const expired = await f.begin(); f.advance(600_001); await f.callback(expired);
  assert.equal((await f.api(`/chatgpt/attempts/${expired.attemptId}`)).value.status, 'expired');
  f.setDenied(true); const failed = await f.login();
  assert.equal((await f.api(`/chatgpt/attempts/${failed.attemptId}`)).value.status, 'failed');
  assert.equal((await f.api('/chatgpt/accounts')).value.accounts[0].signedIn, false);
});

test('identity-only consent cannot fetch models or save plan connection; explicit enable reuses registration', async t => {
  const f = await setup(t); f.setPlan(false); await f.login();
  assert.equal((await f.api('/chatgpt/accounts')).value.accounts[0].needsWelcome, false);
  assert.equal((await f.api(`/chatgpt/accounts/${registrationId}/models`)).value.error.code, 'PLAN_USAGE_DISABLED');
  assert.equal(f.modelCalls.length, 0);
  assert.equal((await f.api(`/chatgpt/accounts/${registrationId}/welcome`, 'POST', {})).value.error.code, 'PLAN_USAGE_DISABLED');
  f.setPlan(true); await f.login({ registrationId, enablePlanUsage: true });
  assert.equal(f.authorize.searchParams.get('client_id'), registrationId); assert.equal(f.authorize.searchParams.get('prompt'), 'consent');
  assert.ok(f.authorize.searchParams.get('id_token_hint'));
  assert.equal((await f.api('/chatgpt/accounts')).value.accounts[0].needsWelcome, true);
});

test('welcome, current catalog and immutable account binding protect saved subscription connections', async t => {
  const f = await setup(t); await f.login();
  const input = { displayName: '套餐测试', registrationId, modelId: 'fixture-plan-model' };
  assert.equal((await f.api('/chatgpt/connections', 'POST', input)).value.error.code, 'WELCOME_REQUIRED');
  const connection = await f.connection(); assert.equal(connection.kind, 'chatgpt');
  assert.equal((await f.api('/chatgpt/accounts')).value.accounts[0].needsWelcome, false);
  assert.equal((await f.api('/chatgpt/connections', 'POST', { ...input, modelId: 'invented' })).value.error.code, 'MODEL_NOT_AVAILABLE');
  assert.throws(() => f.subscriptions.upsert({ ...input, id: connection.id, registrationId: 'different_account' }), { code: 'INVALID_CONNECTION' });
  const list = (await f.api('/connections')).value.connections; assert.equal(list.length, 1); assert.equal(list[0].kind, 'chatgpt');
  assert.equal(Object.hasOwn(list[0].profile, 'baseUrl'), false); assert.equal(Object.hasOwn(list[0], 'hasCredential'), false);
  await f.api(`/chatgpt/accounts/${registrationId}/logout`, 'POST', {});
  assert.equal((await f.api(`/chatgpt/accounts/${registrationId}/models`)).value.error.code, 'SIGN_IN_REQUIRED');
  await f.login({ registrationId }); assert.equal((await f.api('/chatgpt/accounts')).value.accounts[0].needsWelcome, false);
  assert.equal((await f.api(`/connections/${connection.id}`, 'DELETE')).value.deleted, true);
});

test('catalog failures are sanitized and never silently fall back to a saved API connection', async t => {
  const f = await setup(t); await f.login();
  f.setModelError(Object.assign(new Error('workbench-access-canary'), { code: 'RATE_LIMITED' }));
  const response = await f.api(`/chatgpt/accounts/${registrationId}/models`);
  assert.equal(response.status, 400); assert.equal(response.value.error.code, 'RATE_LIMITED');
  assert.equal((await f.api('/connections')).value.connections.length, 0);
});

test('logout pauses active subscription jobs, drains before revocation and preserves other project work', async t => {
  const f = await setup(t); await f.login(); const connection = await f.connection();
  const p = f.store.createProject({ title: '退出测试', brief: '仅故障验证。', genres: ['科幻'] });
  const other = f.store.createProject({ title: '保留任务', brief: '另一个连接的任务。', genres: ['日常'] });
  const unrelated = f.store.createJob(other.id, 1, { inceptionMode: 'legacy', connectionId: 'unrelated-api', budget });
  let entered = false, drained = false, abortObserved = false;
  f.setSession(async () => ({ worker: { async run(projectId, jobId, { signal }) {
    f.store.claimJob(projectId, jobId); entered = true;
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    abortObserved = true;
  } }, async drain() { drained = true; } }));
  const job = (await f.api(`/projects/${p.id}/jobs`, 'POST', { connectionId: connection.id, targetChapters: 1, budget })).value.job;
  await until(() => entered);
  assert.equal((await f.api(`/projects/${p.id}/jobs/${job.id}`)).value.connectionId, connection.id);
  assert.equal((await f.api(`/connections/${connection.id}`, 'DELETE')).status, 409);
  const output = await f.api(`/chatgpt/accounts/${registrationId}/logout`, 'POST', {});
  assert.equal(output.value.remoteRevocationConfirmed, true); assert.equal(drained, true); assert.equal(abortObserved, true);
  assert.equal(f.store.getJob(p.id, job.id).status, 'paused'); assert.equal(f.app.runner.isActive(job.id), false);
  assert.equal((await f.api('/connections')).value.connections.length, 1);
  assert.equal(f.state.registrations[0].credentials, null);
  assert.deepEqual(f.store.getJob(other.id, unrelated.id), unrelated);
});

test('non-secret preferences and one-time welcome survive reopening without storing credentials', async () => {
  const base = resolve('.test-runs'); await mkdir(base, { recursive: true });
  const directory = await mkdtemp(join(base, 'chatgpt-preferences-')); let preferences;
  try {
    const filename = join(directory, 'profiles.sqlite');
    preferences = new ChatGptConnectionStore(filename);
    const connection = preferences.upsert({ displayName: '持久偏好', registrationId, modelId: 'fixture-model' });
    preferences.acknowledgeWelcome(registrationId); preferences.close();
    preferences = new ChatGptConnectionStore(filename);
    assert.deepEqual(preferences.get(connection.id), connection);
    assert.equal(preferences.needsWelcome(registrationId), false);
    assert.equal(preferences.needsWelcome('new-registration'), true);
    assert.throws(() => preferences.upsert({ displayName: '无效', registrationId, modelId: 'x', apiKey: 'must-not-store' }), { code: 'INVALID_CONNECTION' });
    assert.equal(preferences.delete(connection.id), true);
  } finally {
    preferences?.close(); const inside = relative(base, directory); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
    await rm(directory, { recursive: true, force: true });
  }
});

test('trusted missing ChatGPT connection recovery copies preferences only and fences the source and host', t => {
  const store = new ChatGptConnectionStore(':memory:'); t.after(() => store.close());
  const source = store.upsert({ displayName: '恢复来源', registrationId, modelId: 'fixture-model', imageInput: true });
  const targetId = `chatgpt-${randomUUID()}`, next = source.updatedAt + 1000;
  assert.throws(() => store.upsert({ id: targetId, displayName: '不能指定新ID', registrationId, modelId: 'fixture-model' }), { code: 'CONNECTION_NOT_FOUND' });
  let checked = 0;
  const restored = store.restoreMissingFrom(source.id, targetId, source.updatedAt, next, () => { checked++; });
  assert.equal(checked, 1); assert.equal(restored.updatedAt, next);
  assert.deepEqual(restored.profile, { ...source.profile, id: targetId });
  assert.deepEqual(store.get(source.id), source);
  assert.equal(store.needsWelcome(registrationId), true, 'Recovery must not manufacture subscription consent');
  assert.throws(() => store.restoreMissingFrom(source.id, targetId, source.updatedAt, next + 1), { code: 'CONNECTION_CONFLICT' });
  assert.throws(() => store.restoreMissingFrom(source.id, `chatgpt-${randomUUID()}`, source.updatedAt - 1, next), { code: 'CONNECTION_CONFLICT' });
  for (const [id, version] of [[source.id, next], [`copilot-${randomUUID()}`, next], [`chatgpt-${randomUUID()}`, source.updatedAt]])
    assert.throws(() => store.restoreMissingFrom(source.id, id, source.updatedAt, version), { code: 'INVALID_CONNECTION' });
  const rejectedId = `chatgpt-${randomUUID()}`, rejected = new Error('Task owner changed');
  assert.throws(() => store.restoreMissingFrom(source.id, rejectedId, source.updatedAt, next, () => { throw rejected; }), error => error === rejected);
  assert.throws(() => store.get(rejectedId), { code: 'CONNECTION_NOT_FOUND' });
  assert.throws(() => store.restoreMissingFrom(source.id, rejectedId, source.updatedAt, next, () => { store.delete(source.id); }), { code: 'CONNECTION_CONFLICT' });
  assert.deepEqual(store.get(source.id), source, 'The host-check race rolls back without losing the source');
  assert.throws(() => store.get(rejectedId), { code: 'CONNECTION_NOT_FOUND' });
  const edited = store.upsert({ id: targetId, displayName: restored.displayName, registrationId, modelId: restored.profile.modelId, imageInput: true });
  assert.ok(edited.updatedAt > next, 'Editing a recovered future-version preference cannot reuse its local version');
});

test('logout aborts queued model-catalog preflight and late preflight cannot start writing', async t => {
  const f = await setup(t); await f.login(); const connection = await f.connection();
  const p = f.store.createProject({ title: '预检测试', brief: '仅本机停止验证。', genres: ['悬疑'] });
  let entered = false, ran = false;
  f.setSession(async (_id, signal) => {
    entered = true; await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return { worker: { async run() { ran = true; } }, async drain() {} };
  });
  const job = (await f.api(`/projects/${p.id}/jobs`, 'POST', { connectionId: connection.id, targetChapters: 1, budget })).value.job;
  await until(() => entered);
  await f.api(`/chatgpt/accounts/${registrationId}/logout`, 'POST', {});
  assert.equal(ran, false); assert.equal(f.store.getJob(p.id, job.id).status, 'paused');
});
