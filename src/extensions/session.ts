import type { NovelStoreApi } from '../core/store-api.js';
import type { Lease } from '../core/types.js';
import type { LiteraryExtensionFactory, LiteraryExtensionAccess } from '../agent/extension-tools.js';
import { ExtensionBroker } from './broker.js';

/** CLI and embedded sessions can use installed text skills without an application vault. */
export function sessionExtensions(store: NovelStoreApi, lease: Lease, factory?: LiteraryExtensionFactory): LiteraryExtensionAccess | undefined {
  if (factory) return factory(lease);
  const snapshot = store.getJobExtensions(lease.projectId, lease.jobId);
  if (!snapshot.skills.length && !snapshot.servers.length) return undefined;
  return new ExtensionBroker(store, lease, async () => { throw new Error('MCP credential vault is not attached to this host.'); });
}
