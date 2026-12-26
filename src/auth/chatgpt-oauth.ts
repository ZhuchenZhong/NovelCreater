import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import type { RemoteJWKSet } from 'jose';
import { ChatGptOAuthError } from './chatgpt-types.js';
import type {
  ChatGptAccount, ChatGptAuthState, ChatGptAuthStorage, ChatGptAuthTransaction,
  ChatGptCredentials, ChatGptOAuthErrorCode, ChatGptRegistration,
} from './chatgpt-types.js';

export { ChatGptOAuthError } from './chatgpt-types.js';
export type { ChatGptAccount, ChatGptAuthState, ChatGptAuthStorage } from './chatgpt-types.js';

// Independent implementation of OpenAI's documented public-client protocol.
// https://developers.openai.com/siwc/token-sharing-open-source/sign-in
// https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions
// https://developers.openai.com/siwc/website (discovery and ID-token validation)
const ISSUER = 'https://auth.openai.com';
const DISCOVERY = `${ISSUER}/.well-known/openid-configuration`;
const AUTHORIZE = `${ISSUER}/api/accounts/authorize`;
const TOKEN = `${ISSUER}/api/accounts/oauth/token`;
const JWKS = `${ISSUER}/.well-known/jwks.json`;
const RESOURCE = 'https://api.openai.com/v1';
const DIRECT_SCOPE = 'chatgpt.tokens.use.direct';
const SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const ATTEMPT_TTL = 10 * 60_000;
const TERMINAL_REFRESH = new Set(['invalid_grant', 'invalid_refresh_token', 'token_expired',
  'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']);

interface Discovery { revocationEndpoint: string; jwks: RemoteJWKSet }
interface Attempt {
  id: string; state: string; nonce: string; verifier: string; redirectUri: string;
  registrationId?: string; expectedSubject: string | null; expiresAt: number;
  controller: AbortController; consumed: boolean;
}
export interface ChatGptOAuthOptions {
  storage: ChatGptAuthStorage;
  /** Dependency injection for offline tests; defaults to native fetch, never an SDK auth cache. */
  fetch?: typeof globalThis.fetch;
  now?: () => number;
  timeoutMs?: number;
}
export interface BeginChatGptSignIn {
  /** The host must already be listening on exactly this loopback URI. */
  redirectUri: string;
  registrationId?: string;
  /** Explicit user choice to enable plan usage; ordinary sign-in never forces consent. */
  enablePlanUsage?: boolean;
}
export interface ChatGptSignInAttempt {
  attemptId: string;
  /** Server-only. Use as a 302 Location/system-browser destination, never JSON or logs. */
  authorizationUrl: string;
  expiresAt: number;
}

function fail(code: ChatGptOAuthErrorCode): never { throw new ChatGptOAuthError(code); }
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function text(value: unknown, max = 65_536): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max &&
    !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
}
function clientId(value: unknown): value is string {
  return text(value, 256) && /^[A-Za-z0-9_-]+$/u.test(value) && value !== 'dynamic_agent_client';
}
function secureEqual(a: string, b: string): boolean {
  const aa = Buffer.from(a); const bb = Buffer.from(b);
  return aa.length === bb.length && timingSafeEqual(aa, bb);
}
function callbackUri(value: string): string {
  if (!text(value, 256) || !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/auth\/callback$/u.test(value)) fail('INVALID_INPUT');
  const url = new URL(value);
  if (!url.port || Number(url.port) > 65_535 || url.href !== value) fail('INVALID_INPUT');
  return value;
}
function safeAccount(registration: ChatGptRegistration): ChatGptAccount {
  const usable = registration.credentials !== null && !registration.refreshPending;
  return {
    registrationId: registration.clientId, subject: registration.subject,
    email: registration.email, name: registration.name, signedIn: usable,
    planEnabled: usable && registration.credentials!.scopes.includes(DIRECT_SCOPE),
    needsSignIn: !usable, expiresAt: usable ? registration.credentials!.expiresAt : null,
  };
}
function abortError(signal: AbortSignal): ChatGptOAuthError {
  return signal.reason instanceof ChatGptOAuthError ? signal.reason : new ChatGptOAuthError('CANCELLED');
}
function check(signal: AbortSignal): void { if (signal.aborted) throw abortError(signal); }
async function raceSignal<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  // Attach even for an already-cancelled caller: an abort-ignoring dependency may
  // later reject and must not become an unhandled rejection.
  if (signal.aborted) { void operation.catch(() => {}); throw abortError(signal); }
  let handler: (() => void) | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      handler = () => reject(abortError(signal));
      signal.addEventListener('abort', handler, { once: true });
      if (signal.aborted) handler();
    })]);
  } finally { if (handler) signal.removeEventListener('abort', handler); }
}

