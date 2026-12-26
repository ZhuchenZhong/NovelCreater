import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DomainError, hashText } from '../core/domain.js';
import type { Lease } from '../core/types.js';
import { hashNarrativeValue as hash } from './planning.js';
import type { BookReviewActualWire } from '../book-closure/transport-types.js';
import { validateStructureWritingWireBounds } from './structure-writing-wire.js';
import { STRUCTURE_WRITING_LIMITS as LIMIT, type StructureWritingHost, type StructureWritingInput,
  type StructureWritingScope, type StructureSourceQuery, type StructureSourcePage,
  type StructureWritingDelivery, type StructureRevisionRunInput } from './structure-writing-types.js';

const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const natural = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;
function need(value: unknown, code = 'STRUCTURE_WRITING_CHANGED'): asserts value {
  if (!value) throw new DomainError(code, 'Structural writing requires its frozen output, delivered source pages and closed model request.');
}
function bounded(value: unknown, bytes: number): string { const text = JSON.stringify(value); need(Buffer.byteLength(text) <= bytes, 'STRUCTURE_WRITING_LIMIT'); return text; }
function transaction(db: DatabaseSync) { need(db.isTransaction, 'STRUCTURE_WRITING_TRANSACTION_REQUIRED'); }
function scopeBody(scope: StructureWritingScope) {
  const { hash: _hash, contextHash: _contextHash, ...body } = scope;
  const { structureSource: _descriptor, ...context } = body.input.context;
  return { ...body, input: { ...body.input, context } };
}
function load(db: DatabaseSync, projectId: string, id: string): StructureWritingScope {
  const row = db.prepare('SELECT * FROM structure_writing_scopes WHERE project_id=? AND id=?').get(projectId, id); need(row, 'STRUCTURE_WRITING_SCOPE_MISSING');
  need(Buffer.byteLength(String(row.payload)) <= LIMIT.scopeBytes);
  const scope = parse<StructureWritingScope>(row.payload);
  need(natural(scope.generation) && natural(row.created_at) && scope.version === 'structure-writing-scope-v1' && scope.id === id && scope.projectId === projectId && scope.jobId === row.job_id
    && scope.chapter === row.chapter && scope.operation === row.operation && scope.generation === row.generation
    && scope.hash === row.hash && scope.hash === hash(scopeBody(scope)) && scope.contextHash === hashText(JSON.stringify(scope.input))
    && hash(scope.input.context.structureSource) === hash({ version: 'structure-source-scope-v1', id, hash: scope.hash })
    && hash(scope.input.context.revision) === hash(scope.revision));
  return scope;
}
function checkedPage(scope: StructureWritingScope, query: StructureSourceQuery, host: StructureWritingHost, id: string): StructureSourcePage {
  need(query && Object.keys(query).length === 4 && typeof query.callId === 'string' && query.callId.length > 0 && query.callId.length <= 512
    && typeof query.revisionId === 'string' && Number.isSafeInteger(query.start) && query.start >= 0
    && Number.isSafeInteger(query.limit) && query.limit >= 1 && query.limit <= LIMIT.pageCodePoints, 'STRUCTURE_SOURCE_QUERY');
  const range = scope.revision.output.sources.find(item => item.revisionId === query.revisionId && query.start >= item.start && query.start < item.end);
  need(range, 'STRUCTURE_SOURCE_FORBIDDEN');
  const source = host.source(scope, query.revisionId), points = [...source.text];
  need(source.textHash === range.textHash && hashText(source.text) === range.textHash && range.end <= points.length);
  const end = Math.min(query.start + query.limit, range.end);
  const page: StructureSourcePage = { version: 'structure-source-page-v1', scopeId: scope.id, id,
    revisionId: query.revisionId, textHash: range.textHash, start: query.start, end,
    text: points.slice(query.start, end).join(''), nextStart: end < range.end ? end : null };
  bounded(page, LIMIT.pageBytes); return page;
}
function reads(db: DatabaseSync, scope: StructureWritingScope, host: StructureWritingHost) {
  const rows = db.prepare('SELECT * FROM structure_writing_reads WHERE scope_id=? ORDER BY created_at,id').all(scope.id);
  need(rows.length <= LIMIT.readsPerScope);
  return rows.map(row => {
    need(natural(row.created_at) && Buffer.byteLength(String(row.payload)) <= LIMIT.pageBytes + 2048);
    const value = parse<{ query: StructureSourceQuery; page: StructureSourcePage }>(row.payload);
    need(row.project_id === scope.projectId && row.job_id === scope.jobId && row.call_id === value.query.callId
      && row.hash === hash(value) && hash(value.page) === hash(checkedPage(scope, value.query, host, String(row.id))));
    bounded(value.page, LIMIT.pageBytes); return { callId: String(row.call_id), page: value.page };
  });
}
/** Only actual tool-result messages count. User/system/assistant quotations do not grant a source read. */
function wireProof(scope: StructureWritingScope, wire: BookReviewActualWire, pages: ReturnType<typeof reads>) {
  validateStructureWritingWireBounds(wire);
  const body = parse<Record<string, unknown>>(wire.body), messages = wire.protocol === 'openai-completions' ? body.messages : body.input;
  need(Array.isArray(messages), 'STRUCTURE_WRITING_WIRE'); let contextSeen = false; const readIds = new Set<string>();
  for (const message of messages) {
    if (!object(message)) continue;
    const callId = wire.protocol === 'openai-completions' && message.role === 'tool' ? message.tool_call_id
      : wire.protocol === 'openai-responses' && message.type === 'function_call_output' ? message.call_id : undefined;
    if (typeof callId !== 'string') continue;
    const raw = wire.protocol === 'openai-completions' ? message.content : message.output;
    const texts = typeof raw === 'string' ? [raw] : Array.isArray(raw)
      ? raw.flatMap(part => object(part) && ['text', 'input_text', 'output_text'].includes(String(part.type)) && typeof part.text === 'string' ? [part.text] : []) : [];
    for (const text of texts) {
      let value: unknown; try { value = JSON.parse(text); } catch { continue; }
      if (!object(value)) continue;
      const { extensions: _extensions, ...input } = value;
      if (hash(input) === hash(scope.input)) contextSeen = true;
      const read = pages.find(item => item.callId === callId && hash(item.page) === hash(value));
      if (read) readIds.add(read.page.id);
    }
  }
  return { contextSeen, readIds: [...readIds].sort() };
}

