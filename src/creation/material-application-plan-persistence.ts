import type { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DomainError, hashText } from '../core/validation.js';
import { normalizeModelOutcome, validateModelBudget, validateModelMetadata } from '../core/model-usage.js';
import type { ModelRequestMetadata, ModelRequestOutcome } from '../core/model-usage.js';
import type { BillingObservationInput } from '../billing/types.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { validateMaterialApplicationHeader } from './material-application-persistence.js';
import { materialApplicationAdoptionHistoryPresent, readMaterialApplicationAdoption } from './material-application-adoption.js';
import { ScopedRequestAccounting } from './scoped-request-accounting.js';
import type { ScopedAccountingRow as Row } from './scoped-request-accounting.js';
import type { MaterialApplication } from './material-application-types.js';
import { buildMaterialApplicationPlanPacket, compileMaterialApplicationPlanScope, materialApplicationPlanPacketScope, materialApplicationPlanInputVersion,
  materialApplicationPlanPreviousHash, materialApplicationPlanResult, materialApplicationPlanWorkHash,
  validateMaterialApplicationPlanPacket, validateMaterialApplicationPlanRawOutput } from './material-application-plan-domain.js';
import { MATERIAL_APPLICATION_PLAN_LIMITS as LIMIT } from './material-application-plan-types.js';
import type { MaterialApplicationPlanAdoptedWork, MaterialApplicationPlanDelivery, MaterialApplicationPlanDeliveryProof,
  MaterialApplicationPlanExpectation, MaterialApplicationPlanHost, MaterialApplicationPlanLease, MaterialApplicationPlanProgress,
  MaterialApplicationPlanRawOutput, MaterialApplicationPlanReceivedOutput, MaterialApplicationPlanRecoverableResult,
  MaterialApplicationPlanRequest, MaterialApplicationPlanRequestBinding, MaterialApplicationPlanRequestTicket,
  MaterialApplicationPlanResult, MaterialApplicationPlanScope, MaterialApplicationPlanWork } from './material-application-plan-types.js';

const json = JSON.stringify, parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
const integer = (value: unknown, min = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\s\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
function need(value: unknown, code = 'MATERIAL_APPLICATION_PLAN_CORRUPT'): asserts value {
  if (!value) throw new DomainError(code, 'Application planning requires its sealed impact evidence, complete work, actual request proof and current execution owner.');
}
function exact(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  need(value !== null && typeof value === 'object' && !Array.isArray(value) && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key)));
}
function identity(app: MaterialApplication) {
  need(app.impactEvidence, 'MATERIAL_APPLICATION_PLAN_NOT_READY');
  return { projectId: app.projectId, applicationId: app.id, taskId: app.parentTaskId,
    applicationHash: app.source.applicationHash, evidenceHash: app.impactEvidence.hash };
}
function proofOnly(delivery: MaterialApplicationPlanDelivery): MaterialApplicationPlanDeliveryProof {
  const { createdAt: _time, ...proof } = delivery; return proof;
}
/** All mutations run in the caller's single Store transaction. The ready
 * candidate remains immutable; this class owns only the application's planner. */
