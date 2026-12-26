import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { SqliteCopilotAuthStorage } from '../dist/auth/copilot-storage.js';
import { CopilotOAuthService } from '../dist/auth/copilot-oauth.js';
import { copilotAccountId, CopilotOAuthError } from '../dist/auth/copilot-types.js';
import { WindowsDpapiVault } from '../dist/app/secret-vault.js';

const CLIENT = 'own_storage_oauth_fixture', accountId = copilotAccountId(CLIENT, '42');
const ACCESS = 'synthetic-copilot-storage-access-canary', REFRESH = 'synthetic-copilot-storage-refresh-canary';
const root = resolve('.test-runs'), filenameThis = fileURLToPath(import.meta.url);
const windows = { skip: process.platform !== 'win32' };
const safeCode = code => error => error.code === code && !error.message.includes('canary');
function initial() { return { version: 1, generation: 0, accounts: [{ id: accountId, clientId: CLIENT, githubId: '42', login: 'storage-fixture', name: '加密读者',
  credentials: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: 1, refreshExpiresAt: null, scopes: ['offline_access'] }, refreshPending: false }] }; }
function memoryVault() { const records = new Map(); return { async protect(value, scope) { const id = randomUUID(); records.set(id, { value, scope }); return id; },
  async unprotect(id, scope) { assert.equal(records.get(id).scope, scope); return records.get(id).value; } }; }
const read = store => store.runExclusive(tx => tx.read());
const json = value => new Response(JSON.stringify(value));
const pause = ms => new Promise(r => setTimeout(r, ms));

