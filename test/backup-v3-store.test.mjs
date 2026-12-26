import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { BACKUP_TABLES } from '../dist/backup/projection.js';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { BACKUP_BLOCK_FORMAT, BACKUP_BLOCK_MAGIC, decodeBackupBlockFile, measureBackupBlockRecord } from '../dist/backup/block-codec.js';
import { backupRecordText } from './helpers/backup-records.mjs';

const root = resolve('.test-runs/backup-v3-store'), code = expected => error => error?.code === expected;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
function fixture(t) {
  mkdirSync(root, { recursive: true }); const directory = mkdtempSync(join(root, 'case-')), stores = [], databases = [];
  const openStore = name => { const store = new NovelStore(join(directory, name)); stores.push(store); return store; };
  const store = openStore('source.sqlite'), project = store.createProject({ title: '逐记录完整备份', brief: '纯机制夹具，原件与历史均须完整保留。', genres: ['悬疑'] });
  t.after(() => {
    for (const db of databases) db.close(); for (const item of stores) item.close();
    const child = relative(root, directory); assert.ok(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true });
  });
  return { directory, store, project, openStore, databases, options: { scratchDirectory: directory } };
}
async function legacyFile(f, source, name = 'legacy') {
  const spool = join(f.directory, name + '.jsonl'), path = join(f.directory, name + '.gz'); let writer;
  await decodeBackupBlockFile(source, { onHeader(header) { writer = createBackupSpool(spool, { ...header, format: 'novelcreater-project-v2' }); }, onRow(table, row) { writer.write(table, row); } });
  writer.finish(); await encodeBackupFile(spool, path); return path;
}
function interceptStage(t, observe) {
  const original = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function(sql) {
    const result = original.call(this, sql);
    if (sql === 'BEGIN; PRAGMA defer_foreign_keys=ON;') {
      const path = this.prepare('PRAGMA database_list').all().find(row => row.name === 'main').file;
      if (basename(path).startsWith('novel-backup-')) observe(this, path, original);
    }
    return result;
  };
  t.after(() => { DatabaseSync.prototype.exec = original; });
}

test('production v3 physical bytes equal shared per-record measurement and contain only portable rows', async t => {
  const f = fixture(t), path = join(f.directory, 'new.novelbackup');
  f.store.saveMaterial(f.project.id, { filename: '设定.txt', format: 'txt', encoding: 'utf-8', title: '原始设定', sourceNote: '纯生成', purpose: 'research', selected: false, hidden: false, rawBase64: Buffer.from('𠮷😀雨夜\r\n'.repeat(300)).toString('base64') });
  const metadata = await f.store.exportProjectBackupFile(f.project.id, path, f.options), bytes = readFileSync(path);
  const records = backupRecordText(bytes).trimEnd().split('\n').map(JSON.parse);
  const measured = Buffer.byteLength(BACKUP_BLOCK_MAGIC, 'ascii') + records.reduce((sum, record) => sum + measureBackupBlockRecord(record).frameBytes, 0);
  assert.equal(metadata.format, BACKUP_BLOCK_FORMAT); assert.equal(metadata.bytes, bytes.length); assert.equal(measured, bytes.length); assert.equal(metadata.hash, hash(bytes));
  assert.deepEqual(records[0].tables, [...BACKUP_TABLES]); assert.ok(records.every(record => !record.table || !record.table.startsWith('capacity_')));
  assert.equal((await f.store.inspectProjectBackupFile(path, f.options)).format, BACKUP_BLOCK_FORMAT);
  const target = f.openStore('target.sqlite'); await target.restoreProjectBackupFile(path, { mode: 'import' }, f.options);
  assert.deepEqual(target.listMaterials(f.project.id), f.store.listMaterials(f.project.id));
});

test('old v2 files still inspect/import and chunked v2 restore points survive the v3 switch', async t => {
  const f = fixture(t), path = join(f.directory, 'initial.novelbackup'); await f.store.exportProjectBackupFile(f.project.id, path, f.options);
  const legacy = await legacyFile(f, path), target = f.openStore('old-target.sqlite');
  assert.equal((await target.inspectProjectBackupFile(legacy, f.options)).format, 'novelcreater-project-v2');
  await target.restoreProjectBackupFile(legacy, { mode: 'import' }, f.options); assert.equal(target.getProject(f.project.id).policyHash, f.project.policyHash);
  target.updatePolicy(f.project.id, { ...f.project.policy, maxRevisions: 8 });
  // This is the exact historical v2 point storage layout, without re-encoding it
  // into v3 merely to make the compatibility test pass.
  const db = new DatabaseSync(target.databasePath); f.databases.push(db); const pointId = randomUUID(), data = readFileSync(legacy);
  db.prepare('INSERT INTO backup_restore_points VALUES (?,?,?,?,?,?,?)').run(pointId, f.project.id, '旧版恢复点', 123, 0, hash(data), '');
  db.prepare('INSERT INTO backup_restore_point_files VALUES (?,?,?,?)').run(pointId, data.length, Buffer.byteLength(backupRecordText(data)), 1);
  db.prepare('INSERT INTO backup_restore_point_chunks VALUES (?,?,?)').run(pointId, 0, data);
  const restored = await target.restoreProjectPointFile(f.project.id, pointId, { expectedProjectFingerprint: target.getRestoration(f.project.id).fingerprint }, f.options);
  assert.equal(target.getProject(f.project.id).policyHash, f.project.policyHash);
  const newChunks = db.prepare('SELECT data FROM backup_restore_point_chunks WHERE point_id=? ORDER BY sequence').all(restored.restorePointId);
  assert.ok(Buffer.concat(newChunks.map(row => row.data)).subarray(0, 8).equals(Buffer.from(BACKUP_BLOCK_MAGIC, 'ascii')));
});

