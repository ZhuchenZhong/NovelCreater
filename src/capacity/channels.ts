import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { BILLING_OBSERVATION_LIMIT } from '../billing/domain.js';
import { portableBackupRow } from '../backup/projection.js';
import type { BackupRow } from '../backup/projection.js';
import type { MaterialImageRequestAnchor } from '../materials/types.js';
import type { ProjectCapacityMeter } from './meter.js';
import { reserveBillingObservations, reserveExtensionSettlement, reserveImageDelivery, reserveModelSettlement, reserveReceivedSubmission, reserveStructureWritingDelivery, sumReservationCosts } from './reservation-cost.js';
import type { ReservationCost } from './reservation-cost.js';
import type { ModelSubmissionBinding } from '../submissions/types.js';
import { canonicalSubmissionJson } from '../submissions/domain.js';

/** Execution-local obligations. Never exported or recreated from archive input.
 * Cascades remove obsolete authority on project replacement; billing survives it.
 * The transaction admission gate includes these outstanding obligations. */
export const CAPACITY_CHANNEL_SCHEMA = `
CREATE TABLE IF NOT EXISTS capacity_model_channels (
 request_id TEXT PRIMARY KEY REFERENCES model_requests(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL, profile TEXT NOT NULL, cost TEXT NOT NULL,
 observation_slots INTEGER NOT NULL CHECK(observation_slots BETWEEN 0 AND 128),
 image TEXT, image_pending INTEGER NOT NULL CHECK(image_pending IN (0,1)), closed_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_model_channels_by_project ON capacity_model_channels(project_id);
CREATE TABLE IF NOT EXISTS capacity_extension_channels (
 call_id TEXT PRIMARY KEY REFERENCES extension_calls(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL, max_result_bytes INTEGER NOT NULL, profile TEXT NOT NULL, cost TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_extension_channels_by_project ON capacity_extension_channels(project_id);
CREATE TABLE IF NOT EXISTS capacity_output_channels (
 request_id TEXT PRIMARY KEY REFERENCES model_requests(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL, binding TEXT NOT NULL, profile TEXT NOT NULL, cost TEXT NOT NULL, closed_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_output_channels_by_project ON capacity_output_channels(project_id);
`;
export interface CapacityImagePreparation {
  scopeId: string; readId: string; viewHash: string;
  requestAnchor: MaterialImageRequestAnchor; requestOrdinal: number;
}
const empty = () => sumReservationCosts();
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
function fail(code: string): never { throw new DomainError(code, 'The local request accounting channel does not allow this operation.'); }

