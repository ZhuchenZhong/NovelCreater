import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import filesystem from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { BackupTasks } from '../dist/app/backup-tasks.js';
import { BackupManager } from '../dist/app/backup-manager.js';

const root = resolve('.test-runs'), code = expected => error => error?.code === expected;
async function fixture(t) {
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'backup-host-lifecycle-')), scratch = join(directory, 'scratch');
  await mkdir(scratch);
  const source = new NovelStore(join(directory, 'source.sqlite')), target = new NovelStore(join(directory, 'target.sqlite'));
  const project = source.createProject({ title: '后台备份生命周期', genres: ['悬疑'], brief: '验证真实工作线程关闭与恢复回执，不调用模型。' });
  // A valid source upload makes staged validation asynchronous without an
  // artificial production barrier or a permanently busy worker.
  const text = '林舟检查旧信。\n'.repeat(8_000), raw = Buffer.from(text);
  source.createImportJob(project.id, { filename: '原稿.txt', format: 'txt', encoding: 'utf-8', rawBase64: raw.toString('base64'),
    sections: [{ title: '来源稿', start: 0, end: [...text].length }], expectedProjectFingerprint: source.getRestoration(project.id).fingerprint });
  const file = join(directory, 'source.novelbackup');
  await source.exportProjectBackupFile(project.id, file, { scratchDirectory: scratch });
  const tasks = new BackupTasks(target), closers = [() => tasks.close()];
  t.after(async () => {
    for (const close of closers) await close(); source.close(); target.close();
    const inside = relative(root, directory); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
    await rm(directory, { recursive: true, force: true });
  });
  return { directory, scratch, source, target, project, file, tasks, closers };
}

// Observe the actual production Worker. Tests never replace its database,
// implementation or thread entry point; the lost-reply test only disrupts its
// return transport after a real committed operation.
function observeNextWorker(t, onMessage = () => {}) {
  let worker, hasStarted = false;
  const started = new Promise((fulfill, reject) => {
    const observe = value => {
      worker = value;
      value.prependListener('message', message => {
        onMessage(message, value);
        if (message?.type === 'started') { hasStarted = true; fulfill(value); }
      });
      value.once('error', reject);
      value.once('exit', () => { if (!hasStarted) reject(new Error('Worker exited before it started')); });
    };
    process.once('worker', observe);
    t.after(() => process.off('worker', observe));
  });
  return { started, get worker() { return worker; } };
}

test('host reserves two worker slots before any await, rejects excess work and releases both slots', async t => {
  const f = await fixture(t);
  const first = f.tasks.run({ kind: 'inspect', path: f.file }, f.scratch);
  const second = f.tasks.run({ kind: 'inspect', path: f.file }, f.scratch);
  await assert.rejects(f.tasks.run({ kind: 'inspect', path: f.file }, f.scratch), code('BACKUP_BUSY'));
  const previews = await Promise.all([first, second]);
  assert.deepEqual(previews.map(value => value.project.id), [f.project.id, f.project.id]);
  assert.deepEqual(await readdir(f.scratch), []);
  assert.equal((await f.tasks.run({ kind: 'inspect', path: f.file }, f.scratch)).project.id, f.project.id);
});

test('aborted-before-dispatch and closed hosts start no worker and leave no scratch', async t => {
  const f = await fixture(t), stop = new AbortController(); stop.abort(); let workers = 0;
  const observe = () => { workers++; }; process.on('worker', observe); t.after(() => process.off('worker', observe));
  await assert.rejects(f.tasks.run({ kind: 'inspect', path: f.file }, f.scratch, stop.signal), code('BACKUP_CANCELLED'));
  await f.tasks.close();
  await assert.rejects(f.tasks.run({ kind: 'inspect', path: f.file }, f.scratch), code('APP_CLOSING'));
  assert.equal(workers, 0); assert.deepEqual(await readdir(f.scratch), []);
});