test('production staging uses only fixed portable DDL and enforces the exact 2 GiB page cap before inserts', async t => {
  const f = fixture(t), db = new DatabaseSync(f.store.databasePath); f.databases.push(db);
  db.exec("CREATE TABLE host_private_cache(secret TEXT); CREATE INDEX private_cache_index ON host_private_cache(secret); CREATE TRIGGER private_cache_trigger AFTER INSERT ON host_private_cache BEGIN SELECT 1; END;");
  const path = join(f.directory, 'fixed-stage.novelbackup'); await f.store.exportProjectBackupFile(f.project.id, path, f.options); let observed = 0;
  interceptStage(t, stage => {
    observed++; const tables = stage.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => row.name);
    assert.deepEqual(tables, [...BACKUP_TABLES].sort()); assert.equal(stage.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE type='trigger'").get().n, 0);
    for (const [pragma, expected] of [['page_size',4096],['encoding','UTF-8'],['auto_vacuum',0],['max_page_count',524288],['journal_mode','delete'],['foreign_keys',1],['cache_size',-8192],['temp_store',1]])
      assert.equal(stage.prepare(`PRAGMA ${pragma}`).get()[pragma], expected, pragma);
  });
  await f.store.inspectProjectBackupFile(path, f.options); assert.equal(observed, 1);
  // Sync JSON uses the same fixed DDL and remains a bounded compatibility path.
  assert.equal(f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)).project.id, f.project.id);
});

test('real SQLite FULL during staging reports capacity and preserves the live project after automatic rollback', async t => {
  const f = fixture(t);
  f.store.saveMaterial(f.project.id, { filename: '体积.txt', format: 'txt', encoding: 'utf-8', title: '容量夹具', sourceNote: '纯生成', purpose: 'research', selected: false, hidden: false, rawBase64: Buffer.from('甲乙丙丁'.repeat(100_000)).toString('base64') });
  const path = join(f.directory, 'capacity.novelbackup'); await f.store.exportProjectBackupFile(f.project.id, path, f.options);
  const target = f.openStore('full-target.sqlite'), before = target.listProjects(), sample = new DatabaseSync(':memory:');
  const statementPrototype = Object.getPrototypeOf(sample.prepare('SELECT 1')), originalRun = statementPrototype.run; sample.close();
  let tightened = false, autoRolledBack = false, liveStage;
  interceptStage(t, stage => { const pages = stage.prepare('PRAGMA page_count').get().page_count; stage.prepare(`PRAGMA max_page_count=${pages + 4}`).get(); tightened = true; liveStage = stage; });
  statementPrototype.run = function(...args) {
    try { return originalRun.apply(this, args); }
    catch (error) {
      // Observe SQLite immediately, before the production catch can issue any rollback.
      if (error.code === 'ERR_SQLITE_ERROR' && (error.errcode & 255) === 13) autoRolledBack = liveStage?.isTransaction === false;
      throw error;
    }
  };
  try { await assert.rejects(target.restoreProjectBackupFile(path, { mode: 'import' }, f.options), code('BACKUP_TOO_LARGE')); }
  finally { statementPrototype.run = originalRun; }
  assert.equal(tightened, true); assert.equal(autoRolledBack, true); assert.deepEqual(target.listProjects(), before);
  assert.deepEqual(readdirSync(f.directory).filter(name => name.startsWith('novel-backup-')), []);
});

for (const format of ['v3','v2','v1']) test(`file sniff and ${format} decoder use the same opened input descriptor`, async t => {
  const f = fixture(t), first = join(f.directory, 'source.novelbackup'); await f.store.exportProjectBackupFile(f.project.id, first, f.options);
  const path = format === 'v3' ? first : format === 'v2' ? await legacyFile(f, first) : join(f.directory, 'old.json');
  if (format === 'v1') writeFileSync(path, f.store.exportProjectBackup(f.project.id));
  const originalOpen = fsPromises.open; let moved = false;
  fsPromises.open = async (...args) => {
    const handle = await originalOpen(...args);
    if (args[0] === path && args[1] === 'r') {
      const originalRead = handle.read.bind(handle);
      handle.read = async (...readArgs) => {
        const result = await originalRead(...readArgs);
        if (!moved && readArgs[3] === 0) { moved = true; renameSync(path, `${path}.moved`); writeFileSync(path, 'replacement-is-not-an-archive', { flag: 'wx' }); }
        return result;
      };
    }
    return handle;
  }; syncBuiltinESMExports();
  try { assert.equal((await f.store.inspectProjectBackupFile(path, f.options)).project.id, f.project.id); }
  finally { fsPromises.open = originalOpen; syncBuiltinESMExports(); }
  assert.equal(moved, true); assert.ok(existsSync(`${path}.moved`)); assert.equal(readFileSync(path,'utf8'), 'replacement-is-not-an-archive');
});
