import { createHash } from 'node:crypto';
import { normalizeDecimal, billingStable } from '../billing/domain.js';
import { prepareImage } from '../materials/image-host.js';
import type { ImageResult, ImageFormat } from '../materials/image-types.js';
import { OPENROUTER_BASE_URL, validOpenRouterGenerationId } from './openrouter.js';

export type ImageProtocol = 'openrouter-images' | 'openai-images';
export type ImageOperation = 'generate' | 'reference-edit';
export type ImageMimeType = 'image/png' | 'image/jpeg' | 'image/webp';
export type ImageCapability = { type: 'enum'; values: string[] } | { type: 'range'; min: number; max: number } | { type: 'boolean' };
export type ImageParameters = Partial<Record<'resolution' | 'aspect_ratio' | 'size' | 'quality' | 'output_format' |
  'background' | 'output_compression' | 'seed' | 'input_fidelity' | 'response_format', string | number>>;
export interface ImagePriceLine { billable: string; unit: string; costUsd: string; rawCostUsd: string; variant?: string }
export interface ImageEndpointCapabilities {
  version: 'image-endpoint-v1'; protocol: ImageProtocol; modelId: string;
  source: 'openrouter-image-endpoints' | 'custom-declared'; fetchedAt: number;
  providerTag: string | null; providerName: string;
  operations: ImageOperation[]; parameters: Record<string, ImageCapability>;
  supportsStreaming: boolean; pricing: ImagePriceLine[];
}
export interface ImageModelCatalog {
  source: 'openrouter-images'; fetchedAt: number;
  models: { id: string; name: string; inputModalities: string[]; outputModalities: string[];
    parameters: Record<string, ImageCapability>; supportsStreaming: boolean }[];
}
export interface ImageEndpointCatalog {
  source: 'openrouter-image-endpoints'; fetchedAt: number; modelId: string; endpoints: ImageEndpointCapabilities[];
}
export interface ImageRequestReference { id: string; bytes: Uint8Array; mimeType: ImageMimeType; expectedHash: string }
export interface ImageRequestInput {
  connectionId: string; connectionRevision: number; protocol: ImageProtocol; baseUrl?: string;
  briefHash: string; modelId: string; endpoint: ImageEndpointCapabilities; prompt: string;
  parameters?: ImageParameters; references?: ImageRequestReference[];
}
/** Serializable evidence, not a reusable execution/admission token. Only objects
 * returned by freezeImageRequest in this process can be sent by generate. */
export interface FrozenImageRequest {
  readonly version: 'frozen-image-request-v1'; readonly connectionId: string; readonly connectionRevision: number;
  readonly protocol: ImageProtocol; readonly baseUrl: string; readonly briefHash: string; readonly modelId: string;
  readonly operation: ImageOperation; readonly endpoint: ImageEndpointCapabilities; readonly capabilityHash: string;
  readonly prompt: string; readonly parameters: ImageParameters;
  readonly references: readonly { id: string; hash: string; bytes: number; mimeType: ImageMimeType }[];
  readonly url: string; readonly bodyHash: string; readonly bodyBytes: number; readonly requestHash: string;
}
export interface ImageUsageEvidence {
  source: 'image-response' | 'image-response-header'; protocol: ImageProtocol; generationId?: string; providerRequestId?: string;
  actualModel?: string; upstreamProvider?: string;
  cost?: { currency: 'USD'; amount: string; raw: string };
  costError?: 'not-reported' | 'invalid' | 'unsupported'; rawCost?: string;
  usage: { status: 'known' | 'unknown'; inputTokens: number | null; outputTokens: number | null;
    totalTokens: number | null; cachedInputTokens: number | null; inputImageTokens: number | null;
    inputTextTokens: number | null; outputImageTokens: number | null; outputTextTokens: number | null };
  usageError?: 'invalid';
}
/** preparation is a decoder result, NOT a persistent image-admission capability. */
export interface ImageReply {
  requestId: string; cancelled: boolean; raw: Uint8Array; rawHash: string; mimeType: ImageMimeType;
  preparation: Extract<ImageResult, { status: 'prepared' }>; revisedPrompt?: string;
  evidence: ImageUsageEvidence;
}
export interface ImageRequestOutcome {
  status: 'succeeded' | 'failed' | 'cancelled' | 'timeout'; dispatched: boolean; responseComplete: boolean;
  errorCode?: ImageProviderErrorCode; reply?: ImageReply;
}
export interface ImageRequestHost {
  signal?: AbortSignal;
  reserve(request: FrozenImageRequest): Promise<string> | string;
  /** Read/decrypt credentials only AFTER durable reserve succeeds. */
  getApiKey(): Promise<string> | string;
  observe(requestId: string, evidence: ImageUsageEvidence): Promise<void> | void;
  /** Joined transport/decode lifecycle; success carries output for persistence.
   * Persist the reply before releasing output capacity. A hook failure is never
   * followed by another settle, and failed observe leaves reservations intact. */
  settle(requestId: string, outcome: ImageRequestOutcome): Promise<void> | void;
}
export type ImageProviderErrorCode = 'IMAGE_PROVIDER_INVALID_REQUEST' | 'IMAGE_PROVIDER_CAPABILITY' |
  'IMAGE_PROVIDER_AUTH_REQUIRED' | 'IMAGE_PROVIDER_PERMISSION_DENIED' | 'IMAGE_PROVIDER_RATE_LIMITED' |
  'IMAGE_PROVIDER_UNAVAILABLE' | 'IMAGE_PROVIDER_REDIRECT' | 'IMAGE_PROVIDER_INVALID_RESPONSE' |
  'IMAGE_PROVIDER_RESPONSE_LIMIT' | 'IMAGE_PROVIDER_INVALID_IMAGE' | 'IMAGE_PROVIDER_TIMEOUT' | 'IMAGE_PROVIDER_CANCELLED';
