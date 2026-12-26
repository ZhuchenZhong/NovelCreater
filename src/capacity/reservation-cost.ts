import { DomainError } from '../core/domain.js';
import { normalizeModelOutcome, validateModelMetadata } from '../core/model-usage.js';
import type { ModelRequest, ModelRequestMetadata } from '../core/model-usage.js';
import { BILLING_OBSERVATION_LIMIT, normalizeBillingObservation } from '../billing/domain.js';
import type { MaterialImageDelivery, MaterialImageRequestAnchor } from '../materials/types.js';
import { BACKUP_FILE_LIMITS } from '../backup/file-codec.js';
import { BACKUP_BLOCK_MAGIC, BACKUP_BLOCK_PROFILE, measureBackupBlockRecord } from '../backup/block-codec.js';
import type { BackupBlockHeader } from '../backup/block-codec.js';
import { BACKUP_TABLES } from '../backup/projection.js';
import type { BackupRow, BackupTable } from '../backup/projection.js';
import { SUBMISSION_LIMITS } from '../submissions/types.js';
import type { ModelSubmissionBinding } from '../submissions/types.js';
import { canonicalSubmissionJson, validateSubmissionBinding } from '../submissions/domain.js';
import { STRUCTURE_WRITING_LIMITS } from '../narrative/structure-writing-types.js';

/** Future growth, not current occupancy. Null means stage cost was NOT measured. */
export interface ReservationCost {
  frameBytes: number; logicalBytes: number; rows: number;
  tableRows: Partial<Record<BackupTable, number>>; stagePages: number | null; maxRecordBytes: number;
}
export interface ReservationOptions {
  /** Canonical SQL values only; includes real PK/UNIQUE/expression indexes. */
  measureStageRow?: (table: BackupTable, row: BackupRow) => number;
}
const MAX = Number.MAX_SAFE_INTEGER;
const UUID = '00000000-0000-0000-0000-000000000000';
const HASH = '0'.repeat(64);
const SUPPORTED_PROFILE = 'gzip-record-v1/level6/window15/mem8/default/zlib-1.3.2.1-motley-285e94b';
const USAGE = { status: 'known' as const, inputTokens: 1_000_000_000, outputTokens: 1_000_000_000,
  cachedInputTokens: 1_000_000_000, reasoningTokens: 1_000_000_000 };
const OUTCOME = normalizeModelOutcome({ status: 'failed', usage: USAGE, errorCode: 'INVALID_REQUEST' });
const SUCCESS = normalizeModelOutcome({ status: 'succeeded', usage: USAGE, errorCode: null });
function fail(): never { throw new DomainError('INVALID_CAPACITY_RESERVATION', 'Capacity reservation requires canonical, matching request data.'); }
function integer(value: unknown, min = 0, max = MAX): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) fail();
}
function add(...values: number[]): number { const result = values.reduce((sum, value) => sum + value, 0); integer(result); return result; }
function profile(): void {
  if (BACKUP_BLOCK_PROFILE !== SUPPORTED_PROFILE) throw new DomainError('CAPACITY_PROFILE_UNSUPPORTED', 'Review the gzip reservation bound for this runtime profile.');
}
/** Node v26.10.0 deps/zlib/deflate.c deflateBound_z; gzip has an 18-byte wrapper.
 * Valid for the pinned window15/mem8/default profile, without optional headers. */
