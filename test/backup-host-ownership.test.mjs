import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { NovelStore } from '../dist/core/store.js';
import { BackupManager } from '../dist/app/backup-manager.js';
import { BackupTasks } from '../dist/app/backup-tasks.js';
import { createOwnedBackupDirectory } from '../dist/backup/owned-file.js';

const root = resolve('.test-runs/backup-host-ownership'), code = expected => error => error?.code === expected;
function fixture(t) {
  mkdirSync(root, { recursive: true }); const directory = mkdtempSync(join(root, 'case-')), extraDirectories = new Set(), closers = [];
  const store = new NovelStore(join(directory, 'novels.sqlite')), project = store.createProject({ title: '临时文件身份', brief: '纯生成夹具；不调用模型、外网或账户。', genres: ['悬疑'] });
  const manager = new BackupManager(store), tasks = new BackupTasks(store); closers.push(() => manager.close(), () => tasks.close());
  const remember = path => {
    const fixed = resolve(path); assert.equal(dirname(fixed), resolve(tmpdir())); assert.ok(basename(fixed).startsWith('novelcreater-backups-'));
    extraDirectories.add(fixed); return fixed;
  };
  t.after(async () => {
    for (const close of closers) await close(); store.close();
    // All extra files in these directories were deliberately created by this test.
    for (const path of extraDirectories) { assert.equal(dirname(path), resolve(tmpdir())); assert.ok(basename(path).startsWith('novelcreater-backups-')); rmSync(path, { recursive: true, force: true }); }
    const inside = relative(root, directory); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(directory, { recursive: true, force: true });
  });
  return { directory, store, project, manager, tasks, remember, closers };
}
async function privateDirectory(f) {
  let directory;
  await f.manager.download(f.project.id, new AbortController().signal, async path => { directory = f.remember(dirname(path)); });
  return directory;
}
function replaced(path, symbolic = false) {
  const moved = `${path}.moved`; renameSync(path, moved);
  if (symbolic) symlinkSync(moved, path, 'file'); else writeFileSync(path, 'successor-owned', { flag: 'wx' });
  return moved;
}
function supportsLink(t, directory) {
  const target = join(directory, 'link-target'), link = join(directory, 'link-probe'); writeFileSync(target, 'test');
  try { symlinkSync(target, link, 'file'); return true; }
  catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) { t.skip('Local Windows permission is required for file symlinks.'); return false; }
    throw error;
  }
}
function observeWorker(t, callback) {
  const listener = worker => worker.prependListener('message', callback);
  process.once('worker', listener); t.after(() => process.off('worker', listener));
}
async function uploadFixture(t) {
  const f = fixture(t), directory = await privateDirectory(f), path = join(f.directory, 'upload.gz');
  await f.store.exportProjectBackupFile(f.project.id, path, { scratchDirectory: f.directory });
  const payload = readFileSync(path), server = createServer(async (request, response) => {
    try { const result = await f.manager.inspect(request, new AbortController().signal); response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(result)); }
    catch (error) { response.writeHead(400, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ code: error.code })); }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  f.closers.unshift(() => new Promise((done, reject) => server.close(error => error ? reject(error) : done())));
  const url = `http://127.0.0.1:${server.address().port}`;
  const upload = async id => {
    const response = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Novel-Inspection': id }, body: payload });
    return { status: response.status, body: await response.json() };
  };
  return { ...f, directory, payload, url, upload };
}

test('real worker download cleanup and manager.close keep a replacement file after send', async t => {
  const f = fixture(t); let path, moved;
  await assert.rejects(f.manager.download(f.project.id, new AbortController().signal, async value => {
    path = value; f.remember(dirname(path)); moved = replaced(path);
  }), code('BACKUP_IO_ERROR'));
  assert.equal(readFileSync(path, 'utf8'), 'successor-owned'); await f.manager.close();
  assert.equal(readFileSync(path, 'utf8'), 'successor-owned'); assert.ok(existsSync(moved));
});

test('real worker download cleanup rejects and preserves a symlink to its original output', async t => {
  const f = fixture(t); if (!supportsLink(t, f.directory)) return; let path, moved;
  await assert.rejects(f.manager.download(f.project.id, new AbortController().signal, async value => {
    path = value; f.remember(dirname(path)); moved = replaced(path, true);
  }), code('BACKUP_IO_ERROR'));
  await f.manager.close(); assert.equal(lstatSync(path).isSymbolicLink(), true); assert.ok(existsSync(moved));
});

test('creation-fd proof reaches parent cleanup even when export is cancelled before a result', async t => {
  const f = fixture(t), stop = new AbortController(); let path;
  observeWorker(t, message => {
    if (message.type !== 'owned-file' || !message.file.path.endsWith('.novelbackup')) return;
    path = message.file.path; f.remember(dirname(path)); replaced(path); stop.abort();
  });
  await assert.rejects(f.manager.download(f.project.id, stop.signal, async () => assert.fail('Cancelled output must not be sent')), code('BACKUP_CANCELLED'));
  assert.ok(path); await f.manager.close(); assert.equal(readFileSync(path, 'utf8'), 'successor-owned');
});

