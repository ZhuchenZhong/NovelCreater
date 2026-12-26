import { NovelStore } from '../../dist/core/store.js';
const [filename, file, fingerprint, barrier, scratchDirectory] = process.argv.slice(2);
const lock = new Int32Array(new SharedArrayBuffer(4));
const store = new NovelStore(filename, { onRestoreStage(stage) {
  if (stage === barrier) { process.send(stage); Atomics.wait(lock, 0, 0); }
} });
await store.restoreProjectBackupFile(file, { mode: 'replace', expectedProjectFingerprint: fingerprint }, { scratchDirectory });
store.close();
