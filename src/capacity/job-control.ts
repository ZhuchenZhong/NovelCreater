import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { portableBackupRow } from '../backup/projection.js';
import type { BackupRow, BackupTable } from '../backup/projection.js';
import { measureBackupBlockRecord } from '../backup/block-codec.js';
import { BACKUP_FILE_LIMITS } from '../backup/file-codec.js';
import type { ProjectCapacityMeter } from './meter.js';
import { frameWorstCaseBytes, sumReservationCosts } from './reservation-cost.js';
import type { ReservationCost, ReservationOptions } from './reservation-cost.js';

/** Local future control writes; never export this execution reservation. */
export const CAPACITY_JOB_CONTROL_SCHEMA = `
CREATE TABLE IF NOT EXISTS capacity_job_controls (
 job_id TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL, profile TEXT NOT NULL, cost TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_job_controls_by_project ON capacity_job_controls(project_id);
CREATE TABLE IF NOT EXISTS capacity_job_control_dirty (job_id TEXT PRIMARY KEY) STRICT;
`;
const MAX = Number.MAX_SAFE_INTEGER;
const CONTROL_REASON = '\u0001'.repeat(2000);
const UTF8_REASON = '雨'.repeat(2000);
function fail(code: string): never { throw new DomainError(code, 'Job control capacity requires a current canonical reservation.'); }
function requireWrite(db: DatabaseSync): void { if (!db.isTransaction) fail('CAPACITY_TRANSACTION_REQUIRED'); }

function reserveRow(table: BackupTable, possible: BackupRow[], options: ReservationOptions, current?: BackupRow): ReservationCost {
  const maximum = Math.max(...possible.map(row => Buffer.byteLength(JSON.stringify({ type: 'row', table, row })) + 1));
  if (maximum > BACKUP_FILE_LIMITS.recordBytes) fail('CAPACITY_RESERVATION_LIMIT');
  const before = current ? measureBackupBlockRecord({ type: 'row', table, row: current }) : { frameBytes: 0, logicalBytes: 0 };
  const measure = options.measureStageRow ? (table: BackupTable, row: BackupRow) => {
    const pages = options.measureStageRow!(table, structuredClone(row));
    if (!Number.isSafeInteger(pages) || pages < 0) fail('INVALID_CAPACITY_RESERVATION');
    return pages;
  } : undefined;
  const stagePages = measure ? Math.max(0, Math.max(...possible.map(row => measure(table, row))) - (current ? measure(table, current) : 0)) : null;
  return { frameBytes: Math.max(0, frameWorstCaseBytes(maximum) - before.frameBytes), logicalBytes: Math.max(0, maximum - before.logicalBytes),
    rows: current ? 0 : 1, tableRows: current ? {} : { [table]: 1 }, stagePages, maxRecordBytes: maximum };
}

/** Every nonterminal job retains one cancellation. A queued/running job also
 * retains a preceding pause/block. The jobs/revision row is bounded once at its
 * final value; two separately prepaid event rows cover the two transitions.
 * Different-reason repeated pauses require ordinary quota, never this cancel.
 * Reasons use JS slice(0,2000): controls maximize JSON; BMP text maximizes the
 * direct SQLite UTF-8 field, so their independent maxima are both considered. */
export function reserveJobControl(input: { jobRow: BackupRow; revisionRow?: BackupRow }, options: ReservationOptions = {}): ReservationCost {
  const job = portableBackupRow('jobs', input.jobRow), revision = input.revisionRow;
  if (typeof job.id !== 'string' || typeof job.project_id !== 'string'
    || !['queued', 'running', 'paused', 'blocked', 'completed', 'cancelled'].includes(String(job.status))) fail('INVALID_CAPACITY_RESERVATION');
  if (['completed', 'cancelled'].includes(String(job.status))) return sumReservationCosts();
  if (revision && (revision.job_id !== job.id || revision.project_id !== job.project_id)) fail('INVALID_CAPACITY_RESERVATION');
  const futureJobs = [CONTROL_REASON, UTF8_REASON].map(reason => ({ ...job, status: 'cancelled', reason, fence: MAX }));
  const event = { sequence: MAX, project_id: job.project_id, job_id: job.id,
    type: 'job.cancelled', data: JSON.stringify({ reason: CONTROL_REASON }), created_at: MAX };
  const eventCost = reserveRow('events', [event], options);
  return sumReservationCosts(reserveRow('jobs', futureJobs, options, job), eventCost,
    ...(['queued', 'running'].includes(String(job.status)) ? [eventCost] : []),
    ...(revision ? [reserveRow('revision_jobs', [{ ...revision, status: 'discarded' }], options, revision)] : []));
}

