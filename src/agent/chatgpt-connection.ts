import { createAssistantMessageEventStream, type AssistantMessage } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { ChatGptAuthorization } from '../auth/chatgpt-types.js';
import type { ModelErrorCode, ModelRequestOutcome, ModelUsage } from '../core/model-usage.js';
import { createApiConnection, validateApiConnectionProfile, ApiConnectionError } from './api-connection.js';
import type { ApiRequestHooks } from './api-types.js';
import { ModelInvocationObserver, bindModelInvocationHooks } from './model-invocation-observer.js';
import { chatGptMachineError } from './chatgpt-request-policy.js';
import type { LiteraryImageTransport, ImageReadSpec } from './material-image-transport.js';
import type { BookReviewTransport } from '../book-closure/leaf-types.js';
import type { BookRepairWorkTransport } from '../book-closure/repair-work-transport-types.js';
import type { MaterialUpdateTransport } from '../creation/material-update-transport-types.js';
import type { StructurePlanTransport } from '../narrative/structure-plan-types.js';
import type { MaterialApplicationPlanTransport } from '../creation/material-application-plan-types.js';

export interface ChatGptConnectionProfile { id: string; registrationId: string; modelId: string; imageInput?: boolean }
export interface ChatGptModel { slug: string; displayName: string }
export class ChatGptConnectionError extends Error {
  constructor(public readonly code: ModelErrorCode) {
    super(`ChatGPT plan connection failed: ${code}`); this.name = 'ChatGptConnectionError';
  }
}
export interface ChatGptConnectionOptions {
  hooks: ApiRequestHooks;
  timeoutMs?: number;
  imageTransport?: LiteraryImageTransport;
  /** Trusted director-only tool namespace; not accepted from a connection profile. */
  imageDirectorStage?: 'brief' | 'review';
  bookReview?: BookReviewTransport;
  bookRepairWork?: BookRepairWorkTransport;
  materialUpdate?: MaterialUpdateTransport;
  materialApplicationPlan?: MaterialApplicationPlanTransport;
  structurePlan?: StructurePlanTransport;
  /** Trusted host dependency for offline transport tests. Never supplied by an HTTP request or saved profile. */
  createTransport?: typeof createApiConnection;
}
export interface ChatGptModelOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Trusted host test injection; the production URL cannot be configured. */
  fetch?: typeof globalThis.fetch;
}
const BASE_URL = 'https://api.openai.com/v1';
const codes: ModelErrorCode[] = ['AUTH_REQUIRED', 'RATE_LIMITED', 'QUOTA_EXCEEDED', 'CONTEXT_LIMIT', 'INVALID_REQUEST',
  'NETWORK', 'TIMEOUT', 'CANCELLED', 'PROVIDER_ERROR', 'PROTOCOL_ERROR', 'BUDGET_EXCEEDED'];
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, max = 200): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);

export function chatGptErrorCode(error: unknown): ModelErrorCode {
  const code = object(error) ? error.code : undefined;
  if (codes.includes(code as ModelErrorCode)) return code as ModelErrorCode;
  if (['INVALID_CLIENT', 'INVALID_GRANT', 'INVALID_ID_TOKEN', 'IDENTITY_MISMATCH', 'SIGN_IN_REQUIRED', 'PLAN_USAGE_DISABLED'].includes(String(code))) return 'AUTH_REQUIRED';
  if (['MODEL_REQUEST_LIMIT', 'MODEL_TOKEN_LIMIT', 'MODEL_USAGE_UNKNOWN', 'MODEL_BUDGET_EXCEEDED'].includes(String(code))) return 'BUDGET_EXCEEDED';
  return 'PROVIDER_ERROR';
}

