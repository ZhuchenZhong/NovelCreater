import { mkdirSync, openSync, closeSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { WindowsDpapiVault } from '../app/secret-vault.js';
import type { SecretVault } from '../app/secret-vault.js';
import { ChatGptOAuthError } from './chatgpt-types.js';
import type { ChatGptAuthState, ChatGptAuthStorage, ChatGptAuthTransaction } from './chatgpt-types.js';

export type ChatGptStorageErrorCode = 'STORAGE_INVALID_INPUT' | 'STORAGE_BUSY' |
  'STORAGE_FAILED' | 'STORAGE_FORMAT' | 'TRANSACTION_CLOSED';
export class ChatGptStorageError extends Error {
  constructor(public readonly code: ChatGptStorageErrorCode) {
    super(`Protected ChatGPT storage failed: ${code}`);
    this.name = 'ChatGptStorageError';
  }
}

export interface SqliteChatGptAuthStorageOptions {
  /** Production defaults to Windows DPAPI CurrentUser. No plaintext fallback. */
  vault?: SecretVault;
  /** Wait limit only; expiration never steals or deletes another process's lock. */
  lockTimeoutMs?: number;
}

const STATE_APPLICATION_ID = 0x4e434153; // NCAS
const LOCK_APPLICATION_ID = 0x4e43414c; // NCAL
const MAX_PLAIN_BYTES = 131_072;
const MAX_CIPHER_BYTES = 524_288;
const validText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max &&
  !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
function fail(code: ChatGptStorageErrorCode): never { throw new ChatGptStorageError(code); }
function safeError(error: unknown): ChatGptStorageError | ChatGptOAuthError {
  return error instanceof ChatGptStorageError || error instanceof ChatGptOAuthError ? error : new ChatGptStorageError('STORAGE_FAILED');
}

/** Validate before encryption and after decryption; corrupt state never reaches a caller. */
function validateState(value: unknown): asserts value is ChatGptAuthState {
  if (!isObject(value) || value.version !== 1 || !validText(value.hostId, 256) || !Array.isArray(value.registrations) ||
      value.registrations.length > 100 || Object.keys(value).some(key => !['version', 'hostId', 'registrations'].includes(key))) fail('STORAGE_FORMAT');
  const ids = new Set<string>();
  for (const r of value.registrations) {
    if (!isObject(r) || !validText(r.clientId, 256) || !/^[A-Za-z0-9_-]+$/u.test(r.clientId) || r.clientId === 'dynamic_agent_client' || ids.has(r.clientId) ||
        (r.subject !== null && !validText(r.subject, 1_024)) || (r.email !== null && !validText(r.email, 1_024)) ||
        (r.name !== null && !validText(r.name, 1_024)) || typeof r.refreshPending !== 'boolean' ||
        Object.keys(r).some(key => !['clientId', 'subject', 'email', 'name', 'credentials', 'refreshPending'].includes(key))) fail('STORAGE_FORMAT');
    ids.add(r.clientId);
    const c = r.credentials;
    if (c !== null && (!isObject(c) || !validText(c.idToken, 65_536) || !validText(c.nonce, 256) ||
        (c.accessToken !== null && !validText(c.accessToken, 65_536)) || (c.refreshToken !== null && !validText(c.refreshToken, 65_536)) ||
        !Number.isSafeInteger(c.expiresAt) || Number(c.expiresAt) < 0 || !Array.isArray(c.scopes) || c.scopes.length > 256 ||
        c.scopes.some(scope => !validText(scope, 256) || !/^[\x21\x23-\x5b\x5d-\x7e]+$/u.test(scope)) ||
        Object.keys(c).some(key => !['accessToken', 'refreshToken', 'idToken', 'nonce', 'expiresAt', 'scopes'].includes(key)))) fail('STORAGE_FORMAT');
  }
}

function cancelled(signal?: AbortSignal): void {
  if (signal?.aborted) throw new ChatGptOAuthError('CANCELLED');
}
function busy(error: unknown): boolean {
  // Node exposes SQLite's numeric extended code. Only SQLITE_BUSY/LOCKED are contention.
  return isObject(error) && typeof error.errcode === 'number' && [5, 6].includes(error.errcode & 0xff);
}
function canonicalFile(filename: string): string {
  mkdirSync(dirname(filename), { recursive: true, mode: 0o700 });
  const fd = openSync(filename, 'a', 0o600);
  closeSync(fd);
  const canonical = realpathSync.native(filename);
  const stat = statSync(canonical);
  // Hardlink aliases could derive different mutex filenames for one state DB.
  if (!stat.isFile() || stat.nlink !== 1) fail('STORAGE_INVALID_INPUT');
  return canonical;
}
function openDatabase(filename: string): DatabaseSync {
  const db = new DatabaseSync(filename, { timeout: 0, allowExtension: false, defensive: true });
  try {
    db.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
    if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'delete') fail('STORAGE_FORMAT');
    return db;
  } catch (error) { db.close(); throw error; }
}
function header(db: DatabaseSync, applicationId: number): 'new' | 'ready' {
  const appId = Number(db.prepare('PRAGMA application_id').get()?.application_id);
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'").all();
  if (appId === 0 && version === 0 && tables.length === 0) return 'new';
  if (appId !== applicationId || version !== 1) fail('STORAGE_FORMAT');
  if (applicationId === LOCK_APPLICATION_ID && tables.length !== 0) fail('STORAGE_FORMAT');
  if (applicationId === STATE_APPLICATION_ID && (tables.length !== 1 || tables[0]?.name !== 'credential_state')) fail('STORAGE_FORMAT');
  return 'ready';
}