export class CapacityChannels {
  constructor(private readonly db: DatabaseSync, private readonly meter: ProjectCapacityMeter) {}
  private options() { return { measureStageRow: this.meter.measureStageRow.bind(this.meter) }; }
  private write(): void { if (!this.db.isTransaction) fail('CAPACITY_TRANSACTION_REQUIRED'); }
  initialize(): void {
    this.write();
    // Profiles change when codec, runtime or portable schema changes. Costs are
    // derived; execution state and still-live obligations are never discarded.
    for (const row of this.db.prepare('SELECT request_id FROM capacity_model_channels WHERE profile<>?').all(this.meter.profile)) this.refreshModel(String(row.request_id));
    for (const row of this.db.prepare('SELECT call_id FROM capacity_extension_channels WHERE profile<>?').all(this.meter.profile)) this.refreshExtension(String(row.call_id));
    for (const row of this.db.prepare('SELECT request_id FROM capacity_output_channels WHERE profile<>?').all(this.meter.profile)) this.refreshOutput(String(row.request_id));
  }
  beginModel(id: string, image?: CapacityImagePreparation): void {
    this.write();
    const row = this.db.prepare('SELECT project_id FROM model_requests WHERE id=?').get(id);
    if (!row) fail('MODEL_REQUEST_OWNER');
    // All public raw-observation sources are supported, including token-only
    // custom APIs. Only open local channels retain unused slots; history does not.
    this.db.prepare('INSERT INTO capacity_model_channels VALUES (?,?,?,?,?,?,?,NULL)')
      .run(id, row.project_id!, this.meter.profile, JSON.stringify(empty()), BILLING_OBSERVATION_LIMIT, image ? JSON.stringify(image) : null, image ? 1 : 0);
    this.refreshModel(id);
  }
  refreshModel(id: string): void {
    this.write();
    const channel = this.db.prepare('SELECT * FROM capacity_model_channels WHERE request_id=?').get(id);
    if (!channel) return; // Pre-migration callers retain their existing late-accounting contract.
    let cost = empty();
    if (channel.closed_at === null) {
      const row = this.db.prepare('SELECT * FROM model_requests WHERE id=?').get(id)!;
      const modelRow = portableBackupRow('model_requests', row as BackupRow);
      if (row.outcome === null) {
        const billingRow = this.db.prepare('SELECT * FROM billing_requests WHERE request_id=?').get(id)! as BackupRow;
        cost = sumReservationCosts(cost, reserveModelSettlement({ modelRow, billingRow }, this.options()));
      }
      cost = sumReservationCosts(cost, reserveBillingObservations({ requestId: id, projectId: String(row.project_id), slots: Number(channel.observation_slots) }, this.options()));
      if (channel.image_pending) cost = sumReservationCosts(cost, reserveImageDelivery({
        modelRow: { ...modelRow, outcome: null, finished_at: null }, ...parse<CapacityImagePreparation>(channel.image),
      }, this.options()));
    }
    this.db.prepare('UPDATE capacity_model_channels SET profile=?,cost=? WHERE request_id=?').run(this.meter.profile, JSON.stringify(cost), id);
  }
  /** Called after insertion, in the SAME transaction. A rejected new observation
   * rolls back together with its ledger row; a duplicate consumes nothing. */
  consumeObservation(id: string, inserted: boolean): void {
    this.write(); if (!inserted) return;
    this.assertObservationSlots(id);
    const channel = this.db.prepare('SELECT * FROM capacity_model_channels WHERE request_id=?').get(id);
    if (!channel) return;
    if (channel.closed_at !== null) fail('MODEL_ACCOUNTING_CLOSED');
    if (Number(channel.observation_slots) <= 0) fail('BILLING_OBSERVATION_LIMIT');
    this.db.prepare('UPDATE capacity_model_channels SET observation_slots=observation_slots-1 WHERE request_id=?').run(id);
    this.refreshModel(id);
  }
  /** Synchronous compatibility entry; a pending host read owns its own slot. */
  reconciled(id: string, inserted: boolean): void {
    this.write(); if (!inserted) return;
    if (this.db.prepare('SELECT 1 FROM capacity_reconciliation_channels WHERE request_id=? AND closed_at IS NULL').get(id)) fail('BILLING_RECONCILIATION_BUSY');
    this.db.prepare('UPDATE capacity_model_channels SET observation_slots=MAX(0,observation_slots-1) WHERE request_id=? AND closed_at IS NULL').run(id);
    this.refreshModel(id);
  }
  private assertObservationSlots(id: string): void {
    const actual = Number(this.db.prepare('SELECT COUNT(*) AS n FROM billing_observations WHERE request_id=?').get(id)!.n);
    const pending = Number(this.db.prepare('SELECT COUNT(*) AS n FROM capacity_reconciliation_channels WHERE request_id=? AND closed_at IS NULL').get(id)!.n);
    if (actual + pending > BILLING_OBSERVATION_LIMIT) fail('BILLING_OBSERVATION_LIMIT');
  }
  takeReconciliationSlot(id: string): boolean {
    this.write();
    const row = this.db.prepare('SELECT * FROM capacity_model_channels WHERE request_id=? AND closed_at IS NULL').get(id);
    if (!row) return false;
    if (Number(row.observation_slots) < 1) fail('BILLING_OBSERVATION_LIMIT');
    this.db.prepare('UPDATE capacity_model_channels SET observation_slots=observation_slots-1 WHERE request_id=?').run(id);
    this.refreshModel(id); return true;
  }
  returnReconciliationSlot(id: string): void {
    this.write();
    this.db.prepare('UPDATE capacity_model_channels SET observation_slots=observation_slots+1 WHERE request_id=? AND closed_at IS NULL').run(id);
    this.refreshModel(id);
  }
  consumeImage(id: string, image: { scopeId: string; readId: string; viewHash: string }, inserted: boolean): void {
    this.write(); if (!inserted) return;
    const channel = this.db.prepare('SELECT * FROM capacity_model_channels WHERE request_id=?').get(id);
    if (!channel) return;
    if (channel.closed_at !== null) fail('MODEL_ACCOUNTING_CLOSED');
    const expected = channel.image ? parse<CapacityImagePreparation>(channel.image) : null;
    if (!channel.image_pending || !expected || expected.scopeId !== image.scopeId || expected.readId !== image.readId || expected.viewHash !== image.viewHash) fail('MODEL_IMAGE_NOT_RESERVED');
    this.db.prepare('UPDATE capacity_model_channels SET image_pending=0 WHERE request_id=?').run(id);
    this.refreshModel(id);
  }
  closeModel(id: string, now: number): void {
    this.write();
    const row = this.db.prepare('SELECT * FROM model_requests WHERE id=?').get(id);
    if (!row || row.outcome === null) fail('MODEL_ACCOUNTING_PENDING');
    this.db.prepare('INSERT INTO capacity_model_channels VALUES (?,?,?,?,0,NULL,0,?) ON CONFLICT(request_id) DO NOTHING')
      .run(id, row.project_id!, this.meter.profile, JSON.stringify(empty()), now);
    this.db.prepare('UPDATE capacity_model_channels SET closed_at=?,observation_slots=0,image_pending=0,cost=?,profile=? WHERE request_id=? AND closed_at IS NULL')
      .run(now, JSON.stringify(empty()), this.meter.profile, id);
  }
  beginExtension(id: string, maxResultBytes: number): void {
    this.write(); const row = this.db.prepare('SELECT project_id FROM extension_calls WHERE id=?').get(id)!;
    this.db.prepare('INSERT INTO capacity_extension_channels VALUES (?,?,?,?,?)').run(id, row.project_id!, maxResultBytes, this.meter.profile, JSON.stringify(empty()));
    this.refreshExtension(id);
  }
  private refreshExtension(id: string): void {
    const channel = this.db.prepare('SELECT * FROM capacity_extension_channels WHERE call_id=?').get(id)!;
    const row = this.db.prepare('SELECT * FROM extension_calls WHERE id=?').get(id)!;
    const cost = row.outcome === null ? reserveExtensionSettlement({ callRow: portableBackupRow('extension_calls', row as BackupRow), maxResultBytes: Number(channel.max_result_bytes) }, this.options()) : empty();
    this.db.prepare('UPDATE capacity_extension_channels SET profile=?,cost=? WHERE call_id=?').run(this.meter.profile, JSON.stringify(cost), id);
  }
  finishExtension(id: string): void { this.write(); this.db.prepare('DELETE FROM capacity_extension_channels WHERE call_id=?').run(id); }
  beginOutput(id:string,binding:ModelSubmissionBinding):void {
    this.write(); const row=this.db.prepare('SELECT project_id FROM model_requests WHERE id=?').get(id)!;
    this.db.prepare('INSERT INTO capacity_output_channels VALUES (?,?,?,?,?,NULL)').run(id,row.project_id!,canonicalSubmissionJson(binding),this.meter.profile,JSON.stringify(empty()));
    this.refreshOutput(id);
  }
  private refreshOutput(id:string):void {
    this.write(); const channel=this.db.prepare('SELECT * FROM capacity_output_channels WHERE request_id=?').get(id)!;
    const row=this.db.prepare('SELECT * FROM model_requests WHERE id=?').get(id)!;
    const received=!!this.db.prepare('SELECT 1 FROM received_model_submissions WHERE request_id=?').get(id);
    const binding = parse<ModelSubmissionBinding>(channel.binding), modelRow = portableBackupRow('model_requests',row as BackupRow);
    let cost = empty();
    if (channel.closed_at === null) {
      if (!received) cost = reserveReceivedSubmission({modelRow,binding},this.options());
      if (binding.structureScopeId !== undefined && !this.db.prepare('SELECT 1 FROM structure_writing_deliveries WHERE request_id=?').get(id))
        cost = sumReservationCosts(cost, reserveStructureWritingDelivery({modelRow,scopeId:binding.structureScopeId},this.options()));
    }
    this.db.prepare('UPDATE capacity_output_channels SET profile=?,cost=? WHERE request_id=?').run(this.meter.profile,JSON.stringify(cost),id);
  }
  consumeOutput(id:string):void { this.refreshOutput(id); }
  closeOutput(id:string,now:number):void {
    this.write(); this.db.prepare('UPDATE capacity_output_channels SET closed_at=?,cost=?,profile=? WHERE request_id=? AND closed_at IS NULL').run(now,JSON.stringify(empty()),this.meter.profile,id);
  }
  measure(projectId: string) {
    let cost: ReservationCost = empty();
    for (const row of this.db.prepare('SELECT cost,profile FROM capacity_model_channels WHERE project_id=? AND closed_at IS NULL UNION ALL SELECT cost,profile FROM capacity_extension_channels WHERE project_id=? UNION ALL SELECT cost,profile FROM capacity_output_channels WHERE project_id=? AND closed_at IS NULL UNION ALL SELECT cost,profile FROM capacity_reconciliation_channels WHERE project_id=? AND closed_at IS NULL').iterate(projectId, projectId,projectId,projectId)) {
      if (row.profile !== this.meter.profile) fail('CAPACITY_PROFILE_UNSUPPORTED'); cost = sumReservationCosts(cost, parse(row.cost));
    }
    const count = (sql: string) => Number(this.db.prepare(sql).get(projectId)!.n);
    return { cost,
      openModelChannels: count('SELECT COUNT(*) AS n FROM capacity_model_channels WHERE project_id=? AND closed_at IS NULL'),
      pendingExtensionChannels: count('SELECT COUNT(*) AS n FROM capacity_extension_channels WHERE project_id=?'),
      openOutputChannels: count('SELECT COUNT(*) AS n FROM capacity_output_channels WHERE project_id=? AND closed_at IS NULL'),
      openReconciliationChannels: count('SELECT COUNT(*) AS n FROM capacity_reconciliation_channels WHERE project_id=? AND closed_at IS NULL'),
      untrackedOutputRequests: count('SELECT COUNT(*) AS n FROM model_requests WHERE project_id=? AND id NOT IN (SELECT request_id FROM capacity_output_channels)'),
      untrackedModelRequests: count('SELECT COUNT(*) AS n FROM model_requests WHERE project_id=? AND id NOT IN (SELECT request_id FROM capacity_model_channels)'),
      admissionEnforced: true as const };
  }
}
