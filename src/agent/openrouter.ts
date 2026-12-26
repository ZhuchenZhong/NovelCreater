import type { PriceSnapshot, BillingObservationInput } from '../billing/types.js';
import { normalizeDecimal, validatePriceSnapshot } from '../billing/domain.js';

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1';
export type OpenRouterErrorCode = 'OPENROUTER_AUTH_REQUIRED' | 'OPENROUTER_PERMISSION_DENIED' | 'OPENROUTER_RATE_LIMITED' |
  'OPENROUTER_UNAVAILABLE' | 'OPENROUTER_INVALID_RESPONSE' | 'OPENROUTER_TIMEOUT' | 'OPENROUTER_CANCELLED' |
  'OPENROUTER_MODEL_UNAVAILABLE' | 'OPENROUTER_GENERATION_MISSING';
export class OpenRouterError extends Error {
  constructor(public readonly code: OpenRouterErrorCode) { super(`OpenRouter operation failed: ${code}`); this.name = 'OpenRouterError'; }
}
export interface OpenRouterModel {
  id: string; name: string; contextWindow: number; maxOutputTokens: number;
  outputLimitSource: 'catalog' | 'conservative-default'; pricing: PriceSnapshot;
  imageInput: boolean;
}
export interface OpenRouterCatalog { models: OpenRouterModel[]; fetchedAt: number; source: 'user' }
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown, maximum = 200): value is string => typeof value === 'string' && !!value.trim() && value.length <= maximum && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
const count = (value: unknown, maximum = 16_777_216): value is number => Number.isSafeInteger(value) && Number(value) > 0 && Number(value) <= maximum;
const tokens = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= 1_000_000_000;
export const validOpenRouterGenerationId = (value: unknown): value is string => typeof value === 'string' && /^gen-[0-9A-Za-z-]{1,124}$/u.test(value);
function key(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value || value.length > 16_384 || /[\s\u0000-\u001f\u007f\ud800-\udfff]/u.test(value)) throw new OpenRouterError('OPENROUTER_AUTH_REQUIRED');
}
const bad = (): never => { throw new OpenRouterError('OPENROUTER_INVALID_RESPONSE'); };

