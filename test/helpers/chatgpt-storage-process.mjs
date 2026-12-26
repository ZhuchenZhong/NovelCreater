import { SqliteChatGptAuthStorage } from '../../dist/auth/chatgpt-storage.js';

// No real account data or tokens are passed to this process. IPC emits only
// control barriers and a boolean indicating the persisted refresh marker.
const [mode, filename, timeout = '3000'] = process.argv.slice(2);
const emit = message => { if (process.connected) process.send(message); };
const release = new Promise(resolve => process.on('message', message => {
  if (message?.type === 'release') resolve();
}));
const store = new SqliteChatGptAuthStorage(filename, { lockTimeoutMs: Number(timeout) });
emit({ type: 'waiting' });
try {
  await store.runExclusive(async transaction => {
    const state = await transaction.read();
    if (mode === 'initialize') {
      if (!state) await transaction.write({ version: 1, hostId: 'urn:uuid:parallel-initialize-fixture', registrations: [] });
      emit({ type: 'acquired', pending: false });
      return;
    }
    if (!state) throw new Error('Expected initialized test state');
    if (mode === 'hold') {
      state.registrations[0].refreshPending = true;
      await transaction.write(state);
      emit({ type: 'acquired', pending: true });
      await release;
    } else {
      emit({ type: 'acquired', pending: state.registrations[0].refreshPending });
    }
  });
  emit({ type: 'done' });
} catch (error) {
  emit({ type: 'failed', code: ['STORAGE_BUSY', 'STORAGE_FAILED', 'STORAGE_FORMAT'].includes(error?.code) ? error.code : 'UNEXPECTED' });
} finally { if (process.connected) process.disconnect(); }
