import { createHash, randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { basename, delimiter, isAbsolute, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createChatGptWritingSession } from '../agent/chatgpt-writing-session.js';
import { createCopilotWritingSession } from '../agent/copilot-writing-session.js';
import { LocalCodexClient } from '../agent/local-codex.js';
import { LocalCopilotAccount } from '../agent/local-copilot.js';
import type { LiteraryExtensionFactory } from '../agent/extension-tools.js';
import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { WritingSession } from './job-runner.js';

export type LocalProvider = 'codex' | 'copilot';
type ModelChoice = { id: string; name: string };
export interface LocalConnection {
  kind: 'local'; id: string; displayName: string;
  profile: { id: string; provider: LocalProvider; modelId: string };
}
interface Account {
  accountId: string;
  models: readonly ModelChoice[];
  open(connection: LocalConnection): WritingSession;
  close(): Promise<void>;
}
type Connect = (provider: LocalProvider, signal: AbortSignal) => Promise<Account>;
type Ticket = { provider: LocalProvider; accountId: string; expiresAt: number; choices: ModelChoice[] };
const providerId = (v: unknown): v is LocalProvider => v === 'codex' || v === 'copilot';
const text = (v: unknown): v is string => typeof v === 'string' && v.length <= 200 && !!v.trim() && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(v);
const fail = (code: string): never => { throw new DomainError(code, code); };
const connectionId = (provider: LocalProvider, accountId: string, modelId: string) =>
  'local-' + provider + '-' + createHash('sha256').update(JSON.stringify([provider, accountId, modelId])).digest('hex');
export const isLocalConnection = (id: string) => /^local-(codex|copilot)-[0-9a-f]{64}$/u.test(id);
function publicRecord(row: Record<string, unknown>): LocalConnection {
  const { id, provider, model_id: modelId } = row;
  if (!providerId(provider) || !text(modelId) || !text(id) || !isLocalConnection(id) || !id.startsWith('local-' + provider + '-'))
    return fail('CONNECTION_DATA_INVALID');
  const displayName = provider === 'codex' ? '本机 Codex' : '本机 Copilot';
  return { kind: 'local', id, displayName, profile: { id, provider, modelId } };
}

/** The host resolves an installed native executable, never a shell shim or an HTTP parameter. */
export function installedCodex(env: NodeJS.ProcessEnv = process.env): string {
  const name = process.platform === 'win32' ? 'codex.exe' : 'codex';
  const regular = (file: string) => {
    try { return statSync(file).isFile(); } catch { return false; }
  };
  const local = (file: string) => isAbsolute(file) && !/^[\\/]{2}/u.test(file) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/]/iu.test(file));
  if (env.NOVEL_CODEX_EXE !== undefined) {
    const file = env.NOVEL_CODEX_EXE;
    if (local(file) && basename(file).toLowerCase() === name && regular(file)) return resolve(file);
    return fail('LOCAL_CODEX_MISSING');
  }
  for (const entry of (env.PATH ?? env.Path ?? '').split(delimiter)) {
    if (!local(entry) || resolve(entry) === process.cwd()) continue;
    const exe = join(entry, name);
    if (regular(exe)) return exe;
    if (process.platform !== 'win32' || !regular(join(entry, 'codex.cmd'))) continue;
    const pkg = join(entry, 'node_modules', '@openai', 'codex');
    const platform = 'codex-win32-' + process.arch;
    const target = (process.arch === 'arm64' ? 'aarch64' : 'x86_64') + '-pc-windows-msvc';
    for (const dir of [join(pkg, 'node_modules', '@openai', platform), join(entry, 'node_modules', '@openai', platform), pkg]) {
      for (const folder of ['bin', 'codex']) {
        const binary = join(dir, 'vendor', target, folder, name);
        if (regular(binary)) return binary;
      }
    }
  }
  return fail('LOCAL_CODEX_MISSING');
}

export function localAccountFactory(store: NovelStoreApi, extensions?: LiteraryExtensionFactory): Connect {
  return async (provider, signal) => {
    if (provider === 'codex') {
      const client = await LocalCodexClient.connect(installedCodex(), signal);
      return {
        accountId: client.accountId, models: client.models, close: () => client.close(),
        open: ({ id, displayName, profile: { modelId } }) => createChatGptWritingSession(store,
          { id, registrationId: client.accountId, modelId }, client, { timeoutMs: 480_000, displayName, extensions }),
      };
    }
    const account = await LocalCopilotAccount.discover(signal);
    return {
      accountId: account.accountId, models: account.models, async close() {},
      open: ({ id, displayName, profile: { modelId } }) => createCopilotWritingSession(store,
        { id, accountId: account.accountId, modelId }, account, { experimental: true, timeoutMs: 480_000, displayName, extensions }),
    };
  };
}

