import assert from 'node:assert/strict';
import test from 'node:test';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { startLocalWorkbench } from '../dist/app/local-workbench.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { ChatGptConnectionStore } from '../dist/app/chatgpt-connections.js';
import { CopilotConnectionStore } from '../dist/app/copilot-connections.js';
import { SqliteChatGptAuthStorage } from '../dist/auth/chatgpt-storage.js';
import { SqliteCopilotAuthStorage } from '../dist/auth/copilot-storage.js';
import { copilotAccountId } from '../dist/auth/copilot-types.js';
import { NovelStore } from '../dist/core/store.js';

// Mechanism fixtures only: no real credentials, external model calls or literary conclusions.
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const testRoot = join(root, '.test-runs');
const cli = join(root, 'dist', 'cli', 'serve.js');
const networkGuard = new URL('./helpers/local-workbench-network-guard.mjs', import.meta.url).href;
const projectInput = { title: '独立启动机制夹具', brief: '仅检查持久化与启动流程，不作文学结论。', genres: ['机制测试'] };
const clientId = 'own_local_workbench_fixture';
const registrationId = 'oaiapp_local_workbench_fixture';
const accountId = copilotAccountId(clientId, '42');
const secrets = ['synthetic-local-workbench-api-key', 'synthetic-local-workbench-chatgpt-access',
  'synthetic-local-workbench-chatgpt-refresh', 'synthetic-local-workbench-chatgpt-id',
  'synthetic-local-workbench-copilot-access', 'synthetic-local-workbench-copilot-refresh'];

function guardFetch(t) {
  const original = globalThis.fetch, outside = [];
  t.mock.method(globalThis, 'fetch', (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
      outside.push(url.origin); throw Error('Unexpected external request in offline lifecycle test');
    }
    return original(input, init);
  });
  return () => assert.deepEqual(outside, [], 'Production startup must not contact an external service');
}

async function fixture(t) {
  const assertOffline = guardFetch(t);
  await mkdir(testRoot, { recursive: true });
  const directory = await mkdtemp(join(testRoot, 'local-workbench-'));
  const dataDir = join(directory, '小说 数据'), hosts = [], children = [];
  const webRoots = [join(directory, '程序甲', 'web', 'dist'), join(directory, '程序乙', 'web', 'dist')];
  for (const [index, webRoot] of webRoots.entries()) {
    await mkdir(webRoot, { recursive: true });
    await writeFile(join(webRoot, 'index.html'), `<h1>release-${index + 1}-mechanism-fixture</h1>`);
  }
  const f = { directory, dataDir, webRoots, children,
    async start(options = {}) {
      const host = await startLocalWorkbench({ dataDir, webRoot: webRoots[0], port: 0, ...options });
      hosts.push(host); return host;
    },
  };
  t.after(async () => {
    try {
      for (const child of children) {
        if (child.process.exitCode === null && child.process.signalCode === null) child.process.kill('SIGKILL');
        await child.exited;
      }
      for (const host of hosts.reverse()) await host.close();
    } finally {
      const inside = relative(testRoot, resolve(directory));
      assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
      await rm(directory, { recursive: true, force: true });
      assertOffline();
    }
  });
  return f;
}

async function apiFor(url) {
  const response = await fetch(`${url}/api/session`);
  assert.equal(response.status, 200);
  const session = await response.json();
  assert.equal(session.capabilities.fixture, false, 'Use the production composition, never allowFixture');
  const api = async (path, method = 'GET', input) => {
    const result = await fetch(url + path, { method, headers: { 'X-Novel-Session': session.token,
      ...(input === undefined ? {} : { 'Content-Type': 'application/json' }) },
    ...(input === undefined ? {} : { body: JSON.stringify(input) }) });
    const value = await result.json();
    assert.ok(result.ok, `${method} ${path}: ${result.status} ${JSON.stringify(value)}`);
    for (const secret of secrets) assert.equal(JSON.stringify(value).includes(secret), false, 'HTTP must not disclose synthetic credentials');
    return value;
  };
  return { api, session };
}

