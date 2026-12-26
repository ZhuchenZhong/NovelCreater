import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fork } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readdirSync, readFileSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { DomainError, hashText } from '../dist/core/domain.js';
import { decodeBackupBlockFile, createBackupBlockWriter } from '../dist/backup/block-codec.js';

const root = resolve('.test-runs');
const code = expected => error => error?.code === expected;
function fixture(t) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'backup-file-store-')), stores = [], children = [];
  const f = { dir, now: 10000, options: { scratchDirectory: dir }, children, databases: [] };
  f.open = (name = 'novels.sqlite', opts = {}) => { const store = new NovelStore(join(dir, name), { now: () => f.now, ...opts }); stores.push(store); return store; };
  f.store = f.open();
  t.after(async () => {
    for (const { child, exit } of children) { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); await exit; }
    for (const db of f.databases) db.close(); for (const store of stores) store.close();
    const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true });
  });
  return f;
}
function project(store) { return store.createProject({ title: '分块备份', brief: '测试不可变正文与按需来源，不调用模型。', genres: ['悬疑'] }); }
function history(store, p, count = 3) {
  const job = store.createJob(p.id, count, { planningMode: 'legacy' }), lease = store.claimJob(p.id, job.id), ids = [];
  for (let chapter = 1; chapter <= count; chapter++) {
    const run = store.getRunSnapshot(p.id, job.id);
    const scope = store.beginCanonReadScope(lease, { operation: 'draft', chapter, canonRevision: run.canon.revision, policyHash: run.project.policyHash, seed: [], inputHash: hashText(`input-${chapter}`) });
    if (chapter > 1) {
      store.readCanon(lease, scope.id, { callId: 'query', subjects: ['林舟'] });
      store.readCanonSource(lease, scope.id, { callId: 'source', revisionId: ids[0], start: 0, limit: 3 });
    }
    const c = store.saveCandidate(lease, { text: `第${chapter}章。林舟保管钥匙。\r\n𠮷😀原文。`, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash, readScopeId: scope.id }); ids.push(c.id);
    for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: p.id, candidateId: c.id, textHash: c.textHash, baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, kind, status: 'pass', issues: [], summary: 'fixture',
      ...(kind === 'state' ? { proposedDelta: { upsert: [{ id: `fact-${chapter}`, subject: '林舟', layer: 'fact', value: `保管第${chapter}把钥匙`, evidence: [{ revisionId: c.id, start: 0, end: 3, quote: [...c.text].slice(0, 3).join('') }] }], remove: [] } } : {}) });
    store.commitCandidate(lease, { candidateId: c.id, operationId: c.id });
  }
  return job;
}
const noScratch = dir => assert.deepEqual(readdirSync(dir).filter(name => name.startsWith('novel-backup-')), []);

test('v3 fixed read snapshot imports exact versions and canon read history through disk staging', async t => {
  const f = fixture(t), p = project(f.store), job = history(f.store, p), original = f.store.listAccepted(p.id), manifest = f.store.getCanonReadManifest(p.id, f.store.listCanonReadScopes(p.id, job.id)[0].id);
  const path = join(f.dir, 'novel.gz'); const exporting = f.store.exportProjectBackupFile(p.id, path, f.options);
  // Publication is async, but the compressed spool captured one complete read snapshot.
  f.store.updatePolicy(p.id, { ...p.policy, maxRevisions: 8 });
  const meta = await exporting;
  assert.equal(meta.format, 'novelcreater-project-v3'); assert.equal(meta.hash, createHash('sha256').update(readFileSync(path)).digest('hex'));
  assert.ok(meta.logicalBytes > meta.bytes);
  const target = f.open('target.sqlite'), preview = await target.inspectProjectBackupFile(path, f.options);
  assert.equal(preview.project.chapters, 3); assert.equal(preview.logicalBytes, meta.logicalBytes); assert.equal(preview.target, null);
  await target.restoreProjectBackupFile(path, { mode: 'import' }, f.options);
  assert.deepEqual(target.listAccepted(p.id), original); assert.equal(target.getProject(p.id).policyHash, p.policyHash);
  assert.deepEqual(target.getCanon(p.id), f.store.getCanon(p.id)); assert.deepEqual(target.getCanonReadManifest(p.id, manifest.scope.id), manifest);
  assert.equal(target.getJobRecovery(p.id, job.id).needsConfiguration, true);
  noScratch(f.dir);
});