export function validateChatGptConnectionProfile(profile: ChatGptConnectionProfile): ChatGptConnectionProfile {
  if (!object(profile) || Object.keys(profile).some(key => !['id', 'registrationId', 'modelId', 'imageInput'].includes(key)) ||
      profile.imageInput !== undefined && typeof profile.imageInput !== 'boolean' ||
      !text(profile.registrationId, 256) || !/^[A-Za-z0-9_-]+$/u.test(profile.registrationId) || profile.registrationId === 'dynamic_agent_client') throw new ChatGptConnectionError('INVALID_REQUEST');
  try { validateApiConnectionProfile({ id: profile.id, modelId: profile.modelId, protocol: 'openai-responses', baseUrl: BASE_URL }); }
  catch { throw new ChatGptConnectionError('INVALID_REQUEST'); }
  return { id: profile.id, registrationId: profile.registrationId, modelId: profile.modelId, ...(profile.imageInput !== undefined ? { imageInput: profile.imageInput } : {}) };
}

function failure(model: ReturnType<typeof createApiConnection>['model'], code: ModelErrorCode): AssistantMessage {
  return { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
    stopReason: code === 'CANCELLED' ? 'aborted' : 'error', errorMessage: code, timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

/** Fixed official route; no endpoint/API-key/auth-cache parameter is accepted. */
export function createChatGptConnection(rawProfile: ChatGptConnectionProfile, authorization: ChatGptAuthorization, options: ChatGptConnectionOptions) {
  const profile = validateChatGptConnectionProfile(rawProfile);
  if (typeof authorization?.useAccessToken !== 'function' || typeof options?.hooks?.beforeRequest !== 'function' ||
      typeof options.hooks.afterRequest !== 'function' ||
      options.hooks.observeBilling !== undefined && typeof options.hooks.observeBilling !== 'function' ||
      options.hooks.closeRequestAccounting !== undefined && typeof options.hooks.closeRequestAccounting !== 'function' ||
      options.hooks.receiveSubmission !== undefined && typeof options.hooks.receiveSubmission !== 'function' ||
      options.hooks.closeRequestOutput !== undefined && typeof options.hooks.closeRequestOutput !== 'function' ||
      options.imageDirectorStage !== undefined && (!['brief', 'review'].includes(options.imageDirectorStage) || options.bookReview !== undefined || options.bookRepairWork !== undefined || options.materialUpdate !== undefined || options.materialApplicationPlan !== undefined || options.structurePlan !== undefined) ||
      options.bookRepairWork !== undefined && (options.bookReview !== undefined || typeof options.bookRepairWork.recordDelivery !== 'function' || typeof options.bookRepairWork.receiveRaw !== 'function' || !options.bookRepairWork.packet) ||
      options.materialUpdate !== undefined && (options.bookReview !== undefined || options.bookRepairWork !== undefined || typeof options.materialUpdate.recordDelivery !== 'function' || typeof options.materialUpdate.receiveRaw !== 'function' || !options.materialUpdate.packet) ||
      options.materialApplicationPlan !== undefined && (options.bookReview !== undefined || options.bookRepairWork !== undefined || options.materialUpdate !== undefined
        || typeof options.materialApplicationPlan.recordDelivery !== 'function' || typeof options.materialApplicationPlan.receiveRaw !== 'function' || !options.materialApplicationPlan.packet) ||
      options.structurePlan !== undefined && (options.bookReview !== undefined || options.bookRepairWork !== undefined || options.materialUpdate !== undefined || options.materialApplicationPlan !== undefined
        || typeof options.structurePlan.recordDelivery !== 'function' || typeof options.structurePlan.receiveRaw !== 'function' || !options.structurePlan.packet) ||
      (options.createTransport !== undefined && typeof options.createTransport !== 'function')) throw new ChatGptConnectionError('INVALID_REQUEST');
  const invocationHooks = bindModelInvocationHooks(options.hooks);
  const receiveSubmission = options.hooks.receiveSubmission?.bind(options.hooks);
  const closeRequestOutput = options.hooks.closeRequestOutput?.bind(options.hooks);
  const factory = options.createTransport ?? createApiConnection;
  const apiProfile = { id: profile.id, modelId: profile.modelId, protocol: 'openai-responses' as const, baseUrl: BASE_URL, ...(profile.imageInput !== undefined ? { imageInput: profile.imageInput } : {}) };
  const transportOptions = { timeoutMs: options.timeoutMs, requestPolicy: 'chatgpt-plan' as const,
    ...(options.imageDirectorStage ? { imageDirectorStage: options.imageDirectorStage } : {}) };
  // Descriptor construction is pure; this placeholder never reaches a network call.
  const template = createApiConnection(apiProfile, 'unused-descriptor-only', { ...transportOptions, hooks: options.hooks });
  const model = template.model;
  const metadata = template.metadata;
  const pending = new Set<Promise<void>>();
  // Connection poison also covers raw/image writes; per-request accounting is
  // owned by the observer. A failed sink must prevent later model traffic.
  let connectionFailed = false;
  const streamFn: StreamFn = (_requestedModel, context, requestOptions) => {
    const output = createAssistantMessageEventStream();
    const produce = async () => {
      const invocation = new ModelInvocationObserver(invocationHooks);
      let requestId: string | undefined;
      let message: AssistantMessage | undefined;
      let delivered: ImageReadSpec[] = [];
      let outcome: ModelRequestOutcome = { status: 'failed', usage: { status: 'unknown' }, errorCode: 'PROVIDER_ERROR' };
      const unstartedUsage: ModelUsage = { status: 'known', inputTokens: 0, outputTokens: 0, cachedInputTokens: null, reasoningTokens: null };
      let innerTransportStarted = false;
      let receiptFailed = false;
      try {
        if (connectionFailed) throw new ChatGptConnectionError('PROVIDER_ERROR');
        if (requestOptions?.signal?.aborted) throw new ChatGptConnectionError('CANCELLED');
        // Budget/lease reservation precedes even token refresh, not only inference HTTP.
        const image = options.imageTransport?.prepare(context)[0];
        const preparation = image ? { image: { scopeId: image.scopeId, readId: image.readId, viewHash: image.viewHash } } : undefined;
        requestId = await invocation.reserve(structuredClone(preparation));
        if (!text(requestId, 256)) throw new ChatGptConnectionError('PROVIDER_ERROR');
        if (requestOptions?.signal?.aborted) throw new ChatGptConnectionError('CANCELLED');
        await authorization.useAccessToken(profile.registrationId, async (accessToken, signal) => {
          if (signal.aborted) throw new ChatGptConnectionError('CANCELLED');
          const connection = factory(apiProfile, accessToken, { ...transportOptions,
            ...(options.bookReview ? { bookReview: { packet: options.bookReview.packet,
              recordDelivery: async (id, wire) => {
                if (id !== requestId) throw new ChatGptConnectionError('PROTOCOL_ERROR');
                try { await options.bookReview!.recordDelivery(id, wire); }
                catch { receiptFailed = true; connectionFailed = true; throw new ChatGptConnectionError('PROVIDER_ERROR'); }
              },
              receiveRaw: async (id, raw) => {
                if (id !== requestId) throw new ChatGptConnectionError('PROTOCOL_ERROR');
                try { await options.bookReview!.receiveRaw(id, raw); }
                catch { receiptFailed = true; connectionFailed = true; throw new ChatGptConnectionError('PROVIDER_ERROR'); }
              },
            } } : {}),
            ...(options.bookRepairWork ? { bookRepairWork: { packet: options.bookRepairWork.packet,
              recordDelivery: async (id, wire) => {
                if (id !== requestId) throw new ChatGptConnectionError('PROTOCOL_ERROR');
                try { await options.bookRepairWork!.recordDelivery(id, wire); }
                catch { receiptFailed = true; connectionFailed = true; throw new ChatGptConnectionError('PROVIDER_ERROR'); }
              },
              receiveRaw: async (id, raw) => {
                if (id !== requestId) throw new ChatGptConnectionError('PROTOCOL_ERROR');
                try { await options.bookRepairWork!.receiveRaw(id, raw); }
                catch { receiptFailed = true; connectionFailed = true; throw new ChatGptConnectionError('PROVIDER_ERROR'); }
              },
            } } : {}),
            ...(options.materialUpdate ? { materialUpdate: { packet: options.materialUpdate.packet,
              recordDelivery: async (id, wire) => {
                if (id !== requestId) throw new ChatGptConnectionError('PROTOCOL_ERROR');
                try { await options.materialUpdate!.recordDelivery(id, wire); }
                catch { receiptFailed = true; connectionFailed = true; throw new ChatGptConnectionError('PROVIDER_ERROR'); }
              },
              receiveRaw: async (id, raw) => {
                if (id !== requestId) throw new ChatGptConnectionError('PROTOCOL_ERROR');
                try { await options.materialUpdate!.receiveRaw(id, raw); }
                catch { receiptFailed = true; connectionFailed = true; throw new ChatGptConnectionError('PROVIDER_ERROR'); }
              },
            } } : {}),
            ...(options.materialApplicationPlan ? { materialApplicationPlan: { packet: options.materialApplicationPlan.packet,
              recordDelivery: async (id, wire) => {
                if (id !== requestId) throw new ChatGptConnectionError('PROTOCOL_ERROR');
                try { await options.materialApplicationPlan!.recordDelivery(id, wire); }
                catch { receiptFailed = true; connectionFailed = true; throw new ChatGptConnectionError('PROVIDER_ERROR'); }
              },
              receiveRaw: async (id, raw) => {
                if (id !== requestId) throw new ChatGptConnectionError('PROTOCOL_ERROR');
                try { await options.materialApplicationPlan!.receiveRaw(id, raw); }
                catch { receiptFailed = true; connectionFailed = true; throw new ChatGptConnectionError('PROVIDER_ERROR'); }
              },
            } } : {}),
            ...(options.structurePlan ? { structurePlan: { packet: options.structurePlan.packet,
              recordDelivery: async (id, wire) => {
                if (id !== requestId) throw new ChatGptConnectionError('PROTOCOL_ERROR');
                try { await options.structurePlan!.recordDelivery(id, wire); }
                catch { receiptFailed = true; connectionFailed = true; throw new ChatGptConnectionError('PROVIDER_ERROR'); }
              },
              receiveRaw: async (id, raw) => {
                if (id !== requestId) throw new ChatGptConnectionError('PROTOCOL_ERROR');
                try { await options.structurePlan!.receiveRaw(id, raw); }
                catch { receiptFailed = true; connectionFailed = true; throw new ChatGptConnectionError('PROVIDER_ERROR'); }
              },
            } } : {}),
            ...(options.imageTransport ? { imageTransport: { ...options.imageTransport,
              prepare: options.imageTransport.prepare.bind(options.imageTransport),
              pending: options.imageTransport.pending.bind(options.imageTransport),
              acknowledge: (id: string, specs: ImageReadSpec[]) => { if (id !== requestId) throw new ChatGptConnectionError('PROTOCOL_ERROR'); delivered = structuredClone(specs); },
            } } : {}), hooks: {
            beforeRequest: async actual => {
              if (JSON.stringify(actual) !== JSON.stringify(preparation)) {
                // Inner admission has no ID and therefore cannot call its after
                // hook. Preserve this host denial for the already-reserved outer
                // request instead of leaving its generic default outcome.
                outcome = { status: 'failed', usage: unstartedUsage, errorCode: 'PROTOCOL_ERROR' };
                throw new ApiConnectionError('PROTOCOL_ERROR');
              }
              return requestId!;
            },
            // The inner transport reports facts for the outer reservation. Only
            // the outer observer settles and closes the durable owner once.
            afterRequest: async (id, value) => {
              if (id !== requestId) throw new ChatGptConnectionError('PROTOCOL_ERROR');
              outcome = structuredClone(value);
            },
            observeBilling: async (id, value) => {
              if (id !== requestId) throw new ChatGptConnectionError('PROTOCOL_ERROR');
              try { await invocation.observe(value); }
              catch { connectionFailed = true; throw new ChatGptConnectionError('PROVIDER_ERROR'); }
            },
            receiveSubmission: async (id, calls) => {
              try {
                if (id !== requestId) throw new ChatGptConnectionError('PROTOCOL_ERROR');
                await receiveSubmission?.(id, structuredClone(calls));
              } catch { receiptFailed = true; connectionFailed = true; throw new ChatGptConnectionError('PROVIDER_ERROR'); }
            },
            ...(options.hooks.recordWritingDelivery ? { recordWritingDelivery: async (id: string, wire: import('../book-closure/transport-types.js').BookReviewActualWire) => {
              try {
                if (id !== requestId) throw new ChatGptConnectionError('PROTOCOL_ERROR');
                await options.hooks.recordWritingDelivery!(id, structuredClone(wire));
              } catch { receiptFailed = true; connectionFailed = true; throw new ChatGptConnectionError('PROVIDER_ERROR'); }
            } } : {}),
          } });
          try {
            if (signal.aborted) throw new ChatGptConnectionError('CANCELLED');
            innerTransportStarted = true;
            const stream = await connection.streamFn(connection.model, context, { ...requestOptions, signal });
            for await (const event of stream) if (event.type !== 'done' && event.type !== 'error' && !signal.aborted) output.push(event);
            message = await stream.result();
          } finally { await connection.drain(); }
        }, requestOptions?.signal);
      } catch (error) {
        const code = requestOptions?.signal?.aborted ? 'CANCELLED' : chatGptErrorCode(error);
        // Before invoking the inner transport, auth/admission failure cannot use
        // inference tokens. Once invoked, only its observed outcome is evidence.
        outcome = { status: code === 'CANCELLED' ? 'cancelled' : 'failed',
          usage: innerTransportStarted ? outcome.usage : unstartedUsage, errorCode: code };
        message = failure(model, code);
      }
      if (requestId !== undefined) {
        try {
          await invocation.settle(outcome);
          if (outcome.status === 'succeeded' && delivered.length && !requestOptions?.signal?.aborted) await options.imageTransport!.acknowledge(requestId, delivered);
        }
        catch { connectionFailed = true; message = failure(model, 'PROVIDER_ERROR'); }
        // Only the outer owner closes: the inner connection has already drained,
        // and outer authorization/settlement/image acknowledgement are all terminal.
        try { await invocation.closeAccounting(); }
        catch { connectionFailed = true; message = failure(model, 'PROVIDER_ERROR'); }
        if (!receiptFailed) try { await closeRequestOutput?.(requestId); }
        catch { connectionFailed = true; message = failure(model, 'PROVIDER_ERROR'); }
      }
      message ??= failure(model, 'PROVIDER_ERROR');
      if (!connectionFailed && requestOptions?.signal?.aborted) message = failure(model, 'CANCELLED');
      if (message.stopReason === 'stop' || message.stopReason === 'toolUse') output.push({ type: 'done', reason: message.stopReason, message });
      else {
        const error = message.stopReason === 'aborted' || message.stopReason === 'error' ? message : failure(model, 'PROTOCOL_ERROR');
        output.push({ type: 'error', reason: error.stopReason as 'error' | 'aborted', error });
      }
      output.end();
    };
    const execution = produce().catch(() => {
      connectionFailed = true;
      const error = failure(model, 'PROVIDER_ERROR');
      output.push({ type: 'error', reason: 'error', error }); output.end();
    });
    pending.add(execution); void execution.finally(() => pending.delete(execution));
    return output;
  };
  return { model: structuredClone(model), metadata: structuredClone(metadata), streamFn,
    async drain(): Promise<void> {
      while (pending.size) await Promise.all([...pending]);
      if (connectionFailed) throw new ApiConnectionError('PROVIDER_ERROR');
    } };
}

async function race<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let handler: (() => void) | undefined;
  const stop = () => new ChatGptConnectionError(signal.reason instanceof ChatGptConnectionError ? signal.reason.code : 'CANCELLED');
  if (signal.aborted) { void promise.catch(() => {}); throw stop(); }
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      handler = () => reject(stop()); signal.addEventListener('abort', handler, { once: true });
      if (signal.aborted) handler();
    })]);
  } finally { if (handler) signal.removeEventListener('abort', handler); }
}

