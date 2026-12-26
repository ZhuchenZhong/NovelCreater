import { randomBytes, timingSafeEqual } from 'node:crypto';
import type { ChatGptOAuthService } from '../auth/chatgpt-oauth.js';
import type { ChatGptAccount } from '../auth/chatgpt-types.js';
import { DomainError } from '../core/domain.js';
import type { ChatGptConnectionStore } from './chatgpt-connections.js';

export type ChatGptAuthHost = Pick<ChatGptOAuthService, 'begin' | 'complete' | 'cancelAttempt' | 'listAccounts' | 'logout' | 'close'>;
export interface ChatGptModelChoice { slug: string; displayName: string }
type AttemptStatus = 'pending' | 'completing' | 'authorized' | 'failed' | 'cancelled' | 'expired';
interface Attempt {
  id: string; state: string; ticket: string | null; authorizationUrl: string | null; browserSecret: string;
  expiresAt: number; status: AttemptStatus; registrationId?: string;
  completion?: Promise<void>; cancelRequested?: boolean;
}
const equal = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b));
/** Browser boundary: authorization URL and callback payload never enter JSON, logs, or app script. */
export class ChatGptHost {
  readonly #attempts = new Map<string, Attempt>();
  readonly #shutdown = new AbortController();
  readonly #blocked = new Set<string>();
  readonly #modelRequests = new Map<string, Set<AbortController>>();
  constructor(readonly auth: ChatGptAuthHost, readonly connections: ChatGptConnectionStore,
    readonly listModels: (registrationId: string, signal?: AbortSignal) => Promise<ChatGptModelChoice[]>, readonly now = Date.now) {}
  /** Local execution fence only; does not read accounts, tokens or the catalog. */
  assertAvailable(id: string, signal?: AbortSignal): void {
    if (this.#shutdown.signal.aborted || signal?.aborted) throw new DomainError('CANCELLED', 'Account operation stopped.');
    if (this.#blocked.has(id)) throw new DomainError('SIGN_IN_REQUIRED', 'Account is signing out.');
  }
  async accounts() {
    return (await this.auth.listAccounts()).map(account => ({ ...account, needsWelcome: account.planEnabled && this.connections.needsWelcome(account.registrationId) }));
  }
  async account(id: string): Promise<ChatGptAccount> {
    const account = (await this.auth.listAccounts()).find(item => item.registrationId === id);
    if (!account) throw new DomainError('ACCOUNT_NOT_FOUND', 'Account missing.');
    return account;
  }
  async models(id: string, signal?: AbortSignal) {
    if (this.#blocked.has(id)) throw new DomainError('SIGN_IN_REQUIRED', 'Account is signing out.');
    const stop = new AbortController(), active = this.#modelRequests.get(id) ?? new Set<AbortController>();
    active.add(stop); this.#modelRequests.set(id, active);
    const combined = AbortSignal.any([stop.signal, this.#shutdown.signal, ...(signal ? [signal] : [])]);
    try {
      const account = await this.account(id);
      if (combined.aborted || this.#blocked.has(id)) throw new DomainError('CANCELLED', 'Account operation stopped.');
      if (!account.signedIn || account.needsSignIn) throw new DomainError('SIGN_IN_REQUIRED', 'Sign in required.');
      if (!account.planEnabled) throw new DomainError('PLAN_USAGE_DISABLED', 'Plan usage is not enabled.');
      const result = await this.listModels(id, combined);
      if (combined.aborted || this.#blocked.has(id)) throw new DomainError('CANCELLED', 'Account operation stopped.');
      return result;
    } finally { active.delete(stop); if (!active.size) this.#modelRequests.delete(id); }
  }
  async begin(origin: string, input: { registrationId?: string; enablePlanUsage?: boolean }) {
    this.#prune();
    if (this.#attempts.size >= 32) throw new DomainError('ATTEMPT_LIMIT', 'Too many sign-in attempts.');
    const result = await this.auth.begin({ ...input, redirectUri: `${origin}/auth/callback` }, this.#shutdown.signal);
    const url = new URL(result.authorizationUrl), state = url.searchParams.get('state');
    if (url.origin !== 'https://auth.openai.com' || url.pathname !== '/api/accounts/authorize' || !state) {
      this.auth.cancelAttempt(result.attemptId); throw new DomainError('PROTOCOL_ERROR', 'Invalid authorization destination.');
    }
    const attempt: Attempt = { id: result.attemptId, state, ticket: randomBytes(32).toString('hex'),
      authorizationUrl: result.authorizationUrl, browserSecret: randomBytes(32).toString('hex'),
      expiresAt: result.expiresAt, status: 'pending', registrationId: input.registrationId };
    this.#attempts.set(attempt.id, attempt);
    return { payload: { attemptId: attempt.id, launchUrl: `/auth/chatgpt/launch/${attempt.ticket}`, expiresAt: attempt.expiresAt },
      cookie: `novel_oauth_${attempt.id}=${attempt.browserSecret}; HttpOnly; SameSite=Lax; Path=/auth/callback; Max-Age=600` };
  }
  launch(ticket: string): string {
    this.#prune();
    const attempt = [...this.#attempts.values()].find(item => item.ticket !== null && equal(item.ticket, ticket));
    if (!attempt || attempt.status !== 'pending' || !attempt.authorizationUrl) throw new DomainError('ATTEMPT_EXPIRED', 'Sign in again.');
    const destination = attempt.authorizationUrl; attempt.ticket = null; attempt.authorizationUrl = null;
    return destination;
  }
  status(id: string) {
    this.#prune(); const attempt = this.#attempts.get(id);
    if (!attempt) throw new DomainError('ATTEMPT_EXPIRED', 'Sign in again.');
    return { attemptId: attempt.id, status: attempt.status, expiresAt: attempt.expiresAt };
  }
  cancel(id: string): void {
    const attempt = this.#attempts.get(id); if (!attempt) return;
    if (!['pending', 'completing'].includes(attempt.status)) return;
    this.auth.cancelAttempt(id); attempt.cancelRequested = true;
    if (attempt.status === 'pending') attempt.status = 'cancelled';
    attempt.ticket = null; attempt.authorizationUrl = null;
  }
  async cancelAndWait(id: string) {
    this.cancel(id); await this.#attempts.get(id)?.completion;
    return this.status(id);
  }
  async callback(url: URL, cookieHeader: string | undefined): Promise<string | undefined> {
    this.#prune();
    const state = url.searchParams.get('state');
    const attempt = state && [...this.#attempts.values()].find(item => equal(item.state, state));
    if (!attempt || attempt.status !== 'pending') return undefined;
    const cookies = (cookieHeader ?? '').split(';').map(item => item.trim());
    const matching = cookies.filter(item => item.startsWith(`novel_oauth_${attempt.id}=`));
    if (matching.length !== 1 || !equal(matching[0]!.slice(matching[0]!.indexOf('=') + 1), attempt.browserSecret)) return undefined;
    attempt.status = 'completing'; attempt.ticket = null; attempt.authorizationUrl = null;
    let finished!: () => void;
    attempt.completion = new Promise<void>(resolve => { finished = resolve; });
    try {
      const account = await this.auth.complete(attempt.id, url.href, this.#shutdown.signal);
      // A successful credential commit cannot be undone by a late cancel click.
      // Report the committed state; the user can explicitly sign out afterwards.
      attempt.status = 'authorized'; attempt.registrationId = account.registrationId;
    } catch { if (attempt.status === 'completing') attempt.status = attempt.cancelRequested ? 'cancelled' : 'failed'; }
    finally { finished(); }
    return `novel_oauth_${attempt.id}=; HttpOnly; SameSite=Lax; Path=/auth/callback; Max-Age=0`;
  }
  async logout(id: string) {
    await this.account(id);
    for (const attempt of this.#attempts.values()) if (attempt.registrationId === id) this.cancel(attempt.id);
    return this.auth.logout(id);
  }
  blockAccount(id: string): () => void {
    if (this.#blocked.has(id)) throw new DomainError('JOB_BUSY', 'Account is already signing out.');
    this.#blocked.add(id);
    for (const stop of this.#modelRequests.get(id) ?? []) stop.abort();
    return () => { this.#blocked.delete(id); };
  }
  close(): void { this.#shutdown.abort(); for (const id of this.#attempts.keys()) this.cancel(id); this.auth.close(); this.#attempts.clear(); }
  #prune(): void {
    for (const [id, attempt] of this.#attempts) {
      if (attempt.expiresAt <= this.now() && ['pending', 'completing'].includes(attempt.status)) {
        this.cancel(id); attempt.status = 'expired';
      }
      if (attempt.expiresAt + 600_000 <= this.now()) this.#attempts.delete(id);
    }
  }
}
