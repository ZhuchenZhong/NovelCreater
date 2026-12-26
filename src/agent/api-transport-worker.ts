import { validateStructurePlanRawOutput, validateStructurePlanWire } from './structure-plan-wire.js';
import { validateStructureWritingWireBounds } from '../narrative/structure-writing-wire.js';
import { parentPort, workerData } from 'node:worker_threads';
import { streamSimple as completions } from '@earendil-works/pi-ai/api/openai-completions';
import { streamSimple as responses } from '@earendil-works/pi-ai/api/openai-responses';
import type { AssistantMessage, Model } from '@earendil-works/pi-ai';
import type { ModelErrorCode, ModelRequestOutcome, ModelUsage } from '../core/model-usage.js';
import type { ApiWorkerInput, ApiWorkerMessage } from './api-types.js';
import { buildChatGptRequest, chatGptMachineError, validChatGptToolEvent } from './chatgpt-request-policy.js';
import { observeOpenRouterResponse } from './billing-stream.js';
import { validOpenRouterGenerationId } from './openrouter.js';
import { validateImageWire } from './image-wire.js';
import type { ImageReadSpec } from './material-image-transport.js';
import { sameWireSubmissions, SubmissionWireCollector } from './submission-capture.js';
import { ImageSubmissionWireCollector } from './image-submission-wire.js';
import { BookReviewRawCollector, validateBookReviewWire } from './book-review-wire.js';
import { validateBookRepairWorkRawOutput, validateBookRepairWorkWire } from './book-repair-work-wire.js';
import { validateMaterialUpdateRawOutput, validateMaterialUpdateWire } from './material-update-wire.js';
import { validateMaterialApplicationPlanRawOutput, validateMaterialApplicationPlanWire } from './material-application-plan-wire.js';

const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const count = (value: unknown, max = 1_000_000_000): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= max;

/** Read the provider's original counts, before Pi subtracts cached input or synthesizes zeros. */
function rawUsage(value: unknown, protocol: ApiWorkerInput['model']['api']): ModelUsage {
  if (!record(value)) return { status: 'unknown' };
  const input = value[protocol === 'openai-responses' ? 'input_tokens' : 'prompt_tokens'];
  const output = value[protocol === 'openai-responses' ? 'output_tokens' : 'completion_tokens'];
  if (!count(input) || !count(output) || !Number.isSafeInteger(input + output)) return { status: 'unknown' };
  if (Object.hasOwn(value, 'total_tokens') && (!count(value.total_tokens, 2_000_000_000) || value.total_tokens !== input + output)) return { status: 'unknown' };
  const inputDetails = value[protocol === 'openai-responses' ? 'input_tokens_details' : 'prompt_tokens_details'];
  const outputDetails = value[protocol === 'openai-responses' ? 'output_tokens_details' : 'completion_tokens_details'];
  let cached: number | null = null, reasoning: number | null = null;
  if (inputDetails !== undefined && inputDetails !== null) {
    if (!record(inputDetails)) return { status: 'unknown' };
    if (Object.hasOwn(inputDetails, 'cached_tokens')) {
      if (!count(inputDetails.cached_tokens) || inputDetails.cached_tokens > input) return { status: 'unknown' };
      cached = inputDetails.cached_tokens;
    }
  }
  if (outputDetails !== undefined && outputDetails !== null) {
    if (!record(outputDetails)) return { status: 'unknown' };
    if (Object.hasOwn(outputDetails, 'reasoning_tokens')) {
      if (!count(outputDetails.reasoning_tokens) || outputDetails.reasoning_tokens > output) return { status: 'unknown' };
      reasoning = outputDetails.reasoning_tokens;
    }
  }
  return { status: 'known', inputTokens: input, outputTokens: output, cachedInputTokens: cached, reasoningTokens: reasoning };
}

function machineError(value: unknown): ModelErrorCode | undefined {
  if (!record(value)) return undefined;
  const source = record(value.error) ? value.error : value;
  const code = source.code;
  if (code === 'insufficient_quota' || code === 'quota_exceeded' || code === 'billing_hard_limit_reached') return 'QUOTA_EXCEEDED';
  if (code === 'context_length_exceeded' || code === 'context_window_exceeded') return 'CONTEXT_LIMIT';
  if (code === 'invalid_api_key' || code === 'authentication_error') return 'AUTH_REQUIRED';
  if (code === 'rate_limit_exceeded') return 'RATE_LIMITED';
  return undefined;
}

