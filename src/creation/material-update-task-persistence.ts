import type { DatabaseSync } from 'node:sqlite';
import { ScopedRequestAccounting } from './scoped-request-accounting.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DomainError, hashText } from '../core/validation.js';
import { normalizeModelOutcome, validateModelBudget, validateModelMetadata } from '../core/model-usage.js';
import type { ModelRequestMetadata, ModelRequestOutcome } from '../core/model-usage.js';
import type { BillingObservationInput } from '../billing/types.js';
import type { BookReviewRawOutput } from '../book-closure/transport-types.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { createCreationMaterialUpdateBillingSnapshot } from './material-update-billing.js';
import { buildMaterialUpdatePacket, compileMaterialUpdateControl, compileMaterialUpdateScope, materialUpdateBounded,
  materialUpdatePacketScope, materialUpdatePreviousHash, materialUpdateResult, materialUpdateWorkHash,
  validateMaterialUpdatePacket, validateMaterialUpdateRawOutput } from './material-update-task-domain.js';
import { MATERIAL_UPDATE_TASK_LIMITS as LIMIT } from './material-update-task-types.js';
import type { CreateMaterialUpdateTask, MaterialUpdateAdoptedWork, MaterialUpdateControl, MaterialUpdateDelivery,
  MaterialUpdateDeliveryProof, MaterialUpdateExpectation, MaterialUpdateLease, MaterialUpdatePage, MaterialUpdatePageQuery,
  MaterialUpdatePolicy, MaterialUpdateProgress, MaterialUpdateReceivedOutput, MaterialUpdateRecoverableResult, MaterialUpdateRequest, MaterialUpdateRequestBinding,
  MaterialUpdateRequestTicket, MaterialUpdateResult, MaterialUpdateScope, MaterialUpdateTask, MaterialUpdateTaskHost,
  MaterialUpdateTaskStatus, MaterialUpdateWork } from './material-update-task-types.js';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
const json = JSON.stringify;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
const digest = (value: string) => createHash('sha256').update(value).digest();
function need(value: unknown, code = 'MATERIAL_UPDATE_CORRUPT'): asserts value {
  if (!value) throw new DomainError(code, 'Material update does not match its fixed input, complete work, request proof, or execution owner.');
}
function integer(value: unknown, minimum = 0): value is number { return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum; }
function identifier(value: unknown): value is string { return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\s\u0000-\u001f\u007f\ud800-\udfff]/u.test(value); }
function exact(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  need(value !== null && typeof value === 'object' && !Array.isArray(value));
  need(required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key)));
}
function page(query: MaterialUpdatePageQuery = {}) {
  exact(query, [], ['offset', 'limit']); const offset = query.offset ?? 0, limit = query.limit ?? 20;
  need(integer(offset) && integer(limit, 1) && limit <= 100, 'INVALID_INPUT'); return { offset, limit };
}
function requestHash(input: CreateMaterialUpdateTask): string {
  return hash({ version: 'material-update-task-request-v1', input: input.input,
    policy: { version: 'material-update-policy-v1', budget: input.budget }, connectionId: input.connectionId });
}
function withoutDeliveryTime(value: MaterialUpdateDelivery): MaterialUpdateDeliveryProof {
  const { createdAt: _createdAt, ...proof } = value; return proof;
}

/** The caller owns the single SQLite transaction and capacity admission. The
 * host domain callbacks cannot grant authority without the proofs below. */