/**
 * Protected local state and process-lifetime mutual exclusion use TWO SQLite files.
 * Holding a transaction in the state DB would prevent the refresh-pending marker
 * from being committed before HTTP. A separate lock DB keeps that marker durable
 * while SQLite's OS lock serializes the entire asynchronous operation.
 *
 * The directory must be on a local filesystem. Never delete/replace either file
 * while a process is using it; do not copy this pair between active processes.
 * No novel/application database connection is accepted or held by this class.
 */
export class SqliteChatGptAuthStorage implements ChatGptAuthStorage {
  readonly #filename: string;
  readonly #vault: SecretVault;
  readonly #lockTimeout: number;

  constructor(filename: string, options: SqliteChatGptAuthStorageOptions = {}) {
    if (!validText(filename, 8_192) || !isAbsolute(filename) || /^[\\/]{2}/u.test(filename) ||
        Object.keys(options).some(key => !['vault', 'lockTimeoutMs'].includes(key))) fail('STORAGE_INVALID_INPUT');
    const timeout = options.lockTimeoutMs ?? 30_000;
    if (!Number.isInteger(timeout) || timeout < 1 || timeout > 120_000 ||
        (options.vault !== undefined && (typeof options.vault.protect !== 'function' || typeof options.vault.unprotect !== 'function'))) fail('STORAGE_INVALID_INPUT');
    this.#filename = resolve(filename);
    this.#vault = options.vault ?? new WindowsDpapiVault();
    this.#lockTimeout = timeout;
  }

