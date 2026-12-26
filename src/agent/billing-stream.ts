import type { BillingObservationInput } from '../billing/types.js';
import { normalizeDecimal } from '../billing/domain.js';

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const identifier = (value: unknown): value is string => typeof value === 'string' && /^gen-[0-9A-Za-z-]{1,124}$/u.test(value);
const label = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= 200 && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);

/** Only allowlisted billing facts leave this parser; never the raw event or generated text. */
export function readOpenRouterBillingEvent(text: string): BillingObservationInput | undefined {
  if (text.length > 1_048_576 || text === '[DONE]') return undefined;
  let value: unknown;
  try {
    // Native Node retains the number's original lexeme, before Number rounding.
    value = JSON.parse(text, (key: string, parsed: unknown, context?: { source?: string }) =>
      key === 'cost' && typeof parsed === 'number' ? context?.source : parsed);
  } catch { return undefined; }
  if (!object(value)) return undefined;
  const terminalResponse = ['response.completed', 'response.failed', 'response.incomplete'].includes(String(value.type));
  const source = terminalResponse && object(value.response) ? value.response : value;
  const usage = object(source.usage) ? source.usage : undefined;
  const result: BillingObservationInput = { source: 'response-usage',
    ...(identifier(source.id) ? { generationId: source.id } : {}),
    ...(label(source.model) ? { actualModel: source.model } : {}),
    ...(label(source.provider) ? { upstreamProvider: source.provider } : {}),
  };
  if (!usage) return Object.keys(result).length > 1 ? result : undefined;
  if (Object.hasOwn(usage, 'cost')) {
    try {
      if (typeof usage.cost !== 'string') throw new Error('invalid');
      result.cost = { currency: 'USD', amount: normalizeDecimal(usage.cost) };
    } catch { result.costError = 'invalid'; }
  } else result.costError = 'not-reported';
  const details = usage.prompt_tokens_details ?? usage.input_tokens_details;
  if (object(details) && Number.isSafeInteger(details.cache_write_tokens) && Number(details.cache_write_tokens) >= 0 &&
    Number(details.cache_write_tokens) <= 1_000_000_000) result.cachedWriteTokens = Number(details.cache_write_tokens);
  return result;
}

/** Streaming observer with bounded frame storage and unchanged downstream bytes. */
export function observeOpenRouterResponse(response: Response, send: (value: BillingObservationInput) => void): Response {
  const seen = new Set<string>();
  const emit = (value: BillingObservationInput | undefined) => {
    if (!value) return;
    const key = JSON.stringify(value);
    if (seen.has(key)) return;
    if (seen.size >= 128) throw new Error('BILLING_OBSERVATION_LIMIT');
    seen.add(key); send(value);
  };
  const generationId = response.headers.get('x-generation-id');
  if (identifier(generationId)) emit({ source: 'response-header', generationId });
  if (!response.body) return response;
  const decoder = new TextDecoder();
  let line = '', data = '', frameSize = 0, overflow = false, skipLF = false;
  const consumeLine = () => {
    if (!line) {
      if (!overflow && data) emit(readOpenRouterBillingEvent(data.slice(0, -1)));
      data = ''; frameSize = 0; overflow = false;
    } else if (!overflow && line.startsWith('data:')) data += line.slice(line[5] === ' ' ? 6 : 5) + '\n';
    line = '';
  };
  const consume = (chunk: string) => {
    for (const char of chunk) {
      if (skipLF && char === '\n') { skipLF = false; continue; }
      skipLF = false;
      if (char === '\r' || char === '\n') { consumeLine(); skipLF = char === '\r'; continue; }
      if (++frameSize > 1_048_576) { overflow = true; data = ''; }
      // Preserve non-empty marker for skipped lines, so an oversized line is not
      // mistaken for a blank frame separator. No arbitrary-size raw text is held.
      if (overflow) line = 'overflow'; else line += char;
    }
  };
  const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) { consume(decoder.decode(chunk, { stream: true })); controller.enqueue(chunk); },
    flush() { consume(decoder.decode()); /* Incomplete SSE frames are not evidence. */ },
  }));
  return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
}