export function gzipWorstCaseBytes(logicalBytes: number): number {
  profile(); integer(logicalBytes);
  return add(logicalBytes, Math.floor(logicalBytes / 4096), Math.floor(logicalBytes / 16384), Math.floor(logicalBytes / 33554432), 25);
}
export function frameWorstCaseBytes(logicalBytes: number): number { return add(8, gzipWorstCaseBytes(logicalBytes)); }
function row(value: BackupRow): void {
  if (!value || typeof value !== 'object' || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) fail();
  for (const item of Object.values(value)) if (item !== null && typeof item !== 'string' && !(typeof item === 'number' && Number.isFinite(item))) fail();
}
function text(value: BackupRow, key: string): string { const result = value[key]; if (typeof result !== 'string' || !result) fail(); return result; }
function parse(value: string): unknown { try { return JSON.parse(value); } catch { return fail(); } }
function pending(value: BackupRow): void { row(value); if (value.outcome !== null || value.finished_at !== null) fail(); }
function lineBytes(table: BackupTable, value: BackupRow): number {
  row(value); const size = Buffer.byteLength(JSON.stringify({ type: 'row', table, row: value })) + 1;
  if (size > BACKUP_FILE_LIMITS.recordBytes) throw new DomainError('CAPACITY_RESERVATION_LIMIT', 'A possible result exceeds the portable record limit.');
  return size;
}
function empty(): ReservationCost { return { frameBytes: 0, logicalBytes: 0, rows: 0, tableRows: {}, stagePages: 0, maxRecordBytes: 0 }; }
/** The independent maxima may be attained by different legal results. */
export function reserveRow(table: BackupTable, possible: BackupRow[], options: ReservationOptions, current?: BackupRow): ReservationCost {
  if (!possible.length) fail();
  const maximum = Math.max(...possible.map(value => lineBytes(table, value)));
  const actual = current ? measureBackupBlockRecord({ type: 'row', table, row: current }) : { frameBytes: 0, logicalBytes: 0 };
  let stagePages: number | null = null;
  if (options.measureStageRow) {
    const measure = (value: BackupRow) => { const n = options.measureStageRow!(table, structuredClone(value)); integer(n); return n; };
    stagePages = Math.max(0, Math.max(...possible.map(measure)) - (current ? measure(current) : 0));
  }
  return { frameBytes: Math.max(0, frameWorstCaseBytes(maximum) - actual.frameBytes),
    logicalBytes: Math.max(0, maximum - actual.logicalBytes), rows: current ? 0 : 1,
    tableRows: current ? {} : { [table]: 1 }, stagePages, maxRecordBytes: maximum };
}
export function sumReservationCosts(...costs: ReservationCost[]): ReservationCost {
  const result = empty();
  for (const cost of costs) {
    integer(cost.maxRecordBytes); result.maxRecordBytes = Math.max(result.maxRecordBytes, cost.maxRecordBytes);
    for (const key of ['frameBytes', 'logicalBytes', 'rows'] as const) { integer(cost[key]); result[key] = add(result[key], cost[key]); }
    if (cost.stagePages === null) result.stagePages = null;
    else { integer(cost.stagePages); if (result.stagePages !== null) result.stagePages = add(result.stagePages, cost.stagePages); }
    for (const [table, count] of Object.entries(cost.tableRows)) {
      if (!BACKUP_TABLES.includes(table as BackupTable)) fail();
      integer(count); const t = table as BackupTable; result.tableRows[t] = add(result.tableRows[t] ?? 0, count);
    }
  }
  return result;
}
function event(projectId: string, jobId: string, type: string, data: unknown): BackupRow {
  return { sequence: MAX, project_id: projectId, job_id: jobId, type, data: JSON.stringify(data), created_at: MAX };
}

export function reserveModelSettlement(input: { modelRow: BackupRow; billingRow: BackupRow }, options: ReservationOptions = {}): ReservationCost {
  const { modelRow, billingRow } = input; pending(modelRow); pending(billingRow);
  const id = text(modelRow, 'id'), projectId = text(modelRow, 'project_id'), jobId = text(modelRow, 'job_id');
  if (billingRow.request_id !== id || billingRow.project_id !== projectId) fail();
  const outcome = JSON.stringify(OUTCOME);
  return sumReservationCosts(
    reserveRow('model_requests', [{ ...modelRow, outcome, finished_at: MAX }], options, modelRow),
    reserveRow('billing_requests', [{ ...billingRow, outcome, finished_at: MAX }], options, billingRow),
    reserveRow('events', [event(projectId, jobId, 'model.request-settled', { requestId: id, status: 'cancelled', usageStatus: 'unknown' })], options),
  );
}

/** Caller supplies remaining channel slots, not 128 for every historical request.
 * Generation reconciliation normally reserves one slot. IDs are the actual IDs. */
