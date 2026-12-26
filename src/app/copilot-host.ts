import type { CopilotOAuthService } from '../auth/copilot-oauth.js';
import { CopilotOAuthError, type CopilotAccount, type CopilotAuthorization, type CopilotDeviceAttempt } from '../auth/copilot-types.js';
import { DomainError } from '../core/domain.js';
import { CopilotCleanupError } from '../agent/copilot-runtime-compat.js';
import { copilotPublicText, isCopilotAccount, type CopilotConnectionStore } from './copilot-connections.js';

export type CopilotAuthHost = Pick<CopilotOAuthService, 'begin' | 'status' | 'poll' | 'cancelAndWait' | 'listAccounts' | 'logout' | 'close' | 'useAccessToken'>;
export interface CopilotModelChoice { id: string; displayName: string; supportsVision?: boolean | null }
export interface CopilotWorkbenchAccount extends CopilotAccount { experimental: true; needsConsent: boolean }
export interface CopilotConsent { experimental: true; subscriptionUsage: true }
type Catalog = (accountId: string, signal?: AbortSignal) => Promise<readonly { id: string; name: string; supportsVision?: boolean | null }[]>;
function stopped(): never { throw new DomainError('CANCELLED', 'Copilot operation stopped.'); }
function safe(error: unknown): Error {
  if (error instanceof DomainError || error instanceof CopilotOAuthError) return error;
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  const accepted = ['AUTH_REQUIRED', 'RATE_LIMITED', 'QUOTA_EXCEEDED', 'NETWORK', 'TIMEOUT', 'CANCELLED', 'PROTOCOL_ERROR', 'RUNTIME_INCOMPATIBLE'];
  return new DomainError(accepted.includes(String(code)) ? String(code) : 'PROVIDER_ERROR', 'Copilot service could not complete the operation.');
}
async function cancellable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      abort = () => reject(new DomainError('CANCELLED', 'Copilot operation stopped.'));
      signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) abort();
    })]);
  } finally { if (abort) signal.removeEventListener('abort', abort); }
}

