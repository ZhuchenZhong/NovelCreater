import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { portableBackupRow } from '../backup/projection.js';
import type { BackupRow } from '../backup/projection.js';
import type { ProjectCapacityMeter } from './meter.js';
import { reserveRow, sumReservationCosts } from './reservation-cost.js';
import type { ReservationCost, ReservationOptions } from './reservation-cost.js';

/** Derived stop allowance only. It neither owns requests nor travels in a backup. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS capacity_material_application_controls (
 application_id TEXT PRIMARY KEY REFERENCES material_applications(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL, profile TEXT NOT NULL, cost TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_material_application_controls_by_project ON capacity_material_application_controls(project_id);
CREATE TABLE IF NOT EXISTS capacity_material_application_control_dirty (application_id TEXT PRIMARY KEY) STRICT;
`;
const MAX = Number.MAX_SAFE_INTEGER;
const reasons = ['\u0001', '雨', '𠮷'].map(value => value.repeat(2000));
function fail(code: string): never { throw new DomainError(code, 'Material application control requires a current capacity reservation.'); }

export function reserveMaterialApplicationControl(application: BackupRow, options: ReservationOptions = {}): ReservationCost {
  if (typeof application.id !== 'string' || typeof application.project_id !== 'string'
    || !['running', 'paused', 'blocked', 'cancelled', 'applied'].includes(String(application.status))) fail('INVALID_CAPACITY_RESERVATION');
  // Published applications cannot be paused/cancelled again. Their immutable
  // receipts remain actual occupancy; no future stop allowance is needed.
  if (application.status === 'cancelled' || application.status === 'applied') return sumReservationCosts();
  const portable = portableBackupRow('material_applications', application);
  return reserveRow('material_applications', reasons.map(reason => ({ ...portable,
    status: 'cancelled', reason, fence: MAX, generation: MAX, updated_at: MAX,
  })), options, portable);
}

export class MaterialApplicationCapacityControl {
  private schemaVersion = -1;
  constructor(private readonly db: DatabaseSync, private readonly meter: ProjectCapacityMeter) {}
  private write() { if (!this.db.isTransaction) fail('CAPACITY_TRANSACTION_REQUIRED'); }
  private triggers() {
    const result = new Map<string, string>();
    for (const [suffix, operation, sides] of [['i', 'INSERT', ['NEW']], ['u', 'UPDATE', ['OLD', 'NEW']], ['d', 'DELETE', ['OLD']]] as const) {
      const owner = `capacity_material_application_control_${suffix}`;
      result.set(owner, `CREATE TRIGGER ${owner} AFTER ${operation} ON material_applications BEGIN ${sides.map(side =>
        `INSERT INTO capacity_material_application_control_dirty VALUES(${side}.id) ON CONFLICT DO NOTHING;`).join(' ')} END`);
      const step = `capacity_material_application_step_${suffix}`;
      result.set(step, `CREATE TRIGGER ${step} AFTER ${operation} ON material_application_steps BEGIN ${sides.map(side =>
        `INSERT INTO capacity_material_application_control_dirty VALUES(${side}.application_id) ON CONFLICT DO NOTHING;`).join(' ')} END`);
      const review = `capacity_material_application_review_${suffix}`;
      result.set(review, `CREATE TRIGGER ${review} AFTER ${operation} ON book_review_tasks BEGIN ${sides.map(side =>
        `INSERT INTO capacity_material_application_control_dirty SELECT application_id FROM material_application_steps WHERE kind='review' AND child_id=${side}.id ON CONFLICT DO NOTHING;`).join(' ')} END`);
    }
    return result;
  }
  initialize() {
    this.write(); this.db.exec(SCHEMA);
    for (const [name, sql] of this.triggers()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) {
      this.db.exec(`DROP TRIGGER IF EXISTS ${name}`); this.db.exec(sql);
    }
    this.schemaVersion = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    this.db.exec(`INSERT INTO capacity_material_application_control_dirty SELECT id FROM material_applications WHERE true ON CONFLICT DO NOTHING;
      INSERT INTO capacity_material_application_control_dirty SELECT application_id FROM capacity_material_application_controls WHERE true ON CONFLICT DO NOTHING;`);
    this.flush();
  }
  flush() {
    this.write(); const version = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    if (version !== this.schemaVersion) {
      for (const [name, sql] of this.triggers()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) fail('CAPACITY_PROFILE_CHANGED');
      this.schemaVersion = version;
    }
    for (const item of this.db.prepare('SELECT application_id FROM capacity_material_application_control_dirty').all()) {
      const id = String(item.application_id), row = this.db.prepare('SELECT * FROM material_applications WHERE id=?').get(id) as BackupRow | undefined;
      if (!row || row.status === 'cancelled' || row.status === 'applied') { this.db.prepare('DELETE FROM capacity_material_application_controls WHERE application_id=?').run(id); continue; }
      const options = { measureStageRow: this.meter.measureStageRow.bind(this.meter) };
      let cost = reserveMaterialApplicationControl(row, options);
      const last = this.db.prepare('SELECT kind,child_id FROM material_application_steps WHERE application_id=? ORDER BY ordinal DESC LIMIT 1').get(id);
      if (last?.kind === 'review') {
        const child = this.db.prepare('SELECT * FROM book_review_tasks WHERE id=? AND project_id=?').get(last.child_id!, row.project_id!) as BackupRow | undefined;
        if (child && !['cancelled', 'stale'].includes(String(child.status))) {
          // A paused child releases its standalone stop allowance. The parent
          // still promises a later cancel without allocating another paid call.
          const portable = portableBackupRow('book_review_tasks', child), reason = 'material-application-stopped';
          cost = sumReservationCosts(cost,
            reserveRow('book_review_tasks', [{ ...portable, status: 'cancelled', reason, fence: MAX, updated_at: MAX }], options, portable),
            reserveRow('book_review_events', [{ project_id: row.project_id!, task_id: child.id!, sequence: MAX,
              type: 'book-review.cancelled', data: JSON.stringify({ reason, fence: MAX }), created_at: MAX }], options));
        }
      }
      this.db.prepare('INSERT INTO capacity_material_application_controls VALUES(?,?,?,?) ON CONFLICT(application_id) DO UPDATE SET project_id=excluded.project_id,profile=excluded.profile,cost=excluded.cost')
        .run(id, row.project_id!, this.meter.profile, JSON.stringify(cost));
    }
    this.db.exec('DELETE FROM capacity_material_application_control_dirty;');
  }
  measure(projectId: string): ReservationCost {
    this.write(); let result = sumReservationCosts();
    for (const row of this.db.prepare('SELECT profile,cost FROM capacity_material_application_controls WHERE project_id=?').iterate(projectId)) {
      if (row.profile !== this.meter.profile) fail('CAPACITY_PROFILE_UNSUPPORTED');
      result = sumReservationCosts(result, JSON.parse(String(row.cost)) as ReservationCost);
    }
    return result;
  }
}
