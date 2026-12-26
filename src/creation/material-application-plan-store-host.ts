import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/validation.js';
import { BillingPersistence } from '../billing/persistence.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { inspectMaterialApplicationPlanDelivery, validateStoredMaterialApplicationPlanDelivery } from '../agent/material-application-plan-wire.js';
import { MaterialApplicationPersistence } from './material-application-persistence.js';
import { materialApplicationUsage } from './material-application-usage.js';
import { createMaterialApplicationPlanBillingSnapshot } from './material-application-plan-billing.js';
import { createMaterialApplicationPlanCatalogReader } from './material-application-plan-catalog.js';
import type { MaterialApplicationPlanningSource } from './material-application-plan-source.js';
import { MaterialApplicationPlanWorkflow } from './material-application-plan-workflow.js';
import type { MaterialApplicationPlanHost, MaterialApplicationPlanRequestBinding } from './material-application-plan-types.js';

export function materialApplicationPlanBillingSnapshot(binding: MaterialApplicationPlanRequestBinding, createdAt: number, projectTitle: string) {
  const header = binding.header;
  return createMaterialApplicationPlanBillingSnapshot({ requestId: binding.requestId, projectId: binding.projectId, projectTitle,
    createdAt, metadata: binding.metadata, subject: { kind: 'material-application-plan', applicationId: binding.applicationId,
      taskId: binding.taskId, scopeId: binding.scopeId, scopeHash: binding.scopeHash, bindingHash: hash(binding),
      evidenceHash: binding.evidenceHash, stage: 'plan', materialApplication: { version: 'material-application-billing-v1',
        applicationId: header.applicationId, taskId: header.taskId, applicationHash: header.applicationHash,
        sourceBasisHash: header.sourceBasisHash, parentPolicyHash: header.parent.policyHash } } });
}

/** Per Store transaction or archive replay only. Immutable source caches never
 * conceal mutable owner/fence/generation state. Write hooks fail closed. */
export function createMaterialApplicationPlanReadHost(db: DatabaseSync): MaterialApplicationPlanHost & {
  planningSource(projectId: string, applicationId: string): MaterialApplicationPlanningSource;
} {
  const write = (): never => { throw new DomainError('MATERIAL_APPLICATION_PLAN_READ_ONLY', 'Historical planning replay cannot execute or purchase requests.'); };
  const applications = new MaterialApplicationPersistence(db, { now: write, generation: write, assertAvailable: write,
    prepare: write, createReview: write, stopReview: write, resumeReview: write, stopWriter: write, resumeWriter: write, compileImpactEvidence: write, replayImpactEvidence: write });
  const billing = new BillingPersistence(db), workflows = new Map<string, MaterialApplicationPlanWorkflow>();
  const catalogReader = createMaterialApplicationPlanCatalogReader(db);
  const workflow = (projectId: string, applicationId: string) => {
    const key = JSON.stringify([projectId, applicationId]); let value = workflows.get(key);
    if (!value) { value = new MaterialApplicationPlanWorkflow(() => catalogReader.catalog(projectId, applicationId)); workflows.set(key, value); }
    return value;
  };
  return { now: write, generation: write, assertAvailable: write, planningSource: catalogReader.source,
    application: (projectId, applicationId) => applications.get(projectId, applicationId),
    nextWork: (app, prior) => workflow(app.projectId, app.id).nextWork(app, prior),
    validateSubmission: (app, scope, value, prior) => workflow(app.projectId, app.id).validateSubmission(app, scope, value, prior),
    checkpoint: (app, prior) => workflow(app.projectId, app.id).checkpoint(app, prior),
    validateDelivery: inspectMaterialApplicationPlanDelivery, validateStoredDelivery: validateStoredMaterialApplicationPlanDelivery,
    reserveBilling: write, observeBilling: write, settleBilling: write,
    validateBilling(binding, outcome) {
      const bill = billing.get(binding.requestId), expected = materialApplicationPlanBillingSnapshot(binding, bill.createdAt, bill.snapshot.projectTitle);
      if (hash(bill.snapshot) !== hash(expected)) throw new DomainError('MATERIAL_APPLICATION_PLAN_BILLING_MISMATCH', 'The retained bill differs from the actual planning request.');
      const owner = db.prepare('SELECT generation FROM material_applications WHERE project_id=? AND id=?').get(binding.projectId, binding.applicationId);
      const restored = owner && Number(owner.generation) !== binding.restorationGeneration;
      if (!(outcome === null && restored) && hash(bill.outcome) !== hash(outcome))
        throw new DomainError('MATERIAL_APPLICATION_PLAN_BILLING_MISMATCH', 'The retained request outcome differs from its bill.');
    },
    budgetUsage: (projectId, taskId) => materialApplicationUsage(db, projectId, taskId),
    requestReserved: write, outputRecorded: write, observationRecorded: write, requestSettled: write, accountingClosed: write,
  };
}
