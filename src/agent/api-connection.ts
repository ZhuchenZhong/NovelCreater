import { Worker } from 'node:worker_threads';
import { validatePriceSnapshot } from '../billing/domain.js';
import { OPENROUTER_BASE_URL } from './openrouter.js';
import { createAssistantMessageEventStream, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { ModelErrorCode, ModelRequestMetadata, ModelRequestOutcome, ModelUsage } from '../core/model-usage.js';
import type { ApiConnectionOptions, ApiConnectionProfile, ApiRequestPreparation, ApiWorkerInput, ApiWorkerMessage } from './api-types.js';
import { ModelInvocationObserver, bindModelInvocationHooks } from './model-invocation-observer.js';
import type { ImageReadSpec } from './material-image-transport.js';
export type { ApiConnectionProfile, ApiConnectionOptions, ApiRequestHooks, ApiRequestPreparation } from './api-types.js';

export class ApiConnectionError extends Error {
  constructor(public readonly code: ModelErrorCode | 'INVALID_CONNECTION') {
    super(`Model connection failed: ${code}`);
    this.name = 'ApiConnectionError';
  }
}

/** Pure validation: does not inspect environment, read secrets, spawn a worker or send HTTP. */
export function validateApiConnectionProfile(profile: ApiConnectionProfile): ApiConnectionProfile {
  const invalid = () => { throw new ApiConnectionError('INVALID_CONNECTION'); };
  if (!profile || typeof profile !== 'object' || Array.isArray(profile)) return invalid();
  if ((Object.getPrototypeOf(profile) !== Object.prototype && Object.getPrototypeOf(profile) !== null) ||
    ['id', 'protocol', 'baseUrl', 'modelId'].some(key => !Object.hasOwn(profile, key))) return invalid();
  if (Object.keys(profile).some(key => !['id', 'protocol', 'baseUrl', 'modelId', 'contextWindow', 'maxOutputTokens', 'preset', 'pricing', 'imageInput'].includes(key)) ||
    profile.imageInput !== undefined && typeof profile.imageInput !== 'boolean') return invalid();
  if (typeof profile.id !== 'string' || !/^[^\s\u0000-\u001f\u007f\ud800-\udfff]{1,100}$/u.test(profile.id) ||
    typeof profile.modelId !== 'string' || !profile.modelId.trim() || profile.modelId.length > 200 || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(profile.modelId) ||
    (profile.protocol !== 'openai-completions' && profile.protocol !== 'openai-responses') ||
    typeof profile.baseUrl !== 'string' || profile.baseUrl.length > 2000 || /[\s\\?#\ud800-\udfff]/u.test(profile.baseUrl)) return invalid();
  let url: URL;
  try { url = new URL(profile.baseUrl); } catch { return invalid(); }
  const loopback = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/u.test(url.hostname);
  if (url.username || url.password || url.search || url.hash || !url.hostname ||
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) return invalid();
  const contextWindow = profile.contextWindow ?? 128_000;
  const maxOutputTokens = profile.maxOutputTokens ?? 8_192;
  if (![contextWindow, maxOutputTokens].every(value => Number.isSafeInteger(value) && value > 0 && value <= 16_777_216) ||
    maxOutputTokens > contextWindow || (profile.protocol === 'openai-responses' && maxOutputTokens < 16)) return invalid();
  if (profile.preset !== undefined || profile.pricing !== undefined) {
    if (profile.preset !== 'openrouter' || profile.protocol !== 'openai-completions' || url.href.replace(/\/+$/u, '') !== OPENROUTER_BASE_URL ||
      profile.pricing === undefined) return invalid();
    try { validatePriceSnapshot(profile.pricing); } catch { return invalid(); }
    if (profile.pricing.modelId !== profile.modelId) return invalid();
  }
  return { id: profile.id, protocol: profile.protocol, modelId: profile.modelId,
    baseUrl: url.href.replace(/\/+$/u, ''), contextWindow, maxOutputTokens,
    ...(profile.imageInput !== undefined ? { imageInput: profile.imageInput } : {}),
    ...(profile.preset ? { preset: profile.preset, pricing: structuredClone(profile.pricing!) } : {}) };
}

function failureMessage(model: Model<'openai-completions' | 'openai-responses'>, code: ModelErrorCode): AssistantMessage {
  return { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
    stopReason: code === 'CANCELLED' ? 'aborted' : 'error', errorMessage: code, timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

/**
 * One worker per request isolates the official Pi/OpenAI SDK from ambient account and
 * logging environment. The local host reserves and settles each request durably.
 * Hooks are local transactions and must settle; they are never aborted with HTTP.
 */
export function createApiConnection(rawProfile: ApiConnectionProfile, credential: string | (() => string | Promise<string>), options: ApiConnectionOptions) {
  const profile = validateApiConnectionProfile(rawProfile);
  const validKey = (key: unknown): key is string => typeof key === 'string' && !!key && key.length <= 16_384 && !/[\s\u0000-\u001f\u007f\ud800-\udfff]/u.test(key);
  if (typeof credential !== 'function' && !validKey(credential)) throw new ApiConnectionError('AUTH_REQUIRED');
  const timeoutMs = options?.timeoutMs ?? 120_000;
  const requestPolicy = options?.requestPolicy;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000 ||
    (requestPolicy !== undefined && (requestPolicy !== 'chatgpt-plan' || profile.protocol !== 'openai-responses')) ||
    (options?.imageDirectorStage !== undefined && (requestPolicy !== 'chatgpt-plan' || !['brief', 'review'].includes(options.imageDirectorStage)
      || options.bookReview !== undefined || options.bookRepairWork !== undefined || options.materialUpdate !== undefined || options.materialApplicationPlan !== undefined || options.structurePlan !== undefined)) ||
    (options?.testOnly !== undefined && options.testOnly.openRouterBilling !== true) ||
    (options?.hooks?.observeBilling !== undefined && typeof options.hooks.observeBilling !== 'function') ||
    (options?.hooks?.closeRequestAccounting !== undefined && typeof options.hooks.closeRequestAccounting !== 'function') ||
    (options?.hooks?.receiveSubmission !== undefined && typeof options.hooks.receiveSubmission !== 'function') ||
    (options?.hooks?.recordWritingDelivery !== undefined && typeof options.hooks.recordWritingDelivery !== 'function') ||
    (options?.hooks?.closeRequestOutput !== undefined && typeof options.hooks.closeRequestOutput !== 'function') ||
    (options?.bookReview !== undefined && (typeof options.bookReview.recordDelivery !== 'function' || typeof options.bookReview.receiveRaw !== 'function' || !options.bookReview.packet)) ||
    (options?.bookRepairWork !== undefined && (options.bookReview !== undefined || typeof options.bookRepairWork.recordDelivery !== 'function' || typeof options.bookRepairWork.receiveRaw !== 'function' || !options.bookRepairWork.packet)) ||
    (options?.materialUpdate !== undefined && (options.bookReview !== undefined || options.bookRepairWork !== undefined || typeof options.materialUpdate.recordDelivery !== 'function' || typeof options.materialUpdate.receiveRaw !== 'function' || !options.materialUpdate.packet)) ||
    (options?.materialApplicationPlan !== undefined && (options.bookReview !== undefined || options.bookRepairWork !== undefined || options.materialUpdate !== undefined
      || typeof options.materialApplicationPlan.recordDelivery !== 'function' || typeof options.materialApplicationPlan.receiveRaw !== 'function' || !options.materialApplicationPlan.packet)) ||
    (options?.structurePlan !== undefined && (options.bookReview !== undefined || options.bookRepairWork !== undefined || options.materialUpdate !== undefined || options.materialApplicationPlan !== undefined
      || typeof options.structurePlan.recordDelivery !== 'function' || typeof options.structurePlan.receiveRaw !== 'function' || !options.structurePlan.packet)) ||
    typeof options?.hooks?.beforeRequest !== 'function' || typeof options.hooks.afterRequest !== 'function') throw new ApiConnectionError('INVALID_CONNECTION');
  const invocationHooks = bindModelInvocationHooks(options.hooks);
  const receiveSubmission = options.hooks.receiveSubmission?.bind(options.hooks);
  const recordWritingDelivery = options.hooks.recordWritingDelivery?.bind(options.hooks);
  const closeRequestOutput = options.hooks.closeRequestOutput?.bind(options.hooks);
  const model: Model<'openai-completions' | 'openai-responses'> = {
    id: profile.modelId, name: profile.modelId, api: profile.protocol, provider: requestPolicy ? 'novelcreater-chatgpt-plan' : 'novelcreater-explicit-api',
    baseUrl: profile.baseUrl, input: profile.imageInput ? ['text', 'image'] : ['text'], reasoning: false,
    contextWindow: profile.contextWindow!, maxTokens: profile.maxOutputTokens!,
    // Pi requires numeric prices. These placeholders are never used by our ledger or
    // exposed as measured money/cost; only raw provider token counts are accounted.
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const metadata: ModelRequestMetadata = { connectionId: profile.id, modelId: profile.modelId, protocol: profile.protocol };
  const pending = new Set<Promise<void>>();
  let accountingFailed = false;
  const streamFn: StreamFn = (_requestedModel, context, requestOptions) => {
    const output = createAssistantMessageEventStream();
    const produce = async () => {
      const invocation = new ModelInvocationObserver<ApiRequestPreparation>(invocationHooks);
      let id: string | undefined;
      let outcome: ModelRequestOutcome = { status: 'failed', usage: { status: 'unknown' }, errorCode: 'PROVIDER_ERROR' };
      const unstartedUsage: ModelUsage = { status: 'known', inputTokens: 0, outputTokens: 0, cachedInputTokens: null, reasoningTokens: null };
      // Only this runtime boundary proves no inference was attempted. Missing
      // delivery/usage messages cannot prove that after worker construction starts.
      let workerConstructionStarted = false;
      let message: AssistantMessage | undefined;
      let delivered: ImageReadSpec[] = [];
      let received: Extract<ApiWorkerMessage, { type: 'result' }>['submissions'];
      let receiptFailed = false;
      let bookWrites = Promise.resolve();
      try {
        if (accountingFailed) throw new ApiConnectionError('PROVIDER_ERROR');
        if (requestOptions?.signal?.aborted) throw new ApiConnectionError('CANCELLED');
        const hasImages = context.messages.some(item => (item.role === 'user' || item.role === 'toolResult') && Array.isArray(item.content) && item.content.some(block => block.type === 'image'));
        if (hasImages && (!options.imageTransport || !profile.imageInput)) throw new ApiConnectionError('INVALID_REQUEST');
        const images = options.imageTransport?.prepare(context) ?? [];
        if (images.length && !profile.imageInput) throw new ApiConnectionError('INVALID_REQUEST');
        // A hook failure occurs before worker construction: there is no SDK, DNS or HTTP.
        const image = images[0];
        id = await invocation.reserve(image ? { image: { scopeId: image.scopeId, readId: image.readId, viewHash: image.viewHash } } : undefined);
        if (requestOptions?.signal?.aborted) throw new ApiConnectionError('CANCELLED');
        // Image tasks reserve their durable capacity and request budget before
        // reading an account secret. A rejected lazy read is still settled.
        let apiKey: string;
        try {
          const value = typeof credential === 'function' ? await credential() : credential;
          if (!validKey(value)) throw new Error('AUTH_REQUIRED');
          apiKey = value;
        } catch { throw new ApiConnectionError('AUTH_REQUIRED'); }
        if (requestOptions?.signal?.aborted) throw new ApiConnectionError('CANCELLED');
        const completed = await new Promise<{ message: AssistantMessage; outcome: ModelRequestOutcome; images?: ImageReadSpec[] }>((resolveRequest) => {
          let worker: Worker | undefined;
          let finished = false;
          let ending: ModelErrorCode | undefined;
          let observedUsage: ModelUsage = { status: 'unknown' };
          let terminationTimer: ReturnType<typeof setTimeout> | undefined;
          const finish = (result?: { message: AssistantMessage; outcome: ModelRequestOutcome; images?: ImageReadSpec[] }) => {
            if (finished) return;
            finished = true;
            clearTimeout(deadline);
            if (terminationTimer) clearTimeout(terminationTimer);
            requestOptions?.signal?.removeEventListener('abort', onAbort);
            const code = ending ?? (result ? undefined : 'PROVIDER_ERROR');
            const final = code ? {
              message: failureMessage(model, code),
              outcome: { status: code === 'CANCELLED' ? 'cancelled' as const : 'failed' as const,
                usage: workerConstructionStarted ? observedUsage : unstartedUsage, errorCode: code },
            } : result!;
            // Wait for termination so drain also bounds SDK sockets and late events.
            if (worker) void worker.terminate().then(() => resolveRequest(final), () => resolveRequest(final));
            else resolveRequest(final);
          };
          const stop = (code: ModelErrorCode) => {
            if (finished || ending) return;
            ending = code;
            worker?.postMessage({ type: 'abort' });
            terminationTimer = setTimeout(() => finish(), 100);
          };
          const onAbort = () => stop('CANCELLED');
          const deadline = setTimeout(() => stop('TIMEOUT'), timeoutMs);
          requestOptions?.signal?.addEventListener('abort', onAbort, { once: true });
          if (requestOptions?.signal?.aborted) { stop('CANCELLED'); finish(); return; }
          try {
            const input: ApiWorkerInput = { type: 'novelcreater-api-request-v1', model,
              // Transcript contains model-visible data only; a serialization error fails
              // this already-reserved request without starting HTTP.
              context: structuredClone(context), apiKey, timeoutMs, maxTokens: model.maxTokens, requestPolicy, images,
              ...(recordWritingDelivery ? { captureWritingWire: true } : {}),
              ...(options.imageDirectorStage ? { imageDirectorStage: options.imageDirectorStage } : {}),
              ...(options.bookReview ? { bookReview: structuredClone(options.bookReview.packet) } : {}),
              ...(options.bookRepairWork ? { bookRepairWork: structuredClone(options.bookRepairWork.packet) } : {}),
              ...(options.materialUpdate ? { materialUpdate: structuredClone(options.materialUpdate.packet) } : {}),
              ...(options.materialApplicationPlan ? { materialApplicationPlan: structuredClone(options.materialApplicationPlan.packet) } : {}),
              ...(options.structurePlan ? { structurePlan: structuredClone(options.structurePlan.packet) } : {}),
              ...((profile.preset === 'openrouter' || options.testOnly?.openRouterBilling) && !requestPolicy ? { billingSource: 'openrouter' as const } : {}) };
            if (requestOptions?.signal?.aborted) { stop('CANCELLED'); finish(); return; }
            workerConstructionStarted = true;
            worker = new Worker(new URL('./api-transport-worker.js', import.meta.url), {
              workerData: input, env: {}, stdout: true, stderr: true,
              // No inherited loader/preload/debug flags, which may inspect credentials.
              execArgv: [],
            });
            worker.stdout?.resume(); worker.stderr?.resume();
            worker.on('message', (event: ApiWorkerMessage) => {
              if (finished) return;
              if (event.type === 'writing-delivery' && recordWritingDelivery) {
                bookWrites = bookWrites.then(() => recordWritingDelivery(id!, structuredClone(event.wire))).catch(() => {
                  receiptFailed = true; accountingFailed = true; stop('PROVIDER_ERROR');
                });
              } else if (event.type === 'book-delivery' && options.bookReview) {
                bookWrites = bookWrites.then(() => options.bookReview!.recordDelivery(id!, structuredClone(event.wire))).catch(() => {
                  receiptFailed = true; accountingFailed = true; stop('PROVIDER_ERROR');
                });
              } else if (event.type === 'book-raw' && options.bookReview) {
                bookWrites = bookWrites.then(() => options.bookReview!.receiveRaw(id!, structuredClone(event.raw))).catch(() => {
                  receiptFailed = true; accountingFailed = true; stop('PROVIDER_ERROR');
                });
              } else if (event.type === 'repair-work-delivery' && options.bookRepairWork) {
                bookWrites = bookWrites.then(() => options.bookRepairWork!.recordDelivery(id!, structuredClone(event.wire))).catch(() => {
                  receiptFailed = true; accountingFailed = true; stop('PROVIDER_ERROR');
                });
              } else if (event.type === 'repair-work-raw' && options.bookRepairWork) {
                bookWrites = bookWrites.then(() => options.bookRepairWork!.receiveRaw(id!, structuredClone(event.raw))).catch(() => {
                  receiptFailed = true; accountingFailed = true; stop('PROVIDER_ERROR');
                });
              } else if (event.type === 'material-update-delivery' && options.materialUpdate) {
                bookWrites = bookWrites.then(() => options.materialUpdate!.recordDelivery(id!, structuredClone(event.wire))).catch(() => {
                  receiptFailed = true; accountingFailed = true; stop('PROVIDER_ERROR');
                });
              } else if (event.type === 'material-update-raw' && options.materialUpdate) {
                bookWrites = bookWrites.then(() => options.materialUpdate!.receiveRaw(id!, structuredClone(event.raw))).catch(() => {
                  receiptFailed = true; accountingFailed = true; stop('PROVIDER_ERROR');
                });
              } else if (event.type === 'material-application-plan-delivery' && options.materialApplicationPlan) {
                bookWrites = bookWrites.then(() => options.materialApplicationPlan!.recordDelivery(id!, structuredClone(event.wire))).catch(() => {
                  receiptFailed = true; accountingFailed = true; stop('PROVIDER_ERROR');
                });
              } else if (event.type === 'material-application-plan-raw' && options.materialApplicationPlan) {
                bookWrites = bookWrites.then(() => options.materialApplicationPlan!.receiveRaw(id!, structuredClone(event.raw))).catch(() => {
                  receiptFailed = true; accountingFailed = true; stop('PROVIDER_ERROR');
                });
              } else if (event.type === 'structure-plan-delivery' && options.structurePlan) {
                bookWrites = bookWrites.then(() => options.structurePlan!.recordDelivery(id!, structuredClone(event.wire))).catch(() => {
                  receiptFailed = true; accountingFailed = true; stop('PROVIDER_ERROR');
                });
              } else if (event.type === 'structure-plan-raw' && options.structurePlan) {
                bookWrites = bookWrites.then(() => options.structurePlan!.receiveRaw(id!, structuredClone(event.raw))).catch(() => {
                  receiptFailed = true; accountingFailed = true; stop('PROVIDER_ERROR');
                });
              } else if (event.type === 'usage') observedUsage = event.usage;
              else if (event.type === 'billing') {
                void invocation.observe(event.observation).catch(() => {
                  accountingFailed = true; stop('PROVIDER_ERROR');
                });
              }
              else if (event.type === 'event') { if (!ending) output.push(event.event); }
              else if (event.type === 'result') {
                // Preserve the complete host-received payload even if cancellation
                // already chose the public failure message during worker shutdown.
                received = event.submissions;
                observedUsage = event.outcome.usage; finish(event);
              }
            });
            worker.on('error', () => finish());
            worker.on('exit', () => { if (!finished) finish(); });
          } catch { finish(); }
        });
        message = completed.message;
        outcome = completed.outcome;
        delivered = completed.images ?? [];
      } catch (error) {
        const code = error instanceof ApiConnectionError ? error.code : typeof error === 'object' && error !== null && 'code' in error &&
          ['BUDGET_EXCEEDED', 'MODEL_BUDGET_EXCEEDED', 'MODEL_REQUEST_LIMIT', 'MODEL_TOKEN_LIMIT', 'MODEL_USAGE_UNKNOWN'].includes(String(error.code)) ? 'BUDGET_EXCEEDED' : 'PROVIDER_ERROR';
        const safe: ModelErrorCode = code === 'INVALID_CONNECTION' ? 'PROVIDER_ERROR' : code;
        outcome = { status: safe === 'CANCELLED' ? 'cancelled' : 'failed',
          usage: workerConstructionStarted ? { status: 'unknown' } : unstartedUsage, errorCode: safe };
        message = failureMessage(model, safe);
      }
      // Header/usage observations are written before terminal settlement, including
      // on cancellation. A failed durable write cannot be hidden by a successful model.
      await bookWrites;
      if (id !== undefined) {
        if (received?.length) try { await receiveSubmission?.(id, structuredClone(received)); }
        catch { receiptFailed = true; accountingFailed = true; message = failureMessage(model, 'PROVIDER_ERROR'); }
        try {
          await invocation.settle(outcome);
          if (outcome.status === 'succeeded' && delivered.length && !accountingFailed && !requestOptions?.signal?.aborted) await options.imageTransport!.acknowledge(id, delivered);
        }
        catch {
          // Do not replay a hook whose durable commit may have succeeded. Stop further
          // requests and let drain expose the unknown accounting result to the host.
          accountingFailed = true;
          message = failureMessage(model, 'PROVIDER_ERROR');
        }
        // The worker is gone and the observer has joined billing writes. This closes only
        // this local writer channel, including after a failed settlement/ack hook.
        // Never retry a close whose durable commit may already have succeeded.
        try { await invocation.closeAccounting(); }
        catch { accountingFailed = true; message = failureMessage(model, 'PROVIDER_ERROR'); }
        // An ambiguous receipt commit keeps its output channel reserved for repair.
        if (!receiptFailed) try { await closeRequestOutput?.(id); }
        catch { accountingFailed = true; message = failureMessage(model, 'PROVIDER_ERROR'); }
      }
      if (accountingFailed) message = failureMessage(model, 'PROVIDER_ERROR');
      else if (requestOptions?.signal?.aborted) message = failureMessage(model, 'CANCELLED');
      message ??= failureMessage(model, 'PROVIDER_ERROR');
      if (message.stopReason === 'error' || message.stopReason === 'aborted') output.push({ type: 'error', reason: message.stopReason, error: message });
      else output.push({ type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message });
      output.end();
    };
    const execution = produce().catch(() => {
      accountingFailed = true;
      const error = failureMessage(model, 'PROVIDER_ERROR');
      output.push({ type: 'error', reason: 'error', error }); output.end();
    });
    pending.add(execution);
    void execution.finally(() => pending.delete(execution));
    return output;
  };
  // Public descriptors are detached from the authenticated transport's bound endpoint.
  return { model: structuredClone(model), streamFn, metadata: structuredClone(metadata),
    async drain(): Promise<void> {
      while (pending.size > 0) await Promise.all([...pending]);
      if (accountingFailed) throw new ApiConnectionError('PROVIDER_ERROR');
    },
  };
}
