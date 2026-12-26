import { hashText } from '../core/domain.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { validateBookReviewRawOutput } from '../book-closure/raw-output.js';
import type { BookReviewActualWire, BookReviewRawOutput, BookReviewWirePacket } from '../book-closure/transport-types.js';
import { validateBookSourceReviewImage } from '../book-closure/source-review-image.js';
import { validateBookVisualRequirement } from '../book-closure/visual-requirement.js';
import type { BookSourceReviewImage, BookSourceReviewImageDelivery } from '../book-closure/source-review-types.js';
import { validateImageWire } from './image-wire.js';

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const invalid = (): never => { throw new Error('BOOK_REVIEW_WIRE_INVALID'); };
export function validateBookReviewPacket(packet: BookReviewWirePacket): void {
  if (!packet || typeof packet.text !== 'string' || !packet.text) return invalid();
  if (packet.version === 'book-review-wire-v1') return;
  if (!(packet.version === 'book-review-wire-v2' && ['synthesis', 'issue-review', 'final-review'].includes(packet.stage)
      || packet.version === 'book-review-wire-v3' && packet.stage === 'reader')
    || Object.keys(packet).length !== 7 || !['version', 'taskId', 'basisHash', 'stage', 'scopeId', 'scopeHash', 'text'].every(key => Object.hasOwn(packet, key))
    || ![packet.taskId, packet.scopeId].every(id => typeof id === 'string' && id.trim().length > 0 && [...id].length <= 200 && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(id))
    || ![packet.basisHash, packet.scopeHash].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/u.test(hash))
    || [...packet.text].length > 240_000 || Buffer.byteLength(packet.text) > 960_000) return invalid();
}
/** Inspect the FINAL serialized body, not an earlier transcript or a prompt hash.
 * A whole exact user block must exist once; quoted assistant/system text grants nothing. */
export function bookReviewPacketImage(packet: BookReviewWirePacket): BookSourceReviewImage | undefined {
  if (packet.version !== 'book-review-wire-v2') return undefined;
  let input: unknown; try { input = JSON.parse(packet.text); } catch { return undefined; }
  if (!object(input) || !object(input.scope)) return undefined;
  if (packet.stage === 'issue-review' && input.scope.version === 'book-issue-review-scope-v2' && Object.hasOwn(input.scope, 'visualRequirement')) {
    validateBookVisualRequirement(input.scope.visualRequirement);
    return structuredClone(input.scope.visualRequirement.image);
  }
  if(packet.stage==='synthesis'&&input.scope.version==='book-repair-planning-scope-v2'&&Object.hasOwn(input.scope,'visual')){
    validateBookSourceReviewImage(input.scope.visual);return structuredClone(input.scope.visual);
  }
  if (packet.stage !== 'synthesis' || input.scope.version !== 'book-source-review-scope-v2' || !Object.hasOwn(input.scope, 'visual')) return undefined;
  // Full source scopes are validated by the host before packet/binding creation.
  // Keep the isolated transport worker free of tool schemas and TypeBox imports.
  validateBookSourceReviewImage(input.scope.visual);
  return input.scope.purpose === 'source-part' ? structuredClone(input.scope.visual) : undefined;
}
export function validateBookReviewWire(actual: BookReviewActualWire, packet: BookReviewWirePacket): { requestHash: string; packetHash: string; role: 'user'; occurrences: 1; visual?: BookSourceReviewImageDelivery } {
  if (!actual || typeof actual.body !== 'string') return invalid();
  validateBookReviewPacket(packet);
  const image = bookReviewPacketImage(packet);
  return image ? validateExactUserImageWire(actual, packet.text, packet.version === 'book-review-wire-v2' ? packet.scopeId : '', image)
    : validateExactUserWire(actual, packet.text);
}
/** Shared proof for the one frozen PNG attached to the exact assigned packet. */
export function validateExactUserImageWire(actual: BookReviewActualWire, text: string, scopeId: string,
  image: BookSourceReviewImage): { requestHash: string; packetHash: string; role: 'user'; occurrences: 1; visual: BookSourceReviewImageDelivery } {
  const proof = validateExactUserWire(actual, text);
  validateBookSourceReviewImage(image);
  const body: unknown = JSON.parse(actual.body); if (!object(body)) return invalid();
  validateImageWire(body, actual.protocol, [{ scopeId,
    readId: 'book-source-image', toolCallId: 'initial-source', source: image.source, artifactHash: image.artifactHash,
    viewHash: image.view.hash, mimeType: 'image/png', bytes: image.view.bytes }]);
  const messages = actual.protocol === 'openai-completions' ? body.messages : body.input;
  if (!Array.isArray(messages)) return invalid();
  // The image must accompany the exact assigned user packet, not appear in a
  // system message, an older tool result, or unrelated conversation text.
  const owners = messages.filter(message => object(message) && message.role === 'user' && Array.isArray(message.content)
    && message.content.some(part => object(part) && ['text', 'input_text'].includes(String(part.type)) && matchesUserText(part.text, text)));
  if (owners.length !== 1 || !owners[0].content.some((part: unknown) => object(part) && ['image_url', 'input_image'].includes(String(part.type)))) return invalid();
  return { ...proof, visual: { version: 'book-source-image-delivery-v1', image: structuredClone(image) } };
}
function matchesUserText(value: unknown, text: string): boolean {
  return typeof value === 'string' && (value === text ||
    value.replace(/^<current_datetime>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})<\/current_datetime>\n\n/u, '') === text);
}
/** Shared byte-level matcher. Callers validate their own versioned packet first. */
export function validateExactUserWire(actual: BookReviewActualWire, text: string): { requestHash: string; packetHash: string; role: 'user'; occurrences: 1 } {
  if (!actual || typeof actual.body !== 'string' || typeof text !== 'string' || !text) return invalid();
  const body: unknown = JSON.parse(actual.body);
  if (!object(body)) return invalid();
  const messages = actual.protocol === 'openai-completions' ? body.messages : actual.protocol === 'openai-responses' ? body.input : null;
  if (!Array.isArray(messages)) return invalid();
  let occurrences = 0;
  const matches = (value: unknown) => matchesUserText(value, text);
  for (const message of messages) {
    if (!object(message) || message.role !== 'user' || message.type !== undefined && message.type !== 'message') continue;
    if (matches(message.content)) occurrences++;
    else if (Array.isArray(message.content)) for (const part of message.content) {
      if (object(part) && (part.type === 'text' || part.type === 'input_text') && matches(part.text)) occurrences++;
    }
  }
  if (occurrences !== 1) return invalid();
  return { requestHash: hashText(actual.body), packetHash: hashText(text), role: 'user', occurrences: 1 };
}

