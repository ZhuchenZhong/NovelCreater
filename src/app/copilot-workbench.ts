import type { NovelStoreApi } from '../core/store-api.js';
import { DomainError } from '../core/domain.js';
import { listCopilotModels } from '../agent/copilot-models.js';
import { createCopilotWritingSession } from '../agent/copilot-writing-session.js';
import { createCopilotBookReviewSession } from '../agent/book-review-session.js';
import { createCopilotMaterialUpdateSession } from '../agent/material-update-session.js';
import { createCopilotMaterialApplicationPlanSession } from '../agent/material-application-plan-session.js';
import { createCopilotStructurePlanSession } from '../agent/structure-plan-session.js';
import { CopilotHost, type CopilotAuthHost } from './copilot-host.js';
import type { CopilotConnectionStore, PublicCopilotConnection } from './copilot-connections.js';
import type { LiteraryExtensionFactory } from '../agent/extension-tools.js';
import { CopilotImageDirector } from '../agent/copilot-image-director.js';
import type { ImageDirectorHooks } from '../agent/image-director-session.js';
import type { CopilotAuthorization } from '../auth/copilot-types.js';
import { imageTaskStable } from '../images/domain.js';
import { hashNarrativeValue } from '../narrative/planning.js';

/** Production composition; UI cannot supply a runtime, transport, OAuth endpoint or raw token. */
export function createCopilotWorkbench(store: NovelStoreApi, auth: CopilotAuthHost, connections: CopilotConnectionStore, extensions?: LiteraryExtensionFactory) {
  const host: CopilotHost = new CopilotHost(auth, connections, (id, signal) => listCopilotModels(id, host.authorization, { signal }));
  const resolve = async (id: string, signal: AbortSignal) => {
    const connection = connections.get(id);
    host.assertAvailable(connection.profile.accountId, signal);
    const models = await host.models(connection.profile.accountId, signal);
    const model = models.find(model => model.id === connection.profile.modelId);
    if (!model) throw new DomainError('MODEL_NOT_AVAILABLE', 'Model no longer available.');
    host.assertAvailable(connection.profile.accountId, signal);
    return { connection, model };
  };
  const prepareMaterialSession = (expected: PublicCopilotConnection, signal: AbortSignal) => {
    const frozen = structuredClone(expected), snapshot = hashNarrativeValue(frozen);
    const assertCurrent = () => {
      host.assertAvailable(frozen.profile.accountId, signal);
      if (hashNarrativeValue(connections.get(frozen.id)) !== snapshot) throw new DomainError('CONNECTION_CONFLICT', 'Material task connection changed.');
    };
    assertCurrent();
    const prepareRequest = async (requestSignal: AbortSignal) => {
      const combined = AbortSignal.any([signal, requestSignal]);
      const check = () => { assertCurrent(); if (combined.aborted) throw new DomainError('CANCELLED', 'Material request stopped.'); };
      check(); const { model } = await resolve(frozen.id, combined); check();
      return { supportsVision: model.supportsVision === true };
    };
    const authorization: CopilotAuthorization = {
      useAccessToken(id, operation, requestSignal, accessOptions) {
        assertCurrent();
        if (id !== frozen.profile.accountId) throw new DomainError('CONNECTION_CONFLICT', 'Material task account changed.');
        return host.authorization.useAccessToken(id, async (token, authorizedSignal, metadata) => {
          assertCurrent(); authorizedSignal.throwIfAborted(); return operation(token, authorizedSignal, metadata);
        }, AbortSignal.any([signal, ...(requestSignal ? [requestSignal] : [])]), accessOptions);
      },
    };
    // Subscription preferences use updatedAt as their local snapshot revision, not a provider billing version.
    return { frozen, authorization, options: { displayName: frozen.displayName, connectionRevision: frozen.updatedAt,
      experimental: true as const, assertConnectionCurrent: assertCurrent, prepareRequest } };
  };
  return { host, async createSession(id: string, signal: AbortSignal) {
    const { connection, model } = await resolve(id, signal);
    return createCopilotWritingSession(store, connection.profile, host.authorization, { experimental: true, extensions, displayName: connection.displayName, supportsVision: model.supportsVision === true });
  }, async createBookReviewSession(id: string, signal: AbortSignal) {
    const { connection, model } = await resolve(id, signal);
    return createCopilotBookReviewSession(store, connection.profile, host.authorization, { experimental: true, displayName: connection.displayName, supportsVision: model.supportsVision === true });
  }, async createMaterialUpdateSession(expected: PublicCopilotConnection, signal: AbortSignal) {
    const { frozen, authorization, options } = prepareMaterialSession(expected, signal);
    return createCopilotMaterialUpdateSession(store, frozen.profile, authorization, options);
  }, async createMaterialApplicationPlanSession(expected: PublicCopilotConnection, signal: AbortSignal) {
    const { frozen, authorization, options } = prepareMaterialSession(expected, signal);
    return createCopilotMaterialApplicationPlanSession(store, frozen.profile, authorization, options);
  }, async createStructurePlanSession(expected: PublicCopilotConnection, signal: AbortSignal) {
    const { frozen, authorization, options } = prepareMaterialSession(expected, signal);
    return createCopilotStructurePlanSession(store, frozen.profile, authorization, options);
  }, async createImageDirector(expected: PublicCopilotConnection, hooks: ImageDirectorHooks, signal: AbortSignal) {
    const frozen = structuredClone(expected), snapshot = imageTaskStable(frozen);
    const assertCurrent = () => {
      host.assertAvailable(frozen.profile.accountId, signal);
      if (imageTaskStable(connections.get(frozen.id)) !== snapshot) throw new DomainError('CONNECTION_CONFLICT', 'Image director connection changed.');
    };
    assertCurrent();
    const { model } = await resolve(frozen.id, signal); assertCurrent();
    if (model.supportsVision !== true) throw new DomainError('IMAGE_DIRECTOR_VISION_REQUIRED', 'The current Copilot catalog must confirm image input.');
    const authorization: CopilotAuthorization = {
      useAccessToken(id, operation, requestSignal) {
        assertCurrent();
        if (id !== frozen.profile.accountId) throw new DomainError('CONNECTION_CONFLICT', 'Image director account changed.');
        return host.authorization.useAccessToken(id, async (token, authorizedSignal, metadata) => {
          assertCurrent(); return operation(token, authorizedSignal, metadata);
        }, AbortSignal.any([signal, ...(requestSignal ? [requestSignal] : [])]));
      },
    };
    return new CopilotImageDirector({ accountId: frozen.profile.accountId, modelId: frozen.profile.modelId,
      authorization, hooks, experimental: true, supportsVision: true, maxModelTurns: 100 });
  } };
}