/**
 * Protocol only: no listener, browser opening, user management, or inference adapter.
 * All public results are credential-free except the explicitly server-only auth URL.
 * A production host must supply protected, cross-process-exclusive storage.
 */
export class ChatGptOAuthService {
  readonly #storage: ChatGptAuthStorage;
  readonly #fetch: typeof globalThis.fetch;
  readonly #now: () => number;
  readonly #timeout: number;
  readonly #attempts = new Map<string, Attempt>();
  readonly #refreshes = new Map<string, Set<AbortController>>();
  readonly #requests = new Map<string, Set<AbortController>>();
  readonly #blocked = new Set<string>();
  #discovery: { value: Promise<Discovery>; expiresAt: number } | undefined;
  #closed = false;

  constructor(options: ChatGptOAuthOptions) {
    if (!options?.storage || typeof options.storage.runExclusive !== 'function' ||
        (options.fetch !== undefined && typeof options.fetch !== 'function') ||
        (options.now !== undefined && typeof options.now !== 'function')) fail('INVALID_INPUT');
    const timeout = options.timeoutMs ?? 15_000;
    if (!Number.isInteger(timeout) || timeout < 50 || timeout > 120_000) fail('INVALID_INPUT');
    this.#storage = options.storage; this.#fetch = options.fetch ?? globalThis.fetch;
    this.#now = options.now ?? Date.now; this.#timeout = timeout;
  }

  async listAccounts(): Promise<ChatGptAccount[]> {
    return this.#exclusive(async transaction => (await this.#state(transaction)).registrations.map(safeAccount));
  }

