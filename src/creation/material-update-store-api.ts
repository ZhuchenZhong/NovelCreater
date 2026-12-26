import type { MaterialUpdateTaskPersistence } from './material-update-task-persistence.js';
import type { MaterialUpdateExpectation, MaterialUpdateLease, MaterialUpdateTask } from './material-update-task-types.js';
import type { CreationMaterialChange } from './material-change-types.js';
import type { CreationMaterialUpdateInput, CreationMaterialUpdateScope } from './material-update-types.js';
import type { UpdatedCreationDesignRef } from './types.js';
import type { MaterialUpdateDesignEvidence, MaterialUpdateIntakeEvidence } from './material-update-design.js';
import type { MaterialUpdateApplicationInput } from './material-update-application.js';

/** Trusted local host API. Execution tickets and frozen raw outputs are never
 * model tools or browser-supplied accounting records. */
export interface MaterialUpdateStoreApi {
  prepareMaterialUpdateInput(projectId: string, input: { changes: CreationMaterialChange[]; intent: string; scope: CreationMaterialUpdateScope }): CreationMaterialUpdateInput;
  createMaterialUpdateTask: MaterialUpdateTaskPersistence['create'];
  findMaterialUpdateTask: MaterialUpdateTaskPersistence['find'];
  /** Read-only lookup for retrying a host request after the official basis changed. */
  getMaterialUpdateTaskByRequestId: MaterialUpdateTaskPersistence['byRequestId'];
  getMaterialUpdateTask: MaterialUpdateTaskPersistence['get'];
  listMaterialUpdateTasks: MaterialUpdateTaskPersistence['list'];
  claimMaterialUpdateTask: MaterialUpdateTaskPersistence['claim'];
  heartbeatMaterialUpdateTask: MaterialUpdateTaskPersistence['heartbeat'];
  pauseMaterialUpdateTask: MaterialUpdateTaskPersistence['pause'];
  pauseOwnedMaterialUpdateTask: MaterialUpdateTaskPersistence['pauseLease'];
  pauseQueuedMaterialUpdateTask(projectId: string, taskId: string, expectedFence: number, generation: number, reason: string): MaterialUpdateTask | null;
  resumeMaterialUpdateTask: MaterialUpdateTaskPersistence['resume'];
  cancelMaterialUpdateTask: MaterialUpdateTaskPersistence['cancel'];
  prepareMaterialUpdateWork: MaterialUpdateTaskPersistence['prepare'];
  getMaterialUpdateWork: MaterialUpdateTaskPersistence['input'];
  getMaterialUpdateHistory: MaterialUpdateTaskPersistence['history'];
  resolveMaterialUpdateConflict(projectId: string, taskId: string, input: { requestId: string; expected: MaterialUpdateExpectation; value: unknown }): MaterialUpdateTask;
  validateMaterialUpdateSubmission(lease: MaterialUpdateLease, scopeId: string, value: unknown): unknown;
  beginMaterialUpdateRequest: MaterialUpdateTaskPersistence['beginRequest'];
  recordMaterialUpdateDelivery: MaterialUpdateTaskPersistence['recordDelivery'];
  recordReceivedMaterialUpdateOutput: MaterialUpdateTaskPersistence['receiveRaw'];
  observeMaterialUpdateRequest: MaterialUpdateTaskPersistence['observe'];
  settleMaterialUpdateRequest: MaterialUpdateTaskPersistence['settle'];
  closeMaterialUpdateRequest: MaterialUpdateTaskPersistence['close'];
  getRecoverableMaterialUpdateRequest: MaterialUpdateTaskPersistence['recoverableRequest'];
  adoptMaterialUpdateResult: MaterialUpdateTaskPersistence['adopt'];
  getMaterialUpdateCandidate: MaterialUpdateTaskPersistence['candidate'];
  /** Read-only provenance inspection; never switches the active design. */
  getMaterialUpdateDesignEvidence(projectId: string, ref: UpdatedCreationDesignRef): MaterialUpdateDesignEvidence;
  getMaterialUpdateIntakeEvidence(projectId: string, taskId: string): MaterialUpdateIntakeEvidence;
  /** Freeze actual official sources for impact/planning; grants no activation. */
  prepareMaterialUpdateApplication(projectId: string, ref: UpdatedCreationDesignRef): MaterialUpdateApplicationInput;
  getMaterialUpdateProgress: MaterialUpdateTaskPersistence['progress'];
  listMaterialUpdateRequests: MaterialUpdateTaskPersistence['requests'];
  getReceivedMaterialUpdateOutput: MaterialUpdateTaskPersistence['receivedOutput'];
}