for (const action of ['cancel', 'close']) test(`host ${action} stops a started read worker before cleaning its private files`, async t => {
  const f = await fixture(t), stop = new AbortController(), original = await readFile(f.file);
  let closing;
  const observed = observeNextWorker(t, message => {
    if (message.type === 'started') {
      if (action === 'cancel') stop.abort(); else closing = f.tasks.close();
    }
  });
  const rejected = assert.rejects(f.tasks.run({ kind: 'inspect', path: f.file }, f.scratch, stop.signal), code('BACKUP_CANCELLED'));
  const worker = await observed.started; await rejected; await closing;
  assert.equal(worker.threadId, -1); assert.deepEqual(await readdir(f.scratch), []);
  assert.deepEqual(await readFile(f.file), original); assert.deepEqual(f.target.listProjects(), []);
  if (action === 'cancel') assert.equal((await f.tasks.run({ kind: 'inspect', path: f.file }, f.scratch)).project.id, f.project.id);
});

test('host close and caller cancellation drain a dispatched restore through its real worker', async t => {
  const f = await fixture(t), stop = new AbortController(); let closing, closed = false, resultReceived = false;
  const observed = observeNextWorker(t, message => {
    if (message.type === 'started') { stop.abort(); closing = f.tasks.close().then(() => { closed = true; }); }
    if (message.type === 'result') { resultReceived = true; assert.equal(closed, false); }
  });
  const operation = f.tasks.run({ kind: 'restore', path: f.file, options: { mode: 'import' } }, f.scratch, stop.signal);
  await observed.started; const result = await operation; await closing;
  assert.equal(result.projectId, f.project.id); assert.equal(resultReceived, true); assert.equal(closed, true);
  assert.equal(observed.worker.threadId, -1); assert.deepEqual(await readdir(f.scratch), []);
  assert.deepEqual(f.target.getManuscriptSourceBytes(f.project.id, f.target.listManuscriptSources(f.project.id)[0].id),
    f.source.getManuscriptSourceBytes(f.project.id, f.source.listManuscriptSources(f.project.id)[0].id));
});

test('lost worker reply after COMMIT reports unknown and leaves an inspectable, recoverable whole project', async t => {
  const f = await fixture(t);
  await f.tasks.run({ kind: 'restore', path: f.file, options: { mode: 'import' } }, f.scratch);
  f.target.updatePolicy(f.project.id, { ...f.project.policy, maxRevisions: 8 });
  const beforePolicy = f.target.getProject(f.project.id).policyHash, before = f.target.getRestoration(f.project.id).fingerprint;
  let lostCommittedReply = false;
  observeNextWorker(t, (message, worker) => {
    if (message.type === 'result') {
      lostCommittedReply = true;
      // Remove the acknowledgement before BackupTasks can receive it, then
      // simulate a disconnected worker transport. The database is untouched.
      message.type = 'lost-reply'; void worker.terminate();
    }
  });
  await assert.rejects(f.tasks.run({ kind: 'restore', path: f.file, options: { mode: 'replace', expectedProjectFingerprint: before } }, f.scratch), code('BACKUP_OUTCOME_UNKNOWN'));
  assert.equal(lostCommittedReply, true); assert.equal(f.target.getProject(f.project.id).policyHash, f.project.policyHash);
  assert.deepEqual(await readdir(f.scratch), []);
  const state = await f.tasks.run({ kind: 'points', projectId: f.project.id }, f.scratch);
  assert.equal(state.points.length, 1); assert.notEqual(state.restoration.fingerprint, before);
  await f.tasks.run({ kind: 'restore-point', projectId: f.project.id, pointId: state.points[0].id,
    options: { expectedProjectFingerprint: state.restoration.fingerprint } }, f.scratch);
  assert.equal(f.target.getProject(f.project.id).policyHash, beforePolicy);
});

for (const conflict of [false, true]) test(`parent scratch cleanup failure ${conflict ? 'preserves a known rejection' : 'reports unknown after a real commit'}`, async t => {
  const f = await fixture(t);
  if (conflict) await f.tasks.run({ kind: 'restore', path: f.file, options: { mode: 'import' } }, f.scratch);
  const before = conflict ? f.target.getRestoration(f.project.id).fingerprint : null;
  const originalRm = filesystem.rmdirSync; let failed = false;
  filesystem.rmdirSync = path => {
    if (!failed && dirname(String(path)) === f.scratch) { failed = true; throw Object.assign(new Error('PRIVATE_CLEANUP_CANARY'), { code: 'EBUSY' }); }
    return originalRm(path);
  }; syncBuiltinESMExports();
  try {
    await assert.rejects(f.tasks.run({ kind: 'restore', path: f.file, options: { mode: 'import' } }, f.scratch), error => {
      assert.equal(error.code, conflict ? 'BACKUP_PROJECT_CONFLICT' : 'BACKUP_OUTCOME_UNKNOWN');
      assert.ok(!error.message.includes('PRIVATE_CLEANUP_CANARY')); return true;
    });
  } finally { filesystem.rmdirSync = originalRm; syncBuiltinESMExports(); }
  assert.equal(failed, true); assert.equal(f.target.getProject(f.project.id).id, f.project.id);
  if (conflict) assert.equal(f.target.getRestoration(f.project.id).fingerprint, before);
});