  async begin(input: BeginChatGptSignIn, signal?: AbortSignal): Promise<ChatGptSignInAttempt> {
    if (!input || Object.keys(input).some(key => !['redirectUri', 'registrationId', 'enablePlanUsage'].includes(key)) ||
        (input.registrationId !== undefined && !clientId(input.registrationId)) ||
        (input.enablePlanUsage !== undefined && typeof input.enablePlanUsage !== 'boolean')) fail('INVALID_INPUT');
    const redirectUri = callbackUri(input.redirectUri);
    if (this.#closed) fail('CANCELLED');
    for (const [id, attempt] of this.#attempts) {
      if (attempt.expiresAt <= this.#now()) this.cancelAttempt(id);
    }
    if (this.#attempts.size >= 8) fail('ATTEMPT_LIMIT');
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    check(combined);
    await this.#discover(combined);
    return this.#exclusive(async transaction => {
      check(combined);
      if (this.#closed) fail('CANCELLED');
      if (this.#attempts.size >= 8) fail('ATTEMPT_LIMIT');
      const state = await this.#state(transaction);
      const registration = input.registrationId === undefined ? undefined : this.#find(state, input.registrationId);
      const attempt: Attempt = {
        id: randomBytes(24).toString('base64url'), state: randomBytes(32).toString('base64url'),
        nonce: randomBytes(32).toString('base64url'), verifier: randomBytes(64).toString('base64url'),
        redirectUri, registrationId: registration?.clientId, expectedSubject: registration?.subject ?? null,
        expiresAt: this.#now() + ATTEMPT_TTL, controller, consumed: false,
      };
      const url = new URL(AUTHORIZE);
      url.search = new URLSearchParams({
        client_id: registration?.clientId ?? 'dynamic_agent_client', ext_agent_host_id: state.hostId,
        response_type: 'code', redirect_uri: redirectUri, scope: SCOPES, resource: RESOURCE,
        state: attempt.state, nonce: attempt.nonce, code_challenge_method: 'S256',
        code_challenge: createHash('sha256').update(attempt.verifier).digest('base64url'),
      }).toString();
      if (!registration) url.searchParams.set('agent_name_hint', 'NovelCreater');
      if (registration?.credentials) url.searchParams.set('id_token_hint', registration.credentials.idToken);
      if (registration?.email) url.searchParams.set('login_hint', registration.email);
      if (input.enablePlanUsage) url.searchParams.set('prompt', 'consent');
      this.#attempts.set(attempt.id, attempt);
      return { attemptId: attempt.id, authorizationUrl: url.href, expiresAt: attempt.expiresAt };
    });
  }

  cancelAttempt(attemptId: string): void {
    const attempt = this.#attempts.get(attemptId);
    if (attempt) { attempt.controller.abort(new ChatGptOAuthError('CANCELLED')); this.#attempts.delete(attemptId); }
  }

  async complete(attemptId: string, returnedUrl: string, signal?: AbortSignal): Promise<ChatGptAccount> {
    const attempt = this.#attempts.get(attemptId);
    if (!attempt || attempt.consumed || this.#closed) fail('INVALID_STATE');
    attempt.consumed = true; // Consume before any await; even malformed callbacks cannot reuse it.
    const combined = signal ? AbortSignal.any([signal, attempt.controller.signal]) : attempt.controller.signal;
    try {
      check(combined);
      if (attempt.expiresAt <= this.#now()) fail('ATTEMPT_EXPIRED');
      if (!text(returnedUrl, 16_384)) fail('INVALID_STATE');
      let url: URL;
      try { url = new URL(returnedUrl); } catch { fail('INVALID_STATE'); }
      if (url.origin + url.pathname !== attempt.redirectUri || url.hash || url.username || url.password ||
          [...url.searchParams.keys()].some(key => url.searchParams.getAll(key).length !== 1)) fail('INVALID_STATE');
      const returnedState = url.searchParams.get('state');
      if (!returnedState || !secureEqual(attempt.state, returnedState)) fail('INVALID_STATE');
      if (url.searchParams.has('error')) fail(url.searchParams.get('error') === 'access_denied' ? 'ACCESS_DENIED' : 'PROTOCOL_ERROR');
      const code = url.searchParams.get('code');
      if (!text(code, 8_192)) fail('PROTOCOL_ERROR');
      const suppliedClient = url.searchParams.get('client_id');
      if (attempt.registrationId && suppliedClient !== null && suppliedClient !== attempt.registrationId) fail('INVALID_CLIENT');
      const issuedClient = attempt.registrationId ?? suppliedClient;
      if (!clientId(issuedClient)) fail('INVALID_CLIENT');
      return await this.#exclusive(async transaction => {
        check(combined);
        const state = await this.#state(transaction);
        let registration = state.registrations.find(item => item.clientId === issuedClient);
        if (!attempt.registrationId && registration) fail('INVALID_CLIENT');
        if (attempt.registrationId && !registration) fail('INVALID_CLIENT');
        if (!registration) {
          registration = { clientId: issuedClient, subject: null, email: null, name: null, credentials: null, refreshPending: false };
          state.registrations.push(registration);
          // The issued registration survives invalid_grant; the user reauthorizes it.
          await transaction.write(state);
        }
        const response = await this.#token(new URLSearchParams({
          grant_type: 'authorization_code', client_id: issuedClient, code,
          code_verifier: attempt.verifier, redirect_uri: attempt.redirectUri, resource: RESOURCE,
        }), combined);
        const identity = await this.#identity(response.id_token, issuedClient, combined, attempt.nonce);
        if ((attempt.expectedSubject !== null && identity.sub !== attempt.expectedSubject) ||
            (registration.subject !== null && identity.sub !== registration.subject)) fail('IDENTITY_MISMATCH');
        const credentials = this.#credentials(response, attempt.nonce);
        check(combined);
        registration.subject = identity.sub;
        registration.email = identity.email; registration.name = identity.name;
        registration.credentials = credentials; registration.refreshPending = false;
        await this.#commit(transaction, state, combined);
        this.#blocked.delete(issuedClient);
        return safeAccount(registration);
      });
    } finally { this.#attempts.delete(attemptId); }
  }

  /** Refresh near expiry; the entire read/request/rotation/write holds the storage lock. */
  async refresh(registrationId: string, signal?: AbortSignal): Promise<ChatGptAccount> {
    if (!clientId(registrationId)) fail('INVALID_INPUT');
    const controller = new AbortController();
    const active = this.#refreshes.get(registrationId) ?? new Set<AbortController>();
    active.add(controller); this.#refreshes.set(registrationId, active);
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try { return await this.#exclusive(async transaction => {
      check(combined);
      if (this.#closed || this.#blocked.has(registrationId)) fail('SIGN_IN_REQUIRED');
      const state = await this.#state(transaction);
      const registration = this.#find(state, registrationId);
      const previous = registration.credentials;
      if (!previous || registration.refreshPending) fail('SIGN_IN_REQUIRED');
      if (previous.expiresAt > this.#now() + 60_000) return safeAccount(registration);
      if (!previous.refreshToken) fail('SIGN_IN_REQUIRED');
      registration.refreshPending = true;
      await transaction.write(state);
      try {
        const response = await this.#token(new URLSearchParams({
          grant_type: 'refresh_token', client_id: registrationId,
          refresh_token: previous.refreshToken, resource: RESOURCE,
        }), combined);
        if (response.id_token !== undefined) {
          const identity = await this.#identity(response.id_token, registrationId, combined);
          if (identity.sub !== registration.subject || (identity.nonce !== undefined && identity.nonce !== previous.nonce)) fail('IDENTITY_MISMATCH');
        }
        const replacement = this.#credentials(response, previous.nonce, previous);
        // A rotating grant must supply its replacement. Never silently reuse the old token.
        if (!replacement.refreshToken || replacement.refreshToken === previous.refreshToken) fail('PROTOCOL_ERROR');
        check(combined);
        if (this.#closed || this.#blocked.has(registrationId)) fail('CANCELLED');
        registration.credentials = replacement; registration.refreshPending = false;
        await this.#commit(transaction, state, combined);
        return safeAccount(registration);
      } catch (error) {
        // Preserve registration on terminal revocation. A transport/commit failure leaves
        // the durable pending marker: outcome may be unknown and the old token must not race/replay.
        if (error instanceof ChatGptOAuthError && error.code === 'INVALID_GRANT') {
          registration.credentials = null; registration.refreshPending = false;
          await transaction.write(state);
        }
        throw error;
      }
    }); } finally {
      active.delete(controller);
      if (active.size === 0) this.#refreshes.delete(registrationId);
    }
  }

