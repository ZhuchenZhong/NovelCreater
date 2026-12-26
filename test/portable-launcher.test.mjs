import assert from 'node:assert/strict';
import test from 'node:test';
import { fork } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { acquireDataDirectoryLease } from '../dist/app/data-directory-lease.js';
import { parsePortableOptions, portableDataPath, portableEnvironment, portableReady, portableStartupMessage } from '../dist/cli/portable-options.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..'), testRoot = join(root, '.test-runs');
const launcher = join(root, 'dist', 'cli', 'portable.js');
const code = expected => error => error?.code === expected;
const delay = milliseconds => new Promise(done => setTimeout(done, milliseconds));
async function within(promise, milliseconds = 12000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Portable process did not settle in time')), milliseconds); })]); }
  finally { clearTimeout(timer); }
}
async function freePort() {
  const server = createServer();
  await new Promise((done, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', done); });
  const port = server.address().port;
  await new Promise((done, reject) => server.close(error => error ? reject(error) : done()));
  return port;
}
async function portFree(port) {
  const server = createServer();
  const available = await new Promise(done => { server.once('error', () => done(false)); server.listen(port, '127.0.0.1', () => done(true)); });
  if (available) await new Promise(done => server.close(done));
  return available;
}
async function released(dataDir, port) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await portFree(port)) {
      try { const lease = acquireDataDirectoryLease(dataDir); lease.close(); return; } catch (error) { if (error.code !== 'DATA_DIRECTORY_IN_USE') throw error; }
    }
    await delay(50);
  }
  throw new Error('Workbench listener or data lease remained after launcher exit');
}
async function fixture(t) {
  await mkdir(testRoot, { recursive: true });
  const directory = await mkdtemp(join(testRoot, 'portable-launcher-')), dataDir = join(directory, '小说 数据');
  const cwdA = join(directory, '启动 甲'), cwdB = join(directory, '启动 乙'), children = [];
  await mkdir(cwdA); await mkdir(cwdB);
  t.after(async () => {
    try {
      for (const child of children) {
        if (child.process.exitCode === null && child.process.signalCode === null) {
          if (child.process.connected) child.process.send({ type: 'novelcreater-shutdown' }, () => {});
          else child.process.kill('SIGTERM');
        }
        await within(child.exited);
        if (child.wasReady) await released(dataDir, child.port);
      }
    } finally {
      const inside = relative(testRoot, resolve(directory)); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
      await rm(directory, { recursive: true, force: true });
    }
  });
  const start = async (cwd = cwdA, extra = []) => {
    const port = await freePort(), environment = portableEnvironment(process.env);
    // Never use the developer's default data directory, provider configuration or preloads.
    delete environment.LOCALAPPDATA;
    const processChild = fork(launcher, ['--data-dir', dataDir, '--port', String(port), '--no-open', ...extra], {
      execPath: process.execPath, execArgv: [], env: environment, cwd, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
    });
    let output = '', resolveReady, rejectReady, wasReady = false;
    const messages = [], ready = new Promise((done, reject) => { resolveReady = done; rejectReady = reject; });
    ready.catch(() => {});
    const exited = new Promise(done => processChild.once('exit', (exitCode, signal) => {
      if (!wasReady) rejectReady(new Error(`Launcher exited before ready (${exitCode}, ${signal}): ${output}`));
      done({ code: exitCode, signal });
    }));
    processChild.once('error', rejectReady);
    processChild.on('message', message => {
      messages.push(message);
      if (message?.type === 'novelcreater-ready' && !wasReady) { wasReady = true; resolveReady(message); }
    });
    for (const stream of [processChild.stdout, processChild.stderr]) stream.on('data', bytes => { output = (output + bytes.toString('utf8')).slice(-16384); });
    const child = { process: processChild, port, ready, exited, messages, get wasReady() { return wasReady; }, get output() { return output; },
      async stop() { processChild.send({ type: 'novelcreater-shutdown' }); assert.deepEqual(await within(exited), { code: 0, signal: null }, output); } };
    children.push(child); return child;
  };
  return { directory, dataDir, cwdA, cwdB, start };
}
async function api(url) {
  const sessionResponse = await fetch(`${url}/api/session`), session = await sessionResponse.json();
  assert.equal(sessionResponse.ok, true); assert.equal(session.capabilities.fixture, false);
  return async (path, method = 'GET', body) => {
    const response = await fetch(url + path, { method, headers: { 'x-novel-session': session.token,
      ...(body === undefined ? {} : { 'content-type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const value = await response.json(); assert.equal(response.ok, true, JSON.stringify(value)); return value;
  };
}

test('portable default is stable LOCALAPPDATA and optional client ID is public configuration only', () => {
  const environment = { LOCALAPPDATA: 'C:\\Users\\测试 用户\\AppData\\Local', NOVEL_COPILOT_CLIENT_ID: 'own_public_client' };
  assert.deepEqual(parsePortableOptions([], environment, 'win32'), { dataDir: 'C:\\Users\\测试 用户\\AppData\\Local\\NovelCreater\\data', port: 3210, noOpen: false, clientId: 'own_public_client' });
  assert.deepEqual(parsePortableOptions(['--no-open', '--port', '3211', '--data-dir', 'D:\\小说 数据', '--copilot-client-id', 'another-client'], {}, 'win32'), {
    dataDir: 'D:\\小说 数据', port: 3211, noOpen: true, clientId: 'another-client',
  });
  assert.throws(() => parsePortableOptions([], {}, 'win32'), code('INVALID_DATA_PATH'));
  assert.throws(() => parsePortableOptions([], { LOCALAPPDATA: 'relative' }, 'win32'), code('INVALID_DATA_PATH'));
});

test('portable arguments reject ambiguous paths, duplicate flags, unsupported options and unsafe ports', () => {
  for (const path of ['relative', 'C:relative', '\\relative', '\\\\host\\share', '\\\\?\\C:\\data', 'C:\\', 'C:\\folder.', 'C:\\folder ', 'C:\\x\\..\\data', 'C:\\bad\npath']) {
    assert.throws(() => portableDataPath(path, 'win32'), code('INVALID_DATA_PATH'), path);
  }
  const prefix = ['--data-dir', 'C:\\data'];
  for (const flags of [['--no-open', '--no-open'], ['--unknown'], ['--port'], ['--data-dir', 'C:\\other']]) assert.throws(() => parsePortableOptions([...prefix, ...flags], {}, 'win32'), code('INVALID_ARGUMENT'));
  for (const port of ['0', '1023', '65536', '3210x', '-1', '1e4']) assert.throws(() => parsePortableOptions([...prefix, '--port', port], {}, 'win32'), code('INVALID_PORT'));
  assert.throws(() => parsePortableOptions([...prefix, '--copilot-client-id', 'bad value'], {}, 'win32'), code('INVALID_COPILOT_CLIENT_ID'));
});

test('child environment cannot inherit preloads, module paths, provider secrets or other app config', () => {
  const output = portableEnvironment({ SystemRoot: 'C:\\Windows', TEMP: 'C:\\Temp', PATH: 'C:\\Windows\\System32', LOCALAPPDATA: 'C:\\Local',
    NODE_OPTIONS: '--import attacker.mjs', node_path: 'C:\\dev', OPENAI_API_KEY: 'synthetic-key', GITHUB_TOKEN: 'synthetic-token',
    CODEX_HOME: 'C:\\other-app', NOVEL_COPILOT_CLIENT_ID: 'client' });
  assert.deepEqual(output, { SystemRoot: 'C:\\Windows', TEMP: 'C:\\Temp', PATH: 'C:\\Windows\\System32', LOCALAPPDATA: 'C:\\Local' });
});

test('only the exact ready address and same data path can be forwarded or opened', () => {
  const options = { dataDir: 'C:\\小说 数据', port: 3210, noOpen: true }, valid = { type: 'novelcreater-ready', url: 'http://127.0.0.1:3210', dataDir: options.dataDir };
  assert.deepEqual(portableReady(valid, options, 'win32'), valid);
  for (const url of ['http://localhost:3210', 'http://127.0.0.1:3211', 'http://127.0.0.1:3210/anything', 'http://127.0.0.1:3210?x=1', 'http://127.0.0.1.example:3210', 'javascript:bad()', 'http://user@127.0.0.1:3210']) {
    assert.throws(() => portableReady({ ...valid, url }, options, 'win32'), code('INVALID_READY'));
  }
  assert.throws(() => portableReady({ ...valid, dataDir: 'C:\\another' }, options, 'win32'), code('INVALID_READY'));
  assert.throws(() => portableReady({ ...valid, token: 'unexpected' }, options, 'win32'), code('INVALID_READY'));
  assert.equal(portableStartupMessage(new Error('synthetic-secret stack')).includes('synthetic-secret'), false);
});

test('Start.cmd invokes only quoted bundled Node and app paths and clears Node injection settings', async () => {
  const source = await readFile(join(root, 'distribution', 'Start.cmd'), 'utf8');
  assert.match(source, /"%~dp0runtime\\node\.exe" "%~dp0app\\dist\\cli\\portable\.js" %\*/u);
  assert.match(source, /DisableDelayedExpansion/u); assert.match(source, /set "NODE_OPTIONS="/u); assert.match(source, /set "NODE_PATH="/u);
  assert.doesNotMatch(source, /(?:^|\n)\s*(?:call\s+)?(?:node|npm|npx)\s/iu);
  assert.match(source, /if not "%NOVEL_START_EXIT%"=="0" pause/u);
});

test('real portable processes from different working directories reopen the same project without model requests', async t => {
  const f = await fixture(t), first = await f.start(), firstReady = await within(first.ready), request = await api(firstReady.url);
  const project = (await request('/api/projects', 'POST', { title: '便携启动机制夹具', brief: '测试工作目录独立与持久保存，不调用模型。', genres: ['测试'] })).project;
  first.process.stdin.write('\n'); assert.deepEqual(await within(first.exited), { code: 0, signal: null }, first.output);
  await released(f.dataDir, first.port);
  const second = await f.start(f.cwdB), secondReady = await within(second.ready), after = await api(secondReady.url);
  const projects = await after('/api/projects');
  assert.ok(JSON.stringify(projects).includes(project.id)); assert.ok(JSON.stringify(projects).includes('便携启动机制夹具'));
  assert.deepEqual(await readdir(f.cwdA), []); assert.deepEqual(await readdir(f.cwdB), []);
  const db = new DatabaseSync(join(f.dataDir, 'novels.sqlite'), { readOnly: true });
  try { assert.equal(Number(db.prepare('SELECT count(*) AS n FROM model_requests').get().n), 0); }
  finally { db.close(); }
  await second.stop();
});

test('Enter before readiness lets initialization settle and then closes the actual child process', async t => {
  const f = await fixture(t), first = await f.start(); first.process.stdin.write('\n');
  assert.deepEqual(await within(first.exited), { code: 0, signal: null }, first.output);
  assert.deepEqual(first.messages, []); await released(f.dataDir, first.port);
  const restarted = await f.start(f.cwdB); await within(restarted.ready); await restarted.stop();
});

test('parent IPC disconnect requests graceful launcher and service shutdown', async t => {
  const f = await fixture(t), child = await f.start(); await within(child.ready);
  child.process.disconnect();
  assert.deepEqual(await within(child.exited), { code: 0, signal: null }, child.output);
  await released(f.dataDir, child.port);
});

test('force-ending the launcher makes the service close on IPC disconnect and release its data lease', async t => {
  const f = await fixture(t), child = await f.start(); await within(child.ready);
  child.process.kill('SIGKILL'); await within(child.exited); await released(f.dataDir, child.port);
  const restarted = await f.start(f.cwdB); await within(restarted.ready); await restarted.stop();
});

test('closed stdin alone does not stop a ready workbench', async t => {
  const f = await fixture(t), child = await f.start(); child.process.stdin.end();
  const ready = await within(child.ready), request = await api(ready.url);
  assert.ok(await request('/api/projects')); assert.equal(child.process.exitCode, null);
  await child.stop();
});

test('a second launcher reports an occupied data directory and leaves the first process intact', async t => {
  const f = await fixture(t), first = await f.start(), ready = await within(first.ready);
  const second = await f.start(f.cwdB);
  assert.deepEqual(await within(second.exited), { code: 1, signal: null });
  assert.match(second.output, /这个数据目录已有工作台运行/u); assert.match(second.output, /工作台进程未正常结束/u);
  assert.doesNotMatch(second.output, /(?:Error:|\n\s+at\s)/u);
  const request = await api(ready.url); assert.ok(await request('/api/projects')); await first.stop();
});