test('file replacement creates chunked non-recursive points atomically and old TEXT points remain readable', async t => {
  const f = fixture(t), p = project(f.store); history(f.store, p, 1); const other = project(f.store), otherHash = f.store.getRestoration(other.id).fingerprint;
  const old = f.store.exportProjectBackup(p.id), file = join(f.dir, 'old.gz'); await f.store.exportProjectBackupFile(p.id, file, f.options);
  f.store.updatePolicy(p.id, { ...p.policy, maxRevisions: 8 }); const changed = f.store.getProject(p.id).policyHash;
  const result = await f.store.restoreProjectBackupFile(file, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(p.id).fingerprint }, f.options);
  const db = new DatabaseSync(f.store.databasePath); f.databases.push(db);
  const point = db.prepare('SELECT * FROM backup_restore_point_files WHERE point_id=?').get(result.restorePointId);
  assert.ok(point.bytes > 0 && point.chunks > 0); assert.equal(db.prepare('SELECT payload FROM backup_restore_points WHERE id=?').get(result.restorePointId).payload, '');
  await f.store.restoreProjectPointFile(p.id, result.restorePointId, { expectedProjectFingerprint: f.store.getRestoration(p.id).fingerprint }, f.options);
  assert.equal(f.store.getProject(p.id).policyHash, changed); assert.equal(f.store.getRestoration(other.id).fingerprint, otherHash);
  const legacy = f.store.restoreProjectBackup(old, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(p.id).fingerprint });
  await f.store.restoreProjectPointFile(p.id, legacy.restorePointId, { expectedProjectFingerprint: f.store.getRestoration(p.id).fingerprint }, f.options);
  assert.equal(f.store.getProject(p.id).policyHash, changed);
  const portable = join(f.dir, 'again.gz'); await f.store.exportProjectBackupFile(p.id, portable, f.options);
  const tables = new Set(); await decodeBackupBlockFile(portable, { onRow: table => tables.add(table) }); assert.ok(!tables.has('backup_restore_points') && !tables.has('backup_restore_point_chunks'));
  noScratch(f.dir);
});

test('late settlement invalidates replace CAS and another connection active lease blocks file restore', async t => {
  const f = fixture(t), p = project(f.store), job = f.store.createJob(p.id, 1, { planningMode: 'legacy' }), remote = f.open(), lease = remote.claimJob(p.id, job.id, 1000);
  const request = remote.beginModelRequest(lease, { connectionId: 'fixture', modelId: 'fixture', protocol: 'openai-responses' });
  const file = join(f.dir, 'pending.gz'); await f.store.exportProjectBackupFile(p.id, file, f.options);
  const preview = await f.store.inspectProjectBackupFile(file, f.options);
  await assert.rejects(f.store.restoreProjectBackupFile(file, { mode: 'replace', expectedProjectFingerprint: preview.target.fingerprint }, f.options), code('JOB_BUSY'));
  remote.finishModelRequest(lease, request.id, { status: 'failed', usage: { status: 'unknown' }, errorCode: 'NETWORK' });
  await assert.rejects(f.store.restoreProjectBackupFile(file, { mode: 'replace', expectedProjectFingerprint: preview.target.fingerprint }, f.options), code('BACKUP_CONFLICT'));
  f.now += 1001;
  await f.store.restoreProjectBackupFile(file, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(p.id).fingerprint }, f.options);
  assert.equal(f.store.getJob(p.id, job.id).status, 'paused'); assert.equal(f.store.getModelUsage(p.id, job.id).unknownRequests, 1);
  assert.throws(() => remote.finishModelRequest(lease, request.id, { status: 'failed', usage: { status: 'unknown' }, errorCode: 'NETWORK' }), code('MODEL_REQUEST_OWNER'));
  noScratch(f.dir);
});

test('rehashed full-row files still reject bad domain sources and never change the live project', async t => {
  const f = fixture(t), p = project(f.store); history(f.store, p, 1); const file = join(f.dir, 'good.gz'); await f.store.exportProjectBackupFile(p.id, file, f.options);
  const bad = join(f.dir, 'tampered.gz'); let writer;
  await decodeBackupBlockFile(file, { onHeader: header => { writer = createBackupBlockWriter(bad, header); }, onRow: (table, row) => {
    if (table === 'snapshots' && row.revision === 1) { const entries = JSON.parse(row.entries); entries[0].evidence[0].quote = '伪造'; row.entries = JSON.stringify(entries); } writer.write(table, row);
  } }); writer.finish();
  const before = f.store.getRestoration(p.id).fingerprint;
  await assert.rejects(f.store.restoreProjectBackupFile(bad, { mode: 'replace', expectedProjectFingerprint: before }, f.options));
  assert.equal(f.store.getRestoration(p.id).fingerprint, before); assert.equal(f.store.listRestorePoints(p.id).length, 0); noScratch(f.dir);
});

test('cancelled preparation removes only its scratch and v1 file migration keeps schema 9 data', async t => {
  const f = fixture(t), p = project(f.store); history(f.store, p, 2); const file = join(f.dir, 'legacy.json'); writeFileSync(file, f.store.exportProjectBackup(p.id));
  const target = f.open('legacy-target.sqlite'); await target.restoreProjectBackupFile(file, { mode: 'import' }, f.options);
  assert.deepEqual(target.listAccepted(p.id), f.store.listAccepted(p.id));
  const output = join(f.dir, 'cancelled.gz'), abort = new AbortController(); const operation = f.store.exportProjectBackupFile(p.id, output, { ...f.options, signal: abort.signal }); abort.abort();
  await assert.rejects(operation, code('BACKUP_CANCELLED')); assert.ok(!readdirSync(f.dir).includes('cancelled.gz')); noScratch(f.dir);
});

