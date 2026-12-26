import type { DatabaseSync } from 'node:sqlite';
import { createHash, timingSafeEqual } from 'node:crypto';
import { DomainError } from '../core/validation.js';
import { normalizeModelOutcome } from '../core/model-usage.js';
import type { ModelRequestOutcome } from '../core/model-usage.js';
import type { BillingObservationInput } from '../billing/types.js';
import type { BookReviewRawOutput } from '../book-closure/transport-types.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';

export type ScopedAccountingRow = Record<string, string | number | bigint | Uint8Array | null>;
type Ticket = { projectId: string; requestId: string; token: string };
interface AccountingHost {
  now(): number; observeBilling(requestId: string, observation: BillingObservationInput, observedAt: number): boolean;
  settleBilling(requestId: string, outcome: ModelRequestOutcome, finishedAt: number): void;
  outputRecorded(requestId: string): void; observationRecorded(requestId: string, inserted: boolean): void;
  requestSettled(requestId: string): void; accountingClosed(requestId: string): void;
}
/** Only the mechanically identical late callback lifecycle is shared. This
 * class cannot create a scope/request, admit a result, renew a lease or decide
 * budget/source authority. Tables are a fixed internal allowlist, not SQL from
 * model input. A revoked owner's existing ticket still records actual cost. */
export class ScopedRequestAccounting<T extends Ticket, Output extends { binding: unknown; hash: string }> {
  private readonly table: string; private readonly column: string; private readonly field: string; private readonly code: string;
  constructor(private readonly db: DatabaseSync, kind: 'material-update' | 'material-application-plan' | 'structure-plan', private readonly host: AccountingHost,
    private readonly received: (projectId: string, requestId: string) => Output | null,
    private readonly validateRaw: (value: unknown) => void) {
    if (kind !== 'material-update' && kind !== 'material-application-plan' && kind !== 'structure-plan') throw new DomainError('INVALID_INPUT', 'Unknown accounting owner');
    this.table = kind === 'material-update' ? 'material_update' : kind === 'structure-plan' ? 'structure_plan' : 'material_application_plan';
    this.column = kind === 'material-application-plan' ? 'application_id' : 'task_id'; this.field = kind === 'material-application-plan' ? 'applicationId' : 'taskId';
    this.code = kind === 'material-update' ? 'MATERIAL_UPDATE' : kind === 'structure-plan' ? 'STRUCTURE_PLAN' : 'MATERIAL_APPLICATION_PLAN';
  }
  private need(value: unknown, suffix: string): asserts value { if (!value) throw new DomainError(`${this.code}_${suffix}`, 'Scoped request accounting does not match its original local ticket.'); }
  private write(): void { this.need(this.db.isTransaction, 'TRANSACTION_REQUIRED'); }
  owner(ticket: T, closedAllowed = false): ScopedAccountingRow {
    const allowed = ['projectId', this.field, 'requestId', 'token'];
    this.need(ticket && typeof ticket === 'object' && !Array.isArray(ticket) && allowed.every(key => Object.hasOwn(ticket, key))
      && Object.keys(ticket).every(key => allowed.includes(key)), 'CORRUPT');
    this.need(typeof ticket.token === 'string' && ticket.token.length <= 200, 'REQUEST_OWNER');
    const row = this.db.prepare(`SELECT * FROM ${this.table}_request_authorities WHERE project_id=? AND request_id=?`).get(ticket.projectId, ticket.requestId);
    this.need(row && row[this.column] === (ticket as unknown as Record<string, unknown>)[this.field]
      && /^[a-f0-9]{64}$/u.test(String(row.token_hash))
      && timingSafeEqual(Buffer.from(String(row.token_hash), 'hex'), createHash('sha256').update(ticket.token).digest()), 'REQUEST_OWNER');
    this.need(closedAllowed || row.closed_at === null, 'REQUEST_CLOSED'); return row;
  }
  receiveRaw(ticket: T, raw: BookReviewRawOutput): Output {
    this.write(); const owner = this.owner(ticket), binding = JSON.parse(String(owner.binding)) as { metadata: { protocol: string } };
    this.validateRaw(raw); this.need(binding.metadata.protocol === 'copilot-sdk' || raw.protocol === binding.metadata.protocol, 'OUTPUT_PROTOCOL');
    const previous = this.received(ticket.projectId, ticket.requestId);
    if (previous) { this.need(hash(previous.binding) === hash(binding) && previous.hash === hash(raw), 'OUTPUT_CONFLICT'); return previous; }
    const payload = JSON.stringify(raw);
    this.db.prepare(`INSERT INTO ${this.table}_received_outputs VALUES(?,?,?,?,?,?,?,?,?)`).run(ticket.requestId, ticket.projectId, ticket.requestId,
      JSON.stringify(binding), payload, hash(raw), [...payload].length, Buffer.byteLength(payload), this.host.now());
    this.host.outputRecorded(ticket.requestId); return this.received(ticket.projectId, ticket.requestId)!;
  }
  observe(ticket: T, observation: BillingObservationInput): void {
    this.write(); this.owner(ticket); const inserted = this.host.observeBilling(ticket.requestId, observation, this.host.now());
    this.host.observationRecorded(ticket.requestId, inserted);
  }
  settle(ticket: T, outcome: ModelRequestOutcome): void {
    this.write(); const owner = this.owner(ticket), normalized = normalizeModelOutcome(outcome), now = this.host.now();
    if (owner.outcome !== null) { this.need(hash(JSON.parse(String(owner.outcome))) === hash(normalized), 'REQUEST_CONFLICT'); return; }
    this.host.settleBilling(ticket.requestId, normalized, now);
    this.db.prepare(`UPDATE ${this.table}_request_authorities SET outcome=?,finished_at=? WHERE request_id=?`).run(JSON.stringify(normalized), now, ticket.requestId);
    // A restore interruption is historical execution state, never overwritten
    // by a newer independent terminal bill from the old owner.
    this.db.prepare(`UPDATE ${this.table}_requests SET outcome=?,finished_at=? WHERE id=? AND outcome IS NULL`).run(JSON.stringify(normalized), now, ticket.requestId);
    this.host.requestSettled(ticket.requestId);
  }
  close(ticket: T): void {
    this.write(); const owner = this.owner(ticket, true); if (owner.closed_at !== null) return;
    this.need(owner.outcome !== null, 'ACCOUNTING_OPEN'); const outcome = normalizeModelOutcome(JSON.parse(String(owner.outcome)));
    this.need(outcome.status !== 'succeeded' || this.received(ticket.projectId, ticket.requestId), 'OUTPUT_MISSING');
    this.db.prepare(`UPDATE ${this.table}_request_authorities SET closed_at=? WHERE request_id=?`).run(this.host.now(), ticket.requestId);
    this.host.accountingClosed(ticket.requestId);
  }
}