function failedMessage(model: ApiWorkerInput['model'], code: ModelErrorCode): AssistantMessage {
  return { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
    stopReason: code === 'CANCELLED' ? 'aborted' : 'error', errorMessage: code, timestamp: Date.now(),
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}

async function run(input: ApiWorkerInput): Promise<void> {
  const port = parentPort!;
  const send = (message: ApiWorkerMessage) => port.postMessage(message);
  const controller = new AbortController();
  port.on('message', message => { if (record(message) && message.type === 'abort') controller.abort(); });
  let usage: ModelUsage = { status: 'unknown' };
  let errorCode: ModelErrorCode | undefined;
  let httpStatus: number | undefined;
  let terminalObserved = false;
  const submissionWire = new SubmissionWireCollector(input.model.api);
  const imageSubmissionWire = new ImageSubmissionWireCollector(input.model.api);
  const bookWire = input.bookReview ? new BookReviewRawCollector(input.model.api) : undefined;
  const repairWire = input.bookRepairWork ? new BookReviewRawCollector(input.model.api, validateBookRepairWorkRawOutput) : undefined;
  const materialWire = input.materialUpdate ? new BookReviewRawCollector(input.model.api, validateMaterialUpdateRawOutput) : undefined;
  const structurePlanWire = input.structurePlan ? new BookReviewRawCollector(input.model.api, validateStructurePlanRawOutput) : undefined;
  const materialPlanWire = input.materialApplicationPlan ? new BookReviewRawCollector(input.model.api, validateMaterialApplicationPlanRawOutput) : undefined;
  if ([input.bookReview, input.bookRepairWork, input.materialUpdate, input.materialApplicationPlan, input.structurePlan].filter(Boolean).length > 1) throw new Error('INVALID_REQUEST');
  if (input.imageDirectorStage !== undefined && (input.requestPolicy !== 'chatgpt-plan' || !['brief', 'review'].includes(input.imageDirectorStage)
    || input.bookReview !== undefined || input.bookRepairWork !== undefined || input.materialUpdate !== undefined || input.materialApplicationPlan !== undefined || input.structurePlan !== undefined)) throw new Error('INVALID_REQUEST');
  const chatgptOperation = input.structurePlan ?? input.materialApplicationPlan ?? input.materialUpdate ?? input.bookRepairWork ?? input.bookReview ?? (input.imageDirectorStage === 'brief' ? 'image-brief' : input.imageDirectorStage === 'review' ? 'image-review' : 'writing');
  let completeSubmissions: Extract<ApiWorkerMessage, { type: 'result' }>['submissions'];
  let images: ImageReadSpec[] = [];
  const endpoint = new URL(`${input.model.baseUrl.replace(/\/$/u, '')}/${input.model.api === 'openai-responses' ? 'responses' : 'chat/completions'}`);
  const safeFetch: typeof fetch = async (resource, init) => {
    const target = new URL(typeof resource === 'string' || resource instanceof URL ? resource : resource.url);
    if (target.href !== endpoint.href || init?.method?.toUpperCase() !== 'POST' || controller.signal.aborted) {
      errorCode = controller.signal.aborted ? 'CANCELLED' : 'PROTOCOL_ERROR';
      throw new Error(errorCode);
    }
    let body = init?.body;
    if (input.requestPolicy === 'chatgpt-plan') {
      try {
        if (input.model.api !== 'openai-responses' || typeof body !== 'string') throw new Error('INVALID_REQUEST');
        body = JSON.stringify(buildChatGptRequest(JSON.parse(body), input.model.id, chatgptOperation));
      } catch { errorCode = 'INVALID_REQUEST'; throw new Error(errorCode); }
    }
    try {
      if (typeof body !== 'string') throw new Error('INVALID_REQUEST');
      if (input.captureWritingWire) validateStructureWritingWireBounds({ protocol: input.model.api, body });
      images = validateImageWire(JSON.parse(body), input.model.api, input.images ?? []).images;
      if (input.bookReview) validateBookReviewWire({ protocol: input.model.api, body }, input.bookReview);
      if (input.bookRepairWork) validateBookRepairWorkWire({ protocol: input.model.api, body }, input.bookRepairWork);
      if (input.materialUpdate) validateMaterialUpdateWire({ protocol: input.model.api, body }, input.materialUpdate);
      if (input.structurePlan) validateStructurePlanWire({ protocol: input.model.api, body }, input.structurePlan);
      if (input.materialApplicationPlan) validateMaterialApplicationPlanWire({ protocol: input.model.api, body }, input.materialApplicationPlan);
    } catch { errorCode = 'INVALID_REQUEST'; throw new Error(errorCode); }
    try {
      const response = await fetch(target, {
        ...init, body, redirect: 'manual', signal: controller.signal,
        // Drop SDK defaults and ambient organization/project/custom headers. Even in an
        // empty-environment worker only the explicit connection credential is sent.
        headers: { authorization: `Bearer ${input.apiKey}`, 'content-type': 'application/json', accept: 'text/event-stream' },
      });
      httpStatus = response.status;
      if (input.captureWritingWire) send({ type: 'writing-delivery', wire: { protocol: input.model.api, body } });
      // This is the actual body accepted by fetch, after final protocol serialization.
      // A prepared hash before fetch is deliberately insufficient delivery evidence.
      if (input.bookReview) send({ type: 'book-delivery', wire: { protocol: input.model.api, body } });
      if (input.bookRepairWork) send({ type: 'repair-work-delivery', wire: { protocol: input.model.api, body } });
      if (input.materialUpdate) send({ type: 'material-update-delivery', wire: { protocol: input.model.api, body } });
      if (input.structurePlan) send({ type: 'structure-plan-delivery', wire: { protocol: input.model.api, body } });
      if (input.materialApplicationPlan) send({ type: 'material-application-plan-delivery', wire: { protocol: input.model.api, body } });
      if (response.status >= 300 && response.status < 400) {
        errorCode = 'PROTOCOL_ERROR';
        void response.body?.cancel().catch(() => {});
        throw new Error(errorCode);
      }
      if (!response.ok) {
        const generationId = response.headers.get('x-generation-id');
        if (input.billingSource === 'openrouter' && validOpenRouterGenerationId(generationId))
          send({ type: 'billing', observation: { source: 'response-header', generationId } });
        errorCode = response.status === 401 || response.status === 403 ? 'AUTH_REQUIRED' : response.status === 402 ? 'QUOTA_EXCEEDED' : response.status === 429 ? 'RATE_LIMITED' : response.status === 400 || response.status === 404 || response.status === 422 ? 'INVALID_REQUEST' : 'PROVIDER_ERROR';
        // The body is read only for whitelisted machine codes and is never sent to the
        // parent. Bound size instead of cloning an arbitrarily large error response.
        let errorText = '';
        const reader = response.body?.getReader();
        if (reader) {
          const decoder = new TextDecoder();
          try {
            let bytes = 0;
            for (;;) {
              const chunk = await reader.read();
              if (chunk.done) break;
              bytes += chunk.value.byteLength;
              if (bytes > 32_768) break;
              errorText += decoder.decode(chunk.value, { stream: true });
            }
            try {
              const parsed: unknown = JSON.parse(errorText);
              errorCode = (input.requestPolicy ? chatGptMachineError(parsed) : undefined) ?? machineError(parsed) ?? errorCode;
            } catch {}
          } finally { void reader.cancel().catch(() => {}); }
        }
        // Give the SDK an equivalent status with a safe body; raw server error data
        // cannot enter Pi's transcript or the host's logging path.
        return new Response(JSON.stringify({ error: { message: errorCode, code: errorCode } }), { status: response.status, headers: { 'content-type': 'application/json' } });
      }
      return input.billingSource === 'openrouter' ? observeOpenRouterResponse(response, observation => send({ type: 'billing', observation })) : response;
    } catch {
      errorCode ??= controller.signal.aborted ? 'CANCELLED' : 'NETWORK';
      throw new Error(errorCode);
    }
  };
  const observe = (value: unknown) => {
    if (!record(value)) return;
    // Usage is independent provider evidence. Capture it before any raw/tool
    // envelope or payload validation can reject this same paid response frame.
    // Do not consume a later frame after an earlier content failure.
    const reported = input.model.api === 'openai-responses'
      ? (value.type === 'response.completed' || value.type === 'response.incomplete' || value.type === 'response.failed') && record(value.response)
        ? value.response.usage : undefined
      : value.usage;
    if (reported !== undefined && reported !== null) {
      const observed = rawUsage(reported, input.model.api);
      // Repeated frames are snapshots, not additional tokens. Invalid later
      // counts cannot erase an independently valid earlier observation.
      if (observed.status === 'known' || usage.status === 'unknown') usage = observed;
      send({ type: 'usage', usage });
    }
    // Retain complete original arguments even when namespace, JSON parsing, or SDK
    // schema validation below rejects them. No tool execution is involved here.
    const raw = bookWire?.observe(value);
    if (raw) send({ type: 'book-raw', raw });
    const repairRaw = repairWire?.observe(value);
    if (repairRaw) send({ type: 'repair-work-raw', raw: repairRaw });
    const materialRaw = materialWire?.observe(value);
    if (materialRaw) send({ type: 'material-update-raw', raw: materialRaw });
    const structurePlanRaw = structurePlanWire?.observe(value);
    if (structurePlanRaw) send({ type: 'structure-plan-raw', raw: structurePlanRaw });
    const materialPlanRaw = materialPlanWire?.observe(value);
    if (materialPlanRaw) send({ type: 'material-application-plan-raw', raw: materialPlanRaw });
    // This transport requests exactly one completion. A terminal belonging to a
    // second choice cannot complete choice zero's partially streamed arguments.
    if (input.model.api === 'openai-completions' && Array.isArray(value.choices) &&
      (value.choices.length > 1 || value.choices.some(choice => !record(choice) || choice.index !== 0))) {
      errorCode = 'PROTOCOL_ERROR'; throw new Error(errorCode);
    }
    submissionWire.observe(value);
    imageSubmissionWire.observe(value);
    errorCode ??= (input.requestPolicy ? chatGptMachineError(value) : undefined) ?? machineError(value);
    if (input.model.api === 'openai-responses') {
      if ((value.type === 'response.completed' || value.type === 'response.incomplete' || value.type === 'response.failed') && record(value.response)) {
        terminalObserved = value.type === 'response.completed' && value.response.status === 'completed';
      }
    } else {
      if (Array.isArray(value.choices)) {
        for (const choice of value.choices) {
          if (record(choice) && (choice.finish_reason === 'stop' || choice.finish_reason === 'tool_calls' || choice.finish_reason === 'function_call')) terminalObserved = true;
        }
      }
    }
    // Account for valid usage already received in this event even when its tool
    // namespace is rejected. Earlier rejected events cannot borrow later usage.
    if (input.requestPolicy && !validChatGptToolEvent(value, chatgptOperation)) {
      errorCode = 'PROTOCOL_ERROR'; throw new Error(errorCode);
    }
    // A successful wire terminal proves the arguments complete before Pi finishes
    // draining the stream. Keep this strict copy if cancellation interrupts that
    // final SDK drain; partial/length/failed terminal events never create it.
    const completeTerminal = input.model.api === 'openai-responses'
      ? value.type === 'response.completed' && record(value.response) && value.response.status === 'completed'
      : Array.isArray(value.choices) && value.choices.some(choice => record(choice) && choice.index === 0 &&
        (choice.finish_reason === 'stop' || choice.finish_reason === 'tool_calls' || choice.finish_reason === 'function_call'));
    if (completeTerminal) completeSubmissions = submissionWire.calls();
  };
  try {
    const options = { apiKey: input.apiKey, signal: controller.signal, fetch: safeFetch,
      timeoutMs: input.timeoutMs, maxRetries: 0, maxRetryDelayMs: 0, transport: 'sse' as const,
      cacheRetention: 'none' as const, env: {}, maxTokens: input.maxTokens, onProviderStreamEvent: observe };
    const stream = input.model.api === 'openai-responses'
      ? responses(input.model as Model<'openai-responses'>, input.context, options)
      : completions(input.model as Model<'openai-completions'>, input.context, options);
    for await (const event of stream) {
      if (controller.signal.aborted) break;
      if (event.type !== 'done' && event.type !== 'error') send({ type: 'event', event });
    }
    if (controller.signal.aborted) throw new Error('CANCELLED');
    const message = await stream.result();
    if (errorCode || !terminalObserved || (message.stopReason !== 'stop' && message.stopReason !== 'toolUse')) {
      errorCode ??= httpStatus === undefined ? 'NETWORK' : 'PROTOCOL_ERROR';
      send({ type: 'result', message: failedMessage(input.model, errorCode), outcome: { status: 'failed', usage, errorCode }, submissions: completeSubmissions });
    } else {
      const clean = structuredClone(message);
      delete clean.errorMessage;
      completeSubmissions = submissionWire.calls();
      if (!sameWireSubmissions(completeSubmissions, clean.content.filter(block => block.type === 'toolCall'))) throw new Error('PROTOCOL_ERROR');
      if (!imageSubmissionWire.matches(clean.content.filter(block => block.type === 'toolCall'))) throw new Error('PROTOCOL_ERROR');
      send({ type: 'result', message: clean, outcome: { status: 'succeeded', usage, errorCode: null }, images, submissions: completeSubmissions });
    }
  } catch {
    errorCode = controller.signal.aborted ? 'CANCELLED' : errorCode ?? (httpStatus === undefined ? 'NETWORK' : 'PROTOCOL_ERROR');
    send({ type: 'result', message: failedMessage(input.model, errorCode), outcome: { status: errorCode === 'CANCELLED' ? 'cancelled' : 'failed', usage, errorCode }, submissions: completeSubmissions });
  } finally { port.close(); }
}

if (parentPort && workerData?.type === 'novelcreater-api-request-v1') {
  void run(workerData as ApiWorkerInput).catch(() => {
    // Parent exit handling records an unknown failed outcome. No exception text is emitted.
    parentPort?.close();
  });
}