test('post-commit hook and owned cleanup failures report uncertain outcome while pre-commit failure stays authoritative', async t => {
  for (const fault of ['after-commit-hook', 'after-commit-stage-cleanup', 'before-commit-and-cleanup', 'restore-point-cleanup']) await t.test(fault, async t => {
    const f = fixture(t); let armed = false;
    const store = f.open(`${fault}.sqlite`, { onRestoreStage(stage) {
      if (!armed) return;
      if (fault === 'after-commit-hook' && stage === 'after-commit') throw new Error('private-hook-canary');
      if (fault === 'before-commit-and-cleanup' && stage === 'before-commit') throw new DomainError('BACKUP_CONFLICT', 'Original pre-commit conflict');
    } });
    const p = project(store), file = join(f.dir, 'original.gz');
    await store.exportProjectBackupFile(p.id, file, f.options);
    store.updatePolicy(p.id, { ...p.policy, maxRevisions: 8 }); const changed = store.getProject(p.id).policyHash;
    let point;
    if (fault === 'restore-point-cleanup') point = (await store.restoreProjectBackupFile(file, { mode: 'replace', expectedProjectFingerprint: store.getRestoration(p.id).fingerprint }, f.options)).restorePointId;
    const before = store.getRestoration(p.id), beforePoints = store.listRestorePoints(p.id).length;
    const originalUnlink = fs.unlinkSync; let injected = false;
    const suffix = fault === 'restore-point-cleanup' ? '.restore-point' : '.sqlite';
    try {
      armed = true;
      fs.unlinkSync = path => {
        if (fault !== 'after-commit-hook' && !injected && String(path).includes('novel-backup-') && String(path).endsWith(suffix)) {
          injected = true; const error = new Error('private-cleanup-canary'); error.code = 'EBUSY'; throw error;
        }
        return originalUnlink(path);
      };
      syncBuiltinESMExports();
      const operation = point ? store.restoreProjectPointFile(p.id, point, { expectedProjectFingerprint: before.fingerprint }, f.options)
        : store.restoreProjectBackupFile(file, { mode: 'replace', expectedProjectFingerprint: before.fingerprint }, f.options);
      await assert.rejects(operation, error => {
        assert.equal(error.code, fault === 'before-commit-and-cleanup' ? 'BACKUP_CONFLICT' : 'BACKUP_OUTCOME_UNKNOWN');
        assert.ok(!error.message.includes('private-')); return true;
      });
    } finally { fs.unlinkSync = originalUnlink; syncBuiltinESMExports(); }
    assert.equal(injected, fault !== 'after-commit-hook');
    if (fault === 'before-commit-and-cleanup') {
      assert.deepEqual(store.getRestoration(p.id), before); assert.equal(store.getProject(p.id).policyHash, changed);
      assert.equal(store.listRestorePoints(p.id).length, beforePoints);
    } else {
      assert.equal(store.getRestoration(p.id).generation, before.generation + 1);
      assert.equal(store.getProject(p.id).policyHash, point ? changed : p.policyHash);
      assert.equal(store.listRestorePoints(p.id).length, beforePoints + 1);
    }
    // A stage unlink failure must not prevent removal of the prepared old-project file.
    assert.deepEqual(readdirSync(f.dir).filter(name => name.endsWith('.point.novelbackup') || name.endsWith('.point.blocks')), []);
  });
});

for (const barrier of ['before-commit', 'after-commit']) test(`file restore killed ${barrier} leaves the matching whole project and chunked point`, async t => {
  const f = fixture(t), p = project(f.store); history(f.store, p, 1); const file = join(f.dir, 'kill.gz'); await f.store.exportProjectBackupFile(p.id, file, f.options);
  f.store.updatePolicy(p.id, { ...p.policy, maxRevisions: 8 }); const changed = f.store.getProject(p.id).policyHash, fingerprint = f.store.getRestoration(p.id).fingerprint;
  const child = fork(resolve('test/helpers/backup-file-process.mjs'), [f.store.databasePath, file, fingerprint, barrier, f.dir], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let stderr = ''; child.stderr.on('data', chunk => { stderr += chunk; }); const exit = new Promise(resolve => child.once('exit', resolve)); f.children.push({ child, exit });
  await new Promise((resolve, reject) => { child.once('message', message => message === barrier ? resolve() : reject(new Error(String(message)))); child.once('exit', () => reject(new Error(stderr))); });
  child.kill('SIGKILL'); await exit;
  const reopened = f.open('novels.sqlite'), db = new DatabaseSync(reopened.databasePath); f.databases.push(db);
  assert.equal(reopened.getProject(p.id).policyHash, barrier === 'before-commit' ? changed : p.policyHash);
  assert.equal(reopened.listRestorePoints(p.id).length, barrier === 'before-commit' ? 0 : 1);
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  if (barrier === 'after-commit') { const point = reopened.listRestorePoints(p.id)[0]; await reopened.restoreProjectPointFile(p.id, point.id, { expectedProjectFingerprint: reopened.getRestoration(p.id).fingerprint }, f.options); assert.equal(reopened.getProject(p.id).policyHash, changed); }
});
