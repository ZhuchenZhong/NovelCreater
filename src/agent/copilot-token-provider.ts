import type { GitHubTokenProvider } from '@github/copilot-sdk';
import type { CopilotAuthorization } from '../auth/copilot-types.js';
import { CopilotProviderError, copilotErrorCode } from './copilot-request-handler.js';

/** The fixed runtime refreshes at one hour; never fabricate a longer lifetime. */
export const COPILOT_TOKEN_MINIMUM_MS = 3_601_000;
export function createCopilotTokenProvider(accountId: string, sessionId: string, authorization: CopilotAuthorization,
  signal: AbortSignal, now: () => number = Date.now): GitHubTokenProvider {
  return async request => {
    if (signal.aborted) return { kind: 'cancelled' };
    if (request.host !== 'https://github.com' || request.sessionId !== sessionId || !['initial', 'refresh'].includes(request.reason)) throw new CopilotProviderError('PROTOCOL_ERROR');
    try {
      return await authorization.useAccessToken(accountId, async (accessToken, currentSignal, metadata) => {
        if (signal.aborted || currentSignal.aborted) return { kind: 'cancelled' } as const;
        const expiresIn = metadata?.expiresAt === null || metadata?.expiresAt === undefined ? NaN : Math.floor((metadata.expiresAt - now()) / 1000);
        if (!Number.isSafeInteger(expiresIn) || expiresIn <= 3600) throw new CopilotProviderError('AUTH_REQUIRED');
        return { kind: 'token', accessToken, expiresIn } as const;
      }, signal, { minimumValidityMs: COPILOT_TOKEN_MINIMUM_MS });
    } catch (error) {
      if (signal.aborted) return { kind: 'cancelled' };
      throw new CopilotProviderError(copilotErrorCode(error));
    }
  };
}