export class StructureWritingPersistence {
  constructor(readonly db: DatabaseSync, readonly host: StructureWritingHost) {}
  create(lease: Lease, input: StructureWritingInput): StructureWritingScope {
    transaction(this.db); this.host.assertLease(lease); need(['draft','replan','review','revise'].includes(input.operation));
    const revision = input.context.revision as StructureRevisionRunInput;
    need(revision?.version === 'structure-revision-run-v1' && input.context.structureSource === undefined);
    const id = randomUUID(), base = { version: 'structure-writing-scope-v1' as const, id, projectId: lease.projectId,
      jobId: lease.jobId, chapter: Number(input.context.chapter), operation: input.operation, generation: this.host.generation(lease.projectId),
      revision: structuredClone(revision), input: structuredClone(input) };
    const digest = hash(base);
    base.input.context.structureSource = { version: 'structure-source-scope-v1', id, hash: digest };
    const scope = { ...base, contextHash: hashText(JSON.stringify(base.input)), hash: digest };
    this.host.validate(scope, true);
    this.db.prepare('INSERT INTO structure_writing_scopes VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(id, lease.projectId, lease.jobId, scope.chapter,
      scope.operation, lease.token, lease.fence, scope.generation, bounded(scope, LIMIT.scopeBytes), digest, this.host.now()); return structuredClone(scope);
  }
  get(projectId: string, id: string): StructureWritingScope { transaction(this.db); const scope = load(this.db, projectId, id); this.host.validate(scope, false); return scope; }
  private owner(lease: Lease, scope: StructureWritingScope, live: boolean) {
    const row = this.db.prepare('SELECT owner_token,owner_fence FROM structure_writing_scopes WHERE id=?').get(scope.id);
    need(row && scope.jobId === lease.jobId && row.owner_token === lease.token && row.owner_fence === lease.fence, 'STRUCTURE_WRITING_OWNER');
    if (live) { this.host.assertLease(lease); need(this.host.generation(lease.projectId) === scope.generation, 'STRUCTURE_WRITING_RESTORED'); }
    this.host.validate(scope, live);
  }
  read(lease: Lease, scopeId: string, query: StructureSourceQuery): StructureSourcePage {
    transaction(this.db); const scope = load(this.db, lease.projectId, scopeId); this.owner(lease, scope, true);
    const previous = this.db.prepare('SELECT id,payload FROM structure_writing_reads WHERE scope_id=? AND call_id=?').get(scopeId, query.callId);
    if (previous) { const value = parse<{query: StructureSourceQuery; page: StructureSourcePage}>(previous.payload);
      need(hash(value.query) === hash(query)); need(hash(value.page) === hash(checkedPage(scope, query, this.host, String(previous.id)))); return value.page; }
    need(Number(this.db.prepare('SELECT COUNT(*) AS n FROM structure_writing_reads WHERE scope_id=?').get(scopeId)!.n) < LIMIT.readsPerScope, 'STRUCTURE_WRITING_LIMIT');
    const page = checkedPage(scope, query, this.host, randomUUID()), value = { query: structuredClone(query), page };
    this.db.prepare('INSERT INTO structure_writing_reads VALUES (?,?,?,?,?,?,?,?)').run(page.id, lease.projectId, lease.jobId, scopeId,
      query.callId, bounded(value, LIMIT.pageBytes + 2048), hash(value), this.host.now()); return page;
  }
  delivery(lease: Lease, requestId: string, wire: BookReviewActualWire): void {
    transaction(this.db);
    const request = this.db.prepare('SELECT * FROM model_requests WHERE id=? AND project_id=? AND job_id=?').get(requestId, lease.projectId, lease.jobId);
    const channel = this.db.prepare('SELECT binding,closed_at FROM capacity_output_channels WHERE request_id=?').get(requestId);
    need(request && channel && channel.closed_at === null && request.owner_token === lease.token && request.owner_fence === lease.fence, 'STRUCTURE_WRITING_OWNER');
    const binding = parse<{structureScopeId?: string;contextHash: string}>(channel.binding); if (!binding.structureScopeId) return;
    const scope = load(this.db, lease.projectId, binding.structureScopeId); this.owner(lease, scope, false);
    need(binding.contextHash === scope.contextHash);
    const proof = wireProof(scope, wire, reads(this.db, scope, this.host));
    const value: StructureWritingDelivery = { version: 'structure-writing-delivery-v1', scopeId: scope.id, requestId, wire: structuredClone(wire), ...proof };
    const prior = this.db.prepare('SELECT hash FROM structure_writing_deliveries WHERE request_id=?').get(requestId);
    if (prior) { need(prior.hash === hash(value)); return; }
    this.db.prepare('INSERT INTO structure_writing_deliveries VALUES (?,?,?,?,?,?,?)').run(requestId, lease.projectId, lease.jobId, scope.id,
      bounded(value, LIMIT.wireBytes + 65536), hash(value), this.host.now());
  }
  /** An exact successful paid draft; caller still validates current basis and saves/adopts in the same transaction. */
  received(projectId: string, requestId: string, historical = false): { scope: StructureWritingScope; text: string } {
    transaction(this.db);
    const row = this.db.prepare('SELECT * FROM structure_writing_deliveries WHERE project_id=? AND request_id=?').get(projectId, requestId); need(row, 'STRUCTURE_WRITING_RECOVERY_UNAVAILABLE');
    need(natural(row.created_at) && Buffer.byteLength(String(row.payload)) <= LIMIT.wireBytes + 65536);
    const scope = load(this.db, projectId, String(row.scope_id)); this.host.validate(scope, false);
    const available = reads(this.db, scope, this.host);
    const value = parse<StructureWritingDelivery>(row.payload), proof = wireProof(scope, value.wire, available);
    need(value.requestId === requestId && value.scopeId === scope.id && row.hash === hash(value) && hash(proof) === hash({contextSeen:value.contextSeen, readIds:value.readIds})
      && proof.contextSeen && scope.operation === 'draft');
    for (const source of scope.revision.output.sources) {
      let at = source.start;
      for (const page of available.filter(item => proof.readIds.includes(item.page.id) && item.page.revisionId === source.revisionId)
        .map(item => item.page).sort((a,b) => a.start-b.start)) {
        if (page.start > at) break; at = Math.max(at, page.end);
      }
      need(at >= source.end, 'STRUCTURE_SOURCE_NOT_DELIVERED');
    }
    const request = this.db.prepare('SELECT outcome,finished_at FROM model_requests WHERE id=? AND project_id=? AND job_id=?').get(requestId, projectId, scope.jobId);
    const raw = this.db.prepare('SELECT binding,payload FROM received_model_submissions WHERE request_id=? AND project_id=? AND job_id=?').get(requestId, projectId, scope.jobId);
    const bill = this.db.prepare('SELECT outcome,finished_at FROM billing_requests WHERE request_id=? AND project_id=?').get(requestId, projectId);
    need(request?.outcome !== null && request?.outcome !== undefined && request.finished_at !== null
      && parse<{status:string}>(request.outcome).status === 'succeeded' && raw
      && bill?.outcome !== null && bill?.outcome !== undefined && bill.finished_at !== null && hash(parse(bill.outcome)) === hash(parse(request.outcome)), 'STRUCTURE_WRITING_RECOVERY_UNAVAILABLE');
    if (!historical) {
      const output = this.db.prepare('SELECT closed_at FROM capacity_output_channels WHERE request_id=?').get(requestId);
      const accounting = this.db.prepare('SELECT closed_at FROM capacity_model_channels WHERE request_id=?').get(requestId);
      need(output?.closed_at !== null && output?.closed_at !== undefined && accounting?.closed_at !== null && accounting?.closed_at !== undefined,
        'STRUCTURE_WRITING_RECOVERY_UNAVAILABLE');
    }
    const binding = parse<{structureScopeId?: string;contextHash:string;operation:string}>(raw.binding), calls = parse<{toolName:string;payload:unknown}[]>(raw.payload);
    need(binding.structureScopeId === scope.id && binding.contextHash === scope.contextHash && binding.operation === 'draft'
      && calls.length === 1 && calls[0]!.toolName === 'submit_text' && object(calls[0]!.payload)
      && typeof calls[0]!.payload.text === 'string');
    return { scope, text: calls[0]!.payload.text };
  }
  adopted(projectId: string, requestId: string, candidateId: string): void {
    const { scope, text } = this.received(projectId, requestId);
    const row = this.db.prepare('SELECT payload FROM candidates WHERE project_id=? AND id=? AND job_id=?').get(projectId, candidateId, scope.jobId); need(row);
    const candidate = parse<{text:string;chapter:number}>(row.payload); need(candidate.chapter === scope.chapter && candidate.text === text);
    const prior = this.db.prepare('SELECT candidate_id FROM structure_writing_adoptions WHERE request_id=?').get(requestId);
    if (prior) { need(prior.candidate_id === candidateId); return; }
    this.db.prepare('INSERT INTO structure_writing_adoptions VALUES (?,?,?,?,?,?)').run(requestId, projectId, scope.jobId, scope.id, candidateId, this.host.now());
  }
}

