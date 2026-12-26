import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { ExtensionPersistence } from '../dist/extensions/persistence.js';
import { BACKUP_TABLES, backupSelector, portableBackupRow } from '../dist/backup/projection.js';
import { measureBackupBlockRecord } from '../dist/backup/block-codec.js';
import { createStageCostModel } from '../dist/capacity/stage-cost.js';
import { ProjectCapacityMeter } from '../dist/capacity/meter.js';

const q = value => '"' + value.replaceAll('"', '""') + '"';
const pid = 'physical-project', jid = 'physical-job', cid = 'physical-candidate';
const extensionRefs = { skillVersionIds: [], serverVersionIds: [], limits: { maxCalls: 32, maxResultBytes: 16384, maxTotalResultBytes: 65536 } };
const protectedColumns = new Set(['id', 'project_id', 'job_id', 'candidate_id', 'sequence', 'lease_token', 'lease_until', 'owner_token', 'owner_fence']);

function synthetic(db, table) {
  const row = Object.fromEntries(db.prepare(`PRAGMA table_xinfo(${q(table)})`).all().map(column => [column.name,
    column.type === 'INTEGER' ? 7 : `${table}:${column.name}:雨𠮷\\\"\n` ]));
  if ('project_id' in row) row.project_id = pid;
  if ('job_id' in row) row.job_id = jid;
  if ('candidate_id' in row) row.candidate_id = cid;
  if (table === 'projects') row.id = pid;
  if (table === 'jobs') row.id = jid;
  if (table === 'candidates') row.id = cid;
  if (table === 'job_extensions') row.payload = JSON.stringify(extensionRefs);
  if (table === 'backup_job_extensions') row.payload = JSON.stringify({ stored: 'archive pin', padding: '雨𠮷'.repeat(40) });
  if (table === 'billing_observations') row.payload = JSON.stringify({ generationId: 'gen-test', observedAt: 7 });
  return row;
}
function insert(db, table, row) {
  const columns = Object.keys(row);
  db.prepare(`INSERT INTO ${q(table)}(${columns.map(q).join(',')}) VALUES(${columns.map(() => '?').join(',')})`).run(...Object.values(row));
}

