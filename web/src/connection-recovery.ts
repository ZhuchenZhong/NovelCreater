import { ApiError, messageOf } from './api';

export interface ConnectionRecoveryView<Expectation> {
  connectionId: string; kind: 'api' | 'chatgpt' | 'copilot' | null; missing: boolean;
  reason: 'terminal' | 'archived' | 'running' | 'unsupported' | 'present' | null;
  identity: 'partial' | 'unknown'; expectation: Expectation;
  latest: { requestId: string; source: string; mode: string; modelId: string; protocol: string; revision: number | null } | null;
  choices: { id: string; displayName: string; modelId: string; version: number; endpoint: string | null }[];
}

export function connectionRecoveryError(error: unknown) {
  return error instanceof ApiError ? `${messageOf(error)}（${error.code}）` : messageOf(error);
}