if (process.argv[2] === '--child') {
  const [mode, filename] = process.argv.slice(3), store = new SqliteCopilotAuthStorage(filename, { lockTimeoutMs: 5000 });
  if (mode === 'hold') await store.runExclusive(async tx => {
    const state = await tx.read(); state.accounts[0].refreshPending = true; await tx.write(state);
    process.send({ type: 'locked' }); await new Promise(r => process.once('message', r));
  });
  if (mode === 'read') { const state = await read(store); process.send({ type: 'read', pending: state.accounts[0].refreshPending }); }
  if (mode === 'refresh') {
    const auth = new CopilotOAuthService({ clientId: CLIENT, storage: store, fetch: async url => {
      if (String(url).endsWith('/access_token')) { process.send({ type: 'refresh' }); await pause(50); return json({ access_token: ACCESS + '-new', refresh_token: REFRESH + '-new', token_type: 'bearer', expires_in: 3600 }); }
      return json({ id: 42, login: 'storage-fixture', name: null });
    } });
    try { await auth.useAccessToken(accountId, async token => { assert.equal(token, ACCESS + '-new'); }); process.send({ type: 'done' }); }
    catch (error) { process.send({ type: 'failed', code: error.code }); }
  }
  process.disconnect();
} else {
  async function fixture(t, options = {}) {
    await mkdir(root, { recursive: true }); const directory = await mkdtemp(join(root, 'copilot-storage-')), filename = join(directory, 'auth.sqlite');
    const children = [], store = new SqliteCopilotAuthStorage(filename, options);
    t.after(async () => {
      for (const c of children) { if (c.child.exitCode === null && c.child.signalCode === null) c.child.kill('SIGKILL'); await c.exited; }
      const inside = relative(root, resolve(directory)); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
      await rm(directory, { recursive: true, force: true });
    });
    return { directory, filename, store, children };
  }
  function child(f, mode) {
    const processChild = fork(filenameThis, ['--child', mode, f.filename], { execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const messages = [], waiters = new Set(); let ended = false;
    const handle = { child: processChild, messages, exited: new Promise(resolveExit => processChild.once('close', () => { ended = true; resolveExit(); for (const run of waiters) run(); })),
      wait(type) { return new Promise((resolveMessage, reject) => {
        const timeout = setTimeout(() => done(Error('Child barrier timed out')), 15_000);
        function done(error, value) { clearTimeout(timeout); waiters.delete(check); if (error) reject(error); else resolveMessage(value); }
        function check() { const value = messages.find(m => m.type === type); if (value) done(undefined, value); else if (ended) done(Error('Child exited before barrier')); }
        waiters.add(check); check();
      }); },
    };
    processChild.on('message', message => { messages.push(message); for (const run of [...waiters]) run(); });
    f.children.push(handle); return handle;
  }

  test('real DPAPI persists/reopens all credential fields without plaintext on disk', windows, async t => {
    const f = await fixture(t); await f.store.runExclusive(tx => tx.write(initial()));
    assert.deepEqual(await read(new SqliteCopilotAuthStorage(f.filename)), initial());
    for (const file of await readdir(f.directory)) {
      const contents = await readFile(join(f.directory, file));
      for (const secret of [ACCESS, REFRESH, 'storage-fixture']) assert.equal(contents.includes(Buffer.from(secret)), false);
    }
    const db = new DatabaseSync(f.filename); assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); db.close();
  });
  test('failed encryption and cancelled preparation do not half-write; escaped transaction cannot write', async t => {
    const vault = memoryVault(), f = await fixture(t, { vault }); await f.store.runExclusive(tx => tx.write(initial()));
    const badVault = { ...vault, async protect() { throw Error(ACCESS); } };
    await assert.rejects(new SqliteCopilotAuthStorage(f.filename, { vault: badVault }).runExclusive(tx => tx.write({ ...initial(), generation: 1 })), safeCode('STORAGE_ERROR'));
    const stop = new AbortController(), cancelling = { ...vault, async protect(value, scope) { const result = await vault.protect(value, scope); stop.abort(); return result; } };
    await assert.rejects(new SqliteCopilotAuthStorage(f.filename, { vault: cancelling }).runExclusive(tx => tx.write({ ...initial(), generation: 2 }, stop.signal)), safeCode('CANCELLED'));
    assert.equal((await read(f.store)).generation, 0);
    let escaped; await f.store.runExclusive(async tx => { escaped = tx; });
    await assert.rejects(escaped.write(initial()), safeCode('STORAGE_ERROR'));
    assert.equal((await read(f.store)).generation, 0);
  });
  test('storage rejects malformed identity and ChatGPT namespace without overwriting state', async t => {
    const f = await fixture(t, { vault: memoryVault() }); await f.store.runExclusive(tx => tx.write(initial()));
    const wrong = initial(); wrong.accounts[0].githubId = '43';
    await assert.rejects(f.store.runExclusive(tx => tx.write(wrong)), safeCode('STORAGE_ERROR'));
    await assert.rejects(f.store.runExclusive(tx => tx.write({ version: 1, hostId: 'chatgpt', registrations: [] })), safeCode('STORAGE_ERROR'));
    assert.deepEqual(await read(f.store), initial());
  });
  test('cross-process refresh is exclusive over HTTP and replacement commit', windows, async t => {
    const f = await fixture(t); await f.store.runExclusive(tx => tx.write(initial()));
    const a = child(f, 'refresh'), b = child(f, 'refresh');
    await Promise.all([a.wait('done'), b.wait('done')]); await Promise.all([a.exited, b.exited]);
    assert.equal([...a.messages, ...b.messages].filter(m => m.type === 'refresh').length, 1);
    const state = await read(f.store); assert.equal(state.accounts[0].refreshPending, false); assert.equal(state.accounts[0].credentials.refreshToken, REFRESH + '-new');
  });
  test('kill after durable refreshPending releases OS mutex; reopened service never replays unknown token', windows, async t => {
    const f = await fixture(t); await f.store.runExclusive(tx => tx.write(initial()));
    const holder = child(f, 'hold'); await holder.wait('locked');
    const blocked = new SqliteCopilotAuthStorage(f.filename, { lockTimeoutMs: 50 });
    await assert.rejects(read(blocked), safeCode('STORAGE_ERROR'));
    holder.child.kill('SIGKILL'); await holder.exited;
    const reader = child(f, 'read'); assert.equal((await reader.wait('read')).pending, true); await reader.exited;
    let http = 0; const auth = new CopilotOAuthService({ clientId: CLIENT, storage: f.store, fetch: async () => { http++; throw Error('unexpected'); } });
    await assert.rejects(auth.useAccessToken(accountId, async () => 'wrong'), safeCode('SIGN_IN_REQUIRED')); assert.equal(http, 0);
  });
  test('real DPAPI cipher is bound to the Copilot namespace/path, with no plaintext fallback', windows, async t => {
    const f = await fixture(t); await f.store.runExclusive(tx => tx.write(initial()));
    const db = new DatabaseSync(f.filename), ciphertext = db.prepare('SELECT ciphertext FROM credential_state').get().ciphertext; db.close();
    await assert.rejects(new WindowsDpapiVault().unprotect(ciphertext, 'chatgpt-auth-state:v1:wrong'), error => error.code === 'VAULT_UNPROTECT_FAILED');
    assert.throws(() => new SqliteCopilotAuthStorage(':memory:'), safeCode('STORAGE_ERROR'));
  });
}
