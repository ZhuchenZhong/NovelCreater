import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { BILLING_OBSERVATION_LIMIT } from '../billing/domain.js';
import { BOOK_REVIEW_RAW_MAX_BYTES, BOOK_REVIEW_RAW_MAX_CODE_POINTS, BOOK_REVIEW_DELIVERY_MAX_BYTES, BOOK_REVIEW_ASSESSMENT_MAX_BYTES } from '../book-closure/execution-types.js';
import type { BookReviewRequestBinding, BookReviewModelRequestBinding, BookReviewSourceRequestBinding, BookAggregateReviewRequestBinding, BookRepairPlanningRequestBinding, BookReaderRequestBinding } from '../book-closure/execution-types.js';
import { BOOK_SOURCE_REVIEW_LIMITS } from '../book-closure/source-review-domain.js';
import type { BackupRow, BackupTable } from '../backup/projection.js';
import { portableBackupRow } from '../backup/projection.js';
import type { ProjectCapacityMeter } from './meter.js';
import { reserveBillingObservations, reserveRow, sumReservationCosts } from './reservation-cost.js';
import type { ReservationCost } from './reservation-cost.js';

/** Local obligations outlive replacement of the portable review task. */
export const BOOK_REVIEW_CAPACITY_SCHEMA = `
CREATE TABLE IF NOT EXISTS capacity_book_review_channels (
 request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, profile TEXT NOT NULL,
 cost TEXT NOT NULL, observation_slots INTEGER NOT NULL, closed_at INTEGER
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_book_review_channels_by_project ON capacity_book_review_channels(project_id);
CREATE TABLE IF NOT EXISTS capacity_book_review_controls (
 task_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, profile TEXT NOT NULL, cost TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_book_review_controls_by_project ON capacity_book_review_controls(project_id);
CREATE TABLE IF NOT EXISTS capacity_book_review_request_dirty (request_id TEXT PRIMARY KEY) STRICT;
CREATE TABLE IF NOT EXISTS capacity_book_review_control_dirty (task_id TEXT PRIMARY KEY) STRICT;
`;
const MAX = Number.MAX_SAFE_INTEGER, ID = 'x'.repeat(200), HASH = 'f'.repeat(64);
// Persisted synthesis rows have independent SQL byte ceilings. Issue review
// reserves all assess rows; source classification reserves its maximum issues.
const SYNTHESIS_ROW_BYTES = 262144, ROUND_RECEIPT_BYTES = 64000, ROUND_PROVENANCE_BYTES = 16000;
const READER_RESULT_BYTES = 200000;
const empty = () => sumReservationCosts();
const parse = <T>(raw: unknown): T => JSON.parse(String(raw)) as T;
// A serialized JSON byte can need at most two bytes in its containing JSON
// string. Quoted ASCII bounds both that escaping and SQLite's original TEXT.
const jsonBound = (bytes: number) => '"'.repeat(bytes);
const outcome = JSON.stringify({ status: 'failed', errorCode: 'INVALID_REQUEST', usage: {
  status: 'known', inputTokens: 1_000_000_000, outputTokens: 1_000_000_000,
  cachedInputTokens: 1_000_000_000, reasoningTokens: 1_000_000_000,
} });
function fail(code: string): never { throw new DomainError(code, 'Whole-book request capacity remains reserved until its output and accounting are closed.'); }

