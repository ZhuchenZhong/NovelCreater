import test from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ImageConnectionStore, validateImageConnectionProfile } from '../dist/app/image-connection-store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { WindowsDpapiVault } from '../dist/app/secret-vault.js';
import { inspectLocalData } from '../dist/app/local-data.js';

const root = resolve('.test-runs');
const secret = 'synthetic-image-provider-secret';
const caps = () => ({ operations: ['generate', 'reference-edit'], parameters: { n: { type: 'range', min: 1, max: 1 }, input_references: { type: 'range', min: 0, max: 2 }, quality: { type: 'enum', values: ['low', 'high'] } }, supportsStreaming: false });
const custom = extra => ({ displayName: '插图模型', baseUrl: 'https://images.example.invalid/v1/', modelId: 'paint-model', capabilities: caps(), apiKey: secret, ...extra });
const endpoint = extra => ({ version: 'image-endpoint-v1', protocol: 'openrouter-images', modelId: 'maker/paint', source: 'openrouter-image-endpoints', fetchedAt: 10, providerTag: 'maker', providerName: 'Maker', ...caps(), pricing: [{ billable: 'output_image', unit: 'image', costUsd: '0.04', rawCostUsd: '0.040' }], ...extra });
function vault() {
  const key = randomBytes(32), counts = { encrypt: 0, decrypt: 0 };
  return { counts,
    async protect(value, scope) { counts.encrypt++; const nonce = randomBytes(12), c = createCipheriv('aes-256-gcm', key, nonce); c.setAAD(Buffer.from(scope)); const bytes = Buffer.concat([c.update(value), c.final()]); return Buffer.concat([nonce, c.getAuthTag(), bytes]).toString('base64'); },
    async unprotect(value, scope) { counts.decrypt++; const bytes = Buffer.from(value, 'base64'), c = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)); c.setAAD(Buffer.from(scope)); c.setAuthTag(bytes.subarray(12, 28)); return Buffer.concat([c.update(bytes.subarray(28)), c.final()]).toString(); },
  };
}
function fixture(t, options = {}) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'image-connections-')), filename = join(dir, 'image-connections.sqlite'), stores = [];
  const auth = options.vault ?? vault();
  const open = () => { const store = new ImageConnectionStore(filename, { ...options, vault: auth }); stores.push(store); return store; };
  t.after(() => { for (const s of stores) s.close(); const p = relative(root, dir); assert.ok(p && !isAbsolute(p) && !p.startsWith('..')); rmSync(dir, { recursive: true, force: true }); });
  return { dir, filename, auth, open, store: open() };
}
const guard = value => { const text = JSON.stringify(value); assert.ok(!text.includes(secret)); assert.ok(!text.includes('encrypted_secret')); };
function deferred() { let resolve; const promise = new Promise(r => { resolve = r; }); return { promise, resolve }; }

test('image connections persist independently, remain encrypted and participate in local preflight', async t => {
  const f = fixture(t), saved = await f.store.upsertCustom(custom()); guard(saved);
  assert.equal(saved.profile.baseUrl, 'https://images.example.invalid/v1'); assert.equal(saved.profile.endpoint.source, 'custom-declared');
  assert.deepEqual(saved.profile.endpoint.pricing, []); assert.equal(f.auth.counts.decrypt, 0);
  saved.profile.endpoint.parameters.quality.values.push('injected'); assert.equal(f.store.get(saved.id).profile.endpoint.parameters.quality.values.length, 2);
  f.store.close(); const reopened = f.open(); assert.equal((await reopened.getResolved(saved.id, 1)).apiKey, secret);
  const records = inspectLocalData(f.dir); assert.deepEqual(records, [{ filename: 'image-connections.sqlite', version: 1, expectedVersion: 1, initialized: true }]);
  const inspected = new DatabaseSync(f.filename); try { assert.equal(inspected.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); assert.ok(!JSON.stringify(inspected.prepare('SELECT * FROM image_connections').get()).includes(secret)); } finally { inspected.close(); }
  for (const name of readdirSync(f.dir)) assert.equal(readFileSync(join(f.dir, name)).includes(Buffer.from(secret)), false);
  const writing = new ConnectionStore(join(f.dir, 'connections.sqlite'), { vault: f.auth }); try { assert.deepEqual(writing.list(), []); } finally { writing.close(); }
});

