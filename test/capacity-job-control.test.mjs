import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { CapacityJobControl, reserveJobControl } from '../dist/capacity/job-control.js';
import { createStageCostModel, initializeCanonicalStageSchema } from '../dist/capacity/stage-cost.js';
import { measureBackupBlockRecord } from '../dist/backup/block-codec.js';
import { portableBackupRow } from '../dist/backup/projection.js';

function physical(t) {
  const db = new DatabaseSync(':memory:'); initializeCanonicalStageSchema(db); db.exec('PRAGMA foreign_keys=OFF;');
  const model = createStageCostModel(db); t.after(() => { model.close(); db.close(); });
  const options = { measureStageRow: (table, row) => model.row(table, row).stagePages };
  const meter = { profile: 'fixture-current', measureStageRow: options.measureStageRow };
  const job = { id: 'j', project_id: 'p', status: 'running', phase: 'draft', start_chapter: 1, target_chapters: 1,
    completed_chapters: 0, candidate_id: null, reason: null, lease_token: 'owner', lease_until: 5000, fence: 9 };
  const revision = { job_id: 'j', project_id: 'p', target_chapter: 1, original_chapter_count: 2,
    expected_canon_revision: 2, expected_policy_hash: 'a'.repeat(64), expected_plan_revision: null,
    working_canon_revision: 2, instruction: '重写已接纳章节。', replacement_text: null, status: 'staging', network_source_hash: null };
  return { db, model, options, meter, job, revision };
}
function insert(db, table, row) {
  const keys = Object.keys(row); db.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...Object.values(row));
}
function cost(f, rows) {
  const measured = rows.map(({ table, row }) => ({ ...measureBackupBlockRecord({ type: 'row', table, row }), stagePages: f.model.row(table, row).stagePages }));
  return { frameBytes: measured.reduce((n, row) => n + row.frameBytes, 0), logicalBytes: measured.reduce((n, row) => n + row.logicalBytes, 0),
    stagePages: measured.reduce((n, row) => n + row.stagePages, 0), rows: rows.length, maxRecordBytes: Math.max(...measured.map(row => row.logicalBytes)) };
}
const event = (sequence, status, reason) => ({ table: 'events', row: { sequence, project_id: 'p', job_id: 'j', type: `job.${status}`, data: JSON.stringify({ reason }), created_at: 1000 + sequence } });
function fits(before, actual, reserved) {
  for (const dimension of ['frameBytes', 'logicalBytes', 'stagePages', 'rows']) assert(actual[dimension] - before[dimension] <= reserved[dimension], dimension);
  assert(actual.maxRecordBytes <= Math.max(before.maxRecordBytes, reserved.maxRecordBytes), 'maxRecordBytes');
}

test('stop then cancel covers independent worst JSON, UTF-8 and compression cases including a revision discard', t => {
  const f = physical(t), original = portableBackupRow('jobs', f.job), beforeRows = [{ table: 'jobs', row: original }, { table: 'revision_jobs', row: f.revision }];
  const before = cost(f, beforeRows), reserved = reserveJobControl({ jobRow: f.job, revisionRow: f.revision }, f.options);
  assert.equal(reserved.rows, 2); assert.equal(reserved.tableRows.events, 2);
  const reasons = ['\u0001'.repeat(2000), '雨'.repeat(2000), '𠮷'.repeat(1000), '\\"'.repeat(1000),
    Array.from({ length: 2000 }, (_, n) => String.fromCharCode(0x1000 + n * 7919 % 0xB000)).join('')];
  for (const status of ['paused', 'blocked']) for (const reason of reasons) {
    const stopped = { ...original, status, reason, fence: 10 };
    const next = reserveJobControl({ jobRow: stopped, revisionRow: f.revision }, f.options);
    assert.equal(next.rows, 1);
    const intermediate = cost(f, [{ table: 'jobs', row: stopped }, { table: 'revision_jobs', row: f.revision }, event(1, status, reason)]);
    for (const dimension of ['frameBytes', 'logicalBytes', 'stagePages', 'rows'])
      assert(intermediate[dimension] - before[dimension] + next[dimension] <= reserved[dimension], `${status}/${dimension}`);
    const cancelled = { ...stopped, status: 'cancelled', reason: 'Cancelled by user', fence: 11 };
    fits(before, cost(f, [{ table: 'jobs', row: cancelled }, { table: 'revision_jobs', row: { ...f.revision, status: 'discarded' } },
      event(1, status, reason), event(2, 'cancelled', 'Cancelled by user')]), reserved);
    assert.equal(reserveJobControl({ jobRow: cancelled, revisionRow: f.revision }, f.options).rows, 0);
  }
  assert.equal(reserveJobControl({ jobRow: { ...f.job, status: 'paused' } }, f.options).rows, 1);
  assert.equal(reserveJobControl({ jobRow: { ...f.job, status: 'queued' } }, f.options).rows, 2);
  assert.equal(reserveJobControl({ jobRow: { ...f.job, status: 'completed' } }, f.options).rows, 0);
  assert.equal(reserveJobControl({ jobRow: f.job }).stagePages, null);
});

