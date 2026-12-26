import type { StructurePlanTransport } from '../narrative/structure-plan-types.js';
import { validateStructurePlanRawOutput, validateStructurePlanWire } from './structure-plan-wire.js';
import { validateStructureWritingWireBounds } from '../narrative/structure-writing-wire.js';
import { CopilotRequestHandler, type CopilotRequestContext, type CopilotWebSocketHandler } from '@github/copilot-sdk';
import type { ApiRequestHooks, ApiRequestPreparation } from './api-types.js';
import { ModelInvocationObserver, bindModelInvocationHooks, type ModelInvocationHooks } from './model-invocation-observer.js';
import type { ModelErrorCode, ModelRequestOutcome, ModelUsage } from '../core/model-usage.js';
import type { LiteraryImageTransport, ImageReadSpec } from './material-image-transport.js';
import { validateImageWire } from './image-wire.js';
import { boundedSubmissionCalls } from './submission-capture.js';
import type { BookReviewTransport } from '../book-closure/leaf-types.js';
import { bookReviewRawFromBody, validateBookReviewWire } from './book-review-wire.js';
import type { BookRepairWorkTransport } from '../book-closure/repair-work-transport-types.js';
import { validateBookRepairWorkRawOutput, validateBookRepairWorkWire } from './book-repair-work-wire.js';
import type { ImageDirectorWireProjection } from './image-director-transport.js';
import type { MaterialUpdateTransport } from '../creation/material-update-transport-types.js';
import { validateMaterialUpdateRawOutput, validateMaterialUpdateWire } from './material-update-wire.js';
import type { MaterialApplicationPlanTransport } from '../creation/material-application-plan-types.js';
import { validateMaterialApplicationPlanRawOutput, validateMaterialApplicationPlanWire } from './material-application-plan-wire.js';

export class CopilotProviderError extends Error {
  constructor(public readonly code: ModelErrorCode | 'NO_SUBMISSION' | 'EXPERIMENTAL_REQUIRED' | 'RUNTIME_INCOMPATIBLE') {
    super(`Copilot literary operation failed: ${code}`); this.name = 'CopilotProviderError';
  }
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export function copilotErrorCode(error: unknown): ModelErrorCode {
  const code = object(error) ? error.code : undefined;
  if (['AUTH_REQUIRED', 'RATE_LIMITED', 'QUOTA_EXCEEDED', 'CONTEXT_LIMIT', 'INVALID_REQUEST', 'NETWORK', 'TIMEOUT', 'CANCELLED', 'PROVIDER_ERROR', 'PROTOCOL_ERROR', 'BUDGET_EXCEEDED'].includes(String(code))) return code as ModelErrorCode;
  if (['MODEL_REQUEST_LIMIT', 'MODEL_TOKEN_LIMIT', 'MODEL_USAGE_UNKNOWN', 'MODEL_BUDGET_EXCEEDED'].includes(String(code))) return 'BUDGET_EXCEEDED';
  if (['SIGN_IN_REQUIRED', 'CLIENT_NOT_CONFIGURED'].includes(String(code))) return 'AUTH_REQUIRED';
  return 'PROVIDER_ERROR';
}
export async function copilotRace<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let listener: (() => void) | undefined;
  const aborted = () => signal.reason instanceof CopilotProviderError ? signal.reason : new CopilotProviderError('CANCELLED');
  if (signal.aborted) { void promise.catch(() => {}); throw aborted(); }
  try { return await Promise.race([promise, new Promise<never>((_, reject) => {
    listener = () => reject(aborted()); signal.addEventListener('abort', listener, { once: true }); if (signal.aborted) listener();
  })]); } finally { if (listener) signal.removeEventListener('abort', listener); }
}
const hosts = new Set(['api.githubcopilot.com', 'api.individual.githubcopilot.com', 'api.business.githubcopilot.com', 'api.enterprise.githubcopilot.com']);
const paths = new Set(['/chat/completions', '/responses', '/v1/chat/completions', '/v1/responses']);
const catalogs = new Set([...hosts].map(host => `https://${host}/models`));

