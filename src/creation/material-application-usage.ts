import type { DatabaseSync } from 'node:sqlite';
import { BillingPersistence } from '../billing/persistence.js';
import type { ModelUsageSummary } from '../core/model-usage.js';
import { DomainError } from '../core/validation.js';

/** One selection of independent billing request IDs deduplicates parent calls,
 * retained child anchors, and orphan application markers. This helper does not
 * load candidate/application history or grant any execution permission. */
export function materialApplicationUsage(db: DatabaseSync, projectId: string, parentTaskId: string): ModelUsageSummary {
  const usage: ModelUsageSummary = { totalRequests: 0, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 0, knownOutputTokens: 0 };
  const billing = new BillingPersistence(db);
  for (const row of db.prepare(`SELECT b.request_id FROM billing_requests b WHERE b.project_id=? AND (
    (json_extract(b.snapshot,'$.version')='billing-request-v9' AND json_extract(b.snapshot,'$.subject.kind')='creation-update' AND json_extract(b.snapshot,'$.subject.taskId')=?) OR
    (json_extract(b.snapshot,'$.subject.materialApplication.version')='material-application-billing-v1' AND json_extract(b.snapshot,'$.subject.materialApplication.taskId')=?) OR EXISTS (
      SELECT 1 FROM material_application_anchors a WHERE a.project_id=b.project_id AND a.parent_task_id=? AND (
       (a.kind='review' AND json_extract(b.snapshot,'$.subject.kind')='book-review' AND json_extract(b.snapshot,'$.subject.taskId')=a.child_id) OR
       (a.kind='write' AND json_extract(b.snapshot,'$.version') IN ('billing-request-v1','billing-request-v7','billing-request-v8') AND json_extract(b.snapshot,'$.jobId')=a.child_id))))`)
    .iterate(projectId, parentTaskId, parentTaskId, parentTaskId)) {
    const bill = billing.get(String(row.request_id)); usage.totalRequests++;
    if (bill.status === 'pending') usage.pendingRequests++;
    else if (bill.usage.status === 'unknown') usage.unknownRequests++;
    if (bill.usage.status === 'known') { usage.knownInputTokens += bill.usage.inputTokens; usage.knownOutputTokens += bill.usage.outputTokens; }
  }
  if (!Object.values(usage).every(value => Number.isSafeInteger(value) && value >= 0))
    throw new DomainError('MATERIAL_APPLICATION_USAGE_INVALID', 'The retained model usage exceeds its supported integer range.');
  return usage;
}
