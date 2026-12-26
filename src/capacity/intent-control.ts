import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import type { Lease } from '../core/types.js';
import { portableBackupRow, type BackupRow } from '../backup/projection.js';
import type { ProjectCapacityMeter } from './meter.js';
import { reserveRow, sumReservationCosts, type ReservationCost, type ReservationOptions } from './reservation-cost.js';

/** Local, lease-bound adoption allowance. Never reconstructed from portable
 * scopes alone: a restored scope is history, not a new execution grant. */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS capacity_book_intent_controls (
 scope_id TEXT PRIMARY KEY REFERENCES book_intent_scopes(id) ON DELETE CASCADE,
 job_id TEXT NOT NULL, project_id TEXT NOT NULL, owner_token TEXT NOT NULL, owner_fence INTEGER NOT NULL,
 profile TEXT NOT NULL, cost TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_book_intent_controls_by_project ON capacity_book_intent_controls(project_id);
CREATE TABLE IF NOT EXISTS capacity_book_intent_control_dirty (job_id TEXT PRIMARY KEY) STRICT;
`;
const MAX = Number.MAX_SAFE_INTEGER, ID = 'x'.repeat(200), HASH = 'f'.repeat(64);
function fail(code: string): never { throw new DomainError(code, 'Book intent adoption requires its current lease-bound capacity reservation.'); }

export function reserveBookIntentAdoption(scope: BackupRow, jobRow: BackupRow, options: ReservationOptions = {}): ReservationCost {
  const job = portableBackupRow('jobs', jobRow);
  if (typeof scope.id !== 'string' || typeof scope.project_id !== 'string' || scope.job_id !== job.id || scope.project_id !== job.project_id)
    fail('INVALID_CAPACITY_RESERVATION');
  // A JSON byte can require at most two bytes in the containing row encoding.
  // These credits are independent of raw/settlement and cancellation credits.
  return sumReservationCosts(
    reserveRow('book_intent_results', [{ id: ID, project_id: scope.project_id!, job_id: scope.job_id!, scope_id: scope.id!,
      request_id: ID, received_submission_id: ID, payload: '"'.repeat(200000), hash: HASH, created_at: MAX }], options),
    reserveRow('jobs', ['\u0001', '雨', '𠮷'].map(c => ({ ...job, status: 'blocked', phase: 'intent',
      reason: c.repeat(2000), fence: MAX, candidate_id: null })), options, job),
    reserveRow('events', [{ sequence: MAX, project_id: scope.project_id!, job_id: scope.job_id!, type: 'job.completed',
      data: '"'.repeat(16384), created_at: MAX }], options));
}

export class BookIntentCapacityControl {
  private schemaVersion = -1;
  constructor(private readonly db: DatabaseSync, private readonly meter: ProjectCapacityMeter) {}
  private write() { if (!this.db.isTransaction) fail('CAPACITY_TRANSACTION_REQUIRED'); }
  private triggers() {
    const result = new Map<string, string>();
    for (const table of ['jobs', 'book_intent_scopes', 'book_intent_results'])
      for (const [suffix, operation, sides] of [['i', 'INSERT', ['NEW']], ['u', 'UPDATE', ['OLD', 'NEW']], ['d', 'DELETE', ['OLD']]] as const) {
        const name = `capacity_intent_${table}_${suffix}`, key = table === 'jobs' ? 'id' : 'job_id';
        result.set(name, `CREATE TRIGGER ${name} AFTER ${operation} ON ${table} BEGIN ${sides.map(side =>
          `INSERT INTO capacity_book_intent_control_dirty VALUES(${side}.${key}) ON CONFLICT DO NOTHING;`).join(' ')} END`);
      }
    return result;
  }
  initialize() {
    this.write(); this.db.exec(SCHEMA);
    for (const [name, sql] of this.triggers()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) {
      this.db.exec(`DROP TRIGGER IF EXISTS ${name}`); this.db.exec(sql);
    }
    this.schemaVersion = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    this.db.exec('INSERT INTO capacity_book_intent_control_dirty SELECT job_id FROM capacity_book_intent_controls WHERE true ON CONFLICT DO NOTHING;');
    this.flush();
  }
  private live(scopeId: string, lease: Lease) {
    return this.db.prepare(`SELECT s.* FROM book_intent_scopes s JOIN jobs j ON j.id=s.job_id AND j.project_id=s.project_id
      WHERE s.id=? AND s.project_id=? AND s.job_id=? AND j.status='running' AND j.phase='intent'
      AND j.lease_token=? AND j.fence=? AND NOT EXISTS(SELECT 1 FROM book_intent_results r WHERE r.scope_id=s.id)
      AND NOT EXISTS(SELECT 1 FROM book_intent_scopes newer WHERE newer.job_id=s.job_id AND newer.ordinal>s.ordinal)`)
      .get(scopeId, lease.projectId, lease.jobId, lease.token, lease.fence) as BackupRow | undefined;
  }
  reserve(scopeId: string, lease: Lease) {
    this.write(); const scope = this.live(scopeId, lease); if (!scope) fail('CAPACITY_RESERVATION_NOT_FOUND');
    const previous = this.db.prepare('SELECT * FROM capacity_book_intent_controls WHERE scope_id=?').get(scopeId);
    if (previous && (previous.owner_token !== lease.token || previous.owner_fence !== lease.fence)) fail('CAPACITY_RESERVATION_NOT_FOUND');
    const job = this.db.prepare('SELECT * FROM jobs WHERE id=?').get(lease.jobId) as BackupRow;
    const cost = reserveBookIntentAdoption(scope, job, { measureStageRow: this.meter.measureStageRow.bind(this.meter) });
    this.db.prepare(`INSERT INTO capacity_book_intent_controls VALUES(?,?,?,?,?,?,?) ON CONFLICT(scope_id)
      DO UPDATE SET profile=excluded.profile,cost=excluded.cost`).run(scopeId, lease.jobId, lease.projectId, lease.token, lease.fence, this.meter.profile, JSON.stringify(cost));
  }
  assertReserved(scopeId: string, lease: Lease) {
    this.write(); const row = this.db.prepare('SELECT * FROM capacity_book_intent_controls WHERE scope_id=?').get(scopeId);
    if (!row || row.project_id !== lease.projectId || row.job_id !== lease.jobId || row.owner_token !== lease.token
      || row.owner_fence !== lease.fence || row.profile !== this.meter.profile || !this.live(scopeId, lease)) fail('CAPACITY_RESERVATION_NOT_FOUND');
  }
  flush() {
    this.write(); const version = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    if (this.schemaVersion < 0) fail('CAPACITY_PROFILE_UNSUPPORTED');
    if (version !== this.schemaVersion) {
      for (const [name, sql] of this.triggers()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) fail('CAPACITY_PROFILE_CHANGED');
      this.schemaVersion = version;
    }
    for (const row of this.db.prepare(`SELECT c.* FROM capacity_book_intent_controls c
      JOIN capacity_book_intent_control_dirty d ON d.job_id=c.job_id`).all()) {
      const id = String(row.scope_id), lease = { projectId: String(row.project_id), jobId: String(row.job_id), token: String(row.owner_token), fence: Number(row.owner_fence) };
      if (!this.live(id, lease)) this.db.prepare('DELETE FROM capacity_book_intent_controls WHERE scope_id=?').run(id);
      else this.reserve(id, lease);
    }
    this.db.exec('DELETE FROM capacity_book_intent_control_dirty;');
  }
  measure(projectId: string): ReservationCost {
    this.write(); if (this.db.prepare('SELECT 1 FROM capacity_book_intent_control_dirty LIMIT 1').get()) fail('CAPACITY_CACHE_DIRTY');
    let result = sumReservationCosts();
    for (const row of this.db.prepare('SELECT profile,cost FROM capacity_book_intent_controls WHERE project_id=?').iterate(projectId)) {
      if (row.profile !== this.meter.profile) fail('CAPACITY_PROFILE_UNSUPPORTED');
      result = sumReservationCosts(result, JSON.parse(String(row.cost)) as ReservationCost);
    }
    return result;
  }
}
