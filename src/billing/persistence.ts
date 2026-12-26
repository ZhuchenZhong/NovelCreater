import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import { bookCompletionBillingPredicate, materialUpdateBillingPredicate } from './material-connection-recovery.js';
import { structurePlanBillingPredicate } from './structure-plan-predicate.js';
import { normalizeModelOutcome } from '../core/model-usage.js';
import type { ModelRequestOutcome, ModelRequestMetadata } from '../core/model-usage.js';
import type { BillingSnapshot, BillingSnapshotV1, BillingObservation, BillingObservationInputV2, BillingFilters, BillingPage, BillingRequest, BillingRow, BillingSummary } from './types.js';
import { BILLING_OBSERVATION_LIMIT, BILLING_OPERATIONS, BILLING_SOURCES, billingFail, billingHash, billingInteger, billingKeys, billingText,
  validateBillingSnapshot, validateStoredObservation, normalizeBillingObservation, normalizeBillingObservationV2, billingUsage, effectiveBillingCost, decimalUnits, decimalString } from './domain.js';

/** Cost history outlives novel rollback. No FK to restorable projects/jobs/model_requests. */
export const BILLING_SCHEMA = `
CREATE TABLE IF NOT EXISTS billing_requests (
 request_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, created_at INTEGER NOT NULL,
 snapshot TEXT NOT NULL, snapshot_hash TEXT NOT NULL, outcome TEXT, finished_at INTEGER,
 UNIQUE(request_id,project_id)
) STRICT;
CREATE INDEX IF NOT EXISTS billing_requests_by_project ON billing_requests(project_id,created_at,request_id);
CREATE INDEX IF NOT EXISTS billing_requests_by_time ON billing_requests(created_at,request_id);
CREATE TABLE IF NOT EXISTS billing_observations (
 id TEXT PRIMARY KEY, request_id TEXT NOT NULL, project_id TEXT NOT NULL, payload TEXT NOT NULL,
 FOREIGN KEY(request_id,project_id) REFERENCES billing_requests(request_id,project_id)
) STRICT;
CREATE INDEX IF NOT EXISTS billing_observations_by_request ON billing_observations(request_id);
CREATE INDEX IF NOT EXISTS billing_observations_by_generation ON billing_observations(json_extract(payload,'$.generationId'));
CREATE INDEX IF NOT EXISTS billing_observations_in_time ON billing_observations(request_id,json_extract(payload,'$.observedAt'),id);
`;
type Row = Record<string, string | number | bigint | Uint8Array | null>;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
export class BillingPersistence {
  private readonly statements = new Map<string, StatementSync>();
  constructor(private readonly db: DatabaseSync) {}
  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) { statement = this.db.prepare(sql); this.statements.set(sql, statement); }
    return statement;
  }

  reserve(snapshot: BillingSnapshot, outcome: ModelRequestOutcome | null = null, finishedAt: number | null = null): void {
    validateBillingSnapshot(snapshot); if (outcome) outcome = normalizeModelOutcome(outcome);
    snapshot = JSON.parse(JSON.stringify(snapshot)) as BillingSnapshot;
    if ((outcome === null) !== (finishedAt === null)) billingFail(); if (finishedAt !== null) billingInteger(finishedAt);
    const existing = this.prepare('SELECT * FROM billing_requests WHERE request_id=?').get(snapshot.id);
    if (existing) {
      if (existing.snapshot_hash !== billingHash(snapshot) || existing.project_id !== snapshot.projectId) billingFail('BILLING_REQUEST_CONFLICT');
      if (outcome && existing.outcome === null) this.settle(snapshot.id, outcome, finishedAt!);
      else if (outcome && billingHash(parse(existing.outcome)) !== billingHash(outcome)) billingFail('BILLING_REQUEST_CONFLICT');
      return;
    }
    this.prepare('INSERT INTO billing_requests VALUES (?,?,?,?,?,?,?)').run(snapshot.id, snapshot.projectId, snapshot.createdAt, JSON.stringify(snapshot), billingHash(snapshot), outcome ? JSON.stringify(outcome) : null, finishedAt);
  }
  /** Missing old rows have explicitly unknown billing, never reconstructed from today's connection. */
  migrateLegacy(projectId?: string): void {
    const query = `SELECT r.*,p.title FROM model_requests r JOIN projects p ON p.id=r.project_id LEFT JOIN billing_requests b ON b.request_id=r.id WHERE b.request_id IS NULL${projectId ? ' AND r.project_id=?' : ''}`;
    for (const row of this.prepare(query).iterate(...(projectId ? [projectId] : []))) {
      const metadata = parse<ModelRequestMetadata>(row.metadata);
      const snapshot: BillingSnapshot = { version: 'billing-request-v1', id: String(row.id), projectId: String(row.project_id), projectTitle: String(row.title), jobId: String(row.job_id),
        connectionId: metadata.connectionId, modelId: metadata.modelId, protocol: metadata.protocol, chapter: Number(row.chapter), candidateId: row.candidate_id === null ? null : String(row.candidate_id),
        phase: row.phase as BillingSnapshotV1['phase'], createdAt: Number(row.created_at), billing: metadata.billing ?? { source: 'legacy', mode: 'unknown', displayName: '历史连接（计费来源未记录）', revision: null } };
      this.reserve(snapshot, row.outcome === null ? null : parse(row.outcome), row.finished_at === null ? null : Number(row.finished_at));
    }
  }
  settle(id: string, outcome: ModelRequestOutcome, now: number): void {
    const normalized = normalizeModelOutcome(outcome), row = this.row(id); billingInteger(now);
    if (row.outcome !== null) { if (billingHash(parse(row.outcome)) !== billingHash(normalized)) billingFail('BILLING_REQUEST_CONFLICT'); return; }
    this.prepare('UPDATE billing_requests SET outcome=?,finished_at=? WHERE request_id=?').run(JSON.stringify(normalized), now, id);
  }
  private row(id: string): Row { billingText(id, 200); const row = this.prepare('SELECT * FROM billing_requests WHERE request_id=?').get(id); if (!row) billingFail('BILLING_REQUEST_NOT_FOUND'); return row; }
  observe(id: string, input: BillingObservationInputV2, now: number, reconcile = false): BillingRequest {
    const row = this.row(id), snapshot = parse<BillingSnapshot>(row.snapshot), normalized = snapshot.version === 'billing-request-v2'
      ? normalizeBillingObservationV2(input, snapshot) : normalizeBillingObservation(input);
    if (snapshot.billing.source !== 'openrouter' && (normalized.cost || normalized.generationId)) billingFail('BILLING_SOURCE_MISMATCH');
    const previous = this.observations(id);
    if (reconcile) {
      const generations = [...new Set(previous.flatMap(item => item.generationId ? [item.generationId] : []))];
      if (normalized.source !== 'generation' || generations.length !== 1 || normalized.generationId !== generations[0]) billingFail('BILLING_GENERATION_MISMATCH');
    } else if (normalized.source === 'generation') billingFail('BILLING_SOURCE_MISMATCH');
    const observation: BillingObservation = { ...normalized, id: billingHash({ requestId: id, input: normalized }), requestId: id, projectId: snapshot.projectId, observedAt: now };
    this.mergeObservation(observation, snapshot);
    return this.get(id);
  }
  mergeObservation(observation: BillingObservation, snapshot?: BillingSnapshot): void {
    snapshot ??= parse<BillingSnapshot>(this.row(observation.requestId).snapshot);
    validateStoredObservation(observation, snapshot);
    const previous = this.prepare('SELECT * FROM billing_observations WHERE id=?').get(observation.id);
    if (previous) {
      const stored = parse<BillingObservation>(previous.payload);
      const { observedAt: _a, ...a } = stored, { observedAt: _b, ...b } = observation;
      if (billingHash(a) !== billingHash(b)) billingFail('BILLING_OBSERVATION_CONFLICT'); return;
    }
    if (Number(this.prepare('SELECT COUNT(*) AS n FROM billing_observations WHERE request_id=?').get(snapshot.id)!.n) >= BILLING_OBSERVATION_LIMIT) billingFail('BILLING_OBSERVATION_LIMIT');
    if (observation.generationId && this.prepare("SELECT 1 FROM billing_observations WHERE request_id<>? AND json_extract(payload,'$.generationId')=? LIMIT 1").get(snapshot.id, observation.generationId)) billingFail('BILLING_GENERATION_CONFLICT');
    this.prepare('INSERT INTO billing_observations VALUES (?,?,?,?)').run(observation.id, snapshot.id, snapshot.projectId, JSON.stringify(observation));
  }
  private observations(id: string): BillingObservation[] { return this.prepare("SELECT payload FROM billing_observations WHERE request_id=? ORDER BY json_extract(payload,'$.observedAt'),id").all(id).map(row => parse<BillingObservation>(row.payload)); }
  get(id: string): BillingRequest {
    const raw = this.row(id), snapshot = parse<BillingSnapshot>(raw.snapshot), outcome = raw.outcome === null ? null : parse<ModelRequestOutcome>(raw.outcome), observations = this.observations(id);
    const generations = [...new Set(observations.flatMap(item => item.generationId ? [item.generationId] : []))];
    const billing = snapshot.billing, image = snapshot.version === 'billing-request-v2' ? snapshot.subject : null;
    const writing = snapshot.version === 'billing-request-v1' || snapshot.version === 'billing-request-v7' || snapshot.version === 'billing-request-v8' ? snapshot : null;
    const jobId = writing?.jobId ?? null;
    return { id: snapshot.id, projectId: snapshot.projectId, projectTitle: snapshot.projectTitle, jobId, connectionId: snapshot.connectionId, modelId: snapshot.modelId,
      subject: snapshot.version === 'billing-request-v3' || snapshot.version === 'billing-request-v4' || snapshot.version === 'billing-request-v5' || snapshot.version === 'billing-request-v6' || snapshot.version === 'billing-request-v9' || snapshot.version === 'billing-request-v10' || snapshot.version === 'billing-request-v11' ? snapshot.subject : image ?? { kind: 'writing-job', jobId: jobId! }, imageTaskId: image?.taskId ?? null, imageStage: image?.stage ?? null,
      source: billing.source, mode: billing.mode, displayName: billing.displayName, revision: billing.revision, activity: billing.activity ?? null,
      chapter: writing ? writing.chapter : image?.target.kind === 'chapter' ? image.target.chapter : null,
      phase: writing?.phase ?? null, createdAt: snapshot.createdAt, status: outcome?.status ?? 'pending', finishedAt: raw.finished_at === null ? null : Number(raw.finished_at),
      usage: billingUsage(outcome, observations), cachedWriteTokens: observations.filter(item => item.cachedWriteTokens !== undefined).at(-1)?.cachedWriteTokens ?? null,
      generationId: generations.length === 1 ? generations[0]! : null,
      actualModel: observations.filter(item => item.actualModel !== undefined).at(-1)?.actualModel ?? null, upstreamProvider: observations.filter(item => item.upstreamProvider !== undefined).at(-1)?.upstreamProvider ?? null,
      cost: effectiveBillingCost(snapshot, outcome, observations), observationCount: observations.length, snapshot, outcome, observations };
  }
  list(filters: BillingFilters = {}): BillingPage {
    billingKeys(filters as unknown, [], ['projectId', 'jobId', 'source', 'modelId', 'operation', 'imageTaskId', 'imageStage', 'bookReviewTaskId', 'creationUpdateTaskId', 'bookCompletionTaskId', 'structurePlanTaskId', 'from', 'to', 'cursor', 'limit']);
    for (const field of ['projectId', 'jobId', 'modelId', 'imageTaskId', 'bookReviewTaskId', 'creationUpdateTaskId', 'bookCompletionTaskId', 'structurePlanTaskId'] as const) if (filters[field] !== undefined) billingText(filters[field], 200);
    if (filters.source !== undefined && !BILLING_SOURCES.includes(filters.source)) billingFail('INVALID_BILLING_FILTER');
    if (filters.operation !== undefined && !BILLING_OPERATIONS.includes(filters.operation)) billingFail('INVALID_BILLING_FILTER');
    if (filters.imageStage !== undefined && !['brief', 'generate', 'review'].includes(filters.imageStage)) billingFail('INVALID_BILLING_FILTER');
    for (const field of ['from', 'to'] as const) if (filters[field] !== undefined) billingInteger(filters[field]);
    if (filters.from !== undefined && filters.to !== undefined && filters.from > filters.to) billingFail('INVALID_BILLING_FILTER');
    const limit = filters.limit ?? 25; billingInteger(limit, 1, 50);
    const { cursor: _cursor, limit: _limit, ...selection } = filters, queryHash = billingHash(selection);
    let cursor: { createdAt: number; id: string } | null = null;
    if (filters.cursor !== undefined) {
      if (typeof filters.cursor !== 'string' || filters.cursor.length > 1000) billingFail('INVALID_BILLING_CURSOR');
      try { const decoded = JSON.parse(Buffer.from(filters.cursor, 'base64url').toString()); billingKeys(decoded, ['queryHash', 'createdAt', 'id']); if (decoded.queryHash !== queryHash) billingFail(); billingInteger(decoded.createdAt); billingText(decoded.id, 200); cursor = { createdAt: decoded.createdAt, id: decoded.id }; } catch { billingFail('INVALID_BILLING_CURSOR'); }
    }
    const conditions: string[] = [], args: SQLInputValue[] = [];
    const add = (sql: string, value: SQLInputValue | undefined) => { if (value !== undefined) { conditions.push(sql); args.push(value); } };
    add('project_id=?', filters.projectId); add("json_extract(snapshot,'$.jobId')=?", filters.jobId); add("json_extract(snapshot,'$.billing.source')=?", filters.source);
    add("json_extract(snapshot,'$.modelId')=?", filters.modelId); add("json_extract(snapshot,'$.billing.activity.operation')=?", filters.operation);
    add("json_extract(snapshot,'$.subject.taskId')=?", filters.imageTaskId); add("json_extract(snapshot,'$.subject.stage')=?", filters.imageStage);
    if (filters.imageTaskId !== undefined || filters.imageStage !== undefined) conditions.push("json_extract(snapshot,'$.subject.kind')='image-task'");
    if (filters.bookReviewTaskId !== undefined) { conditions.push("json_extract(snapshot,'$.subject.kind')='book-review'"); add("json_extract(snapshot,'$.subject.taskId')=?", filters.bookReviewTaskId); }
    if (filters.creationUpdateTaskId !== undefined) {
      // Children retain their actual request subjects. A retained writer anchor
      // groups existing bills with the parent without creating reporting calls
      // or duplicate billing rows. Standalone ledger databases have no anchors.
      const hasAnchors = !!this.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='material_application_anchors'").get();
      conditions.push(materialUpdateBillingPredicate(hasAnchors));
      args.push(filters.creationUpdateTaskId, filters.creationUpdateTaskId);
      if (hasAnchors) args.push(filters.creationUpdateTaskId);
    }
    if (filters.bookCompletionTaskId !== undefined) {
      // Retained ownership outlives the restorable parent, child and request
      // projections. Old standalone ledgers have no such ownership evidence.
      const hasAnchors = !!this.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='book_completion_anchors'").get();
      conditions.push(hasAnchors ? bookCompletionBillingPredicate() : '0');
      if (hasAnchors) args.push(filters.bookCompletionTaskId);
    }
    if (filters.structurePlanTaskId !== undefined) {
      const hasAdoptions = !!this.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='structure_plan_adoptions'").get();
      conditions.push(structurePlanBillingPredicate(hasAdoptions)); args.push(filters.structurePlanTaskId);
      if (hasAdoptions) args.push(filters.structurePlanTaskId);
    }
    add('created_at>=?', filters.from); add('created_at<?', filters.to);
    const summary: BillingSummary = { totalRequests: 0, pendingRequests: 0, failedRequests: 0, cancelledRequests: 0, actualRequests: 0, estimatedRequests: 0, unknownRequests: 0, conflictRequests: 0,
      subscriptionRequests: 0, actualUSD: '0', estimatedUSD: '0', knownInputTokens: '0', knownOutputTokens: '0', unknownTokenRequests: 0 };
    let actual = 0n, estimated = 0n, input = 0n, output = 0n; const rows: BillingRow[] = []; let hasMore = false;
    for (const item of this.prepare(`SELECT request_id FROM billing_requests${conditions.length ? ` WHERE ${conditions.join(' AND ')}` : ''} ORDER BY created_at DESC,request_id DESC`).iterate(...args)) {
      const { snapshot: _snapshot, outcome: _outcome, observations: _observations, ...row } = this.get(String(item.request_id));
      summary.totalRequests++; if (row.status === 'pending') summary.pendingRequests++; if (row.status === 'failed') summary.failedRequests++; if (row.status === 'cancelled') summary.cancelledRequests++;
      if (row.mode === 'subscription') summary.subscriptionRequests++;
      if (row.usage.status === 'known') { input += BigInt(row.usage.inputTokens); output += BigInt(row.usage.outputTokens); } else summary.unknownTokenRequests++;
      if (row.cost.status === 'actual') { summary.actualRequests++; actual += decimalUnits(row.cost.amount!); }
      else if (row.cost.status === 'estimated') { summary.estimatedRequests++; estimated += decimalUnits(row.cost.amount!); }
      else if (row.cost.status === 'conflict') summary.conflictRequests++; else summary.unknownRequests++;
      if (cursor && (row.createdAt > cursor.createdAt || row.createdAt === cursor.createdAt && Buffer.compare(Buffer.from(row.id), Buffer.from(cursor.id)) >= 0)) continue;
      if (rows.length < limit) rows.push(row); else hasMore = true;
    }
    summary.actualUSD = decimalString(actual); summary.estimatedUSD = decimalString(estimated); summary.knownInputTokens = input.toString(); summary.knownOutputTokens = output.toString();
    const last = rows.at(-1); return { rows, summary, nextCursor: hasMore && last ? Buffer.from(JSON.stringify({ queryHash, createdAt: last.createdAt, id: last.id })).toString('base64url') : null };
  }
  /** Strict archive validation; merge restores never use this to overwrite live rows. */
  validateArchive(projectId: string): void {
    for (const row of this.prepare('SELECT * FROM billing_requests WHERE project_id=?').iterate(projectId)) {
      const snapshot = parse<BillingSnapshot>(row.snapshot); validateBillingSnapshot(snapshot);
      if (snapshot.id !== row.request_id || snapshot.projectId !== projectId || snapshot.createdAt !== row.created_at || billingHash(snapshot) !== row.snapshot_hash || (row.outcome === null) !== (row.finished_at === null)) billingFail();
      if (row.outcome !== null) normalizeModelOutcome(parse(row.outcome)); if (row.finished_at !== null) billingInteger(row.finished_at);
      const observations = this.observations(snapshot.id); if (observations.length > BILLING_OBSERVATION_LIMIT) billingFail();
      for (const observation of observations) validateStoredObservation(observation, snapshot);
    }
    for (const row of this.prepare('SELECT * FROM billing_observations WHERE project_id=?').iterate(projectId)) {
      const observation = parse<BillingObservation>(row.payload);
      if (observation.id !== row.id || observation.requestId !== row.request_id || observation.projectId !== row.project_id) billingFail();
    }
    const duplicate = this.prepare("SELECT json_extract(payload,'$.generationId') AS id FROM billing_observations WHERE json_extract(payload,'$.generationId') IS NOT NULL GROUP BY id HAVING COUNT(DISTINCT request_id)>1 LIMIT 1").get();
    if (duplicate) billingFail();
  }
}