export class ImageProviderError extends Error {
  constructor(readonly code: ImageProviderErrorCode) { super(code); this.name = 'ImageProviderError'; }
}

export const IMAGE_PROVIDER_LIMITS = Object.freeze({ rawBytes: 16 * 1024 * 1024, referenceBytes: 14 * 1024 * 1024,
  referenceTotalBytes: 32 * 1024 * 1024, references: 16, requestBytes: 48 * 1024 * 1024,
  responseBytes: 24 * 1024 * 1024, catalogBytes: 8 * 1024 * 1024, timeoutMs: 300_000 });
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
  && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const label = (v: unknown, max = 200): v is string => typeof v === 'string' && !!v.trim() && v.length <= max
  && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(v);
const integer = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number => Number.isSafeInteger(v) && Number(v) >= min && Number(v) <= max;
const hash = (v: Uint8Array | string) => createHash('sha256').update(v).digest('hex');
const hashPattern = /^[0-9a-f]{64}$/u;
const modelPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._:-]*$/u;
function fail(code: ImageProviderErrorCode = 'IMAGE_PROVIDER_INVALID_REQUEST'): never { throw new ImageProviderError(code); }
const exact = (v: Record<string, unknown>, required: string[], optional: string[] = []) => {
  if (required.some(k => !Object.hasOwn(v, k)) || Object.keys(v).some(k => !required.includes(k) && !optional.includes(k))) fail();
};
function freeze<T>(v: T): T {
  if (v && typeof v === 'object') { for (const child of Object.values(v)) freeze(child); Object.freeze(v); } return v;
}
function capabilities(value: unknown): Record<string, ImageCapability> {
  if (!object(value) || Object.keys(value).length > 64) return fail();
  const result: Record<string, ImageCapability> = {};
  for (const [name, descriptor] of Object.entries(value)) {
    if (!/^[a-z][a-z0-9_]{0,63}$/u.test(name) || ['constructor', 'prototype', '__proto__'].includes(name) || !object(descriptor)) fail();
    if (descriptor.type === 'enum') {
      exact(descriptor, ['type', 'values']);
      if (!Array.isArray(descriptor.values) || !descriptor.values.length || descriptor.values.length > 128
        || descriptor.values.some(v => !label(v, 100)) || new Set(descriptor.values).size !== descriptor.values.length) fail();
      result[name] = { type: 'enum', values: [...descriptor.values] as string[] };
    } else if (descriptor.type === 'range') {
      exact(descriptor, ['type', 'min', 'max']);
      if (!integer(descriptor.min) || !integer(descriptor.max) || descriptor.min > descriptor.max) fail();
      result[name] = { type: 'range', min: descriptor.min, max: descriptor.max };
    } else if (descriptor.type === 'boolean') { exact(descriptor, ['type']); result[name] = { type: 'boolean' }; }
    else fail();
  }
  for (const name of ['n', 'input_references']) if (result[name] && result[name].type !== 'range') fail();
  return result;
}
function operationsFor(parameters: Record<string, ImageCapability>): ImageOperation[] {
  const refs = parameters.input_references;
  return [...(!refs || refs.type === 'range' && refs.min === 0 ? ['generate' as const] : []),
    ...(refs?.type === 'range' && refs.max > 0 ? ['reference-edit' as const] : [])];
}
/** Pure structural contract validation; source claims are not authentication.
 * The host must fetch OpenRouter records itself instead of trusting user JSON. */
