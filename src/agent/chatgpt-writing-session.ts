import { createLiteraryStructureAccess } from './structure-source-tools.js';
import { WritingSubmissionCapture } from './submission-capture.js';
import { writingInvocationAccounting } from './model-invocation-observer.js';
import { createLiteraryMaterialAccess } from './material-tools.js';
import { createLiteraryCanonAccess } from './canon-tools.js';
import type { NovelStoreApi } from '../core/store-api.js';
import { DomainError } from '../core/domain.js';
import type { ChatGptAuthorization } from '../auth/chatgpt-types.js';
import { ChapterWorker, type LiteraryProvider } from './chapter-worker.js';
import { PiLiteraryProvider } from './pi-literary-provider.js';
import { LocalCodexClient } from './local-codex.js';
import { createLocalCodexConnection } from './local-codex-connection.js';
import type { ApiRequestHooks } from './api-types.js';
import { createChatGptConnection, type ChatGptConnectionProfile, type ChatGptConnectionOptions } from './chatgpt-connection.js';
import type { LiteraryExtensionAccess, LiteraryExtensionFactory } from './extension-tools.js';
import { sessionExtensions } from '../extensions/session.js';
import type { BillingContext } from '../billing/types.js';
import { PiBookRepairWorkProvider } from './book-repair-work-provider.js';
import { createBookRepairWorkHooks } from './book-repair-work-hooks.js';
import { bookVisualRequirementImageInput } from './book-source-image-transport.js';

/** The same literary pipeline and durable ledger, with a fixed subscription billing source. */
export function createChatGptWritingSession(store: NovelStoreApi, rawProfile: ChatGptConnectionProfile,
  authorization: ChatGptAuthorization | LocalCodexClient, options: Omit<ChatGptConnectionOptions, 'hooks'> & { extensions?: LiteraryExtensionFactory; displayName?: string } = {}) {
  const { extensions, displayName, ...connectionOptions } = options;
  const profile = structuredClone(rawProfile);
  const connections: { drain(): Promise<void> }[] = [];
  const repairProviders = new Set<PiBookRepairWorkProvider>();
  const accesses: LiteraryExtensionAccess[] = [];
  let drainFailure: DomainError | undefined;
  const worker = new ChapterWorker(store, lease => {
    let admissionError: DomainError | undefined;
    let activity: BillingContext['activity'];
    const submissions = new WritingSubmissionCapture(store, lease);
    const structural = !!store.getJob(lease.projectId, lease.jobId).revision?.structure;
    const materials = createLiteraryMaterialAccess(store, lease);
    const hooks: ApiRequestHooks = {
      async beforeRequest(preparation) {
        try { return submissions.begin({ connectionId: profile.id, modelId: profile.modelId, protocol: 'openai-responses',
          billing: { source: 'chatgpt', mode: 'subscription', displayName: displayName ?? 'ChatGPT', revision: null,
            ...(activity ? { activity: structuredClone(activity) } : {}) } }, preparation); }
        catch (error) { if (error instanceof DomainError) admissionError = error; throw error; }
      },
      ...writingInvocationAccounting(store, lease),
        ...(structural ? { recordWritingDelivery: (id: string, wire: import('../book-closure/transport-types.js').BookReviewActualWire) => submissions.delivery(id, wire) } : {}),
        async receiveSubmission(id, calls) { await submissions.receive(id, calls); },
        async closeRequestOutput(id) { await submissions.close(id); },
    };
    const connection = authorization instanceof LocalCodexClient
      ? createLocalCodexConnection(profile, authorization, hooks, options.timeoutMs)
      : createChatGptConnection(profile, authorization, { ...connectionOptions, imageTransport: materials.imageTransport, hooks });
    connections.push(connection);
    const access = sessionExtensions(store, lease, extensions);
    if (access) accesses.push(access);
    const literary = new PiLiteraryProvider({ ...connection, inlineContext: authorization instanceof LocalCodexClient, extensions: access, memory: createLiteraryCanonAccess(store, lease), structure: createLiteraryStructureAccess(store, lease), materials });
    const invoke = async <T>(current: NonNullable<BillingContext['activity']>, args: readonly unknown[], operation: () => Promise<T>) => {
      admissionError = undefined;
      activity = current;
      submissions.bind(current.operation, args);
      try { return await operation(); } catch (error) { throw admissionError ?? error; }
      finally { activity = undefined; submissions.clear(); }
    };
    const provider: LiteraryProvider = {
      repairWork: async (input, signal) => {
        if (authorization instanceof LocalCodexClient) throw new DomainError('LOCAL_TEXT_ONLY', 'Local Codex supports text writing only.');
        let rejected: DomainError | undefined;
        const hooks = createBookRepairWorkHooks(store, lease, input, { connectionId: profile.id, modelId: profile.modelId, protocol: 'openai-responses',
          billing: { source: 'chatgpt', mode: 'subscription', displayName: displayName ?? 'ChatGPT', revision: null,
            activity: { operation: input.scope.stage === 'apply' ? 'revise' : 'review' } } }, error => { rejected = error; });
        const operation = new PiBookRepairWorkProvider({ stage: input.scope.stage, hooks, visualRequirement: !!input.scope.visualRequirement,
          initialImage: bookVisualRequirementImageInput(store, input, profile.imageInput === true),
          connect: transport => createChatGptConnection(profile, authorization, { ...connectionOptions, ...transport }) });
        repairProviders.add(operation);
        try { return await operation.assess(input, signal); } catch (error) { throw rejected ?? error; }
        finally {
          try { await operation.drain(); repairProviders.delete(operation); }
          catch { drainFailure ??= new DomainError('SESSION_DRAIN_FAILED', 'Model accounting or tool settlement could not be confirmed.'); throw drainFailure; }
        }
      },
      intent: (...args) => invoke({ operation: 'book-intent' }, args, () => literary.intent(...args)),
      organize: (...args) => invoke({ operation: 'organize' }, args, () => literary.organize(...args)),
      design: (...args) => invoke({ operation: 'design', creationStage: args[0].creation.stage }, args, () => literary.design(...args)),
      plan: (...args) => invoke({ operation: 'plan' }, args, () => literary.plan(...args)),
      futureReplan: (...args) => invoke({ operation: 'plan' }, args, () => literary.futureReplan(...args)),
      replan: (...args) => invoke({ operation: 'replan' }, args, () => literary.replan(...args)),
      draft: (...args) => invoke({ operation: 'draft' }, args, () => literary.draft(...args)),
      review: (...args) => invoke({ operation: 'review', checkKind: args[2] }, args, () => literary.review(...args)),
      revise: (...args) => invoke({ operation: 'revise' }, args, () => literary.revise(...args)),
    };
    return provider;
  });
  return { worker, async drain() {
    const results = await Promise.allSettled([...Array.from(repairProviders, provider => provider.drain()), ...connections.map(connection => Promise.resolve().then(() => connection.drain())), ...accesses.map(access => Promise.resolve().then(() => access.drain?.()))]);
    if (results.some(result => result.status === 'rejected')) drainFailure ??= new DomainError('SESSION_DRAIN_FAILED', 'Model accounting or tool settlement could not be confirmed.');
    if (drainFailure) throw drainFailure;
  } };
}