  async logout(registrationId: string): Promise<{ remoteRevocationConfirmed: boolean }> {
    if (!clientId(registrationId)) fail('INVALID_INPUT');
    this.#blocked.add(registrationId); // Stop new refresh and fence late responses immediately.
    for (const controller of this.#requests.get(registrationId) ?? []) controller.abort(new ChatGptOAuthError('CANCELLED'));
    for (const controller of this.#refreshes.get(registrationId) ?? []) controller.abort(new ChatGptOAuthError('CANCELLED'));
    for (const attempt of this.#attempts.values()) if (attempt.registrationId === registrationId) this.cancelAttempt(attempt.id);
    return this.#exclusive(async transaction => {
      const state = await this.#state(transaction);
      const registration = this.#find(state, registrationId);
      const refreshToken = registration.credentials?.refreshToken;
      let confirmed = !refreshToken;
      try {
        if (refreshToken) {
          const discovery = await this.#discover(new AbortController().signal);
          const response = await this.#request(discovery.revocationEndpoint, {
            method: 'POST', body: new URLSearchParams({ token: refreshToken, token_type_hint: 'refresh_token', client_id: registrationId }),
            headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
          });
          // A crashed/aborted rotating grant can have an unknown replacement.
          confirmed = response.status === 200 && !registration.refreshPending;
        }
      } catch { confirmed = false; }
      registration.credentials = null; registration.refreshPending = false;
      await transaction.write(state);
      return { remoteRevocationConfirmed: confirmed };
    });
  }

  close(): void {
    this.#closed = true;
    for (const id of this.#attempts.keys()) this.cancelAttempt(id);
    for (const active of this.#refreshes.values()) for (const controller of active) controller.abort(new ChatGptOAuthError('CANCELLED'));
    for (const active of this.#requests.values()) for (const controller of active) controller.abort(new ChatGptOAuthError('CANCELLED'));
  }

  /**
   * Narrow host-only credential handoff. Every invocation rechecks/refreshes this
   * registration; the credential lock is released before the network operation.
   * The trusted callback must respect its signal and must not return/log the token.
   */
  async useAccessToken<T>(registrationId: string, operation: (accessToken: string, signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!clientId(registrationId) || typeof operation !== 'function') fail('INVALID_INPUT');
    const controller = new AbortController();
    const active = this.#requests.get(registrationId) ?? new Set<AbortController>();
    active.add(controller); this.#requests.set(registrationId, active);
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      check(combined);
      await this.refresh(registrationId, combined);
      const accessToken = await this.#exclusive(async transaction => {
        check(combined);
        if (this.#closed || this.#blocked.has(registrationId)) fail('SIGN_IN_REQUIRED');
        const registration = this.#find(await this.#state(transaction), registrationId);
        if (!registration.credentials || registration.refreshPending) fail('SIGN_IN_REQUIRED');
        if (!registration.credentials.scopes.includes(DIRECT_SCOPE)) fail('PLAN_USAGE_DISABLED');
        if (!registration.credentials.accessToken || registration.credentials.expiresAt <= this.#now()) fail('SIGN_IN_REQUIRED');
        return registration.credentials.accessToken;
      });
      check(combined);
      const result = await operation(accessToken, combined);
      check(combined);
      return result;
    } finally {
      active.delete(controller);
      if (active.size === 0) this.#requests.delete(registrationId);
    }
  }

  async #exclusive<T>(operation: (transaction: ChatGptAuthTransaction) => Promise<T>): Promise<T> {
    try { return await this.#storage.runExclusive(operation); }
    catch (error) { if (error instanceof ChatGptOAuthError) throw error; fail('STORAGE_ERROR'); }
  }

  async #commit(transaction: ChatGptAuthTransaction, state: ChatGptAuthState, signal: AbortSignal): Promise<void> {
    check(signal);
    try { await transaction.write(state, signal); }
    catch (error) { if (signal.aborted) throw abortError(signal); throw error; }
    // The storage contract owns the commit boundary. A completed atomic commit
    // is success; reporting cancellation afterwards would lie about saved state.
  }

  async #state(transaction: ChatGptAuthTransaction): Promise<ChatGptAuthState> {
    const state = await transaction.read();
    if (state === undefined) {
      const created: ChatGptAuthState = { version: 1, hostId: `urn:uuid:${randomUUID()}`, registrations: [] };
      await transaction.write(created); return created;
    }
    if (!object(state) || state.version !== 1 || !text(state.hostId, 256) || !Array.isArray(state.registrations) ||
        state.registrations.length > 100 || new Set(state.registrations.map(item => item.clientId)).size !== state.registrations.length) fail('STORAGE_ERROR');
    for (const item of state.registrations) {
      if (!object(item) || !clientId(item.clientId) || (item.subject !== null && !text(item.subject, 1_024)) ||
          (item.email !== null && !text(item.email, 1_024)) || (item.name !== null && !text(item.name, 1_024)) ||
          typeof item.refreshPending !== 'boolean') fail('STORAGE_ERROR');
      const tokens = item.credentials;
      if (tokens !== null && (!object(tokens) || !text(tokens.idToken) || !text(tokens.nonce, 256) ||
          (tokens.accessToken !== null && !text(tokens.accessToken)) || (tokens.refreshToken !== null && !text(tokens.refreshToken)) ||
          !Number.isSafeInteger(tokens.expiresAt) || !Array.isArray(tokens.scopes) || tokens.scopes.some(scope => !text(scope, 256)))) fail('STORAGE_ERROR');
    }
    return state;
  }
  #find(state: ChatGptAuthState, id: string): ChatGptRegistration {
    const found = state.registrations.find(item => item.clientId === id);
    if (!found) fail('INVALID_CLIENT');
    return found;
  }

  async #discover(signal: AbortSignal): Promise<Discovery> {
    if (!this.#discovery || this.#discovery.expiresAt <= this.#now()) {
      const value = (async () => {
        const response = await this.#request(DISCOVERY, { method: 'GET', headers: { accept: 'application/json' } });
        if (response.status !== 200) fail('DISCOVERY_INVALID');
        const doc = await this.#json(response);
        if (doc.issuer !== ISSUER || doc.authorization_endpoint !== AUTHORIZE || doc.token_endpoint !== TOKEN || doc.jwks_uri !== JWKS ||
            !text(doc.revocation_endpoint, 256)) fail('DISCOVERY_INVALID');
        this.#officialUrl(doc.revocation_endpoint);
        const jwks = createRemoteJWKSet(new URL(JWKS), {
          timeoutDuration: this.#timeout, cooldownDuration: 30_000, cacheMaxAge: 600_000,
          [customFetch]: async (url, options) => {
            if (url !== JWKS) fail('DISCOVERY_INVALID');
            const result = await this.#request(url, { method: 'GET', headers: { accept: 'application/json' } }, options.signal);
            if (result.status !== 200) fail('INVALID_ID_TOKEN');
            const body = await this.#json(result);
            return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
          },
        });
        return { revocationEndpoint: doc.revocation_endpoint, jwks };
      })();
      this.#discovery = { value, expiresAt: this.#now() + 600_000 };
      void value.catch(() => { if (this.#discovery?.value === value) this.#discovery = undefined; });
    }
    return raceSignal(this.#discovery.value, signal);
  }

  async #identity(raw: unknown, audience: string, signal: AbortSignal, nonce?: string): Promise<{ sub: string; email: string | null; name: string | null; nonce?: unknown }> {
    if (!text(raw)) fail('INVALID_ID_TOKEN');
    try {
      const discovery = await this.#discover(signal);
      const verified = await raceSignal(jwtVerify(raw, discovery.jwks, {
        algorithms: ['RS256', 'ES256'], issuer: ISSUER, audience,
        requiredClaims: ['sub', 'exp', 'iat'], clockTolerance: 5,
        currentDate: new Date(this.#now()),
      }), signal);
      const p = verified.payload;
      if (!text(p.sub, 1_024) || typeof p.iat !== 'number' || p.iat > this.#now() / 1_000 + 5 ||
          (nonce !== undefined && (typeof p.nonce !== 'string' || !secureEqual(nonce, p.nonce))) ||
          (Array.isArray(p.aud) && p.aud.length > 1 && p.azp !== audience) ||
          (p.azp !== undefined && p.azp !== audience)) fail('INVALID_ID_TOKEN');
      return { sub: p.sub, email: text(p.email, 1_024) ? p.email : null, name: text(p.name, 1_024) ? p.name : null, nonce: p.nonce };
    } catch (error) {
      if (error instanceof ChatGptOAuthError) throw error;
      fail('INVALID_ID_TOKEN');
    }
  }

  #credentials(response: Record<string, unknown>, nonce: string, previous?: ChatGptCredentials): ChatGptCredentials {
    if (response.scope !== undefined && (typeof response.scope !== 'string' || response.scope.length > 4_096 ||
        response.scope.split(' ').filter(Boolean).some(scope => !text(scope, 256) || !/^[\x21\x23-\x5b\x5d-\x7e]+$/u.test(scope)))) fail('PROTOCOL_ERROR');
    const scopes = response.scope === undefined && previous ? [...previous.scopes] :
      typeof response.scope === 'string' && response.scope.length <= 4_096 && !/[\u0000-\u001f\u007f]/u.test(response.scope) ?
        [...new Set(response.scope.split(' ').filter(Boolean))] : [];
    const access = response.access_token === undefined && !scopes.includes(DIRECT_SCOPE) ? null : response.access_token;
    const refresh = response.refresh_token ?? null;
    const id = response.id_token ?? previous?.idToken;
    if ((access !== null && !text(access)) || (refresh !== null && !text(refresh)) || !text(id) ||
        (access !== null && (typeof response.token_type !== 'string' || response.token_type.toLowerCase() !== 'bearer')) ||
        (scopes.includes('offline_access') && refresh === null) ||
        (access !== null && (!Number.isSafeInteger(response.expires_in) || Number(response.expires_in) < 1 || Number(response.expires_in) > 86_400))) fail('PROTOCOL_ERROR');
    return { accessToken: access, refreshToken: refresh, idToken: id, nonce, scopes,
      expiresAt: this.#now() + (access === null ? 0 : Number(response.expires_in) * 1_000) };
  }

  async #token(body: URLSearchParams, signal: AbortSignal): Promise<Record<string, unknown>> {
    const response = await this.#request(TOKEN, {
      method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body,
    }, signal);
    const data = await this.#json(response);
    if (response.status !== 200) {
      if (TERMINAL_REFRESH.has(String(data.error))) fail('INVALID_GRANT');
      if (data.error === 'invalid_client') fail('INVALID_CLIENT');
      fail('PROTOCOL_ERROR');
    }
    return data;
  }

  #officialUrl(value: string): void {
    let url: URL;
    try { url = new URL(value); } catch { fail('DISCOVERY_INVALID'); }
    if (url.origin !== ISSUER || url.username || url.password || url.search || url.hash ||
        /[\\\s]/u.test(value) || value.includes('?') || value.includes('#')) fail('DISCOVERY_INVALID');
  }

  async #request(url: string, init: RequestInit, outer?: AbortSignal): Promise<Response> {
    this.#officialUrl(url);
    const timer = new AbortController();
    const timeout = setTimeout(() => timer.abort(new ChatGptOAuthError('TIMEOUT')), this.#timeout);
    const signal = outer ? AbortSignal.any([outer, timer.signal]) : timer.signal;
    try {
      check(signal);
      const response = await raceSignal(Promise.resolve().then(() => {
        check(signal);
        return this.#fetch(url, { ...init, signal, redirect: 'manual' });
      }), signal);
      if (response.status >= 300 && response.status < 400) fail('PROTOCOL_ERROR');
      // Read within the same deadline, so a server cannot stall after its headers.
      const reader = response.body?.getReader();
      const chunks: Uint8Array[] = []; let size = 0;
      if (reader) try {
        while (true) {
          const part = await raceSignal(reader.read(), signal);
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 262_144) fail('PROTOCOL_ERROR');
          chunks.push(part.value);
        }
      } finally { void reader.cancel().catch(() => {}); }
      check(signal);
      return new Response(Buffer.concat(chunks), { status: response.status, headers: { 'content-type': 'application/json' } });
    } catch (error) {
      if (error instanceof ChatGptOAuthError) throw error;
      if (signal.aborted) throw abortError(signal);
      fail('NETWORK');
    } finally { clearTimeout(timeout); }
  }
  async #json(response: Response): Promise<Record<string, unknown>> {
    try { const value: unknown = await response.json(); if (object(value)) return value; }
    catch { /* Never attach a provider response or a raw error to a public exception. */ }
    fail('PROTOCOL_ERROR');
  }
}
