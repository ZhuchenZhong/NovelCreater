import type { DatabaseSync } from 'node:sqlite';
import type { Lease } from '../core/types.js';
import { normalizeModelOutcome, validateModelMetadata } from '../core/model-usage.js';
import type { ModelRequest, ModelRequestMetadata } from '../core/model-usage.js';
import type { MaterialImageDelivery, MaterialImageRequestAnchor, MaterialReadReceipt, MaterialReadScope } from './types.js';
import { MATERIAL_IMAGE_READ_LIMITS } from './types.js';
import { materialExact, materialHashString, materialInteger, materialString } from './domain.js';
import { materialDigest, materialFail as fail, materialStable, materialUnits } from './parser.js';

type Row = Record<string, unknown>;
const parse = <T>(value: unknown): T => { try { return JSON.parse(String(value)) as T; } catch { return fail('MATERIAL_IMAGE_DELIVERY'); } };
export function validateImageRequestAnchor(value: unknown): asserts value is MaterialImageRequestAnchor {
  materialExact(value, ['ordinal', 'requestId']);
  if (!materialInteger(value.ordinal) || (value.ordinal === 0 ? value.requestId !== null : !materialString(value.requestId, 120))) fail('MATERIAL_IMAGE_DELIVERY');
}
function requestEvent(db: DatabaseSync, projectId: string, jobId: string, ordinal: number): Row | undefined {
  const row = db.prepare("SELECT * FROM events WHERE project_id=? AND job_id=? AND type='model.request-started' ORDER BY sequence LIMIT 1 OFFSET ?").get(projectId, jobId, ordinal - 1);
  if (row) {
    const data = parse<{ requestOrdinal?: number }>(row.data);
    if (data.requestOrdinal !== undefined && data.requestOrdinal !== ordinal) fail('MATERIAL_IMAGE_DELIVERY');
  }
  return row;
}
export function imageRequestAnchor(db: DatabaseSync, projectId: string, jobId: string): MaterialImageRequestAnchor {
  const row = db.prepare("SELECT sequence,data FROM events WHERE project_id=? AND job_id=? AND type='model.request-started' ORDER BY sequence DESC LIMIT 1").get(projectId, jobId);
  const count = Number(db.prepare("SELECT COUNT(*) AS n FROM events WHERE project_id=? AND job_id=? AND type='model.request-started'").get(projectId, jobId)!.n);
  const value = row ? { ordinal: count, requestId: parse<{ requestId: string }>(row.data).requestId } : { ordinal: 0, requestId: null };
  if (row) requestEvent(db, projectId, jobId, count);
  validateImageRequestAnchor(value); return value;
}
/** Return the current event sequence, never a persisted global sequence. Restore may renumber it. */
export function validateImageReadAnchor(db: DatabaseSync, scope: MaterialReadScope, read: MaterialReadReceipt): number | undefined {
  const events = db.prepare("SELECT * FROM events WHERE type='material.image-read' AND json_extract(data,'$.readId')=?").all(read.id);
  if (read.result.kind !== 'image') { if (read.requestAnchor !== undefined || events.length) fail('MATERIAL_IMAGE_DELIVERY'); return; }
  if (scope.version !== 'material-read-v2' || read.scopeId !== scope.id || events.length !== 1) fail('MATERIAL_IMAGE_DELIVERY');
  validateImageRequestAnchor(read.requestAnchor);
  const anchor = read.requestAnchor, readEvent = events[0]!;
  const data = parse<unknown>(readEvent.data);
  materialExact(data, ['scopeId', 'readId', 'toolCallId', 'resultHash', 'requestAnchor']);
  if (readEvent.project_id !== scope.projectId || readEvent.job_id !== scope.jobId || readEvent.created_at !== read.createdAt
    || data.scopeId !== scope.id || data.readId !== read.id || data.toolCallId !== read.toolCallId || data.resultHash !== read.resultHash
    || materialStable(data.requestAnchor) !== materialStable(anchor)) fail('MATERIAL_IMAGE_DELIVERY');
  // Millisecond timestamps cannot distinguish a read from requests in the same tick.
  // Only the relative order inside this job proves the latest pre-read request.
  const count = Number(db.prepare("SELECT COUNT(*) AS n FROM events WHERE project_id=? AND job_id=? AND type='model.request-started' AND sequence<?")
    .get(scope.projectId, scope.jobId, Number(readEvent.sequence))!.n);
  if (count !== anchor.ordinal) fail('MATERIAL_IMAGE_DELIVERY');
  if (anchor.ordinal) {
    const event = requestEvent(db, scope.projectId, scope.jobId, anchor.ordinal);
    if (!event || Number(event.sequence) >= Number(readEvent.sequence) || parse<{ requestId: string }>(event.data).requestId !== anchor.requestId
      || Number(event.created_at) > read.createdAt) fail('MATERIAL_IMAGE_DELIVERY');
  }
  return Number(readEvent.sequence);
}
function snapshot(row: Row): ModelRequest {
  const metadata = parse<ModelRequestMetadata>(row.metadata); validateModelMetadata(metadata);
  if (row.outcome === null || row.finished_at === null) fail('MATERIAL_IMAGE_DELIVERY');
  const outcome = normalizeModelOutcome(parse(row.outcome));
  if (outcome.status !== 'succeeded') fail('MATERIAL_IMAGE_DELIVERY');
  return { ...metadata, id: String(row.id), projectId: String(row.project_id), jobId: String(row.job_id), chapter: Number(row.chapter),
    candidateId: row.candidate_id === null ? null : String(row.candidate_id), phase: row.phase as ModelRequest['phase'],
    status: 'settled', outcome, createdAt: Number(row.created_at), finishedAt: Number(row.finished_at) };
}
export function imageDeliveryRequest(db: DatabaseSync, lease: Lease, requestId: string, anchor: MaterialImageRequestAnchor): { request: ModelRequest; requestOrdinal: number } {
  const row = db.prepare('SELECT * FROM model_requests WHERE id=? AND project_id=? AND job_id=?').get(requestId, lease.projectId, lease.jobId);
  if (!row || row.owner_token !== lease.token || row.owner_fence !== lease.fence) fail('MATERIAL_IMAGE_DELIVERY');
  const events = db.prepare("SELECT data FROM events WHERE project_id=? AND job_id=? AND type='model.request-started' AND json_extract(data,'$.requestId')=?").all(lease.projectId, lease.jobId, requestId);
  const ordinal = events.length === 1 ? parse<{ requestOrdinal?: number }>(events[0]!.data).requestOrdinal : undefined;
  if (!materialInteger(ordinal, anchor.ordinal + 1)) fail('MATERIAL_IMAGE_DELIVERY');
  const event = requestEvent(db, lease.projectId, lease.jobId, ordinal);
  if (!event || parse<{ requestId: string }>(event.data).requestId !== requestId) fail('MATERIAL_IMAGE_DELIVERY');
  return { request: snapshot(row), requestOrdinal: ordinal };
}
function validateSnapshot(value: unknown): asserts value is ModelRequest {
  materialExact(value, ['id', 'projectId', 'jobId', 'connectionId', 'modelId', 'protocol', 'chapter', 'candidateId', 'phase', 'status', 'outcome', 'createdAt', 'finishedAt'], ['billing']);
  for (const key of ['id', 'projectId', 'jobId']) if (!materialString(value[key], 120)) fail('MATERIAL_IMAGE_DELIVERY');
  if (!materialInteger(value.chapter, 1) || value.candidateId !== null && !materialString(value.candidateId, 120)
    || !['draft', 'check', 'revise'].includes(String(value.phase)) || value.status !== 'settled'
    || !materialInteger(value.createdAt) || !materialInteger(value.finishedAt, value.createdAt)) fail('MATERIAL_IMAGE_DELIVERY');
  validateModelMetadata({ connectionId: value.connectionId, modelId: value.modelId, protocol: value.protocol, ...(value.billing !== undefined ? { billing: value.billing } : {}) });
  if (normalizeModelOutcome(value.outcome).status !== 'succeeded') fail('MATERIAL_IMAGE_DELIVERY');
}
/** Structural plus immutable request/event/ledger proof; never uses a restored owner token. */
export function validateMaterialImageDelivery(db: DatabaseSync, scope: MaterialReadScope, reads: MaterialReadReceipt[], value: unknown): asserts value is MaterialImageDelivery {
  materialExact(value, ['version', 'id', 'projectId', 'jobId', 'scopeId', 'readId', 'requestId', 'requestAnchor', 'requestOrdinal', 'viewHash', 'wireHash', 'stage', 'request', 'createdAt', 'hash']);
  if (value.version !== 'material-image-delivery-v1' || scope.version !== 'material-read-v2' || value.projectId !== scope.projectId || value.jobId !== scope.jobId || value.scopeId !== scope.id
    || !materialString(value.id, 120) || !materialString(value.readId, 120) || !materialString(value.requestId, 120)
    || !materialHashString(value.viewHash) || value.viewHash !== value.wireHash || value.stage !== 'response-acknowledged'
    || !materialInteger(value.createdAt, scope.createdAt) || !materialHashString(value.hash) || materialUnits(value) > 32_000) fail('MATERIAL_IMAGE_DELIVERY');
  validateImageRequestAnchor(value.requestAnchor); validateSnapshot(value.request);
  if (!materialInteger(value.requestOrdinal, value.requestAnchor.ordinal + 1) || value.request.id !== value.requestId
    || value.request.projectId !== scope.projectId || value.request.jobId !== scope.jobId || Number(value.request.finishedAt) > value.createdAt) fail('MATERIAL_IMAGE_DELIVERY');
  const read = reads.find(item => item.id === value.readId);
  if (!read || read.scopeId !== scope.id || read.result.kind !== 'image' || read.result.view.hash !== value.viewHash
    || read.result.view.bytes > MATERIAL_IMAGE_READ_LIMITS.viewBytes || read.createdAt > value.createdAt
    || materialStable(read.requestAnchor) !== materialStable(value.requestAnchor)) fail('MATERIAL_IMAGE_DELIVERY');
  const readSequence = validateImageReadAnchor(db, scope, read);
  const event = requestEvent(db, scope.projectId, scope.jobId, value.requestOrdinal);
  if (!event || parse<{ requestId: string }>(event.data).requestId !== value.requestId || parse<{ requestOrdinal?: number }>(event.data).requestOrdinal !== value.requestOrdinal
    || readSequence === undefined || Number(event.sequence) <= readSequence || value.request.createdAt < read.createdAt
    || !materialInteger(event.created_at, Math.max(value.request.createdAt, read.createdAt), Number(value.request.finishedAt))) fail('MATERIAL_IMAGE_DELIVERY');
  const original = db.prepare('SELECT * FROM model_requests WHERE id=? AND project_id=? AND job_id=?').get(value.requestId, scope.projectId, scope.jobId);
  if (!original) fail('MATERIAL_IMAGE_DELIVERY');
  const expectedMetadata = { connectionId: value.request.connectionId, modelId: value.request.modelId, protocol: value.request.protocol, ...(value.request.billing ? { billing: value.request.billing } : {}) };
  if (materialStable(parse(original.metadata)) !== materialStable(expectedMetadata) || original.chapter !== value.request.chapter
    || original.candidate_id !== value.request.candidateId || original.phase !== value.request.phase || original.created_at !== value.request.createdAt) fail('MATERIAL_IMAGE_DELIVERY');
  // The billing ledger is retained across restore. Its settled receipt is independent
  // of live task cleanup and cannot be replaced by a self-claimed image delivery.
  const billed = db.prepare('SELECT snapshot,outcome FROM billing_requests WHERE request_id=? AND project_id=?').get(value.requestId, scope.projectId);
  if (!billed || billed.outcome === null || materialStable(parse(billed.outcome)) !== materialStable(value.request.outcome)) fail('MATERIAL_IMAGE_DELIVERY');
  const billing = parse<Record<string, unknown>>(billed.snapshot);
  for (const key of ['id', 'projectId', 'jobId', 'connectionId', 'modelId', 'protocol', 'chapter', 'candidateId', 'phase', 'createdAt']) {
    if (billing[key] !== value.request[key as keyof ModelRequest]) fail('MATERIAL_IMAGE_DELIVERY');
  }
  if (value.request.billing && materialStable(billing.billing) !== materialStable(value.request.billing)) fail('MATERIAL_IMAGE_DELIVERY');
  const { hash: _hash, ...body } = value; if (materialDigest(body) !== value.hash) fail('MATERIAL_IMAGE_DELIVERY');
}
export function storedMaterialImageDeliveries(db: DatabaseSync, projectId: string, scopeId: string): MaterialImageDelivery[] {
  return db.prepare('SELECT * FROM material_image_deliveries WHERE project_id=? AND scope_id=? ORDER BY created_at,id COLLATE BINARY').all(projectId, scopeId).map(row => {
    const value = parse<MaterialImageDelivery>(row.payload);
    if (value.id !== row.id || value.projectId !== projectId || value.jobId !== row.job_id || value.scopeId !== scopeId || value.readId !== row.read_id
      || value.requestId !== row.request_id || value.hash !== row.hash || value.createdAt !== row.created_at) fail('MATERIAL_IMAGE_DELIVERY');
    return value;
  });
}
