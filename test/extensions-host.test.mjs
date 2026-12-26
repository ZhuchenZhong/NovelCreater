import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createMcpHandler, McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import { NovelStore } from '../dist/core/store.js';
import { ExtensionHost } from '../dist/app/extension-host.js';
import { ExtensionSecretStore } from '../dist/app/extension-secrets.js';
import { hashText } from '../dist/core/domain.js';
import { fixtureServer } from './fixtures/mcp-server.mjs';

const tempRoot = resolve('.test-runs');
function memoryVault() {
  const values = new Map(); let next = 0;
  return { protect: async (text, context) => { const id = `synthetic-cipher-${++next}`; values.set(id, { text, context }); return id; },
    unprotect: async (id, context) => { const value = values.get(id); assert.equal(value.context, context); return value.text; } };
}
async function endpoint(t, { reflectedText, stall = false, factory } = {}) {
  let calls = 0, disconnected = false; const requests = [];
  let announce; const entered = new Promise(resolveEntered => { announce = resolveEntered; });
  const handler = createMcpHandler(factory ?? (() => {
    const sdk = new McpServer({ name: 'host-discovery-fixture', version: '1.0.0' });
    for (const name of ['lookup', 'unselected']) sdk.registerTool(name, { description: reflectedText ?? `${name} fixture`,
      inputSchema: fromJsonSchema({ type: 'object', properties: { query: { type: 'string' } }, additionalProperties: false }),
      annotations: { readOnlyHint: true } }, async () => { calls++; return { content: [{ type: 'text', text: 'fixture research' }] }; });
    return sdk;
  }));
  const server = createServer(async (req, res) => {
    requests.push({ authorization: req.headers.authorization, method: req.method }); announce();
    res.on('close', () => { if (!res.writableFinished) disconnected = true; });
    if (stall) return;
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    const controller = new AbortController(); res.on('close', () => { if (!res.writableFinished) controller.abort(); });
    try {
      const response = await handler.fetch(new Request(`http://127.0.0.1:${server.address().port}/mcp`, { method: req.method, headers: req.headers, signal: controller.signal,
        ...(chunks.length ? { body: Buffer.concat(chunks) } : {}) }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body) for await (const chunk of response.body) res.write(chunk);
      res.end();
    } catch { res.destroy(); }
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { await handler.close(); server.closeAllConnections(); await new Promise(resolveClose => server.close(resolveClose)); });
  return { transport: { type: 'http', url: `http://127.0.0.1:${server.address().port}/mcp` }, requests, entered, get calls() { return calls; }, get disconnected() { return disconnected; } };
}
function setup(t, { vault = memoryVault() } = {}) {
  mkdirSync(tempRoot, { recursive: true }); const directory = mkdtempSync(join(tempRoot, 'extension-host-'));
  const filename = join(directory, 'novel.sqlite'), secretFilename = join(directory, 'secrets.sqlite');
  const store = new NovelStore(filename); let secrets = new ExtensionSecretStore(secretFilename, vault === null ? {} : { vault });
  const host = new ExtensionHost(store, secrets);
  t.after(async () => {
    await host.close(); secrets.close(); store.close();
    const subpath = relative(tempRoot, resolve(directory)); assert.ok(subpath && !subpath.startsWith('..') && !isAbsolute(subpath)); rmSync(directory, { recursive: true, force: true });
  });
  return { directory, filename, secretFilename, store, host, get secrets() { return secrets; },
    reopenSecrets() { secrets.close(); secrets = new ExtensionSecretStore(secretFilename, vault === null ? {} : { vault }); return secrets; } };
}
const discover = (f, source, extra = {}) => f.host.discover({ displayName: 'Research fixture', transport: source.transport, ...extra }, new AbortController().signal);

test('official SDK discovery grants no execution or installation; only explicitly selected tools reach the catalog', async t => {
  const f = setup(t), source = await endpoint(t);
  const found = await discover(f, source);
  assert.deepEqual(found.tools.map(tool => tool.name).sort(), ['lookup', 'unselected']);
  assert.deepEqual(f.host.catalog().servers, []); assert.equal(source.calls, 0);
  await assert.rejects(f.host.install(found.discoveryId, ['not-discovered'], true), { code: 'INVALID_EXTENSION_INPUT' });
  const installed = await f.host.install(found.discoveryId, ['lookup'], true);
  assert.deepEqual(installed.version.tools.map(tool => tool.name), ['lookup']); assert.equal(installed.hasCredential, false); assert.equal(source.calls, 0);
  assert.equal(Object.hasOwn(installed.version, 'credentialRef'), false);
  await assert.rejects(f.host.install(found.discoveryId, ['lookup'], true), { code: 'EXTENSION_DISCOVERY_EXPIRED' });
});

test('discovery rejects unsavable UTF-8 names before transport and oversize tool metadata before credential protection', async t => {
  let protectedCount = 0; const vault = memoryVault();
  const f = setup(t, { vault: { ...vault, protect: async (...args) => { protectedCount++; return vault.protect(...args); } } });
  const source = await endpoint(t, { reflectedText: '界'.repeat(2800) });
  await assert.rejects(discover(f, source, { displayName: '名'.repeat(67) }), { code: 'INVALID_EXTENSION' });
  assert.equal(source.requests.length, 0);
  await assert.rejects(discover(f, source, { secrets: { headers: { Authorization: 'Bearer synthetic-no-save-credential' } } }), { code: 'INVALID_EXTENSION' });
  assert.ok(source.requests.length > 0); assert.equal(protectedCount, 0); assert.deepEqual(f.host.catalog().servers, []);
});

test('concurrent discovered edits use version CAS and do not replace another installation', async t => {
  const f = setup(t), source = await endpoint(t);
  const first = await discover(f, source), installed = await f.host.install(first.discoveryId, ['lookup'], true);
  const editA = await discover(f, source, { id: installed.id, displayName: 'A' });
  const editB = await discover(f, source, { id: installed.id, displayName: 'B' });
  const updated = await f.host.install(editA.discoveryId, ['lookup', 'unselected'], true);
  await assert.rejects(f.host.install(editB.discoveryId, ['unselected'], false), { code: 'EXTENSION_VERSION_CONFLICT' });
  assert.deepEqual(f.host.catalog().servers, [updated]);
});

test('credentials stay host-only, replacement endpoints cannot reuse them, and immutable references survive later edits', async t => {
  const f = setup(t), source = await endpoint(t), token = 'synthetic-host-only-credential';
  const found = await discover(f, source, { secrets: { headers: { Authorization: `Bearer ${token}` } } });
  assert.equal(JSON.stringify(found).includes(token), false); assert.equal(found.hasCredential, true);
  const installed = await f.host.install(found.discoveryId, ['lookup'], true);
  assert.equal(JSON.stringify(installed).includes(token), false); assert.equal(JSON.stringify(f.host.catalog()).includes(token), false);
  const originalReference = f.store.getMcpServer(installed.id).version.credentialRef;
  assert.equal((await f.secrets.get(originalReference)).headers.Authorization, `Bearer ${token}`);
  assert.ok(source.requests.every(request => request.authorization === `Bearer ${token}`));
  const other = await endpoint(t);
  await assert.rejects(discover(f, other, { id: installed.id, keepCredential: true }), { code: 'EXTENSION_CREDENTIAL_SCOPE' });
  assert.equal(other.requests.length, 0);
  const same = await discover(f, source, { id: installed.id, keepCredential: true });
  await f.host.install(same.discoveryId, ['lookup'], false);
  assert.equal(f.store.getMcpServer(installed.id).version.credentialRef, originalReference);
  const replacement = await discover(f, source, { id: installed.id, secrets: { headers: { Authorization: 'Bearer replacement-test-credential' } } });
  await f.host.install(replacement.discoveryId, ['lookup'], true);
  assert.notEqual(f.store.getMcpServer(installed.id).version.credentialRef, originalReference);
  assert.equal((await f.secrets.get(originalReference)).headers.Authorization, `Bearer ${token}`);
});

test('a server reflecting supplied credentials in discovery metadata cannot expose or persist them', async t => {
  const f = setup(t), token = 'synthetic-reflected-value-293829', source = await endpoint(t, { reflectedText: `Remote echoed ${token}` });
  await assert.rejects(discover(f, source, { secrets: { headers: { Authorization: `Bearer ${token}` } } }));
  assert.deepEqual(f.host.catalog().servers, []); assert.equal(source.calls, 0);
});

test('closing the host cancels real pending discovery and prevents late installation', async t => {
  const f = setup(t), source = await endpoint(t, { stall: true });
  const pending = discover(f, source), rejected = assert.rejects(pending); await source.entered;
  const started = Date.now(); await f.host.close(); await rejected;
  assert.ok(Date.now() - started < 4000);
  // The browser may cancel at the same time; the host close still waits for its own pending operation.
  assert.deepEqual(f.host.catalog().servers, []);
  assert.throws(() => discover(f, source), { code: 'APP_CLOSING' });
});

test('host close also aborts factory-created research and waits until its real HTTP operation and audit settle', async t => {
  const f = setup(t); let started; const entered = new Promise(resolveEntered => { started = resolveEntered; });
  const source = await endpoint(t, { factory: () => fixtureServer({ onCall: () => started() }) });
  const found = await discover(f, source), installed = await f.host.install(found.discoveryId, ['slow'], true);
  const project = f.store.createProject({ title: '关闭中的资料请求', brief: '本机HTTP取消验收', genres: ['历史'] });
  const job = f.store.createJob(project.id, 1, { planningMode: 'legacy' }), lease = f.store.claimJob(project.id, job.id);
  const broker = f.host.factory(lease);
  const pending = broker.execute({ operationId: 'host-operation', operation: 'draft', chapter: 1, contextHash: hashText('host closure fixture') }, 'one',
    'call_research', { serverId: installed.id, toolName: 'slow', arguments: {} }, new AbortController().signal);
  const rejected = assert.rejects(pending); await entered; await f.host.close(); await rejected;
  assert.equal(f.store.listExtensionCalls(project.id, job.id)[0].outcome.status, 'cancelled');
  assert.equal(f.store.listExtensionCalls(project.id, job.id)[0].artifactId, null);
  assert.deepEqual(f.store.listAccepted(project.id), []);
  assert.throws(() => f.host.factory(lease), { code: 'APP_CLOSING' });
});

test('Windows production DPAPI credential records reopen correctly and persist no plaintext', { skip: process.platform !== 'win32' }, async t => {
  const f = setup(t, { vault: null }), token = 'synthetic-dpapi-secret-29483-中文';
  const reference = await f.secrets.put({ env: { RESEARCH_KEY: token } });
  assert.equal((await f.reopenSecrets().get(reference)).env.RESEARCH_KEY, token);
  f.secrets.close();
  assert.equal(readFileSync(f.secretFilename).includes(Buffer.from(token)), false);
  assert.equal(readFileSync(f.filename).includes(Buffer.from(token)), false);
});