export class CapacityJobControl {
  #schemaVersion = -1;
  constructor(private readonly db: DatabaseSync, private readonly meter: ProjectCapacityMeter) {}
  private triggers(): Map<string, string> {
    const definitions = new Map<string, string>();
    for (const table of ['jobs', 'revision_jobs']) for (const [suffix, operation, sides] of [
      ['i', 'INSERT', ['NEW']], ['u', 'UPDATE', ['OLD', 'NEW']], ['d', 'DELETE', ['OLD']],
    ] as const) {
      const key = table === 'jobs' ? 'id' : 'job_id', name = `capacity_control_${table}_${suffix}`;
      const sql = `CREATE TRIGGER ${name} AFTER ${operation} ON ${table} BEGIN ${sides.map(side =>
        `INSERT INTO capacity_job_control_dirty VALUES(${side}.${key}) ON CONFLICT DO NOTHING;`).join(' ')} END`;
      definitions.set(name, sql);
    }
    return definitions;
  }
  initialize(): void {
    requireWrite(this.db); this.db.exec(CAPACITY_JOB_CONTROL_SCHEMA);
    let changed = false;
    for (const [name, sql] of this.triggers()) {
      if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) {
        this.db.exec(`DROP TRIGGER IF EXISTS ${name}`); this.db.exec(sql); changed = true;
      }
    }
    this.#schemaVersion = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    // Only jobs needing current execution control have a reservation. Reopening
    // never resurrects one for terminal history or drops a live obligation.
    this.db.prepare(`INSERT INTO capacity_job_control_dirty SELECT id FROM jobs WHERE status NOT IN ('completed','cancelled')
      AND (? OR id NOT IN (SELECT job_id FROM capacity_job_controls WHERE profile=?)) ON CONFLICT DO NOTHING`).run(Number(changed), this.meter.profile);
    this.db.prepare(`INSERT INTO capacity_job_control_dirty SELECT job_id FROM capacity_job_controls WHERE ? OR profile<>?
      OR job_id IN (SELECT id FROM jobs WHERE status IN ('completed','cancelled')) ON CONFLICT DO NOTHING`).run(Number(changed), this.meter.profile);
    this.flush();
  }
  flush(): void {
    requireWrite(this.db);
    const version = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    if (this.#schemaVersion < 0) fail('CAPACITY_PROFILE_UNSUPPORTED');
    if (version !== this.#schemaVersion) {
      for (const [name, sql] of this.triggers()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql)
        fail('CAPACITY_PROFILE_CHANGED');
      this.#schemaVersion = version;
    }
    for (const item of this.db.prepare('SELECT job_id FROM capacity_job_control_dirty').all()) {
      const id = String(item.job_id), job = this.db.prepare('SELECT * FROM jobs WHERE id=?').get(id) as BackupRow | undefined;
      if (!job || ['completed', 'cancelled'].includes(String(job.status))) { this.db.prepare('DELETE FROM capacity_job_controls WHERE job_id=?').run(id); continue; }
      const revision = this.db.prepare('SELECT * FROM revision_jobs WHERE job_id=?').get(id) as BackupRow | undefined;
      const cost = reserveJobControl({ jobRow: job, ...(revision ? { revisionRow: revision } : {}) }, { measureStageRow: this.meter.measureStageRow.bind(this.meter) });
      this.db.prepare('INSERT INTO capacity_job_controls VALUES(?,?,?,?) ON CONFLICT(job_id) DO UPDATE SET project_id=excluded.project_id,profile=excluded.profile,cost=excluded.cost')
        .run(id, job.project_id!, this.meter.profile, JSON.stringify(cost));
    }
    this.db.exec('DELETE FROM capacity_job_control_dirty');
  }
  measure(projectId: string): ReservationCost {
    requireWrite(this.db);
    if (this.db.prepare('SELECT 1 FROM capacity_job_control_dirty LIMIT 1').get()) fail('CAPACITY_CACHE_DIRTY');
    let cost = sumReservationCosts();
    for (const row of this.db.prepare('SELECT profile,cost FROM capacity_job_controls WHERE project_id=?').iterate(projectId)) {
      if (row.profile !== this.meter.profile) fail('CAPACITY_PROFILE_UNSUPPORTED');
      cost = sumReservationCosts(cost, JSON.parse(String(row.cost)) as ReservationCost);
    }
    return cost;
  }
}
