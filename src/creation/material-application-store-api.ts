import type { MaterialApplicationPersistence } from './material-application-persistence.js';
import type { MaterialApplication, MaterialApplicationVerificationRetry, MaterialApplicationVerificationRetryState } from './material-application-types.js';

/** Local host only. Sources and child creation come from retained authority;
 * retry identifiers only select an existing, fully verified writing attempt. */
export interface MaterialApplicationStoreApi {
  createMaterialApplication: MaterialApplicationPersistence['create'];
  getMaterialApplication: MaterialApplicationPersistence['get'];
  findMaterialApplication: MaterialApplicationPersistence['find'];
  listMaterialApplications: MaterialApplicationPersistence['list'];
  getMaterialApplicationHistory: MaterialApplicationPersistence['history'];
  sealMaterialApplicationImpact: MaterialApplicationPersistence['sealImpact'];
  pauseMaterialApplication: MaterialApplicationPersistence['pause'];
  resumeMaterialApplication: MaterialApplicationPersistence['resume'];
  cancelMaterialApplication: MaterialApplicationPersistence['cancel'];
  getMaterialApplicationVerificationRetry(projectId: string, taskId: string): MaterialApplicationVerificationRetryState | null;
  findMaterialApplicationVerificationRetry(projectId: string, taskId: string, expected: MaterialApplicationVerificationRetry): MaterialApplication | null;
  retryMaterialApplicationVerification(projectId: string, taskId: string, expected: MaterialApplicationVerificationRetry): MaterialApplication;
}
