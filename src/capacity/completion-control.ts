import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import type { BackupRow } from '../backup/projection.js';
import { portableBackupRow } from '../backup/projection.js';
import type { ProjectCapacityMeter } from './meter.js';
import { reserveRow, sumReservationCosts } from './reservation-cost.js';
import type { ReservationCost, ReservationOptions } from './reservation-cost.js';

/** Derived local control allowance. It is never a portable execution grant. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS capacity_book_completion_controls (
 task_id TEXT PRIMARY KEY REFERENCES book_completion_tasks(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL, profile TEXT NOT NULL, cost TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_book_completion_controls_by_project ON capacity_book_completion_controls(project_id);
CREATE TABLE IF NOT EXISTS capacity_book_completion_control_dirty (task_id TEXT PRIMARY KEY) STRICT;
`;
const MAX = Number.MAX_SAFE_INTEGER;
const reasons = ['\u0001', '雨', '𠮷'].map(value => value.repeat(2000));
function fail(code: string): never { throw new DomainError(code, 'Completion control requires a current capacity reservation.'); }

export function reserveBookCompletionControl(task: BackupRow, options: ReservationOptions = {}): ReservationCost {
  if (typeof task.id !== 'string' || typeof task.project_id !== 'string'
    || !['running', 'paused', 'completed', 'cancelled'].includes(String(task.status))) fail('INVALID_CAPACITY_RESERVATION');
  if (['completed', 'cancelled'].includes(String(task.status))) return sumReservationCosts();
  const event = reserveRow('book_completion_events', [{
    task_id: task.id!, project_id: task.project_id!, sequence: MAX, type: 'book-completion.cancelled',
    // Complete SQL-bounded data, including future fixed status metadata. Every
    // serialized JSON byte needs at most two bytes in the containing archive.
    data: '"'.repeat(16384), created_at: MAX,
  }], options);
  return sumReservationCosts(reserveRow('book_completion_tasks', reasons.map(reason => ({ ...task,
    status: 'cancelled', reason, fence: MAX, generation: MAX, updated_at: MAX,
  })), options, task), event, ...(task.status === 'running' ? [event] : []));
}

export class BookCompletionCapacityControl {
  private schemaVersion = -1;
  constructor(private readonly db: DatabaseSync, private readonly meter: ProjectCapacityMeter) {}
  private write() { if (!this.db.isTransaction) fail('CAPACITY_TRANSACTION_REQUIRED'); }
  private triggers() {
    const result = new Map(([
      ['i', 'INSERT', ['NEW']], ['u', 'UPDATE', ['OLD', 'NEW']], ['d', 'DELETE', ['OLD']],
    ] as const).map(([suffix, operation, sides]) => {
      const name = `capacity_completion_control_${suffix}`;
      return [name, `CREATE TRIGGER ${name} AFTER ${operation} ON book_completion_tasks BEGIN ${sides.map(side =>
        `INSERT INTO capacity_book_completion_control_dirty VALUES(${side}.id) ON CONFLICT DO NOTHING;`).join(' ')} END`];
    }));
    for (const [suffix, operation, sides] of [['i', 'INSERT', ['NEW']], ['u', 'UPDATE', ['OLD', 'NEW']], ['d', 'DELETE', ['OLD']]] as const) {
      const step = `capacity_completion_step_${suffix}`;
      result.set(step, `CREATE TRIGGER ${step} AFTER ${operation} ON book_completion_steps BEGIN ${sides.map(side =>
        `INSERT INTO capacity_book_completion_control_dirty VALUES(${side}.task_id) ON CONFLICT DO NOTHING;`).join(' ')} END`);
      const review = `capacity_completion_review_${suffix}`;
      result.set(review, `CREATE TRIGGER ${review} AFTER ${operation} ON book_review_tasks BEGIN ${sides.map(side =>
        `INSERT INTO capacity_book_completion_control_dirty SELECT task_id FROM book_completion_steps WHERE kind='review' AND child_id=${side}.id ON CONFLICT DO NOTHING;`).join(' ')} END`);
    }
    return result;
  }
  initialize() {
    this.write(); this.db.exec(SCHEMA);
    for (const [name, sql] of this.triggers()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) {
      this.db.exec(`DROP TRIGGER IF EXISTS ${name}`); this.db.exec(sql);
    }
    this.schemaVersion = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    this.db.exec(`INSERT INTO capacity_book_completion_control_dirty SELECT id FROM book_completion_tasks WHERE true ON CONFLICT DO NOTHING;
      INSERT INTO capacity_book_completion_control_dirty SELECT task_id FROM capacity_book_completion_controls WHERE true ON CONFLICT DO NOTHING;`);
    this.flush();
  }
  flush() {
    this.write(); const version = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    if (version !== this.schemaVersion) {
      for (const [name, sql] of this.triggers()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) fail('CAPACITY_PROFILE_CHANGED');
      this.schemaVersion = version;
    }
    for (const item of this.db.prepare('SELECT task_id FROM capacity_book_completion_control_dirty').all()) {
      const id = String(item.task_id), row = this.db.prepare('SELECT * FROM book_completion_tasks WHERE id=?').get(id) as BackupRow | undefined;
      if (!row || ['completed', 'cancelled'].includes(String(row.status))) { this.db.prepare('DELETE FROM capacity_book_completion_controls WHERE task_id=?').run(id); continue; }
      const options = { measureStageRow: this.meter.measureStageRow.bind(this.meter) };
      let cost = reserveBookCompletionControl(row, options);
      const last = this.db.prepare('SELECT kind,child_id FROM book_completion_steps WHERE task_id=? ORDER BY ordinal DESC LIMIT 1').get(id);
      if (last?.kind === 'review') {
        const child = this.db.prepare('SELECT * FROM book_review_tasks WHERE id=? AND project_id=?').get(last.child_id!, row.project_id!) as BackupRow | undefined;
        if (child && !['cancelled', 'stale'].includes(String(child.status))) {
          // Standalone review releases its stop allowance when paused. A parent
          // still promises later cancellation of that paused child, so retain
          // that extra event from the moment this child is created.
          const portable = portableBackupRow('book_review_tasks', child), reason = 'book-completion-stopped';
          cost = sumReservationCosts(cost,
            reserveRow('book_review_tasks', [{ ...portable, status: 'cancelled', reason, fence: MAX, updated_at: MAX }], options, portable),
            reserveRow('book_review_events', [{ project_id: row.project_id!, task_id: child.id!, sequence: MAX,
              type: 'book-review.cancelled', data: JSON.stringify({ reason, fence: MAX }), created_at: MAX }], options));
        }
      }
      this.db.prepare('INSERT INTO capacity_book_completion_controls VALUES(?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET project_id=excluded.project_id,profile=excluded.profile,cost=excluded.cost')
        .run(id, row.project_id!, this.meter.profile, JSON.stringify(cost));
    }
    this.db.exec('DELETE FROM capacity_book_completion_control_dirty;');
  }
  measure(projectId: string): ReservationCost {
    this.write(); let result = sumReservationCosts();
    for (const row of this.db.prepare('SELECT profile,cost FROM capacity_book_completion_controls WHERE project_id=?').iterate(projectId)) {
      if (row.profile !== this.meter.profile) fail('CAPACITY_PROFILE_UNSUPPORTED');
      result = sumReservationCosts(result, JSON.parse(String(row.cost)) as ReservationCost);
    }
    return result;
  }
}