export class BookReviewCapacityChannels {
  private schemaVersion = -1;
  constructor(private readonly db: DatabaseSync, private readonly meter: ProjectCapacityMeter) {}
  private write() { if (!this.db.isTransaction) fail('CAPACITY_TRANSACTION_REQUIRED'); }
  private reserve(table: BackupTable, rows: BackupRow[], current?: BackupRow) {
    return reserveRow(table, rows, { measureStageRow: this.meter.measureStageRow.bind(this.meter) }, current);
  }
  private definitions() {
    const result = new Map<string, string>();
    for (const [table, key, control] of [
      ['book_review_tasks', 'id', true], ['book_review_requests', 'id', false],
      ['book_review_deliveries', 'request_id', false], ['book_review_received_outputs', 'request_id', false],
      ['book_review_assessments', 'request_id', false], ['book_review_request_authorities', 'request_id', false],
      ['book_review_work_results', 'request_id', false], ['book_review_ledger_rounds', 'request_id', false],
      ['book_reader_results', 'request_id', false],
    ] as const) for (const [suffix, operation, sides] of [['i', 'INSERT', ['NEW']], ['u', 'UPDATE', ['OLD', 'NEW']], ['d', 'DELETE', ['OLD']]] as const) {
      const name = `capacity_books_${table}_${suffix}`;
      result.set(name, `CREATE TRIGGER ${name} AFTER ${operation} ON ${table} BEGIN ${sides.map(side =>
        `INSERT INTO ${control ? 'capacity_book_review_control_dirty' : 'capacity_book_review_request_dirty'} SELECT ${side}.${key} WHERE ${side}.${key} IS NOT NULL ON CONFLICT DO NOTHING;`
        + (control ? ` INSERT INTO capacity_book_review_request_dirty SELECT request_id FROM book_review_request_authorities WHERE task_id=${side}.${key} ON CONFLICT DO NOTHING;` : '')).join(' ')} END`);
    }
    // Scopes and ledger heads can revoke adoption independently of accounting.
    // Host-import rounds have no request ID; their run changes invalidate any
    // outstanding model scope without inventing a request for the host import.
    for (const [table, key] of [['book_review_closure_runs', 'id'], ['book_review_work_scopes', 'run_id'],
      ['book_review_issue_versions', 'run_id'], ['book_review_work_results', 'run_id']] as const) {
      for (const [suffix, operation, sides] of [['i', 'INSERT', ['NEW']], ['u', 'UPDATE', ['OLD', 'NEW']], ['d', 'DELETE', ['OLD']]] as const) {
        const name = `capacity_books_run_${table}_${suffix}`;
        result.set(name, `CREATE TRIGGER ${name} AFTER ${operation} ON ${table} BEGIN ${sides.map(side =>
          `INSERT INTO capacity_book_review_request_dirty SELECT request_id FROM book_review_request_authorities WHERE json_extract(binding,'$.runId')=${side}.${key} ON CONFLICT DO NOTHING;`).join(' ')} END`);
      }
    }
    // An adopted result consumes its scope for all sibling attempts. A final
    // assessment also ends adoption for the unit, including older leaf calls.
    for (const table of ['book_reader_scopes', 'book_reader_results', 'book_review_assessments'] as const) {
      for (const [suffix, operation, sides] of [['i', 'INSERT', ['NEW']], ['u', 'UPDATE', ['OLD', 'NEW']], ['d', 'DELETE', ['OLD']]] as const) {
        const name = `capacity_books_reader_${table}_${suffix}`;
        result.set(name, `CREATE TRIGGER ${name} AFTER ${operation} ON ${table} BEGIN ${sides.map(side =>
          `INSERT INTO capacity_book_review_request_dirty SELECT request_id FROM book_review_request_authorities WHERE project_id=${side}.project_id AND task_id=${side}.task_id AND json_extract(binding,'$.unitId')=${side}.unit_id ON CONFLICT DO NOTHING;`).join(' ')} END`);
      }
    }
    return result;
  }
  initialize() {
    this.write(); this.db.exec(BOOK_REVIEW_CAPACITY_SCHEMA);
    for (const [name, sql] of this.definitions()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) {
      this.db.exec(`DROP TRIGGER IF EXISTS ${name}`); this.db.exec(sql);
    }
    this.schemaVersion = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    this.db.exec(`INSERT INTO capacity_book_review_request_dirty SELECT request_id FROM capacity_book_review_channels WHERE true ON CONFLICT DO NOTHING;
      INSERT INTO capacity_book_review_control_dirty SELECT id FROM book_review_tasks WHERE true ON CONFLICT DO NOTHING;
      INSERT INTO capacity_book_review_control_dirty SELECT task_id FROM capacity_book_review_controls WHERE true ON CONFLICT DO NOTHING;`);
    this.flush();
  }
  beginRequest(id: string) {
    this.write(); const row = this.db.prepare('SELECT project_id FROM book_review_request_authorities WHERE request_id=?').get(id);
    if (!row) fail('BOOK_REVIEW_REQUEST_OWNER');
    this.db.prepare('INSERT INTO capacity_book_review_channels VALUES (?,?,?,?,?,NULL)').run(id, row.project_id!, this.meter.profile, JSON.stringify(empty()), BILLING_OBSERVATION_LIMIT);
    this.refreshRequest(id);
  }
  observationRecorded(id: string, inserted: boolean) {
    this.write(); if (!inserted) return;
    const row = this.db.prepare('SELECT observation_slots,closed_at FROM capacity_book_review_channels WHERE request_id=?').get(id);
    if (!row || row.closed_at !== null) fail('BOOK_REVIEW_ACCOUNTING_CLOSED');
    if (Number(row.observation_slots) <= 0) fail('BILLING_OBSERVATION_LIMIT');
    this.db.prepare('UPDATE capacity_book_review_channels SET observation_slots=observation_slots-1 WHERE request_id=?').run(id);
    this.refreshRequest(id);
  }
  takeReconciliationSlot(id: string): boolean {
    this.write();
    const row = this.db.prepare('SELECT observation_slots FROM capacity_book_review_channels WHERE request_id=? AND closed_at IS NULL').get(id);
    if (!row) return false;
    if (Number(row.observation_slots) <= 0) fail('BILLING_OBSERVATION_LIMIT');
    this.db.prepare('UPDATE capacity_book_review_channels SET observation_slots=observation_slots-1 WHERE request_id=?').run(id);
    this.refreshRequest(id); return true;
  }
  returnReconciliationSlot(id: string): void {
    this.write();
    this.db.prepare('UPDATE capacity_book_review_channels SET observation_slots=observation_slots+1 WHERE request_id=? AND closed_at IS NULL').run(id);
    this.refreshRequest(id);
  }
  closeRequest(id: string, now: number) {
    this.write();
    this.db.prepare('UPDATE capacity_book_review_channels SET closed_at=?,observation_slots=0,cost=?,profile=? WHERE request_id=? AND closed_at IS NULL')
      .run(now, JSON.stringify(empty()), this.meter.profile, id);
    this.refreshRequest(id);
  }
  refreshRequest(id: string) {
    this.write(); const channel = this.db.prepare('SELECT * FROM capacity_book_review_channels WHERE request_id=?').get(id);
    if (!channel) return;
    let cost = empty();
    const authority = this.db.prepare('SELECT * FROM book_review_request_authorities WHERE request_id=?').get(id);
    if (!authority) fail('BOOK_REVIEW_REQUEST_OWNER');
    const projectId = String(channel.project_id), taskId = String(authority.task_id);
    const binding = parse<BookReviewRequestBinding>(authority.binding);
    const request = this.db.prepare('SELECT * FROM book_review_requests WHERE id=?').get(id) as BackupRow | undefined;
    if (channel.closed_at === null) {
      const billing = this.db.prepare('SELECT * FROM billing_requests WHERE request_id=?').get(id) as BackupRow | undefined;
      if (!billing) fail('BOOK_REVIEW_REQUEST_OWNER');
      if (billing.outcome === null) cost = sumReservationCosts(cost, this.reserve('billing_requests', [{ ...billing, outcome, finished_at: MAX }], billing));
      if (request?.outcome === null) cost = sumReservationCosts(cost, this.reserve('book_review_requests', [{ ...request, outcome, finished_at: MAX }], request));
      cost = sumReservationCosts(cost, reserveBillingObservations({ requestId: id, projectId, slots: Number(channel.observation_slots) },
        { measureStageRow: this.meter.measureStageRow.bind(this.meter) }));
      if (!this.db.prepare('SELECT 1 FROM book_review_received_outputs WHERE request_id=?').get(id)) cost = sumReservationCosts(cost,
        this.reserve('book_review_received_outputs', [{ id: ID, project_id: projectId, request_id: id, binding: String(authority.binding),
          payload: jsonBound(BOOK_REVIEW_RAW_MAX_BYTES), payload_hash: HASH, code_points: BOOK_REVIEW_RAW_MAX_CODE_POINTS,
          bytes: BOOK_REVIEW_RAW_MAX_BYTES, created_at: MAX }]));
      // A displaced owner cannot add portable deliveries. Keeping this reserve
      // until close is conservative and avoids using task restoration as release.
      if (!this.db.prepare('SELECT 1 FROM book_review_deliveries WHERE request_id=?').get(id)) cost = sumReservationCosts(cost,
        this.reserve('book_review_deliveries', [{ request_id: id, project_id: projectId, task_id: taskId,
          payload: jsonBound(BOOK_REVIEW_DELIVERY_MAX_BYTES), hash: HASH, created_at: MAX }]));
    }
    // Accounting/output closure and domain admission are separate. A joined
    // successful response retains its domain slots across pause/fence changes
    // in the same restoration epoch. No perpetual "next slot"
    // is replenished on adoption; the next beginRequest must admit its own.
    const task = this.db.prepare('SELECT status,fence,generation FROM book_review_tasks WHERE id=? AND project_id=?').get(taskId, projectId);
    const generation = Number(this.db.prepare('SELECT generation FROM backup_project_state WHERE project_id=?').get(projectId)?.generation ?? 0);
    if (request && request.project_id === projectId && request.task_id === taskId && hash(parse(request.binding)) === hash(binding)
      && (request.outcome === null || parse<{status:string}>(request.outcome).status === 'succeeded')
      && task && !['cancelled', 'stale'].includes(String(task.status))
      && task.generation === binding.restorationGeneration && generation === binding.restorationGeneration) {
      if (binding.version === 'book-review-request-v1') {
        const unit = this.db.prepare('SELECT hash FROM book_review_units WHERE project_id=? AND task_id=? AND unit_id=?').get(projectId, taskId, binding.unitId);
        if (unit?.hash === binding.unitHash && !this.db.prepare('SELECT 1 FROM book_review_assessments WHERE project_id=? AND task_id=? AND unit_id=?').get(projectId, taskId, binding.unitId)) cost = sumReservationCosts(cost,
          this.reserve('book_review_assessments', [{ id: ID, project_id: projectId, task_id: taskId, request_id: id, unit_id: binding.unitId,
            unit_hash: binding.unitHash, payload: jsonBound(BOOK_REVIEW_ASSESSMENT_MAX_BYTES), hash: HASH, created_at: MAX }]));
      } else if (binding.version === 'book-review-request-v2' && binding.stage === 'issue-review') {
        cost = sumReservationCosts(cost, this.issueAdoption(id, projectId, taskId, binding));
      } else if (binding.version === 'book-review-request-v2' && binding.stage === 'synthesis') {
        cost = sumReservationCosts(cost, this.sourceAdoption(id, projectId, taskId, binding));
      } else if (binding.version === 'book-review-request-v3' || binding.version === 'book-review-request-v4') {
        cost = sumReservationCosts(cost, this.aggregateAdoption(id, projectId, taskId, binding));
      } else if (binding.version === 'book-review-request-v5') {
        cost = sumReservationCosts(cost, this.readerAdoption(id, projectId, taskId, binding));
      } else fail('BOOK_REVIEW_REQUEST_OWNER');
    }
    this.db.prepare('UPDATE capacity_book_review_channels SET profile=?,cost=? WHERE request_id=?').run(this.meter.profile, JSON.stringify(cost), id);
  }
  private readerAdoption(id: string, projectId: string, taskId: string, binding: BookReaderRequestBinding): ReservationCost {
    const unit = this.db.prepare('SELECT hash FROM book_review_units WHERE project_id=? AND task_id=? AND unit_id=?')
      .get(projectId, taskId, binding.unitId);
    const scope = this.db.prepare('SELECT hash FROM book_reader_scopes WHERE id=? AND project_id=? AND task_id=? AND unit_id=?')
      .get(binding.scopeId, projectId, taskId, binding.unitId);
    if (unit?.hash !== binding.unitHash || scope?.hash !== binding.scopeHash
      || this.db.prepare('SELECT 1 FROM book_reader_results WHERE scope_id=?').get(binding.scopeId)
      || this.db.prepare('SELECT 1 FROM book_review_assessments WHERE project_id=? AND task_id=? AND unit_id=?').get(projectId, taskId, binding.unitId)) return empty();
    // The request may search, read, or finish; its result and worst-case final
    // assessment are admitted before provider I/O. The existing scope is actual
    // occupancy. Creating the next scope is a separately admitted transaction.
    return sumReservationCosts(
      this.reserve('book_reader_results', [{ id: ID, project_id: projectId, task_id: taskId, unit_id: binding.unitId,
        scope_id: binding.scopeId, request_id: id, payload: jsonBound(READER_RESULT_BYTES), hash: HASH, created_at: MAX }]),
      this.reserve('book_review_assessments', [{ id: ID, project_id: projectId, task_id: taskId, request_id: id, unit_id: binding.unitId,
        unit_hash: binding.unitHash, payload: jsonBound(BOOK_REVIEW_ASSESSMENT_MAX_BYTES), hash: HASH, created_at: MAX }]),
    );
  }
  private issueAdoption(id: string, projectId: string, taskId: string, binding: BookReviewModelRequestBinding): ReservationCost {
    const run = this.db.prepare('SELECT * FROM book_review_closure_runs WHERE id=? AND project_id=? AND task_id=?')
      .get(binding.runId, projectId, taskId) as BackupRow | undefined;
    const scope = this.db.prepare("SELECT hash FROM book_review_work_scopes WHERE id=? AND run_id=? AND project_id=? AND task_id=? AND stage='issue-review'")
      .get(binding.scopeId, binding.runId, projectId, taskId);
    // A result consumes the whole scope. Assess writes its result, round, issue
    // version and run head atomically; search/read never adds a round or issue.
    // A subsequent scope is a separately admitted host transaction.
    if (!run || run.basis_hash !== binding.basisHash || run.ledger_hash !== binding.input.scope.inputLedgerHash
      || scope?.hash !== binding.scopeHash || this.db.prepare('SELECT 1 FROM book_review_work_results WHERE scope_id=?').get(binding.scopeId)) return empty();
    const result = this.reserve('book_review_work_results', [{ id: ID, project_id: projectId, task_id: taskId, run_id: binding.runId,
      scope_id: binding.scopeId, request_id: id, payload: jsonBound(SYNTHESIS_ROW_BYTES), hash: HASH, created_at: MAX }]);
    // Page acknowledgement cannot create a ledger round. The later decision
    // request receives its own full reservation before any provider call.
    if (binding.input.scope.version === 'book-issue-review-scope-v2' && binding.input.scope.phase !== 'decision') return result;
    return sumReservationCosts(result,
      this.reserve('book_review_ledger_rounds', [{ id: ID, project_id: projectId, task_id: taskId, run_id: binding.runId,
        revision: MAX, kind: 'model', scope_id: binding.scopeId, request_id: id, input_ledger_hash: binding.input.scope.inputLedgerHash,
        output_ledger_hash: HASH, payload: jsonBound(SYNTHESIS_ROW_BYTES), receipt: jsonBound(ROUND_RECEIPT_BYTES),
        provenance: jsonBound(ROUND_PROVENANCE_BYTES), created_at: MAX }]),
      this.reserve('book_review_issue_versions', [{ project_id: projectId, task_id: taskId, run_id: binding.runId,
        issue_id: binding.input.scope.issue.issueId, version: MAX, round_id: ID, round_revision: MAX,
        payload: jsonBound(SYNTHESIS_ROW_BYTES), hash: HASH, created_at: MAX }]),
      this.reserve('book_review_closure_runs', [{ ...run, ledger_revision: MAX, ledger_hash: HASH }], run),
    );
  }
  private sourceAdoption(id: string, projectId: string, taskId: string, binding: BookReviewSourceRequestBinding): ReservationCost {
    const run = this.db.prepare('SELECT * FROM book_review_closure_runs WHERE id=? AND project_id=? AND task_id=?')
      .get(binding.runId, projectId, taskId) as BackupRow | undefined;
    const scope = this.db.prepare("SELECT hash,purpose FROM book_review_work_scopes WHERE id=? AND run_id=? AND project_id=? AND task_id=? AND stage='synthesis'")
      .get(binding.scopeId, binding.runId, projectId, taskId);
    const fixed = binding.input.scope;
    if (!run || run.basis_hash !== binding.basisHash || run.ledger_hash !== fixed.inputLedgerHash
      || run.logical_inventory_hash !== fixed.inventoryHash || run.physical_inventory_hash !== fixed.physicalInventoryHash
      || run.source_manifest_hash !== fixed.manifestHash || scope?.hash !== binding.scopeHash || scope.purpose !== fixed.purpose
      || this.db.prepare('SELECT 1 FROM book_review_work_results WHERE scope_id=?').get(binding.scopeId)) return empty();
    const result = this.reserve('book_review_work_results', [{ id: ID, project_id: projectId, task_id: taskId, run_id: binding.runId,
      scope_id: binding.scopeId, request_id: id, payload: jsonBound(SYNTHESIS_ROW_BYTES), hash: HASH, created_at: MAX }]);
    // Part/reduction writes only the adopted result. Its result trigger dirties
    // every sibling request, releasing their slots even without a ledger change.
    // V2 adopts only the paid response. Deterministic source registration has
    // independent bounded transactions after adoption, without another bill.
    if (fixed.version === 'book-source-review-scope-v2' || fixed.purpose === 'source-part' || fixed.purpose === 'source-reduce') return result;
    if (fixed.purpose !== 'source-classify') fail('BOOK_REVIEW_REQUEST_OWNER');
    const issue = this.reserve('book_review_issue_versions', [{ project_id: projectId, task_id: taskId, run_id: binding.runId,
      issue_id: ID, version: MAX, round_id: ID, round_revision: MAX, payload: jsonBound(SYNTHESIS_ROW_BYTES), hash: HASH, created_at: MAX }]);
    return sumReservationCosts(result,
      this.reserve('book_review_source_decisions', [{ id: ID, project_id: projectId, task_id: taskId, run_id: binding.runId,
        item_id: fixed.source.itemId, content_hash: fixed.source.contentHash, version: MAX, scope_id: binding.scopeId, request_id: id,
        payload: jsonBound(SYNTHESIS_ROW_BYTES), hash: HASH, created_at: MAX }]),
      // Classification records a round even when no issue is registered. Never
      // estimate additions from an unreceived model result or discard inherited
      // candidates to fit: reserve the complete fixed domain maximum before I/O.
      this.reserve('book_review_ledger_rounds', [{ id: ID, project_id: projectId, task_id: taskId, run_id: binding.runId,
        revision: MAX, kind: 'model', scope_id: binding.scopeId, request_id: id, input_ledger_hash: fixed.inputLedgerHash,
        output_ledger_hash: HASH, payload: jsonBound(SYNTHESIS_ROW_BYTES), receipt: jsonBound(ROUND_RECEIPT_BYTES),
        provenance: jsonBound(ROUND_PROVENANCE_BYTES), created_at: MAX }]),
      ...Array.from({ length: BOOK_SOURCE_REVIEW_LIMITS.candidates }, () => issue),
      this.reserve('book_review_closure_runs', [{ ...run, ledger_revision: MAX, ledger_hash: HASH }], run),
    );
  }
  private aggregateAdoption(id: string, projectId: string, taskId: string, binding: BookAggregateReviewRequestBinding | BookRepairPlanningRequestBinding): ReservationCost {
    const run = this.db.prepare('SELECT basis_hash,ledger_hash FROM book_review_closure_runs WHERE id=? AND project_id=? AND task_id=?')
      .get(binding.runId, projectId, taskId);
    const scope = this.db.prepare('SELECT hash,purpose FROM book_review_work_scopes WHERE id=? AND run_id=? AND project_id=? AND task_id=? AND stage=?')
      .get(binding.scopeId, binding.runId, projectId, taskId, binding.stage);
    const fixed = binding.input.scope;
    const ledgerHash = binding.version === 'book-review-request-v4' ? binding.input.scope.targetSet.basis.ledgerHash : binding.input.scope.inputLedgerHash;
    if (!run || run.basis_hash !== binding.basisHash || run.ledger_hash !== ledgerHash
      || scope?.hash !== binding.scopeHash || scope.purpose !== fixed.purpose
      || this.db.prepare('SELECT 1 FROM book_review_work_results WHERE scope_id=?').get(binding.scopeId)) return empty();
    // Aggregation preserves all concerns in its result and never changes the
    // issue ledger. Final review and repair planning use the same one-row adoption envelope; the
    // worker's later pause consumes the already-admitted task control reserve.
    // The next scope remains a separately admitted host transaction.
    return this.reserve('book_review_work_results', [{ id: ID, project_id: projectId, task_id: taskId, run_id: binding.runId,
      scope_id: binding.scopeId, request_id: id, payload: jsonBound(SYNTHESIS_ROW_BYTES), hash: HASH, created_at: MAX }]);
  }
  private refreshControl(id: string) {
    const row = this.db.prepare('SELECT * FROM book_review_tasks WHERE id=?').get(id) as BackupRow | undefined;
    // Pausing consumes and releases the stop reserve. Resuming re-admits a
    // fresh reserve before any new external request may start.
    if (!row || !['queued', 'running'].includes(String(row.status))) { this.db.prepare('DELETE FROM capacity_book_review_controls WHERE task_id=?').run(id); return; }
    const portable = portableBackupRow('book_review_tasks', row), reasons = ['\u0001', '雨', '𠮷'].map(c => c.repeat(2000));
    const cost = sumReservationCosts(
      this.reserve('book_review_tasks', reasons.map(reason => ({ ...portable, status: 'cancelled', reason, fence: MAX, updated_at: MAX })), portable),
      this.reserve('book_review_events', reasons.map(reason => ({ project_id: row.project_id!, task_id: id, sequence: MAX,
        type: 'book-review.cancelled', data: JSON.stringify({ reason, fence: MAX }), created_at: MAX }))),
    );
    this.db.prepare('INSERT INTO capacity_book_review_controls VALUES (?,?,?,?) ON CONFLICT(task_id) DO UPDATE SET project_id=excluded.project_id,profile=excluded.profile,cost=excluded.cost')
      .run(id, row.project_id!, this.meter.profile, JSON.stringify(cost));
  }
  flush() {
    this.write(); const version = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    if (version !== this.schemaVersion) {
      for (const [name, sql] of this.definitions()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) fail('CAPACITY_PROFILE_CHANGED');
      this.schemaVersion = version;
    }
    for (const row of this.db.prepare('SELECT request_id FROM capacity_book_review_request_dirty').all()) this.refreshRequest(String(row.request_id));
    for (const row of this.db.prepare('SELECT task_id FROM capacity_book_review_control_dirty').all()) this.refreshControl(String(row.task_id));
    this.db.exec('DELETE FROM capacity_book_review_request_dirty; DELETE FROM capacity_book_review_control_dirty;');
  }
  measure(projectId: string): ReservationCost {
    this.write(); let cost = empty();
    for (const row of this.db.prepare('SELECT profile,cost FROM capacity_book_review_channels WHERE project_id=? UNION ALL SELECT profile,cost FROM capacity_book_review_controls WHERE project_id=?').iterate(projectId, projectId)) {
      if (row.profile !== this.meter.profile) fail('CAPACITY_PROFILE_UNSUPPORTED');
      cost = sumReservationCosts(cost, parse<ReservationCost>(row.cost));
    }
    return cost;
  }
}
