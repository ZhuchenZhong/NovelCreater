import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { basename, dirname, join, resolve } from 'node:path';
import { IMAGE_FORMATS } from '../materials/image-types.js';
import type { ImageFormat } from '../materials/image-types.js';
import { normalizeCoverRecipe, validateCoverResult } from './cover-contract.js';
import { COVER_LIMITS, CoverRuntimeError } from './cover-types.js';
import type { CoverRecipe, CoverResult, CoverRuntimeCode } from './cover-types.js';

const root = fileURLToPath(new URL('../../', import.meta.url));
const worker = fileURLToPath(new URL('./cover-worker.js', import.meta.url));
let active = 0;
export function coverRuntimeLaunch(): { executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv } {
  const fonts = join(root, 'assets/fonts/noto-sans-cjk-sc'), env: NodeJS.ProcessEnv = {
    FONTCONFIG_FILE: join(fonts, 'fonts.conf'), FONTCONFIG_PATH: fonts,
  };
  for (const name of ['SystemRoot', 'WINDIR']) if (process.env[name]) env[name] = process.env[name];
  return { executable: process.execPath, args: [
    '--permission', `--allow-fs-read=${join(root, 'dist')}`, `--allow-fs-read=${join(root, 'node_modules')}`,
    `--allow-fs-read=${join(root, 'package.json')}`, `--allow-fs-read=${fonts}`, '--allow-addons', '--disable-proto=throw',
    `--max-old-space-size=${COVER_LIMITS.heapMb}`, '--no-warnings', worker,
  ], cwd: root, env };
}
/** Owns the byte window and recipe before yielding. Cancellation/timeouts reject
 * only after child close, so callers can safely release their capacity slot.
 * These JS permissions and budgets are defense in depth, not an OS native-RSS
 * or libvips sandbox. No global font install or credential environment enters. */
export async function composeCover(raw: Uint8Array, format: ImageFormat, requested: CoverRecipe,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<CoverResult> {
  if (!(raw instanceof Uint8Array) || !IMAGE_FORMATS.includes(format) || !options || typeof options !== 'object' || Array.isArray(options)
      || Object.keys(options).some(key => !['signal', 'timeoutMs'].includes(key))
      || options.signal !== undefined && !(options.signal instanceof AbortSignal)
      || options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > COVER_LIMITS.timeoutMs))
    throw new CoverRuntimeError('COVER_INVALID_INPUT');
  const recipe = normalizeCoverRecipe(requested);
  if (raw.byteLength > COVER_LIMITS.rawBytes) throw new CoverRuntimeError('COVER_TOO_LARGE');
  if (options.signal?.aborted) throw new CoverRuntimeError('COVER_CANCELLED');
  if (active >= COVER_LIMITS.concurrent) throw new CoverRuntimeError('COVER_BUSY');
  active++;
  let temporary: string | undefined;
  try {
    const bytes = Buffer.from(raw), launch = coverRuntimeLaunch();
    // Fontconfig writes its native cache even with Node fs permissions denied.
    // Give each run an owned temporary directory, explicitly configured below,
    // and clean it only after the native process has exited. No app-root cache.
    temporary = await mkdtemp(join(tmpdir(), `NovelCreater-cover-${process.pid}-`));
    launch.env.XDG_CACHE_HOME = temporary;
    const reply = await new Promise<Buffer>((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try { child = spawn(launch.executable, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch { reject(new CoverRuntimeError('COVER_RUNTIME_FAILED')); return; }
      const chunks: Buffer[] = []; let size = 0, stderr = 0, failure: CoverRuntimeCode | undefined;
      const stop = (code: CoverRuntimeCode) => { failure ??= code; child.kill('SIGKILL'); };
      const abort = () => stop('COVER_CANCELLED');
      options.signal?.addEventListener('abort', abort, { once: true });
      const deadline = setTimeout(() => stop('COVER_TIMEOUT'), options.timeoutMs ?? COVER_LIMITS.timeoutMs);
      child.stdout!.on('data', (chunk: Buffer) => {
        if (failure) return;
        size += chunk.length; if (size > COVER_LIMITS.outputBytes) { stop('COVER_OUTPUT_LIMIT'); return; }
        chunks.push(chunk);
      });
      child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.length; if (stderr > COVER_LIMITS.stderrBytes) stop('COVER_OUTPUT_LIMIT'); });
      child.stdout!.on('error', () => stop('COVER_RUNTIME_FAILED'));
      child.stderr!.on('error', () => stop('COVER_RUNTIME_FAILED'));
      child.on('error', () => { failure ??= 'COVER_RUNTIME_FAILED'; });
      child.stdin!.on('error', () => { failure ??= 'COVER_RUNTIME_FAILED'; });
      child.once('close', code => {
        clearTimeout(deadline); options.signal?.removeEventListener('abort', abort);
        if (failure || code !== 0 || !size) reject(new CoverRuntimeError(failure ?? 'COVER_RUNTIME_FAILED'));
        else resolve(Buffer.concat(chunks, size));
      });
      if (options.signal?.aborted) abort();
      else child.stdin!.end(JSON.stringify({ version: 'cover-worker-v1', format, recipe, rawBase64: bytes.toString('base64') }));
    });
    if (options.signal?.aborted) throw new CoverRuntimeError('COVER_CANCELLED');
    try {
      const result: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(reply));
      const failed = result as { error?: string };
      if (failed && typeof failed === 'object' && Object.keys(failed).length === 1
          && ['COVER_FONT_UNAVAILABLE', 'COVER_MISSING_GLYPH', 'COVER_INVALID_BACKGROUND', 'COVER_TEXT_OVERFLOW', 'COVER_OUTPUT_LIMIT'].includes(String(failed.error)))
        throw new CoverRuntimeError(failed.error as CoverRuntimeCode);
      validateCoverResult(result, bytes, format, recipe); return result;
    } catch (error) {
      if (error instanceof CoverRuntimeError && error.code !== 'COVER_INVALID_INPUT') throw error;
      throw new CoverRuntimeError('COVER_RUNTIME_FAILED');
    }
  } finally {
    try {
      if (temporary) {
        if (dirname(resolve(temporary)) !== resolve(tmpdir()) || !new RegExp(`^NovelCreater-cover-${process.pid}-[A-Za-z0-9]{6}$`, 'u').test(basename(temporary)))
          throw new CoverRuntimeError('COVER_RUNTIME_FAILED');
        await rm(temporary, { recursive: true, force: true });
      }
    } finally { active--; }
  }
}
