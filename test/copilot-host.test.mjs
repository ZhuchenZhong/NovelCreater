import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CopilotOAuthService } from '../dist/auth/copilot-oauth.js';
import { CopilotOAuthError, copilotAccountId } from '../dist/auth/copilot-types.js';
import { CopilotConnectionStore, COPILOT_CONSENT_VERSION } from '../dist/app/copilot-connections.js';
import { CopilotHost } from '../dist/app/copilot-host.js';
import { CopilotCleanupError } from '../dist/agent/copilot-runtime-compat.js';
import { CopilotProviderError } from '../dist/agent/copilot-request-handler.js';

const CLIENT = 'own-app-host-fixture', SECRET = 'synthetic-copilot-host-access-canary';
const consent = { experimental: true, subscriptionUsage: true };
const json = value => new Response(JSON.stringify(value));
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };
function fixture(t) {
  let state, tail = Promise.resolve(), now = 1_000_000;
  const f = { catalogCalls: 0, calls: [], catalog: undefined, tokenResponse: undefined,
    beforeWrite: undefined, afterWrite: undefined, get state() { return state; }, advance(ms) { now += ms; } };
  const auth = new CopilotOAuthService({ clientId: CLIENT, now: () => now, storage: { runExclusive(operation) {
    const result = tail.then(() => operation({ read: async () => structuredClone(state), write: async (value, signal) => {
      await f.beforeWrite?.(); if (signal?.aborted) throw new CopilotOAuthError('CANCELLED'); state = structuredClone(value); await f.afterWrite?.();
    } })); tail = result.catch(() => {}); return result;
  } }, fetch: async (url, init) => {
    f.calls.push(url); assert.equal(init.redirect, 'manual');
    if (url.endsWith('/device/code')) return json({ device_code: 'private-device-canary', user_code: 'ABCD-5678', interval: 5, expires_in: 900, verification_uri: 'https://github.com/login/device' });
    if (url.endsWith('/access_token')) return f.tokenResponse ? f.tokenResponse() : json({ access_token: SECRET, token_type: 'bearer', scope: '' });
    assert.equal(url, 'https://api.github.com/user'); return json({ id: 7, login: 'fixture-author', name: '合约作者' });
  } });
  const connections = new CopilotConnectionStore(':memory:');
  const host = new CopilotHost(auth, connections, async (id, signal) => {
    f.catalogCalls++;
    if (f.catalog) return f.catalog(id, signal);
    return host.authorization.useAccessToken(id, async (token, guardedSignal, metadata) => {
      assert.equal(token, SECRET); assert.equal(guardedSignal.aborted, false); assert.equal(metadata.expiresAt, null);
      return [{ id: 'fixture-model', name: '合约模型', ignored: SECRET }];
    }, signal);
  });
  Object.assign(f, { auth, connections, host, async login() {
    const attempt = await host.begin(); f.advance(5000); const result = await host.poll(attempt.attemptId);
    assert.equal(result.status, 'authorized'); return result.accountId;
  } });
  t.after(() => { host.close(); connections.close(); }); return f;
}

test('device login reveals only public code; explicit subscription consent gates catalog and token callbacks', async t => {
  const f = fixture(t), attempt = await f.host.begin();
  assert.equal(attempt.verificationUri, 'https://github.com/login/device');
  assert.doesNotMatch(JSON.stringify(attempt), /private-device|access-canary|token/u);
  const count = f.calls.length; await f.host.poll(attempt.attemptId); assert.equal(f.calls.length, count);
  f.advance(5000); const done = await f.host.poll(attempt.attemptId), id = done.accountId;
  const account = (await f.host.accounts())[0]; assert.equal(account.needsConsent, true); assert.equal(account.experimental, true);
  assert.doesNotMatch(JSON.stringify(account), /canary|credentials|deviceCode|accessToken/u);
  await assert.rejects(f.host.models(id), { code: 'EXPERIMENTAL_REQUIRED' });
  await assert.rejects(f.host.authorization.useAccessToken(id, async () => assert.fail()), { code: 'EXPERIMENTAL_REQUIRED' });
  for (const invalid of [{}, { experimental: true }, { ...consent, extra: true }, { experimental: true, subscriptionUsage: false }]) {
    await assert.rejects(f.host.acknowledge(id, invalid), { code: 'EXPERIMENTAL_REQUIRED' });
  }
  assert.equal(f.catalogCalls, 0); assert.equal((await f.host.acknowledge(id, consent)).needsConsent, false);
  assert.deepEqual(await f.host.models(id), [{ id: 'fixture-model', displayName: '合约模型' }]);
});

