import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { BILLING_OBSERVATION_LIMIT } from '../billing/domain.js';
import { BOOK_REPAIR_WORK_RAW_LIMITS } from '../agent/book-repair-work-wire.js';
import type { BookRepairWorkRequestBinding } from '../book-closure/repair-work-execution-persistence.js';
import { readBookRepairWorkRecovery } from '../book-closure/repair-work-execution-persistence.js';
import type { BackupRow, BackupTable } from '../backup/projection.js';
import { portableBackupRow } from '../backup/projection.js';
import type { ProjectCapacityMeter } from './meter.js';
import { reserveBillingObservations, reserveRow, sumReservationCosts } from './reservation-cost.js';
import type { ReservationCost } from './reservation-cost.js';

/** Independent from the ordinary writing request's billing reservation. Local
 * channels survive replacement so a displaced paid response can still arrive. */
export const BOOK_REPAIR_WORK_CAPACITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS capacity_book_repair_work_channels (
 request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, profile TEXT NOT NULL,
 cost TEXT NOT NULL, closed_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_book_repair_work_channels_by_project ON capacity_book_repair_work_channels(project_id);
CREATE TABLE IF NOT EXISTS capacity_book_repair_work_dirty (request_id TEXT PRIMARY KEY) STRICT;
`;
const MAX = Number.MAX_SAFE_INTEGER, ID = 'x'.repeat(200), HASH = 'f'.repeat(64);
const empty = () => sumReservationCosts();
const parse = <T>(raw: unknown): T => JSON.parse(String(raw)) as T;
// JSON text is stored as a string inside archive rows; quotes bound the second
// encoding as well as the original SQLite TEXT bytes independently.
const jsonBound = (bytes: number) => '"'.repeat(bytes);
const outcome = JSON.stringify({ status: 'failed', errorCode: 'INVALID_REQUEST', usage: {
  status: 'known', inputTokens: 1_000_000_000, outputTokens: 1_000_000_000,
  cachedInputTokens: 1_000_000_000, reasoningTokens: 1_000_000_000,
} });
function fail(code: string): never { throw new DomainError(code, 'Repair work retains capacity for its exact paid output and unadopted result.'); }

export class BookRepairWorkCapacityChannels {
  private schemaVersion = -1;
  constructor(private readonly db: DatabaseSync, private readonly meter: ProjectCapacityMeter) {}
  private write(): void { if (!this.db.isTransaction) fail('CAPACITY_TRANSACTION_REQUIRED'); }
  private reserve(table: BackupTable, row: BackupRow, current?: BackupRow): ReservationCost {
    return reserveRow(table, [row], { measureStageRow: this.meter.measureStageRow.bind(this.meter) }, current);
  }
  private definitions(): Map<string, string> {
    const definitions = new Map<string, string>();
    for (const [table, key] of [
      ['book_repair_work_request_authorities', 'request_id'], ['book_repair_work_requests', 'id'],
      ['book_repair_work_deliveries', 'request_id'], ['book_repair_work_received_outputs', 'request_id'],
      ['book_repair_work_results', 'request_id'], ['model_requests', 'id'],
      ['billing_requests', 'request_id'], ['billing_observations', 'request_id'],
      ['capacity_model_channels', 'request_id'],
    ] as const) for (const [suffix, operation, sides] of [['i', 'INSERT', ['NEW']], ['u', 'UPDATE', ['OLD', 'NEW']], ['d', 'DELETE', ['OLD']]] as const) {
      const name = `capacity_repair_${table}_${suffix}`;
      definitions.set(name, `CREATE TRIGGER ${name} AFTER ${operation} ON ${table} BEGIN ${sides.map(side =>
        `INSERT INTO capacity_book_repair_work_dirty SELECT ${side}.${key} ON CONFLICT DO NOTHING;`).join(' ')} END`);
    }
    // Candidate/scope replacement, lease revocation and restoration can end
    // adoption authority without closing the paid-output retention channel.
    for (const [table, predicate] of [['jobs', 'job_id=@.id'], ['book_repair_work_scopes', "json_extract(binding,'$.scopeId')=@.id"],
      ['backup_project_state', 'project_id=@.project_id']] as const)
      for (const [suffix, operation, sides] of [['i', 'INSERT', ['NEW']], ['u', 'UPDATE', ['OLD', 'NEW']], ['d', 'DELETE', ['OLD']]] as const) {
        const name = `capacity_repair_owner_${table}_${suffix}`;
        definitions.set(name, `CREATE TRIGGER ${name} AFTER ${operation} ON ${table} BEGIN ${sides.map(side =>
          `INSERT INTO capacity_book_repair_work_dirty SELECT request_id FROM book_repair_work_request_authorities WHERE ${predicate.replaceAll('@', side)} ON CONFLICT DO NOTHING;`).join(' ')} END`);
      }
    return definitions;
  }
  initialize(): void {
    this.write(); this.db.exec(BOOK_REPAIR_WORK_CAPACITY_SCHEMA);
    for (const [name, sql] of this.definitions()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) {
      this.db.exec(`DROP TRIGGER IF EXISTS ${name}`); this.db.exec(sql);
    }
    this.schemaVersion = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    this.db.exec('INSERT INTO capacity_book_repair_work_dirty SELECT request_id FROM capacity_book_repair_work_channels WHERE true ON CONFLICT DO NOTHING;');
    this.flush();
  }
  beginRequest(id: string): void {
    this.write(); const row = this.db.prepare('SELECT project_id FROM book_repair_work_request_authorities WHERE request_id=?').get(id);
    if (!row) fail('BOOK_REPAIR_WORK_REQUEST_OWNER');
    this.db.prepare('INSERT INTO capacity_book_repair_work_channels VALUES(?,?,?,?,NULL)').run(id, row.project_id!, this.meter.profile, JSON.stringify(empty()));
    this.refreshRequest(id);
  }
  closeRequest(id: string, now: number): void {
    this.write();
    this.db.prepare('UPDATE capacity_book_repair_work_channels SET closed_at=COALESCE(closed_at,?) WHERE request_id=?').run(now, id);
    this.refreshRequest(id);
  }
  refreshRequest(id: string): void {
    this.write(); const channel = this.db.prepare('SELECT * FROM capacity_book_repair_work_channels WHERE request_id=?').get(id);
    if (!channel) return;
    const authority = this.db.prepare('SELECT * FROM book_repair_work_request_authorities WHERE request_id=?').get(id);
    if (!authority) fail('BOOK_REPAIR_WORK_REQUEST_OWNER');
    const binding = parse<BookRepairWorkRequestBinding>(authority.binding), projectId = String(channel.project_id), jobId = String(authority.job_id);
    let cost = empty();
    if (channel.closed_at === null) {
      // Replacement removes ordinary model channels with their request FKs.
      // The independent repair authority and billing ledger survive. Transfer
      // only those missing reservations; never recreate execution authority.
      if (!this.db.prepare('SELECT 1 FROM capacity_model_channels WHERE request_id=?').get(id)) {
        const billing = this.db.prepare('SELECT * FROM billing_requests WHERE request_id=? AND project_id=?').get(id, projectId) as BackupRow | undefined;
        if (!billing) fail('BOOK_REPAIR_WORK_REQUEST_OWNER');
        if (billing.outcome === null) cost = sumReservationCosts(cost,
          this.reserve('billing_requests', { ...billing, outcome, finished_at: MAX }, billing));
        const count = Number(this.db.prepare('SELECT COUNT(*) n FROM billing_observations WHERE request_id=?').get(id)!.n);
        if (!Number.isSafeInteger(count) || count < 0 || count > BILLING_OBSERVATION_LIMIT) fail('BILLING_OBSERVATION_LIMIT');
        cost = sumReservationCosts(cost, reserveBillingObservations({ requestId: id, projectId, slots: BILLING_OBSERVATION_LIMIT - count },
          { measureStageRow: this.meter.measureStageRow.bind(this.meter) }));
        const historical = this.db.prepare(`SELECT m.* FROM model_requests m JOIN book_repair_work_requests r ON r.id=m.id
          WHERE m.id=? AND m.project_id=? AND m.job_id=? AND r.binding=?`).get(id, projectId, jobId, String(authority.binding)) as BackupRow | undefined;
        if (historical) {
          const portable = portableBackupRow('model_requests', historical);
          cost = sumReservationCosts(cost, this.reserve('model_requests', { ...portable, outcome, finished_at: MAX }, portable));
        }
      }
      if (!this.db.prepare('SELECT 1 FROM book_repair_work_received_outputs WHERE request_id=?').get(id)) cost = sumReservationCosts(cost,
        this.reserve('book_repair_work_received_outputs', { id, project_id: projectId, request_id: id,
          binding: String(authority.binding), payload: jsonBound(BOOK_REPAIR_WORK_RAW_LIMITS.bytes), payload_hash: HASH,
          code_points: BOOK_REPAIR_WORK_RAW_LIMITS.codePoints, bytes: BOOK_REPAIR_WORK_RAW_LIMITS.bytes, created_at: MAX }));
      if (!this.db.prepare('SELECT 1 FROM book_repair_work_deliveries WHERE request_id=?').get(id)) cost = sumReservationCosts(cost,
        this.reserve('book_repair_work_deliveries', { request_id: id, project_id: projectId, job_id: jobId, hash: HASH, created_at: MAX,
          payload: JSON.stringify({ requestId: id, projectId, jobId, bindingHash: HASH, packetHash: HASH,
            requestHash: HASH, protocol: 'openai-completions', role: 'user', occurrences: 1, createdAt: MAX,
            ...(binding.input.scope.visualRequirement ? { visual: { version: 'book-source-image-delivery-v1',
              image: binding.input.scope.visualRequirement.image } } : {}) }) }));
    }
    const request = this.db.prepare('SELECT r.binding,m.outcome FROM book_repair_work_requests r JOIN model_requests m ON m.id=r.id WHERE r.id=? AND r.project_id=? AND r.job_id=?').get(id, projectId, jobId);
    const job = this.db.prepare('SELECT status,fence FROM jobs WHERE id=? AND project_id=?').get(jobId, projectId);
    const generation = Number(this.db.prepare('SELECT generation FROM backup_project_state WHERE project_id=?').get(projectId)?.generation ?? 0);
    const scope = this.db.prepare('SELECT pass_id,hash FROM book_repair_work_scopes WHERE id=? AND project_id=? AND job_id=?').get(binding.scopeId, projectId, jobId);
    // Closed successful raw remains an obligation through pause/reclaim in this
    // generation. Reuse exactly the recovery proof; this reserves space only,
    // and never grants the old owner a live lease or portable execution rights.
    const recoverable = request && scope && job && !['completed', 'cancelled'].includes(String(job.status))
      && readBookRepairWorkRecovery(this.db, projectId, jobId, binding.input, id, generation) !== null;
    const originalOwner = request && request.binding === authority.binding && (request.outcome === null || parse<{status:string}>(request.outcome).status === 'succeeded')
      && job?.status === 'running' && job.fence === binding.ownerFence && generation === binding.restorationGeneration
      && scope?.hash === binding.scopeHash && !this.db.prepare('SELECT 1 FROM book_repair_work_results WHERE scope_id=?').get(binding.scopeId);
    if (originalOwner || recoverable)
      cost = sumReservationCosts(cost, this.reserve('book_repair_work_results', { id: ID, project_id: projectId, job_id: jobId,
        pass_id: String(scope!.pass_id), scope_id: binding.scopeId, request_id: id, payload: jsonBound(200000), hash: HASH, created_at: MAX }));
    this.db.prepare('UPDATE capacity_book_repair_work_channels SET profile=?,cost=? WHERE request_id=?').run(this.meter.profile, JSON.stringify(cost), id);
  }
  flush(): void {
    this.write(); const version = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    if (version !== this.schemaVersion) {
      for (const [name, sql] of this.definitions()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) fail('CAPACITY_PROFILE_CHANGED');
      this.schemaVersion = version;
    }
    for (const row of this.db.prepare('SELECT request_id FROM capacity_book_repair_work_dirty').all()) this.refreshRequest(String(row.request_id));
    this.db.exec('DELETE FROM capacity_book_repair_work_dirty;');
  }
  measure(projectId: string): ReservationCost {
    this.write(); let cost = empty();
    for (const row of this.db.prepare('SELECT profile,cost FROM capacity_book_repair_work_channels WHERE project_id=?').iterate(projectId)) {
      if (row.profile !== this.meter.profile) fail('CAPACITY_PROFILE_UNSUPPORTED');
      cost = sumReservationCosts(cost, parse<ReservationCost>(row.cost));
    }
    return cost;
  }
}
