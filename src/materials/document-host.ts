import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { DOCUMENT_LIMITS } from './document-types.js';
import type { DocumentFormat, DocumentResult } from './document-types.js';
import { validateDocumentResult } from './document-contract.js';

export type DocumentRuntimeCode = 'DOCUMENT_INVALID_INPUT' | 'DOCUMENT_TOO_LARGE' | 'DOCUMENT_BUSY' | 'DOCUMENT_CANCELLED'
  | 'DOCUMENT_TIMEOUT' | 'DOCUMENT_OUTPUT_LIMIT' | 'DOCUMENT_RUNTIME_FAILED';
export class DocumentRuntimeError extends Error {
  constructor(readonly code: DocumentRuntimeCode) { super(code); this.name = 'DocumentRuntimeError'; }
}
const root = fileURLToPath(new URL('../../', import.meta.url));
const worker = fileURLToPath(new URL('./document-worker.js', import.meta.url));
let active = 0;

/** Exported to permit a permissions regression probe. No caller-selected paths,
 * extra arguments, environment values or parser programs enter this launch. */
export function documentRuntimeLaunch(format: DocumentFormat): { executable: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv } {
  const env: NodeJS.ProcessEnv = {};
  for (const name of ['SystemRoot', 'WINDIR']) if (process.env[name]) env[name] = process.env[name];
  return { executable: process.execPath, args: [
    '--permission', `--allow-fs-read=${join(root, 'dist')}`, `--allow-fs-read=${join(root, 'node_modules')}`,
    // Mammoth's pinned promise adapter uses __proto__ during module loading.
    `--allow-fs-read=${join(root, 'package.json')}`, ...(format === 'pdf' ? ['--allow-addons', '--disable-proto=throw'] : []),
    `--max-old-space-size=${DOCUMENT_LIMITS.heapMb}`, '--no-warnings', worker,
  ], cwd: root, env };
}

/** One bounded process per document. No credentials, URL input, or shared model
 * session is sent to it. Await exit before returning/releasing the capacity slot.
 * Node permissions are a defense against accidental access, not an OS sandbox;
 * the heap limit is not a hard native-memory/RSS limit. */
export async function extractDocument(raw: Uint8Array, format: DocumentFormat,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<DocumentResult> {
  if (!(raw instanceof Uint8Array) || !['docx', 'pdf'].includes(format) || !options || typeof options !== 'object' || Array.isArray(options)
      || Object.keys(options).some(k => !['signal', 'timeoutMs'].includes(k))
      || options.signal !== undefined && !(options.signal instanceof AbortSignal)
      || options.timeoutMs !== undefined && (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > DOCUMENT_LIMITS.timeoutMs)) throw new DocumentRuntimeError('DOCUMENT_INVALID_INPUT');
  if (raw.byteLength > DOCUMENT_LIMITS.rawBytes) throw new DocumentRuntimeError('DOCUMENT_TOO_LARGE');
  if (options.signal?.aborted) throw new DocumentRuntimeError('DOCUMENT_CANCELLED');
  if (active >= DOCUMENT_LIMITS.concurrent) throw new DocumentRuntimeError('DOCUMENT_BUSY');
  active++;
  try {
    // Own a fixed byte snapshot before yielding; callers may mutate their buffer.
    const bytes = Buffer.from(raw), runtime = documentRuntimeLaunch(format);
    const response = await new Promise<Buffer>((resolve, reject) => {
      let child: ReturnType<typeof spawn>;
      try { child = spawn(runtime.executable, runtime.args, { cwd: runtime.cwd, env: runtime.env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch { reject(new DocumentRuntimeError('DOCUMENT_RUNTIME_FAILED')); return; }
      const chunks: Buffer[] = []; let size = 0, stderr = 0, failure: DocumentRuntimeCode | undefined;
      const stop = (code: DocumentRuntimeCode) => { failure ??= code; child.kill('SIGKILL'); };
      const abort = () => stop('DOCUMENT_CANCELLED');
      options.signal?.addEventListener('abort', abort, { once: true });
      const deadline = setTimeout(() => stop('DOCUMENT_TIMEOUT'), options.timeoutMs ?? DOCUMENT_LIMITS.timeoutMs);
      child.stdout!.on('data', (chunk: Buffer) => {
        if (failure) return;
        size += chunk.length; if (size > DOCUMENT_LIMITS.outputBytes) { stop('DOCUMENT_OUTPUT_LIMIT'); return; }
        chunks.push(chunk);
      });
      child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.length; if (stderr > DOCUMENT_LIMITS.stderrBytes) stop('DOCUMENT_OUTPUT_LIMIT'); });
      child.stdout!.on('error', () => stop('DOCUMENT_RUNTIME_FAILED'));
      child.stderr!.on('error', () => stop('DOCUMENT_RUNTIME_FAILED'));
      child.on('error', () => { failure ??= 'DOCUMENT_RUNTIME_FAILED'; });
      // Broken pipes accompany exits/cancellation. The final exit decides outcome.
      child.stdin!.on('error', () => { failure ??= 'DOCUMENT_RUNTIME_FAILED'; });
      child.once('close', code => {
        clearTimeout(deadline); options.signal?.removeEventListener('abort', abort);
        if (failure || code !== 0 || !size) reject(new DocumentRuntimeError(failure ?? 'DOCUMENT_RUNTIME_FAILED'));
        else resolve(Buffer.concat(chunks, size));
      });
      if (options.signal?.aborted) abort();
      else child.stdin!.end(JSON.stringify({ version: 'document-worker-v1', format, rawBase64: bytes.toString('base64') }));
    });
    if (options.signal?.aborted) throw new DocumentRuntimeError('DOCUMENT_CANCELLED');
    try {
      const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(response));
      validateDocumentResult(value, format, bytes);
      return value;
    } catch { throw new DocumentRuntimeError('DOCUMENT_RUNTIME_FAILED'); }
  } finally { active--; }
}
