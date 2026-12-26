import { createHash } from 'node:crypto';

export type CopilotOAuthErrorCode = 'INVALID_INPUT' | 'CLIENT_NOT_CONFIGURED' | 'INVALID_CLIENT' |
  'DEVICE_FLOW_DISABLED' | 'INVALID_STATE' | 'ATTEMPT_LIMIT' | 'ATTEMPT_EXPIRED' | 'ACCESS_DENIED' |
  'IDENTITY_MISMATCH' | 'SIGN_IN_REQUIRED' | 'PROTOCOL_ERROR' | 'NETWORK' | 'TIMEOUT' | 'RATE_LIMITED' |
  'CANCELLED' | 'STORAGE_ERROR';
export class CopilotOAuthError extends Error {
  constructor(public readonly code: CopilotOAuthErrorCode) {
    super(`Copilot authorization failed: ${code}`); this.name = 'CopilotOAuthError';
  }
}
/** Server-only. Never return this state or its credentials through HTTP/model tools. */
export interface CopilotCredentials {
  accessToken: string; refreshToken: string | null; expiresAt: number | null;
  refreshExpiresAt: number | null; scopes: string[];
}
export interface CopilotRegistration {
  id: string; clientId: string; githubId: string; login: string; name: string | null;
  credentials: CopilotCredentials | null; refreshPending: boolean;
}
export interface CopilotAuthState {
  version: 1;
  /** Logout advances this durable fence so old device authorizations cannot revive credentials. */
  generation: number;
  accounts: CopilotRegistration[];
}
export interface CopilotAuthTransaction {
  read(): Promise<CopilotAuthState | undefined>;
  /** Prepare encryption first; check signal immediately before synchronous atomic COMMIT.
   * A successful commit must resolve even if cancellation arrives after the boundary. */
  write(state: CopilotAuthState, signal?: AbortSignal): Promise<void>;
}
export interface CopilotAuthStorage {
  /** Cross-process exclusive for the entire callback, including rotating refresh HTTP. */
  runExclusive<T>(operation: (transaction: CopilotAuthTransaction) => Promise<T>): Promise<T>;
}
export interface CopilotAuthorization {
  useAccessToken<T>(accountId: string, operation: (accessToken: string, signal: AbortSignal, metadata: CopilotTokenMetadata) => Promise<T>,
    signal?: AbortSignal, options?: CopilotAccessOptions): Promise<T>;
}
/** Actual issuer expiry. null means unknown, never a fabricated SDK lifetime. */
export interface CopilotTokenMetadata { expiresAt: number | null }
export interface CopilotAccessOptions { minimumValidityMs?: number }
export interface CopilotAccount {
  accountId: string; githubId: string; login: string; name: string | null;
  signedIn: boolean; needsSignIn: boolean; expiresAt: number | null;
}
export type CopilotAttemptStatus = 'pending' | 'polling' | 'authorized' | 'cancelled' | 'expired' | 'denied' | 'failed';
export interface CopilotDeviceAttempt {
  attemptId: string; status: CopilotAttemptStatus; userCode: string;
  verificationUri: 'https://github.com/login/device'; expiresAt: number;
  nextPollAt: number; intervalSeconds: number; accountId?: string; errorCode?: CopilotOAuthErrorCode;
}
export const copilotAccountId = (clientId: string, githubId: string): string =>
  `copilot-${createHash('sha256').update(`${clientId}:${githubId}`).digest('hex').slice(0, 32)}`;
export const copilotClientId = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value);
export const copilotText = (value: unknown, max = 8192): value is string => typeof value === 'string' &&
  value.length > 0 && value.length <= max && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value);
export const copilotToken = (value: unknown): value is string => copilotText(value) && /^[\x21-\x7e]+$/u.test(value);
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const shape = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(key => Object.hasOwn(v, key));
const expiry = (value: unknown): boolean => value === null || (Number.isSafeInteger(value) && Number(value) >= 0);
export function validateCopilotAuthState(value: unknown): asserts value is CopilotAuthState {
  const fail = (): never => { throw new CopilotOAuthError('STORAGE_ERROR'); };
  if (!object(value) || !shape(value, ['version', 'generation', 'accounts']) || value.version !== 1 ||
      !Number.isSafeInteger(value.generation) || Number(value.generation) < 0 || !Array.isArray(value.accounts) || value.accounts.length > 100) fail();
  const state = value as CopilotAuthState, ids = new Set<string>();
  for (const a of state.accounts) {
    if (!object(a) || !shape(a, ['id', 'clientId', 'githubId', 'login', 'name', 'credentials', 'refreshPending']) ||
        !copilotClientId(a.clientId) || typeof a.githubId !== 'string' || !/^[1-9][0-9]{0,15}$/u.test(a.githubId) ||
        !Number.isSafeInteger(Number(a.githubId)) || a.id !== copilotAccountId(a.clientId, a.githubId) || ids.has(a.id) ||
        !copilotText(a.login, 100) || (a.name !== null && !copilotText(a.name, 1024)) || typeof a.refreshPending !== 'boolean') fail();
    ids.add(a.id);
    const c = a.credentials;
    if (c !== null && (!object(c) || !shape(c, ['accessToken', 'refreshToken', 'expiresAt', 'refreshExpiresAt', 'scopes']) ||
        !copilotToken(c.accessToken) || (c.refreshToken !== null && !copilotToken(c.refreshToken)) ||
        !expiry(c.expiresAt) || !expiry(c.refreshExpiresAt) || (c.refreshToken === null && c.refreshExpiresAt !== null) ||
        !Array.isArray(c.scopes) || c.scopes.length > 100 || c.scopes.some(s => !copilotText(s, 256) || !/^[\x21\x23-\x2b\x2d-\x5b\x5d-\x7e]+$/u.test(s)))) fail();
  }
}
