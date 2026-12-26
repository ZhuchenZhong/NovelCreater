import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { BillingPersistence } from '../billing/persistence.js';
import { inspectStructurePlanDelivery, validateStoredStructurePlanDelivery } from '../agent/structure-plan-wire.js';
import { hashNarrativeValue as hash } from './planning.js';
import { structurePlanBillingSnapshot } from './structure-plan-billing.js';
import { structurePlanUsage } from './structure-plan-usage.js';
import { createStructurePlanSourceHost } from './structure-plan-source-host.js';
import type { StructurePlanHost } from './structure-plan-types.js';

/** One caller-owned transaction. Historical evidence replay cannot purchase,
 * renew, publish or recover execution authority. The live Store overrides writes. */
export function createStructurePlanReadHost(db: DatabaseSync): StructurePlanHost {
  const write = (): never => { throw new DomainError('STRUCTURE_PLAN_READ_ONLY', 'Historical structure planning cannot execute or purchase requests.'); };
  const billing = new BillingPersistence(db);
  return { ...createStructurePlanSourceHost(db), now: write, generation: write, assertAvailable: write, handoff: write, stopWriter: write, writerState: write,
    validateDelivery: inspectStructurePlanDelivery, validateStoredDelivery: validateStoredStructurePlanDelivery,
    reserveBilling: write, observeBilling: write, settleBilling: write,
    validateBilling(binding, outcome) {
      const bill = billing.get(binding.requestId), expected = structurePlanBillingSnapshot(binding, bill.createdAt, bill.snapshot.projectTitle);
      if (hash(bill.snapshot) !== hash(expected)) throw new DomainError('STRUCTURE_PLAN_BILLING_MISMATCH', 'The retained bill differs from the original structure planning request.');
      const task = db.prepare('SELECT generation FROM structure_plan_tasks WHERE project_id=? AND id=?').get(binding.projectId, binding.taskId);
      const restored = task && Number(task.generation) !== binding.restorationGeneration;
      if (!(outcome === null && restored) && hash(bill.outcome) !== hash(outcome))
        throw new DomainError('STRUCTURE_PLAN_BILLING_MISMATCH', 'The retained request outcome differs from its independent bill.');
    },
    budgetUsage: (projectId, taskId) => structurePlanUsage(db, projectId, taskId),
    requestReserved: write, outputRecorded: write, observationRecorded: write, requestSettled: write, accountingClosed: write,
  };
}
