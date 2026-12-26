import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { BILLING_OBSERVATION_LIMIT } from '../billing/domain.js';
import { MATERIAL_UPDATE_TASK_LIMITS as LIMIT } from '../creation/material-update-task-types.js';
import type { MaterialUpdateRequestBinding } from '../creation/material-update-task-types.js';
import { portableBackupRow } from '../backup/projection.js';
import type { BackupRow, BackupTable } from '../backup/projection.js';
import type { ProjectCapacityMeter } from './meter.js';
import { reserveBillingObservations, reserveRow, sumReservationCosts } from './reservation-cost.js';
import type { ReservationCost } from './reservation-cost.js';

/** Local obligations, deliberately independent of the replaceable task rows. */
export const MATERIAL_UPDATE_CAPACITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS capacity_material_update_channels (
 request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, profile TEXT NOT NULL,
 cost TEXT NOT NULL, observation_slots INTEGER NOT NULL, closed_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_material_update_channels_by_project ON capacity_material_update_channels(project_id);
CREATE TABLE IF NOT EXISTS capacity_material_update_controls (
 task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, profile TEXT NOT NULL, cost TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_material_update_controls_by_project ON capacity_material_update_controls(project_id);
CREATE TABLE IF NOT EXISTS capacity_material_update_request_dirty (request_id TEXT PRIMARY KEY) STRICT;
CREATE TABLE IF NOT EXISTS capacity_material_update_control_dirty (task_id TEXT PRIMARY KEY) STRICT;
`;
const MAX = Number.MAX_SAFE_INTEGER, ID = 'x'.repeat(200), HASH = 'f'.repeat(64);
const empty = () => sumReservationCosts();
const parse = <T>(raw: unknown): T => JSON.parse(String(raw)) as T;
// One quote per serialized byte bounds both SQLite TEXT and its outer JSON
// encoding. These sentinels are measured only, never persisted domain values.
const jsonBound = (bytes: number) => '"'.repeat(bytes);
const outcome = JSON.stringify({ status: 'failed', errorCode: 'INVALID_REQUEST', usage: {
  status: 'known', inputTokens: 1_000_000_000, outputTokens: 1_000_000_000,
  cachedInputTokens: 1_000_000_000, reasoningTokens: 1_000_000_000,
} });
function fail(code: string): never { throw new DomainError(code, 'Material update capacity retains paid output, accounting and the current unadopted result.'); }

export class MaterialUpdateCapacityChannels {
  private schemaVersion = -1;
  constructor(private readonly db: DatabaseSync, private readonly meter: ProjectCapacityMeter) {}
  private write(): void { if (!this.db.isTransaction) fail('CAPACITY_TRANSACTION_REQUIRED'); }
  private reserve(table: BackupTable, rows: BackupRow[], current?: BackupRow): ReservationCost {
    return reserveRow(table, rows, { measureStageRow: this.meter.measureStageRow.bind(this.meter) }, current);
  }
  private definitions(): Map<string, string> {
    const result = new Map<string, string>();
    for (const [table, key] of [
      ['material_update_request_authorities', 'request_id'], ['material_update_requests', 'id'],
      ['material_update_received_outputs', 'request_id'], ['billing_requests', 'request_id'], ['billing_observations', 'request_id'],
    ] as const) for (const [suffix, operation, sides] of [['i', 'INSERT', ['NEW']], ['u', 'UPDATE', ['OLD', 'NEW']], ['d', 'DELETE', ['OLD']]] as const) {
      const name = `capacity_updates_${table}_${suffix}`;
      result.set(name, `CREATE TRIGGER ${name} AFTER ${operation} ON ${table} BEGIN ${sides.map(side =>
        `INSERT INTO capacity_material_update_request_dirty VALUES(${side}.${key}) ON CONFLICT DO NOTHING;`).join(' ')} END`);
    }
    for (const [table, predicate] of [['material_update_tasks', 'task_id=@.id'],
      ['material_update_work', "json_extract(binding,'$.scopeId')=@.id"], ['backup_project_state', 'project_id=@.project_id']] as const)
      for (const [suffix, operation, sides] of [['i', 'INSERT', ['NEW']], ['u', 'UPDATE', ['OLD', 'NEW']], ['d', 'DELETE', ['OLD']]] as const) {
        const name = `capacity_updates_owner_${table}_${suffix}`;
        result.set(name, `CREATE TRIGGER ${name} AFTER ${operation} ON ${table} BEGIN ${sides.map(side =>
          `INSERT INTO capacity_material_update_request_dirty SELECT request_id FROM material_update_request_authorities WHERE ${predicate.replaceAll('@', side)} ON CONFLICT DO NOTHING;`
          + (table === 'material_update_tasks' ? ` INSERT INTO capacity_material_update_control_dirty VALUES(${side}.id) ON CONFLICT DO NOTHING;` : '')).join(' ')} END`);
      }
    return result;
  }
  initialize(): void {
    this.write(); this.db.exec(MATERIAL_UPDATE_CAPACITY_SCHEMA);
    for (const [name, sql] of this.definitions()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) {
      this.db.exec(`DROP TRIGGER IF EXISTS ${name}`); this.db.exec(sql);
    }
    this.schemaVersion = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    this.db.exec(`INSERT INTO capacity_material_update_request_dirty SELECT request_id FROM capacity_material_update_channels WHERE true ON CONFLICT DO NOTHING;
      INSERT INTO capacity_material_update_control_dirty SELECT id FROM material_update_tasks WHERE true ON CONFLICT DO NOTHING;
      INSERT INTO capacity_material_update_control_dirty SELECT task_id FROM capacity_material_update_controls WHERE true ON CONFLICT DO NOTHING;`);
    this.flush();
  }
  beginRequest(id: string): void {
    this.write(); const row = this.db.prepare('SELECT project_id FROM material_update_request_authorities WHERE request_id=?').get(id);
    if (!row) fail('MATERIAL_UPDATE_REQUEST_OWNER');
    this.db.prepare('INSERT INTO capacity_material_update_channels VALUES(?,?,?,?,?,NULL)')
      .run(id, row.project_id!, this.meter.profile, JSON.stringify(empty()), BILLING_OBSERVATION_LIMIT);
    this.refreshRequest(id);
  }
  observationRecorded(id: string, inserted: boolean): void {
    this.write(); if (!inserted) return;
    const row = this.db.prepare('SELECT observation_slots,closed_at FROM capacity_material_update_channels WHERE request_id=?').get(id);
    if (!row || row.closed_at !== null) fail('MATERIAL_UPDATE_ACCOUNTING_CLOSED');
    if (Number(row.observation_slots) <= 0) fail('BILLING_OBSERVATION_LIMIT');
    this.db.prepare('UPDATE capacity_material_update_channels SET observation_slots=observation_slots-1 WHERE request_id=?').run(id);
    this.refreshRequest(id);
  }
  takeReconciliationSlot(id: string): boolean {
    this.write(); const row = this.db.prepare('SELECT observation_slots FROM capacity_material_update_channels WHERE request_id=? AND closed_at IS NULL').get(id);
    if (!row) return false;
    if (Number(row.observation_slots) <= 0) fail('BILLING_OBSERVATION_LIMIT');
    this.db.prepare('UPDATE capacity_material_update_channels SET observation_slots=observation_slots-1 WHERE request_id=?').run(id);
    this.refreshRequest(id); return true;
  }
  returnReconciliationSlot(id: string): void {
    this.write(); this.db.prepare('UPDATE capacity_material_update_channels SET observation_slots=observation_slots+1 WHERE request_id=? AND closed_at IS NULL').run(id);
    this.refreshRequest(id);
  }
  closeRequest(id: string, now: number): void {
    this.write(); this.db.prepare('UPDATE capacity_material_update_channels SET closed_at=COALESCE(closed_at,?),observation_slots=0 WHERE request_id=?').run(now, id);
    this.refreshRequest(id);
  }
  refreshRequest(id: string): void {
    this.write(); const channel = this.db.prepare('SELECT * FROM capacity_material_update_channels WHERE request_id=?').get(id);
    if (!channel) return;
    const authority = this.db.prepare('SELECT * FROM material_update_request_authorities WHERE request_id=?').get(id);
    if (!authority) fail('MATERIAL_UPDATE_REQUEST_OWNER');
    const binding = parse<MaterialUpdateRequestBinding>(authority.binding), projectId = String(channel.project_id), taskId = String(authority.task_id);
    const request = this.db.prepare('SELECT * FROM material_update_requests WHERE id=? AND project_id=? AND task_id=? AND binding=?')
      .get(id, projectId, taskId, String(authority.binding)) as BackupRow | undefined;
    let cost = empty();
    if (channel.closed_at === null) {
      const bill = this.db.prepare('SELECT * FROM billing_requests WHERE request_id=? AND project_id=?').get(id, projectId) as BackupRow | undefined;
      if (!bill) fail('MATERIAL_UPDATE_REQUEST_OWNER');
      if (bill.outcome === null) cost = sumReservationCosts(cost, this.reserve('billing_requests', [{ ...bill, outcome, finished_at: MAX }], bill));
      cost = sumReservationCosts(cost, reserveBillingObservations({ requestId: id, projectId, slots: Number(channel.observation_slots) },
        { measureStageRow: this.meter.measureStageRow.bind(this.meter) }));
      if (!this.db.prepare('SELECT 1 FROM material_update_received_outputs WHERE request_id=?').get(id)) cost = sumReservationCosts(cost,
        this.reserve('material_update_received_outputs', [{ id: ID, project_id: projectId, request_id: id, binding: String(authority.binding),
          payload: jsonBound(LIMIT.outputBytes), payload_hash: HASH, code_points: LIMIT.outputCodePoints, bytes: LIMIT.outputBytes, created_at: MAX }]));
      // Delivery and settlement grow the SAME portable row. Reserve their
      // joint maximum once, retaining the independent raw/bill slots if restore
      // removed that row. Restoration never recreates delivery permission.
      if (request && (request.delivery === null || request.outcome === null)) cost = sumReservationCosts(cost,
        this.reserve('material_update_requests', [{ ...request,
          ...(request.delivery === null ? { delivery: jsonBound(LIMIT.deliveryBytes + Buffer.byteLength(JSON.stringify({ createdAt: MAX }))), delivery_hash: HASH } : {}),
          ...(request.outcome === null ? { outcome, finished_at: MAX } : {}),
        }], request));
    }
    const task = this.db.prepare('SELECT status,fence,generation FROM material_update_tasks WHERE id=? AND project_id=?').get(taskId, projectId);
    const generation = Number(this.db.prepare('SELECT generation FROM backup_project_state WHERE project_id=?').get(projectId)?.generation ?? 0);
    const work = this.db.prepare('SELECT * FROM material_update_work WHERE id=? AND project_id=? AND task_id=?').get(binding.scopeId, projectId, taskId) as BackupRow | undefined;
    // Same-generation recovery deliberately permits a new owner to adopt an
    // already closed paid response. Pausing/fencing is therefore NOT release;
    // the slot ends on adoption, cancellation or actual scope/generation loss.
    if (request && (request.outcome === null || parse<{status:string}>(request.outcome).status === 'succeeded')
      && task && !['cancelled', 'activated', 'ready'].includes(String(task.status)) && Number(task.fence) >= binding.ownerFence
      && task.generation === binding.restorationGeneration && generation === binding.restorationGeneration
      && work?.kind === 'model' && work.hash === binding.scopeHash && work.result === null)
      cost = sumReservationCosts(cost, this.reserve('material_update_work', [{ ...work, result: jsonBound(LIMIT.outputBytes),
        result_hash: HASH, request_id: id, work_hash: HASH }], work));
    this.db.prepare('UPDATE capacity_material_update_channels SET profile=?,cost=? WHERE request_id=?').run(this.meter.profile, JSON.stringify(cost), id);
  }
  private refreshControl(id: string): void {
    const row = this.db.prepare('SELECT * FROM material_update_tasks WHERE id=?').get(id) as BackupRow | undefined;
    if (!row || !['queued', 'running'].includes(String(row.status))) {
      this.db.prepare('DELETE FROM capacity_material_update_controls WHERE task_id=?').run(id); return;
    }
    const portable = portableBackupRow('material_update_tasks', row);
    const cost = this.reserve('material_update_tasks', ['\u0001', '雨', '𠮷'].map(c => ({ ...portable,
      status: 'cancelled', reason: c.repeat(200), fence: MAX, updated_at: MAX })), portable);
    this.db.prepare(`INSERT INTO capacity_material_update_controls VALUES(?,?,?,?) ON CONFLICT(task_id)
      DO UPDATE SET project_id=excluded.project_id,profile=excluded.profile,cost=excluded.cost`).run(id, row.project_id!, this.meter.profile, JSON.stringify(cost));
  }
  flush(): void {
    this.write(); const version = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    if (version !== this.schemaVersion) {
      for (const [name, sql] of this.definitions()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) fail('CAPACITY_PROFILE_CHANGED');
      this.schemaVersion = version;
    }
    for (const row of this.db.prepare('SELECT request_id FROM capacity_material_update_request_dirty').all()) this.refreshRequest(String(row.request_id));
    for (const row of this.db.prepare('SELECT task_id FROM capacity_material_update_control_dirty').all()) this.refreshControl(String(row.task_id));
    this.db.exec('DELETE FROM capacity_material_update_request_dirty; DELETE FROM capacity_material_update_control_dirty;');
  }
  measure(projectId: string): ReservationCost {
    this.write(); let cost = empty();
    for (const row of this.db.prepare('SELECT profile,cost FROM capacity_material_update_channels WHERE project_id=? UNION ALL SELECT profile,cost FROM capacity_material_update_controls WHERE project_id=?').iterate(projectId, projectId)) {
      if (row.profile !== this.meter.profile) fail('CAPACITY_PROFILE_UNSUPPORTED');
      cost = sumReservationCosts(cost, parse<ReservationCost>(row.cost));
    }
    return cost;
  }
}
