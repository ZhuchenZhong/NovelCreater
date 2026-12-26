import { CopilotClient, RuntimeConnection, type CopilotRequestHandler, type SessionConfig } from '@github/copilot-sdk';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { projectModels, type CopilotModel } from './copilot-models.js';
import { CopilotCatalogHandler, CopilotProviderError, copilotRace } from './copilot-request-handler.js';
import { copilotBundledRuntimePath, discardCopilotStderr, retainCopilotProcess, stopCopilotRuntime } from './copilot-runtime-compat.js';

/** Explicit local-user opt-in. No token, provider URL or executable supplied by a book or a connection profile. */
export function localCopilotClient(directory: string, requestHandler: CopilotRequestHandler) {
  const env: Record<string, string> = { COPILOT_CLI_DISABLE_WEBSOCKET_RESPONSES: 'true', DO_NOT_TRACK: '1' };
  for (const key of ['SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'TMPDIR']) {
    if (process.env[key]) env[key] = process.env[key]!;
  }
  // The SDK's empty mode disables the OS keychain, so opt into CLI sign-in
  // and explicitly disable its optional session capabilities below.
  return new CopilotClient({ mode: 'copilot-cli', useLoggedInUser: true, workingDirectory: directory,
    baseDirectory: join(homedir(), '.copilot'), requestHandler, logLevel: 'none',
    connection: RuntimeConnection.forStdio({ path: copilotBundledRuntimePath(), env }) });
}

export function localCopilotIsolation(directory: string) {
  return {
    workingDirectory: directory, configDirectory: directory, enableConfigDiscovery: false,
    enableSessionTelemetry: false, mcpOAuthTokenStorage: 'in-memory', skipEmbeddingRetrieval: true,
    embeddingCacheStorage: 'in-memory', enableOnDemandInstructionDiscovery: false, enableFileHooks: false,
    enableHostGitOperations: false, enableSessionStore: false, enableSkills: false, memory: { enabled: false },
    customAgentsLocalOnly: true, skipCustomInstructions: true, coauthorEnabled: false, manageScheduleEnabled: false,
    includedBuiltinSkills: [], mcpServers: {}, customAgents: [], pluginDirectories: [], skillDirectories: [],
    instructionDirectories: [], enableExperimentalMode: false, enableFileChangeTracking: false, enableMcpApps: false,
  } satisfies Partial<SessionConfig>;
}

async function identity(client: CopilotClient, signal: AbortSignal) {
  const status = await copilotRace(client.getAuthStatus(), signal);
  if (!status.isAuthenticated || status.authType !== 'user' || !status.login?.trim()) throw new CopilotProviderError('AUTH_REQUIRED');
  return 'local-copilot-' + createHash('sha256').update(JSON.stringify([status.host, status.login])).digest('hex');
}

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export function validateLocalCopilotInput(payload: Record<string, unknown>, names: ReadonlyMap<string, unknown>, prompt: string, instructions: string) {
  const messages = payload.input ?? payload.messages;
  function messageText(role: string) {
    const match = Array.isArray(messages) ? messages.filter(item => record(item) && item.role === role) : [];
    const value = match.length === 1 ? match[0].content : undefined;
    if (typeof value === 'string') return value;
    if (Array.isArray(value) && value.length === 1 && record(value[0]) && typeof value[0].text === 'string') return value[0].text;
    return '';
  }
  const text = messageText('user').replace(/^<current_datetime>[\dT:.+Z-]{20,35}<\/current_datetime>\n\n/u, '');
  if (text !== prompt || messageText('system') !== instructions || !Array.isArray(messages) ||
      messages.some(item => !record(item) || item.role !== undefined && !['system', 'user', 'assistant', 'tool'].includes(String(item.role))) ||
      !Array.isArray(payload.tools) || !payload.tools.length || !payload.tools.every(tool => {
        if (!record(tool) || tool.type !== 'function') return false;
        const name = record(tool.function) ? tool.function.name : tool.name;
        return typeof name === 'string' && names.has(name);
      })) throw new CopilotProviderError('PROTOCOL_ERROR');
}

export class LocalCopilotAccount {
  private constructor(readonly accountId: string, readonly models: readonly CopilotModel[]) {}
  static async discover(signal: AbortSignal): Promise<LocalCopilotAccount> {
    signal.throwIfAborted();
    const active = AbortSignal.any([signal, AbortSignal.timeout(30_000)]);
    const directory = await mkdtemp(join(tmpdir(), 'novelcreater-copilot-catalog-'));
    let child: ChildProcess | undefined, client: CopilotClient | undefined;
    try {
      client = localCopilotClient(directory, new CopilotCatalogHandler(active));
      const starting = client.start(); void starting.catch(() => {});
      child = retainCopilotProcess(client); discardCopilotStderr(child);
      await copilotRace(starting, active);
      const accountId = await identity(client, active);
      const models = projectModels(await copilotRace(client.listModels(), active)).filter(model => model.id !== 'auto');
      const account = new LocalCopilotAccount(accountId, models);
      await account.check(client, active);
      return account;
    } finally {
      if (client) await stopCopilotRuntime(client, child ?? retainCopilotProcess(client));
      await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  }
  async check(client: CopilotClient, signal: AbortSignal) {
    if (await identity(client, signal) !== this.accountId) throw new CopilotProviderError('AUTH_REQUIRED');
  }
}
