import { DomainError } from '../core/domain.js';
import type { ModelRequestMetadata } from '../core/model-usage.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { MaterialUpdateStoreApi } from '../creation/material-update-store-api.js';
import type { ChatGptAuthorization } from '../auth/chatgpt-types.js';
import type { CopilotAuthorization } from '../auth/copilot-types.js';
import { MaterialUpdateWorker, type MaterialUpdateProvider, type MaterialUpdateWorkerOptions } from './material-update-worker.js';
import { PiMaterialUpdateProvider, CopilotMaterialUpdateProvider, type PiMaterialUpdateOptions, type CopilotMaterialUpdateOptions } from './material-update-provider.js';
import { createApiConnection, validateApiConnectionProfile, type ApiConnectionProfile } from './api-connection.js';
import type { ApiConnectionOptions } from './api-types.js';
import { createChatGptConnection, validateChatGptConnectionProfile, type ChatGptConnectionProfile, type ChatGptConnectionOptions } from './chatgpt-connection.js';
import { validateCopilotConnectionProfile, type CopilotConnectionProfile } from './copilot-writing-session.js';

type Store = MaterialUpdateStoreApi & Pick<NovelStoreApi, 'getMaterialImageBytes'>;
export interface MaterialUpdateSession { worker: MaterialUpdateWorker; drain(): Promise<void> }
interface SessionOptions {
  displayName: string; connectionRevision: number; timeoutMs?: number; leaseMs?: number;
  assertConnectionCurrent?(): void | Promise<void>;
  prepareRequest?: MaterialUpdateWorkerOptions['prepareRequest'];
}

function session(store: Store, metadata: ModelRequestMetadata, factory: MaterialUpdateWorkerOptions['createProvider'], options: SessionOptions): MaterialUpdateSession {
  const active = new Set<MaterialUpdateProvider>();
  let drainFailure: Error | undefined;
  const worker = new MaterialUpdateWorker(store, { metadata, leaseMs: options.leaseMs,
    assertConnectionCurrent: options.assertConnectionCurrent,
    prepareRequest: options.prepareRequest,
    async createProvider(scope, hooks, validate, preparation) {
      const provider = await factory(scope, hooks, validate, preparation);
      let draining: Promise<void> | undefined;
      const owned: MaterialUpdateProvider = { assess: provider.assess.bind(provider), drain() {
        // A cleanup that saved then threw must not be automatically attempted again.
        draining ??= (async () => {
          try { await provider.drain(); active.delete(owned); }
          catch (error) { drainFailure ??= error instanceof Error ? error : new Error('SESSION_DRAIN_FAILED'); throw error; }
        })();
        return draining;
      } };
      active.add(owned); return owned;
    } });
  return { worker, async drain() {
    const results = await Promise.allSettled([...active].map(async provider => { await provider.drain(); active.delete(provider); }));
    if (drainFailure || results.some(result => result.status === 'rejected'))
      throw new DomainError('SESSION_DRAIN_FAILED', 'Material-update transport or accounting cleanup is unconfirmed.');
  } };
}

/** Host-only factories; transport overrides never come from saved/browser profiles. */
export function createApiMaterialUpdateSession(store: Store, rawProfile: ApiConnectionProfile, apiKey: Parameters<typeof createApiConnection>[1],
  options: SessionOptions & { testOnly?: ApiConnectionOptions['testOnly'] }): MaterialUpdateSession {
  const profile = validateApiConnectionProfile(structuredClone(rawProfile));
  const metadata: ModelRequestMetadata = { connectionId: profile.id, modelId: profile.modelId, protocol: profile.protocol,
    billing: { source: profile.preset === 'openrouter' ? 'openrouter' : 'custom-api', mode: 'api', displayName: options.displayName,
      revision: options.connectionRevision, ...(profile.pricing ? { pricing: profile.pricing } : {}) } };
  const connect: PiMaterialUpdateOptions['connect'] = input => createApiConnection(profile, apiKey,
    { ...input, timeoutMs: options.timeoutMs ?? 600_000, ...(options.testOnly ? { testOnly: options.testOnly } : {}) });
  return session(store, metadata, (scope, hooks, validateSubmission) => new PiMaterialUpdateProvider({ scope, hooks, validateSubmission, connect,
    image: { supportsVision: profile.imageInput === true, read: source => store.getMaterialImageBytes(scope.projectId, source) } }), options);
}

export function createChatGptMaterialUpdateSession(store: Store, rawProfile: ChatGptConnectionProfile, authorization: ChatGptAuthorization,
  options: SessionOptions & { createTransport?: ChatGptConnectionOptions['createTransport'] }): MaterialUpdateSession {
  const profile = validateChatGptConnectionProfile(structuredClone(rawProfile));
  const metadata: ModelRequestMetadata = { connectionId: profile.id, modelId: profile.modelId, protocol: 'openai-responses',
    billing: { source: 'chatgpt', mode: 'subscription', displayName: options.displayName, revision: options.connectionRevision } };
  const connect: PiMaterialUpdateOptions['connect'] = input => createChatGptConnection(profile, authorization,
    { ...input, timeoutMs: options.timeoutMs ?? 600_000, ...(options.createTransport ? { createTransport: options.createTransport } : {}) });
  return session(store, metadata, (scope, hooks, validateSubmission) => new PiMaterialUpdateProvider({ scope, hooks, validateSubmission, connect,
    image: { supportsVision: profile.imageInput === true, read: source => store.getMaterialImageBytes(scope.projectId, source) } }), options);
}

export function createCopilotMaterialUpdateSession(store: Store, rawProfile: CopilotConnectionProfile, authorization: CopilotAuthorization,
  options: SessionOptions & { experimental: true; supportsVision?: boolean; testOnly?: CopilotMaterialUpdateOptions['testOnly'] }): MaterialUpdateSession {
  const profile = validateCopilotConnectionProfile(structuredClone(rawProfile));
  if (options.experimental !== true) throw new DomainError('EXPERIMENTAL_REQUIRED', 'Native Copilot requires explicit subscription consent.');
  const metadata: ModelRequestMetadata = { connectionId: profile.id, modelId: profile.modelId, protocol: 'copilot-sdk',
    billing: { source: 'copilot', mode: 'subscription', displayName: options.displayName, revision: options.connectionRevision } };
  return session(store, metadata, (scope, hooks, validateSubmission, preparation) => new CopilotMaterialUpdateProvider({ scope, hooks, validateSubmission,
    accountId: profile.accountId, modelId: profile.modelId, authorization, experimental: true,
    timeoutMs: options.timeoutMs ?? 600_000, ...(options.testOnly ? { testOnly: options.testOnly } : {}),
    image: { supportsVision: preparation?.supportsVision ?? options.supportsVision === true, read: source => store.getMaterialImageBytes(scope.projectId, source) } }), options);
}