test('real Windows DPAPI roundtrip for image credentials binds the image connection scope', { skip: process.platform !== 'win32' }, async t => {
  const auth = new WindowsDpapiVault(), f = fixture(t, { vault: auth }), saved = await f.store.upsertCustom(custom());
  assert.equal(await f.store.credentialReader(saved.id, saved.revision)(), secret);
  const db = new DatabaseSync(f.filename); try { const cipher = db.prepare('SELECT encrypted_secret FROM image_connections').get().encrypted_secret; assert.ok(cipher.startsWith('dpapi-current-user-v1:')); await assert.rejects(auth.unprotect(cipher, `connection:${saved.id}`)); } finally { db.close(); }
});

test('credential reader is lazy and refuses stale revisions before or during decryption', async t => {
  const auth = vault(), gate = deferred(); let wait = false;
  const original = auth.unprotect; auth.unprotect = async (...args) => { const value = await original(...args); if (wait) await gate.promise; return value; };
  const f = fixture(t, { vault: auth }), saved = await f.store.upsertCustom(custom()), reader = f.store.credentialReader(saved.id, saved.revision);
  assert.equal(auth.counts.decrypt, 0); assert.equal(await reader(), secret);
  wait = true; const pending = reader(); await Promise.resolve();
  await f.store.upsertCustom(custom({ id: saved.id, apiKey: undefined, modelId: 'paint-two' })); gate.resolve();
  await assert.rejects(pending, { code: 'IMAGE_CONNECTION_CONFLICT' }); const count = auth.counts.decrypt;
  await assert.rejects(reader(), { code: 'IMAGE_CONNECTION_CONFLICT' }); assert.equal(auth.counts.decrypt, count);
});

test('custom destination/provider changes require explicit credentials and cannot inject catalog quotes', async t => {
  const f = fixture(t), saved = await f.store.upsertCustom(custom());
  await assert.rejects(f.store.upsertCustom(custom({ id: saved.id, apiKey: undefined, baseUrl: 'https://different.example.invalid/v1' })), { code: 'INVALID_IMAGE_CONNECTION' });
  await assert.rejects(f.store.upsertCustom(custom({ capabilities: { ...caps(), pricing: [{ billable: 'fake' }] } })), { code: 'INVALID_IMAGE_CONNECTION' });
  const revised = await f.store.upsertCustom(custom({ id: saved.id, baseUrl: 'https://different.example.invalid/v1', apiKey: 'synthetic-explicit-replacement' })); assert.equal(revised.revision, 2);
  await assert.rejects(f.store.upsertOpenRouter({ id: saved.id, modelId: 'maker/paint', providerTag: 'maker' }), { code: 'INVALID_IMAGE_CONNECTION' });
});

test('OpenRouter preset obtains endpoint capability and original price from the host client on every save', async t => {
  let requests = 0; const client = { async models(k) { assert.equal(k, secret); return { source: 'openrouter-images', fetchedAt: 9, models: [] }; }, async endpoints(k, model) { requests++; assert.equal(k, secret); assert.equal(model, 'maker/paint'); return { source: 'openrouter-image-endpoints', fetchedAt: 10, modelId: model, endpoints: [endpoint()] }; } };
  const f = fixture(t, { client }), saved = await f.store.upsertOpenRouter({ modelId: 'maker/paint', providerTag: 'maker', apiKey: secret });
  assert.equal(saved.profile.protocol, 'openrouter-images'); assert.equal(saved.profile.baseUrl, 'https://openrouter.ai/api/v1');
  assert.deepEqual(saved.profile.endpoint.pricing, endpoint().pricing); guard(saved);
  await f.store.upsertOpenRouter({ id: saved.id, modelId: 'maker/paint', providerTag: 'maker' }); assert.equal(requests, 2);
  await f.store.models({ connectionId: saved.id });
  await assert.rejects(f.store.upsertOpenRouter({ id: saved.id, modelId: 'maker/paint', providerTag: 'missing' }), { code: 'IMAGE_CONNECTION_ENDPOINT_UNAVAILABLE' });
  assert.equal(f.store.get(saved.id).revision, 2);
});

test('stale catalog and encryption completions cannot overwrite newer connection state', async t => {
  const query = deferred(); let delayed = false;
  const f = fixture(t, { client: { async models() { return { source: 'openrouter-images', fetchedAt: 1, models: [] }; }, async endpoints() { if (delayed) await query.promise; return { source: 'openrouter-image-endpoints', fetchedAt: 10, modelId: 'maker/paint', endpoints: [endpoint()] }; } } });
  const saved = await f.store.upsertOpenRouter({ modelId: 'maker/paint', providerTag: 'maker', apiKey: secret }); delayed = true;
  const pending = f.store.upsertOpenRouter({ id: saved.id, modelId: 'maker/paint', providerTag: 'maker' });
  await f.store.upsertCustom(custom({ id: saved.id })); query.resolve(); await assert.rejects(pending, { code: 'IMAGE_CONNECTION_CONFLICT' });
  assert.equal(f.store.get(saved.id).profile.protocol, 'openai-images');
  const gate = deferred(), began = deferred(), protect = f.auth.protect; let blocked = false;
  f.auth.protect = async (...args) => { const result = await protect(...args); if (blocked) { began.resolve(); await gate.promise; } return result; };
  blocked = true; const editing = f.store.upsertCustom(custom({ id: saved.id, displayName: 'late' })); await began.promise;
  f.store.delete(saved.id); gate.resolve(); await assert.rejects(editing, { code: 'IMAGE_CONNECTION_CONFLICT' }); assert.deepEqual(f.store.list(), []);
});

