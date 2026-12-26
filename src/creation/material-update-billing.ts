import { billingFail, validateBillingSnapshotV9 } from '../billing/domain.js';
import type { BillingSnapshotV9, CreationUpdateBillingSubject } from '../billing/types.js';
import { validateModelMetadata } from '../core/model-usage.js';
import type { ModelRequestMetadata } from '../core/model-usage.js';

export interface CreationMaterialUpdateBillingSnapshotInput {
  requestId: string; projectId: string; projectTitle: string; createdAt: number;
  metadata: ModelRequestMetadata;
  /** Resolved by the host from the admitted scope and exact outbound binding. */
  subject: CreationUpdateBillingSubject;
}

/** Build the immutable owner snapshot before dispatch. This does not authorize
 * execution or supply usage/cost; those remain observations of the actual call. */
export function createCreationMaterialUpdateBillingSnapshot(input: CreationMaterialUpdateBillingSnapshotInput): BillingSnapshotV9 {
  validateModelMetadata(input.metadata);
  if (!input.metadata.billing) billingFail();
  const snapshot: BillingSnapshotV9 = {
    version: 'billing-request-v9', id: input.requestId, projectId: input.projectId,
    projectTitle: input.projectTitle, subject: input.subject,
    connectionId: input.metadata.connectionId, modelId: input.metadata.modelId,
    protocol: input.metadata.protocol, createdAt: input.createdAt, billing: input.metadata.billing,
  };
  validateBillingSnapshotV9(snapshot);
  // Persisted JSON is the canonical optional-field shape used by BillingPersistence.
  return JSON.parse(JSON.stringify(snapshot)) as BillingSnapshotV9;
}
