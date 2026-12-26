import type { NovelStoreApi } from '../core/store-api.js';
import type { ConnectionStore } from './connection-store.js';
import type { ChatGptConnectionStore } from './chatgpt-connections.js';
import type { CopilotConnectionStore } from './copilot-connections.js';
import type { MaterialApplicationRunner, MaterialWorkflowExpectation } from './material-application-runner.js';
import { taskConnectionRecovery } from './task-connection-recovery.js';

export function materialConnectionRecovery(host: {
  store: NovelStoreApi; runner: MaterialApplicationRunner; connections: ConnectionStore;
  chatgpt?: ChatGptConnectionStore; copilot?: CopilotConnectionStore;
  assertIdle(projectId: string): void;
}) {
  return taskConnectionRecovery<MaterialWorkflowExpectation>({ ...host,
    view(projectId, taskId) {
      const view = host.runner.view(projectId, taskId);
      return { active: view.active, terminal: ['applied', 'cancelled'].includes(view.application?.status ?? view.task.status), expectation: view.expectation };
    },
    evidence: (projectId, taskId) => host.store.getMaterialConnectionRecoveryEvidence(projectId, taskId),
    codes: { unsupported: 'MATERIAL_CONNECTION_UNSUPPORTED', ownerChanged: 'MATERIAL_WORKFLOW_OWNER_CHANGED',
      notRestorable: 'MATERIAL_CONNECTION_NOT_RESTORABLE', mismatch: 'MATERIAL_CONNECTION_MISMATCH', versionExhausted: 'MATERIAL_CONNECTION_VERSION_EXHAUSTED' },
  });
}