test('saved account/model choices and consent reopen; edits cannot silently change the billing account', async t => {
  const root = resolve('.test-runs'); await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'copilot-host-')), filename = join(directory, 'connections.sqlite');
  t.after(async () => { const r = relative(root, directory); assert.ok(r && !r.startsWith('..') && !isAbsolute(r)); await rm(directory, { recursive: true }); });
  const accountId = copilotAccountId(CLIENT, '7');
  let store = new CopilotConnectionStore(filename);
  const initial = store.upsert({ displayName: '订阅写作', accountId, modelId: 'model-a' }); store.acknowledge(accountId);
  assert.equal(initial.kind, 'copilot'); assert.match(initial.id, /^copilot-[0-9a-f-]{36}$/u); store.close();
  store = new CopilotConnectionStore(filename);
  try {
    assert.deepEqual(store.get(initial.id), initial); assert.equal(store.needsConsent(accountId), false);
    const updated = store.upsert({ id: initial.id, displayName: '改名', accountId, modelId: 'model-b' });
    assert.equal(updated.profile.accountId, accountId); assert.equal(updated.createdAt, initial.createdAt);
    assert.throws(() => store.upsert({ id: initial.id, displayName: '换账户', accountId: copilotAccountId(CLIENT, '8'), modelId: 'model-c' }), { code: 'INVALID_CONNECTION' });
    assert.equal(store.get(initial.id).profile.modelId, 'model-b');
    assert.throws(() => store.upsert({ displayName: '坏输入', accountId, modelId: 'model', apiKey: SECRET }), { code: 'INVALID_CONNECTION' });
    assert.equal(store.list().length, 1); assert.equal(store.delete(initial.id), true); assert.equal(store.list().length, 0);
  } finally { store.close(); }
  const raw = new DatabaseSync(filename);
  try { assert.equal(raw.prepare('SELECT version FROM copilot_consent').get().version, COPILOT_CONSENT_VERSION); assert.equal(raw.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); }
  finally { raw.close(); }
  assert.ok(!(await readFile(filename)).includes(Buffer.from(SECRET)));
});

test('blockAccount promptly cancels an ignored catalog and prevents new token operations before logout storage', async t => {
  const f = fixture(t), id = await f.login(); await f.host.acknowledge(id, consent);
  const entered = deferred(), late = deferred(); f.catalog = (_id, signal) => { entered.resolve(signal); return late.promise; };
  const operation = f.host.models(id); const operationSignal = await entered.promise;
  const release = f.host.blockAccount(id);
  assert.equal(operationSignal.aborted, true); await assert.rejects(operation, { code: 'CANCELLED' });
  await assert.rejects(f.host.models(id), { code: 'SIGN_IN_REQUIRED' });
  await assert.rejects(f.host.authorization.useAccessToken(id, async () => assert.fail('No new request during sign out')), { code: 'SIGN_IN_REQUIRED' });
  assert.equal(f.catalogCalls, 1);
  let completed = false; const logout = f.host.logout(id).then(result => { completed = true; return result; });
  while (f.state.accounts[0].credentials !== null) await new Promise(resolve => setImmediate(resolve));
  assert.equal(completed, false, 'Credentials clear promptly, but successful logout waits for directory cleanup');
  late.resolve([{ id: 'late', name: '迟到目录' }]);
  assert.deepEqual(await logout, { localCleared: true, remoteRevocationConfirmed: false }); release();
  assert.equal((await f.host.accounts())[0].signedIn, false);
  await assert.rejects(f.host.models(id), { code: 'SIGN_IN_REQUIRED' });
});

test('already-created session authorization receives synchronous account block and rejects late success', async t => {
  const f = fixture(t), id = await f.login(); await f.host.acknowledge(id, consent);
  const entered = deferred(), late = deferred();
  const operation = f.host.authorization.useAccessToken(id, async (_token, signal) => { entered.resolve(signal); await late.promise; return 'must-not-succeed'; });
  const signal = await entered.promise, release = f.host.blockAccount(id);
  assert.equal(signal.aborted, true); release(); late.resolve();
  await assert.rejects(operation, { code: 'CANCELLED' });
  assert.equal(await f.host.authorization.useAccessToken(id, async () => 'usable-after-temporary-block'), 'usable-after-temporary-block');
});