// These rows exercise physical projection/trigger contracts only. They are not
// accepted novels, material artifacts, or semantic domain-validation fixtures.
test('all portable tables track insert/update/delete against full actual export projection', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'NovelCreater-meter-tables-'));
  t.after(async () => { const child = relative(tmpdir(), directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); await rm(directory, { recursive: true, force: true }); });
  const path = join(directory, 'fixture.sqlite'), bootstrap = new NovelStore(path); bootstrap.close();
  const db = new DatabaseSync(path); db.exec('PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON;');
  const extensions = new ExtensionPersistence(db, {});
  const host = { jobExtensions: (projectId, jobId) => extensions.getJobExtensions(projectId, jobId) };
  const meter = new ProjectCapacityMeter(db, host), stage = createStageCostModel(db);
  const inserted = new Set(), updated = new Set(), upserted = new Set(), replaced = new Set(), deleted = new Set(); let comparisons = 0;
  const compare = (label, projectId = pid) => {
    meter.flush();
    const expected = new Map();
    for (const table of BACKUP_TABLES) {
      const sources = table === 'backup_job_extensions'
        ? db.prepare('SELECT id FROM jobs WHERE project_id=? ORDER BY rowid').all(projectId).map(job => ({ job_id: job.id, project_id: projectId, payload: JSON.stringify(host.jobExtensions(projectId, job.id)) }))
        : db.prepare(`SELECT * FROM ${q(table)} WHERE ${backupSelector(table)} ORDER BY rowid`).all(projectId).map(row => portableBackupRow(table, row));
      if (!sources.length) continue;
      const cost = { rows: 0, frame_bytes: 0, logical_bytes: 0, stage_pages: 0, oversized: 0 };
      for (const row of sources) {
        const measured = measureBackupBlockRecord({ type: 'row', table, row });
        cost.rows++; cost.frame_bytes += measured.frameBytes; cost.logical_bytes += measured.logicalBytes; cost.stage_pages += stage.row(table, row).stagePages;
      }
      expected.set(table, cost);
    }
    const actual = new Map(db.prepare('SELECT * FROM capacity_meter_totals WHERE project_id=?').all(projectId).map(({ table_name, project_id, ...row }) => [table_name, { ...row }]));
    assert.deepEqual([...actual].sort(), [...expected].sort(), label);
    if (db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) {
      const measured = meter.measure(projectId), sums = [...expected.values()];
      assert.equal(measured.rows, sums.reduce((n, row) => n + row.rows, 0), label);
      assert.equal(measured.rowFrameBytes, sums.reduce((n, row) => n + row.frame_bytes, 0), label);
      assert.equal(measured.rowLogicalBytes, sums.reduce((n, row) => n + row.logical_bytes, 0), label);
      assert.equal(measured.stageOccupiedPageCredits, sums.reduce((n, row) => n + row.stage_pages, 0), label);
    }
    comparisons++;
  };
  try {
    db.exec('BEGIN'); meter.initialize();
    // A job and its mandatory extension snapshot form one domain transaction.
    for (const table of ['projects', 'jobs', 'candidates', 'job_extensions']) { insert(db, table, synthetic(db, table)); inserted.add(table); }
    compare('initial parents and mandatory pin');
    for (const table of BACKUP_TABLES) {
      if (!inserted.has(table)) { insert(db, table, synthetic(db, table)); inserted.add(table); compare(`insert ${table}`); }
      const columns = db.prepare(`PRAGMA table_xinfo(${q(table)})`).all();
      const column = columns.find(item => item.name === 'payload') ?? columns.find(item => !protectedColumns.has(item.name));
      assert(column, `test requires a mutable field for ${table}`);
      let value = column.type === 'INTEGER' ? 9001 : `updated:${'雨𠮷\\\"\n'.repeat(220)}`;
      if (table === 'job_extensions') value = JSON.stringify({ ...extensionRefs, limits: { ...extensionRefs.limits, maxCalls: 99 } });
      if (table === 'backup_job_extensions') value = JSON.stringify({ stored: 'changed archive pin', padding: value });
      if (table === 'billing_observations') value = JSON.stringify({ generationId: value, observedAt: 9001 });
      db.prepare(`UPDATE ${q(table)} SET ${q(column.name)}=?`).run(value); updated.add(table); compare(`update ${table}`);
      // UPSERT has its own outer conflict policy, which must not override the
      // trigger's idempotent dirty-key insertion. REPLACE can allocate a new
      // rowid and must also invalidate the deleted row's cached contribution.
      const current = db.prepare(`SELECT * FROM ${q(table)}`).get(), fields = Object.keys(current);
      const values = fields.map(name => current[name]), columnsSql = fields.map(q).join(','), placeholders = fields.map(() => '?').join(',');
      db.prepare(`INSERT INTO ${q(table)}(${columnsSql}) VALUES(${placeholders}) ON CONFLICT DO UPDATE SET ${q(column.name)}=excluded.${q(column.name)}`).run(...values);
      upserted.add(table); compare(`outer UPSERT ${table}`);
      db.prepare(`INSERT OR REPLACE INTO ${q(table)}(${columnsSql}) VALUES(${placeholders})`).run(...values);
      replaced.add(table); compare(`outer REPLACE ${table}`);
    }
    const other = 'physical-other-project'; insert(db, 'projects', { ...synthetic(db, 'projects'), id: other });
    // Physical migration probes: FKs are disabled in this entire synthetic
    // fixture. Only indirect children derive ownership from these parent moves;
    // explicit project_id rows continue to belong to their stored project.
    db.prepare('UPDATE jobs SET project_id=? WHERE id=?').run(other, jid);
    db.prepare('UPDATE job_extensions SET project_id=? WHERE job_id=?').run(other, jid);
    db.prepare('UPDATE backup_job_extensions SET project_id=? WHERE job_id=?').run(other, jid);
    compare('moved job: old owner'); compare('moved job: new owner', other);
    db.prepare('UPDATE candidates SET project_id=? WHERE id=?').run(other, cid);
    compare('moved candidate: old owner'); compare('moved candidate: new owner', other);
    for (const table of ['jobs', 'candidates', 'job_extensions', 'backup_job_extensions']) db.prepare(`UPDATE ${q(table)} SET project_id=?`).run(pid);
    compare('restored parent owners'); compare('emptied other owner', other);
    const replaceOwner = table => {
      const row = { ...db.prepare(`SELECT * FROM ${q(table)}`).get(), project_id: other }, fields = Object.keys(row);
      db.prepare(`INSERT OR REPLACE INTO ${q(table)}(${fields.map(q).join(',')}) VALUES(${fields.map(() => '?').join(',')})`).run(...fields.map(key => row[key]));
    };
    replaceOwner('jobs');
    db.prepare('UPDATE job_extensions SET project_id=?').run(other); db.prepare('UPDATE backup_job_extensions SET project_id=?').run(other);
    compare('replaced job: old owner'); compare('replaced job: new owner', other);
    replaceOwner('candidates'); compare('replaced candidate: old owner'); compare('replaced candidate: new owner', other);
    for (const table of ['jobs', 'candidates', 'job_extensions', 'backup_job_extensions']) db.prepare(`UPDATE ${q(table)} SET project_id=?`).run(pid);
    compare('restored replaced parent owners'); compare('emptied replacement owner', other);
    db.prepare('DELETE FROM projects WHERE id=?').run(other); compare('removed second project');
    // Reversed inventory removes indirect children before their owner. The
    // job_extensions row remains available after deleting its archived override.
    for (const table of [...BACKUP_TABLES].reverse()) {
      if (['projects', 'jobs', 'job_extensions'].includes(table)) continue;
      db.exec(`DELETE FROM ${q(table)}`); deleted.add(table); compare(`delete ${table}`);
    }
    db.exec('DELETE FROM job_extensions; DELETE FROM jobs;'); deleted.add('job_extensions'); deleted.add('jobs'); compare('delete final job and mandatory pin');
    db.exec('DELETE FROM projects;'); deleted.add('projects'); compare('delete project');
    assert.equal(inserted.size, BACKUP_TABLES.length); assert.equal(updated.size, BACKUP_TABLES.length); assert.equal(upserted.size, BACKUP_TABLES.length); assert.equal(replaced.size, BACKUP_TABLES.length);
    assert.equal(deleted.size, BACKUP_TABLES.length); assert.equal(comparisons, BACKUP_TABLES.length * 5 + 9);
    t.diagnostic(`${inserted.size} portable tables: ${comparisons} full-projection comparisons across insert/update/UPSERT/REPLACE/delete and owner changes`);
    assert.equal(db.prepare('SELECT count(*) n FROM capacity_meter_rows').get().n, 0);
    db.exec('COMMIT');
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); meter.close(); stage.close(); db.close(); }
});

