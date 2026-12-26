import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/validation.js';
import { validateModelBudget } from '../core/model-usage.js';
import type { ModelBudget, ModelUsageSummary } from '../core/model-usage.js';
import type { MaterialApplicationBilling, BillingSnapshotV10 } from '../billing/types.js';
import { validateBillingSnapshot, validateBillingSnapshotV10 } from '../billing/domain.js';
import type { BookRepairWorkRequestBinding } from '../book-closure/repair-work-execution-persistence.js';
import { loadMaterialApplicationAdoption, readMaterialApplicationAdoption, materialApplicationAdoptionHistoryPresent } from './material-application-adoption.js';
import { materialApplicationUsage } from './material-application-usage.js';
export { materialApplicationUsage } from './material-application-usage.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { validateCreationDesignRef, isUpdatedCreationDesignRef } from './design-ref.js';
import { currentMaterialUpdateBasis } from './material-update-store-host.js';
import { loadCreativeDesign } from './design-storage.js';
import type { MaterialUpdateApplicationInput } from './material-update-application.js';
import type { CreationMaterialUpdateInput } from './material-update-types.js';
import type { MaterialUpdatePolicy } from './material-update-task-types.js';
import type { MaterialImpactEvidence } from './material-impact-evidence.js';
import type { CreateMaterialApplication, MaterialApplication, MaterialApplicationExpectation, MaterialApplicationHeader,
  MaterialApplicationHost, MaterialApplicationSourceBinding, MaterialApplicationStatus, MaterialApplicationStep,
  MaterialApplicationStepPayload } from './material-application-types.js';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => a === undefined || b === undefined ? a === b : hash(a) === hash(b);
