import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { ZipFile } from 'yazl';
import { asset, compareVersions, latestVersion, packageName, releaseInfo, repository } from '../dist/updates/github.js';
import { externalPackages, safePath } from '../dist/updates/dependencies.js';
import { selectedProgram } from '../dist/updates/install.js';
import { Updates } from '../dist/updates/service.js';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';

const hash = content => createHash('sha256').update(content).digest('hex');
const response = (body, statusCode = 200, location) => Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers: { location } });
const tag = v => response('', 302, repository + '/releases/tag/v' + v);

test('only a stable version at the canonical repository can authorize the next request', async () => {
  assert.ok(compareVersions('0.10.0', '0.9.9') > 0);
  assert.ok(compareVersions('1.2.3', '2.0.0') < 0);
  for (const path of ['/outside', 'C:/target', 'x/../a', 'a/NUL.txt', 'con', 'x.', 'a:b', 'a\\b', 'a//b']) assert.equal(safePath(path), false);
  const signal = AbortSignal.timeout(2000);
  for (const result of [tag('1.2.3-alpha'), tag('01.2.3'), tag('1.2.3?test'), response('', 302, 'https://invalid.example/releases/tag/v1.2.3')]) {
    await assert.rejects(latestVersion(signal, async () => result), { reason: 'invalid' });
  }
  await assert.rejects(latestVersion(signal, async () => response('', 429)), { reason: 'limited' });
  await assert.rejects(asset('1.0.1', 'a.zip', signal, async () => response('', 302, 'https://release-assets.githubusercontent.com.invalid/a')), { reason: 'invalid' });
  await assert.rejects(releaseInfo('1.0.1', signal, async () => response('{"format":1,"file":"../test"}')), { reason: 'invalid' });
});

async function bundle(root, corrupt) {
  const version = '0.10.0', lock = { packages: {} }, commit = '1'.repeat(40);
  const components = [];
  for (const name of externalPackages) {
    const folder = join(root, 'app/node_modules', name);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'file'), name);
    lock.packages['node_modules/' + name] = { version: '1.0.0', integrity: 'sha512-' + '0'.repeat(86) + '==',
      resolved: 'https://registry.npmjs.org/' + name + '/-/' + name.split('/').pop() + '-1.0.0.tgz' };
    components.push({ name, files: [{ path: 'file', bytes: name.length, sha256: hash(name) }] });
  }
  const files = { 'Start.cmd': 'start', 'runtime/node.exe': 'stub', 'app/package.json': JSON.stringify({ version }),
    'app/node_modules/ordinary/package.json': '{}',
    'app/package-lock.json': JSON.stringify(lock), 'app/dist/cli/portable.js': 'portable', 'app/dist/cli/serve.js': 'serve',
    'app/web/dist/index.html': 'html', 'components.json': JSON.stringify(components) };
  const manifest = JSON.stringify({ version: 1, application: { version, name: 'NovelCreater', channel: 'stable', released: true },
    target: { platform: 'win32', arch: 'x64' }, source: { dirty: false, commit },
    files: Object.entries(files).map(([path, data]) => ({ path, bytes: data.length, sha256: hash(data) })) });
  if (corrupt === 'file') files['runtime/node.exe'] = 'bad!';
  if (corrupt === 'extra') files['app/extra.js'] = 'unexpected';
  const zip = new ZipFile(), chunks = [];
  zip.outputStream.on('data', chunk => chunks.push(chunk));
  for (const [name, text] of Object.entries({ ...files, 'release-manifest.json': manifest })) {
    zip.addBuffer(Buffer.from(text), packageName(version) + '/' + name);
  }
  zip.end(); await once(zip.outputStream, 'end');
  const bytes = Buffer.concat(chunks);
  const descriptor = { format: 1, version, file: packageName(version) + '.zip', commit,
    sha256: hash(bytes), bytes: bytes.length, manifestSha256: hash(manifest) };
  if (corrupt === 'digest') bytes[5] ^= 1;
  return async (url, signal) => {
    if (url === repository + '/releases/latest') return tag(version);
    const base = repository + '/releases/download/v' + version + '/';
    if (url === base + 'windows-x64.json') return response(JSON.stringify(descriptor));
    if (url !== base + descriptor.file) assert.fail('unexpected URL');
    if (corrupt === 'cancel') { await sleep(5000, undefined, { signal }); }
    return response(bytes);
  };
}
async function waitFor(updates, state) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && ![state, 'failed', 'ready'].includes(updates.snapshot().state)) await sleep(20);
  assert.equal(updates.snapshot().state, state, JSON.stringify(updates.snapshot()));
}
for (const mode of ['success', 'digest', 'file', 'extra', 'cancel']) test('stage immutable package or keep previous installation: ' + mode, async t => {
  const scratch = resolve('.test-runs');
  await mkdir(scratch, { recursive: true });
  const base = await mkdtemp(join(scratch, '更新 test-'));
  t.after(() => rm(base, { recursive: true, force: true, maxRetries: 3 }));
  const updates = new Updates({ base, current: base }, await bundle(base, mode), '0.9.9');
  t.after(() => updates.close());
  assert.equal(updates.check().state, 'checking');
  await waitFor(updates, 'available');
  const { latest, sha256 } = updates.snapshot();
  assert.equal(updates.install(latest, '0'.repeat(64)), undefined);
  assert.equal(updates.install(latest, sha256).state, 'downloading');
  assert.equal(updates.install(latest, sha256), undefined);
  if (mode === 'cancel') { await updates.cancel(); await waitFor(updates, 'available'); }
  else await waitFor(updates, mode === 'success' ? 'ready' : 'failed');
  const selected = await selectedProgram(base, '0.9.9');
  assert.equal(selected, mode === 'success' ? join(base, '.updates/v0.10.0') : base);
  assert.deepEqual(await readdir(join(base, '.updates')), mode === 'success' ? ['v0.10.0'] : []);
  if (mode === 'success') {
    assert.equal(await readFile(join(selected, 'runtime/node.exe'), 'utf8'), 'stub');
    await writeFile(join(selected, 'app/dist/cli/serve.js'), 'changed');
    await assert.rejects(selectedProgram(base, '0.9.9'), { reason: 'integrity' });
  }
});

test('workbench requires a session and an explicit check, rejects user URLs and source installs', async t => {
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:');
  let calls = 0;
  const updates = new Updates(undefined, async () => { calls++; return tag('0.1.0'); }, '0.1.0');
  const app = await startWorkbench({ store, connections, updates, port: 0 });
  t.after(async () => { await app.close(); store.close(); connections.close(); });
  const { token, version } = await (await fetch(app.url + '/api/session')).json();
  assert.equal(version, '0.1.0');
  const post = (action, body = {}, session = token) => fetch(app.url + '/api/updates/' + action,
    { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Novel-Session': session, Origin: app.url }, body: JSON.stringify(body) });
  assert.equal((await post('check', {}, 'bad')).status, 403);
  assert.equal((await post('check', { url: 'https://invalid.example' })).status, 400);
  assert.equal((await post('install', { version: '1.0.0', sha256: 'a' })).status, 409);
  assert.equal(calls, 0);
  assert.equal((await post('check')).status, 200);
  await waitFor(updates, 'current');
  assert.equal(calls, 1);
});
