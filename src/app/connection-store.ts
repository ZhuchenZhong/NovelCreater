import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { validateApiConnectionProfile, type ApiConnectionProfile } from '../agent/api-connection.js';
import { OPENROUTER_BASE_URL, OpenRouterClient, OpenRouterError, type OpenRouterCatalog } from '../agent/openrouter.js';
import { SecretVaultError, WindowsDpapiVault, type SecretVault } from './secret-vault.js';

export interface PublicConnection {
  id: string;
  displayName: string;
  profile: ApiConnectionProfile;
  hasCredential: true;
  createdAt: number;
  updatedAt: number;
  revision: number;
}
export interface UpsertConnection {
  id?: string;
  displayName: string;
  profile: Omit<ApiConnectionProfile, 'id'>;
  /** Omit when editing to keep the existing encrypted credential. */
  apiKey?: string;
}
export interface ResolvedConnection {
  connection: PublicConnection;
  profile: ApiConnectionProfile;
  apiKey: string;
}
export interface OpenRouterConnectionInput { id?: string; displayName?: string; modelId: string; apiKey?: string }
export type ConnectionStoreErrorCode = 'INVALID_CONNECTION' | 'CONNECTION_NOT_FOUND' | 'CONNECTION_CONFLICT' |
  'CONNECTION_STORE_CLOSED' | 'CONNECTION_SCHEMA_TOO_NEW' | 'CONNECTION_DATA_INVALID' | 'CONNECTION_SECRET_FAILED' | 'VAULT_UNSUPPORTED';
