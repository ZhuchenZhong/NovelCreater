import type { NovelStoreApi } from '../core/store-api.js';
import { DomainError } from '../core/domain.js';
import type { ChatGptOAuthService } from '../auth/chatgpt-oauth.js';
import { createChatGptConnection, listChatGptModels } from '../agent/chatgpt-connection.js';
import { createChatGptWritingSession } from '../agent/chatgpt-writing-session.js';
import { createChatGptBookReviewSession } from '../agent/book-review-session.js';
import { createChatGptMaterialUpdateSession } from '../agent/material-update-session.js';
import { createChatGptMaterialApplicationPlanSession } from '../agent/material-application-plan-session.js';
import { createChatGptStructurePlanSession } from '../agent/structure-plan-session.js';
import { ChatGptHost } from './chatgpt-host.js';
import type { ChatGptConnectionStore, PublicChatGptConnection } from './chatgpt-connections.js';
import type { LiteraryExtensionFactory } from '../agent/extension-tools.js';
import { PiImageDirector } from '../agent/pi-image-director.js';
import type { ImageDirectorHooks } from '../agent/image-director-session.js';
import type { ChatGptAuthorization } from '../auth/chatgpt-types.js';
import { imageTaskStable } from '../images/domain.js';
import { hashNarrativeValue } from '../narrative/planning.js';

export function createChatGptWorkbench(store: NovelStoreApi, auth: ChatGptOAuthService, connections: ChatGptConnectionStore, extensions?: LiteraryExtensionFactory) {
  const host = new ChatGptHost(auth, connections, (id, signal) => listChatGptModels(auth, id, { signal }));
  const resolve = async (id: string, signal: AbortSignal) => {
    const connection = connections.get(id);
    if (connections.needsWelcome(connection.profile.registrationId)) throw new DomainError('WELCOME_REQUIRED', 'Acknowledge plan usage first.');
    const models = await host.models(connection.profile.registrationId, signal);
    if (!models.some(model => model.slug === connection.profile.modelId)) throw new DomainError('MODEL_NOT_AVAILABLE', 'Model no longer available.');
    if (signal.aborted) throw new DomainError('CANCELLED', 'Writing stopped.');
    return connection;
  };
  const prepareMaterialSession = (expected: PublicChatGptConnection, signal: AbortSignal) => {
    const frozen = structuredClone(expected), snapshot = hashNarrativeValue(frozen);
    const assertCurrent = () => {
      host.assertAvailable(frozen.profile.registrationId, signal);
      if (hashNarrativeValue(connections.get(frozen.id)) !== snapshot) throw new DomainError('CONNECTION_CONFLICT', 'Material task connection changed.');
    };
    const assertAuthorized = () => {
      assertCurrent();
      if (connections.needsWelcome(frozen.profile.registrationId)) throw new DomainError('WELCOME_REQUIRED', 'Acknowledge plan usage first.');
    };
    assertCurrent();
    const prepareRequest = async (requestSignal: AbortSignal) => {
      const combined = AbortSignal.any([signal, requestSignal]);
      const check = () => { assertCurrent(); if (combined.aborted) throw new DomainError('CANCELLED', 'Material request stopped.'); };
      check(); await resolve(frozen.id, combined); check();
      // The current ChatGPT directory verifies model availability; the frozen
      // profile retains the existing explicit image-input capability setting.
      return { supportsVision: frozen.profile.imageInput === true };
    };
    const authorization: ChatGptAuthorization = {
      useAccessToken(id, operation, requestSignal) {
        assertAuthorized();
        if (id !== frozen.profile.registrationId) throw new DomainError('CONNECTION_CONFLICT', 'Material task account changed.');
        return auth.useAccessToken(id, async (token, authorizedSignal) => {
          assertAuthorized(); authorizedSignal.throwIfAborted(); return operation(token, authorizedSignal);
        }, AbortSignal.any([signal, ...(requestSignal ? [requestSignal] : [])]));
      },
    };
    // Subscription preferences use updatedAt as their local snapshot revision, not a provider billing version.
    return { frozen, authorization, options: { displayName: frozen.displayName,
      connectionRevision: frozen.updatedAt, assertConnectionCurrent: assertCurrent, prepareRequest } };
  };
  return { host, async createSession(id: string, signal: AbortSignal) {
    const connection = await resolve(id, signal);
    return createChatGptWritingSession(store, connection.profile, auth, { extensions, displayName: connection.displayName });
  }, async createBookReviewSession(id: string, signal: AbortSignal) {
    const connection = await resolve(id, signal);
    return createChatGptBookReviewSession(store, connection.profile, auth, { displayName: connection.displayName });
  }, async createMaterialUpdateSession(expected: PublicChatGptConnection, signal: AbortSignal) {
    const { frozen, authorization, options } = prepareMaterialSession(expected, signal);
    return createChatGptMaterialUpdateSession(store, frozen.profile, authorization, options);
  }, async createMaterialApplicationPlanSession(expected: PublicChatGptConnection, signal: AbortSignal) {
    const { frozen, authorization, options } = prepareMaterialSession(expected, signal);
    return createChatGptMaterialApplicationPlanSession(store, frozen.profile, authorization, options);
  }, async createStructurePlanSession(expected: PublicChatGptConnection, signal: AbortSignal) {
    const { frozen, authorization, options } = prepareMaterialSession(expected, signal);
    return createChatGptStructurePlanSession(store, frozen.profile, authorization, options);
  }, async createImageDirector(expected: PublicChatGptConnection, hooks: ImageDirectorHooks, signal: AbortSignal) {
    const frozen = structuredClone(expected), snapshot = imageTaskStable(frozen);
    const assertCurrent = () => {
      if (signal.aborted) throw new DomainError('CANCELLED', 'Image task stopped.');
      if (imageTaskStable(connections.get(frozen.id)) !== snapshot) throw new DomainError('CONNECTION_CONFLICT', 'Image director connection changed.');
      if (connections.needsWelcome(frozen.profile.registrationId)) throw new DomainError('WELCOME_REQUIRED', 'Acknowledge plan usage first.');
    };
    assertCurrent();
    if (frozen.profile.imageInput !== true) throw new DomainError('IMAGE_DIRECTOR_VISION_REQUIRED', 'Select an image-capable director.');
    await resolve(frozen.id, signal); assertCurrent();
    const authorization: ChatGptAuthorization = {
      useAccessToken(id, operation, requestSignal) {
        assertCurrent();
        if (id !== frozen.profile.registrationId) throw new DomainError('CONNECTION_CONFLICT', 'Image director account changed.');
        return auth.useAccessToken(id, async (token, authorizedSignal) => {
          assertCurrent(); return operation(token, authorizedSignal);
        }, AbortSignal.any([signal, ...(requestSignal ? [requestSignal] : [])]));
      },
    };
    return new PiImageDirector({ hooks, maxModelTurns: 100,
      connect: ({ stage, hooks: requestHooks, imageTransport }) => {
        assertCurrent();
        return createChatGptConnection(frozen.profile, authorization, { hooks: requestHooks, imageTransport, imageDirectorStage: stage });
      } });
  } };
}
