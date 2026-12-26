import { randomUUID } from 'node:crypto';
import type { TranscriptContext, ImageContent } from '@earendil-works/pi-ai';
import type { ImageTaskReadSpec, LiteraryImageTransport } from './material-image-transport.js';
import { imageBytesHash, imageTaskStable } from '../images/domain.js';
import { IMAGE_TASK_LIMITS } from '../images/types.js';

function fail(): never { throw new Error('IMAGE_DIRECTOR_TRANSPORT'); }
interface Read { spec: ImageTaskReadSpec; bytes: Buffer; acknowledged: boolean; nativeReceipt?: string; observation?: { sourceId: string; observation: string } }
/** Host-only native transcript projection. The runtime may retain earlier image
 * blocks; only this task's acknowledged pixels can be replaced with observations. */
export interface ImageDirectorWireProjection {
  maximumBodyBytes(textCharacters: number): number;
  project(value: unknown, protocol: 'openai-completions' | 'openai-responses'): unknown;
}

/** One exact preview per turn. Earlier reference pixels are removed only after
 * a successful final-wire acknowledgement and an explicit visual observation;
 * the observation replaces pixels in their original source-linked tool receipt.
 * This does not change material intake's independent one-megabyte contract. */
export function createImageDirectorTransport(taskId: string,
  acknowledge: (requestId: string, spec: ImageTaskReadSpec, forwarded: Uint8Array) => Promise<void>,
  initialKey: 'initial-review' | 'initial-repair' = 'initial-review') {
  const reads = new Map<string, Read>();
  let current: Read | undefined;
  let nativePrompt: string | undefined;
  const image = (read: Read): ImageContent => ({ type: 'image', mimeType: 'image/png', data: read.bytes.toString('base64') });
  const verify = (block: ImageContent, read: Read): void => {
    if (block.mimeType !== 'image/png' || block.data !== read.bytes.toString('base64')) fail();
  };
  const key = (message: TranscriptContext['messages'][number]): string | undefined =>
    message.role === 'toolResult' ? message.toolCallId : message.role === 'user' ? initialKey : undefined;
  const adapter: LiteraryImageTransport = {
    pending: () => current ? [structuredClone(current.spec)] : [],
    prepare(context) {
      let count = 0;
      for (const message of context.messages) {
        if (message.role !== 'user' && message.role !== 'toolResult' || !Array.isArray(message.content)) continue;
        for (const block of message.content) if (block.type === 'image') {
          if (++count !== 1 || !current || key(message) !== current.spec.toolCallId) fail();
          verify(block, current);
        }
      }
      if (count !== (current ? 1 : 0)) fail();
      return current ? [structuredClone(current.spec)] : [];
    },
    async acknowledge(requestId, specs) {
      if (!current || specs.length !== 1 || imageTaskStable(specs[0]) !== imageTaskStable(current.spec)) fail();
      // The worker has compared the final serialized data URI byte hash and
      // length. This is the same owned byte copy passed to that checked request.
      await acknowledge(requestId, structuredClone(current.spec), Buffer.from(current.bytes));
      current.acknowledged = true;
    },
  };
  const observation = (read: Read): string => {
    if (!read.acknowledged || !read.observation) return fail();
    return '[此前参考图像已在成功请求中交付；下列是 Agent 当时记录的视觉观察，属于创作参考而非正史。]\n'
      + JSON.stringify({ ...read.observation, viewHash: read.spec.viewHash });
  };
  const nativeWire: ImageDirectorWireProjection = {
    maximumBodyBytes(textCharacters) {
      if (!Number.isSafeInteger(textCharacters) || textCharacters < 1 || textCharacters > 1_000_000) return fail();
      // Exact registered bytes, not a global relaxation for writing/reading.
      return 4 * textCharacters + 65_536 + [...reads.values()].reduce((sum, read) => sum + Math.ceil(read.bytes.length / 3) * 4, 0);
    },
    project(value, protocol) {
      const record = (item: unknown): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item);
      if (!record(value)) return fail();
      const ordered = [...reads.values()]; let index = 0;
      const messages = protocol === 'openai-completions' ? value.messages : value.input;
      if (!Array.isArray(messages)) return fail();
      const content = (parts: unknown, message: Record<string, unknown>, messageIndex: number) => {
        if (!Array.isArray(parts)) return;
        for (let n = 0; n < parts.length; n++) {
          const part = parts[n]; if (!record(part) || !['image_url', 'input_image'].includes(String(part.type))) continue;
          if (part.type !== (protocol === 'openai-completions' ? 'image_url' : 'input_image')) return fail();
          const read = ordered[index++];
          const uri = part.type === 'image_url' && record(part.image_url) ? part.image_url.url : part.image_url;
          if (!read || uri !== 'data:image/png;base64,' + read.bytes.toString('base64')) return fail();
          const textType = protocol === 'openai-completions' ? 'text' : 'input_text';
          const texts = parts.filter(item => record(item) && item.type === textType).map(item => item.text);
          if (read.spec.toolCallId === initialKey) {
            // An attachment must remain beside this operation's original task
            // packet, never a later user message or a tool receipt.
            if (!nativePrompt || message.role !== 'user' || texts[0] !== nativePrompt || index !== 1
              || parts.length !== 3 || n !== 2 || texts.length !== 2 || texts[1] !== 'Frozen image task preview'
              || !record(parts[0]) || parts[0].type !== textType || !record(parts[1]) || parts[1].type !== textType
              || messages.slice(0, messageIndex).some(item => record(item) && item.role === 'user')) return fail();
          } else if (protocol === 'openai-responses') {
            if (!read.nativeReceipt || message.type !== 'function_call_output' || message.call_id !== read.spec.toolCallId
              || parts.length !== 2 || n !== 1 || !record(parts[0]) || parts[0].type !== textType
              || texts.length !== 1 || texts[0] !== read.nativeReceipt) return fail();
          } else {
            // Pinned native completions emits tool text then a separate user
            // image message. Bind that exact pair; global image order alone is
            // insufficient when two sources contain the same pixels.
            const receipt = messages[messageIndex - 1];
            if (!read.nativeReceipt || message.role !== 'user' || texts.length !== 1 || texts[0] !== 'Here is an image:'
              || parts.length !== 2 || n !== 1 || !record(parts[0]) || parts[0].type !== textType
              || !record(receipt) || receipt.role !== 'tool' || receipt.tool_call_id !== read.spec.toolCallId || receipt.content !== read.nativeReceipt) return fail();
          }
          // Both source receipt and global order bind identical pictures.
          // The last registered view stays byte-exact and is checked again by
          // validateImageWire after this projection, before paid reservation.
          if (read !== current) parts[n] = { type: protocol === 'openai-completions' ? 'text' : 'input_text', text: observation(read) };
        }
      };
      for (let position = 0; position < messages.length; position++) {
        const message = messages[position]; if (!record(message)) continue;
        if (protocol === 'openai-responses' && message.type === 'function_call_output') content(message.output, message, position);
        else content(message.content, message, position);
      }
      if (index !== ordered.length) return fail();
      return value;
    },
  };
  return {
    adapter, nativeWire,
    bindNativePrompt(prompt: string): void {
      if (nativePrompt !== undefined || !prompt) return fail(); nativePrompt = prompt;
    },
    bindNativeReceipt(toolCallId: string, receipt: string): void {
      const read = reads.get(toolCallId);
      if (!read || read.spec.toolCallId === initialKey || read.nativeReceipt !== undefined || !receipt) return fail();
      read.nativeReceipt = receipt;
    },
    rememberCurrentObservation(sourceId: string, observation: string): void {
      if (!current?.acknowledged || current.observation || typeof sourceId !== 'string' || !sourceId.trim()
        || typeof observation !== 'string' || !observation.trim() || [...observation].length > 2000) fail();
      current.observation = { sourceId, observation };
    },
    register(toolCallId: string, bytes: Uint8Array, viewHash: string): { spec: ImageTaskReadSpec; image: ImageContent } {
      if (reads.has(toolCallId) || current && (!current.acknowledged || !current.observation) || !(bytes instanceof Uint8Array)
        || !bytes.byteLength || bytes.byteLength > IMAGE_TASK_LIMITS.viewBytes || imageBytesHash(bytes) !== viewHash) fail();
      const read: Read = { spec: { kind: 'image-task', scopeId: taskId, readId: randomUUID(), toolCallId,
        mimeType: 'image/png', viewHash, bytes: bytes.byteLength }, bytes: Buffer.from(bytes), acknowledged: false };
      reads.set(toolCallId, read); current = read;
      return { spec: structuredClone(read.spec), image: image(read) };
    },
    project(context: TranscriptContext): TranscriptContext {
      const result = structuredClone(context);
      for (const message of result.messages) {
        if (message.role !== 'user' && message.role !== 'toolResult' || !Array.isArray(message.content)) continue;
        const read = reads.get(key(message) ?? '');
        message.content = message.content.map(block => {
          if (block.type !== 'image') return block;
          if (!read) fail();
          verify(block, read);
          if (read === current) return block;
          return { type: 'text', text: observation(read) };
        });
      }
      adapter.prepare(result);
      return result;
    },
    textUnits(context: TranscriptContext): number {
      adapter.prepare(context);
      const clean = structuredClone(context);
      for (const message of clean.messages) if ((message.role === 'user' || message.role === 'toolResult') && Array.isArray(message.content))
        message.content = message.content.map(block => block.type === 'image' ? { ...block, data: '' } : block);
      return [...JSON.stringify(clean)].length;
    },
  };
}
