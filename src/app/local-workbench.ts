import { LocalModelConnections, localAccountFactory } from './local-models.js';
import { AuthorDesk } from './author-desk.js';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { NovelStore } from '../core/store.js';
import { ConnectionStore } from './connection-store.js';
import { ImageConnectionStore } from './image-connection-store.js';
import { startWorkbench } from './server.js';
import { ChatGptOAuthService } from '../auth/chatgpt-oauth.js';
import { SqliteChatGptAuthStorage } from '../auth/chatgpt-storage.js';
import { ChatGptConnectionStore } from './chatgpt-connections.js';
import { createChatGptWorkbench } from './chatgpt-workbench.js';
import { CopilotOAuthService } from '../auth/copilot-oauth.js';
import { SqliteCopilotAuthStorage } from '../auth/copilot-storage.js';
import { copilotClientId } from '../auth/copilot-types.js';
import { CopilotConnectionStore } from './copilot-connections.js';
import { createCopilotWorkbench } from './copilot-workbench.js';
import { ExtensionHost } from './extension-host.js';
import { ExtensionSecretStore } from './extension-secrets.js';
import { AUTHOR_DESK_FORMAT, inspectLocalData, prepareDataDirectory } from './local-data.js';
import { acquireDataDirectoryLease } from './data-directory-lease.js';
import { createMigrationCheckpoint } from './local-checkpoint.js';

export interface LocalWorkbenchOptions { dataDir: string; webRoot: string; port: number; clientId?: string }
export class LocalWorkbenchError extends Error {
  constructor(readonly code: string) { super(code); this.name = 'LocalWorkbenchError'; }
}
/** Production composition shared by source CLI and future packaged launchers. */
export async function startLocalWorkbench(options: LocalWorkbenchOptions) {
  if (!Number.isSafeInteger(options.port) || options.port < 0 || options.port > 65535) throw new LocalWorkbenchError('INVALID_PORT');
  if (options.clientId !== undefined && !copilotClientId(options.clientId)) throw new LocalWorkbenchError('INVALID_COPILOT_CLIENT_ID');
  if (!existsSync(resolve(options.webRoot, 'index.html'))) throw new LocalWorkbenchError('BUILD_WEB_FIRST');
  const dataDir = prepareDataDirectory(options.dataDir), lease = acquireDataDirectoryLease(dataDir);
  const cleanup: (() => unknown | Promise<unknown>)[] = [() => lease.close()];
  let closed: Promise<void> | undefined;
  const close = () => closed ??= (async () => {
    const failures: unknown[] = [];
    for (const release of cleanup.splice(0).reverse()) { try { await release(); } catch (error) { failures.push(error); } }
    if (failures.length) throw new LocalWorkbenchError('LOCAL_CLOSE_FAILED');
  })();
  try {
    const inspection = inspectLocalData(dataDir);
    const metadata = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    if (typeof metadata.version !== 'string') throw new LocalWorkbenchError('INVALID_APPLICATION_METADATA');
    const checkpoint = await createMigrationCheckpoint({ dataDir, inspection, applicationVersion: metadata.version });
    const store = new NovelStore(resolve(dataDir, 'novels.sqlite')); cleanup.push(() => store.close());
    const connections = new ConnectionStore(resolve(dataDir, 'connections.sqlite')); cleanup.push(() => connections.close());
    const imageConnections = new ImageConnectionStore(resolve(dataDir, 'image-connections.sqlite')); cleanup.push(() => imageConnections.close());
    const subscriptions = new ChatGptConnectionStore(resolve(dataDir, 'chatgpt-connections.sqlite')); cleanup.push(() => subscriptions.close());
    const auth = new ChatGptOAuthService({ storage: new SqliteChatGptAuthStorage(resolve(dataDir, 'chatgpt-auth.sqlite')) }); cleanup.push(() => auth.close());
    const extensionSecrets = new ExtensionSecretStore(resolve(dataDir, 'extension-secrets.sqlite')); cleanup.push(() => extensionSecrets.close());
    const extensions = new ExtensionHost(store, extensionSecrets); cleanup.push(() => extensions.close());
    extensions.initializeBuiltins();
    const localModels = new LocalModelConnections(resolve(dataDir, 'local-models.sqlite'), localAccountFactory(store, extensions.factory));
    cleanup.push(() => localModels.close());
    const chatgpt = createChatGptWorkbench(store, auth, subscriptions, extensions.factory); cleanup.push(() => chatgpt.host.close());
    let copilot: ReturnType<typeof createCopilotWorkbench> | undefined;
    if (options.clientId) {
      const copilotConnections = new CopilotConnectionStore(resolve(dataDir, 'copilot-connections.sqlite')); cleanup.push(() => copilotConnections.close());
      const copilotAuth = new CopilotOAuthService({ clientId: options.clientId, storage: new SqliteCopilotAuthStorage(resolve(dataDir, 'copilot-auth.sqlite')) }); cleanup.push(() => copilotAuth.close());
      copilot = createCopilotWorkbench(store, copilotAuth, copilotConnections, extensions.factory);
      const host = copilot.host; cleanup.push(async () => { host.close(); await host.drain(); });
    }
    const desk = new AuthorDesk(resolve(dataDir, AUTHOR_DESK_FORMAT.filename)); cleanup.push(() => desk.close());
    const app = await startWorkbench({ store, connections, desk, localModels, imageConnections, webRoot: options.webRoot, port: options.port, extensions, chatgpt, ...(copilot ? { copilot } : {}) });
    cleanup.push(() => app.close());
    return { url: app.url, dataDir, inspection, checkpoint, close };
  } catch (error) {
    try { await close(); } catch { throw new LocalWorkbenchError('LOCAL_CLOSE_FAILED'); }
    throw error;
  }
}