/** Account-specific catalog; order and display visibility come only from the server. */
export async function listChatGptModels(authorization: ChatGptAuthorization, registrationId: string, options: ChatGptModelOptions = {}): Promise<ChatGptModel[]> {
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000 || typeof authorization?.useAccessToken !== 'function') throw new ChatGptConnectionError('INVALID_REQUEST');
  const fetcher = options.fetch ?? globalThis.fetch;
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new ChatGptConnectionError('TIMEOUT')), timeoutMs);
  const caller = options.signal ? AbortSignal.any([options.signal, deadline.signal]) : deadline.signal;
  try {
    return await authorization.useAccessToken(registrationId, async (accessToken, authorizedSignal) => {
      const signal = AbortSignal.any([authorizedSignal, caller]);
      const response = await race(Promise.resolve().then(() => {
        if (signal.aborted) throw new ChatGptConnectionError('CANCELLED');
        return fetcher(`${BASE_URL}/models`, { method: 'GET', headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' }, redirect: 'manual', signal });
      }), signal);
      if (response.status >= 300 && response.status < 400) { void response.body?.cancel().catch(() => {}); throw new ChatGptConnectionError('PROTOCOL_ERROR'); }
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = []; let bytes = 0;
      if (reader) try {
        for (;;) {
          const chunk = await race(reader.read(), signal); if (chunk.done) break;
          bytes += chunk.value.byteLength; if (bytes > 1_048_576) throw new ChatGptConnectionError('PROTOCOL_ERROR');
          chunks.push(chunk.value);
        }
      } finally { void reader.cancel().catch(() => {}); }
      let value: unknown;
      try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* sanitized below */ }
      if (!response.ok) throw new ChatGptConnectionError(chatGptMachineError(value) ??
        (response.status === 401 || response.status === 403 ? 'AUTH_REQUIRED' : response.status === 429 ? 'RATE_LIMITED' : response.status === 400 ? 'INVALID_REQUEST' : 'PROVIDER_ERROR'));
      if (!object(value) || !Array.isArray(value.models) || value.models.length > 1_000) throw new ChatGptConnectionError('PROTOCOL_ERROR');
      const models: ChatGptModel[] = [];
      const seen = new Set<string>();
      for (const item of value.models) {
        if (!object(item)) throw new ChatGptConnectionError('PROTOCOL_ERROR');
        if (item.visibility !== 'list') continue;
        if (!text(item.slug) || !text(item.display_name, 256) || seen.has(item.slug)) throw new ChatGptConnectionError('PROTOCOL_ERROR');
        seen.add(item.slug); models.push({ slug: item.slug, displayName: item.display_name });
      }
      return models;
    }, caller);
  } catch (error) {
    const code = deadline.signal.aborted ? 'TIMEOUT' : options.signal?.aborted ? 'CANCELLED' :
      error instanceof ChatGptConnectionError ? error.code : object(error) && 'code' in error ? chatGptErrorCode(error) : 'NETWORK';
    throw new ChatGptConnectionError(code);
  } finally { clearTimeout(timer); }
}
