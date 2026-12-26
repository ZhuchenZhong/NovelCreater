import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { acquireDataDirectoryLease } from '../dist/app/data-directory-lease.js';

const root = resolve('.test-runs'), applicationId = 0x4e43444c, filename = '.novelcreater-instance.sqlite';
function fixture(t) {
  mkdirSync(root, { recursive: true }); const directory = realpathSync.native(mkdtempSync(join(root, 'data-directory-lease-')));
  const children = [], leases = [];
  t.after(async () => {
    for (const child of children) if (!child.ended) child.process.kill('SIGKILL');
    await Promise.all(children.map(child => child.exit));
    for (const lease of leases.reverse()) lease.close();
    const inside = relative(root, resolve(directory));
    assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(directory, { recursive: true, force: true });
  });
  return { directory, acquire(path = directory) { const lease = acquireDataDirectoryLease(path); leases.push(lease); return lease; }, child(path = directory) {
    const processChild = fork(resolve('test/helpers/data-directory-lease-process.mjs'), [path], { execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    const messages = [], waiters = new Set();
    const handle = { process: processChild, ended: false, exit: undefined,
      wait(state) { return new Promise((done, reject) => {
        const states = Array.isArray(state) ? state : [state];
        const timer = setTimeout(() => finish(new Error(`Timed out waiting for ${state}`)), 10000);
        const finish = error => { clearTimeout(timer); waiters.delete(check); error ? reject(error) : done(messages.find(message => states.includes(message.state))); };
        const check = () => { if (messages.some(message => states.includes(message.state))) finish(); else if (handle.ended) finish(new Error('Child exited before expected message')); };
        waiters.add(check); check();
      }); },
    };
    handle.exit = new Promise(done => processChild.once('close', () => { handle.ended = true; for (const check of [...waiters]) check(); done(); }));
    processChild.on('message', message => { messages.push(message); for (const check of [...waiters]) check(); });
    // Drain diagnostic output without printing any host-specific paths or messages.
    processChild.stderr.resume(); children.push(handle); return handle;
  } };
}

test('an existing local directory has an idempotent lease with a durable, empty lock header', t => {
  const f = fixture(t), owner = f.acquire();
  assert.throws(() => f.acquire(), { code: 'DATA_DIRECTORY_IN_USE' });
  const db = new DatabaseSync(join(f.directory, filename), { readOnly: true });
  try {
    assert.equal(db.prepare('PRAGMA application_id').get().application_id, applicationId);
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all(), []);
  } finally { db.close(); }
  owner.close(); owner.close(); assert.ok(existsSync(join(f.directory, filename))); f.acquire().close();
});

test('real processes cannot own one directory concurrently and graceful release admits another', async t => {
  const f = fixture(t), holder = f.child(); await holder.wait('acquired');
  const contender = f.child(); assert.equal((await contender.wait('failed')).code, 'DATA_DIRECTORY_IN_USE'); await contender.exit;
  holder.process.send('close'); await holder.wait('closed'); await holder.exit;
  const next = f.child(); await next.wait('acquired'); next.process.send('close'); await next.exit;
});

test('killing a real holder releases the OS lock without deleting its file or trusting a PID', async t => {
  const f = fixture(t), holder = f.child(); await holder.wait('acquired');
  holder.process.kill('SIGKILL'); await holder.exit;
  assert.ok(existsSync(join(f.directory, filename)));
  const next = f.child(); await next.wait('acquired'); next.process.send('close'); await next.exit;
});

test('separate data directories can be owned by different real processes', async t => {
  const f = fixture(t), other = join(f.directory, 'other'); mkdirSync(other);
  const one = f.child(), two = f.child(other); await Promise.all([one.wait('acquired'), two.wait('acquired')]);
  one.process.send('close'); two.process.send('close'); await Promise.all([one.exit, two.exit]);
});

test('six fresh initializers produce exactly one successful owner', async t => {
  const f = fixture(t), children = Array.from({ length: 6 }, () => f.child());
  const results = await Promise.all(children.map(async child => {
    const message = await child.wait(['acquired', 'failed']);
    return { child, acquired: message.state === 'acquired', code: message.code };
  }));
  assert.equal(results.filter(result => result.acquired).length, 1);
  for (const result of results) if (!result.acquired) assert.equal(result.code, 'DATA_DIRECTORY_IN_USE');
  const winner = results.find(result => result.acquired).child; winner.process.send('close'); await Promise.all(children.map(child => child.exit));
});

test('foreign, future, populated and non-SQLite lock files fail without modifying existing bytes', t => {
  const f = fixture(t);
  const cases = [
    `PRAGMA application_id=123; PRAGMA user_version=1;`,
    `PRAGMA application_id=${applicationId}; PRAGMA user_version=2;`,
    `PRAGMA application_id=${applicationId}; PRAGMA user_version=1; CREATE TABLE unrelated(value TEXT); INSERT INTO unrelated VALUES('keep');`,
    `PRAGMA application_id=0; PRAGMA user_version=0; CREATE TABLE unrelated(value TEXT);`,
    `CREATE TABLE previous(id INTEGER PRIMARY KEY AUTOINCREMENT); DROP TABLE previous;`,
  ];
  for (const [index, sql] of cases.entries()) {
    const directory = join(f.directory, String(index)); mkdirSync(directory); const path = join(directory, filename);
    const db = new DatabaseSync(path); db.exec(sql); db.close(); const before = readFileSync(path);
    assert.throws(() => f.acquire(directory), { code: 'DATA_DIRECTORY_LOCK_FAILED' }); assert.deepEqual(readFileSync(path), before);
  }
  const broken = join(f.directory, 'broken'); mkdirSync(broken); const path = join(broken, filename); writeFileSync(path, 'not a SQLite database');
  const before = readFileSync(path); assert.throws(() => f.acquire(broken), { code: 'DATA_DIRECTORY_LOCK_FAILED' }); assert.deepEqual(readFileSync(path), before);
});

test('WAL lock databases and hardlink aliases are refused without conversion', t => {
  const f = fixture(t), wal = join(f.directory, 'wal'); mkdirSync(wal);
  const path = join(wal, filename), db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA application_id=${applicationId}; PRAGMA user_version=1;`); db.close();
  assert.throws(() => f.acquire(wal), { code: 'DATA_DIRECTORY_LOCK_FAILED' });
  const reopened = new DatabaseSync(path); assert.equal(reopened.prepare('PRAGMA journal_mode').get().journal_mode, 'wal'); reopened.close();
  const one = join(f.directory, 'one'), two = join(f.directory, 'two'); mkdirSync(one); mkdirSync(two);
  f.acquire(one).close(); linkSync(join(one, filename), join(two, filename));
  assert.throws(() => f.acquire(one), { code: 'DATA_DIRECTORY_LOCK_FAILED' }); assert.throws(() => f.acquire(two), { code: 'DATA_DIRECTORY_LOCK_FAILED' });
});

test('invalid or aliased directories are rejected before a lock file can be created', t => {
  const f = fixture(t), absent = join(f.directory, 'absent');
  for (const directory of [undefined, '', '.', absent, join(f.directory, 'plain-file')]) {
    assert.throws(() => acquireDataDirectoryLease(directory), { code: 'DATA_DIRECTORY_LOCK_FAILED' });
  }
  assert.deepEqual(readdirSync(f.directory), []);
  const plainFile = join(f.directory, 'plain-file'); writeFileSync(plainFile, 'keep');
  assert.throws(() => acquireDataDirectoryLease(plainFile), { code: 'DATA_DIRECTORY_LOCK_FAILED' }); assert.equal(readFileSync(plainFile, 'utf8'), 'keep');
  const target = join(f.directory, 'target'), alias = join(f.directory, 'alias'); mkdirSync(target);
  symlinkSync(target, alias, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => f.acquire(alias), { code: 'DATA_DIRECTORY_LOCK_FAILED' }); assert.deepEqual(readdirSync(target), []);
});

test('SQLite sidecar aliases, including dangling links, are rejected before the main file is opened', t => {
  const f = fixture(t), target = join(f.directory, 'target'); writeFileSync(target, 'keep');
  for (const suffix of ['-journal', '-wal', '-shm']) {
    const hard = join(f.directory, `hard${suffix}`); mkdirSync(hard);
    linkSync(target, join(hard, `${filename}${suffix}`));
    assert.throws(() => f.acquire(hard), { code: 'DATA_DIRECTORY_LOCK_FAILED' });
    assert.ok(!existsSync(join(hard, filename))); assert.equal(readFileSync(target, 'utf8'), 'keep');
    const dangling = join(f.directory, `dangling${suffix}`); mkdirSync(dangling);
    symlinkSync(join(f.directory, `absent${suffix}`), join(dangling, `${filename}${suffix}`), process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => f.acquire(dangling), { code: 'DATA_DIRECTORY_LOCK_FAILED' });
    assert.ok(!existsSync(join(dangling, filename))); assert.ok(!existsSync(join(f.directory, `absent${suffix}`)));
  }
});
