import assert from 'node:assert/strict';
import test from 'node:test';
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { WindowsDpapiVault } from '../dist/app/secret-vault.js';

const testRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '.test-runs');
const profile = { protocol: 'openai-responses', baseUrl: 'https://api.example.invalid/v1', modelId: 'test-model' };
const keyA = 'synthetic-only-connection-credential-A';
const keyB = 'synthetic-only-connection-credential-B';
const input = (overrides = {}) => ({ displayName: '本地测试连接', profile: { ...profile }, apiKey: keyA, ...overrides });

/** Test-only memory key; production has no fallback from DPAPI to this codec. */
function testVault() {
  const key = randomBytes(32);
  return {
    async protect(text, scope) {
      const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', key, iv);
      cipher.setAAD(Buffer.from(scope));
      const data = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64');
    },
    async unprotect(text, scope) {
      const data = Buffer.from(text, 'base64'), cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
      cipher.setAAD(Buffer.from(scope)); cipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8');
    },
  };
}

async function fixture(t, vault = testVault()) {
  await mkdir(testRoot, { recursive: true });
  const directory = await mkdtemp(join(testRoot, 'connections-'));
  const filename = join(directory, 'app.sqlite');
  const stores = new Set();
  const open = () => { const store = new ConnectionStore(filename, { vault }); stores.add(store); return store; };
  t.after(async () => {
    for (const store of stores) store.close();
    const inside = relative(testRoot, resolve(directory));
    assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, filename, open, store: open() };
}

function publicOnly(record) {
  assert.deepEqual(Object.keys(record).sort(), ['createdAt', 'displayName', 'hasCredential', 'id', 'profile', 'revision', 'updatedAt']);
  assert.equal(record.hasCredential, true);
  const serialized = JSON.stringify(record);
  for (const credential of [keyA, keyB]) assert.equal(serialized.includes(credential), false);
  assert.equal(serialized.includes('encrypted_secret'), false);
}

test('real Windows DPAPI roundtrip supports UTF8 JSON tokens, rejects wrong scope and damaged ciphertext', { skip: process.platform !== 'win32' }, async t => {
  const vault = new WindowsDpapiVault();
  const tokenJson = JSON.stringify({ accessToken: 'synthetic-only-token', refreshToken: 'synthetic-only-refresh', label: '中文 🗝️' });
  const spawn = childProcess.spawn;
  let launches = 0;
  t.mock.method(childProcess, 'spawn', (command, args, options) => {
    launches++;
    assert.equal(options.windowsHide, true);
    assert.deepEqual(options.stdio, ['pipe', 'pipe', 'ignore']);
    assert.ok(Object.keys(options.env).every(name => ['SystemRoot', 'WINDIR', 'TEMP', 'TMP'].includes(name)));
    assert.equal(args.some(value => value.includes(tokenJson) || value.includes('synthetic-only-token')), false);
    return spawn(command, args, options);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const encrypted = await vault.protect(tokenJson, 'dpapi-test-a');
  assert.ok(encrypted.startsWith('dpapi-current-user-v1:'));
  assert.equal(encrypted.includes(tokenJson), false);
  assert.equal(await vault.unprotect(encrypted, 'dpapi-test-a'), tokenJson);
  await assert.rejects(vault.unprotect(encrypted, 'dpapi-test-b'), { code: 'VAULT_UNPROTECT_FAILED' });
  const [prefix, encoded] = encrypted.split(':');
  const damaged = Buffer.from(encoded, 'base64'); damaged[damaged.length - 1] ^= 1;
  await assert.rejects(vault.unprotect(`${prefix}:${damaged.toString('base64')}`, 'dpapi-test-a'), { code: 'VAULT_UNPROTECT_FAILED' });
  assert.equal(launches, 4, 'This is a real four-process DPAPI check, with no in-memory crypto replacement');
});

test('real DPAPI connection persists, reopens, preserves the key on edit and never returns or stores plaintext publicly', { skip: process.platform !== 'win32' }, async t => {
  const f = await fixture(t, new WindowsDpapiVault());
  const created = await f.store.upsert(input());
  publicOnly(created);
  assert.deepEqual(f.store.list(), [created]);
  f.store.close();
  const reopened = f.open();
  const resolved = await reopened.getResolved(created.id);
  assert.equal(resolved.apiKey, keyA);
  assert.equal(resolved.profile.id, created.id);
  const updated = await reopened.upsert({ id: created.id, displayName: '修改后的连接', profile: { ...profile, modelId: 'changed-model' } });
  publicOnly(updated);
  assert.equal(updated.revision, created.revision + 1);
  assert.equal(updated.createdAt, created.createdAt);
  assert.equal((await reopened.getResolved(created.id)).apiKey, keyA);
  assert.equal(reopened.get(created.id).profile.modelId, 'changed-model');
  const inspected = new DatabaseSync(f.filename);
  try {
    const stored = inspected.prepare('SELECT profile,encrypted_secret FROM connections WHERE id=?').get(created.id);
    assert.ok(stored.encrypted_secret.startsWith('dpapi-current-user-v1:'));
    assert.equal(JSON.stringify(stored).includes(keyA), false);
    assert.equal(inspected.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  } finally { inspected.close(); }
  for (const filename of await readdir(f.directory)) {
    const data = await readFile(join(f.directory, filename));
    assert.equal(data.includes(Buffer.from(keyA)), false, `Plaintext must not occur in ${filename}`);
  }
  assert.equal(reopened.delete(created.id), true);
  assert.equal(reopened.delete(created.id), false);
  assert.deepEqual(reopened.list(), []);
  await assert.rejects(reopened.getResolved(created.id), { code: 'CONNECTION_NOT_FOUND' });
});

test('profile edits preserve ciphertext, replacing a key is explicit, and public snapshots are detached', async t => {
  const f = await fixture(t);
  const created = await f.store.upsert(input());
  const inspected = new DatabaseSync(f.filename);
  try {
    const stored = () => inspected.prepare('SELECT encrypted_secret FROM connections WHERE id=?').get(created.id).encrypted_secret;
    const before = stored();
    const edited = await f.store.upsert({ id: created.id, displayName: '改名', profile: { ...profile } });
    assert.equal(stored(), before);
    edited.profile.modelId = 'caller-mutation';
    assert.equal(f.store.get(created.id).profile.modelId, 'test-model');
    const replaced = await f.store.upsert(input({ id: created.id, apiKey: keyB }));
    assert.notEqual(stored(), before);
    publicOnly(replaced);
    assert.equal((await f.store.getResolved(created.id)).apiKey, keyB);
  } finally { inspected.close(); }
});

test('encryption and validation failure leave no new or partially changed connection, and errors contain no secret', async t => {
  const working = testVault();
  let failEncryption = false;
  const vault = { ...working, async protect(text, scope) {
    if (failEncryption) throw new Error(`Synthetic unsafe exception ${text}`);
    return working.protect(text, scope);
  } };
  const f = await fixture(t, vault);
  failEncryption = true;
  const safeFailure = error => error.code === 'CONNECTION_SECRET_FAILED' && !String(error).includes(keyA) && !String(error).includes(keyB);
  await assert.rejects(f.store.upsert(input()), safeFailure);
  assert.deepEqual(f.store.list(), []);
  failEncryption = false;
  const created = await f.store.upsert(input());
  failEncryption = true;
  await assert.rejects(f.store.upsert(input({ id: created.id, displayName: '不得留下的改名', apiKey: keyB })), safeFailure);
  assert.deepEqual(f.store.get(created.id), created);
  assert.equal((await f.store.getResolved(created.id)).apiKey, keyA);
  for (const invalid of [
    input({ apiKey: '' }), input({ apiKey: null }), input({ profile: { ...profile, id: created.id } }),
    input({ profile: { ...profile, baseUrl: 'http://external.example.invalid/v1' } }), input({ secret: keyA }),
  ]) await assert.rejects(f.store.upsert(invalid), { code: 'INVALID_CONNECTION' });
  assert.deepEqual(f.store.list(), [created]);
});

test('a delete or concurrent update during encryption cannot be silently resurrected or overwritten', async t => {
  const working = testVault();
  let started, resume;
  let pause = false;
  const vault = { ...working, async protect(text, scope) {
    if (pause) { started(); await new Promise(resolve => { resume = resolve; }); }
    return working.protect(text, scope);
  } };
  const f = await fixture(t, vault);
  const other = f.open();
  const first = await f.store.upsert(input());
  for (const mutation of ['edit', 'delete']) {
    const entered = new Promise(resolve => { started = resolve; });
    pause = true;
    const pending = f.store.upsert(input({ id: first.id, apiKey: keyB, displayName: '过期编辑' }));
    await entered;
    if (mutation === 'edit') await other.upsert({ id: first.id, displayName: '已完成的编辑', profile: { ...profile } });
    else other.delete(first.id);
    resume();
    await assert.rejects(pending, { code: 'CONNECTION_CONFLICT' });
    pause = false;
    if (mutation === 'edit') assert.equal(f.store.get(first.id).displayName, '已完成的编辑');
    else assert.deepEqual(f.store.list(), []);
  }
});

test('decryption failure remains sanitized and does not remove or expose the stored connection', async t => {
  const working = testVault();
  const f = await fixture(t, { ...working, async unprotect() { throw new Error(`Synthetic unsafe exception ${keyA}`); } });
  const created = await f.store.upsert(input());
  await assert.rejects(f.store.getResolved(created.id), error => error.code === 'CONNECTION_SECRET_FAILED' && !String(error).includes(keyA));
  assert.deepEqual(f.store.get(created.id), created);
  publicOnly(f.store.list()[0]);
});

test('the production vault explicitly rejects unsupported platforms without a plaintext fallback', async t => {
  // On Windows exercise the guard too. The DPAPI roundtrips above run on the real host.
  if (process.platform === 'win32') t.mock.property(process, 'platform', 'linux');
  const vault = new WindowsDpapiVault();
  await assert.rejects(vault.protect(keyA, 'test'), { code: 'VAULT_UNSUPPORTED' });
  await assert.rejects(vault.unprotect('unused', 'test'), { code: 'VAULT_UNSUPPORTED' });
});

test('trusted missing API connection recovery re-encrypts for the original ID and preserves source and revision evidence', async t => {
  const f = await fixture(t), source = await f.store.upsert(input()), targetId = randomUUID();
  await assert.rejects(f.store.upsert(input({ id: targetId })), { code: 'CONNECTION_NOT_FOUND' });
  let checked = 0;
  const restored = await f.store.restoreMissingFrom(source.id, targetId, source.revision, 42, () => {
    checked++; assert.throws(() => f.store.get(targetId), { code: 'CONNECTION_NOT_FOUND' });
  });
  assert.equal(checked, 1); publicOnly(restored);
  assert.equal(restored.id, targetId); assert.equal(restored.revision, 42);
  assert.deepEqual(restored.profile, { ...source.profile, id: targetId });
  assert.deepEqual(f.store.get(source.id), source);
  assert.equal((await f.store.getResolved(targetId)).apiKey, keyA, 'Ciphertext is valid under the target scope');
  const inspected = new DatabaseSync(f.filename);
  try {
    const encrypted = id => inspected.prepare('SELECT encrypted_secret FROM connections WHERE id=?').get(id).encrypted_secret;
    assert.notEqual(encrypted(source.id), encrypted(targetId));
  } finally { inspected.close(); }
  await assert.rejects(f.store.restoreMissingFrom(source.id, targetId, source.revision, 43), { code: 'CONNECTION_CONFLICT' });
  for (const [sourceId, id, version, next] of [
    [source.id, source.id, source.revision, 43], [source.id, `chatgpt-${randomUUID()}`, source.revision, 43],
    [source.id, randomUUID(), source.revision, source.revision], [source.id, randomUUID(), source.revision, Number.MAX_SAFE_INTEGER + 1],
  ]) await assert.rejects(f.store.restoreMissingFrom(sourceId, id, version, next), { code: 'INVALID_CONNECTION' });
  await assert.rejects(f.store.restoreMissingFrom(source.id, randomUUID(), source.revision + 1, 43), { code: 'CONNECTION_CONFLICT' });
  const rejectedId = randomUUID(), rejected = new Error('Task ownership changed');
  await assert.rejects(f.store.restoreMissingFrom(source.id, rejectedId, source.revision, 43, () => { throw rejected; }), error => error === rejected);
  assert.throws(() => f.store.get(rejectedId), { code: 'CONNECTION_NOT_FOUND' });
  await assert.rejects(f.store.restoreMissingFrom(source.id, rejectedId, source.revision, 43, async () => {}), { code: 'INVALID_CONNECTION' });
  assert.throws(() => f.store.get(rejectedId), { code: 'CONNECTION_NOT_FOUND' });
  assert.deepEqual(f.store.get(source.id), source);
});

test('trusted missing API connection recovery refuses source or target races across credential awaits', async t => {
  const working = testVault(); let gate, entered, release;
  const pause = async point => { if (gate === point) { gate = undefined; entered(); await new Promise(resolve => { release = resolve; }); } };
  const f = await fixture(t, {
    async protect(text, scope) { await pause('protect'); return working.protect(text, scope); },
    async unprotect(text, scope) { await pause('unprotect'); return working.unprotect(text, scope); },
  }), other = f.open();
  for (const [point, mutation] of [['unprotect', 'edit'], ['protect', 'edit'], ['protect', 'delete'], ['protect', 'target']]) {
    const source = await f.store.upsert(input()), targetId = randomUUID(); let checked = false;
    const ready = new Promise(resolve => { entered = resolve; }); gate = point;
    const pending = f.store.restoreMissingFrom(source.id, targetId, source.revision, 42, () => { checked = true; });
    await ready;
    let winner;
    if (mutation === 'edit') await other.upsert({ id: source.id, displayName: '已经修改', profile: { ...profile } });
    else if (mutation === 'delete') other.delete(source.id);
    else winner = await other.restoreMissingFrom(source.id, targetId, source.revision, 43);
    release(); await assert.rejects(pending, { code: 'CONNECTION_CONFLICT' });
    assert.equal(checked, false, 'Source and target are rechecked before the final host check');
    if (winner) assert.deepEqual(f.store.get(targetId), winner);
    else assert.throws(() => f.store.get(targetId), { code: 'CONNECTION_NOT_FOUND' });
  }
});