const integer = (value: unknown, min = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min;
const digest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
const identifier = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 200
  && !/[\s\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
function need(value: unknown, code = 'MATERIAL_APPLICATION_INVALID'): asserts value {
  if (!value) throw new DomainError(code, 'Material application requires its unchanged candidate, complete retained child history and original shared budget.');
}
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  need(value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join() === [...keys].sort().join());
}
function bounded(value: unknown, bytes: number): string {
  const result = JSON.stringify(value); need(Buffer.byteLength(result) <= bytes, 'MATERIAL_APPLICATION_INPUT_LIMIT'); return result;
}
function validatePolicy(value: unknown): asserts value is MaterialUpdatePolicy {
  exact(value, ['version', 'budget']); need(value.version === 'material-update-policy-v1'); validateModelBudget(value.budget);
}
function applicationRequestHash(projectId: string, candidateRef: CreateMaterialApplication['candidateRef']) {
  return hash({ version: 'material-application-request-v1', projectId, candidateRef });
}
export function validateMaterialApplicationHeader(value: unknown): asserts value is MaterialApplicationHeader {
  need(value !== null && typeof value === 'object' && !Array.isArray(value));
  const batched = Object.hasOwn(value, 'plannerInputVersion');
  exact(value, ['version', 'applicationId', 'projectId', 'taskId', 'requestId', 'requestHash', 'candidateRef',
    'applicationHash', 'sourceBasisHash', 'parent', 'restorationGeneration', ...(batched ? ['plannerInputVersion'] : [])]);
  need(!batched || value.version === 'material-application-header-v2' && value.plannerInputVersion === 'material-application-plan-input-v3');
  need((value.version === 'material-application-header-v1' || value.version === 'material-application-header-v2') && identifier(value.applicationId) && identifier(value.projectId)
    && identifier(value.taskId) && identifier(value.requestId) && digest(value.applicationHash) && digest(value.sourceBasisHash)
    && integer(value.restorationGeneration));
  validateCreationDesignRef(value.candidateRef); need(isUpdatedCreationDesignRef(value.candidateRef) && value.candidateRef.taskId === value.taskId);
  need(value.requestHash === applicationRequestHash(value.projectId, value.candidateRef)
    && value.applicationId === `material-application-${hash({ projectId: value.projectId, requestId: value.requestId })}`);
  exact(value.parent, ['requestHash', 'policy', 'policyHash', 'connectionId']); validatePolicy(value.parent.policy);
  need(digest(value.parent.requestHash) && hash(value.parent.policy) === value.parent.policyHash && identifier(value.parent.connectionId));
  bounded(value, 16384);
}
export function validateMaterialApplicationSource(value: unknown): asserts value is MaterialApplicationSourceBinding {
  need(value && typeof value === 'object' && !Array.isArray(value));
  const structural = (value as { version?: unknown }).version === 'material-application-source-v2';
  exact(value, ['version', 'applicationHash', 'candidateRef', 'parentRef', 'scope', 'sourceBasis', 'policyHash',
    'planRef', 'canonRevision', 'chapterCount', 'restorationGeneration', ...(structural ? ['publicationId'] : [])]);
  need((value.version === 'material-application-source-v1' || structural) && digest(value.applicationHash) && digest(value.policyHash)
    && integer(value.canonRevision) && integer(value.chapterCount) && integer(value.restorationGeneration));
  if (structural) need(value.publicationId === null || identifier(value.publicationId));
  validateCreationDesignRef(value.candidateRef); need(isUpdatedCreationDesignRef(value.candidateRef)); validateCreationDesignRef(value.parentRef);
  need(value.scope && typeof value.scope === 'object'); const kind = (value.scope as Record<string, unknown>).kind;
  exact(value.scope, kind === 'rewrite-from' ? ['kind', 'chapter'] : ['kind']);
  need(kind === 'future-only' || kind === 'rewrite-from' && integer(value.scope.chapter, 1)
    && value.scope.chapter <= Math.max(1, value.chapterCount));
  exact(value.sourceBasis, ['projectId', 'designHash', 'inputHash', 'canonHash', 'manuscriptHash', 'planHash']);
  need(identifier(value.sourceBasis.projectId) && ['designHash', 'inputHash', 'canonHash', 'manuscriptHash'].every(key => digest((value.sourceBasis as Record<string, unknown>)[key]))
    && (value.sourceBasis.planHash === null || digest(value.sourceBasis.planHash)));
  need(value.parentRef.hash === value.sourceBasis.designHash && value.parentRef.inputHash === value.sourceBasis.inputHash);
  if (value.planRef !== null) {
    exact(value.planRef, ['id', 'revision', 'hash']); need(identifier(value.planRef.id) && integer(value.planRef.revision, 1)
      && value.planRef.hash === value.sourceBasis.planHash && digest(value.planRef.hash));
  } else need(value.sourceBasis.planHash === null && value.chapterCount === 0);
  bounded(value, 32768);
}
function rowFor(db: DatabaseSync, projectId: string, id: string): Row {
  const row = db.prepare('SELECT * FROM material_applications WHERE project_id=? AND id=?').get(projectId, id);
  need(row, 'MATERIAL_APPLICATION_NOT_FOUND'); return row;
}
function headerFor(row: Row): MaterialApplicationHeader {
  const header = parse<MaterialApplicationHeader>(row.header); validateMaterialApplicationHeader(header);
  need(header.applicationId === row.id && header.projectId === row.project_id && header.taskId === row.parent_task_id
    && header.requestId === row.request_id && header.requestHash === row.request_hash);
  need(['running', 'paused', 'blocked', 'cancelled', 'applied'].includes(String(row.status)) && integer(row.fence)
    && integer(row.generation) && integer(row.created_at) && integer(row.updated_at));
  need(row.reason === null || typeof row.reason === 'string' && [...row.reason].length <= 2000);
  need((row.lease_token === null) === (row.lease_until === null)
    && (row.lease_token === null || row.status === 'running' && typeof row.lease_token === 'string' && integer(row.lease_until)));
  return header;
}
function sourceFor(row: Row, header = headerFor(row)): MaterialApplicationSourceBinding {
  const source = parse<MaterialApplicationSourceBinding>(row.source); validateMaterialApplicationSource(source);
  need(source.applicationHash === header.applicationHash && same(source.candidateRef, header.candidateRef)
    && source.sourceBasis.projectId === header.projectId && hash(source.sourceBasis) === header.sourceBasisHash
    && source.restorationGeneration === header.restorationGeneration
    && (source.version === 'material-application-source-v2') === (header.version === 'material-application-header-v2')); return source;
}
/** Binding validation only. V3 review replay reopens the exact candidate, old
 * manuscript ancestry and plan to verify the complete application hash. */
export function loadMaterialApplicationSource(db: DatabaseSync, projectId: string, applicationId: string): MaterialApplicationSourceBinding {
  return sourceFor(rowFor(db, projectId, applicationId));
}
function parentFor(db: DatabaseSync, header: MaterialApplicationHeader, source: MaterialApplicationSourceBinding): Row {
  const parent = db.prepare('SELECT * FROM material_update_tasks WHERE project_id=? AND id=?').get(header.projectId, header.taskId);
  need(parent, 'MATERIAL_APPLICATION_PARENT_MISSING');
  const input = parse<CreationMaterialUpdateInput>(parent.input), policy = parse<MaterialUpdatePolicy>(parent.policy); validatePolicy(policy);
  need(parent.request_hash === header.parent.requestHash && parent.policy_hash === header.parent.policyHash
    && same(policy, header.parent.policy) && hash(policy) === parent.policy_hash && parent.input_hash === header.candidateRef.inputHash
    && input.inputHash === parent.input_hash && same(input.parent, source.parentRef) && same(input.scope, source.scope)
    && same(input.changeSet.basis, source.sourceBasis), 'MATERIAL_APPLICATION_PARENT_CHANGED');
  need(parent.request_hash === hash({ version: 'material-update-task-request-v1', input, policy, connectionId: parent.initial_connection_id }),
    'MATERIAL_APPLICATION_PARENT_CHANGED');
  return parent;
}
function generation(db: DatabaseSync, projectId: string): number {
  return Number(db.prepare('SELECT generation FROM backup_project_state WHERE project_id=?').get(projectId)?.generation ?? 0);
}
function assertCurrent(db: DatabaseSync, row: Row) {
  const header = headerFor(row), source = sourceFor(row, header), parent = parentFor(db, header, source);
  need(parent.status === 'ready', 'MATERIAL_APPLICATION_PARENT_NOT_READY');
  need(parent.generation === row.generation && row.generation === generation(db, header.projectId), 'MATERIAL_APPLICATION_RESTORED');
  need(parent.connection_id === header.parent.connectionId, 'MATERIAL_APPLICATION_CONNECTION_FIXED');
  if (source.version === 'material-application-source-v2')
    need(source.publicationId === latestStructurePublication(db, header.projectId), 'MATERIAL_APPLICATION_SOURCE_CHANGED');
  const project = db.prepare('SELECT policy_hash,canon_revision,chapter_count FROM projects WHERE id=?').get(header.projectId);
  need(project && project.policy_hash === source.policyHash && project.canon_revision === source.canonRevision
    && project.chapter_count === source.chapterCount
    && same(currentMaterialUpdateBasis(db, header.projectId, (p, ref) => loadCreativeDesign(db, p, ref)), source.sourceBasis),
  'MATERIAL_APPLICATION_SOURCE_CHANGED');
}
function current(db: DatabaseSync, row: Row): boolean {
  // Canonical archive replay contains portable history only. The absence of
  // local restoration state cannot grant current execution authority.
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='backup_project_state'").get()) return false;
  try { assertCurrent(db, row); return true; } catch (error) { if (error instanceof DomainError) return false; throw error; }
}
function step(row: Row): MaterialApplicationStep {
  const payload = parse<MaterialApplicationStepPayload>(row.payload);
  exact(payload, ['version', 'header', 'kind', 'childId', 'basisHash']); validateMaterialApplicationHeader(payload.header);
  need(payload.version === 'material-application-step-v1' && ['review', 'write'].includes(payload.kind)
    && identifier(payload.childId) && digest(payload.basisHash) && hash(payload) === row.hash);
  need(row.project_id === payload.header.projectId && row.application_id === payload.header.applicationId
    && row.parent_task_id === payload.header.taskId && row.kind === payload.kind && row.child_id === payload.childId
    && integer(row.ordinal) && integer(row.created_at) && row.id === `${row.application_id}:${row.ordinal}`);
  bounded(payload, 32768);
  return { id: String(row.id), projectId: String(row.project_id), applicationId: String(row.application_id), parentTaskId: String(row.parent_task_id),
    ordinal: Number(row.ordinal), kind: payload.kind, childId: payload.childId, payload, hash: String(row.hash), createdAt: Number(row.created_at) };
}
function steps(db: DatabaseSync, projectId: string, applicationId: string, retained = false) {
  return db.prepare(`SELECT * FROM ${retained ? 'material_application_anchors' : 'material_application_steps'} WHERE project_id=? AND application_id=? ORDER BY ordinal`)
    .all(projectId, applicationId).map(step);
}
function completeHistory(db: DatabaseSync, row: Row): MaterialApplicationStep[] {
  const header = headerFor(row), local = steps(db, header.projectId, header.applicationId), retained = steps(db, header.projectId, header.applicationId, true);
  if (sourceFor(row, header).chapterCount === 0) {
    need(sourceFor(row, header).canonRevision === 0 && local.length === 0 && retained.length === 0, 'MATERIAL_APPLICATION_HISTORY_MISSING');
    return [];
  }
  need((local.length === 1 || local.length === 2) && same(local, retained), 'MATERIAL_APPLICATION_HISTORY_MISSING');
  need(local[0]!.ordinal === 0 && local[0]!.kind === 'review' && same(local[0]!.payload.header, header), 'MATERIAL_APPLICATION_HISTORY_MISSING');
  if (local.length === 2) need(sourceFor(row, header).scope.kind === 'rewrite-from'
    && local[1]!.ordinal === 1 && local[1]!.kind === 'write' && same(local[1]!.payload.header, header), 'MATERIAL_APPLICATION_HISTORY_MISSING');
  return local;
}
/** The compact checkpoint is read without recursively replaying its owner.
 * Sealing, resuming and archive admission separately reopen all original work. */
function impactEvidence(db: DatabaseSync, row: Row): MaterialImpactEvidence | null {
  const record = db.prepare('SELECT * FROM material_application_evidence WHERE project_id=? AND application_id=?').get(row.project_id!, row.id!);
  if (!record) return null;
  const evidence = parse<MaterialImpactEvidence>(record.payload), source = sourceFor(row);
  need(evidence && typeof evidence === 'object' && !Array.isArray(evidence), 'MATERIAL_IMPACT_EVIDENCE_CHANGED');
  const { hash: digest, ...body } = evidence;
  need(evidence.version === 'material-impact-evidence-v1' && digest === record.hash && hash(body) === digest
    && evidence.projectId === row.project_id && evidence.applicationId === row.id && evidence.applicationHash === source.applicationHash
    && same(evidence.candidateRef, source.candidateRef) && same(evidence.parentRef, source.parentRef)
    && same(evidence.scope, source.scope) && same(evidence.sourceBasis, source.sourceBasis)
    && evidence.kind === (source.chapterCount === 0 ? 'no-manuscript' : 'reviewed')
    && integer(record.created_at), 'MATERIAL_IMPACT_EVIDENCE_CHANGED');
  bounded(evidence, 65536); return evidence;
}
/** Ownership and settings only. The caller must separately replay adoption
 * before this binding can authorize writer execution or publication. */
function validateWriterChildBinding(db: DatabaseSync, s: MaterialApplicationStep, source: MaterialApplicationSourceBinding,
  adoption: ReturnType<typeof readMaterialApplicationAdoption>) {
  need(adoption && adoption.hash === s.payload.basisHash && adoption.writerJobId === s.childId
    && adoption.parentTaskId === s.parentTaskId && same(adoption.source, source), 'MATERIAL_APPLICATION_CHILD_CHANGED');
  const budget = db.prepare('SELECT payload FROM model_budgets WHERE job_id=?').get(s.childId);
  const connection = db.prepare('SELECT connection_id FROM job_connections WHERE job_id=?').get(s.childId);
  // Restore deliberately removes local connection selection. Historical
  // proof remains readable; live claim separately requires reconfiguration.
  need(budget && same(parse(budget.payload), s.payload.header.parent.policy.budget)
    && (!connection || connection.connection_id === s.payload.header.parent.connectionId), 'MATERIAL_APPLICATION_SETTINGS_CHANGED');
  need(db.prepare('SELECT 1 FROM jobs WHERE project_id=? AND id=?').get(s.projectId, s.childId), 'MATERIAL_APPLICATION_CHILD_CHANGED');
}
function validateChild(db: DatabaseSync, s: MaterialApplicationStep, source: MaterialApplicationSourceBinding,
  validatedWriter?: ReturnType<typeof loadMaterialApplicationAdoption>) {
  if (s.kind === 'write') {
    const record = validatedWriter === undefined ? loadMaterialApplicationAdoption(db, s.projectId, s.applicationId) : validatedWriter;
    if (record) need(record.adoption.projectId === s.projectId && record.adoption.applicationId === s.applicationId,
      'MATERIAL_APPLICATION_CHILD_CHANGED');
    validateWriterChildBinding(db, s, source, record?.adoption ?? null);
    return;
  }
  need(s.kind === 'review', 'MATERIAL_APPLICATION_HISTORY_MISSING');
  const child = db.prepare('SELECT basis,basis_hash,request_id FROM book_review_tasks WHERE project_id=? AND id=?').get(s.projectId, s.childId);
  need(child && child.basis_hash === s.payload.basisHash && child.request_id === `material-application:${s.applicationId}:0`, 'MATERIAL_APPLICATION_CHILD_CHANGED');
  const basis = parse<Record<string, unknown>>(child.basis), impact = basis.materialImpact as Record<string, unknown> | undefined;
  need(basis.version === 'book-review-basis-v3' && basis.basisHash === child.basis_hash && impact
    && impact.version === 'material-impact-source-v1' && impact.applicationId === s.applicationId
    && impact.applicationHash === source.applicationHash && impact.taskId === s.parentTaskId
    && impact.inputHash === source.candidateRef.inputHash && same(impact.candidateRef, source.candidateRef)
    && same(impact.parentRef, source.parentRef) && same(impact.scope, source.scope) && same(impact.sourceBasis, source.sourceBasis)
    && impact.restorationGeneration === source.restorationGeneration && basis.projectId === s.projectId
    && basis.policyHash === source.policyHash && basis.canonRevision === source.canonRevision
    && same(basis.planRef, source.planRef) && same(basis.designRef, source.candidateRef), 'MATERIAL_APPLICATION_CHILD_CHANGED');
  const reading = basis.reading as Record<string, unknown> | undefined; need(reading && reading.chapterCount === source.chapterCount);
  const runtime = db.prepare('SELECT policy,connection_id FROM book_review_runtime WHERE project_id=? AND task_id=?').get(s.projectId, s.childId);
  if (runtime) {
    const policy = parse<{ budget: ModelBudget }>(runtime.policy);
    need(same(policy.budget, s.payload.header.parent.policy.budget)
      && (runtime.connection_id === null || runtime.connection_id === s.payload.header.parent.connectionId), 'MATERIAL_APPLICATION_SETTINGS_CHANGED');
  }
}
function budgetAvailable(budget: ModelBudget, usage: ModelUsageSummary) {
  need(usage.pendingRequests === 0, 'MATERIAL_APPLICATION_SETTLEMENT_PENDING');
  need(budget.unknownUsagePolicy !== 'stop' || usage.unknownRequests === 0, 'MATERIAL_APPLICATION_USAGE_UNKNOWN');
  need(usage.totalRequests < budget.maxRequests, 'MATERIAL_APPLICATION_REQUEST_LIMIT');
  need(budget.maxTotalTokens === undefined || usage.knownInputTokens + usage.knownOutputTokens < budget.maxTotalTokens, 'MATERIAL_APPLICATION_TOKEN_LIMIT');
}
function anchorFor(db: DatabaseSync, projectId: string, kind: 'review' | 'write', childId: string): MaterialApplicationStep | null {
  const row = db.prepare('SELECT * FROM material_application_anchors WHERE project_id=? AND kind=? AND child_id=?').get(projectId, kind, childId);
  if (row) return step(row);
  need(!db.prepare('SELECT 1 FROM material_application_steps WHERE project_id=? AND kind=? AND child_id=?').get(projectId, kind, childId), 'MATERIAL_APPLICATION_HISTORY_MISSING');
  if (kind === 'review') {
    const child = db.prepare('SELECT basis FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, childId);
    if (child) {
      const basis = parse<Record<string, unknown>>(child.basis);
      need(basis.version !== 'book-review-basis-v3' && !Object.hasOwn(basis, 'materialImpact'), 'MATERIAL_APPLICATION_HISTORY_MISSING');
      need(!db.prepare(`SELECT 1 FROM billing_requests WHERE project_id=? AND json_extract(snapshot,'$.subject.kind')='book-review'
        AND json_extract(snapshot,'$.subject.taskId')=? AND json_extract(snapshot,'$.subject.materialApplication') IS NOT NULL`).get(projectId, childId),
      'MATERIAL_APPLICATION_HISTORY_MISSING');
    }
  } else {
    need(!db.prepare("SELECT 1 FROM material_application_adoptions WHERE project_id=? AND json_extract(payload,'$.writerJobId')=?")
      .get(projectId, childId), 'MATERIAL_APPLICATION_HISTORY_MISSING');
    need(!db.prepare(`SELECT 1 FROM structure_revision_writers w JOIN structure_revision_preparations p
      ON p.project_id=w.project_id AND p.id=w.preparation_id WHERE w.project_id=? AND w.job_id=?
      AND json_type(p.payload,'$.materialOrigin') IS NOT NULL`).get(projectId, childId), 'MATERIAL_APPLICATION_HISTORY_MISSING');
  }
  return null;
}
function marker(header: MaterialApplicationHeader): MaterialApplicationBilling {
  return { version: 'material-application-billing-v1', applicationId: header.applicationId, taskId: header.taskId,
    applicationHash: header.applicationHash, sourceBasisHash: header.sourceBasisHash, parentPolicyHash: header.parent.policyHash };
}
function validateAnchorBills(db: DatabaseSync, anchor: MaterialApplicationStep,
  validatedWriter?: ReturnType<typeof loadMaterialApplicationAdoption>) {
  if (anchor.kind === 'write') {
    let record = validatedWriter;
    if (record === undefined) {
      const retained = readMaterialApplicationAdoption(db, anchor.projectId, anchor.applicationId);
      record = retained && materialApplicationAdoptionHistoryPresent(db, retained)
        ? loadMaterialApplicationAdoption(db, anchor.projectId, anchor.applicationId) : retained ? { adoption: retained, publication: null } : null;
    }
    if (record) need(record.adoption.projectId === anchor.projectId && record.adoption.applicationId === anchor.applicationId,
      'MATERIAL_APPLICATION_BILLING_CHANGED');
    if (record) need(record.adoption.hash === anchor.payload.basisHash && record.adoption.writerJobId === anchor.childId,
      'MATERIAL_APPLICATION_BILLING_CHANGED');
    for (const row of db.prepare("SELECT snapshot FROM billing_requests WHERE project_id=? AND json_extract(snapshot,'$.jobId')=?")
      .iterate(anchor.projectId, anchor.childId)) {
      const bill: unknown = parse(row.snapshot); validateBillingSnapshot(bill);
      need((bill.version === 'billing-request-v1' || bill.version === 'billing-request-v7' || bill.version === 'billing-request-v8')
        && bill.projectId === anchor.projectId && bill.jobId === anchor.childId
        && bill.connectionId === anchor.payload.header.parent.connectionId, 'MATERIAL_APPLICATION_BILLING_CHANGED');
      if (bill.version === 'billing-request-v1') continue;
      const bindings = db.prepare(`SELECT binding FROM book_repair_work_requests WHERE project_id=? AND id=?
        UNION ALL SELECT binding FROM book_repair_work_received_outputs WHERE project_id=? AND request_id=?`)
        .all(anchor.projectId, bill.id, anchor.projectId, bill.id);
      // Independent retained billing remains valid when execution/raw rows were
      // replaced. Any surviving binding must still prove its original owner.
      for (const stored of bindings) {
        const binding = parse<BookRepairWorkRequestBinding>(stored.binding), parent = binding.input?.scope?.parent;
        need(binding.version === 'book-repair-work-request-v1' && hash(binding) === bill.repair.bindingHash
          && binding.projectId === anchor.projectId && binding.jobId === anchor.childId && binding.requestId === bill.id
          && binding.scopeId === bill.repair.scopeId && binding.scopeHash === bill.repair.scopeHash
          && binding.metadata.connectionId === bill.connectionId && (parent?.version === 'material-application-repair-v1' || parent?.version === 'material-application-repair-v2')
          && parent.projectId === anchor.projectId && parent.jobId === anchor.childId && parent.applicationId === anchor.applicationId
          && parent.parentTaskId === anchor.parentTaskId && parent.adoptionHash === anchor.payload.basisHash
          && parent.applicationHash === anchor.payload.header.applicationHash, 'MATERIAL_APPLICATION_BILLING_CHANGED');
        if (record) need(parent.evidenceHash === record.adoption.evidenceHash && parent.checkpointHash === record.adoption.checkpointHash
          && parent.workHash === record.adoption.workHash && parent.draftHash === record.adoption.draftHash
          && same(parent.candidateRef, record.adoption.candidateRef) && same(parent.parentRef, record.adoption.parentRef)
          && same(parent.initialPlan, record.adoption.initialPlan)
          && (parent.version === 'material-application-repair-v2') === (record.adoption.version === 'material-application-adoption-v2')
          && (parent.version !== 'material-application-repair-v2' || record.adoption.version === 'material-application-adoption-v2'
            && same(parent.structure, record.adoption.structure)), 'MATERIAL_APPLICATION_BILLING_CHANGED');
      }
    }
    return;
  }
  for (const row of db.prepare(`SELECT snapshot FROM billing_requests WHERE project_id=?
    AND json_extract(snapshot,'$.subject.kind')='book-review' AND json_extract(snapshot,'$.subject.taskId')=?`).iterate(anchor.projectId, anchor.childId)) {
    const bill = parse<{ subject: { materialApplication?: MaterialApplicationBilling } }>(row.snapshot);
    need(same(bill.subject.materialApplication, marker(anchor.payload.header)), 'MATERIAL_APPLICATION_BILLING_CHANGED');
  }
}
/** Historical accounting needs immutable ownership, not a currently running
 * parent. Missing restorable execution does not erase a retained bill. */
export function materialApplicationBilling(db: DatabaseSync, projectId: string, kind: 'review' | 'write', childId: string): MaterialApplicationBilling | undefined {
  const anchor = anchorFor(db, projectId, kind, childId); return anchor ? marker(anchor.payload.header) : undefined;
}
function assertBillingHistory(db: DatabaseSync, header: MaterialApplicationHeader,
  validatedWriter?: ReturnType<typeof loadMaterialApplicationAdoption>) {
  for (const anchor of steps(db, header.projectId, header.applicationId, true)) validateAnchorBills(db, anchor, validatedWriter);
  for (const row of db.prepare(`SELECT snapshot FROM billing_requests WHERE project_id=?
    AND json_extract(snapshot,'$.subject.materialApplication.taskId')=?`).iterate(header.projectId, header.taskId)) {
    const stored = parse<{ version: string }>(row.snapshot);
    if (stored.version === 'billing-request-v10') {
      validateBillingSnapshotV10(stored); const bill = stored as BillingSnapshotV10;
      need(same(bill.subject.materialApplication, marker(header)), 'MATERIAL_APPLICATION_HISTORY_MISSING');
      const request = db.prepare('SELECT binding FROM material_application_plan_requests WHERE id=? AND project_id=? AND application_id=?')
        .get(bill.id, header.projectId, header.applicationId);
      need(request, 'MATERIAL_APPLICATION_HISTORY_MISSING');
      const binding = parse<{ header: MaterialApplicationHeader; scopeId: string; scopeHash: string; evidenceHash: string }>(request.binding);
      need(same(binding.header, header) && hash(binding) === bill.subject.bindingHash
        && binding.scopeId === bill.subject.scopeId && binding.scopeHash === bill.subject.scopeHash
        && binding.evidenceHash === bill.subject.evidenceHash, 'MATERIAL_APPLICATION_HISTORY_MISSING');
      continue;
    }
    const bill = parse<{ subject: { kind: string; taskId: string; materialApplication: MaterialApplicationBilling } }>(row.snapshot);
    const child = bill.subject.kind === 'book-review' ? bill.subject.taskId : null;
    need(child, 'MATERIAL_APPLICATION_HISTORY_MISSING');
    const anchor = anchorFor(db, header.projectId, 'review', child);
    need(anchor && same(anchor.payload.header, header) && same(bill.subject.materialApplication, marker(anchor.payload.header)), 'MATERIAL_APPLICATION_HISTORY_MISSING');
  }
}
/** Admission guards never guard billing observation/settlement: a revoked child
 * still retains the real cost and raw response of its in-flight call. */
export function assertMaterialApplicationChild(db: DatabaseSync, projectId: string, kind: 'review' | 'write', childId: string, connectionId?: string) {
  const anchor = anchorFor(db, projectId, kind, childId); if (!anchor) return;
  const row = rowFor(db, projectId, anchor.applicationId), all = completeHistory(db, row), last = all.at(-1)!;
  need(row.status === 'running' && last.kind === kind && last.childId === childId, 'MATERIAL_APPLICATION_NOT_RUNNING');
  // One synchronous admission checks one immutable writer adoption. Independent
  // callers keep their full loaders; no result survives this call or a write.
  let validatedWriter: ReturnType<typeof loadMaterialApplicationAdoption> | undefined;
  if (kind === 'review') need(!impactEvidence(db, row), 'MATERIAL_APPLICATION_IMPACT_SEALED');
  else {
    need(impactEvidence(db, row), 'MATERIAL_APPLICATION_NOT_RUNNING');
    validatedWriter = loadMaterialApplicationAdoption(db, projectId, anchor.applicationId);
    need(!validatedWriter?.publication, 'MATERIAL_APPLICATION_NOT_RUNNING');
  }
  assertCurrent(db, row); validateChild(db, last, sourceFor(row), validatedWriter); assertBillingHistory(db, last.payload.header, validatedWriter);
  if (connectionId !== undefined) need(last.payload.header.parent.connectionId === connectionId, 'MATERIAL_APPLICATION_CONNECTION_FIXED');
}
export function assertMaterialApplicationRequest(db: DatabaseSync, projectId: string, kind: 'review' | 'write', childId: string, connectionId: string) {
  assertMaterialApplicationChild(db, projectId, kind, childId, connectionId);
  const anchor = anchorFor(db, projectId, kind, childId); if (anchor)
    budgetAvailable(anchor.payload.header.parent.policy.budget, materialApplicationUsage(db, projectId, anchor.parentTaskId));
}
export function assertMaterialApplicationBudget(db: DatabaseSync, projectId: string, kind: 'review' | 'write', childId: string, budget: unknown) {
  const anchor = anchorFor(db, projectId, kind, childId); if (!anchor) return;
  assertMaterialApplicationChild(db, projectId, kind, childId);
  need(same(anchor.payload.header.parent.policy.budget, budget), 'MATERIAL_APPLICATION_BUDGET_FIXED');
}
export function assertMaterialApplicationConnection(db: DatabaseSync, projectId: string, kind: 'review' | 'write', childId: string, connectionId: string) {
  // Restored children must select their original connection before their owner
  // can resume. Configuration does not grant execution; claim and request
  // admission separately require the complete live parent/child authority.
  const anchor = anchorFor(db, projectId, kind, childId);
  if (anchor) need(anchor.payload.header.parent.connectionId === connectionId, 'MATERIAL_APPLICATION_CONNECTION_FIXED');
}
function updateState(db: DatabaseSync, row: Row, status: MaterialApplicationStatus, reason: string | null, now: number, epoch = Number(row.generation)) {
  need(integer(now) && integer(epoch) && integer(Number(row.fence) + 1)
    && (reason === null || typeof reason === 'string' && [...reason].length <= 2000 && !/[\u0000\ud800-\udfff]/u.test(reason)));
  db.prepare('UPDATE material_applications SET status=?,reason=?,fence=?,generation=?,updated_at=?,lease_token=NULL,lease_until=NULL WHERE project_id=? AND id=?')
    .run(status, reason, Number(row.fence) + 1, epoch, now, row.project_id!, row.id!);
}
function latestStructurePublication(db: DatabaseSync, projectId: string): string | null {
  const row = db.prepare('SELECT id FROM structure_revision_publications WHERE project_id=? ORDER BY sequence DESC LIMIT 1').get(projectId);
  return row ? String(row.id) : null;
}
function sourceBinding(input: MaterialUpdateApplicationInput, publicationId: string | null): MaterialApplicationSourceBinding {
  const { hash: originalHash, ...body } = input; need(hash(body) === originalHash);
  const source: MaterialApplicationSourceBinding = { version: 'material-application-source-v2', publicationId, applicationHash: input.hash,
    candidateRef: structuredClone(input.creationRef), parentRef: structuredClone(input.parentRef), scope: structuredClone(input.scope),
    sourceBasis: structuredClone(input.sourceBasis), policyHash: input.policyHash,
    planRef: input.sourcePlan ? { id: input.sourcePlan.id, revision: input.sourcePlan.revision, hash: hash(input.sourcePlan) } : null,
    canonRevision: input.planRequest.basis.canonRevision, chapterCount: input.planRequest.basis.acceptedChapterCount,
    restorationGeneration: input.restorationGeneration };
  validateMaterialApplicationSource(source); return source;
}
export class MaterialApplicationPersistence {
  constructor(readonly db: DatabaseSync, readonly host: MaterialApplicationHost) {}
  private write() { need(this.db.isTransaction, 'MATERIAL_APPLICATION_TRANSACTION_REQUIRED'); }
  private own(projectId: string, id: string, expected?: MaterialApplicationExpectation) {
    this.host.assertAvailable(projectId); const row = rowFor(this.db, projectId, id); headerFor(row);
    need(row.generation === this.host.generation(projectId), 'MATERIAL_APPLICATION_RESTORED');
    if (expected) need(row.fence === expected.fence && row.generation === expected.restorationGeneration, 'MATERIAL_APPLICATION_OWNER_CHANGED');
    return row;
  }
  private stopChildren(projectId: string, id: string, action: 'pause' | 'cancel', reason: string) {
    const sealed = impactEvidence(this.db, rowFor(this.db, projectId, id)) !== null;
    for (const s of steps(this.db, projectId, id, true)) {
      if (s.kind === 'write') {
        const child = this.db.prepare('SELECT status FROM jobs WHERE project_id=? AND id=?').get(projectId, s.childId);
        if (child && !['completed', 'cancelled'].includes(String(child.status))) this.host.stopWriter(projectId, s.childId, action, reason);
        continue;
      }
      // The sealed impact review is immutable source evidence, no longer an
      // executing child. Revocation targets the current writer instead.
      if (sealed) continue;
      const child = this.db.prepare('SELECT status FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, s.childId);
      // Orphan anchors keep attribution, but have no execution lease to revoke.
      // A terminal child must not prevent revoking its still-running parent.
      if (!child || child.status === 'cancelled' || action === 'pause' && child.status === 'stale') continue;
      this.host.stopReview(projectId, s.childId, action, reason);
    }
  }
  get(projectId: string, id: string): MaterialApplication {
    const row = rowFor(this.db, projectId, id), header = headerFor(row), source = sourceFor(row, header), local = steps(this.db, projectId, id);
    const evidence = impactEvidence(this.db, row), retained = readMaterialApplicationAdoption(this.db, projectId, id);
    const adoptionHistory = !retained || materialApplicationAdoptionHistoryPresent(this.db, retained);
    const record = adoptionHistory ? loadMaterialApplicationAdoption(this.db, projectId, id) : null;
    let historyComplete = false;
    try { completeHistory(this.db, row); historyComplete = adoptionHistory; } catch (error) { if (!(error instanceof DomainError)) throw error; }
    return { id, projectId, parentTaskId: header.taskId, requestId: header.requestId, requestHash: header.requestHash, header, source,
      status: row.status as MaterialApplicationStatus, reason: row.reason as string | null, fence: Number(row.fence), restorationGeneration: Number(row.generation),
      current: adoptionHistory && current(this.db, row), historyComplete, step: local.at(-1) ?? null, usage: materialApplicationUsage(this.db, projectId, header.taskId),
      phase: record?.publication ? 'applied' : retained?.writerJobId ? 'writing' : evidence ? 'planning' : 'impact-review',
      impactEvidence: evidence, publication: record?.publication ?? null,
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
  }
  list(projectId: string): MaterialApplication[] {
    return this.db.prepare('SELECT id FROM material_applications WHERE project_id=? ORDER BY created_at DESC,id DESC LIMIT 100').all(projectId)
      .map(row => this.get(projectId, String(row.id)));
  }
  find(projectId: string, parentTaskId: string): MaterialApplication | null {
    const row = this.db.prepare('SELECT id FROM material_applications WHERE project_id=? AND parent_task_id=?').get(projectId, parentTaskId);
    return row ? this.get(projectId, String(row.id)) : null;
  }
  history(projectId: string, id: string): MaterialApplicationStep[] {
    const row = rowFor(this.db, projectId, id), result = completeHistory(this.db, row), source = sourceFor(row);
    const retained = readMaterialApplicationAdoption(this.db, projectId, id);
    need(!retained || materialApplicationAdoptionHistoryPresent(this.db, retained), 'MATERIAL_APPLICATION_HISTORY_MISSING');
    parentFor(this.db, headerFor(row), source);
    for (const value of result) validateChild(this.db, value, source); return result;
  }
  /** Historical impact source only, never full writer/adoption authority.
   * The original review must exist in both histories. A later retained writer
   * may be absent from an older restored snapshot; it cannot define whether its
   * own preceding impact source is valid. Descendant adoption and execution
   * remain subject to the separate complete-history checks. */
  impactSourceHistory(projectId: string, id: string): MaterialApplicationStep[] {
    const row = rowFor(this.db, projectId, id), header = headerFor(row), source = sourceFor(row, header);
    const local = steps(this.db, projectId, id), retained = steps(this.db, projectId, id, true);
    parentFor(this.db, header, source);
    if (source.chapterCount === 0) {
      need(source.canonRevision === 0 && local.length === 0 && retained.length === 0, 'MATERIAL_APPLICATION_HISTORY_MISSING');
      return [];
    }
    for (const history of [local, retained]) {
      need((history.length === 1 || history.length === 2) && history[0]!.ordinal === 0 && history[0]!.kind === 'review'
        && same(history[0]!.payload.header, header), 'MATERIAL_APPLICATION_HISTORY_MISSING');
      if (history.length === 2) need(source.scope.kind === 'rewrite-from' && history[1]!.ordinal === 1
        && history[1]!.kind === 'write' && same(history[1]!.payload.header, header), 'MATERIAL_APPLICATION_HISTORY_MISSING');
    }
    need(local.length <= retained.length && local.every((value, index) => same(value, retained[index])), 'MATERIAL_APPLICATION_HISTORY_MISSING');
    validateChild(this.db, local[0]!, source);
    return [local[0]!];
  }
  /** Adoption is local work and remains available after the last paid planning
   * call exhausted its allowance. New writer requests still guard that budget. */
  assertApplyReady(projectId: string, id: string, expected: MaterialApplicationExpectation): void {
    this.write(); const row = this.own(projectId, id, expected), header = headerFor(row);
    need(row.status === 'running', 'MATERIAL_APPLICATION_NOT_RUNNING');
    need(row.lease_token === null && row.lease_until === null, 'MATERIAL_APPLICATION_CHILD_BUSY');
    assertCurrent(this.db, row); const all = this.history(projectId, id); assertBillingHistory(this.db, header);
    need(all.every(s => s.kind === 'review') && impactEvidence(this.db, row), 'MATERIAL_IMPACT_EVIDENCE_INCOMPLETE');
    need(materialApplicationUsage(this.db, projectId, header.taskId).pendingRequests === 0, 'MATERIAL_APPLICATION_SETTLEMENT_PENDING');
    need(!this.db.prepare('SELECT 1 FROM material_update_request_authorities WHERE project_id=? AND task_id=? AND closed_at IS NULL')
      .get(projectId, header.taskId), 'MATERIAL_APPLICATION_SETTLEMENT_PENDING');
    need(!this.db.prepare('SELECT 1 FROM material_application_plan_request_authorities WHERE project_id=? AND application_id=? AND closed_at IS NULL')
      .get(projectId, id), 'MATERIAL_APPLICATION_SETTLEMENT_PENDING');
    for (const s of all) {
      const child = this.db.prepare('SELECT status,lease_token,lease_until FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, s.childId);
      need(child && child.status === 'paused' && child.lease_token === null && child.lease_until === null, 'MATERIAL_APPLICATION_CHILD_BUSY');
      need(!this.db.prepare('SELECT 1 FROM book_review_request_authorities WHERE project_id=? AND task_id=? AND closed_at IS NULL')
        .get(projectId, s.childId), 'MATERIAL_APPLICATION_SETTLEMENT_PENDING');
    }
  }
  beginWriting(projectId: string, id: string, jobId: string, adoptionHash: string, expected: MaterialApplicationExpectation): void {
    this.write(); const row = this.own(projectId, id, expected), header = headerFor(row), source = sourceFor(row, header);
    need(row.status === 'running' && row.lease_token === null && row.lease_until === null, 'MATERIAL_APPLICATION_NOT_RUNNING');
    assertCurrent(this.db, row);
    const all = completeHistory(this.db, row);
    need(source.scope.kind === 'rewrite-from' && source.chapterCount > 0 && all.length === 1 && all[0]!.kind === 'review'
      && impactEvidence(this.db, row) && identifier(jobId) && digest(adoptionHash), 'MATERIAL_APPLICATION_CHILD_CHANGED');
    const now = this.host.now(); need(integer(now));
    const payload: MaterialApplicationStepPayload = { version: 'material-application-step-v1', header, kind: 'write', childId: jobId, basisHash: adoptionHash };
    const args = [`${id}:1`, projectId, id, header.taskId, 1, 'write', jobId, bounded(payload, 32768), hash(payload), now] as const;
    this.db.prepare('INSERT INTO material_application_steps VALUES(?,?,?,?,?,?,?,?,?,?)').run(...args);
    this.db.prepare('INSERT INTO material_application_anchors VALUES(?,?,?,?,?,?,?,?,?,?)').run(...args);
    this.history(projectId, id); assertBillingHistory(this.db, header);
    // Keep the applying expectation valid for an exact idempotent retry. The
    // final atomic publication, pause or cancellation advances the owner fence.
    this.db.prepare('UPDATE material_applications SET updated_at=? WHERE project_id=? AND id=?').run(now, projectId, id);
  }
  markApplied(projectId: string, id: string): void {
    this.write(); const row = this.own(projectId, id);
    const record = loadMaterialApplicationAdoption(this.db, projectId, id);
    need(record?.publication, 'MATERIAL_APPLICATION_PUBLICATION_REQUIRED');
    if (row.status === 'applied') return;
    need(row.status === 'running', 'MATERIAL_APPLICATION_NOT_RUNNING');
    this.history(projectId, id); assertBillingHistory(this.db, headerFor(row));
    need(materialApplicationUsage(this.db, projectId, String(row.parent_task_id)).pendingRequests === 0, 'MATERIAL_APPLICATION_SETTLEMENT_PENDING');
    if (record.adoption.writerJobId) {
      const jobId = record.adoption.writerJobId;
      need(!this.db.prepare('SELECT 1 FROM model_requests WHERE project_id=? AND job_id=? AND outcome IS NULL')
        .get(projectId, jobId), 'MATERIAL_APPLICATION_SETTLEMENT_PENDING');
      for (const table of ['capacity_model_channels', 'capacity_output_channels'])
        need(!this.db.prepare(`SELECT 1 FROM ${table} c JOIN model_requests r ON r.id=c.request_id
          WHERE r.project_id=? AND r.job_id=? AND c.closed_at IS NULL`).get(projectId, jobId), 'MATERIAL_APPLICATION_SETTLEMENT_PENDING');
      need(!this.db.prepare(`SELECT 1 FROM capacity_extension_channels c JOIN extension_calls r ON r.id=c.call_id
        WHERE r.project_id=? AND r.job_id=?`).get(projectId, jobId), 'MATERIAL_APPLICATION_SETTLEMENT_PENDING');
    }
    updateState(this.db, row, 'applied', null, this.host.now());
  }
  create(projectId: string, value: CreateMaterialApplication): MaterialApplication {
    this.write(); exact(value, ['requestId', 'candidateRef']); need(identifier(value.requestId), 'INVALID_INPUT');
    validateCreationDesignRef(value.candidateRef); need(isUpdatedCreationDesignRef(value.candidateRef), 'INVALID_INPUT');
    this.host.assertAvailable(projectId); const requestHash = applicationRequestHash(projectId, value.candidateRef);
    const old = this.db.prepare('SELECT id,request_hash FROM material_applications WHERE project_id=? AND request_id=?').get(projectId, value.requestId);
    if (old) { need(old.request_hash === requestHash, 'MATERIAL_APPLICATION_REQUEST_CONFLICT'); return this.get(projectId, String(old.id)); }
    need(!this.db.prepare('SELECT 1 FROM material_application_anchors WHERE project_id=? AND parent_task_id=?').get(projectId, value.candidateRef.taskId), 'MATERIAL_APPLICATION_HISTORY_MISSING');
    need(!this.db.prepare("SELECT 1 FROM material_application_adoptions WHERE project_id=? AND json_extract(payload,'$.version')='material-application-adoption-v2' AND json_extract(payload,'$.parentTaskId')=?")
      .get(projectId, value.candidateRef.taskId), 'MATERIAL_APPLICATION_HISTORY_MISSING');
    need(!this.db.prepare("SELECT 1 FROM billing_requests WHERE project_id=? AND json_extract(snapshot,'$.subject.materialApplication.taskId')=?").get(projectId, value.candidateRef.taskId), 'MATERIAL_APPLICATION_HISTORY_MISSING');
    need(!this.db.prepare('SELECT 1 FROM material_applications WHERE project_id=? AND parent_task_id=?').get(projectId, value.candidateRef.taskId), 'MATERIAL_APPLICATION_EXISTS');
    need(!this.db.prepare("SELECT 1 FROM material_applications WHERE project_id=? AND status IN ('running','paused','blocked')").get(projectId), 'MATERIAL_APPLICATION_EXISTS');
    const input = this.host.prepare(projectId, value.candidateRef), source = sourceBinding(input, latestStructurePublication(this.db, projectId));
    need(input.projectId === projectId && input.taskId === value.candidateRef.taskId && same(input.creationRef, value.candidateRef));
    need(source.chapterCount === 0 ? input.reading === null && source.canonRevision === 0 : input.reading !== null,
      'MATERIAL_APPLICATION_SOURCE_CHANGED');
    const parent = this.db.prepare('SELECT * FROM material_update_tasks WHERE project_id=? AND id=?').get(projectId, input.taskId); need(parent);
    const now = this.host.now(), epoch = this.host.generation(projectId), id = `material-application-${hash({ projectId, requestId: value.requestId })}`;
    need(integer(now) && integer(epoch) && parent.status === 'ready' && parent.generation === epoch && input.restorationGeneration === epoch, 'MATERIAL_APPLICATION_PARENT_NOT_READY');
    const header: MaterialApplicationHeader = { version: 'material-application-header-v2', plannerInputVersion: 'material-application-plan-input-v3',
      applicationId: id, projectId, taskId: input.taskId,
      requestId: value.requestId, requestHash, candidateRef: structuredClone(value.candidateRef), applicationHash: input.hash,
      sourceBasisHash: hash(input.sourceBasis), parent: { requestHash: String(parent.request_hash), policy: parse(parent.policy),
        policyHash: String(parent.policy_hash), connectionId: String(parent.connection_id) }, restorationGeneration: epoch };
    validateMaterialApplicationHeader(header); parentFor(this.db, header, source);
    const usage = materialApplicationUsage(this.db, projectId, input.taskId);
    if (input.reading) budgetAvailable(header.parent.policy.budget, usage);
    else need(usage.pendingRequests === 0, 'MATERIAL_APPLICATION_SETTLEMENT_PENDING');
    this.db.prepare("INSERT INTO material_applications(id,project_id,parent_task_id,request_id,request_hash,header,source,status,reason,fence,generation,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'running',NULL,0,?,?,?)")
      .run(id, projectId, input.taskId, value.requestId, requestHash, bounded(header, 16384), bounded(source, 32768), epoch, now, now);
    assertCurrent(this.db, rowFor(this.db, projectId, id));
    if (input.reading) {
      const child = this.host.createReview(projectId, id, `material-application:${id}:0`, input);
      const payload: MaterialApplicationStepPayload = { version: 'material-application-step-v1', header, kind: 'review', childId: child.id, basisHash: child.basis.basisHash };
      const args = [`${id}:0`, projectId, id, input.taskId, 0, 'review', child.id, bounded(payload, 32768), hash(payload), now] as const;
      this.db.prepare('INSERT INTO material_application_steps VALUES(?,?,?,?,?,?,?,?,?,?)').run(...args);
      this.db.prepare('INSERT INTO material_application_anchors VALUES(?,?,?,?,?,?,?,?,?,?)').run(...args);
    } else this.sealImpact(projectId, id);
    this.history(projectId, id); return this.get(projectId, id);
  }
  /** A local, idempotent checkpoint of fully replayed impact evidence. It neither
   * purchases a request nor accepts a model's verdict as publication authority. */
  sealImpact(projectId: string, id: string, expected?: MaterialApplicationExpectation): MaterialApplication {
    this.write(); const row = this.own(projectId, id, expected), header = headerFor(row);
    need(row.status === 'running', 'MATERIAL_APPLICATION_NOT_RUNNING');
    assertCurrent(this.db, row); const all = this.history(projectId, id); assertBillingHistory(this.db, header);
    need(all.every(s => s.kind === 'review'), 'MATERIAL_APPLICATION_IMPACT_SEALED');
    need(materialApplicationUsage(this.db, projectId, header.taskId).pendingRequests === 0, 'MATERIAL_APPLICATION_SETTLEMENT_PENDING');
    for (const child of all) {
      const task = this.db.prepare('SELECT status,lease_token,lease_until FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, child.childId);
      need(task && task.status === 'paused' && task.lease_token === null && task.lease_until === null, 'MATERIAL_APPLICATION_CHILD_BUSY');
    }
    const evidence = this.host.compileImpactEvidence(projectId, id), old = impactEvidence(this.db, row);
    if (old) { need(same(old, evidence), 'MATERIAL_IMPACT_EVIDENCE_CHANGED'); return this.get(projectId, id); }
    const now = this.host.now(); need(integer(now));
    this.db.prepare('INSERT INTO material_application_evidence VALUES(?,?,?,?,?)')
      .run(id, projectId, bounded(evidence, 65536), evidence.hash, now);
    updateState(this.db, row, 'running', null, now);
    return this.get(projectId, id);
  }
  pause(projectId: string, id: string, reason = 'user-paused', expected?: MaterialApplicationExpectation): MaterialApplication {
    this.write(); const row = this.own(projectId, id, expected);
    if (row.status === 'running') {
      this.stopChildren(projectId, id, 'pause', reason);
      updateState(this.db, row, 'paused', reason, this.host.now());
    }
    return this.get(projectId, id);
  }
  cancel(projectId: string, id: string, expected?: MaterialApplicationExpectation): MaterialApplication {
    this.write(); const row = this.own(projectId, id, expected);
    if (row.status !== 'cancelled' && row.status !== 'applied') {
      this.stopChildren(projectId, id, 'cancel', 'user-cancelled');
      updateState(this.db, row, 'cancelled', 'user-cancelled', this.host.now());
    }
    return this.get(projectId, id);
  }
  resume(projectId: string, id: string, expected?: MaterialApplicationExpectation): MaterialApplication {
    this.write(); const row = this.own(projectId, id, expected);
    need(['running', 'paused', 'blocked'].includes(String(row.status)), 'MATERIAL_APPLICATION_NOT_RESUMABLE');
    const all = this.history(projectId, id), header = headerFor(row); assertCurrent(this.db, row); assertBillingHistory(this.db, header);
    const evidence = impactEvidence(this.db, row);
    const writer = all.at(-1);
    if (writer?.kind === 'write') {
      need(evidence && !loadMaterialApplicationAdoption(this.db, projectId, id)?.publication, 'MATERIAL_APPLICATION_NOT_RESUMABLE');
      const child = this.db.prepare('SELECT status FROM jobs WHERE project_id=? AND id=?').get(projectId, writer.childId);
      need(child && ['queued', 'running', 'paused', 'blocked'].includes(String(child.status)), 'MATERIAL_APPLICATION_CHILD_NOT_RESUMABLE');
      if (row.status === 'running' && ['queued', 'running'].includes(String(child.status))) return this.get(projectId, id);
      need(materialApplicationUsage(this.db, projectId, header.taskId).pendingRequests === 0, 'MATERIAL_APPLICATION_SETTLEMENT_PENDING');
      updateState(this.db, row, 'running', null, this.host.now());
      if (['paused', 'blocked'].includes(String(child.status))) this.host.resumeWriter(projectId, writer.childId);
      return this.get(projectId, id);
    }
    if (evidence) {
      this.host.replayImpactEvidence(evidence);
      need(materialApplicationUsage(this.db, projectId, header.taskId).pendingRequests === 0, 'MATERIAL_APPLICATION_SETTLEMENT_PENDING');
      if (row.status !== 'running') updateState(this.db, row, 'running', null, this.host.now());
      return this.get(projectId, id);
    }
    need(all.length > 0, 'MATERIAL_IMPACT_EVIDENCE_INCOMPLETE');
    const childId = all.at(-1)!.childId, child = this.db.prepare('SELECT status FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, childId);
    need(child && ['queued', 'running', 'paused', 'blocked'].includes(String(child.status)), 'MATERIAL_APPLICATION_CHILD_NOT_RESUMABLE');
    if (row.status === 'running' && ['queued', 'running'].includes(String(child.status))) return this.get(projectId, id);
    // Reopening an already-paid result is local work. Only a new request may
    // consume the remaining request/token allowance; unknown usage also stops
    // there, without erasing the recoverability of a closed successful result.
    need(materialApplicationUsage(this.db, projectId, header.taskId).pendingRequests === 0, 'MATERIAL_APPLICATION_SETTLEMENT_PENDING');
    updateState(this.db, row, 'running', null, this.host.now());
    if (['paused', 'blocked'].includes(String(child.status))) this.host.resumeReview(projectId, childId);
    return this.get(projectId, id);
  }
}
/** Retained anchors are intentionally neither deleted nor made executable by
 * restoration. Their independent bills remain chargeable when owner/step is absent. */
export function restoreMaterialApplications(db: DatabaseSync, projectId: string, epoch: number, now: number) {
  need(db.isTransaction);
  for (const row of db.prepare('SELECT * FROM material_applications WHERE project_id=?').all(projectId))
    updateState(db, row, row.status === 'applied' ? 'applied' : row.status === 'cancelled' ? 'cancelled' : 'paused',
      row.status === 'applied' ? null : 'material-application-restored', now, epoch);
}
export function pauseMaterialApplicationsForArchive(db: DatabaseSync, projectId: string, now: number) {
  need(db.isTransaction);
  for (const row of db.prepare("SELECT * FROM material_applications WHERE project_id=? AND status='running'").all(projectId))
    updateState(db, row, 'paused', 'project-archived', now);
}
/** Child validators separately prove their actual source/raw/delivery/billing
 * history. This validator verifies ownership and immutable cross-row binding. */
export function validateMaterialApplicationArchive(db: DatabaseSync, projectId: string) {
  for (const row of db.prepare('SELECT * FROM material_application_anchors WHERE project_id=?').all(projectId)) {
    const s = step(row); need(s.ordinal === 0 && s.kind === 'review' || s.ordinal === 1 && s.kind === 'write'); validateAnchorBills(db, s);
  }
  for (const row of db.prepare("SELECT snapshot FROM billing_requests WHERE project_id=? AND json_extract(snapshot,'$.subject.materialApplication') IS NOT NULL").iterate(projectId)) {
    const stored = parse<{ version: string }>(row.snapshot);
    if (stored.version === 'billing-request-v10') {
      validateBillingSnapshotV10(stored); const bill = stored as BillingSnapshotV10;
      const owner = db.prepare('SELECT * FROM material_applications WHERE project_id=? AND id=?')
        .get(projectId, bill.subject.applicationId);
      // A retained bill remains valid without replaceable execution/owner rows.
      // Existing ownership must still agree; this does not authorize a retry.
      if (owner) need(same(bill.subject.materialApplication, marker(headerFor(owner))), 'MATERIAL_APPLICATION_BILLING_CHANGED');
      continue;
    }
    const bill = parse<{ subject: { kind: string; taskId: string; materialApplication: MaterialApplicationBilling } }>(row.snapshot);
    need(bill.subject.kind === 'book-review');
    const anchor = db.prepare("SELECT * FROM material_application_anchors WHERE project_id=? AND kind='review' AND child_id=?").get(projectId, bill.subject.taskId);
    // An independent orphan bill is valid evidence and still costs money. When
    // its retained anchor exists, both accounts of ownership must agree.
    if (anchor) need(same(bill.subject.materialApplication, marker(step(anchor).payload.header)), 'MATERIAL_APPLICATION_BILLING_CHANGED');
  }
  for (const row of db.prepare('SELECT * FROM material_applications WHERE project_id=?').all(projectId)) {
    need(row.lease_token === null && row.lease_until === null, 'MATERIAL_APPLICATION_ARCHIVE_LEASE');
    const header = headerFor(row), source = sourceFor(row, header); parentFor(db, header, source);
    const retained = readMaterialApplicationAdoption(db, projectId, header.applicationId);
    const missingAdoptionHistory = retained && !materialApplicationAdoptionHistoryPresent(db, retained);
    const local = missingAdoptionHistory ? steps(db, projectId, header.applicationId) : completeHistory(db, row), evidence = impactEvidence(db, row);
    need(source.chapterCount > 0 || evidence, 'MATERIAL_IMPACT_EVIDENCE_INCOMPLETE');
    if (missingAdoptionHistory) {
      need(retained.version === 'material-application-adoption-v2' && same(retained.source, source)
        && retained.parentTaskId === header.taskId && ['paused', 'cancelled', 'blocked'].includes(String(row.status))
        && !db.prepare('SELECT 1 FROM material_application_publications WHERE project_id=? AND application_id=?').get(projectId, header.applicationId),
      'MATERIAL_APPLICATION_HISTORY_MISSING');
      const anchors = steps(db, projectId, header.applicationId, true);
      for (const s of local) {
        need(anchors.some(anchor => same(anchor, s)), 'MATERIAL_APPLICATION_HISTORY_MISSING');
        if (s.kind === 'review') validateChild(db, s, source);
      }
    } else for (const s of local) validateChild(db, s, source);
    const record = missingAdoptionHistory ? null : loadMaterialApplicationAdoption(db, projectId, header.applicationId);
    need((row.status === 'applied') === Boolean(record?.publication), 'MATERIAL_APPLICATION_PUBLICATION_REQUIRED');
  }
  for (const row of db.prepare('SELECT id,basis FROM book_review_tasks WHERE project_id=?').all(projectId)) {
    const basis = parse<Record<string, unknown>>(row.basis);
    if (basis.version === 'book-review-basis-v3' || Object.hasOwn(basis, 'materialImpact')) {
      const anchor = anchorFor(db, projectId, 'review', String(row.id)); need(anchor, 'MATERIAL_APPLICATION_HISTORY_MISSING');
      const owner = rowFor(db, projectId, anchor.applicationId); validateChild(db, anchor, sourceFor(owner));
    }
  }
}
