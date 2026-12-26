import { DomainError } from '../core/domain.js';
import type { ModelRequestMetadata } from '../core/model-usage.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { MaterialApplicationPlanStoreApi } from '../creation/material-application-plan-store-api.js';
import type { ChatGptAuthorization } from '../auth/chatgpt-types.js';
import type { CopilotAuthorization } from '../auth/copilot-types.js';
import { MaterialApplicationPlanWorker, type MaterialApplicationPlanProvider, type MaterialApplicationPlanWorkerOptions } from './material-application-plan-worker.js';
import { PiMaterialApplicationPlanProvider, CopilotMaterialApplicationPlanProvider, type PiMaterialApplicationPlanOptions, type CopilotMaterialApplicationPlanOptions } from './material-application-plan-provider.js';
import { createApiConnection, validateApiConnectionProfile, type ApiConnectionProfile } from './api-connection.js';
import type { ApiConnectionOptions } from './api-types.js';
import { createChatGptConnection, validateChatGptConnectionProfile, type ChatGptConnectionProfile, type ChatGptConnectionOptions } from './chatgpt-connection.js';
import { validateCopilotConnectionProfile, type CopilotConnectionProfile } from './copilot-writing-session.js';

type Store = MaterialApplicationPlanStoreApi & Pick<NovelStoreApi, 'getMaterialImageBytes'>;
export interface MaterialApplicationPlanSession { worker: MaterialApplicationPlanWorker; drain(): Promise<void> }
interface SessionOptions {
  displayName: string; connectionRevision: number; timeoutMs?: number; leaseMs?: number;
  assertConnectionCurrent?(): void | Promise<void>;
  prepareRequest?: MaterialApplicationPlanWorkerOptions['prepareRequest'];
}

function session(store: Store, metadata: ModelRequestMetadata, factory: MaterialApplicationPlanWorkerOptions['createProvider'], options: SessionOptions): MaterialApplicationPlanSession {
  const active = new Set<MaterialApplicationPlanProvider>();
  let drainFailure: Error | undefined;
  const worker = new MaterialApplicationPlanWorker(store, { metadata, leaseMs: options.leaseMs,
    assertConnectionCurrent: options.assertConnectionCurrent,
    prepareRequest: options.prepareRequest,
    async createProvider(scope, hooks, validate, checkConnection, preparation) {
      if (drainFailure) throw new DomainError('SESSION_DRAIN_FAILED', 'A prior planning transport still has unconfirmed cleanup.');
      const provider = await factory(scope, hooks, validate, checkConnection, preparation);
      let draining: Promise<void> | undefined;
      const owned: MaterialApplicationPlanProvider = { assess: provider.assess.bind(provider), drain() {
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
      throw new DomainError('SESSION_DRAIN_FAILED', 'Application planning transport or accounting cleanup is unconfirmed.');
  } };
}

/** Host-only factories; transport overrides never come from saved/browser profiles. */
export function createApiMaterialApplicationPlanSession(store: Store, rawProfile: ApiConnectionProfile, apiKey: Parameters<typeof createApiConnection>[1],
  options: SessionOptions & { testOnly?: ApiConnectionOptions['testOnly'] }): MaterialApplicationPlanSession {
  const profile = validateApiConnectionProfile(structuredClone(rawProfile));
  const metadata: ModelRequestMetadata = { connectionId: profile.id, modelId: profile.modelId, protocol: profile.protocol,
    billing: { source: profile.preset === 'openrouter' ? 'openrouter' : 'custom-api', mode: 'api', displayName: options.displayName,
      revision: options.connectionRevision, ...(profile.pricing ? { pricing: profile.pricing } : {}) } };
  return session(store, metadata, (scope, hooks, validateSubmission, checkConnection) => {
    const connect: PiMaterialApplicationPlanOptions['connect'] = input => createApiConnection(profile,
      async () => { await checkConnection(); const value = typeof apiKey === 'function' ? await apiKey() : apiKey; await checkConnection(); return value; },
      { ...input, timeoutMs: options.timeoutMs ?? 600_000, ...(options.testOnly ? { testOnly: options.testOnly } : {}) });
    return new PiMaterialApplicationPlanProvider({ scope, hooks, validateSubmission, connect,
      image: { supportsVision: profile.imageInput === true, read: source => store.getMaterialImageBytes(scope.projectId, source) } });
  }, options);
}

export function createChatGptMaterialApplicationPlanSession(store: Store, rawProfile: ChatGptConnectionProfile, authorization: ChatGptAuthorization,
  options: SessionOptions & { createTransport?: ChatGptConnectionOptions['createTransport'] }): MaterialApplicationPlanSession {
  const profile = validateChatGptConnectionProfile(structuredClone(rawProfile));
  const metadata: ModelRequestMetadata = { connectionId: profile.id, modelId: profile.modelId, protocol: 'openai-responses',
    billing: { source: 'chatgpt', mode: 'subscription', displayName: options.displayName, revision: options.connectionRevision } };
  return session(store, metadata, (scope, hooks, validateSubmission, checkConnection) => {
    const guarded: ChatGptAuthorization = { async useAccessToken(id, operation, signal) {
      await checkConnection();
      return authorization.useAccessToken(id, async (token, authorizedSignal) => {
        await checkConnection(); authorizedSignal.throwIfAborted();
        return operation(token, authorizedSignal);
      }, signal);
    } };
    const connect: PiMaterialApplicationPlanOptions['connect'] = input => createChatGptConnection(profile, guarded,
      { ...input, timeoutMs: options.timeoutMs ?? 600_000, ...(options.createTransport ? { createTransport: options.createTransport } : {}) });
    return new PiMaterialApplicationPlanProvider({ scope, hooks, validateSubmission, connect,
      image: { supportsVision: profile.imageInput === true, read: source => store.getMaterialImageBytes(scope.projectId, source) } });
  }, options);
}

export function createCopilotMaterialApplicationPlanSession(store: Store, rawProfile: CopilotConnectionProfile, authorization: CopilotAuthorization,
  options: SessionOptions & { experimental: true; supportsVision?: boolean; testOnly?: CopilotMaterialApplicationPlanOptions['testOnly'] }): MaterialApplicationPlanSession {
  const profile = validateCopilotConnectionProfile(structuredClone(rawProfile));
  if (options.experimental !== true) throw new DomainError('EXPERIMENTAL_REQUIRED', 'Native Copilot requires explicit subscription consent.');
  const metadata: ModelRequestMetadata = { connectionId: profile.id, modelId: profile.modelId, protocol: 'copilot-sdk',
    billing: { source: 'copilot', mode: 'subscription', displayName: options.displayName, revision: options.connectionRevision } };
  return session(store, metadata, (scope, hooks, validateSubmission, checkConnection, preparation) => {
    const guarded: CopilotAuthorization = { async useAccessToken(id, operation, signal, accessOptions) {
      await checkConnection();
      return authorization.useAccessToken(id, async (token, authorizedSignal, tokenMetadata) => {
        await checkConnection(); authorizedSignal.throwIfAborted();
        return operation(token, authorizedSignal, tokenMetadata);
      }, signal, accessOptions);
    } };
    return new CopilotMaterialApplicationPlanProvider({ scope, hooks, validateSubmission,
      accountId: profile.accountId, modelId: profile.modelId, authorization: guarded, experimental: true,
      timeoutMs: options.timeoutMs ?? 600_000, ...(options.testOnly ? { testOnly: options.testOnly } : {}),
      image: { supportsVision: preparation?.supportsVision ?? options.supportsVision === true, read: source => store.getMaterialImageBytes(scope.projectId, source) } });
  }, options);
}
