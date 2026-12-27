import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { prepareDataDirectory, inspectLocalData, LOCAL_DATA_CONTRACTS } from '../dist/app/local-data.js';
import { startLocalWorkbench } from '../dist/app/local-workbench.js';
import { parseServeOptions, localStartupMessage } from '../dist/cli/serve-options.js';
import { acquireDataDirectoryLease } from '../dist/app/data-directory-lease.js';
import { NovelStore } from '../dist/core/store.js';

const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
const temp = () => mkdtempSync(join(root, 'local-data-'));
const hash = path => createHash('sha256').update(readFileSync(path)).digest('hex');
const database = (path, sql) => { const db = new DatabaseSync(path); try { db.exec(sql); } finally { db.close(); } };

test('serve options keep the source default and allow a stable absolute directory independent of program root', () => {
  const programA = resolve('program-a'), programB = resolve('program-b'), dataDir = resolve('.test-runs/中文 数据 𠀀');
  assert.equal(parseServeOptions([], programA, {}).dataDir, join(programA, '.local/app'));
  const selected = ['--data-dir', dataDir, '--port', '43210', '--copilot-client-id', 'fixture-client'];
  const a = parseServeOptions(selected, programA, {}), b = parseServeOptions(selected, programB, {});
  assert.equal(a.dataDir, b.dataDir); assert.notEqual(a.webRoot, b.webRoot); assert.equal(a.port, 43210);
  assert.equal(parseServeOptions([], programA, { NOVEL_COPILOT_CLIENT_ID: 'env-client' }).clientId, 'env-client');
  for (const input of [['--data-dir', 'relative'], ['--port', '0'], ['--port', '65536'], ['--port', '12oops'],
    ['--data-dir'], ['--port', '3210', '--port', '3211'], ['--arbitrary', 'value'], ['--copilot-client-id', 'contains spaces']]) {
    assert.throws(() => parseServeOptions(input, programA, {}));
  }
});

test('data paths support Chinese and supplementary characters but reject shared, relative, root and linked ancestors', () => {
  const directory = temp(), selected = join(directory, '中文 数据 𠀀', 'books');
  assert.equal(prepareDataDirectory(selected), selected); assert.deepEqual(inspectLocalData(selected), []);
  if (process.platform === 'win32') for (const input of ['\\drive-implicit', '/drive-implicit']) {
    assert.throws(() => prepareDataDirectory(input), { code: 'INVALID_DATA_PATH' });
  }
  for (const input of ['', '.', '\\\\remote\\share', '/', 'bad\0path']) assert.throws(() => prepareDataDirectory(input), { code: 'INVALID_DATA_PATH' });
  const outside = join(directory, 'outside'); mkdirSync(outside);
  const linked = join(directory, 'linked'); symlinkSync(outside, linked, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => prepareDataDirectory(join(linked, 'nested')), { code: 'INVALID_DATA_PATH' }); assert.equal(existsSync(join(outside, 'nested')), false);
  const absent = join(directory, 'absent'), broken = join(directory, 'dangling');
  symlinkSync(absent, broken, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => prepareDataDirectory(join(broken, 'nested')), { code: 'INVALID_DATA_PATH' }); assert.equal(existsSync(absent), false);
});

test('preflight reads only supported headers and leaves absent auth stores absent', async () => {
  const directory = temp(), webRoot = join(temp(), 'web'); mkdirSync(webRoot); writeFileSync(join(webRoot, 'index.html'), '<h1>fixture</h1>');
  const app = await startLocalWorkbench({ dataDir: directory, webRoot, port: 0 }); await app.close();
  const before = Object.fromEntries(readdirSync(directory).map(name => [name, hash(join(directory, name))]));
  const inspection = inspectLocalData(directory);
  assert.deepEqual(inspection.map(item => item.filename).sort(), ['novels.sqlite', 'author-desk.sqlite', 'connections.sqlite', 'local-models.sqlite', 'image-connections.sqlite', 'chatgpt-connections.sqlite', 'extension-secrets.sqlite'].sort());
  assert.ok(inspection.every(item => item.initialized && item.version === item.expectedVersion));
  for (const [name, digest] of Object.entries(before)) assert.equal(hash(join(directory, name)), digest);
  // SQLite read-only WAL readers may create coordination sidecars, but not modify main data.
  assert.ok(readdirSync(directory).filter(name => !Object.hasOwn(before, name)).every(name => /-(?:wal|shm)$/u.test(name)));
  assert.equal(existsSync(join(directory, 'chatgpt-auth.sqlite')), false); assert.equal(existsSync(join(directory, 'copilot-auth.sqlite')), false);
});

