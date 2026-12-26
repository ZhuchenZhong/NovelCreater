import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { fork } from 'node:child_process';
import { NovelStore } from '../dist/core/store.js';
import { ProjectCapacityMeter } from '../dist/capacity/meter.js';
import { ExtensionPersistence } from '../dist/extensions/persistence.js';
import { BACKUP_TABLES } from '../dist/backup/projection.js';
import { BACKUP_BLOCK_FORMAT, createBackupBlockWriter, measureBackupBlockRecord } from '../dist/backup/block-codec.js';

const root = resolve('.test-runs'), code = expected => error => error?.code === expected;
function fixture(t) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'capacity-meter-')), stores = [], databases = [];
  const f = { dir, now: 10000 };
  f.open = (name = 'novels.sqlite', options = {}) => { const store = new NovelStore(join(dir, name), { now: () => f.now, ...options }); stores.push(store); return store; };
  f.db = name => { const db = new DatabaseSync(join(dir, name ?? 'novels.sqlite')); databases.push(db); return db; };
  f.store = f.open();
  t.after(() => { for (const db of databases) if (db.isOpen) db.close(); for (const store of stores) store.close();
    const inside = relative(root, dir); assert(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  return f;
}
const project = store => store.createProject({ title: '容量校验', brief: '真实存储与备份比对，无模型请求。', genres: ['悬疑'] });
const input = text => ({ filename: '材料.txt', title: '想法', sourceNote: '', format: 'txt', encoding: 'utf-8', purpose: 'research', selected: false, hidden: false,
  rawBase64: Buffer.from(text).toString('base64') });
function actualArchive(store, id) {
  const archive = JSON.parse(store.exportProjectBackup(id)), measured = store.getProjectCapacity(id);
  let frames = 0, logical = 0, count = 0; const tableRows = {};
  for (const table of BACKUP_TABLES) for (const row of archive.rows[table]) {
    const cost = measureBackupBlockRecord({ type: 'row', table, row }); frames += cost.frameBytes; logical += cost.logicalBytes; count++;
    tableRows[table] = (tableRows[table] ?? 0) + 1;
  }
  assert.equal(measured.rowFrameBytes, frames); assert.equal(measured.rowLogicalBytes, logical); assert.equal(measured.rows, count);
  assert.deepEqual(measured.tableRows, tableRows); assert.equal(measured.oversizedRecords, 0); assert.equal(measured.stagingGuarantee, 'fresh-canonical-insert-only');
  return { archive, measured };
}
function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE'); try { const result = fn(); db.exec('COMMIT'); return result; }
  catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
}

test('actual portable archive, pinned extensions and v3 bytes agree through chapter and late billing writes', t => {
  const f = fixture(t), s = f.store, p = project(s), q = project(s);
  const other = s.getProjectCapacity(q.id), job = s.createJob(p.id, 1, { planningMode: 'legacy', inceptionMode: 'legacy' }), lease = s.claimJob(p.id, job.id);
  const r = s.beginModelRequest(lease, { connectionId: 'local-fixture', modelId: 'test/model', protocol: 'openai-completions',
    billing: { source: 'openrouter', mode: 'api', displayName: '离线夹具', revision: 1, activity: { operation: 'draft' } } });
  actualArchive(s, p.id);
  s.finishModelRequest(lease, r.id, { status: 'succeeded', usage: { status: 'known', inputTokens: 1234, outputTokens: 567, cachedInputTokens: 0, reasoningTokens: 0 }, errorCode: null });
  s.recordModelBillingObservation(lease, r.id, { source: 'response-usage', generationId: 'gen-local', cost: { currency: 'USD', amount: '0.0000123' } });
  const c = s.saveCandidate(lease, { text: '林舟收起旧信。𠮷留下了最后一枚钥匙。', baseCanonRevision: p.canonRevision, policyHash: p.policyHash });
  for (const kind of ['continuity', 'state']) s.recordCheck(lease, { projectId: p.id, candidateId: c.id, kind, status: 'pass', textHash: c.textHash,
    baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, issues: [], summary: '离线机制夹具', ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  s.commitCandidate(lease, { candidateId: c.id, operationId: 'commit' }); s.saveMaterial(p.id, input('资料\\"\n𠮷'.repeat(100)));
  const { archive, measured } = actualArchive(s, p.id);
  assert.equal(measured.tableRows.backup_job_extensions, 1); assert.deepEqual(s.getProjectCapacity(q.id), other);
  const writer = createBackupBlockWriter(join(f.dir, 'measured.ncbk'), { type: 'header', format: BACKUP_BLOCK_FORMAT, schema: archive.schema,
    backupId: archive.backupId, createdAt: archive.createdAt, projectId: p.id, archived: archive.archived, tables: [...BACKUP_TABLES] });
  for (const table of BACKUP_TABLES) for (const row of archive.rows[table]) writer.write(table, row);
  const receipt = writer.finish(); assert(receipt.bytes <= measured.archiveFrameUpperBytes); assert(receipt.logicalBytes <= measured.archiveLogicalUpperBytes);
  assert(!Object.keys(archive.rows).some(table => table.startsWith('capacity_')));
});

test('domain rollback, heartbeat and idempotent requests do not fabricate growth', t => {
  const f = fixture(t); let abort = false; const s = f.open('rollback.sqlite', { onCommitStage: stage => { if (abort && stage === 'before-commit') throw Error('injected rollback'); } });
  const p = project(s), job = s.createJob(p.id, 1, { planningMode: 'legacy' }), lease = s.claimJob(p.id, job.id);
  const original = actualArchive(s, p.id).measured; f.now++;
  s.heartbeat(lease); assert.deepEqual(s.getProjectCapacity(p.id), original, 'lease authority is absent from the portable projection');
  const c = s.saveCandidate(lease, { text: '门在风里响了一声。', baseCanonRevision: p.canonRevision, policyHash: p.policyHash });
  for (const kind of ['continuity', 'state']) s.recordCheck(lease, { projectId: p.id, candidateId: c.id, kind, status: 'pass', textHash: c.textHash,
    baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, issues: [], summary: 'fixture', ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  const before = s.getProjectCapacity(p.id); abort = true;
  assert.throws(() => s.commitCandidate(lease, { candidateId: c.id, operationId: 'same' }), /injected rollback/); assert.deepEqual(actualArchive(s, p.id).measured, before);
  abort = false; s.commitCandidate(lease, { candidateId: c.id, operationId: 'same' }); const after = actualArchive(s, p.id).measured;
  s.commitCandidate(lease, { candidateId: c.id, operationId: 'same' }); assert.deepEqual(s.getProjectCapacity(p.id), after);
});

test('persisted dirty writes, rowid moves and deletion reconcile after reopen without re-encoding unchanged rows', t => {
  const f = fixture(t), s = f.store, p = project(s), job = s.createJob(p.id, 1, { planningMode: 'legacy' }), lease = s.claimJob(p.id, job.id);
  const db = f.db(), extensions = new ExtensionPersistence(db, {}), meter = new ProjectCapacityMeter(db, { jobExtensions: (p, j) => extensions.getJobExtensions(p, j) });
  t.after(() => meter.close());
  assert.equal(transaction(db, () => meter.initialize()).encodedRows, 0);
  const baseline = s.getProjectCapacity(p.id);
  const noContentChange = transaction(db, () => { db.prepare('UPDATE jobs SET lease_until=lease_until+1 WHERE id=?').run(job.id); return meter.flush(); });
  assert.equal(noContentChange.visitedRows, 1); assert.equal(noContentChange.encodedRows, 0); assert.deepEqual(s.getProjectCapacity(p.id), baseline);
  db.prepare('UPDATE projects SET title=?,rowid=rowid+1000 WHERE id=?').run('重新打开后的项目名𠮷', p.id);
  assert.throws(() => transaction(db, () => meter.measure(p.id)), code('CAPACITY_CACHE_DIRTY'));
  s.close(); const reopened = f.open(); actualArchive(reopened, p.id);
  const r = reopened.beginModelRequest(lease, { connectionId: 'fixture', modelId: 'fixture', protocol: 'openai-responses' });
  reopened.finishModelRequest(lease, r.id, { status: 'failed', errorCode: 'NETWORK', usage: { status: 'unknown' } });
  const changed = actualArchive(reopened, p.id).measured;
  db.prepare('DELETE FROM events WHERE job_id=? AND type=?').run(job.id, 'model.request-settled');
  const reduced = actualArchive(reopened, p.id).measured; assert.equal(reduced.rows, changed.rows - 1);
});

test('profile migration and missing or altered triggers rebuild rather than reuse missed changes', t => {
  const f = fixture(t), p = project(f.store); f.store.close(); const db = f.db();
  db.exec('DROP TRIGGER capacity_projects_u; CREATE TRIGGER capacity_projects_u AFTER UPDATE ON projects BEGIN SELECT 1; END;');
  db.prepare('UPDATE projects SET title=? WHERE id=?').run('修复丢失的计量', p.id);
  const repaired = f.open(); actualArchive(repaired, p.id); repaired.close();
  db.exec("UPDATE capacity_meter_meta SET profile='old-runtime'; UPDATE capacity_meter_totals SET frame_bytes=0; PRAGMA user_version=18;");
  const migrated = f.open(); const current = actualArchive(migrated, p.id).measured;
  assert(current.rowFrameBytes > 0); assert.equal(db.prepare('PRAGMA user_version').get().user_version, 50);
  db.exec('CREATE INDEX unexpected_portable_index ON projects(title);');
  assert.throws(() => migrated.getProjectCapacity(p.id), code('STAGE_PROFILE_UNSUPPORTED'));
  db.exec('DROP INDEX unexpected_portable_index;'); actualArchive(migrated, p.id);
  db.exec('DROP TRIGGER capacity_projects_u;'); assert.throws(() => migrated.getProjectCapacity(p.id), code('CAPACITY_PROFILE_CHANGED'));
});

test('restore replacement and undo rebuild exact derived totals while preserving ledger policy', t => {
  const f = fixture(t), s = f.store, p = project(s); s.saveMaterial(p.id, input('第一份来源'));
  const old = s.exportProjectBackup(p.id); s.saveMaterial(p.id, input('新增来源'.repeat(100))); actualArchive(s, p.id);
  const restore = s.restoreProjectBackup(old, { mode: 'replace', expectedProjectFingerprint: s.getRestoration(p.id).fingerprint });
  actualArchive(s, p.id);
  s.restoreProjectPoint(p.id, restore.restorePointId, { expectedProjectFingerprint: s.getRestoration(p.id).fingerprint }); actualArchive(s, p.id);
  const imported = f.open('imported.sqlite'); imported.restoreProjectBackup(old, { mode: 'import' }); actualArchive(imported, p.id);
});

test('two independent writing processes share durable measurement without losing either set of rows', async t => {
  const f = fixture(t), p = project(f.store), children = [];
  t.after(() => { for (const child of children) if (child.exitCode === null) child.kill('SIGKILL'); });
  await Promise.all(['甲', '乙'].map(label => new Promise((resolve, reject) => {
    const child = fork(new URL('./helpers/capacity-process.mjs', import.meta.url), [f.store.databasePath, p.id, label], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] }); children.push(child);
    let errors = ''; child.stderr.setEncoding('utf8'); child.stderr.on('data', text => errors += text); child.on('error', reject);
    child.on('exit', code => code === 0 ? resolve() : reject(Error(errors || `child exited ${code}`)));
  })));
  const { measured } = actualArchive(f.store, p.id); assert.equal(measured.tableRows.material_versions, 12); assert.equal(measured.tableRows.material_blobs, 24, 'original and extracted text are separate blobs');
  const db = f.db(); assert.equal(db.prepare('SELECT count(*) n FROM capacity_meter_dirty').get().n, 0); assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});