test('manager cancels real inspection work, retires its ticket, consumes once and cleans uploads on close', async t => {
  const f = await fixture(t), manager = new BackupManager(f.target), payload = await readFile(f.file);
  const server = createServer(async (request, response) => {
    try { const value = await manager.inspect(request, new AbortController().signal); response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value)); }
    catch (error) { response.writeHead(400, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ code: error.code })); }
  });
  await new Promise(done => server.listen(0, '127.0.0.1', done));
  f.closers.unshift(async () => { await manager.close(); await new Promise((done, reject) => server.close(error => error ? reject(error) : done())); });
  const upload = async id => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/`, { method: 'POST',
      headers: { 'X-Novel-Inspection': id, 'Content-Type': 'application/octet-stream' }, body: payload });
    return { status: response.status, body: await response.json() };
  };
  const cancelled = randomUUID(); let cancellation;
  observeNextWorker(t, message => { if (message.type === 'started') cancellation = manager.cancel(cancelled); });
  assert.deepEqual(await upload(cancelled), { status: 400, body: { code: 'BACKUP_CANCELLED' } }); await cancellation;
  assert.deepEqual(await upload(cancelled), { status: 400, body: { code: 'BACKUP_INSPECTION_EXPIRED' } });
  const id = randomUUID(), inspected = await upload(id); assert.equal(inspected.status, 200);
  let privateDirectory, consumedPath;
  const imported = await manager.consume(id, (path, preview) => {
    consumedPath = path; privateDirectory = dirname(path); assert.equal(preview.project.id, f.project.id);
    return manager.restore(path, { mode: 'import' });
  });
  assert.equal(imported.projectId, f.project.id); await assert.rejects(stat(consumedPath), code('ENOENT'));
  await assert.rejects(manager.consume(id, () => assert.fail('Consumed tickets cannot run twice')), code('BACKUP_INSPECTION_EXPIRED'));
  // A consumed upload cleanup failure happens after a real replacement has
  // committed. It must not claim rollback, and close must retry the orphan.
  f.target.updatePolicy(f.project.id, { ...f.project.policy, maxRevisions: 8 });
  const replacement = randomUUID(); assert.equal((await upload(replacement)).status, 200);
  const originalRm = filesystem.unlinkSync; let failed = false;
  try {
    await assert.rejects(manager.consume(replacement, (path, preview) => {
      filesystem.unlinkSync = removing => {
        if (!failed && String(removing) === path) { failed = true; throw Object.assign(new Error('PRIVATE_UPLOAD_CLEANUP_CANARY'), { code: 'EBUSY' }); }
        return originalRm(removing);
      }; syncBuiltinESMExports();
      return manager.restore(path, { mode: 'replace', expectedProjectFingerprint: preview.target.fingerprint });
    }), error => { assert.equal(error.code, 'BACKUP_OUTCOME_UNKNOWN'); assert.ok(!error.message.includes('PRIVATE_UPLOAD_CLEANUP_CANARY')); return true; });
  } finally { filesystem.unlinkSync = originalRm; syncBuiltinESMExports(); }
  assert.equal(failed, true); assert.equal(f.target.getProject(f.project.id).policyHash, f.project.policyHash);
  const other = randomUUID(); assert.equal((await upload(other)).status, 200);
  assert.equal((await readdir(privateDirectory)).length, 2);
  await manager.close(); await assert.rejects(stat(privateDirectory), code('ENOENT'));
  await assert.rejects(manager.restore(f.file, { mode: 'import' }), code('APP_CLOSING'));
});
