import type { NovelStoreApi } from '../core/store-api.js';
import type { BookCompletionExpectation } from '../book-closure/completion-types.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import type { ConnectionStore } from './connection-store.js';
import type { ChatGptConnectionStore } from './chatgpt-connections.js';
import type { CopilotConnectionStore } from './copilot-connections.js';
import type { BookCompletionRunner } from './book-completion-runner.js';
import { taskConnectionRecovery } from './task-connection-recovery.js';

export function bookCompletionConnectionRecovery(host: {
  store: NovelStoreApi; runner: BookCompletionRunner; connections: ConnectionStore;
  chatgpt?: ChatGptConnectionStore; copilot?: CopilotConnectionStore;
  assertIdle(projectId: string): void;
}) {
  return taskConnectionRecovery<BookCompletionExpectation>({ ...host,
    view(projectId, taskId) {
      const task = host.store.getBookCompletion(projectId, taskId);
      return { active: host.runner.isActive(taskId) || task.status === 'running', terminal: ['completed', 'cancelled'].includes(task.status),
        expectation: { fence: task.fence, generation: task.generation }, state: hash(task) };
    },
    evidence: (projectId, taskId) => host.store.getBookCompletionConnectionRecoveryEvidence(projectId, taskId),
    codes: { unsupported: 'BOOK_COMPLETION_CONNECTION_UNSUPPORTED', ownerChanged: 'BOOK_COMPLETION_OWNER_CHANGED',
      notRestorable: 'BOOK_COMPLETION_CONNECTION_NOT_RESTORABLE', mismatch: 'BOOK_COMPLETION_CONNECTION_MISMATCH',
      versionExhausted: 'BOOK_COMPLETION_CONNECTION_VERSION_EXHAUSTED' },
  });
}
