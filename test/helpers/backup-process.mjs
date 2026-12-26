import { readFileSync } from 'node:fs';
import { NovelStore } from '../../dist/core/store.js';
const [filename, backup, fingerprint, barrier] = process.argv.slice(2);
const lock = new Int32Array(new SharedArrayBuffer(4));
const store = new NovelStore(filename, { onRestoreStage(stage) {
  if (stage === barrier) { process.send(stage); Atomics.wait(lock, 0, 0); }
} });
store.restoreProjectBackup(readFileSync(backup, 'utf8'), { mode: 'replace', expectedProjectFingerprint: fingerprint });
store.close();
