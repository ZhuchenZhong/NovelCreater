import { IMAGE_LIMITS, ImageParseError } from './image-types.js';
import type { ImageFormat, ImageResult } from './image-types.js';
import { unreadableImage, validateImageResult } from './image-contract.js';

// Private one-shot protocol. No source bytes can become a path, URL, module or
// diagnostic; dependency/runtime failures exit without a false content verdict.
try {
  const chunks: Buffer[] = []; let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length; if (size > Math.ceil(IMAGE_LIMITS.rawBytes / 3) * 4 + 1024) throw Error('Input limit'); chunks.push(Buffer.from(chunk));
  }
  const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size))) as Record<string, unknown>;
  if (!input || Array.isArray(input) || Object.keys(input).length !== 3 || input.version !== 'image-worker-v1'
      || !['png', 'jpeg', 'webp'].includes(String(input.format)) || typeof input.rawBase64 !== 'string') throw Error('Invalid input');
  const format = input.format as ImageFormat, bytes = Buffer.from(input.rawBase64, 'base64');
  if (bytes.byteLength > IMAGE_LIMITS.rawBytes || bytes.toString('base64') !== input.rawBase64) throw Error('Invalid bytes');
  let result: ImageResult;
  try { result = await (await import('./image-normalize.js')).normalizeImage(bytes, format); }
  catch (error) { if (!(error instanceof ImageParseError)) throw error; result = unreadableImage(format, bytes, error.code); }
  validateImageResult(result, format, bytes);
  const output = JSON.stringify(result);
  if (Buffer.byteLength(output) > IMAGE_LIMITS.outputBytes) throw Error('Output limit');
  await new Promise<void>((resolve, reject) => process.stdout.write(output, error => error ? reject(error) : resolve()));
} catch { process.exitCode = 1; }