// The only persisted account binding is a one-way ID scoped to this provider and model.
// Re-adding the same model under the same login restores its old job references.
export class LocalModelConnections {
  readonly #db: DatabaseSync;
  readonly #catalogs = new Map<string, Ticket>();
  readonly #checking = new Set<LocalProvider>();
  constructor(filename: string, private readonly connect: Connect) {
    this.#db = new DatabaseSync(filename, { timeout: 5000, allowExtension: false, defensive: true });
    try {
      const version = Number(this.#db.prepare('PRAGMA user_version').get()?.user_version);
      const app = Number(this.#db.prepare('PRAGMA application_id').get()?.application_id);
      if (version > 1) fail('CONNECTION_SCHEMA_TOO_NEW');
      if (version ? app !== 0x4e434c4d : app !== 0) fail('CONNECTION_DATA_INVALID');
      this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS local_models (id TEXT PRIMARY KEY, provider TEXT NOT NULL CHECK(provider IN ('codex','copilot')),
          model_id TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
        PRAGMA application_id=0x4e434c4d; PRAGMA user_version=1;`);
    } catch (error) { this.#db.close(); throw error; }
  }
  list() { return this.#db.prepare('SELECT id,provider,model_id FROM local_models ORDER BY created_at,id').all().map(publicRecord); }
  get(id: string) {
    const row = this.#db.prepare('SELECT id,provider,model_id FROM local_models WHERE id=?').get(id);
    return row ? publicRecord(row) : fail('CONNECTION_NOT_FOUND');
  }
  delete(id: string) { return this.#db.prepare('DELETE FROM local_models WHERE id=?').run(id).changes === 1; }
  async models(provider: unknown, signal: AbortSignal) {
    if (!providerId(provider)) return fail('INVALID_CONNECTION');
    if (this.#checking.has(provider)) return fail('LOCAL_CATALOG_BUSY');
    this.#checking.add(provider);
    try {
      const account = await this.connect(provider, signal);
      let choices: ModelChoice[];
      try {
        const ids = new Set<string>();
        choices = account.models.map(({ id, name }) => {
          if (!text(id) || !text(name) || id === 'auto' || ids.has(id)) return fail('LOCAL_CATALOG_UNAVAILABLE');
          ids.add(id);
          return { id, name };
        });
        if (!choices.length || choices.length > 1000 || !text(account.accountId)) return fail('LOCAL_CATALOG_UNAVAILABLE');
      } finally { await account.close(); }
      signal.throwIfAborted();
      for (const [id, entry] of this.#catalogs) if (entry.expiresAt <= Date.now()) this.#catalogs.delete(id);
      if (this.#catalogs.size >= 16) this.#catalogs.delete(this.#catalogs.keys().next().value!);
      const catalogId = randomUUID();
      this.#catalogs.set(catalogId, { provider, accountId: account.accountId, choices, expiresAt: Date.now() + 600_000 });
      return { catalogId, provider, models: structuredClone(choices) };
    } catch (error) {
      if (error instanceof DomainError) throw error;
      if (signal.aborted) return fail('CANCELLED');
      const code = error instanceof Error && 'code' in error ? error.code : null;
      return fail(code === 'AUTH_REQUIRED' ? provider === 'codex' ? 'LOCAL_CODEX_SIGNIN' : 'LOCAL_COPILOT_SIGNIN'
        : code === 'TIMEOUT' ? 'LOCAL_CATALOG_TIMEOUT' : 'LOCAL_CATALOG_UNAVAILABLE');
    } finally { this.#checking.delete(provider); }
  }
  add(input: { catalogId: unknown; modelId: unknown; subscriptionUsage: unknown }) {
    const { catalogId, modelId, subscriptionUsage } = input;
    if (!text(catalogId) || !text(modelId) || subscriptionUsage !== true) return fail('INVALID_CONNECTION');
    const ticket = this.#catalogs.get(catalogId);
    if (!ticket || ticket.expiresAt <= Date.now()) return fail('LOCAL_CATALOG_EXPIRED');
    if (!ticket.choices.some(choice => choice.id === modelId)) return fail('INVALID_CONNECTION');
    const id = connectionId(ticket.provider, ticket.accountId, modelId);
    this.#db.prepare('INSERT INTO local_models(id,provider,model_id,created_at) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING')
      .run(id, ticket.provider, modelId, Date.now());
    this.#catalogs.delete(catalogId);
    return this.get(id);
  }
  async createSession(id: string, signal: AbortSignal): Promise<WritingSession> {
    const connection = this.get(id), { provider, modelId } = connection.profile;
    const account = await this.connect(provider, signal);
    try {
      signal.throwIfAborted();
      if (connectionId(provider, account.accountId, modelId) !== id || !account.models.some(model => model.id === modelId))
        return fail('LOCAL_ACCOUNT_CHANGED');
      const session = account.open(connection);
      let draining: Promise<void> | undefined;
      return { worker: session.worker, drain() {
        return draining ??= Promise.resolve().then(() => session.drain()).finally(() => account.close());
      } };
    } catch (error) { await account.close(); throw error; }
  }
  close() { this.#catalogs.clear(); this.#db.close(); }
}
