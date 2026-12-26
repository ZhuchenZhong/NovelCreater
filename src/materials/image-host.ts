import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { IMAGE_FORMATS, IMAGE_LIMITS } from './image-types.js';
import type { ImageFormat, ImageResult } from './image-types.js';
import { validateImageResult } from './image-contract.js';

export type ImageRuntimeCode = 'IMAGE_INVALID_INPUT' | 'IMAGE_TOO_LARGE' | 'IMAGE_BUSY' | 'IMAGE_CANCELLED'
  | 'IMAGE_TIMEOUT' | 'IMAGE_OUTPUT_LIMIT' | 'IMAGE_RUNTIME_FAILED';
export class ImageRuntimeError extends Error {
  constructor(readonly code: ImageRuntimeCode) { super(code); this.name = 'ImageRuntimeError'; }
}
const root = fileURLToPath(new URL('../../', import.meta.url));
const worker = fileURLToPath(new URL('./image-worker.js', import.meta.url));
let active = 0;
/** Fixed executable, paths and environment. No credentials, source filenames,
 * URLs, shell, or caller-selected decoder options enter the child. */
export function imageRuntimeLaunch(): { executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv } {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['SystemRoot', 'WINDIR']) if (process.env[name]) env[name] = process.env[name];
  return { executable: process.execPath, args: [
    '--permission', `--allow-fs-read=${join(root, 'dist')}`, `--allow-fs-read=${join(root, 'node_modules')}`,
    `--allow-fs-read=${join(root, 'package.json')}`, '--allow-addons', '--disable-proto=throw',
    `--max-old-space-size=${IMAGE_LIMITS.heapMb}`, '--no-warnings', worker,
  ], cwd: root, env };
}
/** Owns input before yielding and drains the child before releasing capacity.
 * JS heap/pixel budgets are not hard native-memory limits. Node permissions are
 * defense in depth, not an OS sandbox for the native image libraries. */
export async function prepareImage(raw: Uint8Array, format: ImageFormat,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<ImageResult> {
  if (!(raw instanceof Uint8Array) || !IMAGE_FORMATS.includes(format) || !options || typeof options !== 'object' || Array.isArray(options)
      || Object.keys(options).some(key => !['signal', 'timeoutMs'].includes(key))
      || options.signal !== undefined && !(options.signal instanceof AbortSignal)
      || options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > IMAGE_LIMITS.timeoutMs))
    throw new ImageRuntimeError('IMAGE_INVALID_INPUT');
  if (raw.byteLength > IMAGE_LIMITS.rawBytes) throw new ImageRuntimeError('IMAGE_TOO_LARGE');
  if (options.signal?.aborted) throw new ImageRuntimeError('IMAGE_CANCELLED');
  if (active >= IMAGE_LIMITS.concurrent) throw new ImageRuntimeError('IMAGE_BUSY');
  active++;
  try {
    const bytes = Buffer.from(raw), launch = imageRuntimeLaunch();
    const reply = await new Promise<Buffer>((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try { child = spawn(launch.executable, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch { reject(new ImageRuntimeError('IMAGE_RUNTIME_FAILED')); return; }
      const chunks: Buffer[] = []; let size = 0, stderr = 0, failure: ImageRuntimeCode | undefined;
      const stop = (code: ImageRuntimeCode) => { failure ??= code; child.kill('SIGKILL'); };
      const abort = () => stop('IMAGE_CANCELLED');
      options.signal?.addEventListener('abort', abort, { once: true });
      const deadline = setTimeout(() => stop('IMAGE_TIMEOUT'), options.timeoutMs ?? IMAGE_LIMITS.timeoutMs);
      child.stdout!.on('data', (chunk: Buffer) => {
        if (failure) return;
        size += chunk.length; if (size > IMAGE_LIMITS.outputBytes) { stop('IMAGE_OUTPUT_LIMIT'); return; }
        chunks.push(chunk);
      });
      child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.length; if (stderr > IMAGE_LIMITS.stderrBytes) stop('IMAGE_OUTPUT_LIMIT'); });
      child.stdout!.on('error', () => stop('IMAGE_RUNTIME_FAILED'));
      child.stderr!.on('error', () => stop('IMAGE_RUNTIME_FAILED'));
      child.on('error', () => { failure ??= 'IMAGE_RUNTIME_FAILED'; });
      child.stdin!.on('error', () => { failure ??= 'IMAGE_RUNTIME_FAILED'; });
      child.once('close', code => {
        clearTimeout(deadline); options.signal?.removeEventListener('abort', abort);
        if (failure || code !== 0 || !size) reject(new ImageRuntimeError(failure ?? 'IMAGE_RUNTIME_FAILED'));
        else resolve(Buffer.concat(chunks, size));
      });
      if (options.signal?.aborted) abort();
      else child.stdin!.end(JSON.stringify({ version: 'image-worker-v1', format, rawBase64: bytes.toString('base64') }));
    });
    if (options.signal?.aborted) throw new ImageRuntimeError('IMAGE_CANCELLED');
    try {
      const result: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(reply));
      validateImageResult(result, format, bytes); return result;
    } catch { throw new ImageRuntimeError('IMAGE_RUNTIME_FAILED'); }
  } finally { active--; }
}
