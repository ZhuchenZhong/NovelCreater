import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { generateKeyPair, exportJWK, SignJWT } from 'jose';
import { ChatGptOAuthService, ChatGptOAuthError } from '../dist/auth/chatgpt-oauth.js';

const issuer = 'https://auth.openai.com';
const resource = 'https://api.openai.com/v1';
const redirect = 'http://127.0.0.1:34127/auth/callback';
const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const key = await generateKeyPair('RS256');
const publicJwk = { ...await exportJWK(key.publicKey), kid: 'fixture', alg: 'RS256', use: 'sig' };

// Test-only storage. Production is deliberately required to supply protected,
// cross-process-exclusive storage; this mutex makes no persistence claim.
class MemoryStorage {
  state;
  tail = Promise.resolve();
  failWrite = false;
  runExclusive(operation) {
    const promise = this.tail.then(() => operation({
      read: async () => structuredClone(this.state),
      write: async (value, signal) => {
        if (this.failWrite) throw Error('secret should never escape');
        await this.beforeWrite?.(value, signal);
        if (signal?.aborted) throw new ChatGptOAuthError('CANCELLED');
        this.state = structuredClone(value);
        this.afterCommit?.();
      },
    }));
    this.tail = promise.catch(() => {});
    return promise;
  }
}

async function fixture(options = {}) {
  let now = Date.now();
  const calls = [];
  const storage = options.storage ?? new MemoryStorage();
  const fixtureKey = options.key ?? key;
  const algorithm = options.algorithm ?? 'RS256';
  const fixtureJwk = options.key ? { ...await exportJWK(fixtureKey.publicKey), kid: 'fixture', alg: algorithm, use: 'sig' } : publicJwk;
  let authorize;
  let tokenFn;
  let revokeFn;
  let discoveryPatch = {};
  const discovery = {
    issuer, authorization_endpoint: `${issuer}/api/accounts/authorize`,
    token_endpoint: `${issuer}/api/accounts/oauth/token`, jwks_uri: `${issuer}/.well-known/jwks.json`,
    revocation_endpoint: `${issuer}/api/accounts/oauth/revoke`,
  };
  const sign = async (claims = {}, signingKey = fixtureKey.privateKey, alg = algorithm) => new SignJWT({
    sub: 'subject-one', email: 'reader@example.invalid', name: '写作者', nonce: authorize?.searchParams.get('nonce'),
    ...claims,
  }).setProtectedHeader({ alg, kid: 'fixture' }).setIssuer(issuer).setAudience('oaiapp_fixture')
    .setIssuedAt(Math.floor(now / 1000)).setExpirationTime(Math.floor(now / 1000) + 3600).sign(signingKey);
  const tokens = async (overrides = {}) => ({
    access_token: 'access-fixture', refresh_token: 'refresh-fixture', id_token: await sign(),
    scope, token_type: 'Bearer', expires_in: 3600, ...overrides,
  });
  const json = value => new Response(JSON.stringify(value), { status: 200 });
  const fetch = async (url, init) => {
    assert.equal(init.redirect, 'manual');
    assert.equal(new URL(url).origin, issuer);
    const call = { url, init, body: init.body ? new URLSearchParams(init.body) : null };
    calls.push(call);
    if (url.endsWith('/openid-configuration')) return json({ ...discovery, ...discoveryPatch });
    if (url.endsWith('/jwks.json')) return json({ keys: [fixtureJwk] });
    if (url.endsWith('/oauth/token')) return tokenFn ? tokenFn(call) : json(await tokens());
    if (url.endsWith('/oauth/revoke')) return revokeFn ? revokeFn(call) : new Response(null, { status: 200 });
    throw new Error('Unexpected fixture destination');
  };
  const service = new ChatGptOAuthService({ storage, fetch, now: () => now, timeoutMs: options.timeoutMs ?? 1000 });
  const begin = async (input = {}) => {
    const attempt = await service.begin({ redirectUri: redirect, ...input });
    authorize = new URL(attempt.authorizationUrl);
    return attempt;
  };
  const callback = (fields = {}) => `${redirect}?${new URLSearchParams({
    state: authorize.searchParams.get('state'), code: 'code-fixture', client_id: 'oaiapp_fixture', ...fields,
  })}`;
  const login = async () => { const attempt = await begin(); return service.complete(attempt.attemptId, callback()); };
  return {
    service, storage, calls, begin, callback, login, sign, tokens, json,
    setToken(fn) { tokenFn = fn; }, setRevoke(fn) { revokeFn = fn; },
    setDiscovery(patch) { discoveryPatch = patch; },
    advance(ms) { now += ms; }, get authorize() { return authorize; },
  };
}
const code = expected => error => error.code === expected && !error.message.includes('secret');