test('caller mutation during encryption cannot alter the accepted profile', async t => {
  const auth = vault(), gate = deferred(), began = deferred(), protect = auth.protect;
  auth.protect = async (...args) => { const value = await protect(...args); began.resolve(); await gate.promise; return value; };
  const f = fixture(t, { vault: auth }), input = custom(), pending = f.store.upsertCustom(input); await began.promise;
  input.baseUrl = 'https://injected.invalid/v1'; input.capabilities.parameters.quality.values.push('injected'); input.apiKey = 'injected'; gate.resolve();
  const saved = await pending; assert.equal(saved.profile.baseUrl, 'https://images.example.invalid/v1'); assert.deepEqual(saved.profile.endpoint.parameters.quality.values, ['low', 'high']); assert.equal(await f.store.credentialReader(saved.id, 1)(), secret);
});

test('invalid URLs and malformed settings fail without encryption or credential access', async t => {
  const f = fixture(t);
  for (const baseUrl of ['http://external.invalid/v1', 'https://a:b@example.invalid/v1', 'https://example.invalid/v1?key=secret', 'https://example.invalid/v1#x', 'file:///tmp', 'https://example.invalid/\\else']) await assert.rejects(f.store.upsertCustom(custom({ baseUrl })), { code: 'INVALID_IMAGE_CONNECTION' });
  await assert.rejects(f.store.upsertCustom(custom({ capabilities: { ...caps(), operations: ['invalid'] } })), { code: 'INVALID_IMAGE_CONNECTION' });
  assert.deepEqual(f.auth.counts, { encrypt: 0, decrypt: 0 }); assert.deepEqual(f.store.list(), []);
  assert.throws(() => validateImageConnectionProfile({ version: 'image-connection-v1', protocol: 'openrouter-images', baseUrl: 'https://untrusted.invalid', modelId: 'maker/paint', endpoint: endpoint() }), { code: 'INVALID_IMAGE_CONNECTION' });
});

test('cancelled save and vault failure preserve original connection and hide secret errors', async t => {
  const f = fixture(t), saved = await f.store.upsertCustom(custom()), ac = new AbortController(); ac.abort();
  await assert.rejects(f.store.upsertCustom(custom({ id: saved.id }), ac.signal), { code: 'IMAGE_CONNECTION_CANCELLED' });
  f.auth.protect = async () => { throw Error(secret); };
  await assert.rejects(f.store.upsertCustom(custom({ id: saved.id })), error => error.code === 'IMAGE_CONNECTION_SECRET_FAILED' && !error.message.includes(secret)); assert.equal(f.store.get(saved.id).revision, 1);
});

test('wrong database identity, newer schema, corrupt profile and deleted credentials are refused', async t => {
  const f = fixture(t), saved = await f.store.upsertCustom(custom()); const read = f.store.credentialReader(saved.id, 1);
  assert.equal(f.store.delete(saved.id), true); assert.equal(f.store.delete(saved.id), false); await assert.rejects(read(), { code: 'IMAGE_CONNECTION_NOT_FOUND' });
  const another = await f.store.upsertCustom(custom()); const db = new DatabaseSync(f.filename);
  try { db.prepare('UPDATE image_connections SET profile=? WHERE id=?').run('{}', another.id); assert.throws(() => f.store.list(), { code: 'IMAGE_CONNECTION_DATA_INVALID' }); } finally { db.close(); }
  f.store.close(); const alter = new DatabaseSync(f.filename); alter.exec('PRAGMA user_version=2'); alter.close(); assert.throws(() => f.open(), { code: 'IMAGE_CONNECTION_SCHEMA_TOO_NEW' });
  const alter2 = new DatabaseSync(f.filename); alter2.exec('PRAGMA user_version=1; PRAGMA application_id=0'); alter2.close(); assert.throws(() => f.open(), { code: 'IMAGE_CONNECTION_DATA_INVALID' });
});
