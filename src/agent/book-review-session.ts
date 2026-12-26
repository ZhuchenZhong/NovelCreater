import type { NovelStoreApi } from '../core/store-api.js';
import { DomainError } from '../core/domain.js';
import type { ModelRequestMetadata } from '../core/model-usage.js';
import { BookReviewWorker } from '../book-closure/worker.js';
import { PiBookReviewer, PiBookReviewOperationProvider } from './pi-book-reviewer.js';
import { CopilotBookReviewer, CopilotBookReviewOperationProvider, type CopilotBookReviewerOptions } from './copilot-book-reviewer.js';
import { bookIssueReviewOperationFor } from './book-issue-review-operation.js';
import { bookSourceReviewOperationFor } from './book-source-review-operation.js';
import { bookAggregateReviewOperation } from './book-aggregate-review-operation.js';
import { bookRepairPlanningOperationFor } from './book-repair-planning-operation.js';
import { bookReaderOperation } from './book-reader-operation.js';
import { createApiConnection, type ApiConnectionProfile } from './api-connection.js';
import { createChatGptConnection, type ChatGptConnectionOptions, type ChatGptConnectionProfile } from './chatgpt-connection.js';
import type { ChatGptAuthorization } from '../auth/chatgpt-types.js';
import type { CopilotAuthorization } from '../auth/copilot-types.js';
import { validateCopilotConnectionProfile, type CopilotConnectionProfile } from './copilot-writing-session.js';
import type { ApiConnectionOptions } from './api-types.js';
import type { PiBookReviewerOptions, BookReviewerConnection } from './book-review-provider.js';
import type { BookReviewProvider } from '../book-closure/leaf-types.js';
import type { BookSourceReviewInput } from '../book-closure/source-review-types.js';
import { createBookSourceImageInput, bookVisualRequirementImageInput } from './book-source-image-transport.js';
import type { ScopedOperationImageInput } from './scoped-operation-provider.js';

export interface BookReviewSession { worker: BookReviewWorker; drain(): Promise<void> }
function sourceImage(store: NovelStoreApi, input: BookSourceReviewInput, supportsVision: boolean, copilot = false): ScopedOperationImageInput | undefined {
  if (input.scope.version !== 'book-source-review-scope-v2' || input.scope.purpose !== 'source-part' || !input.scope.visual) return undefined;
  if (!supportsVision) throw new DomainError('MATERIAL_IMAGE_UNSUPPORTED', 'This model has no verified image-input capability.');
  const visual = input.scope.visual;
  if (copilot && (visual.view.width > 2000 || visual.view.height > 2000))
    throw new DomainError('MATERIAL_IMAGE_COPILOT_SIZE', 'The native Copilot runtime would resize this image; use a view with both edges at most 2000 pixels.');
  return createBookSourceImageInput(input, store.getMaterialImageBytes(input.scope.projectId, visual.source));
}
function piSession(store: NovelStoreApi, metadata: ModelRequestMetadata, connect: PiBookReviewerOptions['connect'], supportsVision: boolean): BookReviewSession {
  const active = new Set<BookReviewerConnection>(); let failed = false;
  const connectOwned: PiBookReviewerOptions['connect'] = async input => {
    const connection = await connect(input);
    const wrapped: BookReviewerConnection = { ...connection, async drain() {
      try { await connection.drain(); } catch (error) { failed = true; throw error; }
      finally { active.delete(wrapped); }
    } };
    active.add(wrapped); return wrapped;
  };
  const worker = new BookReviewWorker(store, { metadata,
    createProvider: (_input, hooks) => new PiBookReviewer({ hooks, connect: connectOwned }),
    createReaderProvider: (_input, hooks) => new PiBookReviewOperationProvider({ hooks, connect: connectOwned, operation: bookReaderOperation }),
    createIssueProvider: (input, hooks) => new PiBookReviewOperationProvider({ hooks, connect: connectOwned, operation: bookIssueReviewOperationFor(input),
      initialImage: input.scope.version === 'book-issue-review-scope-v2' ? bookVisualRequirementImageInput(store, { ...input, scope: input.scope }, supportsVision) : undefined }),
    createSourceProvider: (input, hooks) => new PiBookReviewOperationProvider({ hooks, connect: connectOwned, operation: bookSourceReviewOperationFor(input),
      initialImage: sourceImage(store, input, supportsVision) }),
    createAggregateProvider: (input, hooks) => new PiBookReviewOperationProvider({ hooks, connect: connectOwned, operation: bookAggregateReviewOperation(input.scope.purpose, input.scope) }),
    createRepairPlanningProvider: (input, hooks) => new PiBookReviewOperationProvider({ hooks, connect: connectOwned, operation: bookRepairPlanningOperationFor(input),
      initialImage:input.scope.version==='book-repair-planning-scope-v2'?bookVisualRequirementImageInput(store,{...input,scope:{projectId:input.scope.targetSet.basis.projectId,...(input.scope.visual?{visual:input.scope.visual}:{})}},supportsVision):undefined }) });
  return { worker, async drain() {
    const results = await Promise.allSettled([...active].map(connection => connection.drain()));
    if (failed || results.some(result => result.status === 'rejected')) throw new DomainError('SESSION_DRAIN_FAILED', 'Book-review request settlement could not be confirmed.');
  } };
}

