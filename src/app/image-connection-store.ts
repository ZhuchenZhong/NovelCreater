import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { ImageProviderClient, validateImageEndpoint } from '../agent/image-provider.js';
import type { ImageEndpointCapabilities, ImageProtocol, ImageModelCatalog, ImageEndpointCatalog } from '../agent/image-provider.js';
import { OPENROUTER_BASE_URL } from '../agent/openrouter.js';
import { SecretVaultError, WindowsDpapiVault } from './secret-vault.js';
import type { SecretVault } from './secret-vault.js';

export interface ImageConnectionProfile {
  version: 'image-connection-v1'; protocol: ImageProtocol; baseUrl: string; modelId: string;
  /** Saved provider evidence or explicit custom declaration, never inferred from a text model. */
  endpoint: ImageEndpointCapabilities;
}
export interface PublicImageConnection {
  id: string; displayName: string; profile: ImageConnectionProfile; hasCredential: true;
  revision: number; createdAt: number; updatedAt: number;
}
export interface CustomImageConnectionInput {
  id?: string; displayName: string; baseUrl: string; modelId: string; apiKey?: string;
  capabilities: Pick<ImageEndpointCapabilities, 'operations' | 'parameters' | 'supportsStreaming'>;
}
export interface OpenRouterImageConnectionInput {
  id?: string; displayName?: string; modelId: string; providerTag: string; apiKey?: string;
}
export type ImageConnectionErrorCode = 'INVALID_IMAGE_CONNECTION' | 'IMAGE_CONNECTION_NOT_FOUND' |
  'IMAGE_CONNECTION_CONFLICT' | 'IMAGE_CONNECTION_CLOSED' | 'IMAGE_CONNECTION_SCHEMA_TOO_NEW' |
  'IMAGE_CONNECTION_DATA_INVALID' | 'IMAGE_CONNECTION_SECRET_FAILED' | 'IMAGE_CONNECTION_CANCELLED' |
  'IMAGE_CONNECTION_ENDPOINT_UNAVAILABLE' | 'VAULT_UNSUPPORTED';
export class ImageConnectionError extends Error {
  constructor(readonly code: ImageConnectionErrorCode) { super(code); this.name = 'ImageConnectionError'; }
}
function fail(code: ImageConnectionErrorCode): never { throw new ImageConnectionError(code); }
type Row = Record<string, string | number | bigint | Uint8Array | null>;
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
  && [Object.prototype, null].includes(Object.getPrototypeOf(v));
