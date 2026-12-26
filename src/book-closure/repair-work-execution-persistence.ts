import type { DatabaseSync } from 'node:sqlite';
import { DomainError, hashText } from '../core/domain.js';
import type { Lease } from '../core/types.js';
import type { ModelRequest, ModelRequestMetadata } from '../core/model-usage.js';
import { validateModelMetadata } from '../core/model-usage.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { BillingPersistence } from '../billing/persistence.js';
import { buildBookRepairWorkPacket, bookRepairWorkPacketImage, validateBookRepairWorkWire, validateBookRepairWorkRawOutput } from '../agent/book-repair-work-wire.js';
import type { BookSourceReviewImageDelivery } from './source-review-types.js';
import { validateBookRepairWorkInput, validateBookRepairWorkSubmission } from './repair-work-domain.js';
import type { BookRepairWorkInput, BookRepairWorkSubmission } from './repair-work-types.js';
import type { BookRepairWorkActualWire, BookRepairWorkRawOutput, BookRepairWorkWirePacket } from './repair-work-transport-types.js';

const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
function need(value: unknown, code = 'BOOK_REPAIR_WORK_REQUEST_INVALID'): asserts value {
  if (!value) throw new DomainError(code, 'Repair work needs its original writing request, exact delivered page and settled terminal response.');
}
export interface BookRepairWorkRequestBinding {
  version: 'book-repair-work-request-v1'; projectId: string; jobId: string; requestId: string;
  scopeId: string; scopeHash: string; input: BookRepairWorkInput; packet: BookRepairWorkWirePacket;
  inputHash: string; metadata: ModelRequestMetadata; ownerFence: number; restorationGeneration: number; claimOrdinal: number;
}
export interface BookRepairWorkDelivery {
  requestId: string; projectId: string; jobId: string; bindingHash: string; packetHash: string;
  requestHash: string; protocol: BookRepairWorkActualWire['protocol']; role: 'user'; occurrences: 1; createdAt: number;
  visual?: BookSourceReviewImageDelivery;
}
export interface BookRepairWorkRecoverableResult {
  requestId: string; submission: BookRepairWorkSubmission;
}
export interface BookRepairWorkExecutionHost {
  now(): number; generation(projectId: string): number; assertLease(lease: Lease): unknown;
  input(lease: Lease, scopeId: string): BookRepairWorkInput;
  beginModel(lease: Lease, metadata: ModelRequestMetadata, binding: (id: string) => BookRepairWorkRequestBinding): ModelRequest;
  reserved(requestId: string): void; changed(requestId: string): void; closed(requestId: string): void;
}

/** The immutable request contract is separately portable from its execution-local
 * lease. Importing it cannot recreate authority to send, receive or adopt work. */
