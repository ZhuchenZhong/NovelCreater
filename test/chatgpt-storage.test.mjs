import assert from 'node:assert/strict';
import test from 'node:test';
import { fork } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { WindowsDpapiVault } from '../dist/app/secret-vault.js';
import { SqliteChatGptAuthStorage } from '../dist/auth/chatgpt-storage.js';
import { ChatGptOAuthService } from '../dist/auth/chatgpt-oauth.js';

const testRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '.test-runs');
const childModule = fileURLToPath(new URL('./helpers/chatgpt-storage-process.mjs', import.meta.url));
const windows = { skip: process.platform !== 'win32' };
const canaries = ['synthetic-oauth-access-unique-canary', 'synthetic-oauth-refresh-unique-canary',
  'synthetic-oauth-id-unique-canary', 'oauth-storage-reader@example.invalid'];
function authState() {
  return { version: 1, hostId: 'urn:uuid:storage-offline-fixture', registrations: [{
    clientId: 'oaiapp_storage_fixture', subject: 'subject-storage-fixture',
    email: canaries[3], name: '中文存储 🗝️', refreshPending: false,
    credentials: { accessToken: canaries[0], refreshToken: canaries[1], idToken: canaries[2],
      nonce: 'fixture-nonce', expiresAt: 1, scopes: ['openid', 'offline_access', 'chatgpt.tokens.use.direct'] },
  }] };
}
const errorCode = expected => error => error.code === expected && !canaries.some(value => error.message.includes(value));
const pause = ms => new Promise(resolvePause => setTimeout(resolvePause, ms));

