import { createHash } from 'node:crypto';
import { DomainError } from '../core/domain.js';
import { normalizeModelOutcome } from '../core/model-usage.js';
import { validateImageTarget } from '../images/domain.js';
import type { ModelRequestOutcome, ModelUsage } from '../core/model-usage.js';
import type { BillingContext, BillingContextV2, BillingCost, BillingObservationInput, BillingObservationInputV2,
  ImageBillingObservationInput, BillingObservation, BillingSnapshot, BillingSnapshotV1, BillingSnapshotV2, BillingSnapshotV3, BillingSnapshotV4, BillingSnapshotV5, BillingSnapshotV6, BillingSnapshotV9, BillingSnapshotV10, BillingSnapshotV11, PriceSnapshot, ImagePriceSnapshot } from './types.js';

export const BILLING_OBSERVATION_LIMIT = 128;
/** Serialized input only; stored identity/time fields are additional. */
export const BILLING_IMAGE_OBSERVATION_MAX_BYTES = 4096;
export const BILLING_SOURCES = ['custom-api', 'openrouter', 'chatgpt', 'copilot', 'legacy'] as const;
export const BILLING_OPERATIONS = ['organize', 'design', 'plan', 'replan', 'draft', 'review', 'revise', 'book-intent'] as const;
export function billingFail(code = 'INVALID_BILLING_DATA'): never { throw new DomainError(code, 'Billing data is invalid or conflicts with an existing request.'); }
export const billingStable = (value: unknown): string => Array.isArray(value) ? `[${value.map(billingStable).join(',')}]`
  : value !== null && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${billingStable((value as Record<string, unknown>)[key])}`).join(',')}}` : JSON.stringify(value);
export const billingHash = (value: unknown): string => createHash('sha256').update(billingStable(value)).digest('hex');
export function billingObject(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value)); }
export function billingKeys(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  if (!billingObject(value) || required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) billingFail();
}
export function billingText(value: unknown, max = 256): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || [...value].length > max || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(value)) billingFail();
}
export function billingInteger(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): asserts value is number {
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) billingFail();
}
/** Canonical decimal, at most 18 integer/36 fractional digits. Never rounds a source value. */
export function normalizeDecimal(raw: string): string {
  if (typeof raw !== 'string' || raw.length > 128 || !/^(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d{1,3})?$/.test(raw)) billingFail('INVALID_BILLING_AMOUNT');
  const [coefficient = '', power = '0'] = raw.toLowerCase().split('e');
  const exponent = Number(power); if (Math.abs(exponent) > 100) billingFail('INVALID_BILLING_AMOUNT');
  const [integer = '', fraction = ''] = coefficient.split('.');
  const digits = integer + fraction; const position = integer.length + exponent;
  const whole = (position <= 0 ? '0' : position >= digits.length ? digits + '0'.repeat(position - digits.length) : digits.slice(0, position)).replace(/^0+(?=\d)/, '');
  const tail = (position <= 0 ? '0'.repeat(-position) + digits : position >= digits.length ? '' : digits.slice(position)).replace(/0+$/, '');
  if (whole.length > 18 || tail.length > 36) billingFail('INVALID_BILLING_AMOUNT');
  return tail ? `${whole}.${tail}` : whole;
}
const SCALE = 10n ** 36n;
export function decimalUnits(value: string): bigint { const [whole = '0', tail = ''] = normalizeDecimal(value).split('.'); return BigInt(whole) * SCALE + BigInt(tail.padEnd(36, '0')); }
export function decimalString(value: bigint): string { const whole = value / SCALE, tail = (value % SCALE).toString().padStart(36, '0').replace(/0+$/, ''); return `${whole}${tail ? `.${tail}` : ''}`; }