export class ConnectionStoreError extends Error {
  constructor(public readonly code: ConnectionStoreErrorCode) {
    super(`Model connection operation failed: ${code}`);
    this.name = 'ConnectionStoreError';
  }
}
type Row = Record<string, string | number | bigint | Uint8Array | null>;
const fail = (code: ConnectionStoreErrorCode): never => { throw new ConnectionStoreError(code); };
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);
const validKey = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 16_384 && !/[\s\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
const validId = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(value);

/** Personal application settings; the database contains DPAPI ciphertext, never an API key. */
export class ConnectionStore {
  readonly #db: DatabaseSync;
  readonly #vault: SecretVault;
  readonly #openrouter: OpenRouterClient;
  constructor(filename: string, options: { vault?: SecretVault; openrouter?: OpenRouterClient } = {}) {
    this.#vault = options.vault ?? new WindowsDpapiVault();
    this.#openrouter = options.openrouter ?? new OpenRouterClient();
    if (filename !== ':memory:') mkdirSync(dirname(resolve(filename)), { recursive: true });
    this.#db = new DatabaseSync(filename, { timeout: 5000 });
    try {
      this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      const version = Number(this.#db.prepare('PRAGMA user_version').get()?.user_version);
      if (version > 1) fail('CONNECTION_SCHEMA_TOO_NEW');
      this.#db.exec(`CREATE TABLE IF NOT EXISTS connections (
        id TEXT PRIMARY KEY, display_name TEXT NOT NULL, profile TEXT NOT NULL,
        encrypted_secret TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT; PRAGMA user_version=1;`);
    } catch (error) { this.#db.close(); throw error; }
  }

  list(): PublicConnection[] {
    this.assertOpen();
    return this.#db.prepare('SELECT id,display_name,profile,revision,created_at,updated_at FROM connections ORDER BY created_at,id').all().map(row => this.publicRecord(row));
  }

  get(id: string): PublicConnection {
    return this.publicRecord(this.row(id));
  }

  async upsert(input: UpsertConnection): Promise<PublicConnection> {
    // Generic editing creates a custom provider, never a caller-asserted preset or quote.
    if (object(input?.profile) && (Object.hasOwn(input.profile, 'preset') || Object.hasOwn(input.profile, 'pricing'))) fail('INVALID_CONNECTION');
    return this.write(input);
  }

  async listOpenRouterModels(input: { apiKey?: string; connectionId?: string }, signal?: AbortSignal): Promise<OpenRouterCatalog> {
    this.assertOpen();
    if (!object(input) || Object.keys(input).some(name => !['apiKey', 'connectionId'].includes(name)) ||
      (input.apiKey !== undefined && !validKey(input.apiKey)) || (input.connectionId !== undefined && !validId(input.connectionId))) fail('INVALID_CONNECTION');
    if (input.apiKey !== undefined) return this.#openrouter.models(input.apiKey, signal);
    if (!input.connectionId || this.get(input.connectionId).profile.preset !== 'openrouter') return fail('INVALID_CONNECTION');
    const resolved = await this.getResolved(input.connectionId);
    const catalog = await this.#openrouter.models(resolved.apiKey, signal);
    if (this.get(input.connectionId).revision !== resolved.connection.revision) fail('CONNECTION_CONFLICT');
    return catalog;
  }

  async upsertOpenRouter(input: OpenRouterConnectionInput, signal?: AbortSignal): Promise<PublicConnection> {
    this.assertOpen();
    if (!object(input) || Object.keys(input).some(name => !['id', 'displayName', 'modelId', 'apiKey'].includes(name)) ||
      (input.id !== undefined && !validId(input.id)) || typeof input.modelId !== 'string' || !input.modelId.trim() || input.modelId.length > 200 ||
      (input.displayName !== undefined && (typeof input.displayName !== 'string' || !input.displayName.trim() || input.displayName.length > 100 || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(input.displayName))) ||
      (input.apiKey !== undefined && !validKey(input.apiKey))) fail('INVALID_CONNECTION');
    const snapshot = structuredClone(input), previous = input.id ? this.get(input.id) : undefined;
    // Never send an old custom-endpoint key to a different provider implicitly.
    if (snapshot.apiKey === undefined && previous?.profile.preset !== 'openrouter') fail('INVALID_CONNECTION');
    const catalog = await this.listOpenRouterModels({ ...(snapshot.apiKey !== undefined ? { apiKey: snapshot.apiKey } : {}),
      ...(snapshot.id ? { connectionId: snapshot.id } : {}) }, signal);
    const model = catalog.models.find(model => model.id === snapshot.modelId);
    if (!model) throw new OpenRouterError('OPENROUTER_MODEL_UNAVAILABLE');
    if (previous && this.get(previous.id).revision !== previous.revision) fail('CONNECTION_CONFLICT');
    return this.write({ ...(snapshot.id ? { id: snapshot.id } : {}), displayName: snapshot.displayName ?? previous?.displayName ?? 'OpenRouter',
      ...(snapshot.apiKey !== undefined ? { apiKey: snapshot.apiKey } : {}), profile: { preset: 'openrouter', protocol: 'openai-completions', baseUrl: OPENROUTER_BASE_URL,
        modelId: model.id, contextWindow: model.contextWindow, maxOutputTokens: model.maxOutputTokens, pricing: model.pricing, imageInput: model.imageInput } }, signal);
  }

  async reconcileOpenRouter(id: string, revision: number, generationId: string, signal?: AbortSignal) {
    const before = this.get(id);
    if (before.revision !== revision || before.profile.preset !== 'openrouter') fail('CONNECTION_CONFLICT');
    const resolved = await this.getResolved(id);
    if (resolved.connection.revision !== revision) fail('CONNECTION_CONFLICT');
    const observation = await this.#openrouter.generation(resolved.apiKey, generationId, signal);
    // This result belongs to the credential revision verified before I/O. A
    // subsequent local edit/disconnect cannot invalidate a complete receipt.
    return observation;
  }

  /** Trusted host recovery only. The host derives the missing ID and a fresh
   * target revision from retained task/billing history; ordinary upsert cannot
   * create caller-selected IDs. No provider request is made here. */
  async restoreMissingFrom(sourceId: string, targetId: string, expectedSourceVersion: number,
    targetVersion: number, beforeCommit?: () => void): Promise<PublicConnection> {
    this.assertOpen();
    if (!validId(sourceId) || !validId(targetId) || sourceId === targetId
      || !Number.isSafeInteger(expectedSourceVersion) || expectedSourceVersion < 1
      || !Number.isSafeInteger(targetVersion) || targetVersion <= expectedSourceVersion
      || beforeCommit !== undefined && typeof beforeCommit !== 'function') fail('INVALID_CONNECTION');
    const source = this.row(sourceId), snapshot = JSON.stringify(source), record = this.publicRecord(source);
    const check = () => {
      this.assertOpen();
      const current = this.#db.prepare('SELECT * FROM connections WHERE id=?').get(sourceId);
      if (!current || JSON.stringify(current) !== snapshot || record.revision !== expectedSourceVersion
        || this.#db.prepare('SELECT 1 FROM connections WHERE id=?').get(targetId)) fail('CONNECTION_CONFLICT');
    };
    check();
    const resolved = await this.getResolved(sourceId); check();
    let encrypted: string;
    try { encrypted = await this.#vault.protect(resolved.apiKey, this.scope(targetId)); }
    catch (error) { return this.secretFailure(error); }
    if (typeof encrypted !== 'string' || !encrypted || encrypted.length > 524_288 || encrypted === resolved.apiKey) fail('CONNECTION_SECRET_FAILED');
    this.assertOpen(); this.#db.exec('BEGIN IMMEDIATE');
    try {
      check(); const asserted: unknown = beforeCommit?.();
      if (asserted !== undefined) fail('INVALID_CONNECTION'); // A host check must finish synchronously.
      check();
      const profile = validateApiConnectionProfile({ ...record.profile, id: targetId }), now = Date.now();
      this.#db.prepare('INSERT INTO connections(id,display_name,profile,encrypted_secret,revision,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
        .run(targetId, record.displayName, JSON.stringify(profile), encrypted, targetVersion, now, now);
      const result = this.get(targetId); this.#db.exec('COMMIT'); return result;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK'); throw error;
    }
  }

  private async write(input: UpsertConnection, signal?: AbortSignal): Promise<PublicConnection> {
    this.assertOpen();
    if (signal?.aborted) throw new OpenRouterError('OPENROUTER_CANCELLED');
    if (!object(input) || Object.keys(input).some(key => !['id', 'displayName', 'profile', 'apiKey'].includes(key)) ||
      typeof input.displayName !== 'string' || !input.displayName.trim() || input.displayName.length > 100 || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(input.displayName) ||
      !object(input.profile) || Object.hasOwn(input.profile, 'id') || (input.id !== undefined && !validId(input.id)) ||
      (input.apiKey !== undefined && !validKey(input.apiKey))) fail('INVALID_CONNECTION');
    // Snapshot caller-owned objects before awaiting the encryption process.
    const id = input.id ?? randomUUID();
    const displayName = input.displayName.trim();
    const apiKey = input.apiKey;
    let profile: ApiConnectionProfile;
    try { profile = validateApiConnectionProfile({ ...input.profile, id } as ApiConnectionProfile); }
    catch { return fail('INVALID_CONNECTION'); }
    const previous = input.id === undefined ? undefined : this.row(id);
    if (!previous && apiKey === undefined) fail('INVALID_CONNECTION');
    let encrypted: string;
    if (apiKey !== undefined) {
      try { encrypted = await this.#vault.protect(apiKey, this.scope(id)); }
      catch (error) { return this.secretFailure(error); }
      if (typeof encrypted !== 'string' || !encrypted || encrypted.length > 524_288 || encrypted === apiKey) fail('CONNECTION_SECRET_FAILED');
    } else encrypted = String(previous!.encrypted_secret);
    this.assertOpen();
    if (signal?.aborted) throw new OpenRouterError('OPENROUTER_CANCELLED');
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.#db.prepare('SELECT revision FROM connections WHERE id=?').get(id);
      if ((previous && (!current || current.revision !== previous.revision)) || (!previous && current)) fail('CONNECTION_CONFLICT');
      const timestamp = Date.now();
      if (previous) {
        this.#db.prepare('UPDATE connections SET display_name=?,profile=?,encrypted_secret=?,revision=revision+1,updated_at=? WHERE id=?')
          .run(displayName, JSON.stringify(profile), encrypted, timestamp, id);
      } else {
        this.#db.prepare('INSERT INTO connections(id,display_name,profile,encrypted_secret,revision,created_at,updated_at) VALUES (?,?,?,?,1,?,?)')
          .run(id, displayName, JSON.stringify(profile), encrypted, timestamp, timestamp);
      }
      const record = this.get(id);
      this.#db.exec('COMMIT');
      return record;
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK');
      throw error;
    }
  }

  delete(id: string): boolean {
    this.assertOpen();
    if (!validId(id)) fail('INVALID_CONNECTION');
    return this.#db.prepare('DELETE FROM connections WHERE id=?').run(id).changes > 0;
  }

  /** Server-only capability. Never serialize this result in an HTTP/API response. */
  async getResolved(id: string): Promise<ResolvedConnection> {
    const row = this.row(id);
    const connection = this.publicRecord(row);
    let apiKey: string;
    try { apiKey = await this.#vault.unprotect(String(row.encrypted_secret), this.scope(id)); }
    catch (error) { return this.secretFailure(error); }
    if (!validKey(apiKey)) fail('CONNECTION_SECRET_FAILED');
    const current = this.row(id);
    if (current.revision !== row.revision) fail('CONNECTION_CONFLICT');
    return { connection, profile: structuredClone(connection.profile), apiKey };
  }

  close(): void { if (this.#db.isOpen) this.#db.close(); }
  private assertOpen(): void { if (!this.#db.isOpen) fail('CONNECTION_STORE_CLOSED'); }
  private scope(id: string): string { return `connection:${id}`; }
  private secretFailure(error: unknown): never {
    if (error instanceof SecretVaultError && error.code === 'VAULT_UNSUPPORTED') fail('VAULT_UNSUPPORTED');
    return fail('CONNECTION_SECRET_FAILED');
  }
  private row(id: string): Row {
    this.assertOpen();
    if (!validId(id)) fail('INVALID_CONNECTION');
    const row = this.#db.prepare('SELECT * FROM connections WHERE id=?').get(id);
    if (!row) return fail('CONNECTION_NOT_FOUND');
    return row;
  }
  private publicRecord(row: Row): PublicConnection {
    try {
      const id = String(row.id);
      const profile = validateApiConnectionProfile(JSON.parse(String(row.profile)) as ApiConnectionProfile);
      if (profile.id !== id) fail('CONNECTION_DATA_INVALID');
      return { id, displayName: String(row.display_name), profile, hasCredential: true,
        revision: Number(row.revision), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
    } catch { return fail('CONNECTION_DATA_INVALID'); }
  }
}