test('dynamic public registration uses fresh PKCE/state/nonce and durable host; verified results omit tokens', async () => {
  const f = await fixture();
  assert.equal(f.calls.length, 0, 'constructor must perform no HTTP');
  const a = await f.begin();
  const url = f.authorize;
  assert.equal(url.searchParams.get('client_id'), 'dynamic_agent_client');
  assert.equal(url.searchParams.get('agent_name_hint'), 'NovelCreater');
  assert.equal(url.searchParams.get('resource'), resource);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('prompt'), null);
  const result = await f.service.complete(a.attemptId, f.callback());
  assert.equal(result.signedIn, true); assert.equal(result.planEnabled, true);
  assert.equal(result.subject, 'subject-one');
  assert.doesNotMatch(JSON.stringify(result), /access-fixture|refresh-fixture|idToken|nonce/u);
  const exchange = f.calls.find(call => call.body?.get('grant_type') === 'authorization_code');
  assert.equal(exchange.body.get('client_id'), 'oaiapp_fixture');
  assert.equal(exchange.body.get('redirect_uri'), redirect);
  assert.equal(exchange.body.get('resource'), resource);
  assert.equal(exchange.body.get('client_secret'), null);
  assert.equal(createHash('sha256').update(exchange.body.get('code_verifier')).digest('base64url'), url.searchParams.get('code_challenge'));
  const b = await f.begin({ registrationId: 'oaiapp_fixture' });
  assert.notEqual(a.attemptId, b.attemptId);
  assert.notEqual(url.searchParams.get('state'), f.authorize.searchParams.get('state'));
  assert.notEqual(url.searchParams.get('nonce'), f.authorize.searchParams.get('nonce'));
  assert.equal(url.searchParams.get('ext_agent_host_id'), f.authorize.searchParams.get('ext_agent_host_id'));
  assert.equal(f.authorize.searchParams.get('client_id'), 'oaiapp_fixture');
  assert.equal(f.authorize.searchParams.get('agent_name_hint'), null);
  assert.equal(f.authorize.searchParams.get('id_token_hint'), f.storage.state.registrations[0].credentials.idToken);
  f.service.close();
});

test('callbacks are one-time, state-bound, and access_denied never exchanges a code', async () => {
  for (const kind of ['wrong', 'duplicate', 'expired', 'denied', 'port']) {
    const f = await fixture(); const a = await f.begin();
    let callback = f.callback();
    if (kind === 'wrong') callback = f.callback({ state: 'wrong' });
    if (kind === 'duplicate') callback += '&state=duplicate';
    if (kind === 'expired') f.advance(600_001);
    if (kind === 'denied') callback = f.callback({ error: 'access_denied' });
    if (kind === 'port') callback = callback.replace(':34127/', ':34128/');
    await assert.rejects(f.service.complete(a.attemptId, callback), code(kind === 'expired' ? 'ATTEMPT_EXPIRED' : kind === 'denied' ? 'ACCESS_DENIED' : 'INVALID_STATE'));
    await assert.rejects(f.service.complete(a.attemptId, f.callback()), code('INVALID_STATE'));
    assert.equal(f.calls.filter(call => call.body).length, 0);
  }
});

test('loopback URI, initial issued ID and returning issued ID are strict', async () => {
  const f = await fixture();
  for (const invalid of ['http://localhost:34127/auth/callback', 'https://127.0.0.1:34127/auth/callback',
    'http://127.0.0.1:34127/callback', `${redirect}?x=y`, 'http://127.0.0.1:0/auth/callback']) {
    await assert.rejects(f.begin({ redirectUri: invalid }), code('INVALID_INPUT'));
  }
  const a = await f.begin();
  await assert.rejects(f.service.complete(a.attemptId, f.callback({ client_id: 'dynamic_agent_client' })), code('INVALID_CLIENT'));
  await f.login();
  const b = await f.begin({ registrationId: 'oaiapp_fixture' });
  await assert.rejects(f.service.complete(b.attemptId, f.callback({ client_id: 'oaiapp_other' })), code('INVALID_CLIENT'));
  const c = await f.begin({ registrationId: 'oaiapp_fixture' });
  const returned = new URL(f.callback()); returned.searchParams.delete('client_id');
  assert.equal((await f.service.complete(c.attemptId, returned.href)).signedIn, true);
});

