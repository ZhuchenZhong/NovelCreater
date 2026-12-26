import { acquireDataDirectoryLease } from '../../dist/app/data-directory-lease.js';

try {
  const lease = acquireDataDirectoryLease(process.argv[2]);
  process.send({ state: 'acquired' });
  process.once('message', message => {
    if (message !== 'close') return;
    try { lease.close(); process.send({ state: 'closed' }, () => process.disconnect()); }
    catch (error) { process.send({ state: 'failed', code: error.code }, () => process.disconnect()); }
  });
} catch (error) {
  process.send({ state: 'failed', code: error.code }, () => process.disconnect());
}