async function fixture(t, options = {}) {
  await mkdir(testRoot, { recursive: true });
  const directory = await mkdtemp(join(testRoot, 'chatgpt-storage-'));
  const filename = join(directory, 'credentials.sqlite');
  const children = [];
  const store = new SqliteChatGptAuthStorage(filename, options);
  t.after(async () => {
    for (const handle of children) {
      if (handle.child.exitCode === null && handle.child.signalCode === null) handle.child.kill('SIGKILL');
      await handle.exited;
    }
    const inside = relative(testRoot, resolve(directory));
    assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, filename, store, children };
}
async function initialize(context) { await context.store.runExclusive(async transaction => { await transaction.write(authState()); }); }
async function read(store) { return store.runExclusive(transaction => transaction.read()); }

function startChild(context, mode, timeout = 3000) {
  const child = fork(childModule, [mode, context.filename, String(timeout)], {
    execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
  });
  const messages = [];
  const waiters = new Set();
  let ended = false;
  const handle = {
    child, messages,
    exited: new Promise(resolveExit => child.once('close', () => {
      ended = true; resolveExit(); for (const wake of waiters) wake();
    })),
    wait(type) {
      return new Promise((resolveMessage, reject) => {
        const timer = setTimeout(() => finish(Error(`Child barrier timed out: ${type}`)), 8000);
        function finish(error, message) {
          clearTimeout(timer); waiters.delete(check);
          if (error) reject(error); else resolveMessage(message);
        }
        function check() {
          const message = messages.find(item => item.type === type);
          if (message) finish(undefined, message);
          else if (ended) finish(Error(`Child closed before ${type}`));
        }
        waiters.add(check); check();
      });
    },
  };
  child.on('message', message => { messages.push(message); for (const wake of [...waiters]) wake(); });
  child.on('error', () => { messages.push({ type: 'failed', code: 'CHILD_START_FAILED' }); for (const wake of [...waiters]) wake(); });
  context.children.push(handle);
  return handle;
}

test('constructor is side-effect free and requires an explicit local absolute filename', async t => {
  const f = await fixture(t);
  assert.equal(existsSync(f.filename), false);
  for (const filename of [':memory:', 'relative.sqlite', '\\\\server\\share\\credentials.sqlite', '\ud800']) {
    assert.throws(() => new SqliteChatGptAuthStorage(filename), errorCode('STORAGE_INVALID_INPUT'));
  }
});

test('real DPAPI encrypted SQLite roundtrip is isolated and contains no plaintext token or account canaries', windows, async t => {
  const f = await fixture(t);
  assert.equal(await read(f.store), undefined);
  await initialize(f);
  const first = await read(f.store);
  assert.deepEqual(first, authState());
  first.registrations[0].credentials.accessToken = 'caller-mutation';
  const reopened = new SqliteChatGptAuthStorage(f.filename);
  assert.deepEqual(await read(reopened), authState());
  for (const name of await readdir(f.directory)) {
    const bytes = await readFile(join(f.directory, name));
    for (const canary of canaries) assert.equal(bytes.includes(Buffer.from(canary)), false, `${name} must hold ciphertext only`);
  }
  const db = new DatabaseSync(f.filename, { readOnly: true });
  try {
    const row = db.prepare('SELECT ciphertext FROM credential_state WHERE singleton=1').get();
    assert.match(row.ciphertext, /^dpapi-current-user-v1:/u);
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { db.close(); }
});

test('write snapshots its input before async encryption; callback failure preserves acknowledged commits and releases mutex', windows, async t => {
  const f = await fixture(t);
  await assert.rejects(f.store.runExclusive(async transaction => {
    const value = authState();
    const saving = transaction.write(value);
    value.hostId = 'mutated-after-write-invocation';
    await saving;
    throw Error(canaries[0]);
  }), errorCode('STORAGE_FAILED'));
  assert.deepEqual(await read(new SqliteChatGptAuthStorage(f.filename)), authState());
});

test('protect failure is sanitized, preserves old state and releases mutex', windows, async t => {
  const base = new WindowsDpapiVault();
  let failProtect = false;
  const f = await fixture(t, { vault: {
    protect: async (value, scope) => { if (failProtect) throw Error(canaries[0]); return base.protect(value, scope); },
    unprotect: (...args) => base.unprotect(...args),
  } });
  await initialize(f); failProtect = true;
  await assert.rejects(f.store.runExclusive(async transaction => {
    const changed = authState(); changed.hostId = 'different'; await transaction.write(changed);
  }), errorCode('STORAGE_FAILED'));
  assert.deepEqual(await read(new SqliteChatGptAuthStorage(f.filename)), authState());
});

test('SQLite commit failure preserves the prior encrypted record', windows, async t => {
  const base = new WindowsDpapiVault();
  let blocker;
  let blockWrite = false;
  let f;
  f = await fixture(t, { vault: {
    protect: async (value, scope) => {
      const encrypted = await base.protect(value, scope);
      if (blockWrite) { blocker = new DatabaseSync(f.filename); blocker.exec('BEGIN IMMEDIATE'); }
      return encrypted;
    },
    unprotect: (...args) => base.unprotect(...args),
  } });
  await initialize(f); blockWrite = true;
  try {
    await assert.rejects(f.store.runExclusive(transaction => {
      const changed = authState(); changed.hostId = 'different'; return transaction.write(changed);
    }), errorCode('STORAGE_FAILED'));
  } finally { blocker?.exec('ROLLBACK'); blocker?.close(); }
  assert.deepEqual(await read(new SqliteChatGptAuthStorage(f.filename)), authState());
});

test('cancellation during real DPAPI preparation prevents atomic replacement', windows, async t => {
  const base = new WindowsDpapiVault();
  let hold = false; let entered; let release;
  const preparing = new Promise(resolvePrepare => { entered = resolvePrepare; });
  const f = await fixture(t, { vault: {
    protect: async (value, scope) => {
      const encrypted = await base.protect(value, scope);
      if (hold) { entered(); await new Promise(resolveRelease => { release = resolveRelease; }); }
      return encrypted;
    }, unprotect: (...args) => base.unprotect(...args),
  } });
  await initialize(f); hold = true;
  const controller = new AbortController();
  const changed = authState(); changed.hostId = 'cancelled-replacement';
  const saving = f.store.runExclusive(transaction => transaction.write(changed, controller.signal));
  await preparing; controller.abort(); release();
  await assert.rejects(saving, errorCode('CANCELLED'));
  assert.deepEqual(await read(new SqliteChatGptAuthStorage(f.filename)), authState());
});

test('cancellation after a completed commit does not misreport or undo it', windows, async t => {
  const f = await fixture(t); const controller = new AbortController();
  await f.store.runExclusive(async transaction => {
    await transaction.write(authState(), controller.signal); controller.abort();
  });
  assert.deepEqual(await read(f.store), authState());
});

test('escaped and unawaited transaction operations cannot write after the callback returns', windows, async t => {
  const base = new WindowsDpapiVault(); let release; let entered; let hold = false;
  const preparing = new Promise(resolvePrepare => { entered = resolvePrepare; });
  const f = await fixture(t, { vault: {
    protect: async (value, scope) => {
      const encrypted = await base.protect(value, scope);
      if (hold) { entered(); await new Promise(resolveRelease => { release = resolveRelease; }); }
      return encrypted;
    }, unprotect: (...args) => base.unprotect(...args),
  } });
  await initialize(f); hold = true;
  let escaped; let late;
  const operation = f.store.runExclusive(async transaction => {
    escaped = transaction;
    const changed = authState(); changed.hostId = 'late-replacement';
    late = transaction.write(changed);
    await preparing;
    return 'callback-finished';
  });
  await preparing; await pause(10); release();
  assert.equal(await operation, 'callback-finished');
  await assert.rejects(late, errorCode('TRANSACTION_CLOSED'));
  await assert.rejects(escaped.read(), errorCode('TRANSACTION_CLOSED'));
  await assert.rejects(escaped.write(authState()), errorCode('TRANSACTION_CLOSED'));
  assert.deepEqual(await read(new SqliteChatGptAuthStorage(f.filename)), authState());
});

test('two real processes cannot enter one credential operation concurrently', windows, async t => {
  const f = await fixture(t); await initialize(f);
  const holder = startChild(f, 'hold'); await holder.wait('acquired');
  const waiter = startChild(f, 'read'); await waiter.wait('waiting');
  await pause(150);
  assert.equal(waiter.messages.some(message => message.type === 'acquired'), false);
  holder.child.send({ type: 'release' }); await holder.wait('done');
  assert.equal((await waiter.wait('acquired')).pending, true);
  await waiter.wait('done');
});

test('wait timeout does not steal a live process lock or affect the novel database', windows, async t => {
  const f = await fixture(t); await initialize(f);
  const holder = startChild(f, 'hold'); await holder.wait('acquired');
  const waiter = startChild(f, 'read', 100); await waiter.wait('waiting');
  assert.deepEqual(await waiter.wait('failed'), { type: 'failed', code: 'STORAGE_BUSY' });
  assert.equal(waiter.messages.some(message => message.type === 'acquired'), false);
  const novel = new DatabaseSync(join(f.directory, 'novel.sqlite'));
  try { novel.exec('BEGIN IMMEDIATE; CREATE TABLE test(value TEXT); INSERT INTO test VALUES (\'independent\'); COMMIT;'); }
  finally { novel.close(); }
  holder.child.send({ type: 'release' }); await holder.wait('done');
  assert.equal((await read(f.store)).registrations[0].refreshPending, true);
});

test('killing the holder releases the OS lock and preserves the committed refresh marker', windows, async t => {
  const f = await fixture(t); await initialize(f);
  const holder = startChild(f, 'hold'); await holder.wait('acquired');
  holder.child.kill('SIGKILL'); await holder.exited;
  const waiter = startChild(f, 'read');
  assert.equal((await waiter.wait('acquired')).pending, true); await waiter.wait('done');
  let requests = 0;
  const service = new ChatGptOAuthService({ storage: f.store, fetch: async () => { requests++; throw Error('must not use old refresh token'); } });
  await assert.rejects(service.refresh('oaiapp_storage_fixture'), errorCode('SIGN_IN_REQUIRED'));
  assert.equal(requests, 0);
});

test('a foreign database is rejected without modifying its schema or data', async t => {
  const f = await fixture(t);
  const foreign = new DatabaseSync(f.filename);
  foreign.exec('CREATE TABLE unrelated(value TEXT); INSERT INTO unrelated VALUES (\'keep-me\');'); foreign.close();
  const before = await readFile(f.filename);
  await assert.rejects(read(f.store), errorCode('STORAGE_FORMAT'));
  assert.deepEqual(await readFile(f.filename), before);
});

test('fresh database initialization is serialized across six real processes', windows, async t => {
  const f = await fixture(t);
  const workers = Array.from({ length: 6 }, () => startChild(f, 'initialize', 8000));
  await Promise.all(workers.map(worker => worker.wait('done')));
  assert.deepEqual(await read(f.store), { version: 1, hostId: 'urn:uuid:parallel-initialize-fixture', registrations: [] });
});

test('opening the mutex waits through a concurrent initializer exclusive commit lock', async t => {
  const f = await fixture(t, { lockTimeoutMs: 1000 });
  const initializer = new DatabaseSync(`${f.filename}.lock.sqlite`);
  initializer.exec('BEGIN EXCLUSIVE');
  const release = setTimeout(() => { initializer.exec('ROLLBACK'); initializer.close(); }, 75);
  try { assert.equal(await read(f.store), undefined); }
  finally {
    clearTimeout(release);
    if (initializer.isOpen) { if (initializer.isTransaction) initializer.exec('ROLLBACK'); initializer.close(); }
  }
});