export function reserveBillingObservations(input: { requestId: string; projectId: string; slots: number; source?: 'response-usage' | 'generation' }, options: ReservationOptions = {}): ReservationCost {
  integer(input.slots, 0, BILLING_OBSERVATION_LIMIT);
  if (!input.requestId || !input.projectId || typeof input.requestId !== 'string' || typeof input.projectId !== 'string'
    || input.source !== undefined && !['response-usage', 'generation'].includes(input.source)) fail();
  if (!input.slots) return empty();
  // Astral characters maximize both UTF-8 stored text and double-JSON length.
  // Quotes/backslashes tie at four bytes after two JSON encodings, never exceed it.
  const observation = normalizeBillingObservation({ source: input.source ?? 'response-usage', generationId: `gen-${'g'.repeat(124)}`,
    actualModel: '𠮷'.repeat(200), upstreamProvider: '𠮷'.repeat(200), cost: { currency: 'USD', amount: `${'9'.repeat(18)}.${'9'.repeat(36)}` },
    usage: USAGE, cachedWriteTokens: 1_000_000_000 });
  const payload = JSON.stringify({ ...observation, id: HASH, requestId: input.requestId, projectId: input.projectId, observedAt: MAX });
  const cost = reserveRow('billing_observations', [{ id: HASH, request_id: input.requestId, project_id: input.projectId, payload }], options);
  return sumReservationCosts(...Array.from({ length: input.slots }, () => cost));
}

export function reserveExtensionSettlement(input: { callRow: BackupRow; maxResultBytes: number }, options: ReservationOptions = {}): ReservationCost {
  const { callRow, maxResultBytes } = input; pending(callRow); integer(maxResultBytes, 1, 65536);
  const id = text(callRow, 'id'), projectId = text(callRow, 'project_id'), jobId = text(callRow, 'job_id');
  const result = '\u0001'.repeat(maxResultBytes), artifactId = `research-${UUID}`;
  const outcomes = [{ status: 'succeeded', text: result, errorCode: null }, { status: 'failed', text: result, errorCode: 'BUDGET_EXCEEDED' },
    { status: 'cancelled', text: result, errorCode: 'CANCELLED' }];
  return sumReservationCosts(
    reserveRow('extension_calls', outcomes.map(outcome => ({ ...callRow, outcome: JSON.stringify(outcome),
      artifact_id: outcome.status === 'succeeded' ? artifactId : null, result_bytes: maxResultBytes, finished_at: MAX })), options, callRow),
    reserveRow('events', outcomes.map(outcome => event(projectId, jobId, 'extension.finished', { callId: id, status: outcome.status,
      errorCode: outcome.errorCode, artifactId: outcome.status === 'succeeded' ? artifactId : null, resultBytes: maxResultBytes })), options),
  );
}

export function reserveImageDelivery(input: { modelRow: BackupRow; scopeId: string; readId: string; viewHash: string;
  requestAnchor: MaterialImageRequestAnchor; requestOrdinal: number }, options: ReservationOptions = {}): ReservationCost {
  const { modelRow, requestAnchor, requestOrdinal } = input; pending(modelRow);
  for (const key of ['scopeId', 'readId'] as const) if (typeof input[key] !== 'string' || !input[key]) fail();
  if (!/^[a-f0-9]{64}$/u.test(input.viewHash) || !requestAnchor || typeof requestAnchor !== 'object'
    || Object.keys(requestAnchor).sort().join(',') !== 'ordinal,requestId') fail();
  integer(requestAnchor.ordinal); integer(requestOrdinal, requestAnchor.ordinal + 1);
  if (requestAnchor.ordinal === 0 ? requestAnchor.requestId !== null : typeof requestAnchor.requestId !== 'string' || !requestAnchor.requestId) fail();
  const metadata = parse(text(modelRow, 'metadata')); validateModelMetadata(metadata);
  const id = text(modelRow, 'id'), projectId = text(modelRow, 'project_id'), jobId = text(modelRow, 'job_id');
  integer(modelRow.chapter, 1); integer(modelRow.created_at);
  if (modelRow.candidate_id !== null && typeof modelRow.candidate_id !== 'string' || !['draft', 'check', 'revise'].includes(String(modelRow.phase))) fail();
  const request: ModelRequest = { ...(metadata as ModelRequestMetadata), id, projectId, jobId, chapter: modelRow.chapter,
    candidateId: modelRow.candidate_id as string | null, phase: modelRow.phase as ModelRequest['phase'], status: 'settled', outcome: SUCCESS,
    createdAt: modelRow.created_at, finishedAt: MAX };
  const value: MaterialImageDelivery = { version: 'material-image-delivery-v1', id: UUID, projectId, jobId,
    scopeId: input.scopeId, readId: input.readId, requestId: id, requestAnchor: structuredClone(requestAnchor), requestOrdinal,
    viewHash: input.viewHash, wireHash: input.viewHash, stage: 'response-acknowledged', request, createdAt: MAX, hash: HASH };
  return reserveRow('material_image_deliveries', [{ id: UUID, project_id: projectId, job_id: jobId, scope_id: input.scopeId,
    read_id: input.readId, request_id: id, payload: JSON.stringify(value), hash: HASH, created_at: MAX }], options);
}