test('control reservations refresh only dirty jobs, survive profile reopen and reject trigger drift', t => {
  const f = physical(t); insert(f.db, 'jobs', f.job); f.db.exec('BEGIN');
  const controls = new CapacityJobControl(f.db, f.meter); controls.initialize(); assert.equal(controls.measure('p').rows, 2); f.db.exec('COMMIT');
  f.db.exec('BEGIN'); f.db.prepare("UPDATE jobs SET status='paused',reason='user-paused',fence=fence+1 WHERE id='j'").run();
  assert.throws(() => controls.measure('p'), { code: 'CAPACITY_CACHE_DIRTY' }); controls.flush(); assert.equal(controls.measure('p').rows, 1); f.db.exec('COMMIT');
  f.db.exec('BEGIN'); const reopened = new CapacityJobControl(f.db, { ...f.meter, profile: 'fixture-next' }); reopened.initialize(); assert.equal(reopened.measure('p').rows, 1); f.db.exec('COMMIT');
  f.db.exec('BEGIN; DROP TRIGGER capacity_control_jobs_u;');
  assert.throws(() => reopened.flush(), { code: 'CAPACITY_PROFILE_CHANGED' }); f.db.exec('ROLLBACK');
  // Simulate a missed historical trigger. Startup must repair it and remove the
  // terminal job's stale reservation even when that job no longer needs control.
  f.db.exec("DROP TRIGGER capacity_control_jobs_u; UPDATE jobs SET status='cancelled' WHERE id='j'; BEGIN;");
  const repaired = new CapacityJobControl(f.db, { ...f.meter, profile: 'fixture-repaired' }); repaired.initialize();
  assert.equal(repaired.measure('p').rows, 0); assert.equal(f.db.prepare('SELECT COUNT(*) n FROM capacity_job_controls').get().n, 0); f.db.exec('COMMIT');
});

function storeFixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'NovelCreater-control-reservation-')), path = join(directory, 'novel.sqlite'), stores = [];
  const f = { path }; f.open = limits => { const store = new NovelStore(path, { now: () => 10000, capacityLimits: limits }); stores.push(store); return store; };
  f.store = f.open(); f.project = f.store.createProject({ title: '控制空间', brief: '离线验证停止动作不会挤占回包。', genres: ['测试'] });
  f.job = f.store.createJob(f.project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' });
  f.lease = f.store.claimJob(f.project.id, f.job.id);
  t.after(() => { for (const store of stores) store.close(); const child = relative(tmpdir(), directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  return f;
}

test('a full project can pause idempotently and cancel while preserving an in-flight maximum model settlement', t => {
  const f = storeFixture(t), request = f.store.beginModelRequest(f.lease, { connectionId: 'fixture', modelId: 'fixture', protocol: 'openai-completions' });
  const before = f.store.getProjectCapacityUsage(f.project.id), u = before.usage;
  assert.equal(before.controlReserved.rows, 2); assert.equal(before.reserved.rows, 129);
  f.store.close(); f.store = f.open({ compressedBytes: u.frameBytes, expandedBytes: u.logicalBytes, totalRows: u.rows, stagePages: u.stagePages, recordBytes: u.maxRecordBytes });
  assert.equal(f.store.pauseJob(f.project.id, f.job.id, '\u0001'.repeat(2000)).status, 'paused');
  const paused = f.store.getProjectCapacityUsage(f.project.id); assert.equal(paused.controlReserved.rows, 1);
  const fence = f.store.getJob(f.project.id, f.job.id).fence;
  assert.equal(f.store.pauseJob(f.project.id, f.job.id, '\u0001'.repeat(2000)).fence, fence);
  assert.deepEqual(f.store.getProjectCapacityUsage(f.project.id).usage, paused.usage);
  assert.throws(() => f.store.pauseJob(f.project.id, f.job.id, 'different reason'), { code: 'PROJECT_CAPACITY_EXCEEDED' });
  assert.equal(f.store.cancelJob(f.project.id, f.job.id).status, 'cancelled');
  assert.equal(f.store.getProjectCapacityUsage(f.project.id).controlReserved.rows, 0);
  f.store.finishModelRequest(f.lease, request.id, { status: 'failed', errorCode: 'INVALID_REQUEST', usage: { status: 'known', inputTokens: 1e9, outputTokens: 1e9, cachedInputTokens: 1e9, reasoningTokens: 1e9 } });
  assert.equal(f.store.listModelRequests(f.project.id, f.job.id)[0].status, 'settled');
  assert(f.store.getProjectCapacityUsage(f.project.id).usage.rows <= u.rows);
});

test('a running job can be cancelled directly with no ordinary headroom', t => {
  const f = storeFixture(t), before = f.store.getProjectCapacityUsage(f.project.id).usage;
  f.store.close(); f.store = f.open({ totalRows: before.rows });
  assert.equal(f.store.cancelJob(f.project.id, f.job.id).status, 'cancelled');
  assert.equal(f.store.getProjectCapacityUsage(f.project.id).controlReserved.rows, 0);
});