test('close cancels catalog and pending device rounds, including transports that ignore cancellation', async t => {
  const f = fixture(t), id = await f.login(); await f.host.acknowledge(id, consent);
  const directory = deferred(), entered = deferred(); f.catalog = () => { entered.resolve(); return directory.promise; };
  const listing = f.host.models(id); await entered.promise;
  const attempt = await f.host.begin(); f.host.close();
  await assert.rejects(listing, { code: 'CANCELLED' }); assert.equal(f.host.status(attempt.attemptId).status, 'cancelled');
  await assert.rejects(f.host.begin(), { code: 'CANCELLED' });
  let drained = false; const drain = f.host.drain().then(() => { drained = true; });
  await new Promise(resolve => setImmediate(resolve)); assert.equal(drained, false);
  directory.resolve([]); await drain; assert.equal(drained, true);
});

test('late cancel after the actual credential commit reports authorized; earlier cancel cannot revive credentials', async t => {
  const f = fixture(t), committed = deferred(), release = deferred();
  f.afterWrite = async () => { committed.resolve(); await release.promise; };
  const attempt = await f.host.begin(); f.advance(5000); const polling = f.host.poll(attempt.attemptId);
  await committed.promise; const cancelling = f.host.cancelAndWait(attempt.attemptId); release.resolve();
  assert.equal((await polling).status, 'authorized'); assert.equal((await cancelling).status, 'authorized');
  assert.equal((await f.host.accounts()).length, 1);
  f.afterWrite = undefined;
  const next = await f.host.begin(), networkEntered = deferred(), network = deferred();
  f.tokenResponse = () => { networkEntered.resolve(); return network.promise; }; f.advance(5000);
  const nextPoll = f.host.poll(next.attemptId); await networkEntered.promise;
  assert.equal((await f.host.cancelAndWait(next.attemptId)).status, 'cancelled');
  network.resolve(json({ access_token: 'another-synthetic-token', token_type: 'bearer' }));
  assert.equal((await nextPoll).status, 'cancelled'); assert.equal(f.state.accounts[0].credentials.accessToken, SECRET);
});

test('catalog output is narrowed and invalid directories or raw SDK errors cannot leak credentials', async t => {
  const f = fixture(t), id = await f.login(); await f.host.acknowledge(id, consent);
  f.catalog = async () => [{ id: 'same', name: 'A' }, { id: 'same', name: 'B' }];
  await assert.rejects(f.host.models(id), { code: 'PROTOCOL_ERROR' });
  f.catalog = async () => { throw new Error(SECRET); };
  await assert.rejects(f.host.models(id), error => error.code === 'PROVIDER_ERROR' && !error.message.includes(SECRET));
  await f.host.drain(id);
  f.catalog = async () => [{ id: 'model', name: '\uD800' }];
  await assert.rejects(f.host.models(id), { code: 'PROTOCOL_ERROR' });
});

test('ordinary SDK provider errors do not poison logout; only explicit cleanup failure rejects drain safely', async t => {
  const ordinary = fixture(t), id = await ordinary.login(); await ordinary.host.acknowledge(id, consent);
  ordinary.catalog = async () => { throw new CopilotProviderError('PROVIDER_ERROR'); };
  await assert.rejects(ordinary.host.models(id), { code: 'PROVIDER_ERROR' });
  await ordinary.host.drain(id);
  assert.deepEqual(await ordinary.host.logout(id), { localCleared: true, remoteRevocationConfirmed: false });
  assert.equal(ordinary.state.accounts[0].credentials, null);
  ordinary.host.close(); await ordinary.host.drain();

  const cleanup = fixture(t), other = await cleanup.login(); await cleanup.host.acknowledge(other, consent);
  cleanup.catalog = async () => { const error = new CopilotCleanupError(); error.message = SECRET; throw error; };
  await assert.rejects(cleanup.host.models(other), error => error.code === 'PROVIDER_ERROR' && !error.message.includes(SECRET));
  await assert.rejects(cleanup.host.logout(other), error => error.code === 'PROVIDER_ERROR' && !error.message.includes(SECRET));
  assert.equal(cleanup.state.accounts[0].credentials, null, 'Even failed cleanup does not retain signed-in credentials');
  await assert.rejects(cleanup.host.drain(), error => error.code === 'PROVIDER_ERROR' && !error.message.includes(SECRET));
});
