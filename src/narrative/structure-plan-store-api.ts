import type { ModelRequestMetadata } from '../core/model-usage.js';
import type { StructurePlanPersistence } from './structure-plan-persistence.js';
import type { StructurePlanLease } from './structure-plan-types.js';
export interface StructurePlanStoreApi {
  getStructurePlanTaskIdForWriter(projectId: string, jobId: string): string | null;
  createStructurePlan: StructurePlanPersistence['create']; getStructurePlan: StructurePlanPersistence['get'];
  getStructurePlanByRequestId: StructurePlanPersistence['find']; syncStructurePlan: StructurePlanPersistence['sync'];
  getStructurePlanUsage: StructurePlanPersistence['usage'];
  listStructurePlans: StructurePlanPersistence['list']; resumeStructurePlan: StructurePlanPersistence['resume'];
  pauseStructurePlan: StructurePlanPersistence['pause']; cancelStructurePlan: StructurePlanPersistence['cancel'];
  claimStructurePlan: StructurePlanPersistence['claim']; heartbeatStructurePlan: StructurePlanPersistence['heartbeat'];
  pauseOwnedStructurePlan: StructurePlanPersistence['pauseLease']; prepareStructurePlan: StructurePlanPersistence['prepare'];
  getStructurePlanProgress: StructurePlanPersistence['progress']; getStructurePlanHistory: StructurePlanPersistence['history'];
  getStructurePlanRecoverableResult: StructurePlanPersistence['recoverableRequest']; getStructurePlanRequest: StructurePlanPersistence['request'];
  recordStructurePlanDelivery: StructurePlanPersistence['recordDelivery']; recordStructurePlanReceivedOutput: StructurePlanPersistence['receiveRaw'];
  getStructurePlanReceivedOutput: StructurePlanPersistence['receivedOutput']; observeStructurePlanRequest: StructurePlanPersistence['observe'];
  settleStructurePlanRequest: StructurePlanPersistence['settle']; closeStructurePlanRequest: StructurePlanPersistence['close'];
  beginStructurePlanRequest(lease: StructurePlanLease, scopeId: string, metadata: ModelRequestMetadata): ReturnType<StructurePlanPersistence['beginRequest']>;
  adoptStructurePlan(lease: StructurePlanLease, scopeId: string, requestId: string, submission: unknown): ReturnType<StructurePlanPersistence['adopt']>;
  validateStructurePlanSubmission(lease: StructurePlanLease, scopeId: string, value: unknown): unknown;
  applyStructurePlan: StructurePlanPersistence['apply']; getStructurePlanAdoption: StructurePlanPersistence['adoption'];
}