export function validateStructureWritingArchive(db: DatabaseSync, projectId: string, host: StructureWritingHost): void {
  transaction(db); const persistence = new StructureWritingPersistence(db, host);
  for (const row of db.prepare('SELECT id FROM structure_writing_scopes WHERE project_id=?').iterate(projectId)) {
    const scope = persistence.get(projectId, String(row.id)); reads(db, scope, host);
  }
  for (const row of db.prepare('SELECT * FROM structure_writing_deliveries WHERE project_id=?').iterate(projectId)) {
    need(natural(row.created_at) && Buffer.byteLength(String(row.payload)) <= LIMIT.wireBytes + 65536);
    const scope = persistence.get(projectId, String(row.scope_id)), value = parse<StructureWritingDelivery>(row.payload);
    const request = db.prepare('SELECT chapter,created_at FROM model_requests WHERE id=? AND project_id=? AND job_id=?').get(row.request_id!, projectId, scope.jobId);
    need(request && request.chapter === scope.chapter && natural(request.created_at) && Number(request.created_at) <= Number(row.created_at));
    const proof = wireProof(scope, value.wire, reads(db, scope, host));
    need(value.version === 'structure-writing-delivery-v1' && value.requestId === row.request_id && value.scopeId === scope.id
      && row.job_id === scope.jobId && row.hash === hash(value) && hash(proof) === hash({contextSeen:value.contextSeen,readIds:value.readIds}));
  }
  for (const row of db.prepare('SELECT * FROM structure_writing_adoptions WHERE project_id=?').iterate(projectId)) {
    need(natural(row.created_at));
    const { scope, text } = persistence.received(projectId, String(row.request_id), true);
    const candidate = db.prepare('SELECT payload FROM candidates WHERE id=? AND project_id=? AND job_id=?').get(row.candidate_id!, projectId, scope.jobId); need(candidate);
    const value = parse<{text:string;chapter:number}>(candidate.payload);
    need(row.scope_id === scope.id && row.job_id === scope.jobId && value.text === text && value.chapter === scope.chapter);
  }
}
