import { ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { CopilotClient } from '@github/copilot-sdk';
import { CopilotProviderError } from './copilot-request-handler.js';
const observations = new WeakMap<ChildProcess, Promise<void>>();
/** Distinguish an unconfirmed local cleanup from a safely cleaned provider failure. */
export class CopilotCleanupError extends CopilotProviderError {
  readonly cleanupUnconfirmed = true;
  constructor() { super('PROVIDER_ERROR'); this.name = 'CopilotCleanupError'; }
}
/** Resolve only the fixed npm platform bundle; never ambient CLI paths or downloads. */
export function copilotBundledRuntimePath(): string {
  try {
    const require = createRequire(import.meta.url);
    const sdkPath = require.resolve('@github/copilot-sdk');
    const sdk = JSON.parse(readFileSync(join(dirname(sdkPath), '..', '..', 'package.json'), 'utf8')) as { version: string; copilotCliVersion: string };
    const manifest = require.resolve(`@github/copilot-sdk-${process.platform}-${process.arch}/package.json`);
    const platform = JSON.parse(readFileSync(manifest, 'utf8')) as { version: string };
    const executable = join(dirname(manifest), 'prebuilds', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'copilot-runtime.exe' : 'copilot-runtime');
    if (sdk.version !== '1.0.19' || sdk.copilotCliVersion !== '1.0.95' || platform.version !== '1.0.19' || !existsSync(executable)) throw new Error();
    return executable;
  } catch { throw new CopilotProviderError('RUNTIME_INCOMPATIBLE'); }
}

/** Pinned SDK 1.0.19 compatibility boundary, not a supported SDK API. Fail closed on drift. */
export function retainCopilotProcess(client: CopilotClient): ChildProcess {
  const child: unknown = (client as unknown as { cliProcess?: unknown }).cliProcess;
  if (!(child instanceof ChildProcess) || !child.pid || !child.stdin || !child.stdout || !child.stderr) throw new CopilotProviderError('RUNTIME_INCOMPATIBLE');
  if (!observations.has(child)) {
    if (child.exitCode !== null || child.signalCode !== null) throw new CopilotProviderError('RUNTIME_INCOMPATIBLE');
    observations.set(child, new Promise<void>(resolve => child.once('close', () => resolve())));
  }
  return child;
}
/** SDK 1.0.19 otherwise echoes every runtime stderr line, independently of logLevel. */
export function discardCopilotStderr(child: ChildProcess): void {
  if (!child.stderr) throw new CopilotProviderError('RUNTIME_INCOMPATIBLE');
  child.stderr.removeAllListeners('data'); child.stderr.resume();
}
/** Register close before asking the SDK to dispose its private process reference. */
export async function stopCopilotRuntime(client: CopilotClient, child: ChildProcess, graceMs = 500): Promise<void> {
  const closed = observations.get(child);
  if (!closed) throw new CopilotProviderError('RUNTIME_INCOMPATIBLE');
  const stopping = client.stop(); void stopping.catch(() => {});
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const exited = await Promise.race([closed.then(() => true), new Promise<false>(resolve => { timeout = setTimeout(() => resolve(false), graceMs); })]);
  clearTimeout(timeout);
  if (!exited) {
    // Sending a kill is not proof of exit. Only the child close event completes cleanup.
    child.kill('SIGKILL');
    const forced = await Promise.race([closed.then(() => true), new Promise<false>(resolve => { timeout = setTimeout(() => resolve(false), 5_000); })]);
    clearTimeout(timeout);
    if (!forced) throw new CopilotProviderError('PROVIDER_ERROR');
  }
  await client.forceStop();
  // Connection disposal makes any outstanding disconnect/abort settle; never let it reject unobserved.
  await Promise.race([stopping.catch(() => []), new Promise(resolve => { timeout = setTimeout(resolve, 100); })]);
  clearTimeout(timeout);
}
