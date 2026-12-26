import { DomainError, hashText } from '../core/domain.js';
import { isUpdatedCreationDesignRef, validateCreationDesignRef } from '../creation/design-ref.js';
import { SUBMISSION_LIMITS } from './types.js';
import type { ModelSubmissionBinding, ReceivedModelSubmissionCall, SubmissionOperation } from './types.js';

const operations: SubmissionOperation[] = ['organize', 'design', 'plan', 'replan', 'draft', 'review', 'revise', 'book-intent'];
export const SUBMISSION_TOOL: Record<SubmissionOperation, string> = { organize: 'submit_material_intake', design: 'submit_design',
  plan: 'submit_plan', replan: 'submit_replan', draft: 'submit_text', review: 'submit_review', revise: 'submit_text', 'book-intent': 'submit_book_intent' };
function fail(code = 'INVALID_MODEL_SUBMISSION'): never { throw new DomainError(code, 'The received model submission is not a complete bounded JSON batch.'); }
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const text = (v: unknown, max = 200): v is string => typeof v === 'string' && v.trim().length > 0 && [...v].length <= max && !/[\u0000-\u001f\u007f\ud800-\udfff]/u.test(v);
const hash = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
const integer = (v: unknown, min = 0) => Number.isSafeInteger(v) && Number(v) >= min;
export function validateSubmissionBinding(value: unknown): asserts value is ModelSubmissionBinding {
  const required = ['operation','contextHash','chapter','policyHash','canonRevision'];
  const optional = ['candidateId','checkKind','readScopeId','creationRevision','creationHash','creationRef','materialScopeId','planRevision','intentScopeId','structureScopeId'];
  if (!object(value) || required.some(key => !Object.hasOwn(value,key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))
    || !operations.includes(value.operation as SubmissionOperation) || !hash(value.contextHash) || !hash(value.policyHash)
    || !integer(value.chapter,1) || !integer(value.canonRevision)
    || ['candidateId','readScopeId','materialScopeId','intentScopeId','structureScopeId'].some(key => value[key] !== undefined && !text(value[key]))
    || ['creationRevision','planRevision'].some(key => value[key] !== undefined && !integer(value[key]))
    || value.creationHash !== undefined && !hash(value.creationHash)
    || value.checkKind !== undefined && !['continuity','state','style'].includes(String(value.checkKind))) fail('INVALID_REQUEST_PREPARATION');
  if (value.operation === 'review' && (!value.candidateId || !value.checkKind) || value.checkKind !== undefined && value.operation !== 'review') fail('INVALID_REQUEST_PREPARATION');
  if (value.structureScopeId !== undefined && !['draft','replan','review','revise'].includes(String(value.operation))) fail('INVALID_REQUEST_PREPARATION');
  if (Object.hasOwn(value, 'creationRef')) {
    validateCreationDesignRef(value.creationRef, 'INVALID_REQUEST_PREPARATION');
    if (!isUpdatedCreationDesignRef(value.creationRef) || Object.hasOwn(value, 'creationRevision') || Object.hasOwn(value, 'creationHash')
      || Object.hasOwn(value, 'materialScopeId') || value.operation === 'organize' || value.operation === 'design') fail('INVALID_REQUEST_PREPARATION');
  }
  if (value.operation === 'book-intent' ? !value.intentScopeId || value.candidateId !== undefined || value.readScopeId !== undefined || value.materialScopeId !== undefined : value.intentScopeId !== undefined) fail('INVALID_REQUEST_PREPARATION');
}
/** Canonical JSON excludes accessors, cycles, exotic objects and non-JSON values. */
export function canonicalSubmissionJson(value: unknown): string {
  const seen = new Set<object>(); let nodes = 0;
  const visit = (v: unknown, depth: number): string => {
    if (++nodes > SUBMISSION_LIMITS.codePoints || depth > 100) fail('MODEL_SUBMISSION_TOO_LARGE');
    if (v === null || typeof v === 'boolean') return JSON.stringify(v);
    if (typeof v === 'string') { if (v.length > SUBMISSION_LIMITS.codePoints * 2) fail('MODEL_SUBMISSION_TOO_LARGE'); if (/[\ud800-\udfff]/u.test(v)) fail(); return JSON.stringify(v); }
    if (typeof v === 'number') { if (!Number.isFinite(v)) fail(); return JSON.stringify(v); }
    if (!v || typeof v !== 'object' || seen.has(v) || !Array.isArray(v) && !object(v)) fail();
    seen.add(v);
    const descriptors = Object.getOwnPropertyDescriptors(v);
    for (const key of Reflect.ownKeys(descriptors)) if (typeof key !== 'string' || descriptors[key]!.get || descriptors[key]!.set || !descriptors[key]!.enumerable && !(Array.isArray(v) && key === 'length')) fail();
    let result: string;
    if (Array.isArray(v)) {
      if (Object.keys(v).length !== v.length || Object.keys(v).some((key,index) => key !== String(index))) fail();
      result = `[${v.map(item => visit(item,depth+1)).join(',')}]`;
    } else result = `{${Object.keys(v).sort().map(key => { if (/[\ud800-\udfff]/u.test(key)) fail(); return `${JSON.stringify(key)}:${visit((v as Record<string, unknown>)[key],depth+1)}`; }).join(',')}}`;
    seen.delete(v); return result;
  };
  return visit(value,0);
}
export function normalizeReceivedCalls(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > SUBMISSION_LIMITS.calls) fail();
  const ids = new Set<string>();
  for (const call of value) {
    if (!object(call) || Object.keys(call).sort().join(',') !== 'payload,toolCallId,toolName'
      || !text(call.toolCallId,SUBMISSION_LIMITS.toolCallIdCodePoints) || !Object.values(SUBMISSION_TOOL).includes(String(call.toolName)) || ids.has(call.toolCallId)) fail();
    ids.add(call.toolCallId);
  }
  const payload = canonicalSubmissionJson(value), codePoints = [...payload].length, bytes = Buffer.byteLength(payload);
  if (codePoints > SUBMISSION_LIMITS.codePoints || bytes > SUBMISSION_LIMITS.bytes) fail('MODEL_SUBMISSION_TOO_LARGE');
  return { calls: JSON.parse(payload) as ReceivedModelSubmissionCall[], payload, payloadHash: hashText(payload), codePoints, bytes };
}
