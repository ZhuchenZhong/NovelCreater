import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DomainError } from '../core/domain.js';

export interface CopilotConnectionProfile { id: string; accountId: string; modelId: string }
export interface PublicCopilotConnection {
  kind: 'copilot'; id: string; displayName: string; profile: CopilotConnectionProfile;
  createdAt: number; updatedAt: number;
}
export interface CopilotConnectionInput { id?: string; displayName: string; accountId: string; modelId: string }
export const COPILOT_CONSENT_VERSION = 'copilot-subscription-experimental-v1';
const APPLICATION_ID = 0x4e434350; // NCCP; preferences, never the protected credential database.
function fail(): never { throw new DomainError('INVALID_CONNECTION', 'Invalid Copilot connection.'); }
export const isCopilotConnection = (id: string): boolean => /^copilot-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id);
export const isCopilotAccount = (id: unknown): id is string => typeof id === 'string' && /^copilot-[0-9a-f]{32}$/u.test(id);
export const copilotPublicText = (value: unknown, limit: number): value is string => typeof value === 'string' && !!value.trim() && value.length <= limit && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);

/** Account/model preferences and explicit subscription consent; contains no token columns. */
export class CopilotConnectionStore {
  readonly #db: DatabaseSync;
  constructor(filename: string) {
    if (filename !== ':memory:') mkdirSync(dirname(resolve(filename)), { recursive: true });
    this.#db = new DatabaseSync(filename, { timeout: 5000, defensive: true });
    try {
      this.#db.exec('PRAGMA synchronous=FULL; PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE;');
      const version = Number(this.#db.prepare('PRAGMA user_version').get()?.user_version);
      const application = Number(this.#db.prepare('PRAGMA application_id').get()?.application_id);
      const tables = this.#db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all();
      if (!(version === 0 && application === 0 && tables.length === 0) && !(version === 1 && application === APPLICATION_ID &&
          tables.length === 2 && tables.every(row => ['copilot_connections', 'copilot_consent'].includes(String(row.name))))) fail();
      this.#db.exec(`CREATE TABLE IF NOT EXISTS copilot_connections (
        id TEXT PRIMARY KEY, display_name TEXT NOT NULL, account_id TEXT NOT NULL,
        model_id TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS copilot_consent (account_id TEXT PRIMARY KEY, version TEXT NOT NULL, acknowledged_at INTEGER NOT NULL) STRICT;
      PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=1; COMMIT;`);
      this.#db.exec('PRAGMA journal_mode=WAL;');
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK'); this.#db.close();
      if (error instanceof DomainError) throw error; fail();
    }
  }
  #record(row: Record<string, unknown>): PublicCopilotConnection {
    return { kind: 'copilot', id: String(row.id), displayName: String(row.display_name),
      profile: { id: String(row.id), accountId: String(row.account_id), modelId: String(row.model_id) },
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
  }
  list(): PublicCopilotConnection[] { return this.#db.prepare('SELECT * FROM copilot_connections ORDER BY created_at,id').all().map(row => this.#record(row)); }
  get(id: string): PublicCopilotConnection {
    const row = this.#db.prepare('SELECT * FROM copilot_connections WHERE id=?').get(id);
    if (!row) throw new DomainError('CONNECTION_NOT_FOUND', 'Copilot connection missing.');
    return this.#record(row);
  }
  upsert(input: CopilotConnectionInput): PublicCopilotConnection {
    if (!input || Object.keys(input).some(key => !['id', 'displayName', 'accountId', 'modelId'].includes(key)) ||
        !copilotPublicText(input.displayName, 100) || !isCopilotAccount(input.accountId) || !copilotPublicText(input.modelId, 200) ||
        (input.id !== undefined && !isCopilotConnection(input.id))) fail();
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const existing = input.id === undefined ? undefined : this.get(input.id);
      // Account identity is fixed for the lifetime of a connection and its bound jobs.
      if (existing && existing.profile.accountId !== input.accountId) fail();
      const id = input.id ?? `copilot-${randomUUID()}`, now = Math.max(Date.now(), (existing?.updatedAt ?? 0) + 1);
      if (existing) this.#db.prepare('UPDATE copilot_connections SET display_name=?,model_id=?,updated_at=? WHERE id=?').run(input.displayName.trim(), input.modelId, now, id);
      else this.#db.prepare('INSERT INTO copilot_connections VALUES (?,?,?,?,?,?)').run(id, input.displayName.trim(), input.accountId, input.modelId, now, now);
      const result = this.get(id); this.#db.exec('COMMIT'); return result;
    } catch (error) { if (this.#db.isTransaction) this.#db.exec('ROLLBACK'); throw error; }
  }
  /** Host derives the missing ID and fresh local version from task history.
   * Copy preferences only; OAuth credentials and subscription consent stay separate. */
  restoreMissingFrom(sourceId: string, targetId: string, expectedSourceVersion: number,
    targetVersion: number, beforeCommit?: () => void): PublicCopilotConnection {
    if (!isCopilotConnection(sourceId) || !isCopilotConnection(targetId) || sourceId === targetId
      || !Number.isSafeInteger(expectedSourceVersion) || expectedSourceVersion < 1
      || !Number.isSafeInteger(targetVersion) || targetVersion <= expectedSourceVersion
      || beforeCommit !== undefined && typeof beforeCommit !== 'function') fail();
    const source = this.get(sourceId), snapshot = JSON.stringify(source);
    const check = () => {
      const current = this.#db.prepare('SELECT * FROM copilot_connections WHERE id=?').get(sourceId);
      if (!current || JSON.stringify(this.#record(current)) !== snapshot || source.updatedAt !== expectedSourceVersion
        || this.#db.prepare('SELECT 1 FROM copilot_connections WHERE id=?').get(targetId))
        throw new DomainError('CONNECTION_CONFLICT', 'Recovery connection changed.');
    };
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      check(); const asserted: unknown = beforeCommit?.(); if (asserted !== undefined) fail();
      check();
      this.#db.prepare('INSERT INTO copilot_connections(id,display_name,account_id,model_id,created_at,updated_at) VALUES (?,?,?,?,?,?)')
        .run(targetId, source.displayName, source.profile.accountId, source.profile.modelId, Date.now(), targetVersion);
      const result = this.get(targetId); this.#db.exec('COMMIT'); return result;
    } catch (error) { if (this.#db.isTransaction) this.#db.exec('ROLLBACK'); throw error; }
  }
  delete(id: string): boolean { return this.#db.prepare('DELETE FROM copilot_connections WHERE id=?').run(id).changes > 0; }
  needsConsent(accountId: string): boolean {
    return !this.#db.prepare('SELECT 1 FROM copilot_consent WHERE account_id=? AND version=?').get(accountId, COPILOT_CONSENT_VERSION);
  }
  acknowledge(accountId: string): void {
    if (!isCopilotAccount(accountId)) fail();
    this.#db.prepare('INSERT INTO copilot_consent VALUES (?,?,?) ON CONFLICT(account_id) DO UPDATE SET version=excluded.version,acknowledged_at=excluded.acknowledged_at')
      .run(accountId, COPILOT_CONSENT_VERSION, Date.now());
  }
  close(): void { if (this.#db.isOpen) this.#db.close(); }
}
