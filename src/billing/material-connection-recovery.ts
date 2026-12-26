import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { BILLING_SOURCES, billingFail, billingInteger, billingText } from './domain.js';
import type { BillingMode, BillingSnapshotV1, BillingSource } from './types.js';

/** Historical routing evidence only. Old requests do not contain an API
 * endpoint or subscription account identity, and this grants no execution. */
export interface TaskConnectionRecoveryEvidence {
  targetConnectionId: string;
  latest: {
    requestId: string; source: BillingSource; mode: BillingMode; modelId: string;
    protocol: BillingSnapshotV1['protocol']; revision: number | null;
  } | null;
  /** Across all projects using this ID; null means no known historical version. */
  maxKnownRevision: number | null;
}
export type MaterialConnectionRecoveryEvidence = TaskConnectionRecoveryEvidence;
export type BookCompletionConnectionRecoveryEvidence = TaskConnectionRecoveryEvidence;

/** Three task-id parameters when retained anchors exist, otherwise two. Keep
 * recovery evidence and the cost center on the same independent ownership. */
export function materialUpdateBillingPredicate(hasAnchors: boolean): string {
  return `((json_extract(snapshot,'$.subject.kind')='creation-update' AND json_extract(snapshot,'$.subject.taskId')=?) OR
    (json_extract(snapshot,'$.subject.materialApplication.version')='material-application-billing-v1' AND json_extract(snapshot,'$.subject.materialApplication.taskId')=?)${hasAnchors ? ` OR EXISTS (
      SELECT 1 FROM material_application_anchors a WHERE a.project_id=billing_requests.project_id AND a.parent_task_id=? AND a.kind='write'
        AND json_extract(billing_requests.snapshot,'$.version') IN ('billing-request-v1','billing-request-v7','billing-request-v8')
        AND json_extract(billing_requests.snapshot,'$.jobId')=a.child_id)` : ''})`;
}

/** One parent-task parameter. Retained anchors include children removed by a
 * novel rollback; the independent billing ledger remains their cost history. */
export function bookCompletionBillingPredicate(): string {
  return `EXISTS (SELECT 1 FROM book_completion_anchors a
    WHERE a.project_id=billing_requests.project_id AND a.task_id=? AND (
      (a.kind='write' AND json_extract(billing_requests.snapshot,'$.version') IN ('billing-request-v1','billing-request-v7','billing-request-v8')
        AND json_extract(billing_requests.snapshot,'$.jobId')=a.child_id) OR
      (a.kind='review' AND json_extract(billing_requests.snapshot,'$.subject.kind')='book-review'
        AND json_extract(billing_requests.snapshot,'$.subject.taskId')=a.child_id)))`;
}

/** The Store proves the project/task/header binding before calling this reader.
 * Query only small metadata and one aggregate, never provider receipts or pages
 * of unrelated bills. Retained orphan bills participate in both queries. */
export function readMaterialConnectionRecoveryEvidence(db: DatabaseSync, projectId: string, taskId: string,
  targetConnectionId: string): MaterialConnectionRecoveryEvidence {
  if (!db.isTransaction) billingFail('MATERIAL_CONNECTION_RECOVERY_TRANSACTION_REQUIRED');
  for (const value of [projectId, taskId, targetConnectionId]) billingText(value, 200);
  const hasAnchors = !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='material_application_anchors'").get();
  return readConnectionRecoveryEvidence(db, projectId, targetConnectionId, materialUpdateBillingPredicate(hasAnchors),
    [taskId, taskId, ...(hasAnchors ? [taskId] : [])]);
}

export function readBookCompletionConnectionRecoveryEvidence(db: DatabaseSync, projectId: string, taskId: string,
  targetConnectionId: string): BookCompletionConnectionRecoveryEvidence {
  if (!db.isTransaction) billingFail('BOOK_COMPLETION_CONNECTION_RECOVERY_TRANSACTION_REQUIRED');
  for (const value of [projectId, taskId, targetConnectionId]) billingText(value, 200);
  return readConnectionRecoveryEvidence(db, projectId, targetConnectionId, bookCompletionBillingPredicate(), [taskId]);
}

function readConnectionRecoveryEvidence(db: DatabaseSync, projectId: string, targetConnectionId: string,
  ownership: string, ownershipArgs: SQLInputValue[]): TaskConnectionRecoveryEvidence {
  const row = db.prepare(`SELECT request_id,
      json_extract(snapshot,'$.billing.source') AS source, json_extract(snapshot,'$.billing.mode') AS mode,
      json_extract(snapshot,'$.modelId') AS model_id, json_extract(snapshot,'$.protocol') AS protocol,
      json_extract(snapshot,'$.billing.revision') AS revision
    FROM billing_requests WHERE project_id=? AND json_extract(snapshot,'$.connectionId')=?
      AND ${ownership} ORDER BY created_at DESC,request_id DESC LIMIT 1`)
    .get(projectId, targetConnectionId, ...ownershipArgs);
  let latest: TaskConnectionRecoveryEvidence['latest'] = null;
  if (row) {
    billingText(row.request_id, 200); billingText(row.model_id, 200);
    if (!BILLING_SOURCES.includes(row.source as BillingSource)
      || !['api', 'subscription', 'unknown'].includes(String(row.mode))
      || !['openai-completions', 'openai-responses', 'copilot-sdk'].includes(String(row.protocol))) billingFail();
    if (row.revision !== null) billingInteger(row.revision, 1);
    latest = { requestId: row.request_id, source: row.source as BillingSource, mode: row.mode as BillingMode,
      modelId: row.model_id, protocol: row.protocol as BillingSnapshotV1['protocol'], revision: row.revision as number | null };
  }
  const maximum = db.prepare(`SELECT MAX(json_extract(snapshot,'$.billing.revision')) AS revision
    FROM billing_requests WHERE json_extract(snapshot,'$.connectionId')=?`).get(targetConnectionId)!.revision;
  if (maximum !== null) billingInteger(maximum, 1);
  return { targetConnectionId, latest, maxKnownRevision: maximum as number | null };
}