export class MaterialUpdateTaskPersistence {
  constructor(readonly db: DatabaseSync, readonly host: MaterialUpdateTaskHost) {}
  private write(): void { need(this.db.isTransaction, 'MATERIAL_UPDATE_TRANSACTION_REQUIRED'); }
  private taskRow(projectId: string, taskId: string): Row {
    const row = this.db.prepare('SELECT * FROM material_update_tasks WHERE project_id=? AND id=?').get(projectId, taskId);
    need(row, 'MATERIAL_UPDATE_NOT_FOUND'); return row;
  }
  get(projectId: string, taskId: string): MaterialUpdateTask {
    const row = this.taskRow(projectId, taskId), input = parse<MaterialUpdateTask['input']>(row.input), policy = parse<MaterialUpdatePolicy>(row.policy);
    this.host.validateInput(input); exact(policy, ['version', 'budget']); need(policy.version === 'material-update-policy-v1'); validateModelBudget(policy.budget);
    need(input.changeSet.basis.projectId === projectId && input.inputHash === row.input_hash && hash(policy) === row.policy_hash);
    need(identifier(row.connection_id) && identifier(row.initial_connection_id) && identifier(row.request_id));
    need(row.request_hash === requestHash({ requestId: String(row.request_id), input, connectionId: String(row.initial_connection_id), budget: policy.budget }));
    // 'activated' is a reserved type only: no activation transaction or durable
    // activation proof exists yet. A complete candidate cannot authorize it.
    need(['queued', 'running', 'paused', 'blocked', 'stale', 'cancelled', 'ready'].includes(String(row.status))
      && integer(row.fence) && integer(row.generation) && integer(row.created_at) && integer(row.updated_at));
    return { id: String(row.id), projectId, requestId: String(row.request_id), requestHash: String(row.request_hash), input,
      policy, policyHash: String(row.policy_hash), connectionId: String(row.connection_id), initialConnectionId: String(row.initial_connection_id),
      status: row.status as MaterialUpdateTaskStatus, reason: row.reason as string | null, fence: Number(row.fence),
      restorationGeneration: Number(row.generation), current: this.host.inputCurrent(input), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
  }
  find(projectId: string, input: CreateMaterialUpdateTask): MaterialUpdateTask | null {
    need(identifier(input.requestId), 'INVALID_INPUT');
    const row = this.db.prepare('SELECT id,request_hash FROM material_update_tasks WHERE project_id=? AND request_id=?').get(projectId, input.requestId);
    if (!row) return null; need(row.request_hash === requestHash(input), 'MATERIAL_UPDATE_REQUEST_CONFLICT');
    return this.get(projectId, String(row.id));
  }
  byRequestId(projectId: string, requestId: string): MaterialUpdateTask | null {
    need(identifier(requestId), 'INVALID_INPUT');
    const row = this.db.prepare('SELECT id FROM material_update_tasks WHERE project_id=? AND request_id=?').get(projectId, requestId);
    return row ? this.get(projectId, String(row.id)) : null;
  }
  create(projectId: string, input: CreateMaterialUpdateTask): MaterialUpdateTask {
    this.write(); exact(input, ['requestId', 'input', 'connectionId', 'budget']);
    need(identifier(input.requestId) && identifier(input.connectionId), 'INVALID_INPUT'); validateModelBudget(input.budget);
    const old = this.find(projectId, input); if (old) return old;
    this.host.assertAvailable(projectId); this.host.validateInput(input.input);
    need(input.input.changeSet.basis.projectId === projectId && this.host.inputCurrent(input.input), 'MATERIAL_UPDATE_SOURCE_CHANGED');
    need(!this.db.prepare(`SELECT 1 FROM material_update_tasks t WHERE t.project_id=? AND t.status IN ('queued','running','paused','blocked','ready')
      AND NOT EXISTS (SELECT 1 FROM material_application_adoptions a JOIN material_application_publications p
        ON p.application_id=a.application_id AND p.project_id=a.project_id
        WHERE a.project_id=t.project_id AND json_extract(a.payload,'$.parentTaskId')=t.id) LIMIT 1`).get(projectId), 'MATERIAL_UPDATE_BUSY');
    materialUpdateBounded(input.input, LIMIT.inputCodePoints, LIMIT.inputBytes);
    const id = randomUUID(), now = this.host.now(), generation = this.host.generation(projectId), policy: MaterialUpdatePolicy = { version: 'material-update-policy-v1', budget: structuredClone(input.budget) };
    need(integer(now) && integer(generation));
    this.db.prepare(`INSERT INTO material_update_tasks(id,project_id,request_id,request_hash,input,input_hash,policy,policy_hash,connection_id,initial_connection_id,
      status,reason,lease_token,lease_until,fence,generation,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,'queued',NULL,NULL,NULL,0,?,?,?)`)
      .run(id, projectId, input.requestId, requestHash(input), json(input.input), input.input.inputHash, json(policy), hash(policy), input.connectionId, input.connectionId, generation, now, now);
    return this.get(projectId, id);
  }
  list(projectId: string, query?: MaterialUpdatePageQuery): MaterialUpdatePage<MaterialUpdateTask> {
    const { offset, limit } = page(query), total = Number(this.db.prepare('SELECT COUNT(*) AS n FROM material_update_tasks WHERE project_id=?').get(projectId)!.n);
    const items: MaterialUpdateTask[] = [];
    for (const row of this.db.prepare('SELECT id FROM material_update_tasks WHERE project_id=? ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?').iterate(projectId, limit, offset)) {
      const item = this.get(projectId, String(row.id));
      if (Buffer.byteLength(json({ items: [...items, item], total, nextOffset: offset + items.length + 1 })) > LIMIT.bindingBytes) { need(items.length > 0, 'MATERIAL_UPDATE_PAGE_LIMIT'); break; }
      items.push(item);
    }
    return { items, total, nextOffset: offset + items.length < total ? offset + items.length : null };
  }
  private checkExpectation(task: MaterialUpdateTask, expected: MaterialUpdateExpectation): void {
    exact(expected, ['fence', 'restorationGeneration']);
    need(task.fence === expected.fence && task.restorationGeneration === expected.restorationGeneration
      && this.host.generation(task.projectId) === expected.restorationGeneration, 'MATERIAL_UPDATE_LEASE_LOST');
  }
  claim(projectId: string, taskId: string, leaseMs = 60000, expected?: MaterialUpdateExpectation): MaterialUpdateLease {
    this.write(); this.host.assertAvailable(projectId); const task = this.get(projectId, taskId), row = this.taskRow(projectId, taskId), now = this.host.now();
    if (expected) this.checkExpectation(task, expected);
    need(task.current, 'MATERIAL_UPDATE_SOURCE_CHANGED'); need(task.restorationGeneration === this.host.generation(projectId), 'MATERIAL_UPDATE_RESTORED');
    need(integer(leaseMs, 1000) && leaseMs <= 3600000, 'INVALID_INPUT');
    need(task.status === 'queued' || task.status === 'running' && Number(row.lease_until) <= now, 'MATERIAL_UPDATE_BUSY');
    const token = randomBytes(32).toString('base64url'), fence = task.fence + 1;
    this.db.prepare("UPDATE material_update_tasks SET status='running',reason=NULL,lease_token=?,lease_until=?,fence=?,updated_at=? WHERE id=?")
      .run(token, now + leaseMs, fence, now, taskId);
    return { projectId, taskId, token, fence, restorationGeneration: task.restorationGeneration };
  }
  private lease(value: MaterialUpdateLease, current = true): MaterialUpdateTask {
    exact(value, ['projectId', 'taskId', 'token', 'fence', 'restorationGeneration']);
    const task = this.get(value.projectId, value.taskId), row = this.taskRow(value.projectId, value.taskId);
    this.checkExpectation(task, { fence: value.fence, restorationGeneration: value.restorationGeneration });
    need(task.status === 'running' && row.lease_token === value.token && Number(row.lease_until) > this.host.now(), 'MATERIAL_UPDATE_LEASE_LOST');
    this.host.assertAvailable(task.projectId); if (current) need(task.current, 'MATERIAL_UPDATE_SOURCE_CHANGED'); return task;
  }
  heartbeat(lease: MaterialUpdateLease, leaseMs = 60000): void {
    this.write(); this.lease(lease); need(integer(leaseMs, 1000) && leaseMs <= 3600000, 'INVALID_INPUT');
    this.db.prepare('UPDATE material_update_tasks SET lease_until=?,updated_at=? WHERE id=?').run(this.host.now() + leaseMs, this.host.now(), lease.taskId);
  }
  pause(projectId: string, taskId: string, reason = 'user-paused', expected?: MaterialUpdateExpectation): MaterialUpdateTask {
    this.write(); const task = this.get(projectId, taskId); if (expected) this.checkExpectation(task, expected);
    need(typeof reason === 'string' && reason.length > 0 && reason.length <= 200, 'INVALID_INPUT');
    if (['cancelled', 'ready', 'activated'].includes(task.status)) return task;
    this.db.prepare("UPDATE material_update_tasks SET status='paused',reason=?,lease_token=NULL,lease_until=NULL,fence=fence+1,updated_at=? WHERE id=?")
      .run(reason, this.host.now(), taskId); return this.get(projectId, taskId);
  }
  pauseLease(lease: MaterialUpdateLease, reason: string): MaterialUpdateTask {
    this.write(); this.lease(lease, false); return this.pause(lease.projectId, lease.taskId, reason,
      { fence: lease.fence, restorationGeneration: lease.restorationGeneration });
  }
  resume(projectId: string, taskId: string, options: { connectionId?: string; expected?: MaterialUpdateExpectation } = {}): MaterialUpdateTask {
    this.write(); this.host.assertAvailable(projectId); exact(options, [], ['connectionId', 'expected']); const task = this.get(projectId, taskId);
    if (options.expected) this.checkExpectation(task, options.expected);
    need(!['running', 'cancelled', 'activated'].includes(task.status), 'MATERIAL_UPDATE_BUSY'); need(task.current, 'MATERIAL_UPDATE_SOURCE_CHANGED');
    const connectionId = options.connectionId ?? task.connectionId; need(identifier(connectionId), 'INVALID_INPUT');
    if (task.status === 'ready') return task;
    this.history(projectId, taskId);
    this.db.prepare("UPDATE material_update_tasks SET status='queued',reason=NULL,connection_id=?,lease_token=NULL,lease_until=NULL,fence=fence+1,generation=?,updated_at=? WHERE id=?")
      .run(connectionId, this.host.generation(projectId), this.host.now(), taskId); return this.get(projectId, taskId);
  }
  cancel(projectId: string, taskId: string, expected?: MaterialUpdateExpectation): MaterialUpdateTask {
    this.write(); const task = this.get(projectId, taskId); if (expected) this.checkExpectation(task, expected);
    need(task.status !== 'activated', 'MATERIAL_UPDATE_TERMINAL');
    if (task.status !== 'cancelled') this.db.prepare("UPDATE material_update_tasks SET status='cancelled',reason='user-cancelled',lease_token=NULL,lease_until=NULL,fence=fence+1,updated_at=? WHERE id=?")
      .run(this.host.now(), taskId); return this.get(projectId, taskId);
  }
  private adopted(work: readonly MaterialUpdateWork[]): MaterialUpdateAdoptedWork[] {
    return work.filter(value => value.kind === 'control' || value.result !== null) as MaterialUpdateAdoptedWork[];
  }
  history(projectId: string, taskId: string): MaterialUpdateWork[] {
    const task = this.get(projectId, taskId), prior: MaterialUpdateAdoptedWork[] = [], all: MaterialUpdateWork[] = [], controls = new Set<string>();
    const rows = this.db.prepare('SELECT * FROM material_update_work WHERE project_id=? AND task_id=? ORDER BY ordinal').all(projectId, taskId);
    need(rows.length <= LIMIT.maxWork);
    for (const row of rows) {
      need(row.ordinal === all.length && integer(row.created_at));
      const previous = materialUpdatePreviousHash(task, prior);
      if (row.kind === 'control') {
        const scope = parse<MaterialUpdateControl>(row.payload), expected = compileMaterialUpdateControl(task, all.length, previous, scope.requestId, scope.value);
        need(same(scope, expected) && row.id === scope.id && row.hash === scope.hash && row.result === null && row.result_hash === null && row.request_id === null && !controls.has(scope.requestId));
        controls.add(scope.requestId);
        need(this.host.validateControl, 'MATERIAL_UPDATE_CONTROL_UNSUPPORTED'); this.host.validateControl(task, prior, scope.value);
        const work: MaterialUpdateAdoptedWork = { kind: 'control', scope, result: null, workHash: materialUpdateWorkHash(scope, null), createdAt: Number(row.created_at) };
        need(row.work_hash === work.workHash); prior.push(work); all.push(work); continue;
      }
      need(row.kind === 'model'); const spec = this.host.nextWork(task, prior); need(spec, 'MATERIAL_UPDATE_UNEXPECTED_WORK');
      const scope = parse<MaterialUpdateScope>(row.payload), expected = compileMaterialUpdateScope(task, all.length, previous, spec);
      need(same(scope, expected) && row.id === scope.id && row.hash === scope.hash);
      if (row.result === null) {
        need(row.result_hash === null && row.request_id === null && row.work_hash === null && all.length === rows.length - 1);
        all.push({ kind: 'model', scope, result: null, workHash: null, createdAt: Number(row.created_at) }); continue;
      }
      const result = parse<MaterialUpdateResult>(row.result);
      need(row.request_id === result.requestId && row.result_hash === result.hash && same(result, materialUpdateResult(scope, result.requestId, result.submission, result.createdAt)));
      this.admission(task, scope, result.requestId, result.submission);
      const normalized = this.host.validateSubmission(task, scope, result.submission, prior); need(same(normalized, result.submission));
      const work: MaterialUpdateAdoptedWork = { kind: 'model', scope, result, workHash: materialUpdateWorkHash(scope, result), createdAt: Number(row.created_at) };
      need(row.work_hash === work.workHash); prior.push(work); all.push(work);
    }
    // Do not compile a not-yet-created successor while replaying paid history.
    return all;
  }
  prepare(lease: MaterialUpdateLease): MaterialUpdateScope | null {
    this.write(); const task = this.lease(lease), history = this.history(task.projectId, task.id), last = history.at(-1);
    if (last?.kind === 'model' && !last.result) return last.scope;
    const prior = this.adopted(history), candidate = this.host.candidate(task, prior);
    if (candidate) {
      this.db.prepare("UPDATE material_update_tasks SET status='ready',reason=NULL,lease_token=NULL,lease_until=NULL,fence=fence+1,updated_at=? WHERE id=?").run(this.host.now(), task.id);
      return null;
    }
    const spec = this.host.nextWork(task, prior); if (!spec) return null;
    const scope = compileMaterialUpdateScope(task, history.length, materialUpdatePreviousHash(task, prior), spec);
    // Serialize the actual wrapper before creating this scope, not at adoption of its predecessor.
    buildMaterialUpdatePacket(scope);
    this.db.prepare(`INSERT INTO material_update_work(id,project_id,task_id,ordinal,kind,payload,hash,result,result_hash,request_id,work_hash,created_at)
      VALUES(?,?,?,?,'model',?,?,NULL,NULL,NULL,NULL,?)`).run(scope.id, task.projectId, task.id, scope.ordinal, json(scope), scope.hash, this.host.now());
    return scope;
  }
  input(lease: MaterialUpdateLease, scopeId: string): MaterialUpdateScope {
    const task = this.lease(lease), work = this.history(task.projectId, task.id).find(value => value.scope.id === scopeId);
    need(work?.kind === 'model', 'MATERIAL_UPDATE_SCOPE_NOT_FOUND'); return work.scope;
  }
  resolveConflict(projectId: string, taskId: string, input: { requestId: string; expected: MaterialUpdateExpectation; value: unknown }): MaterialUpdateTask {
    this.write(); this.host.assertAvailable(projectId); exact(input, ['requestId', 'expected', 'value']);
    const task = this.get(projectId, taskId); this.checkExpectation(task, input.expected); need(task.current, 'MATERIAL_UPDATE_SOURCE_CHANGED');
    need(task.status === 'paused' || task.status === 'blocked', 'MATERIAL_UPDATE_BUSY');
    const history = this.history(projectId, taskId), prior = this.adopted(history);
    const previous = history.find(value => value.kind === 'control' && value.scope.requestId === input.requestId);
    if (previous) { need(previous.kind === 'control' && same(previous.scope.value, input.value), 'MATERIAL_UPDATE_REQUEST_CONFLICT'); return task; }
    need(history.length === prior.length, 'MATERIAL_UPDATE_PENDING_WORK');
    need(this.host.validateControl, 'MATERIAL_UPDATE_CONTROL_UNSUPPORTED'); this.host.validateControl(task, prior, input.value);
    const scope = compileMaterialUpdateControl(task, history.length, materialUpdatePreviousHash(task, prior), input.requestId, input.value);
    this.db.prepare(`INSERT INTO material_update_work(id,project_id,task_id,ordinal,kind,payload,hash,result,result_hash,request_id,work_hash,created_at)
      VALUES(?,?,?,?,'control',?,?,NULL,NULL,NULL,?,?)`).run(scope.id, projectId, taskId, scope.ordinal, json(scope), scope.hash, materialUpdateWorkHash(scope, null), this.host.now());
    return this.get(projectId, taskId);
  }
  private validateBinding(binding: MaterialUpdateRequestBinding): MaterialUpdateScope {
    exact(binding, ['version', 'projectId', 'taskId', 'requestId', 'scopeId', 'scopeHash', 'inputHash', 'phase', 'toolName',
      'packet', 'packetHash', 'policy', 'policyHash', 'metadata', 'ownerFence', 'restorationGeneration']);
    need(binding.version === 'material-update-request-v1' && identifier(binding.requestId) && integer(binding.ownerFence, 1) && integer(binding.restorationGeneration));
    validateMaterialUpdatePacket(binding.packet); validateModelMetadata(binding.metadata); need(binding.metadata.billing, 'INVALID_MODEL_METADATA');
    exact(binding.policy, ['version', 'budget']); need(binding.policy.version === 'material-update-policy-v1'); validateModelBudget(binding.policy.budget);
    need(binding.policyHash === hash(binding.policy) && binding.packetHash === hashText(binding.packet.text));
    const scope = materialUpdatePacketScope(binding.packet);
    need(scope.projectId === binding.projectId && scope.taskId === binding.taskId && scope.id === binding.scopeId && scope.hash === binding.scopeHash
      && scope.inputHash === binding.inputHash && scope.phase === binding.phase && scope.toolName === binding.toolName);
    need(Buffer.byteLength(json(binding)) <= LIMIT.bindingBytes, 'MATERIAL_UPDATE_INPUT_LIMIT'); return scope;
  }
  beginRequest(lease: MaterialUpdateLease, input: { scopeId: string; metadata: ModelRequestMetadata }) {
    this.write(); exact(input, ['scopeId', 'metadata']); validateModelMetadata(input.metadata); need(input.metadata.billing, 'INVALID_MODEL_METADATA');
    const task = this.lease(lease), history = this.history(task.projectId, task.id), work = history.at(-1);
    need(work?.kind === 'model' && work.scope.id === input.scopeId && !work.result, 'MATERIAL_UPDATE_PENDING_WORK');
    need(task.connectionId === input.metadata.connectionId, 'MATERIAL_UPDATE_CONNECTION_REQUIRED');
    need(!this.db.prepare('SELECT 1 FROM material_update_request_authorities WHERE project_id=? AND task_id=? AND closed_at IS NULL LIMIT 1').get(task.projectId, task.id), 'MATERIAL_UPDATE_REQUEST_BUSY');
    need(!this.recoverable(task, work.scope, this.adopted(history), lease), 'MATERIAL_UPDATE_ADOPTION_REQUIRED');
    need(!this.db.prepare(`SELECT 1 FROM material_update_requests WHERE project_id=? AND task_id=? AND scope_id=?
      AND json_extract(binding,'$.restorationGeneration')<>? LIMIT 1`).get(task.projectId, task.id, work.scope.id, lease.restorationGeneration),
    'MATERIAL_UPDATE_PREVIOUS_REQUEST_UNRESOLVED');
    // Independent bills survive rollback. Missing execution rows cannot silently become another first purchase.
    need(!this.db.prepare(`SELECT 1 FROM billing_requests b WHERE b.project_id=? AND json_extract(b.snapshot,'$.subject.kind')='creation-update'
      AND json_extract(b.snapshot,'$.subject.taskId')=? AND json_extract(b.snapshot,'$.subject.scopeId')=?
      AND NOT EXISTS(SELECT 1 FROM material_update_requests r WHERE r.id=b.request_id AND r.project_id=b.project_id) LIMIT 1`)
      .get(task.projectId, task.id, work.scope.id), 'MATERIAL_UPDATE_PREVIOUS_REQUEST_UNRESOLVED');
    need(!this.db.prepare(`SELECT 1 FROM material_update_received_outputs o WHERE o.project_id=?
      AND json_extract(o.binding,'$.taskId')=? AND json_extract(o.binding,'$.scopeId')=?
      AND NOT EXISTS(SELECT 1 FROM material_update_requests r WHERE r.id=o.request_id AND r.project_id=o.project_id) LIMIT 1`)
      .get(task.projectId, task.id, work.scope.id), 'MATERIAL_UPDATE_PREVIOUS_REQUEST_UNRESOLVED');
    const usage = this.host.budgetUsage(task.projectId, task.id), budget = task.policy.budget;
    need(usage.pendingRequests === 0, 'MATERIAL_UPDATE_PREVIOUS_REQUEST_UNRESOLVED');
    need(usage.totalRequests < budget.maxRequests && (budget.unknownUsagePolicy !== 'stop' || usage.unknownRequests === 0)
      && (budget.maxTotalTokens === undefined || usage.knownInputTokens + usage.knownOutputTokens < budget.maxTotalTokens), 'MODEL_BUDGET_EXCEEDED');
    const id = randomUUID(), now = this.host.now(), token = randomBytes(32).toString('base64url'), packet = buildMaterialUpdatePacket(work.scope);
    const binding: MaterialUpdateRequestBinding = { version: 'material-update-request-v1', projectId: task.projectId, taskId: task.id, requestId: id,
      scopeId: work.scope.id, scopeHash: work.scope.hash, inputHash: task.input.inputHash, phase: work.scope.phase, toolName: work.scope.toolName,
      packet, packetHash: hashText(packet.text), policy: task.policy, policyHash: task.policyHash, metadata: structuredClone(input.metadata),
      ownerFence: lease.fence, restorationGeneration: lease.restorationGeneration };
    this.validateBinding(binding);
    const snapshot = createCreationMaterialUpdateBillingSnapshot({ requestId: id, projectId: task.projectId, projectTitle: this.host.projectTitle(task.projectId), createdAt: now,
      metadata: input.metadata, subject: { kind: 'creation-update', taskId: task.id, scopeId: work.scope.id, scopeHash: work.scope.hash,
        bindingHash: hash(binding), stage: work.scope.phase, basisHash: task.input.inputHash } });
    this.host.reserveBilling(snapshot);
    this.db.prepare('INSERT INTO material_update_requests(id,project_id,task_id,scope_id,binding,delivery,delivery_hash,created_at,outcome,finished_at) VALUES(?,?,?,?,?,NULL,NULL,?,NULL,NULL)')
      .run(id, task.projectId, task.id, work.scope.id, json(binding), now);
    this.db.prepare('INSERT INTO material_update_request_authorities VALUES(?,?,?,?,?,?,NULL,NULL,NULL)').run(id, task.projectId, task.id, digest(token).toString('hex'), json(binding), now);
    this.host.requestReserved(id);
    return { ticket: { projectId: task.projectId, taskId: task.id, requestId: id, token }, request: this.request(task.projectId, id), packet };
  }
  private accounting() {
    return new ScopedRequestAccounting<MaterialUpdateRequestTicket, MaterialUpdateReceivedOutput>(this.db, 'material-update', this.host,
      (projectId, requestId) => this.receivedOutput(projectId, requestId), validateMaterialUpdateRawOutput);
  }
  private owner(ticket: MaterialUpdateRequestTicket, closedAllowed = false): Row {
    return this.accounting().owner(ticket, closedAllowed);
  }
  recordDelivery(ticket: MaterialUpdateRequestTicket, capability: unknown): void {
    this.write(); const owner = this.owner(ticket), binding = parse<MaterialUpdateRequestBinding>(owner.binding), request = this.request(ticket.projectId, ticket.requestId);
    const task = this.get(ticket.projectId, ticket.taskId); need(same(request.binding, binding) && request.outcome === null
      && task.restorationGeneration === binding.restorationGeneration && this.host.generation(ticket.projectId) === binding.restorationGeneration, 'MATERIAL_UPDATE_DELIVERY_STALE');
    const proof = this.host.validateDelivery(binding, capability); this.validateProof(binding, proof);
    const delivery = { ...proof, createdAt: this.host.now() };
    if (request.delivery) { need(same(withoutDeliveryTime(request.delivery), proof), 'MATERIAL_UPDATE_DELIVERY_CONFLICT'); return; }
    this.db.prepare('UPDATE material_update_requests SET delivery=?,delivery_hash=? WHERE id=?').run(json(delivery), hash(delivery), ticket.requestId);
    this.host.outputRecorded(ticket.requestId);
  }
  private validateProof(binding: MaterialUpdateRequestBinding, proof: MaterialUpdateDeliveryProof): void {
    exact(proof, ['protocol', 'requestHash', 'packetHash', 'role', 'occurrences', 'bindingHash'], ['visual']);
    need(['openai-completions', 'openai-responses'].includes(proof.protocol) && proof.role === 'user' && proof.occurrences === 1
      && /^[a-f0-9]{64}$/u.test(proof.requestHash) && proof.packetHash === binding.packetHash && proof.bindingHash === hash(binding));
    need(binding.metadata.protocol === 'copilot-sdk' || binding.metadata.protocol === proof.protocol);
    need(Buffer.byteLength(json(proof)) <= LIMIT.deliveryBytes, 'MATERIAL_UPDATE_DELIVERY_LIMIT'); this.host.validateStoredDelivery(binding, proof);
  }
  receiveRaw(ticket: MaterialUpdateRequestTicket, raw: BookReviewRawOutput): MaterialUpdateReceivedOutput {
    return this.accounting().receiveRaw(ticket, raw);
  }
  observe(ticket: MaterialUpdateRequestTicket, observation: BillingObservationInput): void { this.accounting().observe(ticket, observation); }
  settle(ticket: MaterialUpdateRequestTicket, outcome: ModelRequestOutcome): void { this.accounting().settle(ticket, outcome); }
  close(ticket: MaterialUpdateRequestTicket): void { this.accounting().close(ticket); }
  request(projectId: string, requestId: string): MaterialUpdateRequest {
    const row = this.db.prepare('SELECT * FROM material_update_requests WHERE project_id=? AND id=?').get(projectId, requestId); need(row, 'MATERIAL_UPDATE_REQUEST_NOT_FOUND');
    const binding = parse<MaterialUpdateRequestBinding>(row.binding); this.validateBinding(binding);
    need(binding.projectId === projectId && binding.requestId === requestId && binding.taskId === row.task_id && binding.scopeId === row.scope_id);
    const outcome = row.outcome === null ? null : normalizeModelOutcome(parse(row.outcome)); need((outcome === null) === (row.finished_at === null));
    need(integer(row.created_at) && (row.finished_at === null || integer(row.finished_at)));
    const delivery = row.delivery === null ? null : parse<MaterialUpdateDelivery>(row.delivery);
    if (delivery) { need(row.delivery_hash === hash(delivery) && integer(delivery.createdAt)); this.validateProof(binding, withoutDeliveryTime(delivery)); }
    else need(row.delivery_hash === null);
    this.host.validateBilling(binding, outcome);
    const bill = this.db.prepare('SELECT created_at FROM billing_requests WHERE project_id=? AND request_id=?').get(projectId, requestId);
    need(bill && bill.created_at === row.created_at, 'MATERIAL_UPDATE_BILLING_MISMATCH');
    return { id: requestId, projectId, taskId: String(row.task_id), binding, delivery, createdAt: Number(row.created_at), outcome, finishedAt: row.finished_at === null ? null : Number(row.finished_at) };
  }
  requests(projectId: string, taskId: string, query?: MaterialUpdatePageQuery): MaterialUpdatePage<MaterialUpdateRequest> {
    this.get(projectId, taskId); const { offset, limit } = page(query);
    const total = Number(this.db.prepare('SELECT COUNT(*) AS n FROM material_update_requests WHERE project_id=? AND task_id=?').get(projectId, taskId)!.n), items: MaterialUpdateRequest[] = [];
    for (const row of this.db.prepare('SELECT id FROM material_update_requests WHERE project_id=? AND task_id=? ORDER BY rowid LIMIT ? OFFSET ?').iterate(projectId, taskId, limit, offset)) {
      const item = this.request(projectId, String(row.id));
      if (Buffer.byteLength(json({ items: [...items, item], total, nextOffset: offset + items.length + 1 })) > LIMIT.bindingBytes) { need(items.length > 0, 'MATERIAL_UPDATE_PAGE_LIMIT'); break; }
      items.push(item);
    }
    return { items, total, nextOffset: offset + items.length < total ? offset + items.length : null };
  }
  receivedOutput(projectId: string, requestId: string): MaterialUpdateReceivedOutput | null {
    const row = this.db.prepare('SELECT * FROM material_update_received_outputs WHERE project_id=? AND request_id=?').get(projectId, requestId); if (!row) return null;
    const binding = parse<MaterialUpdateRequestBinding>(row.binding), raw = parse<BookReviewRawOutput>(row.payload); this.validateBinding(binding); validateMaterialUpdateRawOutput(raw);
    const payload = json(raw); need(row.id === requestId && binding.projectId === projectId && binding.requestId === requestId && row.payload_hash === hash(raw)
      && row.code_points === [...payload].length && row.bytes === Buffer.byteLength(payload) && integer(row.created_at));
    need(binding.metadata.protocol === 'copilot-sdk' || binding.metadata.protocol === raw.protocol);
    return { id: String(row.id), projectId, requestId, binding, raw, hash: String(row.payload_hash), codePoints: Number(row.code_points), bytes: Number(row.bytes), createdAt: Number(row.created_at) };
  }
  private admission(task: MaterialUpdateTask, scope: MaterialUpdateScope, requestId: string, submission: unknown): MaterialUpdateRequest {
    const request = this.request(task.projectId, requestId), binding = request.binding;
    need(binding.taskId === task.id && binding.inputHash === task.input.inputHash && binding.policyHash === task.policyHash
      && same(materialUpdatePacketScope(binding.packet), scope), 'MATERIAL_UPDATE_REQUEST_MISMATCH');
    need(request.outcome?.status === 'succeeded', 'MATERIAL_UPDATE_REQUEST_UNSETTLED'); need(request.delivery, 'MATERIAL_UPDATE_DELIVERY_MISSING');
    const bill = this.db.prepare('SELECT outcome,finished_at FROM billing_requests WHERE project_id=? AND request_id=?').get(task.projectId, requestId);
    // Historical pending/restore markers may be viewable, but can never borrow
    // success from a newer independent ledger entry to authorize adoption.
    need(bill?.outcome && same(parse(bill.outcome), request.outcome) && bill.finished_at === request.finishedAt, 'MATERIAL_UPDATE_BILLING_MISMATCH');
    const output = this.receivedOutput(task.projectId, requestId); need(output && same(output.binding, binding), 'MATERIAL_UPDATE_OUTPUT_MISSING');
    const raw = output.raw; need(raw.protocol === request.delivery.protocol && raw.toolCalls.length === 1
      && raw.toolCalls[0]!.id.length > 0 && raw.toolCalls[0]!.id.length <= 256 && !/[\s\u0000-\u001f\u007f\ud800-\udfff]/u.test(raw.toolCalls[0]!.id)
      && raw.toolCalls[0]!.name === scope.toolName, 'MATERIAL_UPDATE_RAW_MISMATCH');
    let original: unknown; try { original = JSON.parse(raw.toolCalls[0]!.arguments); } catch { throw new DomainError('MATERIAL_UPDATE_RAW_MISMATCH', 'Original tool arguments are invalid JSON.'); }
    need(same(original, submission), 'MATERIAL_UPDATE_RAW_MISMATCH'); return request;
  }
  private closedExecution(request: MaterialUpdateRequest, lease: MaterialUpdateLease): void {
    const binding = request.binding;
    need(binding.ownerFence <= lease.fence && binding.restorationGeneration === lease.restorationGeneration, 'MATERIAL_UPDATE_LEASE_LOST');
    const owner = this.db.prepare('SELECT * FROM material_update_request_authorities WHERE project_id=? AND request_id=?').get(lease.projectId, request.id);
    need(owner && owner.task_id === lease.taskId && owner.closed_at !== null && same(parse(owner.binding), binding)
      && owner.outcome !== null && same(parse(owner.outcome), request.outcome) && owner.finished_at === request.finishedAt, 'MATERIAL_UPDATE_ACCOUNTING_OPEN');
  }
  private recoverable(task: MaterialUpdateTask, scope: MaterialUpdateScope, prior: readonly MaterialUpdateAdoptedWork[], lease: MaterialUpdateLease): MaterialUpdateRecoverableResult | null {
    for (const row of this.db.prepare('SELECT id FROM material_update_requests WHERE project_id=? AND task_id=? AND scope_id=? ORDER BY rowid DESC')
      .iterate(task.projectId, task.id, scope.id)) {
      const request = this.request(task.projectId, String(row.id));
      if (request.binding.restorationGeneration !== lease.restorationGeneration || request.outcome?.status !== 'succeeded') continue;
      const owner = this.db.prepare('SELECT closed_at FROM material_update_request_authorities WHERE project_id=? AND request_id=?').get(task.projectId, request.id);
      if (!owner || owner.closed_at === null) continue;
      const output = this.receivedOutput(task.projectId, request.id);
      if (!output || !request.delivery || output.raw.toolCalls.length !== 1 || output.raw.toolCalls[0]!.name !== scope.toolName) continue;
      const call = output.raw.toolCalls[0]!;
      if (call.id.length === 0 || call.id.length > 256 || /[\s\u0000-\u001f\u007f\ud800-\udfff]/u.test(call.id)) continue;
      let submission: unknown; try { submission = JSON.parse(call.arguments); } catch { continue; }
      // Corrupt stored/request proof is an error; a genuinely invalid original
      // business submission may consume another explicitly budgeted attempt.
      this.admission(task, scope, request.id, submission); this.closedExecution(request, lease);
      try { if (!same(this.host.validateSubmission(task, scope, submission, prior), submission)) continue; }
      catch (error) { if (error instanceof DomainError) continue; throw error; }
      return { request, submission };
    }
    return null;
  }
  /** A new valid owner may adopt a closed paid response in the same restoration
   * generation. An imported archive never recreates this local capability. */
  recoverableRequest(lease: MaterialUpdateLease, scopeId: string): MaterialUpdateRecoverableResult | null {
    const task = this.lease(lease), history = this.history(task.projectId, task.id), work = history.at(-1);
    need(work?.kind === 'model' && work.scope.id === scopeId && !work.result, 'MATERIAL_UPDATE_PENDING_WORK');
    return this.recoverable(task, work.scope, this.adopted(history), lease);
  }
  adopt(lease: MaterialUpdateLease, requestId: string, submission: unknown): MaterialUpdateResult {
    this.write(); const task = this.lease(lease), history = this.history(task.projectId, task.id), request = this.request(task.projectId, requestId), binding = request.binding;
    need(binding.taskId === task.id && binding.ownerFence <= lease.fence && binding.restorationGeneration === lease.restorationGeneration, 'MATERIAL_UPDATE_LEASE_LOST');
    const work = history.find(value => value.scope.id === binding.scopeId); need(work?.kind === 'model', 'MATERIAL_UPDATE_SCOPE_NOT_FOUND');
    this.admission(task, work.scope, requestId, submission);
    this.closedExecution(request, lease);
    if (work.result) { need(work.result.requestId === requestId && same(work.result.submission, submission), 'MATERIAL_UPDATE_RESULT_CONFLICT'); return work.result; }
    need(work === history.at(-1), 'MATERIAL_UPDATE_WORK_ORDER');
    const normalized = this.host.validateSubmission(task, work.scope, submission, this.adopted(history)); need(same(normalized, submission), 'MATERIAL_UPDATE_RAW_MISMATCH');
    const result = materialUpdateResult(work.scope, requestId, normalized, this.host.now());
    this.db.prepare('UPDATE material_update_work SET result=?,result_hash=?,request_id=?,work_hash=? WHERE id=? AND result IS NULL')
      .run(json(result), result.hash, requestId, materialUpdateWorkHash(work.scope, result), work.scope.id);
    this.db.prepare('UPDATE material_update_tasks SET updated_at=? WHERE id=?').run(this.host.now(), task.id);
    this.host.outputRecorded(requestId);
    // No candidate or next-work compilation: future capacity cannot roll back this valid paid result.
    return result;
  }
  candidate(projectId: string, taskId: string) {
    const task = this.get(projectId, taskId), history = this.history(projectId, taskId), prior = this.adopted(history);
    return history.length === prior.length ? this.host.candidate(task, prior) : null;
  }
  progress(projectId: string, taskId: string): MaterialUpdateProgress {
    const task = this.get(projectId, taskId), history = this.history(projectId, taskId), prior = this.adopted(history), last = history.at(-1);
    return { completedWork: prior.length, pendingScopeId: last?.kind === 'model' && !last.result ? last.scope.id : null,
      workHash: materialUpdatePreviousHash(task, prior), candidate: history.length === prior.length ? this.host.candidate(task, prior) : null,
      usage: this.host.budgetUsage(projectId, taskId) };
  }
  validateArchive(projectId: string): void {
    for (const row of this.db.prepare('SELECT id FROM material_update_tasks WHERE project_id=?').iterate(projectId)) {
      const task = this.get(projectId, String(row.id)), history = this.history(projectId, task.id);
      if (task.status === 'ready' || task.status === 'activated') need(history.every(work => work.kind === 'control' || !!work.result) && this.host.candidate(task, this.adopted(history)), 'MATERIAL_UPDATE_CANDIDATE_MISSING');
    }
    for (const row of this.db.prepare('SELECT id FROM material_update_requests WHERE project_id=?').iterate(projectId)) {
      const request = this.request(projectId, String(row.id)), task = this.get(projectId, request.taskId);
      const scopeRow = this.db.prepare('SELECT kind,payload FROM material_update_work WHERE project_id=? AND id=?').get(projectId, request.binding.scopeId);
      need(scopeRow?.kind === 'model' && same(parse(scopeRow.payload), materialUpdatePacketScope(request.binding.packet))
        && task.policyHash === request.binding.policyHash && task.input.inputHash === request.binding.inputHash);
    }
    for (const row of this.db.prepare('SELECT request_id FROM material_update_received_outputs WHERE project_id=?').iterate(projectId)) {
      const output = this.receivedOutput(projectId, String(row.request_id))!;
      // Retained raw may outlive the task. The independent immutable bill still binds it.
      const bill = this.db.prepare('SELECT outcome FROM billing_requests WHERE project_id=? AND request_id=?').get(projectId, output.requestId);
      need(bill, 'MATERIAL_UPDATE_BILLING_MISSING'); this.host.validateBilling(output.binding, bill.outcome === null ? null : normalizeModelOutcome(parse(bill.outcome)));
    }
  }
}

export function validateMaterialUpdateTaskArchive(db: DatabaseSync, projectId: string, host: MaterialUpdateTaskHost): void {
  new MaterialUpdateTaskPersistence(db, host).validateArchive(projectId);
}
