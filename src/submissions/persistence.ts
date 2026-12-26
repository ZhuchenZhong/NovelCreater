import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import type { Lease, Project } from '../core/types.js';
import { loadBoundCreativeDesign } from '../creation/design-storage.js';
import { isUpdatedCreationDesignRef } from '../creation/design-ref.js';
import type { NarrativePlan } from '../narrative/types.js';
import { submissionBinding } from '../agent/submission-capture.js';
import type { BookIntentContext } from '../book-closure/intent-types.js';
import type { StructureWritingScope } from '../narrative/structure-writing-types.js';
import { validateStructureWritingScopeBasis } from '../narrative/structure-writing-basis.js';
import { canonicalSubmissionJson, normalizeReceivedCalls, SUBMISSION_TOOL, validateSubmissionBinding } from './domain.js';
import type { ModelSubmissionBinding, ReceivedModelSubmission, ReceivedModelSubmissionCall, ReceivedModelSubmissionPage, ReceivedModelSubmissionQuery } from './types.js';

export const RECEIVED_SUBMISSIONS_DDL = `CREATE TABLE received_model_submissions (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE,
 binding TEXT NOT NULL, payload TEXT NOT NULL, payload_hash TEXT NOT NULL,
 code_points INTEGER NOT NULL, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL,
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id),
 FOREIGN KEY(request_id) REFERENCES model_requests(id)
) STRICT`;
export const RECEIVED_SUBMISSIONS_INDEX_DDL = 'CREATE INDEX received_submissions_by_project ON received_model_submissions(project_id,created_at,id)';
export const RECEIVED_SUBMISSIONS_SCHEMA = `${RECEIVED_SUBMISSIONS_DDL.replace('CREATE TABLE ', 'CREATE TABLE IF NOT EXISTS ')};
${RECEIVED_SUBMISSIONS_INDEX_DDL.replace('CREATE INDEX ', 'CREATE INDEX IF NOT EXISTS ')};`;
type Row = Record<string, string | number | bigint | Uint8Array | null>;
function fail(code: string): never { throw new DomainError(code, 'The stored model submission does not match its request or original owner.'); }
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
/** Initial creation keeps its historical C0 fields. Updated writing is bound
 * to the job's adopted design, never merely to a candidate or today's head. */
