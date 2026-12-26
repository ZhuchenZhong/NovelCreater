import { billingFail, validateBillingSnapshotV11 } from '../billing/domain.js';
import type { BillingSnapshotV11, StructurePlanBillingSubject } from '../billing/types.js';
import { validateModelMetadata } from '../core/model-usage.js';
import type { ModelRequestMetadata } from '../core/model-usage.js';
import { hashNarrativeValue as hash } from './planning.js';
import type { StructurePlanRequestBinding } from './structure-plan-types.js';

/** Immutable ownership only. Usage and prices still come from the provider's
 * invocation observer; neither the planner nor the writer reports a second bill. */
export function createStructurePlanBillingSnapshot(input: {
  requestId: string; projectId: string; projectTitle: string; createdAt: number;
  metadata: ModelRequestMetadata; subject: StructurePlanBillingSubject;
}): BillingSnapshotV11 {
  validateModelMetadata(input.metadata); if (!input.metadata.billing) billingFail();
  const value: BillingSnapshotV11 = { version: 'billing-request-v11', id: input.requestId,
    projectId: input.projectId, projectTitle: input.projectTitle, createdAt: input.createdAt,
    connectionId: input.metadata.connectionId, modelId: input.metadata.modelId,
    protocol: input.metadata.protocol, billing: input.metadata.billing, subject: input.subject };
  validateBillingSnapshotV11(value); return structuredClone(value);
}

export function structurePlanBillingSnapshot(binding: StructurePlanRequestBinding, createdAt: number, projectTitle: string): BillingSnapshotV11 {
  return createStructurePlanBillingSnapshot({ requestId: binding.requestId, projectId: binding.projectId, projectTitle, createdAt,
    metadata: binding.metadata, subject: { kind: 'structure-plan', taskId: binding.taskId, basisHash: binding.header.basisHash,
      scopeId: binding.scopeId, scopeHash: binding.scopeHash, bindingHash: hash(binding), policyHash: hash(binding.header.budget), stage: 'plan' } });
}