/** Fixed-origin read-only API. fetch injection is a trusted host test dependency, never a profile field. */
export class OpenRouterClient {
  readonly #fetch: typeof fetch; readonly #now: () => number; readonly #timeout: number;
  constructor(options: { fetch?: typeof fetch; now?: () => number; timeoutMs?: number } = {}) {
    this.#fetch = options.fetch ?? globalThis.fetch; this.#now = options.now ?? Date.now; this.#timeout = options.timeoutMs ?? 15_000;
    if (!count(this.#timeout, 60_000)) throw new OpenRouterError('OPENROUTER_INVALID_RESPONSE');
  }
  private async read(path: string, apiKey: string, maximum: number, caller?: AbortSignal, join = false): Promise<unknown> {
    key(apiKey);
    const timeout = AbortSignal.timeout(this.#timeout), signal = caller ? AbortSignal.any([caller, timeout]) : timeout;
    let response: Response | undefined, reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    const pending = new Set<Promise<unknown>>();
    const cancelled = () => new OpenRouterError(caller?.aborted ? 'OPENROUTER_CANCELLED' : 'OPENROUTER_TIMEOUT');
    const wait = async <T>(promise: Promise<T>): Promise<T> => {
      if (join) { pending.add(promise); void promise.then(() => pending.delete(promise), () => pending.delete(promise)); }
      let abort: () => void = () => {};
      try { return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
        abort = () => reject(cancelled()); signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
      })]); } finally { signal.removeEventListener('abort', abort); }
    };
    try {
      if (signal.aborted) throw cancelled();
      response = await wait<Response>(this.#fetch(`${OPENROUTER_BASE_URL}${path}`, { method: 'GET', headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' }, redirect: 'manual', signal }).then(async value => {
        // Own the response before resuming the await: an abort may win that
        // microtask race while the received body still needs joined cleanup.
        response = value;
        if (signal.aborted) { const closing = value.body?.cancel().catch(() => {}); if (join) await closing; throw cancelled(); } return value;
      }));
      if (response.status !== 200) throw new OpenRouterError(response.status === 401 ? 'OPENROUTER_AUTH_REQUIRED' : response.status === 403 ? 'OPENROUTER_PERMISSION_DENIED'
        : response.status === 429 ? 'OPENROUTER_RATE_LIMITED' : response.status === 404 && path.startsWith('/generation?') ? 'OPENROUTER_GENERATION_MISSING' : 'OPENROUTER_UNAVAILABLE');
      const declared = response.headers.get('content-length');
      if (declared !== null && (!/^\d+$/u.test(declared) || Number(declared) > maximum)) bad();
      if (!response.body) return bad(); reader = response.body.getReader();
      const chunks: Uint8Array[] = []; let bytes = 0;
      while (true) {
        const result = await wait(reader.read()); if (result.done) break;
        bytes += result.value.byteLength; if (bytes > maximum) bad(); chunks.push(result.value);
      }
      let body: string;
      try { body = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)); } catch { return bad(); }
      // Numeric billing amounts need their original decimal spelling, not binary-float round trips.
      return JSON.parse(body, (name: string, value: unknown, context?: { source?: string }) => name === 'total_cost' && typeof value === 'number' ? context?.source ?? null : value);
    } catch (error) {
      if (error instanceof OpenRouterError) throw error;
      if (signal.aborted) throw cancelled();
      if (error instanceof SyntaxError) bad();
      throw new OpenRouterError('OPENROUTER_UNAVAILABLE');
    } finally {
      // Generation reads carry durable capacity. Do not report their local
      // lifecycle closed until the underlying fetch/read and body cancellation
      // have joined. An uncooperative injected transport intentionally retains
      // its reservation; elapsed time is not evidence that it stopped.
      const closing = reader ? reader.cancel().catch(() => {}) : response?.body?.cancel().catch(() => {});
      if (join) { await closing; await Promise.allSettled(pending); }
      if (reader) try { reader.releaseLock(); } catch {}
    }
  }
  async models(apiKey: string, signal?: AbortSignal): Promise<OpenRouterCatalog> {
    const raw = await this.read('/models/user', apiKey, 8 * 1024 * 1024, signal), fetchedAt = this.#now();
    if (!object(raw) || !Array.isArray(raw.data) || raw.data.length > 10_000 || object(raw.links) && raw.links.next != null) return bad();
    const models: OpenRouterModel[] = [], seen = new Set<string>();
    for (const value of raw.data) {
      if (!object(value) || !text(value.id) || /\s/u.test(value.id) || seen.has(value.id)) return bad();
      seen.add(value.id);
      if (value.id.split(':').some(part => part.toLowerCase() === 'batch') || !object(value.architecture) ||
        !Array.isArray(value.architecture.input_modalities) || !value.architecture.input_modalities.includes('text') ||
        !Array.isArray(value.architecture.output_modalities) || !value.architecture.output_modalities.includes('text') ||
        !Array.isArray(value.supported_parameters) || !value.supported_parameters.includes('tools')) continue;
      if (!count(value.context_length) || !object(value.top_provider) || !object(value.pricing)) continue;
      const contextWindow = count(value.top_provider.context_length) ? Math.min(value.context_length, value.top_provider.context_length) : value.context_length;
      const reportedOutput = value.top_provider.max_completion_tokens;
      if (reportedOutput !== null && reportedOutput !== undefined && !count(reportedOutput)) continue;
      let pricing: PriceSnapshot;
      try { const quoted = { source: 'openrouter-models', modelId: value.id, fetchedAt, pricing: value.pricing }; validatePriceSnapshot(quoted); pricing = structuredClone(quoted); } catch { continue; }
      models.push({ id: value.id, name: text(value.name, 400) ? value.name : value.id, contextWindow,
        imageInput: value.architecture.input_modalities.includes('image'),
        maxOutputTokens: Math.min(contextWindow, count(reportedOutput) ? reportedOutput : 8192), outputLimitSource: count(reportedOutput) ? 'catalog' : 'conservative-default', pricing });
    }
    return { models: models.sort((a, b) => a.id.localeCompare(b.id)), fetchedAt, source: 'user' };
  }
  async generation(apiKey: string, generationId: string, signal?: AbortSignal): Promise<BillingObservationInput> {
    if (!validOpenRouterGenerationId(generationId)) bad();
    const raw = await this.read(`/generation?id=${encodeURIComponent(generationId)}`, apiKey, 128 * 1024, signal, true);
    if (!object(raw) || !object(raw.data) || raw.data.id !== generationId) return bad();
    const data = raw.data, observation: BillingObservationInput = { source: 'generation', generationId };
    if (text(data.model)) observation.actualModel = data.model;
    if (text(data.provider_name)) observation.upstreamProvider = data.provider_name;
    if (data.total_cost === undefined || data.total_cost === null) observation.costError = 'not-reported';
    else try { observation.cost = { currency: 'USD', amount: normalizeDecimal(data.total_cost as string) }; } catch { observation.costError = 'invalid'; }
    const input = data.native_tokens_prompt, output = data.native_tokens_completion, cached = data.native_tokens_cached, reasoning = data.native_tokens_reasoning;
    if (tokens(input) && tokens(output) && (cached == null || tokens(cached) && cached <= input) && (reasoning == null || tokens(reasoning) && reasoning <= output))
      observation.usage = { status: 'known', inputTokens: input, outputTokens: output, cachedInputTokens: cached == null ? null : cached, reasoningTokens: reasoning == null ? null : reasoning };
    return observation;
  }
}