export function validateBookRepairWorkRetainedBinding(db: DatabaseSync, projectId: string, requestId: string,
  binding: BookRepairWorkRequestBinding): void {
  need(binding && Object.keys(binding).sort().join(',') === ['version','projectId','jobId','requestId','scopeId','scopeHash','input','packet','inputHash','metadata','ownerFence','restorationGeneration','claimOrdinal'].sort().join(','));
  need(binding.version === 'book-repair-work-request-v1' && binding.projectId === projectId && binding.requestId === requestId);
  validateBookRepairWorkInput(binding.input); validateModelMetadata(binding.metadata);
  const scope = binding.input.scope;
  need(scope.projectId === projectId && scope.jobId === binding.jobId && binding.scopeId === binding.input.scopeId
    && binding.scopeHash === binding.input.scopeHash && same(binding.packet, buildBookRepairWorkPacket(binding.input))
    && binding.inputHash === hashText(binding.packet.text) && integer(binding.ownerFence) && binding.ownerFence > 0
    && integer(binding.restorationGeneration) && integer(binding.claimOrdinal) && binding.claimOrdinal > 0);
  const b = new BillingPersistence(db).get(requestId).snapshot;
  const retry = scope.version === 'book-repair-work-scope-v2';
  need((retry ? b.version === 'billing-request-v8' && same(b.repair.retry, scope.retry) : b.version === 'billing-request-v7')
    && (b.version === 'billing-request-v7' || b.version === 'billing-request-v8') && b.projectId === projectId && b.jobId === binding.jobId && b.id === requestId
    && b.chapter === scope.chapter && b.candidateId === (scope.stage === 'verify' ? scope.currentCandidateId : scope.sourceCandidateId)
    && b.phase === (scope.stage === 'verify' ? 'check' : scope.sourceCandidateId ? 'revise' : 'draft')
    && b.connectionId === binding.metadata.connectionId && b.modelId === binding.metadata.modelId && b.protocol === binding.metadata.protocol
    && (!binding.metadata.billing || same(b.billing, binding.metadata.billing)) && b.repair.stage === scope.stage
    && b.repair.scopeId === binding.scopeId && b.repair.scopeHash === binding.scopeHash && b.repair.bindingHash === hash(binding));
}
export function validateBookRepairWorkExecutionBinding(db: DatabaseSync, projectId: string, requestId: string,
  binding: BookRepairWorkRequestBinding): void {
  validateBookRepairWorkRetainedBinding(db, projectId, requestId, binding);
  const scope = binding.input.scope;
  const request = db.prepare('SELECT * FROM model_requests WHERE id=? AND project_id=? AND job_id=?').get(requestId, projectId, binding.jobId);
  need(request && integer(request.created_at) && request.chapter === scope.chapter && same(parse(request.metadata), binding.metadata));
  need(request.candidate_id === (scope.stage === 'verify' ? scope.currentCandidateId : scope.sourceCandidateId)
    && request.phase === (scope.stage === 'verify' ? 'check' : scope.sourceCandidateId ? 'revise' : 'draft'));
  // Events have global storage sequences that may change on import. The job's
  // ordered claim ordinal and fence are the portable historical identity.
  const claim = db.prepare("SELECT data,type FROM events WHERE project_id=? AND job_id=? AND type IN ('job.claimed','job.recovered') ORDER BY sequence LIMIT 1 OFFSET ?").get(projectId, binding.jobId, binding.claimOrdinal - 1);
  need(claim && ['job.claimed','job.recovered'].includes(String(claim.type)) && same(parse(claim.data), { fence: binding.ownerFence }));
  const row = db.prepare('SELECT * FROM book_repair_work_requests WHERE id=? AND project_id=?').get(requestId, projectId);
  need(row && row.job_id === binding.jobId && row.created_at === request.created_at && same(parse(row.binding), binding));
  need(new BillingPersistence(db).get(requestId).snapshot.createdAt === request.created_at);
}

/** Called by both live adoption and portable semantic replay. No local lease is
 * required for historical proof; live adoption checks the current fence too. */
export function admitBookRepairWorkResult(db: DatabaseSync, projectId: string, jobId: string, input: BookRepairWorkInput,
  requestId: string, submission: BookRepairWorkSubmission): { ownerFence: number; restorationGeneration: number } {
  validateBookRepairWorkSubmission(submission, input);
  const request = db.prepare('SELECT * FROM book_repair_work_requests WHERE id=? AND project_id=? AND job_id=?').get(requestId, projectId, jobId); need(request);
  const binding = parse<BookRepairWorkRequestBinding>(request.binding); validateBookRepairWorkExecutionBinding(db, projectId, requestId, binding);
  need(same(binding.input, input));
  const model = db.prepare('SELECT outcome,finished_at FROM model_requests WHERE id=?').get(requestId)!;
  const bill = new BillingPersistence(db).get(requestId);
  need(model.outcome !== null && parse<{status:string}>(model.outcome).status === 'succeeded' && bill.status === 'succeeded'
    && same(bill.outcome, parse(model.outcome)) && integer(model.finished_at) && model.finished_at >= Number(request.created_at), 'BOOK_REPAIR_WORK_REQUEST_UNSETTLED');
  const rawRow = db.prepare('SELECT * FROM book_repair_work_received_outputs WHERE request_id=? AND project_id=?').get(requestId, projectId);
  const deliveryRow = db.prepare('SELECT * FROM book_repair_work_deliveries WHERE request_id=? AND project_id=? AND job_id=?').get(requestId, projectId, jobId);
  need(rawRow && deliveryRow, 'BOOK_REPAIR_WORK_RECEIPT_REQUIRED');
  const raw = parse<BookRepairWorkRawOutput>(rawRow.payload), delivery = parse<BookRepairWorkDelivery>(deliveryRow.payload);
  validateBookRepairWorkRawOutput(raw);
  const rawText = JSON.stringify(raw);
  need(rawRow.id === requestId && same(parse(rawRow.binding), binding) && rawRow.payload_hash === hash(raw)
    && rawRow.code_points === [...rawText].length && rawRow.bytes === Buffer.byteLength(rawText)
    && integer(rawRow.created_at) && rawRow.created_at >= Number(request.created_at));
  const image = bookRepairWorkPacketImage(binding.packet);
  need(image ? same(delivery.visual, { version: 'book-source-image-delivery-v1', image })
    : !Object.hasOwn(delivery, 'visual'), 'BOOK_REPAIR_WORK_RECEIPT_REQUIRED');
  need(Object.keys(delivery).length === (image ? 11 : 10) && delivery.requestId === requestId && delivery.projectId === projectId && delivery.jobId === jobId
    && delivery.bindingHash === hash(binding) && delivery.packetHash === binding.inputHash && delivery.role === 'user' && delivery.occurrences === 1
    && /^[a-f0-9]{64}$/u.test(delivery.requestHash) && ['openai-completions','openai-responses'].includes(delivery.protocol)
    && deliveryRow.hash === hash(delivery) && deliveryRow.created_at === delivery.createdAt && integer(delivery.createdAt)
    && delivery.createdAt >= Number(request.created_at) && raw.protocol === delivery.protocol
    && (binding.metadata.protocol === 'copilot-sdk' || binding.metadata.protocol === delivery.protocol));
  need(raw.toolCalls.length === 1 && raw.toolCalls[0]!.name === 'submit_book_repair_work'
    && same(JSON.parse(raw.toolCalls[0]!.arguments), submission), 'BOOK_REPAIR_WORK_RECEIPT_REQUIRED');
  return { ownerFence: binding.ownerFence, restorationGeneration: binding.restorationGeneration };
}

