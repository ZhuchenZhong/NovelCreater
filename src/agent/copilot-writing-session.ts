import { createLiteraryStructureAccess } from './structure-source-tools.js';
import { WritingSubmissionCapture } from './submission-capture.js';
import { writingInvocationAccounting } from './model-invocation-observer.js';
import { createLiteraryMaterialAccess } from './material-tools.js';
import { createLiteraryCanonAccess } from './canon-tools.js';
import type { NovelStoreApi } from '../core/store-api.js';
import { DomainError } from '../core/domain.js';
import type { CopilotAuthorization } from '../auth/copilot-types.js';
import { LocalCopilotAccount } from './local-copilot.js';
import { ChapterWorker, type LiteraryProvider } from './chapter-worker.js';
import { CopilotLiteraryProvider, CopilotProviderError, type CopilotLiteraryProviderOptions } from './copilot-literary-provider.js';
import type { LiteraryExtensionAccess, LiteraryExtensionFactory } from './extension-tools.js';
import { sessionExtensions } from '../extensions/session.js';
import type { BillingContext } from '../billing/types.js';
import { CopilotBookRepairWorkProvider } from './book-repair-work-provider.js';
import { createBookRepairWorkHooks } from './book-repair-work-hooks.js';
import { bookVisualRequirementImageInput } from './book-source-image-transport.js';

/** Non-secret saved metadata; neither endpoint nor account token is accepted. */
export interface CopilotConnectionProfile { id: string; accountId: string; modelId: string }
export type CopilotWritingOptions = Omit<CopilotLiteraryProviderOptions, 'modelId' | 'accountId' | 'authorization' | 'hooks' | 'extensions' | 'memory' | 'materials'> & { extensions?: LiteraryExtensionFactory; displayName?: string };
export function validateCopilotConnectionProfile(value: CopilotConnectionProfile): CopilotConnectionProfile {
  const text = (input: unknown, max: number): input is string => typeof input === 'string' && input.trim().length > 0 && input.length <= max && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(input);
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !['id', 'accountId', 'modelId'].includes(key)) ||
      !text(value.id, 200) || !text(value.accountId, 256) || !text(value.modelId, 200)) throw new CopilotProviderError('INVALID_REQUEST');
  return { id: value.id, accountId: value.accountId, modelId: value.modelId };
}

/** Bind every forwarded model attempt to the current worker lease and durable budget. */
export function createCopilotWritingSession(store: NovelStoreApi, rawProfile: CopilotConnectionProfile,
  authorization: CopilotAuthorization | LocalCopilotAccount, options: CopilotWritingOptions) {
  const profile = validateCopilotConnectionProfile(rawProfile);
  if (options?.experimental !== true) throw new CopilotProviderError('EXPERIMENTAL_REQUIRED');
  const { extensions, displayName, ...providerOptions } = options;
  const settings = { ...providerOptions, ...(options.testOnly ? { testOnly: { ...options.testOnly, ...(options.testOnly.provider ? { provider: structuredClone(options.testOnly.provider) } : {}) } } : {}) };
  // Constructor validation is pure and happens before the worker or a runtime can start.
  new CopilotLiteraryProvider({ ...settings, modelId: profile.modelId, accountId: profile.accountId, authorization, hooks: { beforeRequest: async () => '', afterRequest: async () => {} } });
  const providers: CopilotLiteraryProvider[] = [];
  const repairProviders = new Set<CopilotBookRepairWorkProvider>();
  const accesses: LiteraryExtensionAccess[] = [];
  let drainFailure: DomainError | undefined;
  const worker = new ChapterWorker(store, lease => {
    let admissionError: DomainError | undefined;
    let activity: BillingContext['activity'];
    const submissions = new WritingSubmissionCapture(store, lease);
    const structural = !!store.getJob(lease.projectId, lease.jobId).revision?.structure;
    const access = sessionExtensions(store, lease, extensions);
    if (access) accesses.push(access);
    const literary = new CopilotLiteraryProvider({ ...settings, extensions: access, memory: createLiteraryCanonAccess(store, lease), structure: createLiteraryStructureAccess(store, lease), materials: createLiteraryMaterialAccess(store, lease), modelId: profile.modelId, accountId: profile.accountId, authorization, hooks: {
      async beforeRequest(preparation) {
        try { return submissions.begin({ connectionId: profile.id, modelId: profile.modelId, protocol: 'copilot-sdk',
          billing: { source: 'copilot', mode: 'subscription', displayName: displayName ?? 'GitHub Copilot', revision: null,
            ...(activity ? { activity: structuredClone(activity) } : {}) } }, preparation); }
        catch (error) { if (error instanceof DomainError) admissionError = error; throw error; }
      },
      ...writingInvocationAccounting(store, lease),
        ...(structural ? { recordWritingDelivery: (id: string, wire: import('../book-closure/transport-types.js').BookReviewActualWire) => submissions.delivery(id, wire) } : {}),
        async receiveSubmission(id, calls) { await submissions.receive(id, calls); },
        async closeRequestOutput(id) { await submissions.close(id); },
    } });
    providers.push(literary);
    const invoke = async <T>(current: NonNullable<BillingContext['activity']>, args: readonly unknown[], operation: () => Promise<T>): Promise<T> => {
      admissionError = undefined;
      activity = current;
      submissions.bind(current.operation, args);
      try { return await operation(); } catch (error) { throw admissionError ?? error; }
      finally { activity = undefined; submissions.clear(); }
    };
    const provider: LiteraryProvider = {
      repairWork: async (input, signal) => {
        if (authorization instanceof LocalCopilotAccount) throw new CopilotProviderError('INVALID_REQUEST');
        let rejected: DomainError | undefined;
        const hooks = createBookRepairWorkHooks(store, lease, input, { connectionId: profile.id, modelId: profile.modelId, protocol: 'copilot-sdk',
          billing: { source: 'copilot', mode: 'subscription', displayName: displayName ?? 'GitHub Copilot', revision: null,
            activity: { operation: input.scope.stage === 'apply' ? 'revise' : 'review' } } }, error => { rejected = error; });
        const operation = new CopilotBookRepairWorkProvider({ stage: input.scope.stage, hooks, visualRequirement: !!input.scope.visualRequirement, accountId: profile.accountId, modelId: profile.modelId,
          initialImage: bookVisualRequirementImageInput(store, input, settings.supportsVision === true, true),
          authorization, experimental: true, timeoutMs: settings.timeoutMs, maxModelRequests: settings.maxModelRequests,
          ...(settings.testOnly ? { testOnly: settings.testOnly } : {}) });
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
  return { worker, async drain(): Promise<void> {
    const results = await Promise.allSettled([...Array.from(repairProviders, provider => provider.drain()), ...providers.map(provider => Promise.resolve().then(() => provider.drain())), ...accesses.map(access => Promise.resolve().then(() => access.drain?.()))]);
    if (results.some(result => result.status === 'rejected')) drainFailure ??= new DomainError('SESSION_DRAIN_FAILED', 'Model accounting or tool settlement could not be confirmed.');
    if (drainFailure) throw drainFailure;
  } };
}
