import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DomainError } from '../core/domain.js';

export interface ChatGptConnectionProfile { id: string; registrationId: string; modelId: string; imageInput?: boolean }
export interface PublicChatGptConnection {
  kind: 'chatgpt'; id: string; displayName: string; profile: ChatGptConnectionProfile;
  createdAt: number; updatedAt: number;
}
const fail = (): never => { throw new DomainError('INVALID_CONNECTION', 'Invalid ChatGPT connection.'); };
const validText = (value: unknown, limit: number): value is string => typeof value === 'string' && !!value.trim() && value.length <= limit && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
export const isChatGptConnection = (id: string): boolean => /^chatgpt-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(id);
/** Non-secret account/model preferences. Tokens remain in the independent encrypted OAuth store. */
export class ChatGptConnectionStore {
  readonly #db: DatabaseSync;
  constructor(filename: string) {
    if (filename !== ':memory:') mkdirSync(dirname(resolve(filename)), { recursive: true });
    this.#db = new DatabaseSync(filename, { timeout: 5000 });
    try {
      this.#db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
      if (Number(this.#db.prepare('PRAGMA user_version').get()?.user_version) > 2) fail();
      this.#db.exec(`CREATE TABLE IF NOT EXISTS chatgpt_connections (
        id TEXT PRIMARY KEY, display_name TEXT NOT NULL, registration_id TEXT NOT NULL,
        model_id TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS chatgpt_welcome (registration_id TEXT PRIMARY KEY, acknowledged_at INTEGER NOT NULL) STRICT;
      `);
      if (!this.#db.prepare('PRAGMA table_info(chatgpt_connections)').all().some(row => row.name === 'image_input'))
        this.#db.exec('ALTER TABLE chatgpt_connections ADD COLUMN image_input INTEGER CHECK(image_input IN (0,1));');
      this.#db.exec('PRAGMA user_version=2;');
    } catch (error) { this.#db.close(); throw error; }
  }
  list(): PublicChatGptConnection[] {
    return this.#db.prepare('SELECT * FROM chatgpt_connections ORDER BY created_at,id').all().map(row => ({
      kind: 'chatgpt', id: String(row.id), displayName: String(row.display_name),
      profile: { id: String(row.id), registrationId: String(row.registration_id), modelId: String(row.model_id), ...(row.image_input !== null ? { imageInput: row.image_input === 1 } : {}) },
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
    }));
  }
  get(id: string): PublicChatGptConnection {
    const result = this.list().find(connection => connection.id === id);
    if (!result) throw new DomainError('CONNECTION_NOT_FOUND', 'ChatGPT connection missing.');
    return result;
  }
  upsert(input: { id?: string; displayName: string; registrationId: string; modelId: string; imageInput?: boolean }): PublicChatGptConnection {
    if (!input || Object.keys(input).some(key => !['id', 'displayName', 'registrationId', 'modelId', 'imageInput'].includes(key)) ||
      input.imageInput !== undefined && typeof input.imageInput !== 'boolean' ||
      !validText(input.displayName, 100) || !validText(input.registrationId, 256) || !/^[A-Za-z0-9_-]+$/u.test(input.registrationId) ||
      !validText(input.modelId, 256) || (input.id !== undefined && !isChatGptConnection(input.id))) fail();
    const existing = input.id === undefined ? undefined : this.get(input.id);
    // An existing job's billing account cannot silently change during reconfiguration.
    if (existing && existing.profile.registrationId !== input.registrationId) fail();
    const id = input.id ?? `chatgpt-${randomUUID()}`, now = Math.max(Date.now(), (existing?.updatedAt ?? 0) + 1);
    const imageInput = input.imageInput === undefined ? null : Number(input.imageInput);
    if (existing) this.#db.prepare('UPDATE chatgpt_connections SET display_name=?,model_id=?,updated_at=?,image_input=? WHERE id=?').run(input.displayName.trim(), input.modelId, now, imageInput, id);
    else this.#db.prepare('INSERT INTO chatgpt_connections VALUES (?,?,?,?,?,?,?)').run(id, input.displayName.trim(), input.registrationId, input.modelId, now, now, imageInput);
    return this.get(id);
  }
  /** Host derives the missing ID and fresh local version from task history.
   * Copy preferences only; OAuth credentials and welcome consent stay separate. */
  restoreMissingFrom(sourceId: string, targetId: string, expectedSourceVersion: number,
    targetVersion: number, beforeCommit?: () => void): PublicChatGptConnection {
    if (!isChatGptConnection(sourceId) || !isChatGptConnection(targetId) || sourceId === targetId
      || !Number.isSafeInteger(expectedSourceVersion) || expectedSourceVersion < 1
      || !Number.isSafeInteger(targetVersion) || targetVersion <= expectedSourceVersion
      || beforeCommit !== undefined && typeof beforeCommit !== 'function') fail();
    const source = this.get(sourceId), snapshot = JSON.stringify(source);
    const check = () => {
      const current = this.list().find(value => value.id === sourceId);
      if (!current || JSON.stringify(current) !== snapshot || current.updatedAt !== expectedSourceVersion
        || this.#db.prepare('SELECT 1 FROM chatgpt_connections WHERE id=?').get(targetId))
        throw new DomainError('CONNECTION_CONFLICT', 'Recovery connection changed.');
    };
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      check(); const asserted: unknown = beforeCommit?.(); if (asserted !== undefined) fail();
      check();
      this.#db.prepare('INSERT INTO chatgpt_connections(id,display_name,registration_id,model_id,created_at,updated_at,image_input) VALUES (?,?,?,?,?,?,?)')
        .run(targetId, source.displayName, source.profile.registrationId, source.profile.modelId, Date.now(), targetVersion,
          source.profile.imageInput === undefined ? null : Number(source.profile.imageInput));
      const result = this.get(targetId); this.#db.exec('COMMIT'); return result;
    } catch (error) { if (this.#db.isTransaction) this.#db.exec('ROLLBACK'); throw error; }
  }
  delete(id: string): boolean { return this.#db.prepare('DELETE FROM chatgpt_connections WHERE id=?').run(id).changes > 0; }
  needsWelcome(registrationId: string): boolean { return !this.#db.prepare('SELECT 1 FROM chatgpt_welcome WHERE registration_id=?').get(registrationId); }
  acknowledgeWelcome(registrationId: string): void {
    this.#db.prepare('INSERT OR IGNORE INTO chatgpt_welcome VALUES (?,?)').run(registrationId, Date.now());
  }
  close(): void { if (this.#db.isOpen) this.#db.close(); }
}