export function validateImageEndpoint(value: unknown): ImageEndpointCapabilities {
  if (!object(value)) fail();
  exact(value, ['version', 'protocol', 'modelId', 'source', 'fetchedAt', 'providerTag', 'providerName', 'operations', 'parameters', 'supportsStreaming', 'pricing']);
  if (value.version !== 'image-endpoint-v1' || !['openrouter-images', 'openai-images'].includes(String(value.protocol))
    || !label(value.modelId) || !integer(value.fetchedAt) || !label(value.providerName) || typeof value.supportsStreaming !== 'boolean'
    || !Array.isArray(value.operations) || !value.operations.length || value.operations.length > 2
    || value.operations.some(v => !['generate', 'reference-edit'].includes(v)) || new Set(value.operations).size !== value.operations.length
    || !Array.isArray(value.pricing) || value.pricing.length > 128) fail();
  if (value.protocol === 'openrouter-images') {
    if (value.source !== 'openrouter-image-endpoints' || !modelPattern.test(value.modelId)
      || value.providerTag !== null && (!label(value.providerTag, 100) || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/u.test(value.providerTag))) fail();
  } else if (value.source !== 'custom-declared' || value.providerTag !== null || value.pricing.length !== 0) fail();
  const parameters = capabilities(value.parameters), possible = operationsFor(parameters);
  if (value.operations.some(v => !possible.includes(v))) fail();
  const pricing: ImagePriceLine[] = value.pricing.map(line => {
    if (!object(line)) return fail(); exact(line, ['billable', 'unit', 'costUsd', 'rawCostUsd'], ['variant']);
    if (!label(line.billable, 100) || !label(line.unit, 100) || typeof line.costUsd !== 'string' || typeof line.rawCostUsd !== 'string'
      || line.variant !== undefined && !label(line.variant, 100)) fail();
    try { if (normalizeDecimal(line.rawCostUsd) !== line.costUsd) fail(); } catch { return fail(); }
    return { billable: line.billable, unit: line.unit, costUsd: line.costUsd, rawCostUsd: line.rawCostUsd,
      ...(line.variant !== undefined ? { variant: line.variant } : {}) };
  });
  return { version: 'image-endpoint-v1', protocol: value.protocol as ImageProtocol, modelId: value.modelId,
    source: value.source as ImageEndpointCapabilities['source'], fetchedAt: value.fetchedAt,
    providerTag: value.providerTag as string | null, providerName: value.providerName,
    operations: [...value.operations] as ImageOperation[], parameters, supportsStreaming: value.supportsStreaming, pricing };
}
const parameterNames = ['resolution', 'aspect_ratio', 'size', 'quality', 'output_format', 'background', 'output_compression', 'seed', 'input_fidelity', 'response_format'];
/** Endpoint capabilities are the definitive subset, never the model union. */
export function validateImageParameters(rawEndpoint: ImageEndpointCapabilities, value: unknown = {}, referenceCount = 0): ImageParameters {
  const endpoint = validateImageEndpoint(rawEndpoint);
  if (!object(value) || !integer(referenceCount, 0, IMAGE_PROVIDER_LIMITS.references)) fail();
  const refs = endpoint.parameters.input_references;
  if (refs ? refs.type !== 'range' || referenceCount < refs.min || referenceCount > refs.max : referenceCount > 0) fail('IMAGE_PROVIDER_CAPABILITY');
  if (!endpoint.operations.includes(referenceCount ? 'reference-edit' : 'generate')) fail('IMAGE_PROVIDER_CAPABILITY');
  const n = endpoint.parameters.n;
  if (n && (n.type !== 'range' || n.min > 1 || n.max < 1)) fail('IMAGE_PROVIDER_CAPABILITY');
  const result: ImageParameters = {};
  for (const [name, item] of Object.entries(value)) {
    if (!parameterNames.includes(name) || endpoint.protocol === 'openrouter-images' && ['input_fidelity', 'response_format'].includes(name)
      || endpoint.protocol === 'openai-images' && ['resolution', 'aspect_ratio', 'seed'].includes(name)) fail('IMAGE_PROVIDER_CAPABILITY');
    const descriptor = endpoint.parameters[name];
    // OpenRouter uses boolean descriptors as field-presence support, not the
    // wire value type (current seed/size records use this). Other fields still
    // need a usable enum/range contract; never infer a quality allowlist.
    if (!descriptor || descriptor.type === 'boolean' && !['seed', 'size'].includes(name)
      || descriptor.type === 'enum' && !descriptor.values.includes(item as string)
      || descriptor.type === 'range' && !integer(item, descriptor.min, descriptor.max)) fail('IMAGE_PROVIDER_CAPABILITY');
    if (['seed', 'output_compression'].includes(name)) {
      if (!integer(item, 0, name === 'output_compression' ? 100 : 4_294_967_295)) fail();
    } else if (!label(item, 100)) fail();
    if (name === 'output_format' && !['png', 'jpeg', 'webp'].includes(String(item))
      || name === 'response_format' && item !== 'b64_json'
      || name === 'background' && !['auto', 'transparent', 'opaque'].includes(String(item))
      || name === 'size' && !/^(?:auto|(?:512|768|1K|1\.5K|2K|4K)|[1-9]\d{1,3}x[1-9]\d{1,3})$/u.test(String(item))) fail();
    result[name as keyof ImageParameters] = item as string | number;
  }
  if (result.size && (result.resolution || result.aspect_ratio)) fail();
  if (result.background === 'transparent' && !['png', 'webp'].includes(String(result.output_format))) fail('IMAGE_PROVIDER_CAPABILITY');
  if (result.output_compression !== undefined && !['jpeg', 'webp'].includes(String(result.output_format))) fail('IMAGE_PROVIDER_CAPABILITY');
  return result;
}
export function normalizeImageBaseUrl(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2000 || /[\s\\?#\ud800-\udfff]/u.test(value)) fail();
  let url: URL; try { url = new URL(value); } catch { return fail(); }
  const local = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/u.test(url.hostname);
  if (url.username || url.password || url.search || url.hash || !url.hostname || url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) fail();
  return url.href.replace(/\/+$/u, '');
}
function detectFormat(bytes: Uint8Array): ImageFormat {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'png';
  if (b.length >= 3 && b[0] === 255 && b[1] === 216 && b[2] === 255) return 'jpeg';
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'webp';
  return fail('IMAGE_PROVIDER_INVALID_IMAGE');
}
const bodies = new WeakMap<FrozenImageRequest, string>();
/** Own/copy the final bytes before any async work, freeze all transmitted fields.
 * Persistence of this evidence does not authorize replay after a crash. */
export function freezeImageRequest(input: ImageRequestInput): FrozenImageRequest {
  if (!object(input)) fail();
  exact(input, ['connectionId', 'connectionRevision', 'protocol', 'briefHash', 'modelId', 'endpoint', 'prompt'], ['baseUrl', 'parameters', 'references']);
  if (!label(input.connectionId, 100) || !integer(input.connectionRevision, 1) || !label(input.modelId)
    || typeof input.briefHash !== 'string' || !hashPattern.test(input.briefHash)
    || typeof input.prompt !== 'string' || !input.prompt.trim() || [...input.prompt].length > 32_000
    || /[\u0000\ud800-\udfff]/u.test(input.prompt)) fail();
  const endpoint = validateImageEndpoint(input.endpoint);
  if (endpoint.protocol !== input.protocol || endpoint.modelId !== input.modelId) fail();
  const baseUrl = input.protocol === 'openrouter-images' ? OPENROUTER_BASE_URL : normalizeImageBaseUrl(input.baseUrl);
  if (input.protocol === 'openrouter-images' && (input.baseUrl !== undefined && normalizeImageBaseUrl(input.baseUrl) !== OPENROUTER_BASE_URL
    || endpoint.providerTag === null)) fail('IMAGE_PROVIDER_CAPABILITY');
  const references = input.references ?? [];
  if (!Array.isArray(references) || references.length > IMAGE_PROVIDER_LIMITS.references) fail();
  const parameters = validateImageParameters(endpoint, input.parameters ?? {}, references.length), selected = new Set<string>();
  let total = 0; const urls: string[] = [], manifest: FrozenImageRequest['references'][number][] = [];
  for (const ref of references) {
    if (!object(ref)) fail(); exact(ref, ['id', 'bytes', 'mimeType', 'expectedHash']);
    if (!label(ref.id, 200) || selected.has(ref.id) || !(ref.bytes instanceof Uint8Array) || !ref.bytes.byteLength
      || ref.bytes.byteLength > IMAGE_PROVIDER_LIMITS.referenceBytes || !['image/png', 'image/jpeg', 'image/webp'].includes(String(ref.mimeType))
      || typeof ref.expectedHash !== 'string' || !hashPattern.test(ref.expectedHash)) fail();
    selected.add(ref.id); total += ref.bytes.byteLength; if (total > IMAGE_PROVIDER_LIMITS.referenceTotalBytes) fail();
    const bytes = Buffer.from(ref.bytes), digest = hash(bytes), mimeType = `image/${detectFormat(bytes)}` as ImageMimeType;
    if (digest !== ref.expectedHash || mimeType !== ref.mimeType) fail();
    manifest.push({ id: ref.id, hash: digest, bytes: bytes.byteLength, mimeType }); urls.push(`data:${mimeType};base64,${bytes.toString('base64')}`);
  }
  const operation: ImageOperation = references.length ? 'reference-edit' : 'generate';
  const url = `${baseUrl}${input.protocol === 'openrouter-images' ? '/images' : operation === 'generate' ? '/images/generations' : '/images/edits'}`;
  const payload: Record<string, unknown> = { model: input.modelId, prompt: input.prompt, n: 1, stream: false, ...parameters };
  if (input.protocol === 'openrouter-images') {
    payload.provider = { only: [endpoint.providerTag], allow_fallbacks: false };
    if (urls.length) payload.input_references = urls.map(url => ({ type: 'image_url', image_url: { url } }));
  } else if (urls.length) payload.images = urls.map(image_url => ({ image_url }));
  const body = JSON.stringify(payload), bodyBytes = Buffer.byteLength(body);
  if (bodyBytes > IMAGE_PROVIDER_LIMITS.requestBytes) fail();
  const snapshot = { version: 'frozen-image-request-v1' as const, connectionId: input.connectionId, connectionRevision: input.connectionRevision,
    protocol: input.protocol, baseUrl, briefHash: input.briefHash, modelId: input.modelId, operation, endpoint,
    capabilityHash: hash(billingStable(endpoint)), prompt: input.prompt, parameters, references: manifest, url, bodyHash: hash(body), bodyBytes };
  const result = freeze({ ...snapshot, requestHash: hash(billingStable(snapshot)) }); bodies.set(result, body); return result;
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text, (key: string, value: unknown, context?: { source?: string }) =>
    ['cost', 'cost_usd'].includes(key) && typeof value === 'number' ? context?.source ?? null : value); }
  catch { return fail('IMAGE_PROVIDER_INVALID_RESPONSE'); }
}
function apiKey(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value || value.length > 16_384 || /[\s\u0000-\u001f\u007f\ud800-\udfff]/u.test(value)) fail('IMAGE_PROVIDER_AUTH_REQUIRED');
}
const emptyUsage = (): ImageUsageEvidence['usage'] => ({ status: 'unknown', inputTokens: null, outputTokens: null, totalTokens: null,
  cachedInputTokens: null, inputImageTokens: null, inputTextTokens: null, outputImageTokens: null, outputTextTokens: null });
