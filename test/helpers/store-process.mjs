import { existsSync, writeSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { NovelStore } from '../../dist/core/store.js';

// This child uses the real store. Only time and a precise process-kill barrier are synthetic.
const [mode, databasePath, serialized] = process.argv.slice(2);
const input = JSON.parse(serialized);
const emit = (message) => writeSync(1, `${JSON.stringify(message)}\n`);
const options = {
  now: () => input.now,
  onCommitStage(stage) {
    if (stage !== input.barrier) return;
    emit({ type: 'barrier', stage });
    // No catch/finally/close runs when the parent terminates this process.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
    throw new Error('The kill barrier must never resume');
  },
  onSnapshotRead() {
    if (!input.readRelease) return;
    emit({ type: 'barrier', stage: 'after-first-read' });
    const end = Date.now() + 8_000;
    while (!existsSync(input.readRelease)) {
      if (Date.now() > end) throw new Error('Read barrier timed out');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  },
};
const store = new NovelStore(databasePath, options);

process.once('message', (message) => {
  if (message?.type !== 'go') throw new Error('Expected explicit parent release');
  try {
    if (mode === 'claim') {
      const lease = store.claimJob(input.projectId, input.jobId, input.leaseMs);
      emit({ type: 'result', ok: true, lease });
    } else if (mode === 'commit') {
      const result = store.commitCandidate(input.lease, {
        candidateId: input.candidateId,
        operationId: input.operationId,
      });
      emit({ type: 'result', ok: true, result });
    } else if (mode === 'structure-publish') {
      const result = store.publishStructureRevision(input.projectId, input.preparationId, input.manifestHash);
      emit({ type: 'result', ok: true, result });
    } else if (mode === 'snapshot') {
      emit({ type: 'result', ok: true, snapshot: store.getRunSnapshot(input.projectId, input.jobId) });
    } else if (mode === 'inspect') {
      const snapshot = {
        project: store.getProject(input.projectId),
        job: store.getJob(input.projectId, input.jobId),
        canon: store.getCanon(input.projectId),
        accepted: store.listAccepted(input.projectId),
        events: store.getEvents(input.projectId, input.jobId),
        candidate: input.candidateId ? store.getCandidate(input.projectId, input.candidateId) : null,
        checks: input.candidateId ? store.getChecks(input.projectId, input.candidateId) : [],
      };
      const verification = new DatabaseSync(databasePath, { readOnly: true });
      const integrity = verification.prepare('PRAGMA integrity_check').all();
      verification.close();
      emit({ type: 'result', ok: true, snapshot, integrity });
    } else {
      throw new Error(`Unknown child mode: ${mode}`);
    }
  } catch (error) {
    emit({ type: 'result', ok: false, error: {
      name: error?.name, code: error?.code, message: error?.message ?? String(error),
    } });
  } finally {
    store.close();
    if (process.connected) process.disconnect();
  }
});

emit({ type: 'ready' });
