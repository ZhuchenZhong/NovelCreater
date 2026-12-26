import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { WindowsDpapiVault, type SecretVault } from './secret-vault.js';

export interface ExtensionSecrets { env?: Record<string, string>; headers?: Record<string, string> }
export class ExtensionSecretError extends Error {
  constructor(readonly code: 'EXTENSION_SECRET_INVALID' | 'EXTENSION_SECRET_MISSING' | 'EXTENSION_SECRET_FAILED' | 'EXTENSION_SECRET_CLOSED') { super(code); this.name = 'ExtensionSecretError'; }
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
export function validateExtensionSecrets(value: unknown): ExtensionSecrets {
  const invalid = (): never => { throw new ExtensionSecretError('EXTENSION_SECRET_INVALID'); };
  if (!object(value) || Object.keys(value).some(key => !['env', 'headers'].includes(key))) return invalid();
  const output: ExtensionSecrets = {};
  for (const kind of ['env', 'headers'] as const) {
    if (value[kind] === undefined) continue;
    const map = value[kind];
    if (!object(map) || Object.keys(map).length > 32) return invalid();
    const copy: Record<string, string> = Object.create(null);
    const seen = new Set<string>();
    for (const [key, entry] of Object.entries(map)) {
      if (!(kind === 'env' ? /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u : /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/u).test(key) ||
          typeof entry !== 'string' || entry.length > 16_384 || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(entry) || seen.has(key.toLowerCase())) return invalid();
      if (kind === 'headers' && ['host', 'content-length', 'connection', 'transfer-encoding', 'content-type', 'accept', 'mcp-session-id', 'mcp-protocol-version'].includes(key.toLowerCase())) return invalid();
      seen.add(key.toLowerCase()); copy[key] = entry;
    }
    output[kind] = copy;
  }
  if (Buffer.byteLength(JSON.stringify(output), 'utf8') > 65_536) return invalid();
  return output;
}

/** Immutable credential records. Public/core configuration stores only the opaque reference. */
export class ExtensionSecretStore {
  readonly #db: DatabaseSync;
  readonly #vault: SecretVault;
  #closed = false;
  constructor(filename: string, options: { vault?: SecretVault } = {}) {
    this.#vault = options.vault ?? new WindowsDpapiVault();
    if (filename !== ':memory:') mkdirSync(dirname(resolve(filename)), { recursive: true });
    this.#db = new DatabaseSync(filename, { timeout: 5000 });
    try {
      this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      if (Number(this.#db.prepare('PRAGMA user_version').get()?.user_version) > 1) throw new ExtensionSecretError('EXTENSION_SECRET_FAILED');
      this.#db.exec('CREATE TABLE IF NOT EXISTS extension_secrets (id TEXT PRIMARY KEY, cipher TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT; PRAGMA user_version=1;');
    } catch (error) { this.#db.close(); throw error; }
  }
  #assertOpen(): void { if (this.#closed) throw new ExtensionSecretError('EXTENSION_SECRET_CLOSED'); }
  async put(value: ExtensionSecrets): Promise<string> {
    this.#assertOpen();
    const text = JSON.stringify(validateExtensionSecrets(value)), id = randomUUID();
    let cipher: string;
    try { cipher = await this.#vault.protect(text, `novelcreater:mcp:${id}`); }
    catch { throw new ExtensionSecretError('EXTENSION_SECRET_FAILED'); }
    this.#assertOpen();
    if (typeof cipher !== 'string' || !cipher || cipher === text || cipher.length > 524_288) throw new ExtensionSecretError('EXTENSION_SECRET_FAILED');
    this.#db.prepare('INSERT INTO extension_secrets VALUES (?,?,?)').run(id, cipher, Date.now());
    return id;
  }
  async get(id: string): Promise<ExtensionSecrets> {
    this.#assertOpen();
    if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/u.test(id)) throw new ExtensionSecretError('EXTENSION_SECRET_MISSING');
    const row = this.#db.prepare('SELECT cipher FROM extension_secrets WHERE id=?').get(id);
    if (!row) throw new ExtensionSecretError('EXTENSION_SECRET_MISSING');
    try {
      const text = await this.#vault.unprotect(String(row.cipher), `novelcreater:mcp:${id}`);
      this.#assertOpen(); return validateExtensionSecrets(JSON.parse(text));
    } catch (error) { if (error instanceof ExtensionSecretError) throw error; throw new ExtensionSecretError('EXTENSION_SECRET_FAILED'); }
  }
  close(): void { if (!this.#closed) { this.#closed = true; this.#db.close(); } }
}
