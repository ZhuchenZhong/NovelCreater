/** Server-only credential state. Never serialize this shape into an HTTP response. */
export interface ChatGptCredentials {
  accessToken: string | null;
  refreshToken: string | null;
  idToken: string;
  nonce: string;
  expiresAt: number;
  scopes: string[];
}

export interface ChatGptRegistration {
  clientId: string;
  subject: string | null;
  email: string | null;
  name: string | null;
  credentials: ChatGptCredentials | null;
  /** Persisted before sending a rotating refresh; prevents replay after process failure. */
  refreshPending: boolean;
}

export interface ChatGptAuthState {
  version: 1;
  hostId: string;
  registrations: ChatGptRegistration[];
}

export interface ChatGptAuthTransaction {
  read(): Promise<ChatGptAuthState | undefined>;
  /**
   * Replace the entire protected record atomically, including rotating tokens.
   * When signal is supplied, finish asynchronous encryption/preparation first,
   * then check it immediately before starting the atomic commit. Cancellation
   * before that boundary must reject without committing. Once commit starts,
   * resolve its successful outcome even if signal is subsequently cancelled.
   */
  write(state: ChatGptAuthState, signal?: AbortSignal): Promise<void>;
}

/**
 * Must hold an exclusive cross-process lock for the entire callback, including HTTP.
 * read/write must use protected storage, return isolated objects, and never log secrets.
 * An in-memory mutex is suitable for tests only. Do not hold a main application DB
 * write transaction while waiting for OAuth HTTP; use a separate credential lock.
 */
export interface ChatGptAuthStorage {
  runExclusive<T>(operation: (transaction: ChatGptAuthTransaction) => Promise<T>): Promise<T>;
}

/** Trusted server transport capability. Never expose this callback through HTTP or model tools. */
export interface ChatGptAuthorization {
  useAccessToken<T>(registrationId: string, operation: (accessToken: string, signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T>;
}

/** Safe to expose to the local workbench. No raw tokens, auth URLs, or errors. */
export interface ChatGptAccount {
  registrationId: string;
  subject: string | null;
  email: string | null;
  name: string | null;
  signedIn: boolean;
  planEnabled: boolean;
  needsSignIn: boolean;
  expiresAt: number | null;
}

export type ChatGptOAuthErrorCode =
  | 'INVALID_INPUT' | 'INVALID_STATE' | 'ATTEMPT_EXPIRED' | 'ATTEMPT_LIMIT'
  | 'ACCESS_DENIED' | 'INVALID_CLIENT' | 'INVALID_GRANT' | 'INVALID_ID_TOKEN'
  | 'IDENTITY_MISMATCH' | 'SIGN_IN_REQUIRED' | 'PLAN_USAGE_DISABLED'
  | 'DISCOVERY_INVALID' | 'PROTOCOL_ERROR' | 'NETWORK' | 'TIMEOUT'
  | 'CANCELLED' | 'STORAGE_ERROR';

export class ChatGptOAuthError extends Error {
  constructor(public readonly code: ChatGptOAuthErrorCode) {
    super(`ChatGPT authorization failed: ${code}`);
    this.name = 'ChatGptOAuthError';
  }
}
