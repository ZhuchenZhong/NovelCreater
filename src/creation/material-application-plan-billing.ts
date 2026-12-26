import { billingFail, validateBillingSnapshotV10 } from '../billing/domain.js';
import type { BillingSnapshotV10, MaterialApplicationPlanBillingSubject } from '../billing/types.js';
import { validateModelMetadata } from '../core/model-usage.js';
import type { ModelRequestMetadata } from '../core/model-usage.js';

export interface MaterialApplicationPlanBillingSnapshotInput {
  requestId: string; projectId: string; projectTitle: string; createdAt: number;
  metadata: ModelRequestMetadata;
  /** Host-derived from the immutable application header and actual binding. */
  subject: MaterialApplicationPlanBillingSubject;
}

/** Reserve ownership before dispatch. Usage and cost still come only from the
 * shared invocation observer; this snapshot grants no execution authority. */
export function createMaterialApplicationPlanBillingSnapshot(input: MaterialApplicationPlanBillingSnapshotInput): BillingSnapshotV10 {
  validateModelMetadata(input.metadata);
  if (!input.metadata.billing) billingFail();
  const value: BillingSnapshotV10 = {
    version: 'billing-request-v10', id: input.requestId, projectId: input.projectId,
    projectTitle: input.projectTitle, subject: input.subject, connectionId: input.metadata.connectionId,
    modelId: input.metadata.modelId, protocol: input.metadata.protocol, createdAt: input.createdAt,
    billing: input.metadata.billing,
  };
  validateBillingSnapshotV10(value);
  return JSON.parse(JSON.stringify(value)) as BillingSnapshotV10;
}
