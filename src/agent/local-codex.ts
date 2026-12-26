import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { applicationVersion } from '../version.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { normalizeModelOutcome, type ModelErrorCode, type ModelUsage } from '../core/model-usage.js';

type JsonObject = Record<string, unknown>;
const object = (value: unknown): value is JsonObject => !!value && typeof value === 'object' && !Array.isArray(value);
function check(condition: unknown, code: ModelErrorCode = 'PROTOCOL_ERROR'): asserts condition {
  if (!condition) throw new LocalCodexError(code);
}
export class LocalCodexError extends Error {
  constructor(readonly code: ModelErrorCode) { super('Local Codex: ' + code); this.name = 'LocalCodexError'; }
}
const known = (item: unknown): ModelUsage => {
  if (!object(item)) return { status: 'unknown' };
  try {
    return normalizeModelOutcome({ status: 'succeeded', errorCode: null,
      usage: { status: 'known', inputTokens: item.inputTokens, outputTokens: item.outputTokens,
        cachedInputTokens: item.cachedInputTokens ?? null, reasoningTokens: item.reasoningOutputTokens ?? null } }).usage;
  } catch { return { status: 'unknown' }; }
};

function serverArgs(home: string) {
  const settings = join(home, 'config.toml');
  const args = ['app-server', '--listen', 'stdio://'];
  for (const name of ['apps', 'plugins', 'hooks', 'multi_agent', 'multi_agent_v2', 'shell_tool', 'shell_snapshot', 'unified_exec',
    'memories', 'image_generation', 'skill_mcp_dependency_install', 'sleep_tool', 'model_catalog_lookup',
    'model_catalog_in_context', 'tool_suggest', 'workspace_dependencies', 'mcp_connection_sharing']) args.push('--disable', name);
  for (const setting of ['project_doc_max_bytes=0', 'web_search="disabled"', 'approval_policy="never"', 'sandbox_mode="read-only"',
    'check_for_update_on_startup=false', 'analytics.enabled=false', 'feedback.enabled=false', 'history.persistence="none"',
    'model_provider="openai"']) args.push('-c', setting);
  // An empty table merges with user settings. Disable each named entry and
  // separately check the runtime catalog before opening an inference turn.
  const disabled = new Set<string>();
  if (existsSync(settings)) {
    for (const line of readFileSync(settings, 'utf8').split(/\r?\n/u)) {
      if (!/^\s*(?:\[\s*)?mcp_servers\b/u.test(line)) continue;
      const key = /^\s*\[\s*mcp_servers\s*\.\s*["']?([A-Za-z0-9_-]+)["']?\s*[.\]]/u.exec(line)?.[1];
      check(key, 'INVALID_REQUEST');
      disabled.add(key);
    }
  }
  for (const name of disabled) args.push('-c', 'mcp_servers.' + name + '.enabled=false');
  return { args, disabled };
}

/** One local text-only Codex client. No API-key, base-URL or token access. */
export class LocalCodexClient {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #closed: Promise<void>;
  readonly #disabled: Set<string>;
  readonly #pending = new Map<number, { resolve(value: JsonObject): void; reject(error: unknown): void }>();
  #seq = 0;
  #dead = false;
  #listener?: (method: string, params: JsonObject) => void;
  #failTurn?: (reason: unknown) => void;
  #closing?: Promise<void>;
  #identity = '';
  #models: readonly { id: string; name: string }[] = [];
  get accountId() { return this.#identity; }
  get models() { return this.#models; }

  private constructor(executable: string, readonly directory: string) {
    const { args, disabled } = serverArgs(join(homedir(), '.codex'));
    this.#disabled = disabled;
    const env: NodeJS.ProcessEnv = {};
    for (const key of ['SystemRoot', 'WINDIR', 'USERPROFILE', 'HOME', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'TMPDIR',
      'PATH', 'PATHEXT', 'ComSpec', 'PROGRAMFILES', 'PROGRAMDATA']) if (process.env[key]) env[key] = process.env[key];
    const child = this.#child = spawn(executable, args, { cwd: directory, windowsHide: true, env, stdio: 'pipe' });
    const fail = () => this.#fail(new LocalCodexError('PROVIDER_ERROR'));
    this.#closed = new Promise(resolve => child.once('close', () => { fail(); resolve(); }));
    child.on('error', fail); child.stdin.on('error', fail); child.stdout.on('error', fail); child.stderr.resume();
    const reader = createInterface({ input: child.stdout, crlfDelay: Infinity });
    reader.on('error', fail);
    reader.on('line', line => {
      try {
        check(line.length <= 4_194_304);
        const packet: unknown = JSON.parse(line);
        check(object(packet));
        if (typeof packet.method === 'string') {
          if (packet.id !== undefined) {
            this.#send({ id: packet.id, error: { code: -32601, message: 'No client tools available.' } });
            this.#failTurn?.(new LocalCodexError('PROTOCOL_ERROR'));
          } else if (object(packet.params)) this.#listener?.(packet.method, packet.params);
          return;
        }
        if (typeof packet.id !== 'number') return;
        const item = this.#pending.get(packet.id);
        if (!item) return;
        this.#pending.delete(packet.id);
        if (packet.error || !object(packet.result)) item.reject(new LocalCodexError('PROVIDER_ERROR'));
        else item.resolve(packet.result);
      } catch { this.#fail(new LocalCodexError('PROTOCOL_ERROR')); }
    });
  }
  #fail(error: LocalCodexError) {
    this.#dead = true;
    for (const item of this.#pending.values()) item.reject(error);
    this.#pending.clear();
    this.#failTurn?.(error);
  }
  #send(value: unknown) {
    check(!this.#dead && this.#child.stdin.writable, 'PROVIDER_ERROR');
    this.#child.stdin.write(JSON.stringify(value) + '\n');
  }
  async #rpc(method: string, params: JsonObject, signal: AbortSignal) {
    signal.throwIfAborted();
    const id = ++this.#seq;
    let cancel: () => void;
    const reply = new Promise<JsonObject>((resolve, reject) => {
      cancel = () => reject(new LocalCodexError(signal.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'CANCELLED'));
      signal.addEventListener('abort', cancel, { once: true });
      this.#pending.set(id, { resolve, reject });
      this.#send({ id, method, params });
    });
    try { return await reply; }
    finally { this.#pending.delete(id); signal.removeEventListener('abort', cancel!); }
  }

  static async connect(executable: string, caller: AbortSignal): Promise<LocalCodexClient> {
    check(isAbsolute(executable) && ['codex', 'codex.exe'].includes(basename(executable).toLowerCase()) && existsSync(executable), 'INVALID_REQUEST');
    caller.throwIfAborted();
    const signal = AbortSignal.any([caller, AbortSignal.timeout(45_000)]);
    const directory = await mkdtemp(join(tmpdir(), 'novelcreater-codex-'));
    let client: LocalCodexClient | undefined;
    try {
      client = new LocalCodexClient(executable, directory);
      await client.#rpc('initialize', { clientInfo: { name: 'novelcreater', title: 'NovelCreater', version: applicationVersion },
        capabilities: { experimentalApi: true } }, signal);
      client.#send({ method: 'initialized', params: {} });
      client.#identity = await client.#account(signal);
      const page = await client.#rpc('model/list', { limit: 100, includeHidden: false }, signal);
      check(Array.isArray(page.data));
      client.#models = page.data.map(model => {
        check(object(model) && typeof model.model === 'string' && /^[A-Za-z0-9._-]{1,100}$/u.test(model.model));
        return { id: model.model, name: typeof model.displayName === 'string' ? model.displayName : model.model };
      });
      const servers = await client.#rpc('mcpServerStatus/list', { limit: 100 }, signal);
      check(!servers.nextCursor && Array.isArray(servers.data) && servers.data.every(server =>
        object(server) && typeof server.name === 'string' && client!.#disabled.has(server.name) &&
        !server.runtimeStatus && (!server.tools || object(server.tools) && !Object.keys(server.tools).length) &&
        Array.isArray(server.resources) && !server.resources.length && Array.isArray(server.resourceTemplates) && !server.resourceTemplates.length));
      return client;
    } catch (error) {
      if (client) await client.close(); else await rm(directory, { recursive: true, force: true });
      throw error;
    }
  }
  async #account(signal: AbortSignal) {
    const auth = await this.#rpc('account/read', { refreshToken: false }, signal);
    check(object(auth.account) && auth.account.type === 'chatgpt' && typeof auth.userId === 'string' && auth.userId, 'AUTH_REQUIRED');
    return 'local-codex-' + createHash('sha256').update(auth.userId).digest('hex');
  }

  async run(input: { model: string; instructions: string; prompt: string; schema: JsonObject; signal: AbortSignal;
    reserve: () => Promise<void>; observe: (usage: ModelUsage) => void }): Promise<{ id: string; text: string }> {
    const { model, instructions, prompt, schema, signal } = input;
    check(!this.#dead && !this.#listener && this.models.some(m => m.id === model), 'INVALID_REQUEST');
    check(await this.#account(signal) === this.#identity, 'AUTH_REQUIRED');
    const info = await this.#rpc('thread/start', { model, modelProvider: 'openai', allowProviderModelFallback: false,
      cwd: this.directory, runtimeWorkspaceRoots: [this.directory], approvalPolicy: 'never', sandbox: 'read-only', ephemeral: true,
      environments: [], selectedCapabilityRoots: [], dynamicTools: [], useSearchMcp: false,
      baseInstructions: instructions, developerInstructions: '这是应用内的文本生成，按提供的资料只输出一份 JSON。不要执行命令、读写文件、使用外部工具或派遣其他代理。',
      config: { project_doc_max_bytes: 0, web_search: 'disabled', model_reasoning_effort: 'low' } }, signal);
    check(object(info.thread) && typeof info.thread.id === 'string');
    const threadId = info.thread.id;
    let turnId: string | undefined, item: { id: string; text: string } | undefined;
    let terminal = false;
    let complete!: () => void, rejectTurn!: (reason: unknown) => void;
    const done = new Promise<void>((resolve, reject) => { complete = resolve; rejectTurn = reject; });
    void done.catch(() => {});
    const cancel = () => rejectTurn(new LocalCodexError(signal.reason?.name === 'TimeoutError' ? 'TIMEOUT' : 'CANCELLED'));
    try {
      check(info.model === model && info.modelProvider === 'openai' && info.thread.ephemeral === true && info.approvalPolicy === 'never' &&
        object(info.sandbox) && info.sandbox.type === 'readOnly' && !info.sandbox.networkAccess &&
        typeof info.cwd === 'string' && resolve(info.cwd) === this.directory &&
        Array.isArray(info.instructionSources) && info.instructionSources.every(path => typeof path === 'string' &&
          resolve(path) === join(homedir(), '.codex', 'AGENTS.md')));
      this.#failTurn = rejectTurn;
      this.#listener = (method, params) => {
        if (params.threadId !== threadId) return;
        const turn = object(params.turn) ? params.turn : undefined;
        const id = turn?.id ?? params.turnId;
        if (typeof id === 'string') { turnId ??= id; check(id === turnId); }
        if (method === 'thread/tokenUsage/updated' && object(params.tokenUsage)) {
          input.observe(known(params.tokenUsage.total));
        } else if (method === 'item/started' || method === 'item/completed') {
          const part = params.item;
          check(object(part) && ['userMessage', 'agentMessage', 'reasoning'].includes(String(part.type)));
          if (method === 'item/completed' && part.type === 'agentMessage' && part.phase !== 'commentary') {
            check(!item && typeof part.id === 'string' && typeof part.text === 'string');
            item = { id: part.id, text: part.text };
          }
        } else if (method === 'turn/completed') {
          terminal = true;
          if (turn?.status === 'completed') complete();
          else rejectTurn(new LocalCodexError(turn?.status === 'interrupted' ? 'CANCELLED' : 'PROVIDER_ERROR'));
        } else if (method === 'model/rerouted' || method === 'error') rejectTurn(new LocalCodexError('PROVIDER_ERROR'));
      };
      signal.addEventListener('abort', cancel, { once: true });
      signal.throwIfAborted();
      await input.reserve();
      const started = await this.#rpc('turn/start', { threadId, model, effort: 'low', approvalPolicy: 'never', environments: [],
        input: [{ type: 'text', text: prompt, text_elements: [] }], outputSchema: schema }, signal);
      check(object(started.turn) && typeof started.turn.id === 'string' && (!turnId || turnId === started.turn.id));
      turnId = started.turn.id;
      await done;
      check(item);
      return item;
    } finally {
      signal.removeEventListener('abort', cancel);
      if (!terminal && turnId) await this.#rpc('turn/interrupt', { threadId, turnId }, AbortSignal.timeout(5_000)).catch(() => {});
      try { await this.#rpc('thread/unsubscribe', { threadId }, AbortSignal.timeout(8_000)); }
      finally { this.#listener = undefined; this.#failTurn = undefined; }
    }
  }

  close(): Promise<void> { return this.#closing ??= this.#close(); }
  async #close() {
    this.#child.stdin.end();
    const timer = setTimeout(() => this.#child.kill(), 5_000);
    try { await this.#closed; } finally { clearTimeout(timer); }
    await rm(this.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}
