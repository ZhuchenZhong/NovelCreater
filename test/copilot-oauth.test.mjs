import test from 'node:test';
import assert from 'node:assert/strict';
import { CopilotOAuthService } from '../dist/auth/copilot-oauth.js';
import { CopilotOAuthError } from '../dist/auth/copilot-types.js';

const CLIENT = 'own_oauth_app_fixture';
const TOKEN = 'synthetic-copilot-access-canary', REFRESH = 'synthetic-copilot-refresh-canary';
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const code = expected => error => error.code === expected && !error.message.includes('canary');
function storage() {
  let state, tail = Promise.resolve();
  return { get state() { return state; }, beforeWrite: undefined, afterWrite: undefined,
    runExclusive(operation) {
      const result = tail.then(() => operation({ read: async () => structuredClone(state), write: async (value, signal) => {
        await this.beforeWrite?.(value, signal);
        if (signal?.aborted) throw new CopilotOAuthError('CANCELLED');
        state = structuredClone(value); await this.afterWrite?.(value, signal);
      } })); tail = result.catch(() => {}); return result;
    },
  };
}
function fixture(options = {}) {
  const disk = options.storage ?? storage(); let now = 1_000_000;
  const f = { disk, calls: [], device: { device_code: 'synthetic-private-device-canary', user_code: 'ABCD-1234', verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 5 },
    token: { access_token: TOKEN, token_type: 'bearer', scope: '' }, user: { id: 42, login: 'fixture-reader', name: '测试作者' },
    handler: undefined, advance(ms) { now += ms; },
    create() { return new CopilotOAuthService({ clientId: CLIENT, storage: disk, now: () => now, timeoutMs: 1000, ...options,
      fetch: async (url, init) => {
        assert.ok(['https://github.com/login/device/code', 'https://github.com/login/oauth/access_token', 'https://api.github.com/user'].includes(url));
        assert.equal(init.redirect, 'manual');
        const form = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : undefined;
        assert.ok(!form || !Object.hasOwn(form, 'client_secret'));
        const call = { url, init, form }; f.calls.push(call);
        if (f.handler) { const answer = await f.handler(call); if (answer) return answer; }
        if (url.endsWith('/device/code')) return json(f.device);
        if (url.endsWith('/access_token')) return json(f.token);
        return json(f.user);
      } }); },
    async authorize(auth = f.auth, input = {}) { const attempt = await auth.begin(input); f.advance(5000); const result = await auth.poll(attempt.attemptId); assert.equal(result.status, 'authorized'); return result.accountId; },
  };
  f.auth = f.create(); return f;
}
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; };