/** The native runtime routes models.list through the same transport as inference. */
export class CopilotCatalogHandler extends CopilotRequestHandler {
  constructor(private readonly lifetime: AbortSignal, private readonly read: typeof fetch = globalThis.fetch) { super(); }
  override async sendRequest(request: Request, context: CopilotRequestContext): Promise<Response> {
    if (context.transport !== 'http' || request.method !== 'GET' || request.body || !catalogs.has(request.url) ||
        context.url !== request.url || context.parentAgentId) throw new CopilotProviderError('PROTOCOL_ERROR');
    const signal = AbortSignal.any([this.lifetime, request.signal, context.signal, AbortSignal.timeout(20_000)]);
    signal.throwIfAborted();
    const headers = new Headers(request.headers);
    for (const name of ['cookie', 'host', 'connection', 'transfer-encoding', 'content-length', 'upgrade', 'proxy-authorization']) headers.delete(name);
    const response = await this.read(request.url, { method: 'GET', headers, signal, redirect: 'manual' });
    if (response.status >= 300 && response.status < 400 || response.redirected) {
      await response.body?.cancel().catch(() => {});
      throw new CopilotProviderError('PROTOCOL_ERROR');
    }
    return response;
  }
  override async openWebSocket(): Promise<never> { throw new CopilotProviderError('PROTOCOL_ERROR'); }
}