function ledgerCount(dataDir) {
  const db = new DatabaseSync(join(dataDir, 'novels.sqlite'), { readOnly: true });
  try { return Number(db.prepare('SELECT count(*) AS count FROM model_requests').get().count); }
  finally { db.close(); }
}

async function dataFingerprint(dataDir) {
  const result = {};
  for (const name of (await readdir(dataDir)).sort()) {
    // The lifetime lease owns its own SQLite journal; compare every application file.
    if (name.startsWith('.novelcreater-instance.sqlite')) continue;
    result[name] = createHash('sha256').update(await readFile(join(dataDir, name))).digest('hex');
  }
  return result;
}

async function bindPort(t) {
  const server = createServer();
  await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolveListen); });
  const port = server.address().port;
  const close = () => new Promise((resolveClose, reject) => {
    if (!server.listening) return resolveClose();
    server.close(error => error ? reject(error) : resolveClose());
  });
  t.after(close);
  return { port, close };
}

function startCli(f, cwd, port) {
  // The child inherits OS necessities, not the developer's provider settings or NODE_OPTIONS.
  const env = {};
  for (const key of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP']) if (process.env[key]) env[key] = process.env[key];
  const child = fork(cli, ['--port', String(port), '--data-dir', f.dataDir], {
    cwd, env, execArgv: ['--import', networkGuard], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const messages = []; let output = '', settled = false;
  let resolveReady, rejectReady;
  const ready = new Promise((resolveMessage, reject) => { resolveReady = resolveMessage; rejectReady = reject; });
  const timeout = setTimeout(() => { if (!settled) { settled = true; rejectReady(Error('CLI readiness timed out')); } }, 10_000);
  // On Windows, parent-initiated IPC disconnect can leave ChildProcess 'close'
  // unreported even after normal process exit. Observe the actual process lifetime.
  const exited = new Promise(resolveExit => child.once('exit', (code, signal) => {
    clearTimeout(timeout);
    if (!settled) { settled = true; rejectReady(Error(`CLI exited before ready: ${code} ${signal}\n${output}`)); }
    resolveExit({ code, signal });
  }));
  child.on('error', error => { if (!settled) { settled = true; clearTimeout(timeout); rejectReady(error); } });
  child.on('message', message => {
    messages.push(message);
    if (message.type === 'novelcreater-ready' && !settled) { settled = true; clearTimeout(timeout); resolveReady(message); }
  });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => { output = (output + bytes.toString()).slice(-16_384); });
  const handle = { process: child, ready, exited, messages, async shutdown() {
    child.send({ type: 'novelcreater-shutdown' });
    let timer;
    try {
      const result = await Promise.race([exited, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('CLI shutdown timed out')), 10_000); })]);
      assert.deepEqual(result, { code: 0, signal: null }, output);
      assert.equal(messages.some(message => message.type === 'unexpected-network'), false);
    } finally { clearTimeout(timer); }
  } };
  f.children.push(handle); return handle;
}

test('production hosts use one stable data directory across two program resource roots without starting queued jobs', async t => {
  const f = await fixture(t); await mkdir(f.dataDir);
  const preferences = new ChatGptConnectionStore(join(f.dataDir, 'chatgpt-connections.sqlite'));
  const store = new NovelStore(join(f.dataDir, 'novels.sqlite'));
  let connection, project, job;
  try {
    connection = preferences.upsert({ displayName: '保存的订阅连接', registrationId, modelId: 'mechanism-only-model' });
    project = store.createProject(projectInput);
    job = store.createJob(project.id, 2, { inceptionMode: 'legacy', connectionId: connection.id, budget: { maxRequests: 3, unknownUsagePolicy: 'stop' } });
  } finally { preferences.close(); store.close(); }
  let created;
  for (const [index, webRoot] of f.webRoots.entries()) {
    const host = await f.start({ webRoot });
    assert.equal(host.dataDir, f.dataDir);
    assert.equal(await (await fetch(host.url)).text(), `<h1>release-${index + 1}-mechanism-fixture</h1>`);
    const { api } = await apiFor(host.url);
    assert.deepEqual((await api('/api/connections')).connections, [connection]);
    const detail = await api(`/api/projects/${project.id}`);
    assert.equal(detail.project.title, projectInput.title);
    assert.equal(detail.jobs.length, 1); assert.equal(detail.jobs[0].id, job.id);
    assert.equal(detail.jobs[0].status, 'queued'); assert.equal(detail.chapters.length, 0);
    if (index === 0) created = (await api('/api/projects', 'POST', { ...projectInput, title: '启动后新建并保留' })).project;
    else assert.equal((await api(`/api/projects/${created.id}`)).project.title, created.title);
    assert.equal(ledgerCount(f.dataDir), 0);
    await host.close();
  }
});