test('valid identity without direct scope remains signed in but plan disabled', async () => {
  const f = await fixture();
  f.setToken(async () => f.json(await f.tokens({ scope: 'openid profile email', access_token: undefined, refresh_token: undefined })));
  const account = await f.login();
  assert.equal(account.signedIn, true); assert.equal(account.planEnabled, false);
  assert.equal(f.storage.state.registrations[0].credentials.accessToken, null);
  await f.begin({ registrationId: 'oaiapp_fixture', enablePlanUsage: true });
  assert.equal(f.authorize.searchParams.get('prompt'), 'consent');
});

test('invalid_grant retains issued client registration for a fresh authorization', async () => {
  const f = await fixture();
  f.setToken(async () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'secret' }), { status: 400 }));
  await assert.rejects(f.login(), code('INVALID_GRANT'));
  const [account] = await f.service.listAccounts();
  assert.equal(account.registrationId, 'oaiapp_fixture'); assert.equal(account.needsSignIn, true);
  await f.begin({ registrationId: account.registrationId });
  assert.equal(f.authorize.searchParams.get('client_id'), 'oaiapp_fixture');
});

test('ID token verification rejects signature, issuer, audience, expiration, nonce, missing sub, future iat and azp', async () => {
  const otherKey = await generateKeyPair('RS256');
  const cases = {
    signature: async f => f.sign({}, otherKey.privateKey),
    issuer: async f => new SignJWT({ sub: 'subject-one', nonce: f.authorize.searchParams.get('nonce') }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer('https://other.invalid').setAudience('oaiapp_fixture').setIssuedAt().setExpirationTime('1h').sign(key.privateKey),
    audience: async f => new SignJWT({ sub: 'subject-one', nonce: f.authorize.searchParams.get('nonce') }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(issuer).setAudience('oaiapp_other').setIssuedAt().setExpirationTime('1h').sign(key.privateKey),
    expiration: async f => new SignJWT({ sub: 'subject-one', nonce: f.authorize.searchParams.get('nonce') }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(issuer).setAudience('oaiapp_fixture').setIssuedAt().setExpirationTime(Math.floor(Date.now() / 1000) - 20).sign(key.privateKey),
    nonce: f => f.sign({ nonce: 'different' }),
    subject: f => f.sign({ sub: '' }),
    iat: async f => new SignJWT({ sub: 'subject-one', nonce: f.authorize.searchParams.get('nonce') }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(issuer).setAudience('oaiapp_fixture').setIssuedAt(Math.floor(Date.now() / 1000) + 1000).setExpirationTime('1h').sign(key.privateKey),
    azp: f => f.sign({ azp: 'another-client' }),
  };
  for (const [name, sign] of Object.entries(cases)) {
    const f = await fixture();
    f.setToken(async () => f.json(await f.tokens({ id_token: await sign(f) })));
    await assert.rejects(f.login(), code('INVALID_ID_TOKEN'), name);
    assert.equal(f.storage.state.registrations[0].credentials, null, name);
  }
});

test('returning subject mismatch cannot replace existing credentials', async () => {
  const f = await fixture(); await f.login();
  const before = structuredClone(f.storage.state);
  const a = await f.begin({ registrationId: 'oaiapp_fixture' });
  f.setToken(async () => f.json(await f.tokens({ id_token: await f.sign({ sub: 'someone-else' }), access_token: 'replacement-secret' })));
  await assert.rejects(f.service.complete(a.attemptId, f.callback()), code('IDENTITY_MISMATCH'));
  assert.deepEqual(f.storage.state, before);
});

test('shared storage serializes concurrent refresh and saves replacement atomically', async () => {
  const f = await fixture(); await f.login(); f.advance(3_550_000);
  let refreshes = 0;
  f.setToken(async call => {
    refreshes++;
    assert.equal(call.body.get('refresh_token'), 'refresh-fixture');
    assert.equal(call.body.get('resource'), resource); assert.equal(call.body.get('scope'), null);
    assert.equal(f.storage.state.registrations[0].refreshPending, true);
    await new Promise(resolve => setTimeout(resolve, 10));
    return f.json(await f.tokens({ refresh_token: 'refresh-replacement', access_token: 'access-replacement', id_token: undefined, scope: undefined }));
  });
  const accounts = await Promise.all([f.service.refresh('oaiapp_fixture'), f.service.refresh('oaiapp_fixture')]);
  assert.equal(refreshes, 1); assert.equal(accounts[1].planEnabled, true);
  const record = f.storage.state.registrations[0];
  assert.equal(record.credentials.refreshToken, 'refresh-replacement');
  assert.equal(record.credentials.accessToken, 'access-replacement'); assert.equal(record.refreshPending, false);
});

test('terminal refresh error clears credentials but preserves registration and host', async () => {
  const f = await fixture(); await f.login(); const host = f.storage.state.hostId; f.advance(3_600_000);
  f.setToken(async () => new Response(JSON.stringify({ error: 'refresh_token_reused' }), { status: 400 }));
  await assert.rejects(f.service.refresh('oaiapp_fixture'), code('INVALID_GRANT'));
  assert.equal(f.storage.state.hostId, host); assert.equal(f.storage.state.registrations[0].credentials, null);
  assert.equal((await f.service.listAccounts())[0].needsSignIn, true);
});

test('rotation commit failure leaves durable pending marker and never retries old token', async () => {
  const f = await fixture(); await f.login(); f.advance(3_600_000);
  f.setToken(async () => {
    f.storage.failWrite = true;
    return f.json(await f.tokens({ refresh_token: 'replacement', id_token: undefined }));
  });
  await assert.rejects(f.service.refresh('oaiapp_fixture'), code('STORAGE_ERROR'));
  f.storage.failWrite = false;
  assert.equal(f.storage.state.registrations[0].refreshPending, true);
  const count = f.calls.length;
  await assert.rejects(f.service.refresh('oaiapp_fixture'), code('SIGN_IN_REQUIRED'));
  assert.equal(f.calls.length, count);
});

test('logout revokes refresh and clears all tokens/hints while retaining stable registration', async () => {
  const f = await fixture(); await f.login(); const host = f.storage.state.hostId;
  const result = await f.service.logout('oaiapp_fixture');
  assert.equal(result.remoteRevocationConfirmed, true);
  const revoke = f.calls.find(call => call.url.endsWith('/revoke'));
  assert.equal(revoke.body.get('token'), 'refresh-fixture');
  assert.equal(revoke.body.get('token_type_hint'), 'refresh_token');
  assert.equal(revoke.body.get('client_id'), 'oaiapp_fixture');
  assert.equal(f.storage.state.hostId, host); assert.equal(f.storage.state.registrations[0].credentials, null);
  await f.begin({ registrationId: 'oaiapp_fixture' });
  assert.equal(f.authorize.searchParams.get('id_token_hint'), null);
  assert.equal(f.authorize.searchParams.get('client_id'), 'oaiapp_fixture');
});

test('unconfirmed remote revocation still clears local tokens and reports uncertainty', async () => {
  const f = await fixture(); await f.login();
  f.setRevoke(async () => { throw Error('secret remote body'); });
  assert.deepEqual(await f.service.logout('oaiapp_fixture'), { remoteRevocationConfirmed: false });
  assert.equal(f.storage.state.registrations[0].credentials, null);
});

test('cancelled ignored token response is rejected promptly and never saved', async () => {
  const f = await fixture(); const a = await f.begin();
  let release; let arrived;
  const started = new Promise(resolve => { arrived = resolve; });
  f.setToken(async () => { arrived(); return new Promise(resolve => { release = resolve; }); });
  const completion = f.service.complete(a.attemptId, f.callback());
  await started; f.service.cancelAttempt(a.attemptId);
  await assert.rejects(completion, code('CANCELLED'));
  release(f.json(await f.tokens()));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.storage.state.registrations[0].credentials, null);
});

test('logout fences a returning callback already waiting for token response', async () => {
  const f = await fixture(); await f.login(); const a = await f.begin({ registrationId: 'oaiapp_fixture' });
  let release; let arrived; const started = new Promise(resolve => { arrived = resolve; });
  f.setToken(async () => { arrived(); return new Promise(resolve => { release = resolve; }); });
  const completion = f.service.complete(a.attemptId, f.callback());
  await started;
  const logout = f.service.logout('oaiapp_fixture');
  await assert.rejects(completion, code('CANCELLED')); await logout;
  release(f.json(await f.tokens())); await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.storage.state.registrations[0].credentials, null);
});

test('timeouts include stalled response bodies; redirects and untrusted discovery are rejected', async () => {
  const f = await fixture({ timeoutMs: 50 });
  f.setToken(async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{')); } })));
  await assert.rejects(f.login(), code('TIMEOUT'));
  const g = await fixture();
  g.setToken(async () => new Response(null, { status: 302, headers: { location: 'https://attacker.invalid/steal' } }));
  await assert.rejects(g.login(), code('PROTOCOL_ERROR'));
  assert.equal(g.calls.filter(call => call.body).length, 1);
  const h = await fixture(); h.setDiscovery({ jwks_uri: 'https://attacker.invalid/jwks' });
  await assert.rejects(h.begin(), code('DISCOVERY_INVALID'));
  assert.equal(h.calls.length, 1);
});

test('expired pending refresh survives a new service and refuses token replay', async () => {
  const f = await fixture(); await f.login(); f.advance(3_600_000);
  f.setToken(async () => { throw Error('network secret'); });
  await assert.rejects(f.service.refresh('oaiapp_fixture'), code('NETWORK'));
  const g = await fixture({ storage: f.storage });
  await assert.rejects(g.service.refresh('oaiapp_fixture'), code('SIGN_IN_REQUIRED'));
  assert.equal(g.calls.length, 0);
  assert.equal((await g.service.listAccounts())[0].needsSignIn, true);
});

test('ES256 signatures are verified through JWKS as well as RS256', async () => {
  const f = await fixture({ key: await generateKeyPair('ES256'), algorithm: 'ES256' });
  assert.equal((await f.login()).signedIn, true);
});

test('logout interrupts a refresh that ignores abort and does not claim unknown replacement revoked', async () => {
  const f = await fixture(); await f.login(); f.advance(3_600_000);
  let release; let arrived; const started = new Promise(resolve => { arrived = resolve; });
  f.setToken(async () => { arrived(); return new Promise(resolve => { release = resolve; }); });
  const refreshing = f.service.refresh('oaiapp_fixture');
  await started;
  const logout = f.service.logout('oaiapp_fixture');
  await assert.rejects(refreshing, code('CANCELLED'));
  assert.deepEqual(await logout, { remoteRevocationConfirmed: false });
  release(f.json(await f.tokens({ refresh_token: 'late-replacement', id_token: undefined })));
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(f.storage.state.registrations[0].credentials, null);
});

test('parallel begins honor a single pending-attempt budget', async () => {
  const f = await fixture();
  const result = await Promise.allSettled(Array.from({ length: 10 }, () => f.begin()));
  assert.equal(result.filter(item => item.status === 'fulfilled').length, 8);
  assert.equal(result.filter(item => item.status === 'rejected' && item.reason.code === 'ATTEMPT_LIMIT').length, 2);
  f.service.close();
});

test('cancellation during storage preparation cannot commit credentials', async () => {
  const f = await fixture(); const a = await f.begin();
  let release; let entered; const preparing = new Promise(resolve => { entered = resolve; });
  f.storage.beforeWrite = async (_state, signal) => {
    if (signal) { entered(); await new Promise(resolve => { release = resolve; }); }
  };
  const completing = f.service.complete(a.attemptId, f.callback());
  await preparing; f.service.cancelAttempt(a.attemptId); release();
  await assert.rejects(completing, code('CANCELLED'));
  assert.equal(f.storage.state.registrations[0].credentials, null);
});

test('cancellation after successful storage commit does not report a false cancelled result', async () => {
  const f = await fixture(); const a = await f.begin();
  f.storage.afterCommit = () => {
    if (f.storage.state.registrations[0]?.credentials) f.service.cancelAttempt(a.attemptId);
  };
  assert.equal((await f.service.complete(a.attemptId, f.callback())).signedIn, true);
  assert.notEqual(f.storage.state.registrations[0].credentials, null);
});

test('invalid scope tokens cannot poison the persisted credential state', async () => {
  for (const badScope of ['x'.repeat(257), '\ud800', 'openid\temail', 'openid "injected"', 'openid \\bad']) {
    const f = await fixture();
    f.setToken(async () => f.json(await f.tokens({ scope: badScope })));
    await assert.rejects(f.login(), code('PROTOCOL_ERROR'));
    assert.equal((await f.service.listAccounts())[0].needsSignIn, true);
    assert.equal(f.storage.state.registrations[0].credentials, null);
  }
});
