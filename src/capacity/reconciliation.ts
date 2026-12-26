import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { BILLING_OBSERVATION_LIMIT, billingHash, billingInteger, normalizeBillingObservation } from '../billing/domain.js';
import { BillingPersistence } from '../billing/persistence.js';
import type { BillingObservation, BillingObservationInput, BillingRequest } from '../billing/types.js';
import type { ProjectCapacityMeter } from './meter.js';
import { reserveBillingObservations, sumReservationCosts } from './reservation-cost.js';

/** Local execution authority belongs to the independent ledger, so rollback of
 * a novel cannot erase an in-flight billing read. Never included in backups. */
export const RECONCILIATION_SCHEMA = `
CREATE TABLE IF NOT EXISTS capacity_reconciliation_channels (
 request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, token_hash TEXT NOT NULL,
 connection_id TEXT NOT NULL, connection_revision INTEGER NOT NULL, generation_id TEXT NOT NULL,
 slot_from_model INTEGER NOT NULL CHECK(slot_from_model IN (0,1)),
 profile TEXT NOT NULL, cost TEXT NOT NULL, created_at INTEGER NOT NULL,
 closed_at INTEGER, observation_id TEXT,
 FOREIGN KEY(request_id,project_id) REFERENCES billing_requests(request_id,project_id)
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_reconciliation_channels_by_project ON capacity_reconciliation_channels(project_id);
`;

/** Host capability: never supplied by the browser, a model or a backup. */
export interface BillingReconciliationTicket {
  token: string; requestId: string; projectId: string;
  connectionId: string; connectionRevision: number; generationId: string;
}
interface ChannelDelegates {
  /** Transfer one still-open raw-observation slot to this independent channel. */
  takeSlot(requestId: string): boolean;
  /** Return an unused transferred slot only if the raw channel is still open. */
  returnSlot(requestId: string): void;
}
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
function fail(code: string): never { throw new DomainError(code, 'The local billing reconciliation channel does not allow this operation.'); }