export function validatePriceSnapshot(value: unknown): asserts value is PriceSnapshot {
  billingKeys(value, ['source', 'modelId', 'fetchedAt', 'pricing']);
  if (value.source !== 'openrouter-models' || !billingObject(value.pricing)) billingFail();
  billingText(value.modelId, 200); billingInteger(value.fetchedAt);
  let nodes = 0;
  const visit = (item: unknown, depth: number): void => {
    if (++nodes > 2048 || depth > 8) billingFail();
    if (item === null || typeof item === 'boolean') return;
    if (typeof item === 'number') { if (!Number.isFinite(item)) billingFail(); return; }
    if (typeof item === 'string') { if (item.length > 2000 || /[\u0000\ud800-\udfff]/u.test(item)) billingFail(); return; }
    if (Array.isArray(item)) { if (item.length > 128) billingFail(); item.forEach(child => visit(child, depth + 1)); return; }
    if (!billingObject(item)) billingFail();
    for (const [key, child] of Object.entries(item)) { billingText(key, 100); if (['__proto__', 'constructor', 'prototype'].includes(key)) billingFail(); visit(child, depth + 1); }
  };
  visit(value.pricing, 0); if (Buffer.byteLength(JSON.stringify(value)) > 24_000) billingFail();
}
export function validateBillingContext(value: unknown): asserts value is BillingContext {
  billingKeys(value, ['source', 'mode', 'displayName', 'revision'], ['activity', 'pricing']);
  if (!BILLING_SOURCES.includes(value.source as never) || !['api', 'subscription', 'unknown'].includes(String(value.mode))) billingFail();
  billingText(value.displayName, 200); if (value.revision !== null) billingInteger(value.revision, 1);
  if ((value.source === 'chatgpt' || value.source === 'copilot') && value.mode !== 'subscription' || (value.source === 'openrouter' || value.source === 'custom-api') && value.mode !== 'api' || value.source === 'legacy' && value.mode !== 'unknown') billingFail();
  if (value.activity !== undefined) {
    billingKeys(value.activity, ['operation'], ['creationStage', 'checkKind']);
    if (!BILLING_OPERATIONS.includes(value.activity.operation as never)) billingFail();
    if (value.activity.creationStage !== undefined && (value.activity.operation !== 'design' || !['direction', 'foundation', 'architecture', 'review'].includes(String(value.activity.creationStage)))) billingFail();
    if (value.activity.checkKind !== undefined && (value.activity.operation !== 'review' || !['continuity', 'state', 'style'].includes(String(value.activity.checkKind)))) billingFail();
  }
  if (value.pricing !== undefined) { if (value.source !== 'openrouter') billingFail(); validatePriceSnapshot(value.pricing); }
}
export function validateImagePriceSnapshot(value: unknown): asserts value is ImagePriceSnapshot {
  billingKeys(value, ['source', 'modelId', 'fetchedAt', 'providerTag', 'providerName', 'pricing']);
  if (value.source !== 'openrouter-image-endpoints') billingFail();
  billingText(value.modelId, 200); billingInteger(value.fetchedAt); billingText(value.providerName, 200);
  if (typeof value.providerTag !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,99}$/u.test(value.providerTag)
    || !Array.isArray(value.pricing) || value.pricing.length > 128) billingFail();
  for (const line of value.pricing) {
    billingKeys(line, ['billable', 'unit', 'costUsd', 'rawCostUsd'], ['variant']);
    billingText(line.billable, 100); billingText(line.unit, 100); if (line.variant !== undefined) billingText(line.variant, 100);
    if (typeof line.costUsd !== 'string' || typeof line.rawCostUsd !== 'string' || normalizeDecimal(line.rawCostUsd) !== line.costUsd) billingFail();
  }
  if (Buffer.byteLength(JSON.stringify(value)) > 64_000) billingFail();
}
/** Separate from the unchanged writing metadata validator. */
export function validateBillingContextV2(value: unknown): asserts value is BillingContextV2 {
  billingKeys(value, ['source', 'mode', 'displayName', 'revision'], ['activity', 'pricing']);
  const { pricing, ...base } = value; validateBillingContext(base);
  if (value.source === 'legacy' || value.revision === null) billingFail();
  if (pricing !== undefined) {
    if (value.source !== 'openrouter') billingFail();
    if (billingObject(pricing) && pricing.source === 'openrouter-image-endpoints') validateImagePriceSnapshot(pricing);
    else validatePriceSnapshot(pricing);
  }
}
export function normalizeBillingObservation(value: unknown): BillingObservationInput {
  billingKeys(value, ['source'], ['generationId', 'actualModel', 'upstreamProvider', 'cost', 'costError', 'usage', 'cachedWriteTokens']);
  if (!['response-header', 'response-usage', 'generation'].includes(String(value.source))) billingFail();
  for (const key of ['actualModel', 'upstreamProvider']) if (value[key] !== undefined) billingText(value[key], 200);
  if (value.generationId !== undefined && (typeof value.generationId !== 'string' || !/^gen-[0-9A-Za-z-]{1,124}$/.test(value.generationId))) billingFail();
  if (value.source === 'generation' && value.generationId === undefined) billingFail();
  if (value.source === 'response-header' && (value.generationId === undefined || Object.keys(value).some(key => !['source', 'generationId'].includes(key)))) billingFail();
  if (value.cost !== undefined) { billingKeys(value.cost, ['currency', 'amount']); if (value.cost.currency !== 'USD' || typeof value.cost.amount !== 'string' || normalizeDecimal(value.cost.amount) !== value.cost.amount || value.costError !== undefined) billingFail(); }
  if (value.costError !== undefined && !['not-reported', 'invalid'].includes(String(value.costError))) billingFail();
  if (value.usage !== undefined) normalizeModelOutcome({ status: 'succeeded', errorCode: null, usage: value.usage });
  if (value.cachedWriteTokens !== undefined) {
    billingInteger(value.cachedWriteTokens, 0, 1_000_000_000);
    const usage = value.usage as ModelUsage | undefined; if (usage?.status === 'known' && value.cachedWriteTokens > usage.inputTokens) billingFail();
  }
  if (Buffer.byteLength(JSON.stringify(value)) > 4096) billingFail();
  // Optional undefined properties are legal for TypeScript callers but are not
  // JSON fields. Hash the same normalized value that persistence can retain.
  return JSON.parse(JSON.stringify(value)) as BillingObservationInput;
}
export function validateBillingSnapshotV1(value: unknown): asserts value is BillingSnapshotV1 {
  billingKeys(value, ['version', 'id', 'projectId', 'projectTitle', 'jobId', 'connectionId', 'modelId', 'protocol', 'chapter', 'candidateId', 'phase', 'createdAt', 'billing']);
  if (value.version !== 'billing-request-v1' || !['openai-completions', 'openai-responses', 'copilot-sdk'].includes(String(value.protocol)) || !['draft', 'check', 'revise', 'intent'].includes(String(value.phase))) billingFail();
  for (const field of ['id', 'projectId', 'jobId', 'connectionId', 'modelId']) billingText(value[field], 200);
  billingText(value.projectTitle, 400); if (value.candidateId !== null) billingText(value.candidateId, 200);
  billingInteger(value.chapter, 1); billingInteger(value.createdAt); validateBillingContext(value.billing);
  if ((value.phase === 'intent') !== (value.billing.activity?.operation === 'book-intent') || value.phase === 'intent' && value.candidateId !== null) billingFail();
  if (value.billing.pricing && value.billing.pricing.modelId !== value.modelId) billingFail();
}
export function validateBillingSnapshotV2(value: unknown): asserts value is BillingSnapshotV2 {
  billingKeys(value, ['version', 'id', 'projectId', 'projectTitle', 'subject', 'connectionId', 'modelId', 'protocol', 'createdAt', 'billing']);
  if (value.version !== 'billing-request-v2') billingFail();
  for (const field of ['id', 'projectId', 'connectionId', 'modelId']) billingText(value[field], 200);
  billingText(value.projectTitle, 400); billingInteger(value.createdAt); validateBillingContextV2(value.billing);
  billingKeys(value.subject, ['kind', 'taskId', 'attemptId', 'stage', 'target']);
  if (value.subject.kind !== 'image-task' || !['brief', 'generate', 'review'].includes(String(value.subject.stage))) billingFail();
  billingText(value.subject.taskId, 200); billingText(value.subject.attemptId, 200); validateImageTarget(value.subject.target);
  if (value.subject.target.projectId !== value.projectId) billingFail();
  const generation = value.subject.stage === 'generate';
  if (generation) {
    if (!['openrouter-images', 'openai-images'].includes(String(value.protocol)) || value.billing.activity !== undefined
      || value.protocol === 'openrouter-images' && value.billing.source !== 'openrouter'
      || value.protocol === 'openai-images' && value.billing.source !== 'custom-api'
      || value.billing.pricing !== undefined && value.billing.pricing.source !== 'openrouter-image-endpoints') billingFail();
  } else {
    if (!['openai-completions', 'openai-responses', 'copilot-sdk'].includes(String(value.protocol))
      || value.protocol === 'copilot-sdk' && value.billing.source !== 'copilot'
      || value.billing.source === 'copilot' && value.protocol !== 'copilot-sdk'
      || value.billing.source === 'chatgpt' && value.protocol !== 'openai-responses'
      || value.billing.pricing !== undefined && value.billing.pricing.source !== 'openrouter-models') billingFail();
  }
  if (value.billing.pricing && value.billing.pricing.modelId !== value.modelId) billingFail();
}
export function validateBillingSnapshot(value: unknown): asserts value is BillingSnapshot {
  if (!billingObject(value)) billingFail();
  if (value.version === 'billing-request-v1') validateBillingSnapshotV1(value);
  else if (value.version === 'billing-request-v2') validateBillingSnapshotV2(value);
  else if (value.version === 'billing-request-v3') validateBillingSnapshotV3(value);
  else if (value.version === 'billing-request-v4') validateBillingSnapshotV4(value);
  else if (value.version === 'billing-request-v5') validateBillingSnapshotV5(value);
  else if (value.version === 'billing-request-v6') validateBillingSnapshotV6(value);
  else if (value.version === 'billing-request-v9') validateBillingSnapshotV9(value);
  else if (value.version === 'billing-request-v10') validateBillingSnapshotV10(value);
  else if (value.version === 'billing-request-v11') validateBillingSnapshotV11(value);
  else if (value.version === 'billing-request-v7' || value.version === 'billing-request-v8') {
    billingKeys(value, ['version', 'id', 'projectId', 'projectTitle', 'jobId', 'connectionId', 'modelId', 'protocol', 'chapter', 'candidateId', 'phase', 'createdAt', 'billing', 'repair']);
    const { repair, ...writing } = value;
    validateBillingSnapshotV1({ ...writing, version: 'billing-request-v1' });
    billingKeys(repair, ['stage', 'scopeId', 'scopeHash', 'bindingHash', ...(value.version === 'billing-request-v8' ? ['retry'] : [])]);
    if (!['apply','verify'].includes(String(repair.stage)) || value.phase === 'intent'
      || (repair.stage === 'verify' ? value.phase !== 'check' : !['draft','revise'].includes(String(value.phase)))) billingFail();
    billingText(repair.scopeId, 200);
    for (const field of ['scopeHash','bindingHash']) if (typeof repair[field] !== 'string' || !/^[a-f0-9]{64}$/u.test(repair[field] as string)) billingFail();
    if (value.version === 'billing-request-v8') {
      if (repair.stage !== 'verify' || value.phase !== 'check' || value.candidateId === null) billingFail();
      billingKeys(repair.retry, ['attempt', 'previousPassId', 'previousPassHash', 'previousResultSetHash']);
      if (repair.retry.attempt !== 1 && repair.retry.attempt !== 2) billingFail();
      billingText(repair.retry.previousPassId, 200);
      for (const field of ['previousPassHash', 'previousResultSetHash'])
        if (typeof repair.retry[field] !== 'string' || !/^[a-f0-9]{64}$/u.test(repair.retry[field] as string)) billingFail();
    }
  }
  else billingFail();
}
export function validateBillingSnapshotV3(value: unknown): asserts value is BillingSnapshotV3 {
  billingKeys(value, ['version', 'id', 'projectId', 'projectTitle', 'subject', 'connectionId', 'modelId', 'protocol', 'createdAt', 'billing']);
  if (value.version !== 'billing-request-v3') billingFail();
  for (const field of ['id', 'projectId', 'connectionId', 'modelId']) billingText(value[field], 200);
  billingText(value.projectTitle, 400); billingInteger(value.createdAt); validateBillingContext(value.billing);
  billingKeys(value.subject, ['kind', 'taskId', 'attemptId', 'stage', 'basisHash', 'unitId', 'unitHash', 'bindingHash', 'policyHash'], ['materialApplication']);
  if (Object.hasOwn(value.subject, 'materialApplication')) validateMaterialApplicationBilling(value.subject.materialApplication);
  if (value.subject.kind !== 'book-review' || value.subject.stage !== 'leaf' || value.subject.attemptId !== value.id) billingFail();
  billingText(value.subject.taskId, 200); billingText(value.subject.unitId, 256);
  for (const field of ['basisHash', 'unitHash', 'bindingHash', 'policyHash']) if (typeof value.subject[field] !== 'string' || !/^[a-f0-9]{64}$/.test(value.subject[field] as string)) billingFail();
  if (!['openai-completions', 'openai-responses', 'copilot-sdk'].includes(String(value.protocol))
    || value.protocol === 'copilot-sdk' && value.billing.source !== 'copilot'
    || value.billing.source === 'copilot' && value.protocol !== 'copilot-sdk'
    || value.billing.source === 'chatgpt' && value.protocol !== 'openai-responses'
    || value.billing.source === 'legacy' || value.billing.mode === 'api' && value.billing.revision === null
    || value.billing.pricing && value.billing.pricing.modelId !== value.modelId) billingFail();
}
/** Later whole-book work retains an exact immutable work scope, never a fake leaf unit. */
export function validateBillingSnapshotV4(value: unknown): asserts value is BillingSnapshotV4 {
  validateScopedBillingSnapshot(value, 'model');
}
/** Aggregate requests remain identifiable even when only their paid bill survives restore. */
export function validateBillingSnapshotV5(value: unknown): asserts value is BillingSnapshotV5 {
  validateScopedBillingSnapshot(value, 'aggregate');
}
/** Repair planning is a distinct paid operation, including retained orphan bills. */
export function validateBillingSnapshotV6(value: unknown): asserts value is BillingSnapshotV6 {
  validateScopedBillingSnapshot(value, 'repair-planning');
}
/** A material update retains its own exact scope even when only the bill survives. */
export function validateBillingSnapshotV9(value: unknown): asserts value is BillingSnapshotV9 {
  billingKeys(value, ['version', 'id', 'projectId', 'projectTitle', 'subject', 'connectionId', 'modelId', 'protocol', 'createdAt', 'billing']);
  if (value.version !== 'billing-request-v9') billingFail();
  for (const field of ['id', 'projectId', 'connectionId', 'modelId']) billingText(value[field], 200);
  billingText(value.projectTitle, 400); billingInteger(value.createdAt); validateBillingContext(value.billing);
  billingKeys(value.subject, ['kind', 'taskId', 'scopeId', 'scopeHash', 'bindingHash', 'stage', 'basisHash']);
  if (value.subject.kind !== 'creation-update' || !['intake', 'direction', 'foundation', 'architecture', 'review'].includes(String(value.subject.stage))) billingFail();
  for (const field of ['taskId', 'scopeId']) billingText(value.subject[field], 200);
  for (const field of ['scopeHash', 'bindingHash', 'basisHash'])
    if (typeof value.subject[field] !== 'string' || !/^[a-f0-9]{64}$/u.test(value.subject[field] as string)) billingFail();
  if (!['openai-completions', 'openai-responses', 'copilot-sdk'].includes(String(value.protocol))
    || value.protocol === 'copilot-sdk' && value.billing.source !== 'copilot'
    || value.billing.source === 'copilot' && value.protocol !== 'copilot-sdk'
    || value.billing.source === 'chatgpt' && value.protocol !== 'openai-responses'
    || value.billing.source === 'legacy' || value.billing.mode === 'api' && value.billing.revision === null
    || value.billing.pricing && value.billing.pricing.modelId !== value.modelId) billingFail();
}
/** A planner bill cannot masquerade as a writing job or a design-update call. */
export function validateBillingSnapshotV10(value: unknown): asserts value is BillingSnapshotV10 {
  billingKeys(value, ['version', 'id', 'projectId', 'projectTitle', 'subject', 'connectionId', 'modelId', 'protocol', 'createdAt', 'billing']);
  if (value.version !== 'billing-request-v10') billingFail();
  for (const field of ['id', 'projectId', 'connectionId', 'modelId']) billingText(value[field], 200);
  billingText(value.projectTitle, 400); billingInteger(value.createdAt); validateBillingContext(value.billing);
  billingKeys(value.subject, ['kind', 'applicationId', 'taskId', 'scopeId', 'scopeHash', 'bindingHash', 'evidenceHash', 'stage', 'materialApplication']);
  if (value.subject.kind !== 'material-application-plan' || value.subject.stage !== 'plan') billingFail();
  for (const field of ['applicationId', 'taskId', 'scopeId']) billingText(value.subject[field], 200);
  for (const field of ['scopeHash', 'bindingHash', 'evidenceHash'])
    if (typeof value.subject[field] !== 'string' || !/^[a-f0-9]{64}$/u.test(value.subject[field] as string)) billingFail();
  validateMaterialApplicationBilling(value.subject.materialApplication);
  if (value.subject.applicationId !== value.subject.materialApplication.applicationId
    || value.subject.taskId !== value.subject.materialApplication.taskId) billingFail();
  if (!['openai-completions', 'openai-responses', 'copilot-sdk'].includes(String(value.protocol))
    || value.protocol === 'copilot-sdk' && value.billing.source !== 'copilot'
    || value.billing.source === 'copilot' && value.protocol !== 'copilot-sdk'
    || value.billing.source === 'chatgpt' && value.protocol !== 'openai-responses'
    || value.billing.source === 'legacy' || value.billing.mode === 'api' && value.billing.revision === null
    || value.billing.pricing && value.billing.pricing.modelId !== value.modelId) billingFail();
}
/** Structural planning has its own source and policy; it cannot masquerade as a material update. */
export function validateBillingSnapshotV11(value: unknown): asserts value is BillingSnapshotV11 {
  billingKeys(value, ['version', 'id', 'projectId', 'projectTitle', 'subject', 'connectionId', 'modelId', 'protocol', 'createdAt', 'billing']);
  if (value.version !== 'billing-request-v11') billingFail();
  for (const field of ['id', 'projectId', 'connectionId', 'modelId']) billingText(value[field], 200);
  billingText(value.projectTitle, 400); billingInteger(value.createdAt); validateBillingContext(value.billing);
  billingKeys(value.subject, ['kind', 'taskId', 'basisHash', 'scopeId', 'scopeHash', 'bindingHash', 'policyHash', 'stage']);
  if (value.subject.kind !== 'structure-plan' || value.subject.stage !== 'plan') billingFail();
  for (const field of ['taskId', 'scopeId']) billingText(value.subject[field], 200);
  for (const field of ['basisHash', 'scopeHash', 'bindingHash', 'policyHash'])
    if (typeof value.subject[field] !== 'string' || !/^[a-f0-9]{64}$/u.test(value.subject[field] as string)) billingFail();
  if (!['openai-completions', 'openai-responses', 'copilot-sdk'].includes(String(value.protocol))
    || value.protocol === 'copilot-sdk' && value.billing.source !== 'copilot'
    || value.billing.source === 'copilot' && value.protocol !== 'copilot-sdk'
    || value.billing.source === 'chatgpt' && value.protocol !== 'openai-responses'
    || value.billing.source === 'legacy' || value.billing.mode === 'api' && value.billing.revision === null
    || value.billing.pricing && value.billing.pricing.modelId !== value.modelId) billingFail();
}
export function validateMaterialApplicationBilling(value: unknown): asserts value is import('./types.js').MaterialApplicationBilling {
  billingKeys(value, ['version', 'applicationId', 'taskId', 'applicationHash', 'sourceBasisHash', 'parentPolicyHash']);
  if (value.version !== 'material-application-billing-v1') billingFail();
  billingText(value.applicationId, 200); billingText(value.taskId, 200);
  for (const key of ['applicationHash', 'sourceBasisHash', 'parentPolicyHash'])
    if (typeof value[key] !== 'string' || !/^[a-f0-9]{64}$/.test(value[key] as string)) billingFail();
}
function validateScopedBillingSnapshot(value: unknown, mode: 'model' | 'aggregate' | 'repair-planning'): void {
  billingKeys(value, ['version', 'id', 'projectId', 'projectTitle', 'subject', 'connectionId', 'modelId', 'protocol', 'createdAt', 'billing']);
  if (value.version !== (mode === 'repair-planning' ? 'billing-request-v6' : mode === 'aggregate' ? 'billing-request-v5' : 'billing-request-v4')) billingFail();
  for (const field of ['id', 'projectId', 'connectionId', 'modelId']) billingText(value[field], 200);
  billingText(value.projectTitle, 400); billingInteger(value.createdAt); validateBillingContext(value.billing);
  billingKeys(value.subject, ['kind', 'taskId', 'attemptId', 'stage', 'basisHash', 'runId', 'scopeId', 'scopeHash', 'bindingHash', 'policyHash', ...(mode !== 'model' ? ['scopePurpose'] : [])], mode === 'model' ? ['materialApplication'] : []);
  if (Object.hasOwn(value.subject, 'materialApplication')) validateMaterialApplicationBilling(value.subject.materialApplication);
  if (value.subject.kind !== 'book-review' || value.subject.attemptId !== value.id) billingFail();
  if (mode === 'repair-planning') {
    if (value.subject.scopePurpose !== 'book-repair-plan' || value.subject.stage !== 'synthesis') billingFail();
  } else if (mode === 'aggregate') {
    if (!['book-reduce', 'book-reconcile', 'book-final'].includes(String(value.subject.scopePurpose))
      || value.subject.stage !== (value.subject.scopePurpose === 'book-final' ? 'final-review' : 'synthesis')) billingFail();
  } else if (!['issue-review', 'synthesis'].includes(String(value.subject.stage))) billingFail();
  for (const field of ['taskId', 'runId', 'scopeId']) billingText(value.subject[field], 200);
  for (const field of ['basisHash', 'scopeHash', 'bindingHash', 'policyHash']) if (typeof value.subject[field] !== 'string' || !/^[a-f0-9]{64}$/.test(value.subject[field] as string)) billingFail();
  if (!['openai-completions', 'openai-responses', 'copilot-sdk'].includes(String(value.protocol))
    || value.protocol === 'copilot-sdk' && value.billing.source !== 'copilot'
    || value.billing.source === 'copilot' && value.protocol !== 'copilot-sdk'
    || value.billing.source === 'chatgpt' && value.protocol !== 'openai-responses'
    || value.billing.source === 'legacy' || value.billing.mode === 'api' && value.billing.revision === null
    || value.billing.pricing && value.billing.pricing.modelId !== value.modelId) billingFail();
}
/** Native image evidence remains versioned and retains its exact decimal source
 * and token subsets. The legacy normalizer intentionally never accepts it. */
