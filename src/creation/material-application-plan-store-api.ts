import type { ModelRequestMetadata } from '../core/model-usage.js';
import type { MaterialApplicationStoreApi } from './material-application-store-api.js';
import type { MaterialApplicationPlanPersistence } from './material-application-plan-persistence.js';
import type { MaterialApplicationPlanLease } from './material-application-plan-types.js';

/** Local execution host only. Models cannot submit accounting or request tickets. */
export interface MaterialApplicationPlanStoreApi extends Pick<MaterialApplicationStoreApi, 'getMaterialApplication'> {
  claimMaterialApplicationPlan: MaterialApplicationPlanPersistence['claim'];
  heartbeatMaterialApplicationPlan: MaterialApplicationPlanPersistence['heartbeat'];
  pauseOwnedMaterialApplicationPlan: MaterialApplicationPlanPersistence['pauseLease'];
  prepareMaterialApplicationPlan: MaterialApplicationPlanPersistence['prepare'];
  getMaterialApplicationPlanProgress: MaterialApplicationPlanPersistence['progress'];
  getMaterialApplicationPlanHistory: MaterialApplicationPlanPersistence['history'];
  beginMaterialApplicationPlanRequest(lease: MaterialApplicationPlanLease, scopeId: string, metadata: ModelRequestMetadata): ReturnType<MaterialApplicationPlanPersistence['beginRequest']>;
  getMaterialApplicationPlanRecoverableResult: MaterialApplicationPlanPersistence['recoverableRequest'];
  getMaterialApplicationPlanRequest: MaterialApplicationPlanPersistence['request'];
  recordMaterialApplicationPlanDelivery: MaterialApplicationPlanPersistence['recordDelivery'];
  recordMaterialApplicationPlanReceivedOutput: MaterialApplicationPlanPersistence['receiveRaw'];
  getMaterialApplicationPlanReceivedOutput: MaterialApplicationPlanPersistence['receivedOutput'];
  observeMaterialApplicationPlanRequest: MaterialApplicationPlanPersistence['observe'];
  settleMaterialApplicationPlanRequest: MaterialApplicationPlanPersistence['settle'];
  closeMaterialApplicationPlanRequest: MaterialApplicationPlanPersistence['close'];
  adoptMaterialApplicationPlan(lease: MaterialApplicationPlanLease, scopeId: string, requestId: string, submission: unknown): ReturnType<MaterialApplicationPlanPersistence['adopt']>;
  validateMaterialApplicationPlanSubmission(lease: MaterialApplicationPlanLease, scopeId: string, value: unknown): unknown;
}