test('a second production host cannot use a live data directory even on another port and changes no application files', async t => {
  const f = await fixture(t), first = await f.start(), { api } = await apiFor(first.url);
  const project = (await api('/api/projects', 'POST', projectInput)).project;
  const spare = await bindPort(t); await spare.close();
  assert.notEqual(spare.port, Number(new URL(first.url).port));
  const before = await dataFingerprint(f.dataDir);
  await assert.rejects(f.start({ port: spare.port, webRoot: f.webRoots[1] }), { code: 'DATA_DIRECTORY_IN_USE' });
  assert.deepEqual(await dataFingerprint(f.dataDir), before);
  assert.equal((await api(`/api/projects/${project.id}`)).project.title, project.title);
  await first.close();
  const reopened = await f.start({ port: spare.port });
  assert.equal((await (await apiFor(reopened.url)).api('/api/projects')).projects.length, 1);
  assert.equal(ledgerCount(f.dataDir), 0);
});

test('production hosts with different data directories run independently', async t => {
  const f = await fixture(t), otherDir = join(f.directory, '另一部小说 数据');
  const first = await f.start(), second = await f.start({ dataDir: otherDir, webRoot: f.webRoots[1] });
  const a = await apiFor(first.url), b = await apiFor(second.url);
  const one = (await a.api('/api/projects', 'POST', projectInput)).project;
  assert.deepEqual((await b.api('/api/projects')).projects, []);
  const two = (await b.api('/api/projects', 'POST', { ...projectInput, title: '另一个数据目录' })).project;
  assert.deepEqual((await a.api('/api/projects')).projects.map(p => p.id), [one.id]);
  assert.deepEqual((await b.api('/api/projects')).projects.map(p => p.id), [two.id]);
  await first.close();
  assert.equal((await b.api(`/api/projects/${two.id}`)).project.title, two.title);
  assert.equal(ledgerCount(f.dataDir), 0); assert.equal(ledgerCount(otherDir), 0);
});

function oldSchemaFixture(dataDir) {
  const path = join(dataDir, 'novels.sqlite'), store = new NovelStore(path);
  const project = store.createProject(projectInput); store.close();
  // DB10 predates temporal (DB11) and network (DB12) tables. Preserve an actual old schema.
  const database = new DatabaseSync(path);
  try { database.exec('DROP TABLE material_image_deliveries; ALTER TABLE material_reads DROP COLUMN request_anchor; DROP TABLE network_changes; DROP TABLE temporal_bindings; DROP TABLE temporal_interpretations; PRAGMA user_version=10;'); }
  finally { database.close(); }
  return project;
}