export function normalizeImageBillingObservation(value: unknown): ImageBillingObservationInput {
  billingKeys(value, ['source', 'protocol', 'usage'], ['generationId', 'providerRequestId', 'actualModel', 'upstreamProvider', 'cost', 'costError', 'rawCost', 'usageError']);
  if (!['image-response-header', 'image-response'].includes(String(value.source)) || !['openrouter-images', 'openai-images'].includes(String(value.protocol))) billingFail();
  for (const name of ['providerRequestId', 'actualModel', 'upstreamProvider']) if (value[name] !== undefined) billingText(value[name], 200);
  if (value.generationId !== undefined && (typeof value.generationId !== 'string' || !/^gen-[0-9A-Za-z-]{1,124}$/u.test(value.generationId))) billingFail();
  if (value.costError !== undefined && !['not-reported', 'invalid', 'unsupported'].includes(String(value.costError))) billingFail();
  // Invalid provider spellings are bounded evidence too. JSON escaping, not a
  // text-label validator, preserves malformed strings without losing usage.
  if (value.rawCost !== undefined && (typeof value.rawCost !== 'string' || value.rawCost.length > 128)) billingFail();
  if (value.cost !== undefined) {
    billingKeys(value.cost, ['currency', 'amount', 'raw']);
    if (value.cost.currency !== 'USD' || typeof value.cost.amount !== 'string' || typeof value.cost.raw !== 'string'
      || normalizeDecimal(value.cost.raw) !== value.cost.amount || value.costError !== undefined || value.rawCost !== value.cost.raw) billingFail();
  }
  if (value.protocol === 'openai-images' && (value.cost !== undefined || value.generationId !== undefined
    || value.source === 'image-response' && value.costError !== 'unsupported')) billingFail('BILLING_SOURCE_MISMATCH');
  if (value.protocol === 'openrouter-images' && value.costError === 'unsupported') billingFail();
  if (value.protocol === 'openrouter-images' && value.source === 'image-response' && value.cost === undefined) {
    if (!['not-reported', 'invalid'].includes(String(value.costError)) || value.costError === 'not-reported' && value.rawCost !== undefined) billingFail();
    if (value.costError === 'invalid' && typeof value.rawCost === 'string') {
      let valid = false; try { normalizeDecimal(value.rawCost); valid = true; } catch {}
      if (valid) billingFail();
    }
  }
  if (value.usageError !== undefined && value.usageError !== 'invalid') billingFail();
  const u = value.usage;
  const fields = ['inputTokens', 'outputTokens', 'totalTokens', 'cachedInputTokens', 'inputImageTokens', 'inputTextTokens', 'outputImageTokens', 'outputTextTokens'];
  billingKeys(u, ['status', ...fields]);
  if (!['known', 'unknown'].includes(String(u.status))) billingFail();
  for (const field of fields) if (u[field] !== null) billingInteger(u[field], 0, 1_000_000_000);
  const input = u.inputTokens as number | null, output = u.outputTokens as number | null;
  const invalid = input !== null && ((u.cachedInputTokens !== null && Number(u.cachedInputTokens) > input)
      || Number(u.inputImageTokens ?? 0) + Number(u.inputTextTokens ?? 0) > input)
    || output !== null && Number(u.outputImageTokens ?? 0) + Number(u.outputTextTokens ?? 0) > output
    || input !== null && output !== null && u.totalTokens !== null && u.totalTokens !== input + output;
  if (u.status === 'known' && (input === null || output === null || value.usageError !== undefined || invalid)
    || invalid && value.usageError !== 'invalid' || u.status === 'unknown' && input !== null && output !== null && value.usageError !== 'invalid') billingFail();
  if (value.source === 'image-response-header' && (Object.keys(value).some(k => !['source', 'protocol', 'usage', 'generationId', 'providerRequestId'].includes(k))
    || value.generationId === undefined && value.providerRequestId === undefined || u.status !== 'unknown' || fields.some(k => u[k] !== null))) billingFail();
  if (Buffer.byteLength(JSON.stringify(value)) > BILLING_IMAGE_OBSERVATION_MAX_BYTES) billingFail();
  return JSON.parse(JSON.stringify(value)) as ImageBillingObservationInput;
}
export function normalizeBillingObservationV2(value: unknown, snapshot: BillingSnapshotV2): BillingObservationInputV2 {
  if (billingObject(value) && ['image-response', 'image-response-header'].includes(String(value.source))) {
    const image = normalizeImageBillingObservation(value);
    if (snapshot.subject.stage !== 'generate' || image.protocol !== snapshot.protocol) billingFail('BILLING_SOURCE_MISMATCH');
    return image;
  }
  const normalized = normalizeBillingObservation(value);
  if (snapshot.subject.stage === 'generate' && normalized.source !== 'generation') billingFail('BILLING_SOURCE_MISMATCH');
  return normalized;
}
export function validateStoredObservation(value: unknown, snapshot: BillingSnapshot): asserts value is BillingObservation {
  billingKeys(value, ['id', 'requestId', 'projectId', 'observedAt', 'source'], ['generationId', 'actualModel', 'upstreamProvider', 'cost', 'costError', 'usage', 'cachedWriteTokens',
    ...(snapshot.version === 'billing-request-v2' ? ['protocol', 'providerRequestId', 'rawCost', 'usageError'] : [])]);
  const { id, requestId, projectId, observedAt, ...input } = value;
  billingInteger(observedAt); const normalized = snapshot.version === 'billing-request-v2' ? normalizeBillingObservationV2(input, snapshot) : normalizeBillingObservation(input);
  if (requestId !== snapshot.id || projectId !== snapshot.projectId || id !== billingHash({ requestId, input: normalized })) billingFail();
  if (snapshot.billing.source !== 'openrouter' && (normalized.cost || normalized.generationId)) billingFail();
}