test('meter enables recursive delete accounting and rejects a connection that disables it before committing', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'NovelCreater-meter-recursive-'));
  t.after(async () => { const child = relative(tmpdir(), directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); await rm(directory, { recursive: true, force: true }); });
  const path = join(directory, 'fixture.sqlite'), bootstrap = new NovelStore(path); bootstrap.close();
  const db = new DatabaseSync(path); db.exec('PRAGMA foreign_keys=OFF; PRAGMA ignore_check_constraints=ON;');
  assert.equal(db.prepare('PRAGMA recursive_triggers').get().recursive_triggers, 0, 'new connection starts with SQLite default');
  const meter = new ProjectCapacityMeter(db, { jobExtensions() { throw new Error('No jobs in this fixture'); } });
  try {
    db.exec('BEGIN'); meter.initialize();
    assert.equal(db.prepare('PRAGMA recursive_triggers').get().recursive_triggers, 1);
    const initial = synthetic(db, 'projects'); insert(db, 'projects', initial); meter.flush(); db.exec('COMMIT');
    const oldRowid = db.prepare('SELECT rowid FROM projects WHERE id=?').get(pid).rowid;
    db.exec('BEGIN');
    const fields = Object.keys(initial), values = { ...initial, title: 'changed by replacement' };
    db.prepare(`INSERT OR REPLACE INTO projects(${fields.map(q).join(',')}) VALUES(${fields.map(() => '?').join(',')})`).run(...fields.map(key => values[key]));
    const newRowid = db.prepare('SELECT rowid FROM projects WHERE id=?').get(pid).rowid; assert.notEqual(newRowid, oldRowid);
    meter.flush(); assert.equal(meter.measure(pid).tableRows.projects, 1);
    assert.equal(db.prepare("SELECT count(*) n FROM capacity_meter_rows WHERE table_name='projects'").get().n, 1);
    assert.equal(db.prepare("SELECT row_key FROM capacity_meter_rows WHERE table_name='projects'").get().row_key, String(newRowid));
    db.exec('COMMIT');
    const savedTotals = db.prepare('SELECT * FROM capacity_meter_totals').all();
    db.exec('PRAGMA recursive_triggers=OFF; BEGIN');
    db.prepare('UPDATE projects SET title=? WHERE id=?').run('must roll back', pid);
    assert.throws(() => meter.flush(), error => error?.code === 'CAPACITY_PROFILE_CHANGED');
    db.exec('ROLLBACK; PRAGMA recursive_triggers=ON; BEGIN');
    assert.equal(db.prepare('SELECT title FROM projects WHERE id=?').get(pid).title, values.title);
    assert.deepEqual(db.prepare('SELECT * FROM capacity_meter_totals').all(), savedTotals);
    assert.equal(db.prepare('SELECT count(*) n FROM capacity_meter_dirty').get().n, 0);
    assert.equal(meter.measure(pid).tableRows.projects, 1); db.exec('COMMIT');
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); meter.close(); db.close(); }
});