/** Local, closed execution evidence only. This grants neither a lease nor a
 * portable adoption right. Live recovery separately rebuilds the exact pending
 * scope under its current owner; capacity uses the same evidence for its slot. */
export function readBookRepairWorkRecovery(db: DatabaseSync, projectId: string, jobId: string, input: BookRepairWorkInput,
  requestId: string, generation: number): BookRepairWorkRecoverableResult | null {
  const row = db.prepare('SELECT * FROM book_repair_work_requests WHERE id=? AND project_id=? AND job_id=?').get(requestId, projectId, jobId);
  if (!row || db.prepare('SELECT 1 FROM book_repair_work_results WHERE scope_id=?').get(input.scopeId)) return null;
  try {
    const binding = parse<BookRepairWorkRequestBinding>(row.binding);
    if (binding.restorationGeneration !== generation || !same(binding.input, input)) return null;
    const owner = db.prepare('SELECT * FROM book_repair_work_request_authorities WHERE request_id=?').get(requestId);
    if (!owner || owner.project_id !== projectId || owner.job_id !== jobId || !integer(owner.closed_at)
      || owner.created_at !== row.created_at || !same(parse(owner.binding), binding)) return null;
    const accounting = db.prepare('SELECT project_id,closed_at FROM capacity_model_channels WHERE request_id=?').get(requestId);
    const output = db.prepare('SELECT project_id,closed_at FROM capacity_book_repair_work_channels WHERE request_id=?').get(requestId);
    if (!accounting || accounting.project_id !== projectId || !integer(accounting.closed_at)
      || !output || output.project_id !== projectId || !integer(output.closed_at)) return null;
    const scope = db.prepare('SELECT payload,hash FROM book_repair_work_scopes WHERE id=? AND project_id=? AND job_id=?').get(input.scopeId, projectId, jobId);
    if (!scope || scope.hash !== input.scopeHash || !same(parse(scope.payload), input.scope)) return null;
    const rawRow = db.prepare('SELECT payload FROM book_repair_work_received_outputs WHERE request_id=? AND project_id=?').get(requestId, projectId);
    if (!rawRow) return null;
    const raw = parse<BookRepairWorkRawOutput>(rawRow.payload); validateBookRepairWorkRawOutput(raw);
    if (raw.toolCalls.length !== 1 || raw.toolCalls[0]!.name !== 'submit_book_repair_work') return null;
    const submission = JSON.parse(raw.toolCalls[0]!.arguments) as BookRepairWorkSubmission;
    // Includes the original claim ordinal/fence, immutable billing commitment,
    // exact wire delivery and raw arguments. The historical fence is unchanged.
    admitBookRepairWorkResult(db, projectId, jobId, input, requestId, submission);
    return { requestId, submission };
  } catch (error) {
    if (error instanceof DomainError || error instanceof SyntaxError) return null;
    throw error;
  }
}