/** Allowlisted evidence only; no prompts, images or provider error text. */
export function readImageUsageEvidence(value: unknown, protocol: ImageProtocol, headers: Headers = new Headers()): ImageUsageEvidence {
  const result: ImageUsageEvidence = { source: 'image-response', protocol, usage: emptyUsage() };
  const providerRequestId = headers.get('x-request-id');
  if (label(providerRequestId)) result.providerRequestId = providerRequestId;
  const raw = object(value) ? value : {};
  if (protocol === 'openrouter-images' && validOpenRouterGenerationId(raw.id)) result.generationId = raw.id;
  if (label(raw.model)) result.actualModel = raw.model;
  if (label(raw.provider)) result.upstreamProvider = raw.provider;
  const usage = object(raw.usage) ? raw.usage : {};
  if (typeof usage.cost === 'string' && usage.cost.length <= 128) result.rawCost = usage.cost;
  if (protocol === 'openai-images') result.costError = 'unsupported';
  else if (usage.cost === undefined || usage.cost === null) result.costError = 'not-reported';
  else {
    try { if (typeof usage.cost !== 'string') throw Error(); result.cost = { currency: 'USD', amount: normalizeDecimal(usage.cost), raw: usage.cost }; }
    catch { result.costError = 'invalid'; }
  }
  const take = (v: unknown): number | null => { if (v == null) return null; if (!integer(v, 0, 1_000_000_000)) { result.usageError = 'invalid'; return null; } return v; };
  const alias = (a: unknown, b: unknown): number | null => {
    const left = take(a), right = take(b);
    if (left !== null && right !== null && left !== right) { result.usageError = 'invalid'; return null; } return left ?? right;
  };
  const input = object(usage.input_tokens_details) ? usage.input_tokens_details : object(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {};
  const output = object(usage.output_tokens_details) ? usage.output_tokens_details : object(usage.completion_tokens_details) ? usage.completion_tokens_details : {};
  result.usage.inputTokens = alias(usage.input_tokens, usage.prompt_tokens);
  result.usage.outputTokens = alias(usage.output_tokens, usage.completion_tokens);
  result.usage.totalTokens = take(usage.total_tokens); result.usage.cachedInputTokens = take(input.cached_tokens);
  result.usage.inputImageTokens = take(input.image_tokens); result.usage.inputTextTokens = take(input.text_tokens);
  result.usage.outputImageTokens = take(output.image_tokens); result.usage.outputTextTokens = take(output.text_tokens);
  const u = result.usage;
  if (u.inputTokens !== null && (u.cachedInputTokens !== null && u.cachedInputTokens > u.inputTokens
      || (u.inputImageTokens ?? 0) + (u.inputTextTokens ?? 0) > u.inputTokens)
    || u.outputTokens !== null && (u.outputImageTokens ?? 0) + (u.outputTextTokens ?? 0) > u.outputTokens
    || u.inputTokens !== null && u.outputTokens !== null && u.totalTokens !== null && u.totalTokens !== u.inputTokens + u.outputTokens) result.usageError = 'invalid';
  if (!result.usageError && u.inputTokens !== null && u.outputTokens !== null) u.status = 'known';
  return result;
}
function headerEvidence(headers: Headers, protocol: ImageProtocol): ImageUsageEvidence | undefined {
  const requestId = headers.get('x-request-id'), generationId = headers.get('x-generation-id');
  if (!label(requestId) && !(protocol === 'openrouter-images' && validOpenRouterGenerationId(generationId))) return;
  return freeze({ source: 'image-response-header', protocol, usage: emptyUsage(),
    ...(label(requestId) ? { providerRequestId: requestId } : {}),
    ...(protocol === 'openrouter-images' && validOpenRouterGenerationId(generationId) ? { generationId } : {}) });
}
class ImageHostHookFailure extends Error { constructor(readonly reason: unknown) { super('Image host evidence persistence failed'); } }

interface HttpReply { body: string; headers: Headers; status: number }
/** Fetch is a trusted host dependency for local tests, never a profile field.
 * No SDK retries, redirect following, arbitrary response URLs, or fallback API. */
export class ImageProviderClient {
  readonly #fetch: typeof fetch; readonly #now: () => number; readonly #timeout: number; readonly #catalogTimeout: number;
  constructor(options: { fetch?: typeof fetch; now?: () => number; timeoutMs?: number; catalogTimeoutMs?: number } = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch; this.#now = options.now ?? Date.now;
    this.#timeout = options.timeoutMs ?? IMAGE_PROVIDER_LIMITS.timeoutMs; this.#catalogTimeout = options.catalogTimeoutMs ?? 15_000;
    if (!integer(this.#timeout, 1, 600_000) || !integer(this.#catalogTimeout, 1, 60_000)) fail();
  }
  private async read(url: string, method: 'GET' | 'POST', key: string, body: string | undefined, maximum: number,
    timeoutMs: number, caller?: AbortSignal, dispatched?: () => void, onHeaders?: (headers: Headers) => Promise<void>): Promise<HttpReply> {
    apiKey(key);
    const deadline = new AbortController(), timer = setTimeout(() => deadline.abort(), timeoutMs);
    const signal = caller ? AbortSignal.any([caller, deadline.signal]) : deadline.signal;
    const cancelled = () => new ImageProviderError(caller?.aborted ? 'IMAGE_PROVIDER_CANCELLED' : 'IMAGE_PROVIDER_TIMEOUT');
    const pending = new Set<Promise<unknown>>(); let response: Response | undefined, reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const wait = async <T>(promise: Promise<T>): Promise<T> => {
      pending.add(promise); void promise.then(() => pending.delete(promise), () => pending.delete(promise));
      let abort = () => {};
      try { return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
        abort = () => reject(cancelled()); signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
      })]); } finally { signal.removeEventListener('abort', abort); }
    };
    try {
      if (signal.aborted) throw cancelled(); dispatched?.();
      response = await wait<Response>(this.#fetch(url, { method, headers: { Authorization: `Bearer ${key}`, Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(body !== undefined ? { body } : {}), redirect: 'manual', signal }).then(async value => {
        // Take ownership before the promise continuation yields. Abort can win
        // wait() after fetch resolves but before its assignment completes.
        response = value;
        if (signal.aborted) { await value.body?.cancel().catch(() => {}); throw cancelled(); } return value;
      }));
      if (onHeaders) await onHeaders(response.headers);
      if (response.status >= 300 && response.status < 400) fail('IMAGE_PROVIDER_REDIRECT');
      const declared = response.headers.get('content-length');
      if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > maximum)) fail('IMAGE_PROVIDER_RESPONSE_LIMIT');
      if (!response.body) fail('IMAGE_PROVIDER_INVALID_RESPONSE');
      reader = response.body.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
      while (true) {
        const next = await wait(reader.read()); if (next.done) break;
        bytes += next.value.byteLength; if (bytes > maximum) fail('IMAGE_PROVIDER_RESPONSE_LIMIT'); chunks.push(next.value);
      }
      let text: string; try { text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)); }
      catch { return fail('IMAGE_PROVIDER_INVALID_RESPONSE'); }
      return { body: text, headers: response.headers, status: response.status };
    } catch (error) {
      if (error instanceof ImageHostHookFailure) throw error;
      if (error instanceof ImageProviderError) throw error;
      if (signal.aborted) throw cancelled();
      throw new ImageProviderError('IMAGE_PROVIDER_UNAVAILABLE');
    } finally {
      clearTimeout(timer);
      // A timeout is not proof the underlying operation stopped. Keep durable
      // capacity until fetch/read/body cancellation all actually finish.
      try { await (reader ? reader.cancel() : response?.body?.cancel()); } catch {}
      await Promise.allSettled(pending);
      if (reader) try { reader.releaseLock(); } catch {}
    }
  }
  private status(status: number): void {
    if (status !== 200) fail(status === 401 ? 'IMAGE_PROVIDER_AUTH_REQUIRED' : status === 403 ? 'IMAGE_PROVIDER_PERMISSION_DENIED'
      : status === 429 ? 'IMAGE_PROVIDER_RATE_LIMITED' : 'IMAGE_PROVIDER_UNAVAILABLE');
  }
  async models(key: string, signal?: AbortSignal): Promise<ImageModelCatalog> {
    const reply = await this.read(`${OPENROUTER_BASE_URL}/images/models`, 'GET', key, undefined, IMAGE_PROVIDER_LIMITS.catalogBytes, this.#catalogTimeout, signal);
    this.status(reply.status); const raw = parseJson(reply.body), fetchedAt = this.#now();
    if (!object(raw) || !Array.isArray(raw.data) || raw.data.length > 10_000 || object(raw.links) && raw.links.next != null) fail('IMAGE_PROVIDER_INVALID_RESPONSE');
    const models: ImageModelCatalog['models'] = [], seen = new Set<string>();
    for (const row of raw.data) {
      if (!object(row) || !label(row.id) || !modelPattern.test(row.id) || seen.has(row.id) || !object(row.architecture)
        || !Array.isArray(row.architecture.input_modalities) || !Array.isArray(row.architecture.output_modalities)
        || row.architecture.input_modalities.length > 10 || row.architecture.output_modalities.length > 10
        || [...row.architecture.input_modalities, ...row.architecture.output_modalities].some(v => !label(v, 40))
        || typeof row.supports_streaming !== 'boolean') fail('IMAGE_PROVIDER_INVALID_RESPONSE');
      seen.add(row.id);
      if (!row.architecture.input_modalities.includes('text') || !row.architecture.output_modalities.includes('image')) continue;
      let parameters: Record<string, ImageCapability>; try { parameters = capabilities(row.supported_parameters); } catch { return fail('IMAGE_PROVIDER_INVALID_RESPONSE'); }
      models.push({ id: row.id, name: label(row.name, 400) ? row.name : row.id, inputModalities: [...row.architecture.input_modalities],
        outputModalities: [...row.architecture.output_modalities], parameters, supportsStreaming: row.supports_streaming });
    }
    return { source: 'openrouter-images', fetchedAt, models: models.sort((a, b) => a.id.localeCompare(b.id)) };
  }
  async endpoints(key: string, modelId: string, signal?: AbortSignal): Promise<ImageEndpointCatalog> {
    if (!label(modelId) || !modelPattern.test(modelId)) fail();
    const path = modelId.split('/').map(encodeURIComponent).join('/');
    const reply = await this.read(`${OPENROUTER_BASE_URL}/images/models/${path}/endpoints`, 'GET', key, undefined, IMAGE_PROVIDER_LIMITS.catalogBytes, this.#catalogTimeout, signal);
    this.status(reply.status); const raw = parseJson(reply.body), fetchedAt = this.#now();
    if (!object(raw) || raw.id !== modelId || !Array.isArray(raw.endpoints) || raw.endpoints.length > 1024) fail('IMAGE_PROVIDER_INVALID_RESPONSE');
    const seen = new Set<string>(), endpoints: ImageEndpointCapabilities[] = [];
    for (const row of raw.endpoints) {
      try {
        if (!object(row) || !Array.isArray(row.pricing) || row.pricing.length > 128) fail();
        const parameters = capabilities(row.supported_parameters);
        const pricing = row.pricing.map(line => {
          if (!object(line) || typeof line.cost_usd !== 'string') return fail();
          return { billable: line.billable, unit: line.unit, rawCostUsd: line.cost_usd, costUsd: normalizeDecimal(line.cost_usd),
            ...(line.variant !== undefined ? { variant: line.variant } : {}) };
        });
        const endpoint = validateImageEndpoint({ version: 'image-endpoint-v1', protocol: 'openrouter-images', modelId,
          source: 'openrouter-image-endpoints', fetchedAt, providerTag: row.provider_tag, providerName: row.provider_name,
          operations: operationsFor(parameters), parameters, supportsStreaming: row.supports_streaming, pricing });
        // A shared tag with different capability subsets cannot pin this quote.
        if (endpoint.providerTag !== null) { if (seen.has(endpoint.providerTag)) fail(); seen.add(endpoint.providerTag); }
        endpoints.push(endpoint);
      } catch { return fail('IMAGE_PROVIDER_INVALID_RESPONSE'); }
    }
    return { source: 'openrouter-image-endpoints', fetchedAt, modelId, endpoints };
  }
  async generate(request: FrozenImageRequest, host: ImageRequestHost): Promise<ImageReply> {
    const body = bodies.get(request);
    if (body === undefined || !host || typeof host.reserve !== 'function' || typeof host.getApiKey !== 'function'
      || typeof host.observe !== 'function' || typeof host.settle !== 'function' || host.signal !== undefined && !(host.signal instanceof AbortSignal)) fail();
    if (host.signal?.aborted) fail('IMAGE_PROVIDER_CANCELLED');
    const requestId = await host.reserve(request);
    if (!label(requestId, 200)) fail(); // Broken durable host contract: do not guess how to release it.
    let dispatched = false, responseComplete = false, hookFailed = false, result: ImageReply | undefined;
    let failure: ImageProviderError | undefined;
    try {
      if (host.signal?.aborted) fail('IMAGE_PROVIDER_CANCELLED');
      let key: string;
      try { key = await host.getApiKey(); } catch { fail('IMAGE_PROVIDER_AUTH_REQUIRED'); }
      if (host.signal?.aborted) fail('IMAGE_PROVIDER_CANCELLED');
      const reply = await this.read(request.url, 'POST', key, body, IMAGE_PROVIDER_LIMITS.responseBytes, this.#timeout, host.signal, () => { dispatched = true; }, async headers => {
        const evidence = headerEvidence(headers, request.protocol);
        if (evidence) try { await host.observe(requestId, evidence); } catch (error) { throw new ImageHostHookFailure(error); }
      });
      responseComplete = true;
      const raw = parseJson(reply.body);
      const evidence = freeze(readImageUsageEvidence(raw, request.protocol, reply.headers));
      try { await host.observe(requestId, evidence); } catch (error) { hookFailed = true; throw error; }
      this.status(reply.status);
      if (!object(raw) || !Array.isArray(raw.data) || raw.data.length !== 1 || !object(raw.data[0])) fail('IMAGE_PROVIDER_INVALID_RESPONSE');
      const image = raw.data[0], base64 = image.b64_json;
      if (typeof base64 !== 'string' || !base64 || base64.length > 4 * Math.ceil(IMAGE_PROVIDER_LIMITS.rawBytes / 3)
        || base64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/u.test(base64)) fail('IMAGE_PROVIDER_INVALID_IMAGE');
      const bytes = Buffer.from(base64, 'base64');
      if (bytes.length > IMAGE_PROVIDER_LIMITS.rawBytes || bytes.toString('base64') !== base64) fail('IMAGE_PROVIDER_INVALID_IMAGE');
      const format = detectFormat(bytes), mimeType = `image/${format}` as ImageMimeType;
      if (image.media_type != null && image.media_type !== mimeType || raw.output_format != null && raw.output_format !== format) fail('IMAGE_PROVIDER_INVALID_IMAGE');
      // A complete response is retained even if cancelled during observation.
      // Native decoding has its own bounded worker timeout and joins its child.
      const preparation = await prepareImage(bytes, format);
      if (preparation.status !== 'prepared') fail('IMAGE_PROVIDER_INVALID_IMAGE');
      result = { requestId, cancelled: !!host.signal?.aborted, raw: bytes, rawHash: hash(bytes), mimeType, preparation, evidence,
        ...(typeof image.revised_prompt === 'string' && image.revised_prompt.length <= 32_000 && !/[\u0000\ud800-\udfff]/u.test(image.revised_prompt)
          ? { revisedPrompt: image.revised_prompt } : {}) };
    } catch (error) {
      if (error instanceof ImageHostHookFailure) throw error.reason;
      if (hookFailed) throw error;
      failure = error instanceof ImageProviderError ? error : new ImageProviderError('IMAGE_PROVIDER_INVALID_IMAGE');
    }
    const status: ImageRequestOutcome['status'] = result ? result.cancelled ? 'cancelled' : 'succeeded'
      : failure?.code === 'IMAGE_PROVIDER_CANCELLED' ? 'cancelled' : failure?.code === 'IMAGE_PROVIDER_TIMEOUT' ? 'timeout' : 'failed';
    // Never catch a persistence failure and call settle a second time. The host
    // decides when output and accounting reservations may actually close.
    await host.settle(requestId, { status, dispatched, responseComplete, ...(result ? { reply: result } : {}), ...(failure ? { errorCode: failure.code } : {}) });
    if (failure) throw failure;
    return result!;
  }
}
