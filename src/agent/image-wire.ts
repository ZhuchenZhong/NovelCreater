import { createHash } from 'node:crypto';
import type { ImageReadSpec } from './material-image-transport.js';

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const invalid = (): never => { throw Object.assign(new Error('INVALID_REQUEST'), { code: 'INVALID_REQUEST' }); };

/** Validate the final serialized request, after SDK conversion and route policy.
 * Only verified image slots are removed from the separate text budget. */
export function validateImageWire(value: unknown, protocol: 'openai-completions' | 'openai-responses', specs: ImageReadSpec[]): { images: ImageReadSpec[]; textChars: number } {
  if (!object(value) || specs.length > 1) return invalid();
  const payload = structuredClone(value);
  const found: string[] = [];
  const inspect = (content: unknown): void => {
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (!object(part)) continue;
      if (part.type !== 'image_url' && part.type !== 'input_image') continue;
      if (protocol === 'openai-completions' && part.type !== 'image_url' || protocol === 'openai-responses' && part.type !== 'input_image') return invalid();
      const url = part.type === 'image_url' && object(part.image_url) ? part.image_url.url : part.image_url;
      if (typeof url !== 'string' || !url.startsWith('data:image/png;base64,') || found.length >= specs.length) return invalid();
      const encoded = url.slice('data:image/png;base64,'.length);
      const spec = specs[found.length]!;
      // Material intake retains its original 1 MiB envelope. Only the explicit
      // independent image-task adapter can send its stored 16 MiB preview.
      const byteLimit = spec.kind === 'image-task' ? 16 * 1024 * 1024 : 1_048_576;
      if (!encoded || encoded.length > Math.ceil(byteLimit / 3) * 4) return invalid();
      const bytes = Buffer.from(encoded, 'base64');
      if (bytes.length > byteLimit || bytes.toString('base64') !== encoded) return invalid();
      const hash = createHash('sha256').update(bytes).digest('hex');
      if (spec.mimeType !== 'image/png' || spec.bytes !== bytes.length || spec.viewHash !== hash) return invalid();
      found.push(hash);
      if (object(part.image_url)) part.image_url.url = '[verified image]';
      else part.image_url = '[verified image]';
    }
  };
  if (protocol === 'openai-completions') {
    if (!Array.isArray(payload.messages)) return invalid();
    for (const message of payload.messages) if (object(message)) inspect(message.content);
  } else {
    if (!Array.isArray(payload.input)) return invalid();
    for (const item of payload.input) if (object(item)) {
      if (item.type === 'function_call_output') inspect(item.output);
      else inspect(item.content);
    }
  }
  if (found.length !== specs.length) return invalid();
  return { images: structuredClone(specs), textChars: [...JSON.stringify(payload)].length };
}