export function assertBookRepairWorkRecoveryClaim(db: DatabaseSync, lease: Lease): void {
  const claim = db.prepare("SELECT data FROM events WHERE project_id=? AND job_id=? AND type IN ('job.claimed','job.recovered') ORDER BY sequence DESC LIMIT 1")
    .get(lease.projectId, lease.jobId);
  need(claim && same(parse(claim.data), { fence: lease.fence }), 'BOOK_REPAIR_WORK_LEASE_LOST');
}

export class BookRepairWorkExecutionPersistence {
  constructor(private readonly db: DatabaseSync, private readonly host: BookRepairWorkExecutionHost) {}
  private write(): void { need(this.db.isTransaction, 'BOOK_REPAIR_WORK_TRANSACTION_REQUIRED'); }
  hasAuthority(requestId: string): boolean { return !!this.db.prepare('SELECT 1 FROM book_repair_work_request_authorities WHERE request_id=?').get(requestId); }
  accountingOwner(lease: Lease, requestId: string, allowClosed = false): BookRepairWorkRequestBinding { return this.owner(lease, requestId, allowClosed); }
  private pendingRecovery(input: BookRepairWorkInput, generation: number): BookRepairWorkRecoverableResult | null {
    const paid: BookRepairWorkRecoverableResult[] = []; let succeeded = false;
    // The independent ledger also finds paid responses displaced by restore.
    // Missing local authority must stop recovery, never silently buy them again.
    for (const row of this.db.prepare(`SELECT request_id FROM billing_requests WHERE project_id=?
      AND json_extract(snapshot,'$.jobId')=? AND json_extract(snapshot,'$.repair.scopeId')=? ORDER BY created_at,request_id`)
      .iterate(input.scope.projectId, input.scope.jobId, input.scopeId)) {
      const bill = new BillingPersistence(this.db).get(String(row.request_id));
      need(bill.status !== 'pending', 'BOOK_REPAIR_WORK_REQUEST_UNSETTLED');
      if (bill.status !== 'succeeded') continue;
      succeeded = true;
      const recovered = readBookRepairWorkRecovery(this.db, input.scope.projectId, input.scope.jobId, input, bill.id, generation);
      if (recovered) paid.push(recovered);
    }
    need(!succeeded || paid.length === 1, 'BOOK_REPAIR_WORK_RECOVERY_UNAVAILABLE');
    return paid[0] ?? null;
  }
  recoverable(lease: Lease, scopeId: string): BookRepairWorkRecoverableResult | null {
    this.host.assertLease(lease); const input = this.host.input(lease, scopeId);
    assertBookRepairWorkRecoveryClaim(this.db, lease);
    const result = this.pendingRecovery(input, this.host.generation(lease.projectId)); this.host.assertLease(lease); return result;
  }
  begin(lease: Lease, input: { scopeId: string; metadata: ModelRequestMetadata }): { id: string } {
    this.write(); this.host.assertLease(lease); const fixed = this.host.input(lease, input.scopeId);
    need(fixed.scope.projectId === lease.projectId && fixed.scope.jobId === lease.jobId);
    need(!this.db.prepare('SELECT 1 FROM book_repair_work_results WHERE scope_id=?').get(input.scopeId), 'BOOK_REPAIR_WORK_ALREADY_ADOPTED');
    const generation = this.host.generation(lease.projectId);
    need(!this.pendingRecovery(fixed, generation), 'BOOK_REPAIR_WORK_ADOPTION_REQUIRED');
    need(!this.db.prepare("SELECT 1 FROM book_repair_work_request_authorities WHERE job_id=? AND closed_at IS NULL AND json_extract(binding,'$.ownerFence')=? AND json_extract(binding,'$.restorationGeneration')=?").get(lease.jobId, lease.fence, generation), 'BOOK_REPAIR_WORK_REQUEST_BUSY');
    const claim = this.db.prepare("SELECT sequence,data FROM events WHERE project_id=? AND job_id=? AND type IN ('job.claimed','job.recovered') ORDER BY sequence DESC LIMIT 1").get(lease.projectId, lease.jobId);
    need(claim && same(parse(claim.data), { fence: lease.fence }));
    const packet = buildBookRepairWorkPacket(fixed);
    const claimOrdinal = Number(this.db.prepare("SELECT COUNT(*) n FROM events WHERE project_id=? AND job_id=? AND type IN ('job.claimed','job.recovered')").get(lease.projectId, lease.jobId)!.n);
    const make = (requestId: string): BookRepairWorkRequestBinding => ({ version: 'book-repair-work-request-v1', projectId: lease.projectId, jobId: lease.jobId,
      requestId, scopeId: fixed.scopeId, scopeHash: fixed.scopeHash, input: fixed, packet, inputHash: hashText(packet.text),
      metadata: structuredClone(input.metadata), ownerFence: lease.fence, restorationGeneration: generation, claimOrdinal });
    const request = this.host.beginModel(lease, input.metadata, make), binding = make(request.id);
    this.db.prepare('INSERT INTO book_repair_work_requests VALUES(?,?,?,?,?)').run(request.id, lease.projectId, lease.jobId, JSON.stringify(binding), request.createdAt);
    this.db.prepare('INSERT INTO book_repair_work_request_authorities VALUES(?,?,?,?,?,?,NULL)').run(request.id, lease.projectId, lease.jobId, hashText(lease.token), JSON.stringify(binding), request.createdAt);
    validateBookRepairWorkExecutionBinding(this.db, lease.projectId, request.id, binding); this.host.reserved(request.id); return { id: request.id };
  }
  private owner(lease: Lease, requestId: string, allowClosed = false): BookRepairWorkRequestBinding {
    const row = this.db.prepare('SELECT * FROM book_repair_work_request_authorities WHERE request_id=?').get(requestId);
    need(row && row.project_id === lease.projectId && row.job_id === lease.jobId && row.token_hash === hashText(lease.token)
      && (allowClosed || row.closed_at === null), 'BOOK_REPAIR_WORK_REQUEST_OWNER');
    const binding = parse<BookRepairWorkRequestBinding>(row.binding); need(binding.ownerFence === lease.fence); return binding;
  }
  delivery(lease: Lease, requestId: string, wire: BookRepairWorkActualWire): void {
    this.write(); const binding = this.owner(lease, requestId); this.host.assertLease(lease);
    need(binding.restorationGeneration === this.host.generation(lease.projectId));
    const proof = validateBookRepairWorkWire(wire, binding.packet);
    need(binding.metadata.protocol === 'copilot-sdk' || binding.metadata.protocol === wire.protocol);
    const value: BookRepairWorkDelivery = { ...proof, requestId, projectId: lease.projectId, jobId: lease.jobId,
      bindingHash: hash(binding), protocol: wire.protocol, createdAt: this.host.now() };
    const old = this.db.prepare('SELECT payload FROM book_repair_work_deliveries WHERE request_id=?').get(requestId);
    if (old) { need(same({ ...parse<BookRepairWorkDelivery>(old.payload), createdAt: 0 }, { ...value, createdAt: 0 })); return; }
    this.db.prepare('INSERT INTO book_repair_work_deliveries VALUES(?,?,?,?,?,?)').run(requestId, lease.projectId, lease.jobId, JSON.stringify(value), hash(value), value.createdAt);
    this.host.changed(requestId);
  }
  received(lease: Lease, requestId: string, raw: BookRepairWorkRawOutput): void {
    this.write(); const binding = this.owner(lease, requestId); validateBookRepairWorkRawOutput(raw);
    need(binding.metadata.protocol === 'copilot-sdk' || binding.metadata.protocol === raw.protocol);
    const old = this.db.prepare('SELECT payload_hash,binding FROM book_repair_work_received_outputs WHERE request_id=?').get(requestId);
    if (old) { need(old.payload_hash === hash(raw) && same(parse(old.binding), binding), 'BOOK_REPAIR_WORK_OUTPUT_CONFLICT'); return; }
    const payload = JSON.stringify(raw);
    this.db.prepare('INSERT INTO book_repair_work_received_outputs VALUES(?,?,?,?,?,?,?,?,?)').run(requestId, lease.projectId, requestId,
      JSON.stringify(binding), payload, hash(raw), [...payload].length, Buffer.byteLength(payload), this.host.now());
    this.host.changed(requestId);
  }
  close(lease: Lease, requestId: string): void {
    this.write(); this.owner(lease, requestId, true);
    const bill = new BillingPersistence(this.db).get(requestId); need(bill.status !== 'pending', 'BOOK_REPAIR_WORK_REQUEST_UNSETTLED');
    need(bill.status !== 'succeeded' || this.db.prepare('SELECT 1 FROM book_repair_work_received_outputs WHERE request_id=?').get(requestId), 'BOOK_REPAIR_WORK_RECEIPT_REQUIRED');
    this.db.prepare('UPDATE book_repair_work_request_authorities SET closed_at=COALESCE(closed_at,?) WHERE request_id=?').run(this.host.now(), requestId);
    this.host.closed(requestId);
  }
}
