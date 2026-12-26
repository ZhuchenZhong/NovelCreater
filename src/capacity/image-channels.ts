import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { BILLING_OBSERVATION_LIMIT, BILLING_IMAGE_OBSERVATION_MAX_BYTES } from '../billing/domain.js';
import { IMAGE_TASK_LIMITS } from '../images/types.js';
import type { ImageRequestBinding } from '../images/types.js';
import type { BackupRow, BackupTable } from '../backup/projection.js';
import { portableBackupRow } from '../backup/projection.js';
import type { ProjectCapacityMeter } from './meter.js';
import { reserveRow, sumReservationCosts } from './reservation-cost.js';
import type { ReservationCost } from './reservation-cost.js';

/** Local obligations survive replacement of the restorable image task. */
export const IMAGE_CAPACITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS capacity_image_channels (
 request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, profile TEXT NOT NULL,
 cost TEXT NOT NULL, observation_slots INTEGER NOT NULL, closed_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_image_channels_by_project ON capacity_image_channels(project_id);
CREATE TABLE IF NOT EXISTS capacity_image_controls (
 task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, profile TEXT NOT NULL, cost TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_image_controls_by_project ON capacity_image_controls(project_id);
CREATE TABLE IF NOT EXISTS capacity_image_request_dirty (request_id TEXT PRIMARY KEY) STRICT;
CREATE TABLE IF NOT EXISTS capacity_image_control_dirty (task_id TEXT PRIMARY KEY) STRICT;
`;
const MAX = Number.MAX_SAFE_INTEGER, ID = 'x'.repeat(200), HASH = 'f'.repeat(64);
const empty = () => sumReservationCosts();
const parse = <T>(raw: unknown): T => JSON.parse(String(raw)) as T;
const unknownOutcome = JSON.stringify({ status: 'failed', errorCode: 'INVALID_REQUEST', usage: {
  status: 'known', inputTokens: 1_000_000_000, outputTokens: 1_000_000_000,
  cachedInputTokens: 1_000_000_000, reasoningTokens: 1_000_000_000,
} });
function fail(code: string): never { throw new DomainError(code, 'Image request capacity must remain reserved until local accounting and output are complete.'); }

/** A JSON payload is already serialized and byte-bounded. An ASCII quote per
 * allowed byte conservatively bounds both the SQLite TEXT and its outer JSON
 * escaping; no compressibility assumption is used. These are cost sentinels,
 * not domain objects or data which will ever be inserted. */
const jsonBound = (bytes: number) => '"'.repeat(bytes);

export class ImageCapacityChannels {
  private schemaVersion = -1;
  private readonly assetCosts = new Map<string, ReservationCost>();
  constructor(private readonly db: DatabaseSync, private readonly meter: ProjectCapacityMeter) {}
  private write() { if (!this.db.isTransaction) fail('CAPACITY_TRANSACTION_REQUIRED'); }
  private reserve(table: BackupTable, rows: BackupRow[], current?: BackupRow) {
    return reserveRow(table, rows, { measureStageRow: this.meter.measureStageRow.bind(this.meter) }, current);
  }
  private assets(projectId: string): ReservationCost {
    let cost = this.assetCosts.get(projectId);
    if (!cost) {
      cost = sumReservationCosts(...(['raw', 'view'] as const).map(role => this.reserve('image_asset_bytes', [{
        output_id: ID, project_id: projectId, role, hash: HASH, mime_type: 'image/jpeg',
        data_base64: 'A'.repeat(4 * Math.ceil((role === 'raw' ? IMAGE_TASK_LIMITS.rawBytes : IMAGE_TASK_LIMITS.viewBytes) / 3)),
      }])));
      this.assetCosts.set(projectId, cost);
    }
    return cost;
  }
  private definitions() {
    const result = new Map<string, string>();
    for (const table of ['image_tasks', 'image_attempts', 'image_briefs', 'image_reviews', 'image_deliveries', 'image_received_outputs', 'image_request_authorities']) {
      const control = table === 'image_tasks', key = control ? 'id' : 'request_id';
      for (const [suffix, operation, sides] of [['i', 'INSERT', ['NEW']], ['u', 'UPDATE', ['OLD', 'NEW']], ['d', 'DELETE', ['OLD']]] as const) {
        const name = `capacity_images_${table}_${suffix}`;
        result.set(name, `CREATE TRIGGER ${name} AFTER ${operation} ON ${table} BEGIN ${sides.map(side =>
          `INSERT INTO ${control ? 'capacity_image_control_dirty' : 'capacity_image_request_dirty'} VALUES(${side}.${key}) ON CONFLICT DO NOTHING;`).join(' ')} END`);
      }
    }
    return result;
  }
  initialize() {
    this.write(); this.db.exec(IMAGE_CAPACITY_SCHEMA);
    for (const [name, sql] of this.definitions()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) {
      this.db.exec(`DROP TRIGGER IF EXISTS ${name}`); this.db.exec(sql);
    }
    this.schemaVersion = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    this.db.exec(`INSERT INTO capacity_image_request_dirty SELECT request_id FROM capacity_image_channels WHERE true ON CONFLICT DO NOTHING;
      INSERT INTO capacity_image_control_dirty SELECT id FROM image_tasks WHERE true ON CONFLICT DO NOTHING;
      INSERT INTO capacity_image_control_dirty SELECT task_id FROM capacity_image_controls WHERE true ON CONFLICT DO NOTHING;`);
    this.flush();
  }
  beginRequest(id: string) {
    this.write(); const row = this.db.prepare('SELECT project_id FROM image_request_authorities WHERE request_id=?').get(id);
    if (!row) fail('IMAGE_REQUEST_OWNER');
    this.db.prepare('INSERT INTO capacity_image_channels VALUES (?,?,?,?,?,NULL)').run(id, row.project_id!, this.meter.profile, JSON.stringify(empty()), BILLING_OBSERVATION_LIMIT);
    this.refreshRequest(id);
  }
  observationRecorded(id: string, inserted: boolean) {
    this.write(); if (!inserted) return;
    const row = this.db.prepare('SELECT observation_slots,closed_at FROM capacity_image_channels WHERE request_id=?').get(id);
    if (!row || row.closed_at !== null) fail('IMAGE_ACCOUNTING_CLOSED');
    if (Number(row.observation_slots) <= 0) fail('BILLING_OBSERVATION_LIMIT');
    this.db.prepare('UPDATE capacity_image_channels SET observation_slots=observation_slots-1 WHERE request_id=?').run(id);
    this.refreshRequest(id);
  }
  closeRequest(id: string, now: number) {
    this.write();
    this.db.prepare('UPDATE capacity_image_channels SET closed_at=?,observation_slots=0,cost=?,profile=? WHERE request_id=? AND closed_at IS NULL')
      .run(now, JSON.stringify(empty()), this.meter.profile, id);
  }
  refreshRequest(id: string) {
    this.write(); const channel = this.db.prepare('SELECT * FROM capacity_image_channels WHERE request_id=?').get(id);
    if (!channel) return;
    let cost = empty();
    if (channel.closed_at === null) {
      const authority = this.db.prepare('SELECT * FROM image_request_authorities WHERE request_id=?').get(id);
      const billing = this.db.prepare('SELECT * FROM billing_requests WHERE request_id=?').get(id) as BackupRow | undefined;
      if (!authority || !billing) fail('IMAGE_REQUEST_OWNER');
      const projectId = String(channel.project_id), binding = parse<ImageRequestBinding>(authority.binding);
      if (billing.outcome === null) cost = sumReservationCosts(cost, this.reserve('billing_requests', [{ ...billing, outcome: unknownOutcome, finished_at: MAX }], billing));
      const attempt = this.db.prepare('SELECT * FROM image_attempts WHERE request_id=?').get(id) as BackupRow | undefined;
      if (attempt?.outcome === null) cost = sumReservationCosts(cost, this.reserve('image_attempts', [{ ...attempt, output_id: ID, outcome: unknownOutcome, finished_at: MAX }], attempt));
      // A valid input observation is <= 4 KiB. Deliberately larger quoted
      // padding plus maximum indexed fields bound all supported v2 shapes.
      const payload = JSON.stringify({ id: HASH, requestId: id, projectId, observedAt: MAX,
        generationId: `gen-${'g'.repeat(124)}`, padding: jsonBound(BILLING_IMAGE_OBSERVATION_MAX_BYTES) });
      const observation = this.reserve('billing_observations', [{ id: HASH, request_id: id, project_id: projectId, payload }]);
      cost = sumReservationCosts(cost, ...Array.from({ length: Number(channel.observation_slots) }, () => observation));
      const common = { id: ID, project_id: projectId, task_id: String(authority.task_id), request_id: id, created_at: MAX };
      if (binding.stage === 'brief' && !this.db.prepare('SELECT 1 FROM image_briefs WHERE request_id=?').get(id))
        cost = sumReservationCosts(cost, this.reserve('image_briefs', [{ ...common, hash: HASH, payload: jsonBound(IMAGE_TASK_LIMITS.briefBytes) }]));
      if (binding.stage === 'generate' && !this.db.prepare('SELECT 1 FROM image_received_outputs WHERE request_id=?').get(id)) {
        if (!binding.brief) fail('IMAGE_REQUEST_OWNER');
        cost = sumReservationCosts(cost,
          this.reserve('image_received_outputs', [{ id: ID, project_id: projectId, request_id: id, target_key: binding.targetKey,
            target: JSON.stringify(binding.target), context_hash: binding.contextHash, brief_id: binding.brief.id, brief_hash: binding.brief.hash,
            brief: JSON.stringify(binding.brief.payload), artifact: jsonBound(4096), artifact_hash: HASH, created_at: MAX }]),
          this.assets(projectId),
        );
      }
      if (binding.stage === 'review') {
        if (!this.db.prepare('SELECT 1 FROM image_reviews WHERE request_id=?').get(id)) cost = sumReservationCosts(cost,
          this.reserve('image_reviews', [{ ...common, output_id: ID, brief_hash: HASH, payload: jsonBound(IMAGE_TASK_LIMITS.reviewBytes) }]));
      }
      // A repair brief must see its exact failed output before it can be saved.
      // Reserve that delivery independently of the later review's own receipt.
      if (binding.stage === 'review' || binding.stage === 'brief' && binding.version === 'image-request-binding-v2' && binding.repair !== null) {
        if (!this.db.prepare('SELECT 1 FROM image_deliveries WHERE request_id=?').get(id)) cost = sumReservationCosts(cost,
          this.reserve('image_deliveries', [{ request_id: id, project_id: projectId, output_id: ID, view_hash: HASH, wire_hash: HASH, bytes: IMAGE_TASK_LIMITS.viewBytes, created_at: MAX }]));
      }
    }
    this.db.prepare('UPDATE capacity_image_channels SET profile=?,cost=? WHERE request_id=?').run(this.meter.profile, JSON.stringify(cost), id);
  }
  private refreshControl(id: string) {
    const row = this.db.prepare('SELECT * FROM image_tasks WHERE id=?').get(id) as BackupRow | undefined;
    if (!row || ['completed', 'cancelled'].includes(String(row.status))) { this.db.prepare('DELETE FROM capacity_image_controls WHERE task_id=?').run(id); return; }
    const portable = portableBackupRow('image_tasks', row);
    // One final status/reason replacement and one adopted binding; no event log
    // is appended by these operations. Historical bindings remain immutable.
    const cost = sumReservationCosts(this.reserve('image_tasks', ['\u0001', '雨', '𠮷'].map(character => ({ ...portable,
      status: 'cancelled', phase: 'generate', reason: character.repeat(IMAGE_TASK_LIMITS.reasonCharacters), fence: MAX, updated_at: MAX })), portable),
      this.reserve('image_bindings', [{ id: ID, project_id: row.project_id!, target_key: row.target_key!, target: row.target!,
        output_id: ID, review_id: ID, revision: MAX, adopted_at: MAX }]));
    this.db.prepare('INSERT INTO capacity_image_controls VALUES (?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET project_id=excluded.project_id,profile=excluded.profile,cost=excluded.cost')
      .run(id, row.project_id!, this.meter.profile, JSON.stringify(cost));
  }
  flush() {
    this.write(); const version = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    if (version !== this.schemaVersion) {
      for (const [name, sql] of this.definitions()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) fail('CAPACITY_PROFILE_CHANGED');
      this.schemaVersion = version;
    }
    for (const row of this.db.prepare('SELECT request_id FROM capacity_image_request_dirty').all()) this.refreshRequest(String(row.request_id));
    for (const row of this.db.prepare('SELECT task_id FROM capacity_image_control_dirty').all()) this.refreshControl(String(row.task_id));
    this.db.exec('DELETE FROM capacity_image_request_dirty; DELETE FROM capacity_image_control_dirty;');
  }
  measure(projectId: string): ReservationCost {
    this.write(); let cost = empty();
    for (const row of this.db.prepare('SELECT profile,cost FROM capacity_image_channels WHERE project_id=? AND closed_at IS NULL UNION ALL SELECT profile,cost FROM capacity_image_controls WHERE project_id=?').iterate(projectId, projectId)) {
      if (row.profile !== this.meter.profile) fail('CAPACITY_PROFILE_UNSUPPORTED');
      cost = sumReservationCosts(cost, parse<ReservationCost>(row.cost));
    }
    return cost;
  }
}