/** Host-only factories; saved/browser profiles cannot supply transport overrides. */
export function createApiBookReviewSession(store: NovelStoreApi, rawProfile: ApiConnectionProfile, apiKey: string,
  options: { displayName: string; connectionRevision: number; timeoutMs?: number; testOnly?: ApiConnectionOptions['testOnly'] }): BookReviewSession {
  const profile = structuredClone(rawProfile);
  return piSession(store, { connectionId: profile.id, modelId: profile.modelId, protocol: profile.protocol,
    billing: { source: profile.preset === 'openrouter' ? 'openrouter' : 'custom-api', mode: 'api', displayName: options.displayName,
      revision: options.connectionRevision, activity: { operation: 'review' }, ...(profile.pricing ? { pricing: profile.pricing } : {}) } },
    input => createApiConnection(profile, apiKey, { ...input, timeoutMs: options.timeoutMs ?? 600_000, ...(options.testOnly ? { testOnly: options.testOnly } : {}) }), profile.imageInput === true);
}
export function createChatGptBookReviewSession(store: NovelStoreApi, rawProfile: ChatGptConnectionProfile, authorization: ChatGptAuthorization,
  options: { displayName: string; timeoutMs?: number; createTransport?: ChatGptConnectionOptions['createTransport'] }): BookReviewSession {
  const profile = structuredClone(rawProfile);
  return piSession(store, { connectionId: profile.id, modelId: profile.modelId, protocol: 'openai-responses',
    billing: { source: 'chatgpt', mode: 'subscription', displayName: options.displayName, revision: null, activity: { operation: 'review' } } },
    input => createChatGptConnection(profile, authorization, { ...input, timeoutMs: options.timeoutMs ?? 600_000,
      ...(options.createTransport ? { createTransport: options.createTransport } : {}) }), profile.imageInput === true);
}
export function createCopilotBookReviewSession(store: NovelStoreApi, rawProfile: CopilotConnectionProfile, authorization: CopilotAuthorization,
  options: { displayName: string; experimental: true; timeoutMs?: number; supportsVision?: boolean; testOnly?: CopilotBookReviewerOptions['testOnly'] }): BookReviewSession {
  const profile = validateCopilotConnectionProfile(rawProfile);
  const active = new Set<{ drain(): Promise<void> }>();
  const worker = new BookReviewWorker(store, { metadata: { connectionId: profile.id, modelId: profile.modelId, protocol: 'copilot-sdk',
    billing: { source: 'copilot', mode: 'subscription', displayName: options.displayName, revision: null, activity: { operation: 'review' } } },
    createProvider: (_input, hooks): BookReviewProvider => {
      const provider = new CopilotBookReviewer({ accountId: profile.accountId, modelId: profile.modelId, authorization, hooks,
        experimental: options.experimental, timeoutMs: options.timeoutMs ?? 600_000, ...(options.testOnly ? { testOnly: options.testOnly } : {}) });
      active.add(provider);
      return { assess: provider.assess.bind(provider), async drain() { await provider.drain(); active.delete(provider); } };
    }, createReaderProvider: (_input, hooks) => {
      const provider = new CopilotBookReviewOperationProvider({ operation: bookReaderOperation,
        accountId: profile.accountId, modelId: profile.modelId, authorization, hooks,
        experimental: options.experimental, timeoutMs: options.timeoutMs ?? 600_000, ...(options.testOnly ? { testOnly: options.testOnly } : {}) });
      active.add(provider);
      return { assess: provider.assess.bind(provider), async drain() { await provider.drain(); active.delete(provider); } };
    }, createIssueProvider: (input, hooks) => {
      const provider = new CopilotBookReviewOperationProvider({ operation: bookIssueReviewOperationFor(input),
        initialImage: input.scope.version === 'book-issue-review-scope-v2' ? bookVisualRequirementImageInput(store, { ...input, scope: input.scope }, options.supportsVision === true, true) : undefined,
        accountId: profile.accountId, modelId: profile.modelId, authorization, hooks,
        experimental: options.experimental, timeoutMs: options.timeoutMs ?? 600_000, ...(options.testOnly ? { testOnly: options.testOnly } : {}) });
      active.add(provider);
      return { assess: provider.assess.bind(provider), async drain() { await provider.drain(); active.delete(provider); } };
    }, createSourceProvider: (input, hooks) => {
      const provider = new CopilotBookReviewOperationProvider({ operation: bookSourceReviewOperationFor(input),
        initialImage: sourceImage(store, input, options.supportsVision === true, true),
        accountId: profile.accountId, modelId: profile.modelId, authorization, hooks,
        experimental: options.experimental, timeoutMs: options.timeoutMs ?? 600_000, ...(options.testOnly ? { testOnly: options.testOnly } : {}) });
      active.add(provider);
      return { assess: provider.assess.bind(provider), async drain() { await provider.drain(); active.delete(provider); } };
    }, createRepairPlanningProvider: (input, hooks) => {
      const provider = new CopilotBookReviewOperationProvider({ operation: bookRepairPlanningOperationFor(input),
        initialImage:input.scope.version==='book-repair-planning-scope-v2'?bookVisualRequirementImageInput(store,{...input,scope:{projectId:input.scope.targetSet.basis.projectId,...(input.scope.visual?{visual:input.scope.visual}:{})}},options.supportsVision===true,true):undefined,
        accountId: profile.accountId, modelId: profile.modelId, authorization, hooks,
        experimental: options.experimental, timeoutMs: options.timeoutMs ?? 600_000, ...(options.testOnly ? { testOnly: options.testOnly } : {}) });
      active.add(provider);
      return { assess: provider.assess.bind(provider), async drain() { await provider.drain(); active.delete(provider); } };
    }, createAggregateProvider: (input, hooks) => {
      const provider = new CopilotBookReviewOperationProvider({ operation: bookAggregateReviewOperation(input.scope.purpose, input.scope),
        accountId: profile.accountId, modelId: profile.modelId, authorization, hooks,
        experimental: options.experimental, timeoutMs: options.timeoutMs ?? 600_000, ...(options.testOnly ? { testOnly: options.testOnly } : {}) });
      active.add(provider);
      return { assess: provider.assess.bind(provider), async drain() { await provider.drain(); active.delete(provider); } };
    } });
  return { worker, async drain() {
    const results = await Promise.allSettled([...active].map(async provider => { await provider.drain(); active.delete(provider); }));
    const failed = results.find(result => result.status === 'rejected');
    if (failed?.status === 'rejected') throw failed.reason;
  } };
}