/** Browser-facing account boundary. Device secrets remain exclusively in the OAuth service. */
export class CopilotHost {
  readonly #shutdown = new AbortController();
  readonly #blocked = new Set<string>();
  readonly #operations = new Map<string, Set<AbortController>>();
  readonly #catalogs = new Map<string, Set<Promise<unknown>>>();
  readonly #catalogFailures = new Map<string, Error>();
  readonly authorization: CopilotAuthorization;
  constructor(readonly auth: CopilotAuthHost, readonly connections: CopilotConnectionStore, readonly listModels: Catalog) {
    // Existing sessions also obey blockAccount, including the interval before logout reaches storage.
    this.authorization = { useAccessToken: async (id, operation, signal, options) => {
      const active = this.#start(id, signal);
      try {
        this.#requireConsent(id);
        return await this.auth.useAccessToken(id, async (token, accountSignal, metadata) => {
          const combined = AbortSignal.any([active.signal, accountSignal]); this.assertAvailable(id, combined); this.#requireConsent(id);
          const result = await operation(token, combined, metadata); this.assertAvailable(id, combined); return result;
        }, active.signal, options);
      } finally { active.finish(); }
    } };
  }
  assertAvailable(id: string, signal?: AbortSignal): void {
    if (this.#shutdown.signal.aborted || signal?.aborted) stopped();
    if (this.#blocked.has(id)) throw new DomainError('SIGN_IN_REQUIRED', 'Account is signing out.');
  }
  #requireConsent(id: string): void {
    if (this.connections.needsConsent(id)) throw new DomainError('EXPERIMENTAL_REQUIRED', 'Confirm experimental subscription use first.');
  }
  #start(id: string, signal?: AbortSignal) {
    this.assertAvailable(id, signal);
    const stop = new AbortController(), active = this.#operations.get(id) ?? new Set<AbortController>();
    active.add(stop); this.#operations.set(id, active);
    return { signal: AbortSignal.any([stop.signal, this.#shutdown.signal, ...(signal ? [signal] : [])]),
      finish: () => { active.delete(stop); if (!active.size) this.#operations.delete(id); } };
  }
  async accounts(): Promise<CopilotWorkbenchAccount[]> {
    const accounts = await this.auth.listAccounts();
    return accounts.map(({ accountId, githubId, login, name, signedIn, needsSignIn, expiresAt }) => ({
      accountId, githubId, login, name, signedIn, needsSignIn, expiresAt, experimental: true,
      needsConsent: this.connections.needsConsent(accountId),
    }));
  }
  async account(id: string): Promise<CopilotWorkbenchAccount> {
    if (!isCopilotAccount(id)) throw new DomainError('ACCOUNT_NOT_FOUND', 'Copilot account missing.');
    const result = (await this.accounts()).find(account => account.accountId === id);
    if (!result) throw new DomainError('ACCOUNT_NOT_FOUND', 'Copilot account missing.');
    return result;
  }
  async acknowledge(id: string, input: CopilotConsent): Promise<CopilotWorkbenchAccount> {
    if (!input || Object.keys(input).length !== 2 || input.experimental !== true || input.subscriptionUsage !== true) {
      throw new DomainError('EXPERIMENTAL_REQUIRED', 'Explicit experimental subscription consent is required.');
    }
    this.assertAvailable(id); const account = await this.account(id); this.assertAvailable(id);
    if (!account.signedIn || account.needsSignIn) throw new DomainError('SIGN_IN_REQUIRED', 'Sign in required.');
    this.connections.acknowledge(id); return { ...account, needsConsent: false };
  }
  async models(id: string, signal?: AbortSignal): Promise<CopilotModelChoice[]> {
    const active = this.#start(id, signal);
    try {
      const account = await cancellable(this.account(id), active.signal); this.assertAvailable(id, active.signal);
      if (!account.signedIn || account.needsSignIn) throw new DomainError('SIGN_IN_REQUIRED', 'Sign in required.');
      this.#requireConsent(id);
      const request = this.listModels(id, active.signal), catalog = this.#catalogs.get(id) ?? new Set<Promise<unknown>>();
      catalog.add(request); this.#catalogs.set(id, catalog);
      const settled = () => { catalog.delete(request); if (!catalog.size) this.#catalogs.delete(id); };
      void request.then(settled, error => {
        // Cancellation may finish the public request before the SDK's finally has
        // confirmed runtime exit. Retain the original promise for logout/close.
        // A catalog 500 or unclassified SDK failure can still have a completely
        // successful finally. Only the helper's explicit cleanup failure is sticky.
        if (error instanceof CopilotCleanupError) {
          this.#catalogFailures.set(id, new DomainError('PROVIDER_ERROR', 'Copilot directory cleanup could not be confirmed.'));
        }
        settled();
      });
      const raw = await cancellable(request, active.signal); this.assertAvailable(id, active.signal);
      const ids = new Set<string>();
      if (!Array.isArray(raw) || raw.length > 1000) throw new DomainError('PROTOCOL_ERROR', 'Invalid Copilot model directory.');
      return raw.map(item => {
        if (!item || !copilotPublicText(item.id, 200) || !copilotPublicText(item.name, 500) || ids.has(item.id)) throw new DomainError('PROTOCOL_ERROR', 'Invalid Copilot model directory.');
        ids.add(item.id); return { id: item.id, displayName: item.name, ...(item.supportsVision === undefined ? {} : { supportsVision: typeof item.supportsVision === 'boolean' ? item.supportsVision : null }) };
      });
    } catch (error) { throw safe(error); } finally { active.finish(); }
  }
  async begin(input: { accountId?: string } = {}, signal?: AbortSignal): Promise<CopilotDeviceAttempt> {
    this.assertAvailable(input?.accountId ?? '', signal);
    return this.auth.begin(input, AbortSignal.any([this.#shutdown.signal, ...(signal ? [signal] : [])]));
  }
  status(id: string): CopilotDeviceAttempt { return this.auth.status(id); }
  async poll(id: string, signal?: AbortSignal): Promise<CopilotDeviceAttempt> {
    if (this.#shutdown.signal.aborted) stopped();
    return this.auth.poll(id, AbortSignal.any([this.#shutdown.signal, ...(signal ? [signal] : [])]));
  }
  cancelAndWait(id: string): Promise<CopilotDeviceAttempt> { return this.auth.cancelAndWait(id); }
  blockAccount(id: string): () => void {
    if (this.#blocked.has(id)) throw new DomainError('JOB_BUSY', 'Account is already signing out.');
    this.#blocked.add(id);
    for (const stop of this.#operations.get(id) ?? []) stop.abort();
    let released = false;
    return () => { if (!released) { released = true; this.#blocked.delete(id); } };
  }
  async logout(id: string): Promise<{ localCleared: true; remoteRevocationConfirmed: false }> {
    const release = this.#blocked.has(id) ? undefined : this.blockAccount(id);
    try {
      await this.account(id); const result = await this.auth.logout(id);
      await this.drain(id); return result;
    } finally { release?.(); }
  }
  /** Call after account block or close; waits for original SDK catalog cleanup, not its cancelled UI race. */
  async drain(accountId?: string): Promise<void> {
    for (;;) {
      const pending = accountId === undefined ? [...this.#catalogs.values()].flatMap(set => [...set]) : [...this.#catalogs.get(accountId) ?? []];
      if (!pending.length) break;
      await Promise.allSettled(pending);
    }
    const failure = accountId === undefined ? this.#catalogFailures.values().next().value : this.#catalogFailures.get(accountId);
    if (failure) throw failure;
  }
  close(): void { this.#shutdown.abort(); this.auth.close(); }
}