export class CapacityReconciliation {
  private readonly billing: BillingPersistence;
  constructor(private readonly db: DatabaseSync, private readonly meter: ProjectCapacityMeter, private readonly channels: ChannelDelegates) {
    this.billing = new BillingPersistence(db);
  }
  private write(): void { if (!this.db.isTransaction) fail('CAPACITY_TRANSACTION_REQUIRED'); }
  initialize(): void {
    this.write();
    // Recompute derived costs on a new profile without inventing completion or
    // reclaiming an old process's capability through an elapsed-time heuristic.
    for (const row of this.db.prepare('SELECT request_id FROM capacity_reconciliation_channels WHERE profile<>?').all(this.meter.profile)) this.refresh(String(row.request_id));
  }
  private refresh(id: string): void {
    const row = this.db.prepare('SELECT project_id,closed_at FROM capacity_reconciliation_channels WHERE request_id=?').get(id)!;
    // Use the same longest observation shape as a raw slot. Otherwise borrowing
    // the slightly smaller `generation` shape would free bytes that a concurrent
    // write could take, making failure/duplicate slot return exceed its budget.
    const cost = row.closed_at === null ? reserveBillingObservations({ requestId: id, projectId: String(row.project_id), slots: 1 },
      { measureStageRow: this.meter.measureStageRow.bind(this.meter) }) : sumReservationCosts();
    this.db.prepare('UPDATE capacity_reconciliation_channels SET profile=?,cost=? WHERE request_id=?').run(this.meter.profile, JSON.stringify(cost), id);
  }
  begin(requestId: string, expectedConnectionRevision: number, now: number): BillingReconciliationTicket {
    this.write(); billingInteger(expectedConnectionRevision, 1); billingInteger(now);
    const request = this.billing.get(requestId);
    if (request.source !== 'openrouter' || request.revision !== expectedConnectionRevision || !request.generationId) fail('BILLING_RECONCILIATION_UNAVAILABLE');
    const previous = this.db.prepare('SELECT closed_at FROM capacity_reconciliation_channels WHERE request_id=?').get(requestId);
    if (previous?.closed_at === null) fail('BILLING_RECONCILIATION_BUSY');
    if (request.observationCount >= BILLING_OBSERVATION_LIMIT) fail('BILLING_OBSERVATION_LIMIT');
    const ticket: BillingReconciliationTicket = { token: randomBytes(32).toString('hex'), requestId, projectId: request.projectId,
      connectionId: request.connectionId, connectionRevision: expectedConnectionRevision, generationId: request.generationId };
    const fromModel = this.channels.takeSlot(requestId);
    this.db.prepare(`INSERT INTO capacity_reconciliation_channels VALUES (?,?,?,?,?,?,?,?,?,?,NULL,NULL)
      ON CONFLICT(request_id) DO UPDATE SET project_id=excluded.project_id,token_hash=excluded.token_hash,
      connection_id=excluded.connection_id,connection_revision=excluded.connection_revision,generation_id=excluded.generation_id,
      slot_from_model=excluded.slot_from_model,profile=excluded.profile,cost=excluded.cost,created_at=excluded.created_at,closed_at=NULL,observation_id=NULL`)
      .run(requestId, request.projectId, tokenHash(ticket.token), ticket.connectionId, ticket.connectionRevision, ticket.generationId,
        fromModel ? 1 : 0, this.meter.profile, JSON.stringify(sumReservationCosts()), now);
    this.refresh(requestId);
    return ticket;
  }
  private authorize(ticket: BillingReconciliationTicket) {
    if (!ticket || typeof ticket !== 'object' || typeof ticket.requestId !== 'string' || typeof ticket.token !== 'string' || !/^[a-f0-9]{64}$/u.test(ticket.token)) fail('BILLING_RECONCILIATION_OWNER');
    const row = this.db.prepare('SELECT * FROM capacity_reconciliation_channels WHERE request_id=?').get(ticket.requestId);
    if (!row || !timingSafeEqual(Buffer.from(String(row.token_hash), 'hex'), Buffer.from(tokenHash(ticket.token), 'hex')) ||
      row.project_id !== ticket.projectId || row.connection_id !== ticket.connectionId || row.connection_revision !== ticket.connectionRevision || row.generation_id !== ticket.generationId) fail('BILLING_RECONCILIATION_OWNER');
    return row;
  }
  finish(ticket: BillingReconciliationTicket, input: BillingObservationInput, now: number): BillingRequest {
    this.write(); billingInteger(now); const row = this.authorize(ticket), normalized = normalizeBillingObservation(input);
    if (normalized.source !== 'generation' || normalized.generationId !== ticket.generationId) fail('BILLING_GENERATION_MISMATCH');
    const id = billingHash({ requestId: ticket.requestId, input: normalized });
    if (row.closed_at !== null) {
      if (row.observation_id !== id) fail('BILLING_RECONCILIATION_CLOSED');
      return this.billing.get(ticket.requestId);
    }
    const inserted = !this.db.prepare('SELECT 1 FROM billing_observations WHERE id=?').get(id);
    const observation: BillingObservation = { ...normalized, id, requestId: ticket.requestId, projectId: ticket.projectId, observedAt: now };
    // The capability already binds the one generation known before I/O. A later
    // contradictory raw receipt must not discard this completed provider read.
    this.billing.mergeObservation(observation);
    this.db.prepare('UPDATE capacity_reconciliation_channels SET closed_at=?,observation_id=?,cost=?,profile=? WHERE request_id=?')
      .run(now, id, JSON.stringify(sumReservationCosts()), this.meter.profile, ticket.requestId);
    if (!inserted && row.slot_from_model) this.channels.returnSlot(ticket.requestId);
    return this.billing.get(ticket.requestId);
  }
  /** Call only once the HTTP operation has completed or cancellation has joined.
   * A local persistence failure in finish must leave this obligation open. */
  close(ticket: BillingReconciliationTicket, now: number): void {
    this.write(); billingInteger(now); const row = this.authorize(ticket);
    if (row.closed_at !== null) return;
    this.db.prepare('UPDATE capacity_reconciliation_channels SET closed_at=?,cost=?,profile=? WHERE request_id=?')
      .run(now, JSON.stringify(sumReservationCosts()), this.meter.profile, ticket.requestId);
    if (row.slot_from_model) this.channels.returnSlot(ticket.requestId);
  }
}