function assertUpdatedDesignBasis(db: DatabaseSync, request: Row, binding: ModelSubmissionBinding, live: boolean): void {
  const row = db.prepare('SELECT design_ref FROM creation_jobs WHERE project_id=? AND job_id=?').get(request.project_id!, request.job_id!);
  const updated = row?.design_ref != null && parse<{ version?: string }>(row.design_ref).version === 'creation-updated-design-ref-v1';
  if (!updated && binding.creationRef === undefined) return;
  if (!updated || binding.creationRef === undefined || binding.operation === 'organize' || binding.operation === 'design') fail('INVALID_REQUEST_PREPARATION');
  const source = db.prepare('SELECT * FROM projects WHERE id=?').get(request.project_id!);
  if (!source) fail('INVALID_REQUEST_PREPARATION');
  const project: Project = { id: String(source.id), title: String(source.title), genres: parse(source.genres), brief: String(source.brief),
    canonRevision: Number(source.canon_revision), acceptedChapterCount: Number(source.chapter_count),
    policy: parse(source.policy), policyHash: String(source.policy_hash) };
  const design = loadBoundCreativeDesign(db, project, String(request.job_id));
  if (!design || !isUpdatedCreationDesignRef(design.ref)
    || canonicalSubmissionJson(design.ref) !== canonicalSubmissionJson(binding.creationRef)) fail('INVALID_REQUEST_PREPARATION');
  if (binding.operation !== 'book-intent' && binding.readScopeId === undefined) fail('INVALID_REQUEST_PREPARATION');
  const jobPlan = db.prepare('SELECT plan_id,plan_revision FROM narrative_jobs WHERE project_id=? AND job_id=?').get(request.project_id!, request.job_id!);
  if (!jobPlan || live && (binding.planRevision ?? null) !== jobPlan.plan_revision) fail('INVALID_REQUEST_PREPARATION');
  if (binding.planRevision !== undefined) {
    const planRow = db.prepare('SELECT plan_id,payload FROM narrative_plans WHERE project_id=? AND revision=?').get(request.project_id!, binding.planRevision);
    if (!planRow || planRow.plan_id !== jobPlan.plan_id) fail('INVALID_REQUEST_PREPARATION');
    const plan = parse<NarrativePlan>(planRow.payload);
    if (!plan.creationRef || canonicalSubmissionJson(plan.creationRef) !== canonicalSubmissionJson(binding.creationRef)) fail('INVALID_REQUEST_PREPARATION');
  } else if (binding.operation !== 'plan') fail('INVALID_REQUEST_PREPARATION');
}
/** Validate against immutable evidence, not today's mutable project head. */
export function assertSubmissionBasis(db: DatabaseSync, request: Row, binding: ModelSubmissionBinding, owner?: Lease): void {
  validateSubmissionBinding(binding);
  assertUpdatedDesignBasis(db, request, binding, owner !== undefined);
  const structural = db.prepare('SELECT 1 FROM structure_revision_writers WHERE project_id=? AND job_id=?').get(request.project_id!, request.job_id!);
  if (!!binding.structureScopeId !== (!!structural && ['draft','replan','review','revise'].includes(binding.operation))) fail('INVALID_REQUEST_PREPARATION');
  if (binding.structureScopeId !== undefined) {
    const metadata = parse<{ billing?: { activity?: { operation?: string } } }>(request.metadata);
    if (metadata.billing?.activity?.operation !== binding.operation) fail('INVALID_REQUEST_PREPARATION');
    const row = db.prepare('SELECT * FROM structure_writing_scopes WHERE id=? AND project_id=? AND job_id=?').get(binding.structureScopeId, request.project_id!, request.job_id!);
    if (!row || owner && (row.owner_token !== owner.token || row.owner_fence !== owner.fence)) fail('INVALID_REQUEST_PREPARATION');
    const scope = parse<StructureWritingScope>(row.payload); validateStructureWritingScopeBasis(db, scope);
    const input = scope.input;
    if (scope.contextHash !== binding.contextHash || scope.operation !== binding.operation || scope.chapter !== binding.chapter
      || canonicalSubmissionJson(binding) !== canonicalSubmissionJson(submissionBinding(binding.operation,
        [input.context, input.candidate, input.kind ?? input.reports]))) fail('INVALID_REQUEST_PREPARATION');
  }
  if (binding.chapter !== request.chapter || binding.candidateId !== undefined && binding.candidateId !== request.candidate_id
    || !db.prepare('SELECT 1 FROM snapshots WHERE project_id=? AND revision=?').get(request.project_id!,binding.canonRevision)
    || !db.prepare('SELECT 1 FROM policy_versions WHERE project_id=? AND hash=?').get(request.project_id!,binding.policyHash)) fail('INVALID_REQUEST_PREPARATION');
  if (binding.operation === 'review' && request.phase !== 'check' || binding.operation === 'revise' && request.phase !== 'revise') fail('INVALID_REQUEST_PREPARATION');
  if ((binding.operation === 'book-intent') !== (request.phase === 'intent') || binding.operation === 'book-intent' && request.candidate_id !== null) fail('INVALID_REQUEST_PREPARATION');
  if (binding.operation === 'book-intent') {
    const scope = db.prepare('SELECT * FROM book_intent_scopes WHERE id=? AND project_id=? AND job_id=?')
      .get(binding.intentScopeId!, request.project_id!, request.job_id!);
    if (!scope || scope.context_hash !== binding.contextHash) fail('INVALID_REQUEST_PREPARATION');
    const context = parse<{ project?: { id?: string; policyHash?: string; canonRevision?: number }; canon?: { revision?: number };
      chapter?: number; intent?: { scopeId?: string; scopeHash?: string } }>(scope.context);
    if (context?.project?.id !== request.project_id || context?.project?.policyHash !== binding.policyHash
      || context?.project?.canonRevision !== binding.canonRevision || context?.canon?.revision !== binding.canonRevision
      || context?.chapter !== binding.chapter || context?.intent?.scopeId !== scope.id || context?.intent?.scopeHash !== scope.scope_hash)
      fail('INVALID_REQUEST_PREPARATION');
    // A received-but-unadopted reply still belongs to this exact host context.
    // Optional design/plan fields cannot be added, stripped or rebound merely
    // because another valid historical version happens to exist in the archive.
    if (canonicalSubmissionJson(binding) !== canonicalSubmissionJson(submissionBinding('book-intent', [context as BookIntentContext])))
      fail('INVALID_REQUEST_PREPARATION');
  }
  if (binding.planRevision !== undefined && !db.prepare('SELECT 1 FROM narrative_plans WHERE project_id=? AND revision=?').get(request.project_id!,binding.planRevision)) fail('INVALID_REQUEST_PREPARATION');
  if (binding.readScopeId !== undefined) {
    const row = db.prepare('SELECT * FROM canon_read_scopes WHERE id=? AND project_id=? AND job_id=?').get(binding.readScopeId,request.project_id!,request.job_id!);
    if (!row || owner && (row.owner_token !== owner.token || row.owner_fence !== owner.fence)) fail('INVALID_REQUEST_PREPARATION');
    const scope = parse<Record<string, unknown>>(row.payload);
    for (const key of ['operation','chapter','canonRevision','policyHash','candidateId','checkKind','planRevision'] as const)
      if (binding[key] !== undefined && binding[key] !== scope[key]) fail('INVALID_REQUEST_PREPARATION');
    if (binding.creationRef !== undefined && (binding.planRevision ?? null) !== scope.planRevision) fail('INVALID_REQUEST_PREPARATION');
  }
  if (binding.materialScopeId !== undefined) {
    const row = db.prepare('SELECT * FROM material_read_scopes WHERE id=? AND project_id=? AND job_id=?').get(binding.materialScopeId,request.project_id!,request.job_id!);
    if (!row || owner && (row.owner_token !== owner.token || row.owner_fence !== owner.fence)) fail('INVALID_REQUEST_PREPARATION');
    const scope = parse<{binding:Record<string,unknown>}>(row.payload);
    if (binding.creationRevision !== undefined && binding.creationRevision !== scope.binding.creationRevision
      || binding.creationHash !== undefined && binding.creationHash !== scope.binding.creationHash) fail('INVALID_REQUEST_PREPARATION');
  }
  if (binding.creationRevision !== undefined && binding.creationRevision > 0) {
    const row = db.prepare('SELECT payload FROM creation_versions WHERE project_id=? AND revision=?').get(request.project_id!,binding.creationRevision);
    if (!row || binding.creationHash !== undefined && parse<{hash:string}>(row.payload).hash !== binding.creationHash) fail('INVALID_REQUEST_PREPARATION');
  }
}
export function validateReceivedSubmissionArchive(db: DatabaseSync, projectId: string): void {
  for (const row of db.prepare('SELECT * FROM received_model_submissions WHERE project_id=?').iterate(projectId)) {
    const request = db.prepare('SELECT * FROM model_requests WHERE id=? AND project_id=? AND job_id=?').get(row.request_id!,projectId,row.job_id!);
    if (!request || row.id !== row.request_id || !Number.isSafeInteger(row.created_at) || Number(row.created_at) < Number(request.created_at)) fail('INVALID_MODEL_SUBMISSION');
    const binding = parse<ModelSubmissionBinding>(row.binding); assertSubmissionBasis(db,request,binding);
    const normalized = normalizeReceivedCalls(parse(row.payload));
    if (canonicalSubmissionJson(binding) !== row.binding || normalized.payload !== row.payload || normalized.payloadHash !== row.payload_hash
      || normalized.bytes !== row.bytes || normalized.codePoints !== row.code_points || normalized.calls.some(call => call.toolName !== SUBMISSION_TOOL[binding.operation])) fail('INVALID_MODEL_SUBMISSION');
  }
}
export class SubmissionPersistence {
  constructor(private readonly db: DatabaseSync, private readonly now: () => number) {}
  owner(lease: Lease, requestId: string): Row {
    const row = this.db.prepare('SELECT * FROM model_requests WHERE id=? AND project_id=? AND job_id=?').get(requestId,lease.projectId,lease.jobId);
    if (!row || row.owner_token !== lease.token || row.owner_fence !== lease.fence) fail('MODEL_REQUEST_OWNER'); return row;
  }
  record(lease: Lease, requestId: string, calls: ReceivedModelSubmissionCall[]): ReceivedModelSubmission {
    const request = this.owner(lease,requestId), normalized = normalizeReceivedCalls(calls);
    const existing = this.db.prepare('SELECT * FROM received_model_submissions WHERE request_id=?').get(requestId);
    if (existing) {
      if (existing.payload_hash !== normalized.payloadHash || existing.payload !== normalized.payload) fail('MODEL_SUBMISSION_CONFLICT');
      return this.value(existing);
    }
    const channel = this.db.prepare('SELECT * FROM capacity_output_channels WHERE request_id=?').get(requestId);
    if (!channel) fail('MODEL_OUTPUT_NOT_RESERVED'); if (channel.closed_at !== null) fail('MODEL_OUTPUT_CLOSED');
    const binding = parse<ModelSubmissionBinding>(channel.binding);
    if (normalized.calls.some(call => call.toolName !== SUBMISSION_TOOL[binding.operation])) fail('INVALID_MODEL_SUBMISSION');
    const now = this.now(); if (!Number.isSafeInteger(now) || now < Number(request.created_at)) fail('INVALID_MODEL_SUBMISSION');
    this.db.prepare('INSERT INTO received_model_submissions VALUES (?,?,?,?,?,?,?,?,?,?)').run(requestId,lease.projectId,lease.jobId,requestId,
      channel.binding!,normalized.payload,normalized.payloadHash,normalized.codePoints,normalized.bytes,now);
    return this.get(lease.projectId,requestId);
  }
  private value(row: Row): ReceivedModelSubmission {
    const binding = parse<ModelSubmissionBinding>(row.binding);
    return { id:String(row.id),projectId:String(row.project_id),jobId:String(row.job_id),requestId:String(row.request_id),
      chapter:binding.chapter,operation:binding.operation,contextHash:binding.contextHash,binding,calls:parse(row.payload),payloadHash:String(row.payload_hash),
      codePoints:Number(row.code_points),bytes:Number(row.bytes),createdAt:Number(row.created_at),status:'received' };
  }
  get(projectId:string,id:string): ReceivedModelSubmission {
    const row = this.db.prepare('SELECT * FROM received_model_submissions WHERE project_id=? AND id=?').get(projectId,id);
    if (!row) fail('MODEL_SUBMISSION_NOT_FOUND'); return this.value(row);
  }
  list(projectId:string,query:ReceivedModelSubmissionQuery = {}): ReceivedModelSubmissionPage {
    if (!query || typeof query !== 'object' || Array.isArray(query) || Object.keys(query).some(key => !['offset','limit','jobId'].includes(key))
      ) fail('INVALID_SUBMISSION_QUERY');
    const {offset=0,limit=50,jobId}=query;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || jobId !== undefined && (typeof jobId !== 'string' || !jobId || jobId.length > 200)) fail('INVALID_SUBMISSION_QUERY');
    const where = `project_id=?${jobId !== undefined ? ' AND job_id=?' : ''}`, args = jobId !== undefined ? [projectId,jobId] : [projectId];
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM received_model_submissions WHERE ${where}`).get(...args)!.n);
    // SQL projects metadata and compact tool names; the list never loads manuscripts.
    const rows = this.db.prepare(`SELECT id,project_id,job_id,request_id,binding,payload_hash,code_points,bytes,created_at,
      json_array_length(payload) AS call_count,(SELECT json_group_array(json_extract(value,'$.toolName')) FROM json_each(payload)) AS tool_names
      FROM received_model_submissions WHERE ${where} ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`).all(...args,limit,offset);
    return { total,offset,limit,items:rows.map(row => {
      const {calls,...summary}=this.value({...row,payload:'[]'});
      return {...summary,callCount:Number(row.call_count),toolNames:parse<string[]>(row.tool_names)};
    }) };
  }
}
