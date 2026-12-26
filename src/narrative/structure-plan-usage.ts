import type { DatabaseSync } from 'node:sqlite';
import { BillingPersistence } from '../billing/persistence.js';
import { structurePlanBillingPredicate } from '../billing/structure-plan-predicate.js';
import { DomainError } from '../core/domain.js';
import type { ModelUsageSummary } from '../core/model-usage.js';

/** One selection of independent request IDs, including displaced writer bills.
 * The retained adoption anchor is attribution, never execution authority. */
export function structurePlanUsage(db: DatabaseSync, projectId: string, taskId: string): ModelUsageSummary {
  const usage: ModelUsageSummary = { totalRequests: 0, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 0, knownOutputTokens: 0 };
  const billing = new BillingPersistence(db);
  for (const row of db.prepare(`SELECT request_id FROM billing_requests WHERE project_id=? AND ${structurePlanBillingPredicate(true)}`)
    .iterate(projectId, taskId, taskId)) {
    const bill = billing.get(String(row.request_id)); usage.totalRequests++;
    if (bill.status === 'pending') usage.pendingRequests++;
    else if (bill.usage.status === 'unknown') usage.unknownRequests++;
    if (bill.usage.status === 'known') { usage.knownInputTokens += bill.usage.inputTokens; usage.knownOutputTokens += bill.usage.outputTokens; }
  }
  if (!Object.values(usage).every(value => Number.isSafeInteger(value) && value >= 0))
    throw new DomainError('STRUCTURE_PLAN_USAGE_INVALID', 'The retained planning and writer usage exceeds its supported integer range.');
  return usage;
}