  async runExclusive<T>(operation: (transaction: ChatGptAuthTransaction) => Promise<T>): Promise<T> {
    if (typeof operation !== 'function') fail('STORAGE_INVALID_INPUT');
    let lock: DatabaseSync | undefined;
    let state: DatabaseSync | undefined;
    let active = true;
    let tail: Promise<unknown> = Promise.resolve();
    try {
      const filename = canonicalFile(this.#filename);
      const lockFilename = canonicalFile(`${filename}.lock.sqlite`);
      lock = await this.#openLock(lockFilename);
      state = openDatabase(filename);
      this.#initializeState(state);
      const database = state;
      const scope = `chatgpt-auth-state:v1:${createHash('sha256').update(process.platform === 'win32' ? filename.toLowerCase() : filename).digest('hex')}`;
      const guard = () => { if (!active) fail('TRANSACTION_CLOSED'); };
      const enqueue = <R>(task: () => Promise<R>): Promise<R> => {
        const result = tail.then(async () => {
          try { guard(); return await task(); } catch (error) { throw safeError(error); }
        });
        // Always attach a rejection handler, including to unawaited operations.
        tail = result.then(() => undefined, () => undefined);
        return result;
      };
      const transaction: ChatGptAuthTransaction = Object.freeze({
        read: () => enqueue(async () => {
          const row = database.prepare('SELECT ciphertext FROM credential_state WHERE singleton=1').get();
          if (!row) return undefined;
          if (!validText(row.ciphertext, MAX_CIPHER_BYTES)) fail('STORAGE_FORMAT');
          const plaintext = await this.#vault.unprotect(row.ciphertext, scope);
          guard();
          if (Buffer.byteLength(plaintext, 'utf8') > MAX_PLAIN_BYTES) fail('STORAGE_FORMAT');
          const parsed: unknown = JSON.parse(plaintext);
          validateState(parsed);
          return parsed; // A new JSON object for every read, never an internal mutable cache.
        }),
        write: (value: ChatGptAuthState, signal?: AbortSignal) => {
          let plaintext: string;
          try {
            guard(); cancelled(signal); validateState(value);
            plaintext = JSON.stringify(value); // Snapshot before the first await/caller mutation.
            if (Buffer.byteLength(plaintext, 'utf8') > MAX_PLAIN_BYTES) fail('STORAGE_FORMAT');
          } catch (error) {
            const rejected = Promise.reject(safeError(error)); void rejected.catch(() => {}); return rejected;
          }
          return enqueue(async () => {
            cancelled(signal);
            const ciphertext = await this.#vault.protect(plaintext, scope);
            guard();
            if (!validText(ciphertext, MAX_CIPHER_BYTES)) fail('STORAGE_FORMAT');
            // Cancellation guard immediately precedes the synchronous atomic commit.
            // There is no await or user callback between this guard and COMMIT.
            cancelled(signal);
            database.exec('BEGIN IMMEDIATE');
            try {
              database.prepare('INSERT INTO credential_state(singleton,ciphertext) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET ciphertext=excluded.ciphertext').run(ciphertext);
              database.exec('COMMIT');
            } catch (error) {
              if (database.isTransaction) database.exec('ROLLBACK');
              throw error;
            }
          });
        },
      });
      return await operation(transaction);
    } catch (error) {
      throw safeError(error);
    } finally {
      // Revoke escaped operations before waiting for in-flight crypto. They cannot
      // write after the caller has completed or the mutex has been released.
      active = false;
      await tail;
      try {
        try { if (state?.isOpen) state.close(); }
        finally {
          if (lock?.isOpen) {
            try { if (lock.isTransaction) lock.exec('ROLLBACK'); }
            finally { lock.close(); }
          }
        }
      } catch (error) { throw safeError(error); }
    }
  }

  async #openLock(filename: string): Promise<DatabaseSync> {
    const end = performance.now() + this.#lockTimeout;
    for (;;) {
      let lock: DatabaseSync | undefined;
      try {
        // Even the first journal/schema PRAGMA may briefly meet another
        // initializer's EXCLUSIVE commit lock. Include opening in the same wait
        // budget, rather than mistaking transient contention for corruption.
        lock = openDatabase(filename);
        await this.#acquire(lock, end);
        return lock;
      } catch (error) {
        if (lock?.isOpen) {
          try { if (lock.isTransaction) lock.exec('ROLLBACK'); }
          finally { lock.close(); }
        }
        if (!busy(error)) throw error;
        await this.#waitForLock(end);
      }
    }
  }

  async #waitForLock(end: number): Promise<void> {
    const remaining = end - performance.now();
    if (remaining <= 0) fail('STORAGE_BUSY');
    await new Promise(resolveWait => setTimeout(resolveWait, Math.min(25, remaining)));
  }

  async #acquire(lock: DatabaseSync, end: number): Promise<void> {
    for (;;) {
      try {
        lock.exec('BEGIN IMMEDIATE');
        if (header(lock, LOCK_APPLICATION_ID) === 'new') {
          lock.exec(`PRAGMA application_id=${LOCK_APPLICATION_ID}; PRAGMA user_version=1; COMMIT;`);
          // Initialization released the lock, so acquire it again before exposing
          // the credential transaction. Another process may fairly win this race.
          continue;
        }
        return;
      } catch (error) {
        if (lock.isTransaction) lock.exec('ROLLBACK');
        if (!busy(error)) throw error;
        await this.#waitForLock(end);
      }
    }
  }

  #initializeState(state: DatabaseSync): void {
    state.exec('BEGIN IMMEDIATE');
    try {
      if (header(state, STATE_APPLICATION_ID) === 'new') {
        state.exec(`
          CREATE TABLE credential_state(singleton INTEGER PRIMARY KEY CHECK(singleton=1), ciphertext TEXT NOT NULL) STRICT;
          PRAGMA application_id=${STATE_APPLICATION_ID}; PRAGMA user_version=1;
        `);
      }
      state.exec('COMMIT');
    } catch (error) {
      if (state.isTransaction) state.exec('ROLLBACK');
      throw error;
    }
  }
}
