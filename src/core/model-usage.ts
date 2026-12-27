import { DomainError } from './domain.js';
import { validateBillingContext } from '../billing/domain.js';
import type { BillingContext } from '../billing/types.js';

/** Provider-reported token counts, or zero when the runtime proves inference
 * never started. Cached/reasoning counts are subsets, never added twice. */
export type ModelUsage = { status: 'unknown' } | {
  status: 'known'; inputTokens: number; outputTokens: number;
  cachedInputTokens: number | null; reasoningTokens: number | null;
};
export type ModelErrorCode = 'AUTH_REQUIRED' | 'RATE_LIMITED' | 'QUOTA_EXCEEDED' | 'CONTEXT_LIMIT' |
  'INVALID_REQUEST' | 'NETWORK' | 'TIMEOUT' | 'CANCELLED' | 'PROVIDER_ERROR' | 'PROTOCOL_ERROR' | 'BUDGET_EXCEEDED';
export interface ModelRequestOutcome {
  status: 'succeeded' | 'failed' | 'cancelled';
  usage: ModelUsage;
  errorCode: ModelErrorCode | null;
}
export interface ModelRequestMetadata {
  connectionId: string; modelId: string;
  protocol: 'openai-completions' | 'openai-responses' | 'copilot-sdk';
  billing?: BillingContext;
}
export interface ModelBudget {
  /** All attempts count, including failures and requests left pending after a crash. */
  maxRequests: number;
  /** Stop before another request after this observed total; one request can overshoot. */
  maxTotalTokens?: number;
  unknownUsagePolicy: 'stop' | 'allow-with-request-cap';
}
export const DEFAULT_MODEL_BUDGET: ModelBudget = { maxRequests: 1000, unknownUsagePolicy: 'stop' };
export interface ModelRequest extends ModelRequestMetadata {
  id: string; projectId: string; jobId: string; chapter: number;
  candidateId: string | null; phase: 'draft' | 'check' | 'revise' | 'intent';
  status: 'pending' | 'settled'; outcome: ModelRequestOutcome | null;
  createdAt: number; finishedAt: number | null;
}
export interface ModelUsageSummary {
  totalRequests: number; pendingRequests: number; unknownRequests: number;
  knownInputTokens: number; knownOutputTokens: number;
}

export type WritingStage = 'creation' | 'planning' | 'writing' | 'review' | 'other';
export type StageUsage = Partial<Record<WritingStage, ModelUsageSummary>>;
export function writingStage(operation: unknown): WritingStage {
  switch (operation) {
    case 'organize': case 'design': return 'creation';
    case 'book-intent': case 'plan': case 'replan': return 'planning';
    case 'draft': case 'revise': return 'writing';
    case 'review': return 'review';
    default: return 'other';
  }
}
export const emptyUsage = (): ModelUsageSummary => ({
  totalRequests: 0, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 0, knownOutputTokens: 0,
});
export function totalStageUsage(stages: StageUsage): ModelUsageSummary {
  const total = emptyUsage();
  for (const usage of Object.values(stages)) {
    for (const key of Object.keys(total) as (keyof ModelUsageSummary)[]) total[key] += usage[key];
  }
  return total;
}

function object(value: unknown, required: string[], optional: string[] = []): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => [...required, ...optional].includes(key));
}
const count = (value: unknown, max = 1_000_000_000): value is number => Number.isSafeInteger(value) && Number(value) >= 0 && Number(value) <= max;
export function validateModelBudget(value: unknown): asserts value is ModelBudget {
  if (!object(value, ['maxRequests', 'unknownUsagePolicy'], ['maxTotalTokens']) ||
    !count(value.maxRequests, 1_000_000) || value.maxRequests < 1 ||
    typeof value.unknownUsagePolicy !== 'string' || !['stop', 'allow-with-request-cap'].includes(value.unknownUsagePolicy) ||
    (value.maxTotalTokens !== undefined && (!count(value.maxTotalTokens, Number.MAX_SAFE_INTEGER) || Number(value.maxTotalTokens) < 1))) {
    throw new DomainError('INVALID_MODEL_BUDGET', 'Provide a positive request cap and an explicit unknown-usage policy.');
  }
}
export function validateModelMetadata(value: unknown): asserts value is ModelRequestMetadata {
  const text = (v: unknown) => typeof v === 'string' && v.trim().length > 0 && v.length <= 200 && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(v);
  if (!object(value, ['connectionId', 'modelId', 'protocol'], ['billing']) || !text(value.connectionId) || !text(value.modelId) ||
    typeof value.protocol !== 'string' || !['openai-completions', 'openai-responses', 'copilot-sdk'].includes(value.protocol)) {
    throw new DomainError('INVALID_MODEL_METADATA', 'Only connection ID, model ID and supported protocol are recorded.');
  }
  if (value.billing !== undefined) {
    try { validateBillingContext(value.billing); if (value.billing.pricing && value.billing.pricing.modelId !== value.modelId) throw new Error(); }
    catch { throw new DomainError('INVALID_MODEL_METADATA', 'Billing snapshot does not match the configured request.'); }
  }
}
export function normalizeModelOutcome(value: unknown): ModelRequestOutcome {
  const invalid = () => { throw new DomainError('INVALID_MODEL_OUTCOME', 'Model outcome must contain only sanitized status and valid usage counts.'); };
  if (!object(value, ['status', 'usage', 'errorCode'])) return invalid();
  const errorCodes: ModelErrorCode[] = ['AUTH_REQUIRED', 'RATE_LIMITED', 'QUOTA_EXCEEDED', 'CONTEXT_LIMIT', 'INVALID_REQUEST', 'NETWORK', 'TIMEOUT', 'CANCELLED', 'PROVIDER_ERROR', 'PROTOCOL_ERROR', 'BUDGET_EXCEEDED'];
  if (typeof value.status !== 'string' || !['succeeded', 'failed', 'cancelled'].includes(value.status) ||
    (value.status === 'succeeded' ? value.errorCode !== null : !errorCodes.includes(value.errorCode as ModelErrorCode)) ||
    (value.status === 'cancelled' && value.errorCode !== 'CANCELLED')) return invalid();
  const u = value.usage;
  let usage: ModelUsage;
  if (object(u, ['status']) && u.status === 'unknown') usage = { status: 'unknown' };
  else if (object(u, ['status', 'inputTokens', 'outputTokens', 'cachedInputTokens', 'reasoningTokens']) && u.status === 'known' &&
    count(u.inputTokens) && count(u.outputTokens) &&
    (u.cachedInputTokens === null || (count(u.cachedInputTokens) && u.cachedInputTokens <= u.inputTokens)) &&
    (u.reasoningTokens === null || (count(u.reasoningTokens) && u.reasoningTokens <= u.outputTokens))) {
    usage = { status: 'known', inputTokens: u.inputTokens, outputTokens: u.outputTokens, cachedInputTokens: u.cachedInputTokens, reasoningTokens: u.reasoningTokens };
  } else return invalid();
  return { status: value.status as ModelRequestOutcome['status'], usage, errorCode: value.errorCode as ModelErrorCode | null };
}
/** Trusted host's final outbound image, never a model-controlled permission. */
export interface ModelRequestPreparation { image?: { scopeId: string; readId: string; viewHash: string }; output?: import('../submissions/types.js').ModelSubmissionBinding }
