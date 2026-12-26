import { randomUUID } from 'node:crypto';
import { CopilotOAuthError, copilotAccountId, copilotClientId, copilotText, copilotToken, validateCopilotAuthState } from './copilot-types.js';
import type { CopilotAccount, CopilotAuthState, CopilotAuthStorage, CopilotAuthTransaction, CopilotAuthorization,
  CopilotCredentials, CopilotDeviceAttempt, CopilotOAuthErrorCode, CopilotRegistration, CopilotTokenMetadata, CopilotAccessOptions } from './copilot-types.js';

const DEVICE = 'https://github.com/login/device/code';
const TOKEN = 'https://github.com/login/oauth/access_token';
const USER = 'https://api.github.com/user';
const VERIFY = 'https://github.com/login/device' as const;
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
function fail(code: CopilotOAuthErrorCode): never { throw new CopilotOAuthError(code); }
const check = (signal?: AbortSignal) => { if (signal?.aborted) fail(signal.reason instanceof CopilotOAuthError ? signal.reason.code : 'CANCELLED'); };
const positive = (v: unknown, max: number): v is number => Number.isSafeInteger(v) && Number(v) > 0 && Number(v) <= max;
const terminal = (a: CopilotDeviceAttempt) => !['pending', 'polling'].includes(a.status);
async function race<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let handler: (() => void) | undefined;
  try {
    if (signal.aborted) { void promise.catch(() => {}); check(signal); }
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      handler = () => reject(new CopilotOAuthError(signal.reason instanceof CopilotOAuthError ? signal.reason.code : 'CANCELLED'));
      signal.addEventListener('abort', handler, { once: true }); if (signal.aborted) handler();
    })]);
  } finally { if (handler) signal.removeEventListener('abort', handler); }
}
interface Attempt {
  public: CopilotDeviceAttempt; deviceCode: string; generation: number; expectedId?: string;
  stop: AbortController; running?: Promise<CopilotDeviceAttempt>;
}
export interface CopilotOAuthOptions {
  /** The user's own OAuth App with device flow enabled; no borrowed/default ID. */
  clientId?: string;
  storage: CopilotAuthStorage;
  requestOfflineAccess?: boolean;
  /** Trusted fixture injection only; never supplied by a browser or saved connection. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  timeoutMs?: number;
}

/** Independent GitHub public-client device flow. No ambient token or client secret. */
export class CopilotOAuthService implements CopilotAuthorization {
  readonly #clientId?: string; readonly #storage: CopilotAuthStorage; readonly #fetch: typeof fetch;
  readonly #now: () => number; readonly #timeout: number; readonly #offline: boolean;
  readonly #attempts = new Map<string, Attempt>(); readonly #shutdown = new AbortController();
  readonly #requests = new Map<string, Set<AbortController>>(); readonly #blocked = new Set<string>();
  #beginning = 0;
  constructor(options: CopilotOAuthOptions) {
    if (!options || typeof options.storage?.runExclusive !== 'function' ||
        (options.clientId !== undefined && !copilotClientId(options.clientId)) ||
        (options.requestOfflineAccess !== undefined && typeof options.requestOfflineAccess !== 'boolean') ||
        (options.fetch !== undefined && typeof options.fetch !== 'function') || (options.now !== undefined && typeof options.now !== 'function') ||
        (options.timeoutMs !== undefined && !positive(options.timeoutMs, 120_000))) fail('INVALID_INPUT');
    this.#clientId = options.clientId; this.#storage = options.storage; this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now; this.#timeout = options.timeoutMs ?? 15_000; this.#offline = options.requestOfflineAccess ?? true;
  }
  #configured(): string { if (!this.#clientId) fail('CLIENT_NOT_CONFIGURED'); check(this.#shutdown.signal); return this.#clientId; }
  async begin(input: { accountId?: string } = {}, signal?: AbortSignal): Promise<CopilotDeviceAttempt> {
    const clientId = this.#configured();
    if (!object(input) || Object.keys(input).some(key => key !== 'accountId') ||
        (input.accountId !== undefined && !copilotText(input.accountId, 100))) fail('INVALID_INPUT');
    this.#prune(); if (this.#attempts.size + this.#beginning >= 32) fail('ATTEMPT_LIMIT');
    const combined = AbortSignal.any([this.#shutdown.signal, ...(signal ? [signal] : [])]); check(combined);
    this.#beginning++;
    try {
      const generation = await this.#exclusive(async tx => {
        check(combined); const state = await this.#state(tx);
        if (input.accountId) this.#find(state, input.accountId);
        return state.generation;
      });
      const form = new URLSearchParams({ client_id: clientId }); if (this.#offline) form.set('scope', 'offline_access');
      const { status, value } = await this.#request(DEVICE, form, combined);
      this.#error(status, value);
      if (!copilotText(value.device_code, 8192) || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/u.test(String(value.user_code)) ||
          value.verification_uri !== VERIFY || !positive(value.expires_in, 86_400) || !positive(value.interval, 3600)) fail('PROTOCOL_ERROR');
      check(combined); const now = this.#now(), id = randomUUID();
      const attempt: Attempt = { public: { attemptId: id, status: 'pending', userCode: String(value.user_code), verificationUri: VERIFY,
        expiresAt: now + value.expires_in * 1000, nextPollAt: now + value.interval * 1000, intervalSeconds: value.interval },
        deviceCode: value.device_code, generation, expectedId: input.accountId, stop: new AbortController() };
      this.#attempts.set(id, attempt); return structuredClone(attempt.public);
    } finally { this.#beginning--; }
  }
  status(id: string): CopilotDeviceAttempt { const attempt = this.#attempt(id); this.#expire(attempt); return structuredClone(attempt.public); }
  async poll(id: string, signal?: AbortSignal): Promise<CopilotDeviceAttempt> {
    this.#configured(); const attempt = this.#attempt(id); this.#expire(attempt);
    if (terminal(attempt.public)) return structuredClone(attempt.public);
    const abort = () => attempt.stop.abort(new CopilotOAuthError('CANCELLED'));
    signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort();
    try {
      if (attempt.stop.signal.aborted) { await this.cancelAndWait(id); return structuredClone(attempt.public); }
      if (attempt.running) return await attempt.running;
      if (this.#now() < attempt.public.nextPollAt) return structuredClone(attempt.public);
      attempt.public.status = 'polling';
      const running = this.#pollRound(attempt); attempt.running = running;
      try { return await running; } finally { attempt.running = undefined; }
    } finally { signal?.removeEventListener('abort', abort); }
  }
  async #pollRound(attempt: Attempt): Promise<CopilotDeviceAttempt> {
    const signal = AbortSignal.any([attempt.stop.signal, this.#shutdown.signal]);
    try {
      check(signal);
      const { status, value } = await this.#request(TOKEN, new URLSearchParams({ client_id: this.#configured(), device_code: attempt.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }), signal);
      check(signal); this.#expire(attempt); check(signal);
      if (status === 200 && ['authorization_pending', 'slow_down'].includes(String(value.error))) {
        if (value.error === 'slow_down') {
          const minimum = attempt.public.intervalSeconds + 5;
          if (value.interval !== undefined && !positive(value.interval, 86_400)) fail('PROTOCOL_ERROR');
          attempt.public.intervalSeconds = Math.max(minimum, Number(value.interval ?? minimum));
        }
        attempt.public.nextPollAt = this.#now() + attempt.public.intervalSeconds * 1000;
        attempt.public.status = 'pending'; return structuredClone(attempt.public);
      }
      this.#error(status, value);
      const credentials = this.#credentials(value);
      const identity = await this.#identity(credentials.accessToken, signal);
      const id = copilotAccountId(this.#configured(), identity.githubId);
      if (attempt.expectedId && attempt.expectedId !== id) fail('IDENTITY_MISMATCH');
      await this.#exclusive(async tx => {
        check(signal); this.#expire(attempt); check(signal); const state = await this.#state(tx);
        if (state.generation !== attempt.generation) fail('CANCELLED');
        let registration = state.accounts.find(item => item.id === id);
        if (!registration) {
          if (state.accounts.length >= 100) fail('ATTEMPT_LIMIT');
          registration = { id, clientId: this.#configured(), ...identity, credentials: null, refreshPending: false };
          state.accounts.push(registration);
        }
        Object.assign(registration, identity, { credentials, refreshPending: false });
        await tx.write(state, signal); // Atomic commit owns cancellation boundary.
      });
      this.#blocked.delete(id); attempt.public.status = 'authorized'; attempt.public.accountId = id;
    } catch (error) {
      const code = error instanceof CopilotOAuthError ? error.code : 'PROTOCOL_ERROR';
      attempt.public.status = code === 'CANCELLED' ? 'cancelled' : code === 'ATTEMPT_EXPIRED' ? 'expired' : code === 'ACCESS_DENIED' ? 'denied' : 'failed';
      attempt.public.errorCode = code;
    }
    if (terminal(attempt.public)) attempt.deviceCode = '';
    return structuredClone(attempt.public);
  }
  async cancelAndWait(id: string): Promise<CopilotDeviceAttempt> {
    const attempt = this.#attempt(id);
    if (!terminal(attempt.public)) {
      attempt.stop.abort(new CopilotOAuthError('CANCELLED'));
      if (attempt.running) await attempt.running;
      else { attempt.public.status = 'cancelled'; attempt.deviceCode = ''; }
    }
    return structuredClone(attempt.public);
  }
  async listAccounts(): Promise<CopilotAccount[]> {
    return this.#exclusive(async tx => (await this.#state(tx)).accounts.filter(a => a.clientId === this.#clientId).map(a => this.#safe(a)));
  }
  async logout(accountId: string): Promise<{ localCleared: true; remoteRevocationConfirmed: false }> {
    this.#configured(); this.#blocked.add(accountId);
    for (const stop of this.#requests.get(accountId) ?? []) stop.abort(new CopilotOAuthError('CANCELLED'));
    // The durable generation fence also covers attempts unknown to this process.
    for (const attempt of this.#attempts.values()) if (!terminal(attempt.public)) attempt.stop.abort(new CopilotOAuthError('CANCELLED'));
    return this.#exclusive(async tx => {
      const state = await this.#state(tx), account = this.#find(state, accountId);
      if (!Number.isSafeInteger(state.generation + 1)) fail('STORAGE_ERROR');
      state.generation++; account.credentials = null; account.refreshPending = false;
      await tx.write(state); return { localCleared: true, remoteRevocationConfirmed: false };
    });
  }
  async useAccessToken<T>(accountId: string, operation: (accessToken: string, signal: AbortSignal, metadata: CopilotTokenMetadata) => Promise<T>,
    signal?: AbortSignal, options: CopilotAccessOptions = {}): Promise<T> {
    this.#configured(); if (typeof operation !== 'function') fail('INVALID_INPUT');
    if (!object(options) || Object.keys(options).some(key => key !== 'minimumValidityMs')) fail('INVALID_INPUT');
    const minimumValidity = options.minimumValidityMs ?? 1000;
    if (!positive(minimumValidity, 86_400_000)) fail('INVALID_INPUT');
    const controller = new AbortController(), active = this.#requests.get(accountId) ?? new Set<AbortController>();
    active.add(controller); this.#requests.set(accountId, active);
    const combined = AbortSignal.any([controller.signal, this.#shutdown.signal, ...(signal ? [signal] : [])]);
    try {
      const credential = await this.#exclusive(async tx => {
        check(combined); if (this.#blocked.has(accountId)) fail('SIGN_IN_REQUIRED');
        const state = await this.#state(tx), account = this.#find(state, accountId), previous = account.credentials;
        if (!previous || account.refreshPending) fail('SIGN_IN_REQUIRED');
        const now = this.#now();
        if (previous.expiresAt === null || previous.expiresAt > now + Math.max(60_000, minimumValidity) ||
            (previous.expiresAt > now + minimumValidity && previous.refreshToken === null)) return { token: previous.accessToken, expiresAt: previous.expiresAt };
        if (!previous.refreshToken || (previous.refreshExpiresAt !== null && previous.refreshExpiresAt <= now)) fail('SIGN_IN_REQUIRED');
        account.refreshPending = true; await tx.write(state, combined);
        // Pending remains durable on timeout/cancel/crash. Never retry an uncertain rotating grant.
        const { status, value } = await this.#request(TOKEN, new URLSearchParams({ client_id: this.#configured(),
          grant_type: 'refresh_token', refresh_token: previous.refreshToken }), combined);
        this.#error(status, value);
        const replacement = this.#credentials(value, previous);
        if (!replacement.refreshToken || replacement.refreshToken === previous.refreshToken) fail('PROTOCOL_ERROR');
        const identity = await this.#identity(replacement.accessToken, combined);
        if (identity.githubId !== account.githubId) fail('IDENTITY_MISMATCH');
        check(combined); if (this.#blocked.has(accountId)) fail('CANCELLED');
        Object.assign(account, identity, { credentials: replacement, refreshPending: false });
        await tx.write(state, combined); return { token: replacement.accessToken, expiresAt: replacement.expiresAt };
      });
      check(combined);
      if (credential.expiresAt !== null && credential.expiresAt <= this.#now() + minimumValidity) fail('SIGN_IN_REQUIRED');
      const result = await operation(credential.token, combined, { expiresAt: credential.expiresAt }); check(combined); return result;
    } finally { active.delete(controller); if (!active.size) this.#requests.delete(accountId); }
  }
  close(): void {
    this.#shutdown.abort(new CopilotOAuthError('CANCELLED'));
    for (const attempt of this.#attempts.values()) if (!terminal(attempt.public)) { attempt.stop.abort(new CopilotOAuthError('CANCELLED')); if (!attempt.running) { attempt.public.status = 'cancelled'; attempt.deviceCode = ''; } }
  }
  #attempt(id: string): Attempt { const attempt = this.#attempts.get(id); if (!attempt) fail('INVALID_STATE'); return attempt; }
  #expire(attempt: Attempt) { if (!terminal(attempt.public) && attempt.public.expiresAt <= this.#now()) {
    attempt.stop.abort(new CopilotOAuthError('ATTEMPT_EXPIRED'));
    if (!attempt.running) { attempt.public.status = 'expired'; attempt.public.errorCode = 'ATTEMPT_EXPIRED'; attempt.deviceCode = ''; }
  } }
  #prune() { for (const [id, a] of this.#attempts) { this.#expire(a); if (!a.running && a.public.expiresAt + 600_000 <= this.#now()) this.#attempts.delete(id); } }
  #safe(a: CopilotRegistration): CopilotAccount {
    const c = a.credentials, refreshable = c?.refreshToken && (c.refreshExpiresAt === null || c.refreshExpiresAt > this.#now());
    return { accountId: a.id, githubId: a.githubId, login: a.login, name: a.name, signedIn: c !== null,
      needsSignIn: !c || a.refreshPending || (c.expiresAt !== null && c.expiresAt <= this.#now() && !refreshable), expiresAt: c?.expiresAt ?? null };
  }
  #find(state: CopilotAuthState, id: string): CopilotRegistration {
    const account = state.accounts.find(a => a.id === id && a.clientId === this.#clientId); if (!account) fail('SIGN_IN_REQUIRED'); return account;
  }
  async #state(tx: CopilotAuthTransaction): Promise<CopilotAuthState> {
    const state = await tx.read(); if (state === undefined) return { version: 1, generation: 0, accounts: [] };
    validateCopilotAuthState(state); return state;
  }
  async #exclusive<T>(operation: (tx: CopilotAuthTransaction) => Promise<T>): Promise<T> {
    try { return await this.#storage.runExclusive(operation); } catch (error) { if (error instanceof CopilotOAuthError) throw error; return fail('STORAGE_ERROR'); }
  }
  #credentials(value: Record<string, unknown>, previous?: CopilotCredentials): CopilotCredentials {
    if (!copilotToken(value.access_token) || String(value.token_type).toLowerCase() !== 'bearer' ||
        (value.refresh_token !== undefined && (!copilotToken(value.refresh_token) || value.expires_in === undefined))) fail('PROTOCOL_ERROR');
    const expiration = (v: unknown): number | null => { if (v === undefined) return null; if (!positive(v, 315_360_000)) fail('PROTOCOL_ERROR'); return this.#now() + v * 1000; };
    const expiresAt = expiration(value.expires_in), refreshExpiresAt = expiration(value.refresh_token_expires_in);
    if (refreshExpiresAt !== null && value.refresh_token === undefined) fail('PROTOCOL_ERROR');
    let scopes = previous?.scopes ?? [];
    if (value.scope !== undefined) {
      if (typeof value.scope !== 'string' || value.scope.length > 8192 || /[^\x20-\x7e]/u.test(value.scope)) fail('PROTOCOL_ERROR');
      scopes = value.scope.split(/[ ,]+/u).filter(Boolean);
      if (scopes.length > 100 || scopes.some(scope => scope.length > 256 || !/^[\x21\x23-\x2b\x2d-\x5b\x5d-\x7e]+$/u.test(scope))) fail('PROTOCOL_ERROR');
    }
    return { accessToken: value.access_token as string, refreshToken: value.refresh_token as string | undefined ?? null, expiresAt, refreshExpiresAt, scopes };
  }
  async #identity(token: string, signal: AbortSignal): Promise<{ githubId: string; login: string; name: string | null }> {
    const { status, value } = await this.#request(USER, undefined, signal, token); this.#error(status, value);
    if (!positive(value.id, Number.MAX_SAFE_INTEGER) || !copilotText(value.login, 100) || (value.name !== null && value.name !== undefined && !copilotText(value.name, 1024))) fail('PROTOCOL_ERROR');
    return { githubId: String(value.id), login: value.login, name: value.name as string | undefined ?? null };
  }
  #error(status: number, value: Record<string, unknown>): void {
    if (status === 200 && value.error === undefined) return;
    switch (value.error) {
      case 'access_denied': fail('ACCESS_DENIED');
      case 'expired_token': case 'token_expired': fail('ATTEMPT_EXPIRED');
      case 'incorrect_client_credentials': fail('INVALID_CLIENT');
      case 'device_flow_disabled': fail('DEVICE_FLOW_DISABLED');
      case 'bad_refresh_token': case 'bad_verification_code': fail('SIGN_IN_REQUIRED');
      default: if (status === 401 || status === 403) fail('SIGN_IN_REQUIRED'); if (status === 429) fail('RATE_LIMITED'); fail('PROTOCOL_ERROR');
    }
  }
  async #request(url: string, form: URLSearchParams | undefined, caller: AbortSignal, token?: string): Promise<{ status: number; value: Record<string, unknown> }> {
    if (![DEVICE, TOKEN, USER].includes(url)) fail('PROTOCOL_ERROR');
    const timeout = new AbortController(), signal = AbortSignal.any([caller, timeout.signal]);
    const timer = setTimeout(() => timeout.abort(new CopilotOAuthError('TIMEOUT')), this.#timeout);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      check(signal);
      const response = await race(Promise.resolve().then(() => {
        check(signal); return this.#fetch(url, { method: form ? 'POST' : 'GET', body: form, redirect: 'manual', signal,
          headers: { accept: 'application/json', 'user-agent': 'NovelCreater', ...(form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
            ...(token ? { authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' } : {}) } });
      }), signal);
      if (response.status >= 300 && response.status < 400) { void response.body?.cancel().catch(() => {}); fail('PROTOCOL_ERROR'); }
      reader = response.body?.getReader(); const chunks: Uint8Array[] = []; let bytes = 0;
      if (reader) for (;;) { const part = await race(reader.read(), signal); if (part.done) break;
        bytes += part.value.byteLength; if (bytes > 131_072) fail('PROTOCOL_ERROR'); chunks.push(part.value); }
      check(signal); const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
      if (!object(value)) fail('PROTOCOL_ERROR'); return { status: response.status, value };
    } catch (error) {
      if (signal.aborted) check(signal);
      if (error instanceof CopilotOAuthError) throw error;
      return fail(error instanceof SyntaxError || error instanceof TypeError && reader !== undefined ? 'PROTOCOL_ERROR' : 'NETWORK');
    } finally { clearTimeout(timer); if (reader) void reader.cancel().catch(() => {}); }
  }
}