test('manager.close never recursively deletes a replacement directory or its foreign children', async t => {
  const f = fixture(t); let directory, moved;
  await assert.rejects(f.manager.download(f.project.id, new AbortController().signal, async path => {
    directory = f.remember(dirname(path)); moved = f.remember(`${directory}.moved`); renameSync(directory, moved);
    mkdirSync(directory); writeFileSync(join(directory, 'foreign.txt'), 'keep-exact');
  }), code('BACKUP_IO_ERROR'));
  await f.manager.close(); assert.equal(readFileSync(join(directory, 'foreign.txt'), 'utf8'), 'keep-exact'); assert.ok(existsSync(moved));
});

test('task directory cleanup and later close leave an unregistered child untouched', async t => {
  const f = fixture(t), archive = join(f.directory, 'source.gz'); await f.store.exportProjectBackupFile(f.project.id, archive, { scratchDirectory: f.directory });
  let path;
  observeWorker(t, message => {
    if (message.type !== 'started') return;
    const dirs = readdirSync(f.directory).filter(name => name.startsWith('task-')); assert.equal(dirs.length, 1);
    path = join(f.directory, dirs[0], 'foreign.txt'); writeFileSync(path, 'do-not-claim');
  });
  const preview = await f.tasks.run({ kind: 'inspect', path: archive }, f.directory); assert.equal(preview.project.id, f.project.id);
  assert.equal(readFileSync(path, 'utf8'), 'do-not-claim'); await f.tasks.close(); assert.equal(readFileSync(path, 'utf8'), 'do-not-claim');
});

for (const action of ['cancel', 'consume', 'expire']) test(`an inspected upload replaced before ${action} survives all outer cleanup`, async t => {
  const f = await uploadFixture(t), id = randomUUID(); assert.equal((await f.upload(id)).status, 200);
  const path = join(f.directory, `${id}.upload`), moved = replaced(path);
  if (action === 'cancel') await f.manager.cancel(id);
  else if (action === 'consume') await assert.rejects(f.manager.consume(id, () => assert.fail('Changed upload must not be dispatched')), code('BACKUP_IO_ERROR'));
  else {
    const originalNow = Date.now;
    try { const future = originalNow() + 11 * 60_000; Date.now = () => future; await assert.rejects(f.manager.consume(id, () => assert.fail('Expired upload must not be dispatched')), code('BACKUP_INSPECTION_EXPIRED')); }
    finally { Date.now = originalNow; }
  }
  await f.manager.close(); assert.equal(readFileSync(path, 'utf8'), 'successor-owned'); assert.ok(existsSync(moved));
});

test('upload wx conflict never grants cleanup ownership of an existing path', async t => {
  const f = await uploadFixture(t), id = randomUUID(), path = join(f.directory, `${id}.upload`); writeFileSync(path, 'pre-existing', { flag: 'wx' });
  assert.equal((await f.upload(id)).status, 400); assert.equal(readFileSync(path, 'utf8'), 'pre-existing');
  await f.manager.close(); assert.equal(readFileSync(path, 'utf8'), 'pre-existing');
});

test('an active upload replacement is preserved after the request completes with an ownership error', async t => {
  const f = await uploadFixture(t), id = randomUUID(), path = join(f.directory, `${id}.upload`);
  let request;
  const response = new Promise((done, reject) => {
    request = httpRequest(f.url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream', 'X-Novel-Inspection': id, 'Content-Length': f.payload.length } }, incoming => {
      const chunks = []; incoming.on('data', chunk => chunks.push(chunk)); incoming.on('end', () => done({ status: incoming.statusCode, body: JSON.parse(Buffer.concat(chunks).toString()) })); incoming.on('error', reject);
    }); request.on('error', reject); request.write(f.payload.subarray(0, 32));
  });
  t.after(() => request.destroy());
  for (let count = 0; count < 200 && !existsSync(path); count++) await delay(5);
  assert.ok(existsSync(path)); replaced(path); request.end(f.payload.subarray(32));
  assert.deepEqual(await response, { status: 400, body: { code: 'BACKUP_IO_ERROR' } });
  await f.manager.close(); assert.equal(readFileSync(path, 'utf8'), 'successor-owned');
});

test('directory cleanup removes only the original empty directory and never traverses unknown children', async t => {
  const f = fixture(t), owner = await createOwnedBackupDirectory(join(f.directory, 'owned-'));
  const child = join(owner.path, 'unregistered'); writeFileSync(child, 'keep'); owner.removeEmpty(); assert.equal(readFileSync(child, 'utf8'), 'keep');
  const moved = `${owner.path}.moved`;
  assert.equal(dirname(owner.path), f.directory); assert.equal(dirname(moved), f.directory);
  // Windows can briefly deny the fixture rename after the nonempty-directory
  // removal probe. Retry only arranging this same verified replacement; the
  // production cleanup and every ownership assertion remain unchanged.
  for (let attempt = 0; ; attempt++) {
    owner.assertCurrent(); assert.equal(existsSync(moved), false);
    try { renameSync(owner.path, moved); break; }
    catch (error) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code) || attempt >= 19) throw error;
      await delay(10);
    }
  }
  mkdirSync(owner.path); writeFileSync(join(owner.path, 'successor'), 'also-keep');
  owner.removeEmpty(); assert.equal(readFileSync(join(owner.path, 'successor'), 'utf8'), 'also-keep'); assert.equal(readFileSync(join(moved, 'unregistered'), 'utf8'), 'keep');
  const empty = await createOwnedBackupDirectory(join(f.directory, 'empty-')); empty.removeEmpty(); assert.equal(existsSync(empty.path), false);
});