test('draft annotation migration is checkpointed, keeps earlier notes, and the next launch accepts the upgraded library', async () => {
  const dataDir = temp(), webRoot = temp(), file = join(dataDir, 'author-desk.sqlite');
  writeFileSync(join(webRoot, 'index.html'), '<h1>fixture</h1>');
  const options = { dataDir, webRoot, port: 0 };
  const fresh = await startLocalWorkbench(options); await fresh.close();
  database(file, `ALTER TABLE marks DROP COLUMN draftHash; PRAGMA user_version=1;
    INSERT INTO marks VALUES ('note', 'example', 0, 1, 'edition', 2, 4, '渡口', '第一处伏笔', 1);`);
  const migrated = await startLocalWorkbench(options);
  try {
    const { reasons } = JSON.parse(readFileSync(migrated.checkpoint.manifestPath, 'utf8'));
    assert.deepEqual(reasons, [{ filename: 'author-desk.sqlite', fromVersion: 1, toVersion: 2 }]);
  } finally { await migrated.close(); }
  const next = await startLocalWorkbench(options);
  try {
    assert.equal(next.checkpoint, null);
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      const note = db.prepare('SELECT note,draftHash FROM marks WHERE id=?').get('note');
      assert.equal(note.note, '第一处伏笔'); assert.equal(note.draftHash, null);
    } finally { db.close(); }
  } finally { await next.close(); }
});

test('every future database, including disabled Copilot and auth locks, stops all migrations and releases ownership', async () => {
  const webRoot = temp(); writeFileSync(join(webRoot, 'index.html'), '<h1>fixture</h1>');
  for (const contract of LOCAL_DATA_CONTRACTS) {
    const directory = temp(), novels = join(directory, 'novels.sqlite'), future = join(directory, contract.filename);
    const store = new NovelStore(novels); store.createProject({ title: '保持原样', genres: ['悬疑'], brief: '仅用于启动机制验证。' }); store.close();
    // A lower version header is a sentinel for attempted migration, not a historic schema fixture.
    database(novels, 'PRAGMA user_version=10;');
    database(future, `PRAGMA user_version=${contract.version + 1};`);
    const before = Object.fromEntries([...new Set([novels, future])].map(path => [path, hash(path)]));
    await assert.rejects(startLocalWorkbench({ dataDir: directory, webRoot, port: 0 }), { code: 'DATA_FORMAT_TOO_NEW' });
    for (const [path, digest] of Object.entries(before)) assert.equal(hash(path), digest, contract.filename);
    acquireDataDirectoryLease(directory).close();
    assert.equal(existsSync(join(directory, 'connections.sqlite')), contract.filename === 'connections.sqlite');
  }
});

test('foreign or corrupt managed files and orphan WAL are refused before initialization', () => {
  const foreign = temp(); database(join(foreign, 'connections.sqlite'), 'CREATE TABLE other_private_data(value TEXT);');
  const digest = hash(join(foreign, 'connections.sqlite'));
  assert.throws(() => inspectLocalData(foreign), { code: 'DATA_FORMAT_INVALID' }); assert.equal(hash(join(foreign, 'connections.sqlite')), digest);
  const corrupt = temp(); writeFileSync(join(corrupt, 'chatgpt-auth.sqlite'), 'not-a-database synthetic fixture');
  assert.throws(() => inspectLocalData(corrupt), { code: 'DATA_INSPECTION_FAILED' });
  const orphan = temp(); writeFileSync(join(orphan, 'novels.sqlite-wal'), 'orphan');
  assert.throws(() => inspectLocalData(orphan), { code: 'DATA_FORMAT_INVALID' }); assert.equal(existsSync(join(orphan, 'novels.sqlite')), false);
});

test('managed database and journal hardlink aliases cannot reach writable constructors', () => {
  for (const filename of ['connections.sqlite', 'novels.sqlite-wal']) {
    const directory = temp(), original = join(temp(), 'original'); writeFileSync(original, 'unchanged');
    linkSync(original, join(directory, filename));
    assert.throws(() => inspectLocalData(directory), { code: 'INVALID_DATA_PATH' }); assert.equal(readFileSync(original, 'utf8'), 'unchanged');
  }
});

test('a failed novel migration rolls back and closes its connection so the database is immediately exclusive', () => {
  const file = join(temp(), 'novels.sqlite'); database(file, 'CREATE TABLE projects (incompatible TEXT); PRAGMA user_version=1;');
  assert.throws(() => new NovelStore(file));
  const db = new DatabaseSync(file, { timeout: 0 });
  try {
    db.exec('BEGIN EXCLUSIVE'); assert.equal(db.prepare('PRAGMA user_version').get().user_version, 1);
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table'").all().map(row => row.name), ['projects']);
    db.exec('ROLLBACK'); assert.equal(db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode, 'delete');
  } finally { db.close(); }
});

test('startup messages classify actionable failures without echoing raw errors or claiming blanket rollback', () => {
  assert.match(localStartupMessage({ code: 'DATA_DIRECTORY_IN_USE' }), /更换端口/u);
  assert.match(localStartupMessage({ code: 'DATA_FORMAT_TOO_NEW' }), /没有执行数据库迁移/u);
  assert.match(localStartupMessage({ code: 'EADDRINUSE' }), /--port/u);
  const message = localStartupMessage(new Error('secret-canary'));
  assert.ok(!message.includes('secret-canary')); assert.ok(!message.includes('稿件保持不变'));
});