function keys(v: unknown, required: string[], optional: string[] = []): asserts v is Record<string, unknown> {
  if (!object(v) || required.some(k => !Object.hasOwn(v, k)) || Object.keys(v).some(k => !required.includes(k) && !optional.includes(k))) fail('INVALID_IMAGE_CONNECTION');
}
const text = (v: unknown, max = 200): v is string => typeof v === 'string' && !!v.trim() && v.length <= max && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(v);
const validId = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(v);
const key = (v: unknown): v is string => text(v, 16_384) && !/\s/u.test(v);
const integer = (v: unknown, min = 0): v is number => Number.isSafeInteger(v) && Number(v) >= min;
function baseUrl(v: unknown): string {
  if (typeof v !== 'string' || v.length > 2000 || /[\s\\?#\ud800-\udfff]/u.test(v)) fail('INVALID_IMAGE_CONNECTION');
  let url: URL; try { url = new URL(v); } catch { return fail('INVALID_IMAGE_CONNECTION'); }
  const local = url.hostname === 'localhost' || url.hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/u.test(url.hostname);
  if (url.username || url.password || url.search || url.hash || !url.hostname || url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) fail('INVALID_IMAGE_CONNECTION');
  return url.href.replace(/\/+$/u, '');
}
export function validateImageConnectionProfile(raw: unknown): ImageConnectionProfile {
  keys(raw, ['version', 'protocol', 'baseUrl', 'modelId', 'endpoint']);
  if (raw.version !== 'image-connection-v1' || !['openrouter-images', 'openai-images'].includes(String(raw.protocol)) || !text(raw.modelId)) fail('INVALID_IMAGE_CONNECTION');
  const url = baseUrl(raw.baseUrl);
  let endpoint: ImageEndpointCapabilities;
  try { endpoint = validateImageEndpoint(raw.endpoint); } catch { return fail('INVALID_IMAGE_CONNECTION'); }
  if (endpoint.protocol !== raw.protocol || endpoint.modelId !== raw.modelId || raw.protocol === 'openrouter-images' && url !== OPENROUTER_BASE_URL) fail('INVALID_IMAGE_CONNECTION');
  return { version: 'image-connection-v1', protocol: raw.protocol as ImageProtocol, baseUrl: url, modelId: raw.modelId, endpoint: structuredClone(endpoint) };
}

/** Host settings, separate from writing connections and portable novel content.
 * Merely storing a connection grants neither a generation request nor a budget. */
export class ImageConnectionStore {
  readonly #db: DatabaseSync;
  readonly #vault: SecretVault;
  readonly #client: Pick<ImageProviderClient, 'models' | 'endpoints'>;
  constructor(filename: string, options: { vault?: SecretVault; client?: Pick<ImageProviderClient, 'models' | 'endpoints'> } = {}) {
    this.#vault = options.vault ?? new WindowsDpapiVault(); this.#client = options.client ?? new ImageProviderClient();
    if (filename !== ':memory:') mkdirSync(dirname(resolve(filename)), { recursive: true });
    this.#db = new DatabaseSync(filename, { timeout: 5000, allowExtension: false });
    try {
      const version = Number(this.#db.prepare('PRAGMA user_version').get()!.user_version);
      if (version > 1) fail('IMAGE_CONNECTION_SCHEMA_TOO_NEW');
      const id = Number(this.#db.prepare('PRAGMA application_id').get()!.application_id);
      const tables = this.#db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
      if (version === 0 ? id !== 0 || tables.length > 0 : id !== 0x4e43494d || tables.length !== 1 || tables[0]!.name !== 'image_connections') fail('IMAGE_CONNECTION_DATA_INVALID');
      this.#db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS image_connections (
          id TEXT PRIMARY KEY, display_name TEXT NOT NULL, profile TEXT NOT NULL,
          encrypted_secret TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision>0),
          created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        ) STRICT; PRAGMA user_version=1; PRAGMA application_id=1313032525;`);
    } catch (error) { this.#db.close(); throw error; }
  }
  list(): PublicImageConnection[] {
    this.open(); return this.#db.prepare('SELECT id,display_name,profile,revision,created_at,updated_at FROM image_connections ORDER BY created_at,id').all().map(row => this.public(row));
  }
  get(id: string): PublicImageConnection { return this.public(this.row(id)); }
  async upsertCustom(input: CustomImageConnectionInput, signal?: AbortSignal): Promise<PublicImageConnection> {
    this.open(); this.cancel(signal); keys(input, ['displayName', 'baseUrl', 'modelId', 'capabilities'], ['id', 'apiKey']);
    keys(input.capabilities, ['operations', 'parameters', 'supportsStreaming']);
    this.common(input); if (!text(input.modelId) || !text(input.displayName, 100)) fail('INVALID_IMAGE_CONNECTION');
    const frozen = structuredClone(input), previous = frozen.id ? this.get(frozen.id) : undefined;
    const profile = validateImageConnectionProfile({ version: 'image-connection-v1', protocol: 'openai-images', baseUrl: frozen.baseUrl, modelId: frozen.modelId,
      endpoint: { version: 'image-endpoint-v1', protocol: 'openai-images', source: 'custom-declared', modelId: frozen.modelId,
        fetchedAt: Date.now(), providerTag: null, providerName: '自定义图片 API', pricing: [], ...frozen.capabilities } });
    // Reusing an old secret at a changed origin/path/provider needs explicit input.
    if (frozen.apiKey === undefined && (!previous || previous.profile.protocol !== profile.protocol || previous.profile.baseUrl !== profile.baseUrl)) fail('INVALID_IMAGE_CONNECTION');
    return this.write(frozen.id ?? randomUUID(), frozen.displayName.trim(), profile, frozen.apiKey, previous, signal);
  }
  async models(input: { apiKey?: string; connectionId?: string }, signal?: AbortSignal): Promise<ImageModelCatalog> {
    return this.catalog(input, secret => this.#client.models(secret, signal), signal);
  }
  async endpoints(input: { apiKey?: string; connectionId?: string; modelId: string }, signal?: AbortSignal): Promise<ImageEndpointCatalog> {
    keys(input, ['modelId'], ['apiKey', 'connectionId']); if (!text(input.modelId)) fail('INVALID_IMAGE_CONNECTION');
    const modelId = input.modelId;
    return this.catalog({ ...(input.apiKey !== undefined ? { apiKey: input.apiKey } : {}), ...(input.connectionId !== undefined ? { connectionId: input.connectionId } : {}) },
      secret => this.#client.endpoints(secret, modelId, signal), signal);
  }
  async upsertOpenRouter(input: OpenRouterImageConnectionInput, signal?: AbortSignal): Promise<PublicImageConnection> {
    this.open(); this.cancel(signal); keys(input, ['modelId', 'providerTag'], ['id', 'apiKey', 'displayName']); this.common(input);
    if (!text(input.modelId) || !text(input.providerTag)) fail('INVALID_IMAGE_CONNECTION');
    const frozen = structuredClone(input), previous = frozen.id ? this.get(frozen.id) : undefined;
    if (frozen.apiKey === undefined && previous?.profile.protocol !== 'openrouter-images') fail('INVALID_IMAGE_CONNECTION');
    const catalog = await this.endpoints({ modelId: frozen.modelId, ...(frozen.id ? { connectionId: frozen.id } : {}), ...(frozen.apiKey !== undefined ? { apiKey: frozen.apiKey } : {}) }, signal);
    if (catalog.source !== 'openrouter-image-endpoints' || catalog.modelId !== frozen.modelId) fail('IMAGE_CONNECTION_ENDPOINT_UNAVAILABLE');
    const matching = catalog.endpoints.filter(value => value.providerTag === frozen.providerTag);
    if (matching.length !== 1) fail('IMAGE_CONNECTION_ENDPOINT_UNAVAILABLE');
    const profile = validateImageConnectionProfile({ version: 'image-connection-v1', protocol: 'openrouter-images', baseUrl: OPENROUTER_BASE_URL, modelId: frozen.modelId, endpoint: matching[0] });
    this.cancel(signal);
    return this.write(frozen.id ?? randomUUID(), frozen.displayName?.trim() ?? previous?.displayName ?? 'OpenRouter 绘图', profile, frozen.apiKey, previous, signal);
  }
  /** The returned closure does not read ciphertext or decrypt until invoked
   * after the image host has durably reserved the request and output space. */
  credentialReader(id: string, revision: number): () => Promise<string> {
    if (!validId(id) || !integer(revision, 1)) fail('INVALID_IMAGE_CONNECTION');
    return async () => (await this.getResolved(id, revision)).apiKey;
  }
  async getResolved(id: string, expectedRevision: number): Promise<{ connection: PublicImageConnection; apiKey: string }> {
    if (!integer(expectedRevision, 1)) fail('INVALID_IMAGE_CONNECTION');
    const row = this.row(id), connection = this.public(row);
    if (connection.revision !== expectedRevision) fail('IMAGE_CONNECTION_CONFLICT');
    let apiKey: string;
    try { apiKey = await this.#vault.unprotect(String(row.encrypted_secret), `image-connection:${id}`); }
    catch (error) { return this.secretFailure(error); }
    if (!key(apiKey)) fail('IMAGE_CONNECTION_SECRET_FAILED');
    if (this.get(id).revision !== expectedRevision) fail('IMAGE_CONNECTION_CONFLICT');
    return { connection, apiKey };
  }
  delete(id: string): boolean { this.open(); if (!validId(id)) fail('INVALID_IMAGE_CONNECTION'); return this.#db.prepare('DELETE FROM image_connections WHERE id=?').run(id).changes > 0; }
  close(): void { if (this.#db.isOpen) this.#db.close(); }
  private common(input: { id?: string; displayName?: string; apiKey?: string }): void {
    if (input.id !== undefined && !validId(input.id) || input.displayName !== undefined && !text(input.displayName, 100) || input.apiKey !== undefined && !key(input.apiKey)) fail('INVALID_IMAGE_CONNECTION');
  }
  private async catalog<T>(input: { apiKey?: string; connectionId?: string }, read: (secret: string) => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.open(); this.cancel(signal); keys(input, [], ['apiKey', 'connectionId']);
    if (input.apiKey !== undefined && !key(input.apiKey) || input.connectionId !== undefined && !validId(input.connectionId)) fail('INVALID_IMAGE_CONNECTION');
    const previous = input.connectionId ? this.get(input.connectionId) : undefined;
    const secret = input.apiKey !== undefined ? input.apiKey : previous?.profile.protocol === 'openrouter-images'
      ? (await this.getResolved(previous.id, previous.revision)).apiKey : fail('INVALID_IMAGE_CONNECTION');
    this.cancel(signal); const result = await read(secret); this.cancel(signal);
    if (previous && this.get(previous.id).revision !== previous.revision) fail('IMAGE_CONNECTION_CONFLICT');
    return result;
  }
  private async write(id: string, name: string, profile: ImageConnectionProfile, apiKey: string | undefined, previous: PublicImageConnection | undefined, signal?: AbortSignal): Promise<PublicImageConnection> {
    if (!text(name, 100)) fail('INVALID_IMAGE_CONNECTION');
    let encrypted: string;
    if (apiKey !== undefined) {
      try { encrypted = await this.#vault.protect(apiKey, `image-connection:${id}`); } catch (error) { return this.secretFailure(error); }
      if (!encrypted || encrypted.length > 524_288 || encrypted === apiKey) fail('IMAGE_CONNECTION_SECRET_FAILED');
    } else {
      const row = this.row(id); if (!previous || row.revision !== previous.revision) fail('IMAGE_CONNECTION_CONFLICT');
      encrypted = String(row.encrypted_secret);
    }
    this.open(); this.cancel(signal); this.#db.exec('BEGIN IMMEDIATE');
    try {
      const current = this.#db.prepare('SELECT revision FROM image_connections WHERE id=?').get(id);
      if (previous ? !current || current.revision !== previous.revision : !!current) fail('IMAGE_CONNECTION_CONFLICT');
      const now = Date.now();
      if (previous) this.#db.prepare('UPDATE image_connections SET display_name=?,profile=?,encrypted_secret=?,revision=revision+1,updated_at=? WHERE id=?').run(name, JSON.stringify(profile), encrypted, now, id);
      else this.#db.prepare('INSERT INTO image_connections VALUES(?,?,?,?,1,?,?)').run(id, name, JSON.stringify(profile), encrypted, now, now);
      const result = this.get(id); this.#db.exec('COMMIT'); return result;
    } catch (error) { if (this.#db.isTransaction) this.#db.exec('ROLLBACK'); throw error; }
  }
  private row(id: string): Row { this.open(); if (!validId(id)) fail('INVALID_IMAGE_CONNECTION'); const row = this.#db.prepare('SELECT * FROM image_connections WHERE id=?').get(id); if (!row) fail('IMAGE_CONNECTION_NOT_FOUND'); return row; }
  private public(row: Row): PublicImageConnection {
    try {
      if (!validId(row.id) || !text(row.display_name, 100) || !integer(row.revision, 1) || !integer(row.created_at) || !integer(row.updated_at) || Number(row.updated_at) < Number(row.created_at)) fail('IMAGE_CONNECTION_DATA_INVALID');
      const profile = validateImageConnectionProfile(JSON.parse(String(row.profile)));
      return { id: row.id, displayName: row.display_name, profile, hasCredential: true, revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at };
    } catch { return fail('IMAGE_CONNECTION_DATA_INVALID'); }
  }
  private cancel(signal?: AbortSignal): void { if (signal?.aborted) fail('IMAGE_CONNECTION_CANCELLED'); }
  private open(): void { if (!this.#db.isOpen) fail('IMAGE_CONNECTION_CLOSED'); }
  private secretFailure(error: unknown): never { return fail(error instanceof SecretVaultError && error.code === 'VAULT_UNSUPPORTED' ? 'VAULT_UNSUPPORTED' : 'IMAGE_CONNECTION_SECRET_FAILED'); }
}