test('production startup archives the DB10 migration fixture and does not repeat the checkpoint at DB50', async t => {
  const f = await fixture(t); await mkdir(f.dataDir);
  const project = oldSchemaFixture(f.dataDir), host = await f.start();
  assert.ok(host.checkpoint);
  const manifest = JSON.parse(await readFile(host.checkpoint.manifestPath, 'utf8'));
  assert.deepEqual(manifest.reasons, [{ filename: 'novels.sqlite', fromVersion: 10, toVersion: 50 }]);
  const saved = new DatabaseSync(join(host.checkpoint.directory, 'databases', 'novels.sqlite'), { readOnly: true });
  try {
    assert.equal(saved.prepare('PRAGMA user_version').get().user_version, 10);
    assert.equal(saved.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='temporal_bindings'").get().n, 0);
    assert.equal(saved.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='network_changes'").get().n, 0);
    assert.equal(saved.prepare('SELECT title FROM projects WHERE id=?').get(project.id).title, project.title);
  } finally { saved.close(); }
  const current = new DatabaseSync(join(f.dataDir, 'novels.sqlite'), { readOnly: true });
  try {
    assert.equal(current.prepare('PRAGMA user_version').get().user_version, 50);
    assert.equal(current.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='temporal_bindings'").get().n, 1);
    assert.equal(current.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='network_changes'").get().n, 1);
  } finally { current.close(); }
  assert.equal((await (await apiFor(host.url)).api(`/api/projects/${project.id}`)).project.title, project.title);
  await host.close();
  const again = await f.start(); assert.equal(again.checkpoint, null);
  assert.deepEqual(await readdir(join(f.dataDir, '.local-checkpoints')), [host.checkpoint.id]);
  await again.close();
});

test('failed checkpoint prevents production schema changes and releases the directory lease', async t => {
  const f = await fixture(t); await mkdir(f.dataDir);
  const project = oldSchemaFixture(f.dataDir), obstruction = join(f.dataDir, '.local-checkpoints');
  await writeFile(obstruction, 'synthetic obstruction');
  await assert.rejects(f.start(), { code: 'CHECKPOINT_INVALID_INPUT' });
  const old = new DatabaseSync(join(f.dataDir, 'novels.sqlite'), { readOnly: true });
  try { assert.equal(old.prepare('PRAGMA user_version').get().user_version, 10); }
  finally { old.close(); }
  assert.equal((await readdir(f.dataDir)).includes('connections.sqlite'), false);
  await rm(obstruction);
  const host = await f.start(); assert.ok(host.checkpoint);
  assert.equal((await (await apiFor(host.url)).api(`/api/projects/${project.id}`)).project.id, project.id);
  await host.close();
});

test('a real Store migration failure preserves completed pre-migration snapshots and releases ownership for retry', async t => {
  const f = await fixture(t); await mkdir(f.dataDir);
  const filename = join(f.dataDir, 'novels.sqlite'), db = new DatabaseSync(filename);
  try {
    // Deliberately incompatible columns pass the documented table-name preflight,
    // then fail the Store's DB31 phase-constraint migration preflight. This is a
    // fault fixture, not valid DB1.
    for (const name of ['projects', 'jobs', 'candidates', 'reports', 'accepted', 'snapshots', 'events']) db.exec(`CREATE TABLE ${name}(incompatible TEXT);`);
    db.exec('PRAGMA user_version=1;');
  } finally { db.close(); }
  for (let attempt = 1; attempt <= 2; attempt++) {
    await assert.rejects(f.start(), { code: 'INTENT_PHASE_MIGRATION_FAILED' });
    const unchanged = new DatabaseSync(filename, { readOnly: true });
    try {
      assert.equal(unchanged.prepare('PRAGMA user_version').get().user_version, 1);
      assert.deepEqual(unchanged.prepare('PRAGMA table_info(jobs)').all().map(column => column.name), ['incompatible']);
    } finally { unchanged.close(); }
    const checkpoints = await readdir(join(f.dataDir, '.local-checkpoints'));
    assert.equal(checkpoints.length, attempt);
    for (const id of checkpoints) {
      const directory = join(f.dataDir, '.local-checkpoints', id);
      const marker = JSON.parse(await readFile(join(directory, 'COMPLETE'), 'utf8'));
      const bytes = await readFile(join(directory, 'manifest.json'));
      assert.equal(marker.manifestSha256, createHash('sha256').update(bytes).digest('hex'));
      const archived = new DatabaseSync(join(directory, 'databases', 'novels.sqlite'), { readOnly: true });
      try { assert.equal(archived.prepare('PRAGMA user_version').get().user_version, 1); }
      finally { archived.close(); }
    }
  }
});

test('a port conflict closes production resources and releases the data lease for a subsequent start', async t => {
  const f = await fixture(t), occupied = await bindPort(t);
  await assert.rejects(f.start({ port: occupied.port, clientId }), { code: 'EADDRINUSE' });
  await occupied.close();
  const host = await f.start({ port: occupied.port, clientId });
  const { api, session } = await apiFor(host.url);
  assert.equal(session.capabilities.copilot, true);
  assert.deepEqual((await api('/api/projects')).projects, []);
  await api('/api/projects', 'POST', projectInput);
  await host.close();
  const next = await f.start({ clientId });
  assert.equal((await (await apiFor(next.url)).api('/api/projects')).projects.length, 1);
  assert.equal(ledgerCount(f.dataDir), 0);
});

test('real CLI uses an absolute Chinese data path from unrelated working directories and shuts down through IPC before reopening', async t => {
  const f = await fixture(t), cwdA = join(f.directory, '启动目录 甲'), cwdB = join(f.directory, '启动目录 乙');
  await mkdir(cwdA); await mkdir(cwdB);
  const reservation = await bindPort(t); await reservation.close();
  const first = startCli(f, cwdA, reservation.port), ready = await first.ready;
  assert.equal(ready.dataDir, f.dataDir);
  assert.equal(Number(new URL(ready.url).port), reservation.port);
  const a = await apiFor(ready.url);
  const project = (await a.api('/api/projects', 'POST', projectInput)).project;
  await first.shutdown();
  const second = startCli(f, cwdB, reservation.port), reopened = await second.ready;
  assert.equal(reopened.dataDir, f.dataDir);
  const b = await apiFor(reopened.url), detail = await b.api(`/api/projects/${project.id}`);
  assert.equal(detail.project.title, project.title); assert.deepEqual(detail.jobs, []);
  assert.deepEqual(await readdir(cwdA), []); assert.deepEqual(await readdir(cwdB), []);
  assert.equal(ledgerCount(f.dataDir), 0);
  await second.shutdown();
});

test('real CLI exits gracefully when its parent disconnects IPC and releases the same port and data directory', async t => {
  const f = await fixture(t), cwd = join(f.directory, '父进程 断连');
  await mkdir(cwd);
  const reservation = await bindPort(t); await reservation.close();
  const first = startCli(f, cwd, reservation.port), ready = await first.ready;
  const { api } = await apiFor(ready.url);
  const project = (await api('/api/projects', 'POST', projectInput)).project;
  assert.equal(first.process.connected, true);
  // This is the parent IPC channel disappearing, not a shutdown message or a kill.
  first.process.disconnect();
  let timeout;
  try {
    const exited = await Promise.race([first.exited, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(Error('CLI remained alive after parent IPC disconnect')), 8_000);
    })]);
    assert.deepEqual(exited, { code: 0, signal: null });
    assert.equal(first.process.killed, false, 'IPC loss must close the app without a parent kill');
    assert.equal(first.process.connected, false);
  } finally { clearTimeout(timeout); }
  assert.equal(first.messages.some(message => message.type === 'unexpected-network'), false);
  const second = startCli(f, cwd, reservation.port), reopened = await second.ready;
  assert.equal(reopened.dataDir, f.dataDir);
  assert.equal(Number(new URL(reopened.url).port), reservation.port);
  const detail = await (await apiFor(reopened.url)).api(`/api/projects/${project.id}`);
  assert.equal(detail.project.title, project.title); assert.deepEqual(detail.jobs, []);
  assert.equal(ledgerCount(f.dataDir), 0);
  await second.shutdown();
});

test('real Windows DPAPI API and subscription credentials survive two production hosts on the same data path', { skip: process.platform !== 'win32', timeout: 30_000 }, async t => {
  const f = await fixture(t); await mkdir(f.dataDir);
  const expiry = Date.now() + 3_600_000;
  const chatgpt = { version: 1, hostId: 'urn:uuid:local-workbench-offline-fixture', registrations: [{
    clientId: registrationId, subject: 'local-workbench-fixture', email: 'fixture@example.invalid', name: '合成账户', refreshPending: false,
    credentials: { accessToken: secrets[1], refreshToken: secrets[2], idToken: secrets[3], nonce: 'fixture-nonce',
      expiresAt: expiry, scopes: ['openid', 'offline_access', 'chatgpt.tokens.use.direct'] },
  }] };
  const copilot = { version: 1, generation: 0, accounts: [{ id: accountId, clientId, githubId: '42', login: 'local-fixture', name: '合成账户',
    credentials: { accessToken: secrets[4], refreshToken: secrets[5], expiresAt: expiry, refreshExpiresAt: null, scopes: ['offline_access'] }, refreshPending: false,
  }] };
  await new SqliteChatGptAuthStorage(join(f.dataDir, 'chatgpt-auth.sqlite')).runExclusive(tx => tx.write(chatgpt));
  await new SqliteCopilotAuthStorage(join(f.dataDir, 'copilot-auth.sqlite')).runExclusive(tx => tx.write(copilot));
  const keys = new ConnectionStore(join(f.dataDir, 'connections.sqlite'));
  const chatPreferences = new ChatGptConnectionStore(join(f.dataDir, 'chatgpt-connections.sqlite'));
  const copilotPreferences = new CopilotConnectionStore(join(f.dataDir, 'copilot-connections.sqlite'));
  let connection;
  try {
    connection = await keys.upsert({ displayName: '合成 API 连接', apiKey: secrets[0],
      profile: { protocol: 'openai-responses', baseUrl: 'https://fixture.invalid/v1', modelId: 'mechanism-only-model' } });
    chatPreferences.upsert({ displayName: '合成 ChatGPT 连接', registrationId, modelId: 'mechanism-only-model' });
    copilotPreferences.upsert({ displayName: '合成 Copilot 连接', accountId, modelId: 'mechanism-only-model' });
  } finally { keys.close(); chatPreferences.close(); copilotPreferences.close(); }
  for (const webRoot of f.webRoots) {
    const host = await f.start({ webRoot, clientId }), { api } = await apiFor(host.url);
    assert.deepEqual((await api('/api/connections')).connections.map(c => c.kind).sort(), ['api', 'chatgpt', 'copilot']);
    const chatAccounts = (await api('/api/chatgpt/accounts')).accounts;
    assert.equal(chatAccounts.length, 1); assert.equal(chatAccounts[0].registrationId, registrationId); assert.equal(chatAccounts[0].signedIn, true);
    const copilotAccounts = (await api('/api/copilot/accounts')).accounts;
    assert.equal(copilotAccounts.length, 1); assert.equal(copilotAccounts[0].accountId, accountId); assert.equal(copilotAccounts[0].signedIn, true);
    await host.close();
    const reopenedKeys = new ConnectionStore(join(f.dataDir, 'connections.sqlite'));
    try { assert.equal((await reopenedKeys.getResolved(connection.id)).apiKey, secrets[0]); }
    finally { reopenedKeys.close(); }
    assert.deepEqual(await new SqliteChatGptAuthStorage(join(f.dataDir, 'chatgpt-auth.sqlite')).runExclusive(tx => tx.read()), chatgpt);
    assert.deepEqual(await new SqliteCopilotAuthStorage(join(f.dataDir, 'copilot-auth.sqlite')).runExclusive(tx => tx.read()), copilot);
    assert.equal(ledgerCount(f.dataDir), 0);
  }
  for (const name of await readdir(f.dataDir)) {
    const contents = await readFile(join(f.dataDir, name));
    for (const secret of secrets) assert.equal(contents.includes(Buffer.from(secret)), false, `${name} must not store plaintext credentials`);
  }
});