/** One bounded terminal batch per request. Canonical JSON contains no literal
 * controls; each serialized codepoint occupies at most four bytes even after
 * embedding in the portable row's JSON string. Astral text attains this bound.
 * Never use its repetitive compression as a bound: reserveRow uses deflateBound. */
export function reserveReceivedSubmission(input: { modelRow: BackupRow; binding: ModelSubmissionBinding }, options: ReservationOptions = {}): ReservationCost {
  const {modelRow,binding}=input; row(modelRow); validateSubmissionBinding(binding);
  const id=text(modelRow,'id'),projectId=text(modelRow,'project_id'),jobId=text(modelRow,'job_id');
  return reserveRow('received_model_submissions',[{id,project_id:projectId,job_id:jobId,request_id:id,
    binding:canonicalSubmissionJson(binding),payload:'𠮷'.repeat(SUBMISSION_LIMITS.codePoints),payload_hash:HASH,
    code_points:SUBMISSION_LIMITS.codePoints,bytes:SUBMISSION_LIMITS.bytes,created_at:MAX}],options);
}

/** The serialized delivery envelope is capped before transport. A JSON string
 * can double in the portable row encoding; backslashes attain that bound.
 * The scope and read pages already occupy measured rows before this request. */
export function reserveStructureWritingDelivery(input: { modelRow: BackupRow; scopeId: string }, options: ReservationOptions = {}): ReservationCost {
  const { modelRow, scopeId } = input; row(modelRow);
  if (typeof scopeId !== 'string' || !scopeId) fail();
  return reserveRow('structure_writing_deliveries', [{ request_id: text(modelRow, 'id'), project_id: text(modelRow, 'project_id'),
    job_id: text(modelRow, 'job_id'), scope_id: scopeId,
    payload: '\\'.repeat(STRUCTURE_WRITING_LIMITS.wireBytes + 65536), hash: HASH, created_at: MAX }], options);
}

/** Full once-per-file overhead. Native export header identity is supplied by the
 * host; timestamp/archive flag and every permitted count use maximum lengths. */
export function reserveBackupEnvelope(input: { header: BackupBlockHeader }): ReservationCost {
  if (JSON.stringify(input.header.tables) !== JSON.stringify(BACKUP_TABLES)) fail();
  const header = { ...input.header, createdAt: MAX, archived: false };
  // Reuse codec structural validation, but never its actual compressed sentinel size.
  measureBackupBlockRecord(header);
  const footer = { type: 'footer' as const, rows: BACKUP_FILE_LIMITS.totalRows, bytes: BACKUP_FILE_LIMITS.expandedBytes,
    tableCounts: Object.fromEntries(header.tables.map(table => [table, BACKUP_FILE_LIMITS.tableRows])), sha256: HASH };
  const h = Buffer.byteLength(JSON.stringify(header)) + 1, f = Buffer.byteLength(JSON.stringify(footer)) + 1;
  return { frameBytes: add(Buffer.byteLength(BACKUP_BLOCK_MAGIC, 'ascii'), frameWorstCaseBytes(h), frameWorstCaseBytes(f)),
    logicalBytes: add(h, f), rows: 0, tableRows: {}, stagePages: 0, maxRecordBytes: Math.max(h, f) };
}
