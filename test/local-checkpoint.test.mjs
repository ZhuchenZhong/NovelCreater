import assert from 'node:assert/strict';
import test from 'node:test';
import { fork, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { NovelStore } from '../dist/core/store.js';
import { acquireDataDirectoryLease } from '../dist/app/data-directory-lease.js';
import { inspectLocalData, LOCAL_DATA_CONTRACTS } from '../dist/app/local-data.js';
import { createMigrationCheckpoint } from '../dist/app/local-checkpoint.js';

const filenameThis = fileURLToPath(import.meta.url), testRoot = resolve(dirname(filenameThis), '..', '.test-runs');
const marker = 'opaque-credential-mechanism-canary-do-not-decrypt';
const sourceValue = 'committed-only-in-source-wal';
const busy = error => typeof error.errcode === 'number' && [5, 6].includes(error.errcode & 0xff);
const hash = filename => createHash('sha256').update(readFileSync(filename)).digest('hex');
const environment = () => Object.fromEntries(['SystemRoot', 'WINDIR', 'TEMP', 'TMP'].filter(key => process.env[key]).map(key => [key, process.env[key]]));

function sqlite(filename, action, options = {}) {
  const db = new DatabaseSync(filename, options);
  try { return action(db); } finally { db.close(); }
}
function seedContract(dataDir, name) {
  const contract = LOCAL_DATA_CONTRACTS.find(c => c.filename === name);
  assert.ok(contract);
  sqlite(join(dataDir, name), db => {
    for (const table of contract.requiredTables) db.exec(`CREATE TABLE ${table} (mechanism_value TEXT);`);
    db.exec(`PRAGMA application_id=${contract.applicationId}; PRAGMA user_version=${contract.version};`);
    if (contract.requiredTables.length) db.prepare(`INSERT INTO ${contract.requiredTables[0]} VALUES (?)`).run(marker);
  });
}
function initializedNovel(dataDir, large = false) {
  const filename = join(dataDir, 'novels.sqlite'), store = new NovelStore(filename);
  try { store.createProject({ title: '迁移快照机制夹具', brief: '不代表历史版本的完整schema或文学质量。', genres: ['机制测试'] }); }
  finally { store.close(); }
  const writer = new DatabaseSync(filename);
  // A lower header tests migration protection, not a claim of a historic schema fixture.
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=10; CREATE TABLE checkpoint_payload(value BLOB);');
  writer.prepare('INSERT INTO checkpoint_payload VALUES (?)').run(sourceValue);
  if (large) writer.exec('INSERT INTO checkpoint_payload VALUES (zeroblob(2097152));');
  return writer;
}
function fixture(t, { novel = true, all = false, large = false } = {}) {
  mkdirSync(testRoot, { recursive: true });
  const dataDir = mkdtempSync(join(testRoot, 'local-checkpoint-')), resources = [], children = [];
  const f = { dataDir, resources, children, root: join(dataDir, '.local-checkpoints'),
    options(extra = {}) { return { dataDir, inspection: inspectLocalData(dataDir), applicationVersion: '0.0.0-checkpoint-test', ...extra }; },
    checkpoint(extra = {}) { return createMigrationCheckpoint(this.options(extra)); },
    lease() { const lease = acquireDataDirectoryLease(dataDir); resources.push(() => lease.close()); return lease; },
    directories() { return existsSync(this.root) ? readdirSync(this.root).filter(name => lstatSync(join(this.root, name)).isDirectory()).map(name => join(this.root, name)) : []; },
    complete() { return this.directories().filter(dir => existsSync(join(dir, 'COMPLETE'))); },
  };
  if (novel) { const writer = initializedNovel(dataDir, large); resources.push(() => writer.close()); f.writer = writer; }
  if (all) for (const contract of LOCAL_DATA_CONTRACTS) if (contract.filename !== 'novels.sqlite') seedContract(dataDir, contract.filename);
  t.after(async () => {
    try {
      for (const child of children) {
        if (child.process.exitCode === null && child.process.signalCode === null) child.process.kill('SIGKILL');
        await child.exited;
      }
      for (const close of resources.reverse()) close();
    } finally {
      const inside = relative(testRoot, resolve(dataDir));
      assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
  return f;
}
function assertWritable(dataDir, filename) {
  sqlite(join(dataDir, filename), db => { db.exec('BEGIN IMMEDIATE; ROLLBACK;'); }, { timeout: 0 });
}
function child(f, mode, filename = '') {
  const processChild = fork(filenameThis, [mode, f.dataDir, filename], { env: environment(), execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const messages = [], waiters = new Set(); let ended = false;
  const handle = { process: processChild, messages,
    exited: new Promise(resolveExit => processChild.once('exit', (code, signal) => { ended = true; resolveExit({ code, signal }); for (const wake of waiters) wake(); })),
    wait(type) { return new Promise((resolveMessage, reject) => {
      const timeout = setTimeout(() => done(Error(`Child checkpoint barrier timed out: ${type}`)), 10_000);
      function done(error, value) { clearTimeout(timeout); waiters.delete(check); if (error) reject(error); else resolveMessage(value); }
      function check() { const value = messages.find(message => message.type === type); if (value) done(undefined, value); else if (ended) done(Error(`Child exited before ${type}`)); }
      waiters.add(check); check();
    }); },
  };
  processChild.on('message', message => { messages.push(message); for (const wake of [...waiters]) wake(); });
  f.children.push(handle); return handle;
}

if (process.argv[2] === '--hold-checkpoint-source') {
  const [, dataDir, filename] = process.argv.slice(2);
  const db = new DatabaseSync(join(dataDir, filename), { timeout: 0 });
  db.exec('BEGIN IMMEDIATE'); process.send({ type: 'locked' });
  await new Promise(resolveMessage => process.once('message', resolveMessage));
  db.exec('ROLLBACK'); db.close(); process.disconnect();
} else if (process.argv[2] === '--interrupt-checkpoint') {
  const dataDir = process.argv[3], lease = acquireDataDirectoryLease(dataDir);
  await createMigrationCheckpoint({ dataDir, inspection: inspectLocalData(dataDir), applicationVersion: '0.0.0-checkpoint-test', onProgress(progress) {
    // A real backup step has copied pages. Freeze only this test child so the parent
    // can kill a genuinely interrupted process while its SQLite fences are held.
    process.send({ type: 'copying', ...progress });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
  } });
  lease.close(); process.disconnect();
} else {
  test('new, current and uninitialized zero-byte stores do not trigger migration checkpoints', async t => {
    const f = fixture(t, { novel: false }); f.lease();
    assert.equal(await f.checkpoint(), null); assert.equal(existsSync(f.root), false);
    writeFileSync(join(f.dataDir, 'connections.sqlite'), '');
    assert.equal(await f.checkpoint(), null); assert.equal(lstatSync(join(f.dataDir, 'connections.sqlite')).size, 0);
    const store = new NovelStore(join(f.dataDir, 'novels.sqlite')); store.close();
    assert.equal(await f.checkpoint(), null); assert.equal(existsSync(f.root), false);
  });

  test('checkpoint includes committed WAL state, all existing managed files and verified opaque credential archives', async t => {
    const f = fixture(t, { all: true }); f.lease();
    assert.ok(lstatSync(join(f.dataDir, 'novels.sqlite-wal')).size > 0);
    assert.equal(readFileSync(join(f.dataDir, 'novels.sqlite')).includes(Buffer.from(sourceValue)), false);
    const result = await f.checkpoint(), manifestText = readFileSync(result.manifestPath, 'utf8'), manifest = JSON.parse(manifestText);
    const complete = JSON.parse(readFileSync(join(result.directory, 'COMPLETE'), 'utf8'));
    assert.equal(complete.manifestSha256, hash(result.manifestPath)); assert.equal(complete.id, manifest.id);
    assert.equal(manifest.sourceDataDir, f.dataDir); assert.equal(manifest.nodeVersion, process.versions.node);
    assert.equal(manifest.applicationVersion, '0.0.0-checkpoint-test'); assert.equal(manifest.automaticRestore, false); assert.equal(manifest.credentialReplay, 'not-authorized');
    assert.deepEqual(manifest.reasons, [{ filename: 'novels.sqlite', fromVersion: 10, toVersion: 50 }]);
    assert.equal(manifestText.includes(marker), false); assert.equal(manifestText.includes(sourceValue), false);
    assert.equal(manifest.files.length, LOCAL_DATA_CONTRACTS.length); assert.ok(manifest.files.every(file => file.present));
    for (const file of manifest.files) {
      const path = join(result.directory, file.backupPath);
      assert.equal(hash(path), file.sha256); assert.equal(lstatSync(path).size, file.bytes);
      sqlite(path, db => {
        assert.equal(db.prepare('PRAGMA quick_check').get().quick_check, 'ok');
        assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'delete');
        assert.equal(db.prepare('PRAGMA user_version').get().user_version, file.sourceVersion);
      }, { readOnly: true });
      assert.equal(existsSync(`${path}-wal`), false); assert.equal(existsSync(`${path}-shm`), false);
    }
    const novel = manifest.files.find(file => file.filename === 'novels.sqlite');
    sqlite(join(result.directory, novel.backupPath), db => assert.equal(db.prepare('SELECT value FROM checkpoint_payload').get().value, sourceValue), { readOnly: true });
    for (const name of ['chatgpt-auth.sqlite', 'copilot-auth.sqlite', 'connections.sqlite', 'image-connections.sqlite', 'extension-secrets.sqlite']) {
      const entry = manifest.files.find(file => file.filename === name);
      assert.equal(entry.restorePolicy, 'credential-archive-only');
      assert.equal(readFileSync(join(result.directory, entry.backupPath)).includes(Buffer.from(marker)), true);
    }
    assert.equal(f.writer.prepare('PRAGMA user_version').get().user_version, 10);
  });

  test('a migration archives logical empty files separately from absent optional databases', async t => {
    const f = fixture(t); f.lease(); writeFileSync(join(f.dataDir, 'connections.sqlite'), '');
    const result = await f.checkpoint(), manifest = JSON.parse(readFileSync(result.manifestPath, 'utf8'));
    const empty = manifest.files.find(file => file.filename === 'connections.sqlite');
    assert.equal(empty.present, true); assert.equal(empty.initialized, false); assert.equal(empty.sourceVersion, 0);
    assert.equal(empty.sourceMainBytes, 0); assert.ok(empty.bytes >= 512);
    assert.equal(lstatSync(join(f.dataDir, 'connections.sqlite')).size, 0, 'Taking a write fence must not initialize a zero-byte source');
    for (const entry of manifest.files.filter(file => !file.present)) {
      assert.equal(existsSync(join(f.dataDir, entry.filename)), false); assert.equal(Object.hasOwn(entry, 'backupPath'), false);
    }
    assert.equal(manifest.files.filter(file => !file.present).length, LOCAL_DATA_CONTRACTS.length - 2);
  });

  test('a writer in another process blocks checkpoint before any copy and acquired earlier fences are released', async t => {
    const f = fixture(t, { all: true }); f.lease();
    const last = LOCAL_DATA_CONTRACTS.at(-1).filename, holder = child(f, '--hold-checkpoint-source', last);
    await holder.wait('locked');
    await assert.rejects(f.checkpoint(), { code: 'CHECKPOINT_BUSY' });
    assert.equal(existsSync(f.root), false);
    assertWritable(f.dataDir, 'novels.sqlite'); assertWritable(f.dataDir, 'connections.sqlite');
    holder.process.send({ type: 'release' }); assert.deepEqual(await holder.exited, { code: 0, signal: null });
    assertWritable(f.dataDir, last);
    assert.ok(await f.checkpoint()); assert.equal(f.complete().length, 1);
  });

  test('all existing databases are write-fenced before the first real SQLite backup progress callback', async t => {
    const f = fixture(t, { all: true, large: true }); f.lease(); let observed = false;
    const result = await f.checkpoint({ onProgress(progress) {
      if (observed) return; observed = true;
      assert.equal(progress.filename, 'novels.sqlite'); assert.ok(progress.remainingPages > 0 && progress.remainingPages < progress.totalPages);
      for (const contract of LOCAL_DATA_CONTRACTS) {
        sqlite(join(f.dataDir, contract.filename), db => assert.throws(() => db.exec('BEGIN IMMEDIATE'), busy), { timeout: 0 });
      }
    } });
    assert.equal(observed, true); assert.ok(result);
    for (const contract of LOCAL_DATA_CONTRACTS) assertWritable(f.dataDir, contract.filename);
  });

  test('abort during real backup leaves no completion marker and preserves an earlier completed checkpoint', async t => {
    const f = fixture(t, { large: true }); f.lease();
    const first = await f.checkpoint(), previous = hash(first.manifestPath), abort = new AbortController(); let observed = false;
    await assert.rejects(f.checkpoint({ signal: abort.signal, onProgress(progress) {
      observed = true; assert.ok(progress.remainingPages > 0 && progress.remainingPages < progress.totalPages); abort.abort();
    } }), { code: 'CHECKPOINT_CANCELLED' });
    assert.equal(observed, true); assert.deepEqual(f.complete(), [first.directory]); assert.equal(hash(first.manifestPath), previous);
    assert.ok(f.directories().some(dir => dir.endsWith('.partial') && !existsSync(join(dir, 'COMPLETE'))));
    assertWritable(f.dataDir, 'novels.sqlite'); assert.equal(f.writer.prepare('PRAGMA user_version').get().user_version, 10);
  });

  test('progress observer errors are sanitized and a real manifest write collision never publishes COMPLETE', async t => {
    const f = fixture(t, { large: true }); f.lease();
    await assert.rejects(f.checkpoint({ onProgress() { throw Error(marker); } }), error => error.code === 'CHECKPOINT_FAILED' && !error.message.includes(marker) && error.cause === undefined);
    let collided = false, collisionPath;
    const previousAttempts = new Set(f.directories());
    await assert.rejects(f.checkpoint({ onProgress() {
      if (collided) return; collided = true;
      const active = f.directories().find(dir => !previousAttempts.has(dir));
      assert.ok(active); collisionPath = join(active, 'manifest.json');
      writeFileSync(collisionPath, 'collision-fixture', { flag: 'wx' });
    } }), { code: 'CHECKPOINT_FAILED' });
    assert.equal(collided, true); assert.equal(readFileSync(collisionPath, 'utf8'), 'collision-fixture');
    assert.deepEqual(f.complete(), []); assertWritable(f.dataDir, 'novels.sqlite');
  });

  test('a newly created formerly absent managed database during backup prevents completion', async t => {
    const f = fixture(t, { large: true }); f.lease(); let created = false;
    await assert.rejects(f.checkpoint({ onProgress() {
      if (!created) { created = true; seedContract(f.dataDir, 'copilot-auth.sqlite'); }
    } }), { code: 'CHECKPOINT_SOURCE_CHANGED' });
    assert.equal(created, true); assert.deepEqual(f.complete(), []);
    assertWritable(f.dataDir, 'novels.sqlite'); assertWritable(f.dataDir, 'copilot-auth.sqlite');
  });

  test('a killed process in a real backup cannot leave a complete snapshot or retain source and directory locks', async t => {
    const f = fixture(t, { large: true });
    const copying = child(f, '--interrupt-checkpoint'), progress = await copying.wait('copying');
    assert.ok(progress.remainingPages > 0 && progress.remainingPages < progress.totalPages);
    copying.process.kill('SIGKILL'); await copying.exited;
    assert.deepEqual(f.complete(), []); assert.ok(f.directories().some(dir => dir.endsWith('.partial')));
    f.lease(); assertWritable(f.dataDir, 'novels.sqlite');
    const result = await f.checkpoint(); assert.ok(result); assert.equal(f.complete().length, 1);
    assert.equal(f.writer.prepare('PRAGMA user_version').get().user_version, 10);
  });

  test('checkpoint folders are private before data is written and invalid destination entries fail closed', async t => {
    const f = fixture(t); f.lease(); writeFileSync(f.root, 'not-a-directory');
    await assert.rejects(f.checkpoint(), { code: 'CHECKPOINT_INVALID_INPUT' }); assertWritable(f.dataDir, 'novels.sqlite');
    const privateFixture = fixture(t); privateFixture.lease(); const result = await privateFixture.checkpoint();
    if (process.platform === 'win32') {
      const script = "$p=[Console]::In.ReadToEnd()|ConvertFrom-Json;$a=Get-Acl -LiteralPath $p.path;$u=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;@{protected=$a.AreAccessRulesProtected;owner=$a.GetOwner([Security.Principal.SecurityIdentifier]).Value;current=$u;rules=@($a.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])|ForEach-Object {@{sid=$_.IdentityReference.Value;inherited=$_.IsInherited}})}|ConvertTo-Json -Depth 4 -Compress";
      const inspected = spawnSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), ['-NoProfile', '-NonInteractive', '-Command', script],
        { env: environment(), windowsHide: true, input: JSON.stringify({ path: result.directory }), encoding: 'utf8' });
      assert.equal(inspected.status, 0); const acl = JSON.parse(inspected.stdout);
      assert.equal(acl.protected, true); assert.equal(acl.owner, acl.current);
      assert.ok(acl.rules.length >= 1 && acl.rules.every(rule => !rule.inherited && [acl.current, 'S-1-5-18'].includes(rule.sid)));
    } else {
      assert.equal(lstatSync(result.directory).mode & 0o777, 0o700);
      assert.equal(lstatSync(result.manifestPath).mode & 0o777, 0o600);
    }
  });
}
