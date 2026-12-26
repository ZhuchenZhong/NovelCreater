import { CopilotClient, RuntimeConnection, type ModelInfo } from '@github/copilot-sdk';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import type { CopilotAuthorization } from '../auth/copilot-types.js';
import { CopilotCatalogHandler, CopilotProviderError, copilotErrorCode, copilotRace } from './copilot-request-handler.js';
import { CopilotCleanupError, copilotBundledRuntimePath, discardCopilotStderr, retainCopilotProcess, stopCopilotRuntime } from './copilot-runtime-compat.js';

export interface CopilotModel { id: string; name: string; supportsVision: boolean | null }
export interface CopilotModelOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Trusted offline test-host injection only. Not accepted from profiles or HTTP. */
  testOnly?: { runtimePath?: string; onListModels?: () => Promise<ModelInfo[]> };
}
const safeText = (value: unknown, max: number): value is string => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
export function projectModels(models: ModelInfo[]): CopilotModel[] {
  if (!Array.isArray(models) || models.length > 1000) throw new CopilotProviderError('PROTOCOL_ERROR');
  const ids = new Set<string>();
  return models.flatMap(model => {
    if (!model || !safeText(model.id, 200) || !safeText(model.name, 200) || ids.has(model.id) ||
        model.policy !== undefined && (!model.policy || !['enabled', 'disabled', 'unconfigured'].includes(model.policy.state))) throw new CopilotProviderError('PROTOCOL_ERROR');
    ids.add(model.id);
    if (model.policy?.state === 'disabled') return [];
    return [{ id: model.id, name: model.name, supportsVision: typeof model.capabilities?.supports?.vision === 'boolean' ? model.capabilities.supports.vision : null }];
  });
}

/** Account-owned official SDK catalog. No guessed model IDs and no inference session. */
export async function listCopilotModels(accountId: string, authorization: CopilotAuthorization, options: CopilotModelOptions = {}): Promise<CopilotModel[]> {
  const timeoutMs = options.timeoutMs ?? 20_000;
  if (!safeText(accountId, 256) || typeof authorization?.useAccessToken !== 'function' || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000 ||
      options.testOnly?.runtimePath !== undefined && !isAbsolute(options.testOnly.runtimePath) ||
      options.testOnly?.onListModels !== undefined && typeof options.testOnly.onListModels !== 'function') throw new CopilotProviderError('INVALID_REQUEST');
  if (options.signal?.aborted) throw new CopilotProviderError('CANCELLED');
  const deadline = new AbortController(), closed = new AbortController();
  const timer = setTimeout(() => deadline.abort(new CopilotProviderError('TIMEOUT')), timeoutMs);
  const signal = AbortSignal.any([deadline.signal, closed.signal, ...(options.signal ? [options.signal] : [])]);
  let directory: string | undefined, client: CopilotClient | undefined, child: ChildProcess | undefined;
  try {
    return await authorization.useAccessToken(accountId, async (token, accountSignal, metadata) => {
      const active = AbortSignal.any([signal, accountSignal]);
      active.throwIfAborted();
      if (!options.testOnly?.onListModels && (!metadata || metadata.expiresAt !== null && (!Number.isSafeInteger(metadata.expiresAt) || metadata.expiresAt - Date.now() <= timeoutMs + 1000))) throw new CopilotProviderError('AUTH_REQUIRED');
      directory = await mkdtemp(join(tmpdir(), 'novelcreater-copilot-')); active.throwIfAborted();
      const env = { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', USERPROFILE: directory, HOME: directory, TEMP: directory, TMP: directory,
        APPDATA: directory, LOCALAPPDATA: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory,
        COPILOT_CLI_DISABLE_WEBSOCKET_RESPONSES: 'true', DO_NOT_TRACK: '1' };
      client = new CopilotClient({ mode: 'empty', baseDirectory: directory, workingDirectory: directory,
        connection: RuntimeConnection.forStdio({ path: options.testOnly?.runtimePath ?? copilotBundledRuntimePath(), env }),
        useLoggedInUser: false, gitHubToken: options.testOnly?.onListModels ? undefined : token, requestHandler: new CopilotCatalogHandler(active), logLevel: 'none',
        ...(options.testOnly?.onListModels ? { onListModels: options.testOnly.onListModels } : {}) });
      const starting = client.start(); void starting.catch(() => {});
      child = retainCopilotProcess(client); discardCopilotStderr(child);
      await copilotRace(starting, active);
      const result = projectModels(await copilotRace(client.listModels(), active));
      active.throwIfAborted();
      return result;
    }, signal, { minimumValidityMs: timeoutMs + 1000 });
  } catch (error) {
    throw new CopilotProviderError(deadline.signal.aborted ? 'TIMEOUT' : options.signal?.aborted ? 'CANCELLED' : copilotErrorCode(error));
  } finally {
    clearTimeout(timer); closed.abort();
    // Delete only after confirmed child close. On an unconfirmed kill failure leave the
    // private temporary directory for diagnosis rather than removing live runtime files.
    try {
      if (client) {
        child ??= retainCopilotProcess(client);
        await stopCopilotRuntime(client, child);
      }
      if (directory) {
        const scope = relative(tmpdir(), directory);
        if (!scope || scope.startsWith('..') || isAbsolute(scope) || !scope.startsWith('novelcreater-copilot-')) throw new CopilotCleanupError();
        await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    } catch { throw new CopilotCleanupError(); }
  }
}