export function billingUsage(outcome: ModelRequestOutcome | null, observations: BillingObservation[]): ModelUsage {
  // The terminal original request has priority; a later generation receipt can fill
  // missing counts without rewriting its outcome or existing request budget.
  if (outcome?.usage.status === 'known') return outcome.usage;
  const observed = observations.filter(item => item.usage?.status === 'known').at(-1);
  if (!observed || !observed.usage || observed.usage.status !== 'known') return { status: 'unknown' };
  if (observed.source === 'image-response' || observed.source === 'image-response-header') {
    if (observed.usage.inputTokens === null || observed.usage.outputTokens === null) return { status: 'unknown' };
    return { status: 'known', inputTokens: observed.usage.inputTokens, outputTokens: observed.usage.outputTokens,
      cachedInputTokens: observed.usage.cachedInputTokens, reasoningTokens: null };
  }
  return normalizeModelOutcome({ status: 'succeeded', errorCode: null, usage: observed.usage }).usage;
}
function estimate(snapshot: BillingSnapshot, usage: ModelUsage, write: number | null, observations: BillingObservation[], outcome: ModelRequestOutcome | null): { amount: string | null; reason: string } {
  // No complete image pricing formula is inferred from per-image/pixel/token
  // lines. Store the quote and keep the estimate unknown until one is proven.
  if (snapshot.version === 'billing-request-v2' && snapshot.subject.stage === 'generate') return { amount: null, reason: 'image-pricing-not-estimated' };
  const pricing = snapshot.billing.pricing?.source === 'openrouter-models' ? snapshot.billing.pricing.pricing : undefined;
  if (snapshot.billing.mode === 'subscription') return { amount: null, reason: 'subscription-not-priced' };
  if (snapshot.billing.source !== 'openrouter' || snapshot.billing.mode !== 'api') return { amount: null, reason: 'no-price-snapshot' };
  if (!pricing) return { amount: null, reason: 'no-price-snapshot' };
  if (snapshot.billing.pricing!.modelId !== snapshot.modelId || observations.some(item => item.actualModel !== undefined && item.actualModel !== snapshot.modelId)) return { amount: null, reason: 'routed-model-price-unknown' };
  if (usage.status !== 'known') return { amount: null, reason: 'unknown-tokens' };
  const accepted = new Set(['prompt', 'completion', 'request', 'input_cache_read', 'input_cache_write', 'image', 'web_search', 'internal_reasoning', 'overrides']);
  if (Object.keys(pricing).some(key => !accepted.has(key)) || pricing.overrides !== undefined && (!Array.isArray(pricing.overrides) || pricing.overrides.length)) return { amount: null, reason: 'unsupported-pricing' };
  try {
    const rate = (key: string, fallback?: bigint): bigint => {
      const value = pricing[key]; if (value === undefined && fallback !== undefined) return fallback;
      if (typeof value !== 'string') billingFail(); return decimalUnits(value);
    };
    if (['image', 'web_search', 'internal_reasoning'].some(key => pricing[key] !== undefined && rate(key) !== 0n)) return { amount: null, reason: 'unsupported-pricing' };
    const requestCharge = rate('request', 0n);
    // A failed/cancelled zero-token reservation may never have been dispatched.
    // It still consumes the local attempt budget, but that is not evidence of
    // a provider request fee. Actual reported money remains authoritative below.
    if (outcome?.status !== 'succeeded' && usage.inputTokens === 0 && usage.outputTokens === 0 && requestCharge !== 0n)
      return { amount: null, reason: 'request-charge-unconfirmed' };
    const input = rate('prompt'), output = rate('completion'), read = rate('input_cache_read', input), written = rate('input_cache_write', input);
    if ((read !== input && usage.cachedInputTokens === null) || (written !== input && write === null)) return { amount: null, reason: 'unknown-cache-tokens' };
    const reads = usage.cachedInputTokens ?? 0, writes = write ?? 0;
    if (reads + writes > usage.inputTokens) return { amount: null, reason: 'ambiguous-cache-tokens' };
    const total = BigInt(usage.inputTokens - reads - writes) * input + BigInt(reads) * read + BigInt(writes) * written + BigInt(usage.outputTokens) * output + requestCharge;
    return { amount: normalizeDecimal(decimalString(total)), reason: 'catalog-text-v1' };
  } catch { return { amount: null, reason: 'unsupported-pricing' }; }
}
export function effectiveBillingCost(snapshot: BillingSnapshot, outcome: ModelRequestOutcome | null, observations: BillingObservation[]): BillingCost {
  const usage = billingUsage(outcome, observations), write = observations.filter(item => item.cachedWriteTokens !== undefined).at(-1)?.cachedWriteTokens ?? null;
  const estimated = estimate(snapshot, usage, write, observations, outcome);
  const costs = [...new Set(observations.flatMap(item => item.cost ? [item.cost.amount] : []))];
  const generations = new Set(observations.flatMap(item => item.generationId ? [item.generationId] : []));
  if (costs.length > 1 || generations.size > 1) return { status: 'conflict', currency: 'USD', amount: null, estimatedAmount: estimated.amount, reason: 'provider-observations-disagree' };
  if (costs.length === 1) return { status: 'actual', currency: 'USD', amount: costs[0]!, estimatedAmount: estimated.amount, reason: null };
  if (estimated.amount !== null) return { status: 'estimated', currency: 'USD', amount: estimated.amount, estimatedAmount: estimated.amount, reason: estimated.reason };
  return { status: 'unknown', currency: 'USD', amount: null, estimatedAmount: null, reason: observations.some(item => item.costError === 'invalid') ? 'invalid-provider-amount' : estimated.reason };
}