/** Collect untouched argument strings. Invalid JSON remains valuable received output. */
export class BookReviewRawCollector {
  private text = '';
  private calls = new Map<number, { id: string; name: string; arguments: string }>();
  private complete?: BookReviewRawOutput;
  constructor(private readonly protocol: BookReviewActualWire['protocol'], private readonly validateRaw = validateBookReviewRawOutput) {}
  observe(value: unknown): BookReviewRawOutput | undefined {
    if (!object(value)) return undefined;
    if (this.complete) return undefined;
    if (this.protocol === 'openai-responses') {
      const response = value.type === 'response.completed' && object(value.response) ? value.response : value.object === 'response' ? value : undefined;
      if (!response || response.status !== 'completed' || !Array.isArray(response.output)) return undefined;
      const calls: BookReviewRawOutput['toolCalls'] = []; let text = '';
      for (const item of response.output) {
        if (!object(item)) return invalid();
        if (item.type === 'function_call') {
          if (typeof item.name !== 'string' || typeof item.arguments !== 'string') return invalid();
          calls.push({ id: typeof item.call_id === 'string' ? item.call_id : '', name: item.name, arguments: item.arguments });
        } else if (item.type === 'message' && Array.isArray(item.content)) for (const part of item.content) {
          if (object(part) && part.type === 'output_text' && typeof part.text === 'string') text += part.text;
        }
      }
      this.complete = { protocol: this.protocol, terminal: 'completed', text, toolCalls: calls };
    } else {
      if (!Array.isArray(value.choices) || value.choices.length > 1) return invalid();
      for (const choice of value.choices) {
        if (!object(choice) || choice.index !== 0) return invalid();
        const delta = object(choice.delta) ? choice.delta : object(choice.message) ? choice.message : {};
        const streaming = object(choice.delta);
        if (typeof delta.content === 'string') this.text += delta.content;
        if (delta.tool_calls !== undefined) {
          if (!Array.isArray(delta.tool_calls)) return invalid();
          for (const [position, call] of delta.tool_calls.entries()) {
            if (!object(call) || !object(call.function)) return invalid();
            const index = streaming ? call.index : position;
            if (!Number.isSafeInteger(index) || Number(index) < 0 || Number(index) > 31) return invalid();
            const old = this.calls.get(Number(index)) ?? { id: '', name: '', arguments: '' };
            for (const [key, value] of Object.entries({ id: call.id, name: call.function.name, arguments: call.function.arguments })) {
              if (value !== undefined && typeof value !== 'string') return invalid();
              if (typeof value === 'string') old[key as keyof typeof old] += value;
            }
            this.calls.set(Number(index), old);
          }
        }
        if (choice.finish_reason === 'stop' || choice.finish_reason === 'tool_calls' || choice.finish_reason === 'function_call') {
          this.complete = { protocol: this.protocol, terminal: choice.finish_reason === 'stop' ? 'stop' : 'tool_calls', text: this.text,
            toolCalls: [...this.calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call) };
        }
      }
      // Bound partial streams as well, so an unterminated response cannot accumulate indefinitely.
      this.validateRaw({ protocol: this.protocol, terminal: 'stop', text: this.text, toolCalls: [...this.calls.values()] });
    }
    if (this.complete) { this.validateRaw(this.complete); return structuredClone(this.complete); }
    return undefined;
  }
}

export function bookReviewRawFromBody(bytes: Uint8Array, sse: boolean, protocol: BookReviewActualWire['protocol'], validateRaw = validateBookReviewRawOutput): BookReviewRawOutput | undefined {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes), collector = new BookReviewRawCollector(protocol, validateRaw);
  let result: BookReviewRawOutput | undefined;
  if (!sse) return collector.observe(JSON.parse(source));
  // Only complete SSE frames count. A trailing half-frame cannot make a receipt.
  const frames = source.replaceAll('\r\n', '\n').split('\n\n'); frames.pop();
  for (const frame of frames) {
    const data = frame.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!data || data === '[DONE]') continue;
    result = collector.observe(JSON.parse(data)) ?? result;
    // Retention ends at the first complete terminal. A later corrupt frame may
    // invalidate SDK delivery, but cannot erase content already fully received.
    if (result) return result;
  }
  return result;
}

export function bookReviewRawMatches(raw: BookReviewRawOutput, calls: { id?: string; name: string; arguments: unknown }[]): boolean {
  try {
    return raw.toolCalls.length === calls.length && raw.toolCalls.every((call, index) => (call.id === (calls[index]!.id ?? '') ||
      raw.protocol === 'openai-responses' && (calls[index]!.id ?? '').startsWith(`${call.id}|`)) &&
      call.name === calls[index]!.name && hashNarrativeValue(JSON.parse(call.arguments)) === hashNarrativeValue(calls[index]!.arguments));
  } catch { return false; }
}