export class MaterialApplicationPlanPersistence {
  constructor(readonly db: DatabaseSync, readonly host: MaterialApplicationPlanHost,
    private readonly mode: 'execution' | 'archive' = 'execution') {}
  private write() {
    need(this.mode === 'execution', 'MATERIAL_APPLICATION_PLAN_READ_ONLY');
    need(this.db.isTransaction, 'MATERIAL_APPLICATION_PLAN_TRANSACTION_REQUIRED');
  }
  private row(projectId: string, applicationId: string): Row {
    const row = this.db.prepare('SELECT * FROM material_applications WHERE project_id=? AND id=?').get(projectId, applicationId);
    need(row, 'MATERIAL_APPLICATION_NOT_FOUND'); return row;
  }
  private get(projectId: string, applicationId: string): MaterialApplication {
    const app = this.host.application(projectId, applicationId), row = this.row(projectId, applicationId);
    validateMaterialApplicationHeader(app.header);
    need(app.id === applicationId && app.projectId === projectId && app.parentTaskId === app.header.taskId
      && same(app.header, parse(row.header)) && same(app.source, parse(row.source)) && app.fence === row.fence
      && app.restorationGeneration === row.generation && app.status === row.status);
    if (!app.historyComplete) {
      // A replacement restore may retain a later handoff while reopening an
      // earlier paid planning prefix. Validate those exact surviving requests
      // for export/inspection; never make that prefix executable again.
      const retained = this.mode === 'archive' ? readMaterialApplicationAdoption(this.db, projectId, applicationId) : null;
      need(retained?.version === 'material-application-adoption-v2' && !materialApplicationAdoptionHistoryPresent(this.db, retained)
        && retained.parentTaskId === app.parentTaskId && same(retained.source, app.source)
        && ['paused', 'blocked', 'cancelled'].includes(app.status) && !app.current,
      'MATERIAL_APPLICATION_HISTORY_MISSING');
    }
    need((row.lease_token === null) === (row.lease_until === null)
      && (row.lease_token === null || typeof row.lease_token === 'string' && integer(row.lease_until)));
    return app;
  }
  private expectation(app: MaterialApplication, expected: MaterialApplicationPlanExpectation): void {
    exact(expected, ['fence', 'restorationGeneration']);
    need(app.fence === expected.fence && app.restorationGeneration === expected.restorationGeneration
      && this.host.generation(app.projectId) === expected.restorationGeneration, 'MATERIAL_APPLICATION_PLAN_LEASE_LOST');
  }
  claim(projectId: string, applicationId: string, leaseMs = 60000, expected?: MaterialApplicationPlanExpectation): MaterialApplicationPlanLease {
    this.write(); this.host.assertAvailable(projectId); const app = this.get(projectId, applicationId), row = this.row(projectId, applicationId), now = this.host.now();
    identity(app); if (expected) this.expectation(app, expected);
    need(!this.db.prepare('SELECT 1 FROM material_application_adoptions WHERE project_id=? AND application_id=?').get(projectId, applicationId),
      'MATERIAL_APPLICATION_PLAN_ALREADY_ADOPTED');
    need(app.current, 'MATERIAL_APPLICATION_SOURCE_CHANGED');
    need(app.restorationGeneration === this.host.generation(projectId), 'MATERIAL_APPLICATION_RESTORED');
    need(integer(leaseMs, 1000) && leaseMs <= 3600000 && integer(now), 'INVALID_INPUT');
    need(app.status === 'running' && (row.lease_token === null || Number(row.lease_until) <= now), 'MATERIAL_APPLICATION_PLAN_BUSY');
    const token = randomBytes(32).toString('base64url'), fence = app.fence + 1;
    need(integer(fence) && integer(now + leaseMs));
    this.db.prepare('UPDATE material_applications SET lease_token=?,lease_until=?,fence=?,reason=NULL,updated_at=? WHERE project_id=? AND id=?')
      .run(token, now + leaseMs, fence, now, projectId, applicationId);
    return { projectId, applicationId, token, fence, restorationGeneration: app.restorationGeneration };
  }
  private lease(lease: MaterialApplicationPlanLease, current = true): MaterialApplication {
    exact(lease, ['projectId', 'applicationId', 'token', 'fence', 'restorationGeneration']);
    const app = this.get(lease.projectId, lease.applicationId), row = this.row(lease.projectId, lease.applicationId);
    this.expectation(app, { fence: lease.fence, restorationGeneration: lease.restorationGeneration }); identity(app); this.host.assertAvailable(app.projectId);
    need(app.status === 'running' && row.lease_token === lease.token && Number(row.lease_until) > this.host.now(), 'MATERIAL_APPLICATION_PLAN_LEASE_LOST');
    if (current) need(app.current, 'MATERIAL_APPLICATION_SOURCE_CHANGED'); return app;
  }
  heartbeat(lease: MaterialApplicationPlanLease, leaseMs = 60000): void {
    this.write(); this.lease(lease); need(integer(leaseMs, 1000) && leaseMs <= 3600000, 'INVALID_INPUT');
    const now = this.host.now(); need(integer(now + leaseMs));
    this.db.prepare('UPDATE material_applications SET lease_until=?,updated_at=? WHERE project_id=? AND id=?').run(now + leaseMs, now, lease.projectId, lease.applicationId);
  }
  pauseLease(lease: MaterialApplicationPlanLease, reason: string): void {
    this.write(); this.lease(lease, false); need(typeof reason === 'string' && reason.length > 0 && [...reason].length <= 2000, 'INVALID_INPUT');
    this.db.prepare("UPDATE material_applications SET status='paused',reason=?,lease_token=NULL,lease_until=NULL,fence=fence+1,updated_at=? WHERE project_id=? AND id=?")
      .run(reason, this.host.now(), lease.projectId, lease.applicationId);
  }
  private adopted(work: readonly MaterialApplicationPlanWork[]): MaterialApplicationPlanAdoptedWork[] {
    return work.filter(item => item.result !== null) as MaterialApplicationPlanAdoptedWork[];
  }
  history(projectId: string, applicationId: string): MaterialApplicationPlanWork[] {
    return this.historyFor(this.get(projectId, applicationId));
  }
  /** Reuse an application already checked in this same synchronous read. */
  private historyFor(app: MaterialApplication): MaterialApplicationPlanWork[] {
    const owner = identity(app), prior: MaterialApplicationPlanAdoptedWork[] = [], all: MaterialApplicationPlanWork[] = [];
    const rows = this.db.prepare('SELECT * FROM material_application_plan_work WHERE project_id=? AND application_id=? ORDER BY ordinal').all(app.projectId, app.id);
    need(rows.length <= LIMIT.maxWork);
    for (const row of rows) {
      need(row.ordinal === all.length && integer(row.created_at)); const spec = this.host.nextWork(app, prior);
      need(spec, 'MATERIAL_APPLICATION_PLAN_WORK_ORDER');
      const scope = compileMaterialApplicationPlanScope(owner, all.length, materialApplicationPlanPreviousHash(owner, prior), spec);
      need(same(parse(row.payload), scope) && row.id === scope.id && row.hash === scope.hash);
      let result: MaterialApplicationPlanResult | null = null, workHash: string | null = null;
      if (row.result !== null) {
        const actual = parse<MaterialApplicationPlanResult>(row.result);
        result = materialApplicationPlanResult(scope, actual.requestId, actual.submission, actual.createdAt);
        need(same(result, actual) && row.result_hash === result.hash && row.request_id === result.requestId);
        this.admission(app, scope, result.requestId, result.submission);
        need(same(this.host.validateSubmission(app, scope, result.submission, prior), result.submission));
        workHash = materialApplicationPlanWorkHash(scope, result); need(row.work_hash === workHash);
      } else need(row.result_hash === null && row.request_id === null && row.work_hash === null && all.length === rows.length - 1);
      const work = { scope, result, workHash, createdAt: Number(row.created_at) }; all.push(work);
      if (result) prior.push(work as MaterialApplicationPlanAdoptedWork);
    }
    // No call for an unexecuted successor, even after a valid paid final row.
    return all;
  }
  prepare(lease: MaterialApplicationPlanLease): MaterialApplicationPlanScope | null {
    this.write(); const app = this.lease(lease), history = this.history(app.projectId, app.id), last = history.at(-1);
    if (last && !last.result) return last.scope;
    const prior = this.adopted(history); if (this.host.checkpoint(app, prior) !== null) {
      this.lease(lease);
      this.db.prepare('UPDATE material_applications SET lease_token=NULL,lease_until=NULL,updated_at=? WHERE project_id=? AND id=?')
        .run(this.host.now(), app.projectId, app.id);
      return null;
    }
    const spec = this.host.nextWork(app, prior); if (!spec) return null;
    const owner = identity(app), scope = compileMaterialApplicationPlanScope(owner, history.length, materialApplicationPlanPreviousHash(owner, prior), spec);
    buildMaterialApplicationPlanPacket(scope);
    this.lease(lease);
    this.db.prepare('INSERT INTO material_application_plan_work(id,project_id,application_id,ordinal,payload,hash,result,result_hash,request_id,work_hash,created_at) VALUES(?,?,?,?,?,?,NULL,NULL,NULL,NULL,?)')
      .run(scope.id, app.projectId, app.id, scope.ordinal, json(scope), scope.hash, this.host.now()); return scope;
  }
  input(lease: MaterialApplicationPlanLease, scopeId: string): MaterialApplicationPlanScope {
    const app = this.lease(lease), work = this.history(app.projectId, app.id).find(item => item.scope.id === scopeId);
    need(work, 'MATERIAL_APPLICATION_PLAN_SCOPE_NOT_FOUND'); return work.scope;
  }
  private validateBinding(binding: MaterialApplicationPlanRequestBinding): MaterialApplicationPlanScope {
    exact(binding, ['version', 'projectId', 'applicationId', 'taskId', 'requestId', 'applicationHash', 'evidenceHash', 'inputHash', 'scopeId', 'scopeHash',
      'phase', 'toolName', 'header', 'packet', 'packetHash', 'policy', 'policyHash', 'metadata', 'ownerFence', 'restorationGeneration']);
    need(binding.version === 'material-application-plan-request-v1' && identifier(binding.requestId) && integer(binding.ownerFence, 1) && integer(binding.restorationGeneration));
    validateMaterialApplicationHeader(binding.header); validateMaterialApplicationPlanPacket(binding.packet); validateModelMetadata(binding.metadata);
    need(binding.metadata.billing, 'INVALID_MODEL_METADATA'); exact(binding.policy, ['version', 'budget']); validateModelBudget(binding.policy.budget);
    need(binding.policy.version === 'material-update-policy-v1' && same(binding.policy, binding.header.parent.policy)
      && binding.policyHash === binding.header.parent.policyHash && binding.packetHash === hashText(binding.packet.text));
    const scope = materialApplicationPlanPacketScope(binding.packet);
    const inputVersion = scope.input !== null && typeof scope.input === 'object' ? (scope.input as { version?: unknown }).version : undefined;
    if (binding.header.plannerInputVersion !== undefined || inputVersion === 'material-application-plan-input-v3')
      need(inputVersion === materialApplicationPlanInputVersion(binding.header));
    need(scope.projectId === binding.projectId && scope.applicationId === binding.applicationId && scope.taskId === binding.taskId
      && scope.id === binding.scopeId && scope.hash === binding.scopeHash && scope.applicationHash === binding.applicationHash
      && scope.evidenceHash === binding.evidenceHash && binding.inputHash === scope.inputHash && scope.phase === binding.phase && scope.toolName === binding.toolName);
    need(binding.header.projectId === binding.projectId && binding.header.applicationId === binding.applicationId && binding.header.taskId === binding.taskId
      && binding.header.applicationHash === binding.applicationHash && binding.header.parent.connectionId === binding.metadata.connectionId
      && binding.restorationGeneration >= binding.header.restorationGeneration);
    need(Buffer.byteLength(json(binding)) <= LIMIT.bindingBytes, 'MATERIAL_APPLICATION_PLAN_INPUT_LIMIT'); return scope;
  }
  beginRequest(lease: MaterialApplicationPlanLease, input: { scopeId: string; metadata: ModelRequestMetadata }) {
    this.write(); exact(input, ['scopeId', 'metadata']); validateModelMetadata(input.metadata); need(input.metadata.billing, 'INVALID_MODEL_METADATA');
    const app = this.lease(lease), history = this.history(app.projectId, app.id), work = history.at(-1), owner = identity(app);
    need(work && work.scope.id === input.scopeId && !work.result, 'MATERIAL_APPLICATION_PLAN_PENDING_WORK');
    need(app.header.parent.connectionId === input.metadata.connectionId, 'MATERIAL_APPLICATION_CONNECTION_FIXED');
    need(!this.db.prepare('SELECT 1 FROM material_application_plan_request_authorities WHERE project_id=? AND application_id=? AND closed_at IS NULL LIMIT 1').get(app.projectId, app.id), 'MATERIAL_APPLICATION_PLAN_REQUEST_BUSY');
    need(!this.recoverable(app, work.scope, this.adopted(history), lease), 'MATERIAL_APPLICATION_PLAN_ADOPTION_REQUIRED');
    need(!this.db.prepare("SELECT 1 FROM material_application_plan_requests WHERE project_id=? AND application_id=? AND scope_id=? AND json_extract(binding,'$.restorationGeneration')<>? LIMIT 1")
      .get(app.projectId, app.id, work.scope.id, lease.restorationGeneration), 'MATERIAL_APPLICATION_PLAN_PREVIOUS_REQUEST_UNRESOLVED');
    need(!this.db.prepare(`SELECT 1 FROM billing_requests b WHERE b.project_id=? AND json_extract(b.snapshot,'$.subject.kind')='material-application-plan'
      AND json_extract(b.snapshot,'$.subject.applicationId')=? AND json_extract(b.snapshot,'$.subject.scopeId')=?
      AND NOT EXISTS(SELECT 1 FROM material_application_plan_requests r WHERE r.id=b.request_id AND r.project_id=b.project_id) LIMIT 1`)
      .get(app.projectId, app.id, work.scope.id), 'MATERIAL_APPLICATION_PLAN_PREVIOUS_REQUEST_UNRESOLVED');
    need(!this.db.prepare(`SELECT 1 FROM material_application_plan_received_outputs o WHERE o.project_id=? AND json_extract(o.binding,'$.applicationId')=?
      AND json_extract(o.binding,'$.scopeId')=? AND NOT EXISTS(SELECT 1 FROM material_application_plan_requests r WHERE r.id=o.request_id AND r.project_id=o.project_id) LIMIT 1`)
      .get(app.projectId, app.id, work.scope.id), 'MATERIAL_APPLICATION_PLAN_PREVIOUS_REQUEST_UNRESOLVED');
    const usage = this.host.budgetUsage(app.projectId, app.parentTaskId), budget = app.header.parent.policy.budget;
    need(usage.pendingRequests === 0, 'MATERIAL_APPLICATION_PLAN_PREVIOUS_REQUEST_UNRESOLVED');
    need(usage.totalRequests < budget.maxRequests && (budget.unknownUsagePolicy !== 'stop' || usage.unknownRequests === 0)
      && (budget.maxTotalTokens === undefined || usage.knownInputTokens + usage.knownOutputTokens < budget.maxTotalTokens), 'MODEL_BUDGET_EXCEEDED');
    const requestId = randomUUID(), now = this.host.now(), token = randomBytes(32).toString('base64url'), packet = buildMaterialApplicationPlanPacket(work.scope);
    const binding: MaterialApplicationPlanRequestBinding = { version: 'material-application-plan-request-v1', ...owner, requestId,
      inputHash: owner.evidenceHash, scopeId: work.scope.id, scopeHash: work.scope.hash, phase: 'planning', toolName: work.scope.toolName,
      header: structuredClone(app.header), packet, packetHash: hashText(packet.text), policy: structuredClone(app.header.parent.policy), policyHash: app.header.parent.policyHash,
      metadata: structuredClone(input.metadata), ownerFence: lease.fence, restorationGeneration: lease.restorationGeneration };
    this.validateBinding(binding); this.lease(lease); this.host.reserveBilling(binding, now);
    this.db.prepare('INSERT INTO material_application_plan_requests(id,project_id,application_id,scope_id,binding,delivery,delivery_hash,created_at,outcome,finished_at) VALUES(?,?,?,?,?,NULL,NULL,?,NULL,NULL)')
      .run(requestId, app.projectId, app.id, work.scope.id, json(binding), now);
    this.db.prepare('INSERT INTO material_application_plan_request_authorities VALUES(?,?,?,?,?,?,NULL,NULL,NULL)')
      .run(requestId, app.projectId, app.id, createHash('sha256').update(token).digest('hex'), json(binding), now); this.host.requestReserved(requestId);
    return { ticket: { projectId: app.projectId, applicationId: app.id, requestId, token }, request: this.request(app.projectId, requestId), packet };
  }
  private accounting() {
    need(this.mode === 'execution', 'MATERIAL_APPLICATION_PLAN_READ_ONLY');
    return new ScopedRequestAccounting<MaterialApplicationPlanRequestTicket, MaterialApplicationPlanReceivedOutput>(this.db, 'material-application-plan', this.host,
      (projectId, requestId) => this.receivedOutput(projectId, requestId), validateMaterialApplicationPlanRawOutput);
  }
  recordDelivery(ticket: MaterialApplicationPlanRequestTicket, capability: unknown): void {
    this.write(); const owner = this.accounting().owner(ticket), binding = parse<MaterialApplicationPlanRequestBinding>(owner.binding), request = this.request(ticket.projectId, ticket.requestId);
    const app = this.get(ticket.projectId, ticket.applicationId); need(same(request.binding, binding) && request.outcome === null
      && app.restorationGeneration === binding.restorationGeneration && this.host.generation(ticket.projectId) === binding.restorationGeneration, 'MATERIAL_APPLICATION_PLAN_DELIVERY_STALE');
    const proof = this.host.validateDelivery(binding, capability); this.validateProof(binding, proof);
    if (request.delivery) { need(same(proofOnly(request.delivery), proof), 'MATERIAL_APPLICATION_PLAN_DELIVERY_CONFLICT'); return; }
    const delivery = { ...proof, createdAt: this.host.now() };
    this.db.prepare('UPDATE material_application_plan_requests SET delivery=?,delivery_hash=? WHERE id=?').run(json(delivery), hash(delivery), ticket.requestId);
    this.host.outputRecorded(ticket.requestId);
  }
  private validateProof(binding: MaterialApplicationPlanRequestBinding, proof: MaterialApplicationPlanDeliveryProof): void {
    exact(proof, ['protocol', 'requestHash', 'packetHash', 'role', 'occurrences', 'bindingHash'], ['visual']);
    need(['openai-completions', 'openai-responses'].includes(proof.protocol) && proof.role === 'user' && proof.occurrences === 1
      && /^[a-f0-9]{64}$/u.test(proof.requestHash) && proof.packetHash === binding.packetHash && proof.bindingHash === hash(binding));
    need(binding.metadata.protocol === 'copilot-sdk' || binding.metadata.protocol === proof.protocol);
    need(Buffer.byteLength(json(proof)) <= LIMIT.deliveryBytes, 'MATERIAL_APPLICATION_PLAN_DELIVERY_LIMIT'); this.host.validateStoredDelivery(binding, proof);
  }
  receiveRaw(ticket: MaterialApplicationPlanRequestTicket, raw: MaterialApplicationPlanRawOutput): MaterialApplicationPlanReceivedOutput { return this.accounting().receiveRaw(ticket, raw); }
  observe(ticket: MaterialApplicationPlanRequestTicket, observation: BillingObservationInput): void { this.accounting().observe(ticket, observation); }
  settle(ticket: MaterialApplicationPlanRequestTicket, outcome: ModelRequestOutcome): void { this.accounting().settle(ticket, outcome); }
  close(ticket: MaterialApplicationPlanRequestTicket): void { this.accounting().close(ticket); }
  request(projectId: string, requestId: string): MaterialApplicationPlanRequest {
    const row = this.db.prepare('SELECT * FROM material_application_plan_requests WHERE project_id=? AND id=?').get(projectId, requestId); need(row, 'MATERIAL_APPLICATION_PLAN_REQUEST_NOT_FOUND');
    const binding = parse<MaterialApplicationPlanRequestBinding>(row.binding); this.validateBinding(binding);
    need(binding.projectId === projectId && binding.requestId === requestId && binding.applicationId === row.application_id && binding.scopeId === row.scope_id);
    const outcome = row.outcome === null ? null : normalizeModelOutcome(parse(row.outcome)); need((outcome === null) === (row.finished_at === null));
    need(integer(row.created_at) && (row.finished_at === null || integer(row.finished_at)));
    const delivery = row.delivery === null ? null : parse<MaterialApplicationPlanDelivery>(row.delivery);
    if (delivery) { need(row.delivery_hash === hash(delivery) && integer(delivery.createdAt)); this.validateProof(binding, proofOnly(delivery)); }
    else need(row.delivery_hash === null);
    this.host.validateBilling(binding, outcome);
    const bill = this.db.prepare('SELECT created_at FROM billing_requests WHERE project_id=? AND request_id=?').get(projectId, requestId);
    need(bill && bill.created_at === row.created_at, 'MATERIAL_APPLICATION_PLAN_BILLING_MISMATCH');
    return { id: requestId, projectId, applicationId: String(row.application_id), binding, delivery, createdAt: Number(row.created_at), outcome,
      finishedAt: row.finished_at === null ? null : Number(row.finished_at) };
  }
  receivedOutput(projectId: string, requestId: string): MaterialApplicationPlanReceivedOutput | null {
    const row = this.db.prepare('SELECT * FROM material_application_plan_received_outputs WHERE project_id=? AND request_id=?').get(projectId, requestId); if (!row) return null;
    const binding = parse<MaterialApplicationPlanRequestBinding>(row.binding), raw = parse<MaterialApplicationPlanRawOutput>(row.payload);
    this.validateBinding(binding); validateMaterialApplicationPlanRawOutput(raw); const payload = json(raw);
    need(row.id === requestId && binding.projectId === projectId && binding.requestId === requestId && row.payload_hash === hash(raw)
      && row.code_points === [...payload].length && row.bytes === Buffer.byteLength(payload) && integer(row.created_at));
    need(binding.metadata.protocol === 'copilot-sdk' || binding.metadata.protocol === raw.protocol);
    return { id: String(row.id), projectId, requestId, binding, raw, hash: String(row.payload_hash), codePoints: Number(row.code_points), bytes: Number(row.bytes), createdAt: Number(row.created_at) };
  }
  private admission(app: MaterialApplication, scope: MaterialApplicationPlanScope, requestId: string, submission: unknown): MaterialApplicationPlanRequest {
    const request = this.request(app.projectId, requestId), binding = request.binding;
    need(binding.applicationId === app.id && same(binding.header, app.header) && binding.evidenceHash === app.impactEvidence?.hash
      && same(materialApplicationPlanPacketScope(binding.packet), scope), 'MATERIAL_APPLICATION_PLAN_REQUEST_MISMATCH');
    need(request.outcome?.status === 'succeeded', 'MATERIAL_APPLICATION_PLAN_REQUEST_UNSETTLED'); need(request.delivery, 'MATERIAL_APPLICATION_PLAN_DELIVERY_MISSING');
    const bill = this.db.prepare('SELECT outcome,finished_at FROM billing_requests WHERE project_id=? AND request_id=?').get(app.projectId, requestId);
    need(bill?.outcome && same(parse(bill.outcome), request.outcome) && bill.finished_at === request.finishedAt, 'MATERIAL_APPLICATION_PLAN_BILLING_MISMATCH');
    const output = this.receivedOutput(app.projectId, requestId); need(output && same(output.binding, binding), 'MATERIAL_APPLICATION_PLAN_OUTPUT_MISSING');
    const raw = output.raw, call = raw.toolCalls[0];
    need(raw.protocol === request.delivery.protocol && raw.toolCalls.length === 1 && call && call.id.length > 0 && call.id.length <= 256
      && !/[\s\u0000-\u001f\u007f\ud800-\udfff]/u.test(call.id) && call.name === scope.toolName, 'MATERIAL_APPLICATION_PLAN_RAW_MISMATCH');
    let original: unknown; try { original = JSON.parse(call.arguments); } catch { throw new DomainError('MATERIAL_APPLICATION_PLAN_RAW_MISMATCH', 'Original planning tool arguments are invalid JSON.'); }
    need(same(original, submission), 'MATERIAL_APPLICATION_PLAN_RAW_MISMATCH'); return request;
  }
  private closedExecution(request: MaterialApplicationPlanRequest, lease: MaterialApplicationPlanLease): void {
    const binding = request.binding; need(binding.ownerFence <= lease.fence && binding.restorationGeneration === lease.restorationGeneration, 'MATERIAL_APPLICATION_PLAN_LEASE_LOST');
    const owner = this.db.prepare('SELECT * FROM material_application_plan_request_authorities WHERE project_id=? AND request_id=?').get(lease.projectId, request.id);
    need(owner && owner.application_id === lease.applicationId && owner.closed_at !== null && same(parse(owner.binding), binding)
      && owner.outcome !== null && same(parse(owner.outcome), request.outcome) && owner.finished_at === request.finishedAt, 'MATERIAL_APPLICATION_PLAN_ACCOUNTING_OPEN');
  }
  private recoverable(app: MaterialApplication, scope: MaterialApplicationPlanScope, prior: readonly MaterialApplicationPlanAdoptedWork[], lease: MaterialApplicationPlanLease): MaterialApplicationPlanRecoverableResult | null {
    for (const row of this.db.prepare('SELECT id FROM material_application_plan_requests WHERE project_id=? AND application_id=? AND scope_id=? ORDER BY rowid DESC').iterate(app.projectId, app.id, scope.id)) {
      const request = this.request(app.projectId, String(row.id)); if (request.binding.restorationGeneration !== lease.restorationGeneration || request.outcome?.status !== 'succeeded') continue;
      const owner = this.db.prepare('SELECT closed_at FROM material_application_plan_request_authorities WHERE project_id=? AND request_id=?').get(app.projectId, request.id);
      if (!owner || owner.closed_at === null) continue;
      const output = this.receivedOutput(app.projectId, request.id); if (!output || !request.delivery || output.raw.toolCalls.length !== 1) continue;
      const call = output.raw.toolCalls[0]!; if (call.name !== scope.toolName || call.id.length === 0 || call.id.length > 256 || /[\s\u0000-\u001f\u007f\ud800-\udfff]/u.test(call.id)) continue;
      let submission: unknown; try { submission = JSON.parse(call.arguments); } catch { continue; }
      this.admission(app, scope, request.id, submission); this.closedExecution(request, lease);
      try { if (!same(this.host.validateSubmission(app, scope, submission, prior), submission)) continue; }
      catch (error) { if (error instanceof DomainError) continue; throw error; }
      return { request, submission };
    }
    return null;
  }
  recoverableRequest(lease: MaterialApplicationPlanLease, scopeId: string): MaterialApplicationPlanRecoverableResult | null {
    const app = this.lease(lease), history = this.history(app.projectId, app.id), work = history.at(-1);
    need(work && work.scope.id === scopeId && !work.result, 'MATERIAL_APPLICATION_PLAN_PENDING_WORK'); return this.recoverable(app, work.scope, this.adopted(history), lease);
  }
  adopt(lease: MaterialApplicationPlanLease, requestId: string, submission: unknown): MaterialApplicationPlanResult {
    this.write(); const app = this.lease(lease), history = this.history(app.projectId, app.id), request = this.request(app.projectId, requestId), binding = request.binding;
    need(binding.applicationId === app.id && binding.ownerFence <= lease.fence && binding.restorationGeneration === lease.restorationGeneration, 'MATERIAL_APPLICATION_PLAN_LEASE_LOST');
    const work = history.find(item => item.scope.id === binding.scopeId); need(work, 'MATERIAL_APPLICATION_PLAN_SCOPE_NOT_FOUND');
    this.admission(app, work.scope, requestId, submission); this.closedExecution(request, lease);
    if (work.result) { need(work.result.requestId === requestId && same(work.result.submission, submission), 'MATERIAL_APPLICATION_PLAN_RESULT_CONFLICT'); return work.result; }
    need(work === history.at(-1), 'MATERIAL_APPLICATION_PLAN_WORK_ORDER');
    const normalized = this.host.validateSubmission(app, work.scope, submission, this.adopted(history)); need(same(normalized, submission), 'MATERIAL_APPLICATION_PLAN_RAW_MISMATCH');
    const result = materialApplicationPlanResult(work.scope, requestId, normalized, this.host.now());
    this.lease(lease);
    this.db.prepare('UPDATE material_application_plan_work SET result=?,result_hash=?,request_id=?,work_hash=? WHERE id=? AND result IS NULL')
      .run(json(result), result.hash, requestId, materialApplicationPlanWorkHash(work.scope, result), work.scope.id);
    this.db.prepare('UPDATE material_applications SET updated_at=? WHERE project_id=? AND id=?').run(this.host.now(), app.projectId, app.id);
    this.host.outputRecorded(requestId); return result; // No prospective compile or checkpoint here.
  }
  progress(projectId: string, applicationId: string): MaterialApplicationPlanProgress {
    const app = this.get(projectId, applicationId), history = this.historyFor(app), prior = this.adopted(history), last = history.at(-1);
    return { completedWork: prior.length, pendingScopeId: last && !last.result ? last.scope.id : null,
      workHash: materialApplicationPlanPreviousHash(identity(app), prior), checkpoint: history.length === prior.length ? this.host.checkpoint(app, prior) : null,
      usage: this.host.budgetUsage(projectId, app.parentTaskId) };
  }
  validateArchive(projectId: string): void {
    for (const row of this.db.prepare('SELECT DISTINCT application_id FROM material_application_plan_work WHERE project_id=?').iterate(projectId)) this.history(projectId, String(row.application_id));
    for (const row of this.db.prepare('SELECT id FROM material_application_plan_requests WHERE project_id=?').iterate(projectId)) {
      const request = this.request(projectId, String(row.id)), app = this.get(projectId, request.applicationId);
      const scope = this.db.prepare('SELECT payload FROM material_application_plan_work WHERE project_id=? AND id=?').get(projectId, request.binding.scopeId);
      need(scope && same(parse(scope.payload), materialApplicationPlanPacketScope(request.binding.packet)) && same(app.header, request.binding.header)
        && app.impactEvidence?.hash === request.binding.evidenceHash);
    }
    for (const row of this.db.prepare('SELECT request_id FROM material_application_plan_received_outputs WHERE project_id=?').iterate(projectId)) {
      const output = this.receivedOutput(projectId, String(row.request_id))!;
      const bill = this.db.prepare('SELECT outcome FROM billing_requests WHERE project_id=? AND request_id=?').get(projectId, output.requestId);
      need(bill, 'MATERIAL_APPLICATION_PLAN_BILLING_MISSING'); this.host.validateBilling(output.binding, bill.outcome === null ? null : normalizeModelOutcome(parse(bill.outcome)));
    }
  }
}
export function validateMaterialApplicationPlanArchive(db: DatabaseSync, projectId: string, host: MaterialApplicationPlanHost): void {
  new MaterialApplicationPlanPersistence(db, host, 'archive').validateArchive(projectId);
}