test('explicit own client ID is required; safe attempt never exposes device code; fixed verification host', async () => {
  const f = fixture();
  await assert.rejects(new CopilotOAuthService({ storage: f.disk }).begin(), code('CLIENT_NOT_CONFIGURED'));
  const start = await f.auth.begin(); assert.equal(start.verificationUri, 'https://github.com/login/device');
  assert.doesNotMatch(JSON.stringify(start), /private-device|access-canary|refresh-canary/u);
  assert.deepEqual(f.calls[0].form, { client_id: CLIENT, scope: 'offline_access' });
  f.device.verification_uri = 'https://evil.invalid/login/device';
  await assert.rejects(f.auth.begin(), code('PROTOCOL_ERROR'));
});
test('single poll round respects initial interval, pending and slow_down increment', async () => {
  const f = fixture(), attempt = await f.auth.begin();
  await f.auth.poll(attempt.attemptId); assert.equal(f.calls.length, 1);
  const gate = deferred(); f.handler = call => call.url.endsWith('/access_token') ? gate.promise : undefined;
  f.advance(5000); const a = f.auth.poll(attempt.attemptId), b = f.auth.poll(attempt.attemptId);
  await Promise.resolve(); await Promise.resolve(); assert.equal(f.calls.length, 2);
  gate.resolve(json({ error: 'slow_down', interval: 10 }));
  const [x, y] = await Promise.all([a, b]); assert.deepEqual(x, y); assert.equal(x.intervalSeconds, 10);
  f.advance(9999); await f.auth.poll(attempt.attemptId); assert.equal(f.calls.length, 2);
  f.handler = () => json({ error: 'authorization_pending' }); f.advance(1);
  assert.equal((await f.auth.poll(attempt.attemptId)).status, 'pending'); assert.equal(f.calls.length, 3);
});
test('stable /user identity and no-expiry token roundtrip expose only safe account fields', async () => {
  const f = fixture(), id = await f.authorize();
  assert.equal(f.calls.at(-1).init.headers.authorization, `Bearer ${TOKEN}`);
  const accounts = await f.auth.listAccounts(); assert.equal(accounts[0].githubId, '42'); assert.equal(accounts[0].needsSignIn, false);
  assert.doesNotMatch(JSON.stringify(accounts), /accessToken|refreshToken|canary|clientId/u);
  assert.equal(await f.auth.useAccessToken(id, async (token, signal) => { assert.equal(token, TOKEN); assert.equal(signal.aborted, false); return 'used'; }), 'used');
  assert.equal(f.calls.length, 3);
  f.user.login = 'renamed-reader'; assert.equal(await f.authorize(f.auth, { accountId: id }), id);
  assert.equal((await f.auth.listAccounts())[0].login, 'renamed-reader');
});
test('host receives actual expiry and a larger minimum validity refreshes before the SDK threshold', async () => {
  const f = fixture();
  f.token = { access_token: TOKEN, token_type: 'bearer', expires_in: 3600, refresh_token: REFRESH, refresh_token_expires_in: 10000 };
  const id = await f.authorize();
  let observed;
  await f.auth.useAccessToken(id, async (_token, _signal, metadata) => { observed = metadata; });
  assert.equal(observed.expiresAt, 1_005_000 + 3600_000);
  f.token = { ...f.token, access_token: 'synthetic-rotated-access', refresh_token: 'synthetic-rotated-refresh', expires_in: 7200 };
  await f.auth.useAccessToken(id, async (token, _signal, metadata) => {
    assert.equal(token, 'synthetic-rotated-access'); assert.equal(metadata.expiresAt, 1_005_000 + 7200_000);
  }, undefined, { minimumValidityMs: 3601_000 });
  assert.equal(f.calls.filter(call => call.form?.grant_type === 'refresh_token').length, 1);
});
test('minimum validity cannot fabricate lifetime for finite nonrefreshable or unknown-expiry tokens', async () => {
  const f = fixture(); f.token.expires_in = 3600;
  const id = await f.authorize(), before = f.calls.length;
  await assert.rejects(f.auth.useAccessToken(id, async () => assert.fail('Insufficient expiry cannot reach SDK'), undefined,
    { minimumValidityMs: 3601_000 }), code('SIGN_IN_REQUIRED'));
  assert.equal(f.calls.length, before);
  await assert.rejects(f.auth.useAccessToken(id, async () => {}, undefined, { minimumValidityMs: -1 }), code('INVALID_INPUT'));
  delete f.token.expires_in; await f.authorize(f.auth, { accountId: id });
  await f.auth.useAccessToken(id, async (_token, _signal, metadata) => assert.equal(metadata.expiresAt, null), undefined,
    { minimumValidityMs: 3601_000 });
});
test('denied and expired attempts are terminal without more HTTP; reauth rejects changed numeric identity', async () => {
  const f = fixture(), id = await f.authorize();
  f.user.id = 43;
  const wrong = await f.auth.begin({ accountId: id }); f.advance(5000);
  assert.equal((await f.auth.poll(wrong.attemptId)).errorCode, 'IDENTITY_MISMATCH'); assert.equal(f.disk.state.accounts.length, 1);
  f.token = { error: 'access_denied', error_description: TOKEN };
  const denied = await f.auth.begin(); f.advance(5000); assert.equal((await f.auth.poll(denied.attemptId)).status, 'denied');
  const expired = await f.auth.begin(); f.advance(900_001); const count = f.calls.length;
  assert.equal((await f.auth.poll(expired.attemptId)).status, 'expired'); assert.equal(f.calls.length, count);
  assert.doesNotMatch(JSON.stringify(f.auth.status(denied.attemptId)), /canary/u);
});
test('cancel interrupts ignored token transport and cannot resurrect when it eventually succeeds', async () => {
  const f = fixture(), attempt = await f.auth.begin(), gate = deferred(), started = deferred();
  f.handler = call => { if (call.url.endsWith('/access_token')) { started.resolve(); return gate.promise; } };
  f.advance(5000); const pending = f.auth.poll(attempt.attemptId); await started.promise;
  assert.equal((await f.auth.cancelAndWait(attempt.attemptId)).status, 'cancelled');
  gate.resolve(json(f.token)); assert.equal((await pending).status, 'cancelled');
  assert.deepEqual(await f.auth.listAccounts(), []); assert.equal(f.calls.length, 2);
});
test('cancel during encryption prevents commit; cancel after commit reports authorized', async () => {
  for (const afterCommit of [false, true]) {
    const f = fixture(), barrier = deferred(), release = deferred();
    const hook = async () => { barrier.resolve(); await release.promise; };
    f.disk[afterCommit ? 'afterWrite' : 'beforeWrite'] = hook;
    const attempt = await f.auth.begin(); f.advance(5000); const polling = f.auth.poll(attempt.attemptId); await barrier.promise;
    const cancelling = f.auth.cancelAndWait(attempt.attemptId); release.resolve();
    assert.equal((await cancelling).status, afterCommit ? 'authorized' : 'cancelled'); await polling;
    assert.equal((await f.auth.listAccounts()).length, afterCommit ? 1 : 0);
  }
});
test('durable logout generation fences another service pending authorization', async () => {
  const f = fixture(), id = await f.authorize(), other = f.create(), pending = await other.begin({ accountId: id });
  assert.deepEqual(await f.auth.logout(id), { localCleared: true, remoteRevocationConfirmed: false });
  f.advance(5000); assert.equal((await other.poll(pending.attemptId)).status, 'cancelled');
  assert.equal((await other.listAccounts())[0].signedIn, false);
  await assert.rejects(other.useAccessToken(id, async () => 'wrong'), code('SIGN_IN_REQUIRED'));
});
test('expiring credentials without refresh stop; refresh rotates under shared lock and validates identity', async () => {
  const f = fixture(); f.token.expires_in = 2; const id = await f.authorize(); f.advance(2001);
  await assert.rejects(f.auth.useAccessToken(id, async () => 'wrong'), code('SIGN_IN_REQUIRED'));
  f.token = { access_token: TOKEN, token_type: 'bearer', scope: 'offline_access', expires_in: 2, refresh_token: REFRESH, refresh_token_expires_in: 1000 };
  await f.authorize(f.auth, { accountId: id }); f.advance(2001);
  f.token = { ...f.token, access_token: `${TOKEN}-new`, refresh_token: `${REFRESH}-new`, expires_in: 3600 };
  const other = f.create(), before = f.calls.length;
  await Promise.all([f.auth, other].map(auth => auth.useAccessToken(id, async token => assert.equal(token, `${TOKEN}-new`))));
  assert.equal(f.calls.length - before, 2, 'one refresh plus one identity check');
  assert.equal(f.disk.state.accounts[0].refreshPending, false);
  assert.equal(f.calls.at(-2).form.grant_type, 'refresh_token');
});
test('unknown rotating refresh leaves durable pending marker and never retries old token', async () => {
  const f = fixture(); f.token = { access_token: TOKEN, token_type: 'bearer', expires_in: 1, refresh_token: REFRESH };
  const id = await f.authorize(); f.advance(1001);
  f.handler = call => { if (call.form?.grant_type === 'refresh_token') throw Error(TOKEN); };
  await assert.rejects(f.auth.useAccessToken(id, async () => 'wrong'), code('NETWORK'));
  assert.equal(f.disk.state.accounts[0].refreshPending, true); const count = f.calls.length;
  await assert.rejects(f.create().useAccessToken(id, async () => 'wrong'), code('SIGN_IN_REQUIRED')); assert.equal(f.calls.length, count);
});
test('logout aborts active host operation; unknown remote revoke is never reported successful', async () => {
  const f = fixture(), id = await f.authorize(), started = deferred(), release = deferred();
  const run = f.auth.useAccessToken(id, async (_token, signal) => { started.resolve(signal); await release.promise; return 'late'; });
  const signal = await started.promise; await f.auth.logout(id); assert.equal(signal.aborted, true);
  release.resolve(); await assert.rejects(run, code('CANCELLED'));
  assert.equal((await f.auth.listAccounts())[0].signedIn, false);
});
test('redirects, oversized JSON, timeout and raw errors fail closed with bounded safe codes', async () => {
  for (const [expected, handler] of [
    ['PROTOCOL_ERROR', () => new Response(null, { status: 302, headers: { location: 'https://evil.invalid' } })],
    ['PROTOCOL_ERROR', () => json({ raw: 'x'.repeat(131_073) })],
    ['PROTOCOL_ERROR', () => new Response('{canary')],
    ['NETWORK', () => { throw Error(TOKEN); }],
    ['TIMEOUT', () => new Promise(() => {})],
    ['DEVICE_FLOW_DISABLED', () => json({ error: 'device_flow_disabled', error_description: TOKEN })],
  ]) {
    const f = fixture({ timeoutMs: 20 }); f.handler = handler;
    await assert.rejects(f.auth.begin(), code(expected)); assert.equal(f.calls.length, 1);
  }
});
test('close and caller-aborted poll never publish credentials or make another request', async () => {
  const f = fixture(), attempt = await f.auth.begin(), stop = new AbortController(); stop.abort(); f.advance(5000);
  assert.equal((await f.auth.poll(attempt.attemptId, stop.signal)).status, 'cancelled'); assert.equal(f.calls.length, 1);
  f.auth.close(); await assert.rejects(f.auth.begin(), code('CANCELLED'));
});
test('malformed token bytes or unknown expiry for refreshing credentials are rejected before identity/storage', async () => {
  for (const token of [{ access_token: 'token with space', token_type: 'bearer' },
    { access_token: TOKEN, token_type: 'bearer', refresh_token: REFRESH }]) {
    const f = fixture(); f.token = token; const attempt = await f.auth.begin(); f.advance(5000);
    assert.equal((await f.auth.poll(attempt.attemptId)).errorCode, 'PROTOCOL_ERROR');
    assert.equal(f.calls.length, 2); assert.deepEqual(await f.auth.listAccounts(), []);
  }
});