export function validateCopilotModelUrl(raw: string, fixtureOrigin?: string): URL {
  let url: URL; try { url = new URL(raw); } catch { throw new CopilotProviderError('PROTOCOL_ERROR'); }
  if (/[?#\\]/u.test(raw) || url.username || url.password || !paths.has(url.pathname) ||
      !(url.protocol === 'https:' && !url.port && hosts.has(url.hostname) || fixtureOrigin !== undefined && url.origin === fixtureOrigin)) throw new CopilotProviderError('PROTOCOL_ERROR');
  return url;
}
function rawUsage(value: unknown): ModelUsage {
  if (!object(value)) return { status: 'unknown' };
  const input = value.input_tokens ?? value.prompt_tokens, output = value.output_tokens ?? value.completion_tokens;
  const count = (number: unknown) => Number.isSafeInteger(number) && (number as number) >= 0 && (number as number) <= 1_000_000_000;
  const inputDetails = value.input_tokens_details ?? value.prompt_tokens_details;
  const outputDetails = value.output_tokens_details ?? value.completion_tokens_details;
  const cached = object(inputDetails) ? inputDetails.cached_tokens : undefined;
  const reasoning = object(outputDetails) ? outputDetails.reasoning_tokens : undefined;
  if (!count(input) || !count(output) || cached !== undefined && (!count(cached) || (cached as number) > (input as number)) ||
      reasoning !== undefined && (!count(reasoning) || (reasoning as number) > (output as number))) return { status: 'unknown' };
  return { status: 'known', inputTokens: input as number, outputTokens: output as number,
    cachedInputTokens: cached === undefined ? null : cached as number, reasoningTokens: reasoning === undefined ? null : reasoning as number };
}
export interface CopilotReply { calls: { id?: string; name: string; arguments: unknown }[]; outputChars: number }
function parseReply(bytes: Uint8Array, sse: boolean, responses: boolean, observeUsage: (usage: ModelUsage) => void,
  retainTerminalWithoutDone = false): { reply: CopilotReply; usage: ModelUsage } {
  const events: unknown[] = []; let done = false;
  let usage: ModelUsage = { status: 'unknown' }, terminal = false, outputChars = 0;
  const retainUsage = (value: unknown) => {
    const next = rawUsage(value);
    // Provider counts describe this request, not increments. Repeated frames
    // must not add charges, and malformed later usage cannot erase known counts.
    if (next.status === 'known' || usage.status === 'unknown') {
      usage = next; observeUsage(usage);
    }
  };
  const readEvent = (data: string) => {
    const value: unknown = JSON.parse(data);
    // Preserve each complete frame before parsing later JSON or any tool calls.
    // A corrupt tail still fails the request without discarding earlier usage.
    if (object(value)) {
      if (object(value.usage)) retainUsage(value.usage);
      if (responses) {
        // Failed and incomplete terminal responses can still report paid usage.
        // Capture it here; the validation below continues to reject their output.
        const meteredTerminal = value.type === 'response.completed' || value.type === 'response.failed' || value.type === 'response.incomplete';
        const response = sse ? meteredTerminal && object(value.response) ? value.response : undefined : value;
        if (response) retainUsage(response.usage);
      }
    }
    events.push(value);
  };
  let source: string;
  try { source = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch (error) {
    if (sse) {
      // A cancelled read may leave half a UTF-8 character after an earlier
      // complete usage frame. Recover only strictly decoded, blank-line-ended
      // frames before the first corrupt frame; never decode with replacement
      // characters or create a reply/receipt from this damaged response.
      let start = 0, lineStart = 0;
      try {
        for (let index = 0; index < bytes.length; index++) {
          if (bytes[index] !== 10) continue;
          const blank = index === lineStart || index === lineStart + 1 && bytes[lineStart] === 13;
          lineStart = index + 1;
          if (!blank) continue;
          // Only the stream's initial BOM may be ignored, not a later frame's.
          const frame = new TextDecoder('utf-8', { fatal: true, ignoreBOM: start !== 0 }).decode(bytes.subarray(start, index + 1));
          start = index + 1;
          const data = frame.replaceAll('\r\n', '\n').split('\n').filter(line => line.startsWith('data:'))
            .map(line => line.slice(5).trimStart()).join('\n');
          if (data && data !== '[DONE]') readEvent(data);
        }
      } catch { /* Earlier complete usage remains; corrupt frames grant nothing. */ }
    }
    throw error;
  }
  if (sse) {
    for (const frame of source.replaceAll('\r\n', '\n').split('\n\n')) {
      const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
      if (!data) continue;
      if (data === '[DONE]') { done = true; continue; }
      readEvent(data);
    }
  } else readEvent(source);
  const calls: CopilotReply['calls'] = [], streamedCalls = new Map<number, { id: string; name: string; args: string }>();
  for (const value of events) {
    if (!object(value)) throw new CopilotProviderError('PROTOCOL_ERROR');
    if (responses) {
      if (value.type === 'response.failed' || value.type === 'response.incomplete' || value.type === 'error') throw new CopilotProviderError('PROTOCOL_ERROR');
      const response = sse ? value.type === 'response.completed' && object(value.response) ? value.response : undefined : value;
      if (response) {
        if (response.status !== 'completed' || !Array.isArray(response.output)) throw new CopilotProviderError('PROTOCOL_ERROR');
        terminal = true;
        for (const item of response.output) {
          if (!object(item)) throw new CopilotProviderError('PROTOCOL_ERROR');
          if (item.type === 'function_call') {
            if (typeof item.name !== 'string' || typeof item.arguments !== 'string') throw new CopilotProviderError('PROTOCOL_ERROR');
            calls.push({ ...(typeof item.call_id === 'string' ? { id: item.call_id } : {}), name: item.name, arguments: JSON.parse(item.arguments) });
          }
          // Responses can attach a large opaque resume token to a reasoning
          // item. It is transport metadata, not generated prose. Bound the
          // entire wire separately and keep summaries, text and all tool args.
          if (item.type === 'reasoning' && typeof item.encrypted_content === 'string') {
            const { encrypted_content: _opaque, ...visible } = item;
            outputChars += [...JSON.stringify(visible)].length;
          } else outputChars += [...JSON.stringify(item)].length;
        }
      }
    } else {
      if (!Array.isArray(value.choices)) throw new CopilotProviderError('PROTOCOL_ERROR');
      for (const choice of value.choices) {
        if (!object(choice) || choice.index !== 0) throw new CopilotProviderError('PROTOCOL_ERROR');
        if (choice.finish_reason !== null && choice.finish_reason !== undefined) {
          if (!['stop', 'tool_calls'].includes(String(choice.finish_reason))) throw new CopilotProviderError('PROTOCOL_ERROR'); terminal = true;
        }
        const message = sse ? choice.delta : choice.message;
        if (!object(message)) throw new CopilotProviderError('PROTOCOL_ERROR');
        if (typeof message.content === 'string') outputChars += [...message.content].length;
        if (typeof message.reasoning_content === 'string') outputChars += [...message.reasoning_content].length;
        if (message.tool_calls !== undefined) {
          if (!Array.isArray(message.tool_calls)) throw new CopilotProviderError('PROTOCOL_ERROR');
          for (const call of message.tool_calls) {
            if (!object(call) || !object(call.function)) throw new CopilotProviderError('PROTOCOL_ERROR');
            const fn = call.function;
            if (!sse) {
              if (call.type !== 'function' || typeof fn.name !== 'string' || typeof fn.arguments !== 'string') throw new CopilotProviderError('PROTOCOL_ERROR');
              calls.push({ ...(typeof call.id === 'string' ? { id: call.id } : {}), name: fn.name, arguments: JSON.parse(fn.arguments) }); outputChars += [...fn.arguments].length;
            } else {
              if (!Number.isSafeInteger(call.index) || (call.index as number) < 0) throw new CopilotProviderError('PROTOCOL_ERROR');
              const old = streamedCalls.get(call.index as number) ?? { id: '', name: '', args: '' };
              if (fn.name !== undefined && typeof fn.name !== 'string' || fn.arguments !== undefined && typeof fn.arguments !== 'string') throw new CopilotProviderError('PROTOCOL_ERROR');
              if (typeof call.id === 'string') old.id += call.id;
              old.name += fn.name ?? ''; old.args += fn.arguments ?? ''; streamedCalls.set(call.index as number, old);
            }
          }
        }
      }
    }
  }
  for (const call of streamedCalls.values()) { calls.push({ ...(call.id ? { id: call.id } : {}), name: call.name, arguments: JSON.parse(call.args) }); outputChars += [...call.args].length; }
  if (!terminal || sse && !responses && !done && !retainTerminalWithoutDone) throw new CopilotProviderError('PROTOCOL_ERROR');
  return { reply: { calls, outputChars }, usage };
}
export interface CopilotHttpOptions {
  hooks: ApiRequestHooks; signal: AbortSignal; sessionId: string; modelId: string; maxRequests: number; timeoutMs: number;
  beforeForward(): Promise<void>;
  /** Local client sessions must prove tool isolation and delivery of the bound context before spending. */
  validateLocalInput?(payload: Record<string, unknown>): void;
  maxInputChars?: number;
  imageTransport?: LiteraryImageTransport;
  /** Trusted image-director host only. No profile/HTTP/model argument can set it. */
  imageDirectorProjection?: ImageDirectorWireProjection;
  bookReview?: BookReviewTransport;
  bookRepairWork?: BookRepairWorkTransport;
  materialUpdate?: MaterialUpdateTransport;
  materialApplicationPlan?: MaterialApplicationPlanTransport;
  structurePlan?: StructurePlanTransport;
  inspectReply(reply: CopilotReply, requestNumber: number): void;
  fail(error: CopilotProviderError): void;
  /** Test-host dependencies; never accepted in a saved connection or user request. */
  fetch?: typeof globalThis.fetch;
  fixtureOrigin?: string;
}
/** Full responses are bounded and settled before runtime can execute returned tools. */
export class CopilotHttpHandler extends CopilotRequestHandler {
  #pending = new Set<Promise<Response>>(); #failed = false; #requests = 0;
  readonly #invocationHooks: ModelInvocationHooks<ApiRequestPreparation>;
  constructor(private readonly options: CopilotHttpOptions) {
    super(); if ([options.bookReview, options.bookRepairWork, options.materialUpdate, options.materialApplicationPlan, options.structurePlan].filter(Boolean).length > 1) throw new CopilotProviderError('INVALID_REQUEST');
    if (options.imageDirectorProjection && (!options.imageTransport || options.bookReview || options.bookRepairWork || options.materialUpdate || options.materialApplicationPlan || options.structurePlan)) throw new CopilotProviderError('INVALID_REQUEST');
    this.#invocationHooks = bindModelInvocationHooks(options.hooks);
  }
  get requestCount(): number { return this.#requests; }
  async drain(): Promise<void> { while (this.#pending.size) await Promise.allSettled([...this.#pending]); }
  override sendRequest(request: Request, context: CopilotRequestContext): Promise<Response> {
    if (request.method === 'GET' && catalogs.has(request.url) && !this.options.fixtureOrigin && !this.#failed &&
        (!context.sessionId || context.sessionId === this.options.sessionId)) {
      return new CopilotCatalogHandler(this.options.signal, this.options.fetch).sendRequest(request, context);
    }
    const task = this.#send(request, context); this.#pending.add(task);
    void task.then(() => this.#pending.delete(task), () => this.#pending.delete(task)); return task;
  }
  override async openWebSocket(_context: CopilotRequestContext): Promise<CopilotWebSocketHandler> {
    const error = new CopilotProviderError('PROTOCOL_ERROR'); this.#failed = true; this.options.fail(error); throw error;
  }
  async #send(request: Request, context: CopilotRequestContext): Promise<Response> {
    const invocation = new ModelInvocationObserver(this.#invocationHooks);
    let requestId: string | undefined, outcome: ModelRequestOutcome = { status: 'failed', usage: { status: 'unknown' }, errorCode: 'PROVIDER_ERROR' };
    let response: Response | undefined, failure: CopilotProviderError | undefined;
    let delivered: ImageReadSpec[] = [];
    let receiptFailed = false;
    let replyProcessed = false;
    let bookRawProcessed = false;
    let bookDeliveryFailed = false;
    let dispatchAttempted = false;
    let receivedBody: { chunks: Uint8Array[]; sse: boolean; responses: boolean } | undefined;
    const observeUsage = (usage: ModelUsage) => { outcome.usage = usage; };
    const preserve = async (parsed: ReturnType<typeof parseReply>) => {
      replyProcessed = true;
      outcome.usage = parsed.usage;
      let calls: ReturnType<typeof boundedSubmissionCalls>;
      try { calls = boundedSubmissionCalls(parsed.reply.calls.map(call => ({ toolCallId: call.id ?? '', toolName: call.name, payload: call.arguments }))); }
      catch (error) { throw new CopilotProviderError(object(error) && error.code === 'MODEL_SUBMISSION_TOO_LARGE' ? 'BUDGET_EXCEEDED' : 'PROTOCOL_ERROR'); }
      if (calls.length) try { await this.options.hooks.receiveSubmission?.(requestId!, calls); }
      catch { receiptFailed = true; throw new CopilotProviderError('PROVIDER_ERROR'); }
    };
    const preserveBookRaw = async (body: Uint8Array, sse: boolean, responses: boolean) => {
      const transport = this.options.structurePlan ?? this.options.materialApplicationPlan ?? this.options.materialUpdate ?? this.options.bookRepairWork ?? this.options.bookReview;
      if (!transport || bookRawProcessed) return;
      const raw = bookReviewRawFromBody(body, sse, responses ? 'openai-responses' : 'openai-completions',
        this.options.structurePlan ? validateStructurePlanRawOutput : this.options.materialApplicationPlan ? validateMaterialApplicationPlanRawOutput : this.options.materialUpdate ? validateMaterialUpdateRawOutput : this.options.bookRepairWork ? validateBookRepairWorkRawOutput : undefined);
      if (!raw) return;
      bookRawProcessed = true;
      try { await transport.receiveRaw(requestId!, raw); }
      catch { receiptFailed = true; throw new CopilotProviderError('PROVIDER_ERROR'); }
    };
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(new CopilotProviderError('TIMEOUT')), this.options.timeoutMs);
    const signal = AbortSignal.any([this.options.signal, context.signal, deadline.signal]);
    try {
      if (this.#failed) throw new CopilotProviderError('PROVIDER_ERROR');
      if (this.#pending.size > 0) throw new CopilotProviderError('PROTOCOL_ERROR');
      signal.throwIfAborted();
      const url = validateCopilotModelUrl(request.url, this.options.fixtureOrigin);
      if (context.transport !== 'http' || context.sessionId !== this.options.sessionId ||
          context.agentId !== undefined && context.agentId !== this.options.sessionId || context.parentAgentId || request.method !== 'POST') throw new CopilotProviderError('PROTOCOL_ERROR');
      if (this.#requests >= this.options.maxRequests) throw new CopilotProviderError('BUDGET_EXCEEDED');
      const requestNumber = ++this.#requests;
      let body = await copilotRace(request.text(), signal);
      const bodyLimit = this.options.imageDirectorProjection?.maximumBodyBytes(this.options.maxInputChars ?? 240_000) ?? 4_194_304;
      if (!Number.isSafeInteger(bodyLimit) || bodyLimit < 1 || bodyLimit > 400_000_000 || Buffer.byteLength(body) > bodyLimit) throw new CopilotProviderError('INVALID_REQUEST');
      let payload: unknown; try { payload = JSON.parse(body); } catch { throw new CopilotProviderError('INVALID_REQUEST'); }
      if (!object(payload) || payload.model !== this.options.modelId) throw new CopilotProviderError('INVALID_REQUEST');
      this.options.validateLocalInput?.(payload);
      if (this.options.imageDirectorProjection) {
        if ((this.options.imageTransport?.pending() ?? []).some(spec => spec.kind !== 'image-task')) throw new CopilotProviderError('INVALID_REQUEST');
        payload = this.options.imageDirectorProjection.project(payload, url.pathname.endsWith('/responses') ? 'openai-responses' : 'openai-completions');
        body = JSON.stringify(payload);
        if (Buffer.byteLength(body) > bodyLimit || !object(payload) || payload.model !== this.options.modelId) throw new CopilotProviderError('INVALID_REQUEST');
      }
      const wire = validateImageWire(payload, url.pathname.endsWith('/responses') ? 'openai-responses' : 'openai-completions', this.options.imageTransport?.pending() ?? []);
      const bookWire = { protocol: url.pathname.endsWith('/responses') ? 'openai-responses' as const : 'openai-completions' as const, body };
      if (this.options.hooks.recordWritingDelivery) validateStructureWritingWireBounds(bookWire);
      if (this.options.bookReview) validateBookReviewWire(bookWire, this.options.bookReview.packet);
      if (this.options.bookRepairWork) validateBookRepairWorkWire(bookWire, this.options.bookRepairWork.packet);
      if (this.options.materialUpdate) validateMaterialUpdateWire(bookWire, this.options.materialUpdate.packet);
      if (this.options.structurePlan) validateStructurePlanWire(bookWire, this.options.structurePlan.packet);
      if (this.options.materialApplicationPlan) validateMaterialApplicationPlanWire(bookWire, this.options.materialApplicationPlan.packet);
      delivered = wire.images;
      if ((delivered.length ? wire.textChars : [...body].length) > (this.options.maxInputChars ?? 240_000)) throw new CopilotProviderError('BUDGET_EXCEEDED');
      // Local final-body validation supplies the exact image before durable
      // reservation. No upstream request is allowed until this hook succeeds.
      const image = delivered[0];
      requestId = await invocation.reserve(image ? { image: { scopeId: image.scopeId, readId: image.readId, viewHash: image.viewHash } } : undefined);
      if (typeof requestId !== 'string' || !requestId.trim()) throw new CopilotProviderError('PROVIDER_ERROR');
      await this.options.beforeForward(); signal.throwIfAborted();
      const headers = new Headers(request.headers);
      for (const name of ['cookie', 'host', 'connection', 'transfer-encoding', 'content-length', 'upgrade', 'proxy-authorization']) headers.delete(name);
      let upstream: Response;
      try {
        dispatchAttempted = true;
        upstream = await copilotRace((this.options.fetch ?? globalThis.fetch)(url, { method: 'POST', headers, body, signal, redirect: 'manual' }), signal);
      }
      catch (error) { if (signal.aborted) throw error; throw new CopilotProviderError('NETWORK'); }
      if (this.options.hooks.recordWritingDelivery) try { await this.options.hooks.recordWritingDelivery(requestId, bookWire); }
      catch { receiptFailed = true; bookDeliveryFailed = true; }
      if (this.options.bookReview) try { await this.options.bookReview.recordDelivery(requestId, bookWire); }
      catch { receiptFailed = true; bookDeliveryFailed = true; }
      if (this.options.bookRepairWork) try { await this.options.bookRepairWork.recordDelivery(requestId, bookWire); }
      catch { receiptFailed = true; bookDeliveryFailed = true; }
      if (this.options.materialUpdate) try { await this.options.materialUpdate.recordDelivery(requestId, bookWire); }
      catch { receiptFailed = true; bookDeliveryFailed = true; }
      if (this.options.structurePlan) try { await this.options.structurePlan.recordDelivery(requestId, bookWire); }
      catch { receiptFailed = true; bookDeliveryFailed = true; }
      if (this.options.materialApplicationPlan) try { await this.options.materialApplicationPlan.recordDelivery(requestId, bookWire); }
      catch { receiptFailed = true; bookDeliveryFailed = true; }
      if (upstream.status >= 300 && upstream.status < 400) { void upstream.body?.cancel().catch(() => {}); throw new CopilotProviderError('PROTOCOL_ERROR'); }
      const reader = upstream.body?.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
      if (upstream.ok) receivedBody = { chunks, sse: upstream.headers.get('content-type')?.includes('text/event-stream') === true, responses: url.pathname.endsWith('/responses') };
      if (reader) try { for (;;) {
        const chunk = await copilotRace(reader.read(), signal); if (chunk.done) break;
        bytes += chunk.value.byteLength; if (bytes > 4_194_304) throw new CopilotProviderError('PROTOCOL_ERROR'); chunks.push(chunk.value);
      } } finally { void reader.cancel().catch(() => {}); }
      if (!upstream.ok) throw new CopilotProviderError(upstream.status === 401 || upstream.status === 403 ? 'AUTH_REQUIRED' : upstream.status === 429 ? 'RATE_LIMITED' : upstream.status === 400 ? 'INVALID_REQUEST' : 'PROVIDER_ERROR');
      const raw = Buffer.concat(chunks);
      await preserveBookRaw(raw, upstream.headers.get('content-type')?.includes('text/event-stream') === true, url.pathname.endsWith('/responses'));
      let parsed: ReturnType<typeof parseReply>;
      try { parsed = parseReply(raw, upstream.headers.get('content-type')?.includes('text/event-stream') === true, url.pathname.endsWith('/responses'), observeUsage); }
      catch (error) { throw error instanceof CopilotProviderError ? error : new CopilotProviderError('PROTOCOL_ERROR'); }
      // Parsing proved a complete terminal response. Preserve bounded raw payloads
      // before literary schemas, read-order gates, or cancellation can reject them.
      await preserve(parsed);
      if (bookDeliveryFailed) throw new CopilotProviderError('PROVIDER_ERROR');
      this.options.inspectReply(parsed.reply, requestNumber);
      signal.throwIfAborted();
      outcome = { status: 'succeeded', usage: parsed.usage, errorCode: null };
      response = new Response(raw, { status: upstream.status, headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' } });
    } catch (error) {
      if (!bookRawProcessed && requestId && receivedBody) try {
        await preserveBookRaw(Buffer.concat(receivedBody.chunks), receivedBody.sse, receivedBody.responses);
      } catch { /* Complete malformed JSON is retained; incomplete/oversized wire is not adopted. */ }
      // A complete terminal body can arrive before EOF. Cancellation must not
      // discard that local result while reader.read() awaits the closing byte.
      // Retention only can use a successful choice-zero terminal without the
      // trailing SSE [DONE]; normal runtime delivery still requires it. Partial
      // JSON, missing success terminal, and length never produce receipts.
      if (!replyProcessed && requestId && receivedBody) try {
        await preserve(parseReply(Buffer.concat(receivedBody.chunks), receivedBody.sse, receivedBody.responses, observeUsage, true));
      } catch { /* No complete bounded result, or receiptFailed already latches an ambiguous write. */ }
      const code = receiptFailed ? 'PROVIDER_ERROR' : signal.aborted ? deadline.signal.aborted ? 'TIMEOUT' : this.options.signal.reason instanceof CopilotProviderError ? copilotErrorCode(this.options.signal.reason) : 'CANCELLED' : copilotErrorCode(error);
      // Reservation and forwarding authorization can finish without calling
      // fetch. Only that local path proves zero usage; a rejected fetch may
      // already have reached the provider even without a delivery receipt.
      outcome = { status: code === 'CANCELLED' ? 'cancelled' : 'failed', usage: dispatchAttempted ? outcome.usage
        : { status: 'known', inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0 }, errorCode: code };
      failure = new CopilotProviderError(code);
    } finally { clearTimeout(timer); }
    if (requestId !== undefined) try {
      await invocation.settle(outcome);
      if (outcome.status === 'succeeded' && delivered.length && !signal.aborted) await this.options.imageTransport!.acknowledge(requestId, delivered);
    }
    catch { failure = new CopilotProviderError('PROVIDER_ERROR'); }
    if (requestId !== undefined) try { await invocation.closeAccounting(); }
    catch { failure = new CopilotProviderError('PROVIDER_ERROR'); }
    if (requestId !== undefined && !receiptFailed) try { await this.options.hooks.closeRequestOutput?.(requestId); }
    catch { failure = new CopilotProviderError('PROVIDER_ERROR'); }
    // After #send reaches this point, a losing fetch/read Promise can no longer
    // run hooks. Closing means local accounting is complete, not remote billing.
    if (failure) { this.#failed = true; this.options.fail(failure); throw failure; }
    if (signal.aborted) { const error = new CopilotProviderError('CANCELLED'); this.#failed = true; this.options.fail(error); throw error; }
    return response!;
  }
}
