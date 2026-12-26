import { DomainError, hash, id, integer, keys, record, string } from '../core/validation.js';
import { hashNarrativeValue as digest } from '../narrative/planning.js';
import { compileBookReviewDocument, verifyBookReviewDocumentPages } from './review-document-pages.js';
import { BOOK_SOURCE_REVIEW_LIMITS as LIMITS } from './source-review-limits.js';
import type { BookSourceReviewCandidate, BookSourceReviewCandidateProposal } from './source-review-types.js';
import type { BookSourceCandidateBasis, BookSourceCandidateDocument, BookSourceCandidateProducer,
  BookSourceCandidateRecord, BookSourceCandidateSet, CompiledBookSourceCandidateSet } from './source-candidate-types.js';
import type { BookReviewDocumentManifest, BookReviewDocumentPage, CompiledBookReviewDocument } from './review-document-types.js';

const CODE = 'BOOK_SOURCE_CANDIDATE_INVALID';
const BASIS = ['projectId', 'taskId', 'runId', 'basisHash', 'inventoryHash', 'physicalInventoryHash', 'manifestHash', 'sourceId', 'sourceHash'];
const PRODUCER = ['scopeId', 'scopeHash', 'resultId', 'resultHash', 'requestId', 'candidateIndex', 'candidateHash'];
const ORDER = 'producer-v1' as const;
function need(value: unknown, code = CODE): asserts value {
  if (!value) throw new DomainError(code, 'Source candidates require the complete exact producer-owned set and original source evidence.');
}
/** Shared only by new V2 contracts. Historical V1 validation remains unchanged. */
export function validateBookSourceCandidateJson(value: unknown, active = new Set<object>(), depth = 0): void {
  need(depth <= 24);
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') { string(value, CODE, 'Source candidate text', true); return; }
  if (typeof value === 'number') { need(Number.isFinite(value) && !Object.is(value, -0)); return; }
  need(typeof value === 'object' && !active.has(value)); active.add(value);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  need(Reflect.ownKeys(value).every(key => typeof key === 'string'));
  if (Array.isArray(value)) {
    need(Object.getPrototypeOf(value) === Array.prototype && Object.keys(descriptors).length === value.length + 1);
    for (let index = 0; index < value.length; index++) {
      const field = descriptors[String(index)]; need(field && field.enumerable && Object.hasOwn(field, 'value'));
      validateBookSourceCandidateJson(field.value, active, depth + 1);
    }
  } else {
    record(value, CODE, 'Source candidate');
    for (const field of Object.values(descriptors)) {
      need(field.enumerable && Object.hasOwn(field, 'value')); validateBookSourceCandidateJson(field.value, active, depth + 1);
    }
  }
  active.delete(value);
}
function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  record(value, CODE, 'Source candidate'); keys(value, fields, [], CODE, 'Source candidate');
}
function text(value: unknown, max: number): asserts value is string { string(value, CODE, 'Source candidate text'); need([...value].length <= max); }
function sha(value: unknown): asserts value is string { hash(value, CODE, 'Source candidate hash'); }
function identifier(value: unknown): asserts value is string { id(value, CODE, 'Source candidate ID'); need([...value].length <= 256); }
function count(value: unknown, minimum = 0, maximum = Number.MAX_SAFE_INTEGER): asserts value is number {
  integer(value, minimum, CODE, 'Source candidate count', maximum); need(!Object.is(value, -0));
}
function candidateShape(value: unknown, stored: boolean): void {
  exact(value, ['title', 'question', 'rationale', 'criterion', 'evidence', ...(stored ? ['hash'] : [])]);
  text(value.title, LIMITS.titleCodePoints); text(value.question, LIMITS.questionCodePoints); text(value.rationale, LIMITS.rationaleCodePoints);
  need(typeof value.criterion === 'string' && ['narrative', 'quantitative', 'global-negative', 'style'].includes(value.criterion));
  need(Array.isArray(value.evidence) && value.evidence.length >= 1 && value.evidence.length <= LIMITS.evidence);
  const seen = new Set<string>();
  for (const evidence of value.evidence) {
    exact(evidence, ['grantId', 'start', 'end', 'quote', ...(stored ? ['sourceId', 'textHash', 'kind'] : [])]);
    identifier(evidence.grantId); count(evidence.start); count(evidence.end, evidence.start + 1); text(evidence.quote, LIMITS.quoteCodePoints);
    need([...evidence.quote].length === evidence.end - evidence.start);
    if (stored) { identifier(evidence.sourceId); sha(evidence.textHash); need(typeof evidence.kind === 'string' && ['prose', 'author-explicit', 'approved-design', 'inventory'].includes(evidence.kind)); }
    const key = digest(evidence); need(!seen.has(key)); seen.add(key);
  }
  if (stored) { sha(value.hash); const { hash: _hash, ...body } = value; need(value.hash === digest(body), 'BOOK_SOURCE_REVIEW_CANDIDATE_CHANGED'); }
}
export function validateBookSourceCandidateProposal(value: unknown): asserts value is BookSourceReviewCandidateProposal {
  validateBookSourceCandidateJson(value); candidateShape(value, false);
}
export function validateBookSourceCandidate(value: unknown): asserts value is BookSourceReviewCandidate {
  validateBookSourceCandidateJson(value); candidateShape(value, true);
}
export function validateBookSourceCandidateBasis(value: unknown): asserts value is BookSourceCandidateBasis {
  validateBookSourceCandidateJson(value); exact(value, BASIS);
  for (const key of ['projectId', 'taskId', 'runId', 'sourceId']) identifier(value[key]);
  for (const key of ['basisHash', 'inventoryHash', 'physicalInventoryHash', 'manifestHash', 'sourceHash']) sha(value[key]);
}
export function validateBookSourceCandidateProducer(value: unknown): asserts value is BookSourceCandidateProducer {
  validateBookSourceCandidateJson(value); exact(value, PRODUCER);
  for (const key of ['scopeId', 'resultId', 'requestId']) identifier(value[key]);
  for (const key of ['scopeHash', 'resultHash', 'candidateHash']) sha(value[key]);
  count(value.candidateIndex, 0, LIMITS.newCandidates - 1);
}
export function validateBookSourceCandidateRecord(value: unknown): asserts value is BookSourceCandidateRecord {
  validateBookSourceCandidateJson(value); exact(value, ['producer', 'candidate']);
  validateBookSourceCandidateProducer(value.producer); validateBookSourceCandidate(value.candidate);
  need(value.producer.candidateHash === value.candidate.hash, 'BOOK_SOURCE_REVIEW_CANDIDATE_CHANGED');
}
export function validateBookSourceCandidateSet(value: unknown): asserts value is BookSourceCandidateSet {
  validateBookSourceCandidateJson(value); exact(value, ['version', 'basis', 'order', 'count', 'hash']);
  need(value.version === 'book-source-candidate-set-v1' && value.order === ORDER);
  validateBookSourceCandidateBasis(value.basis); count(value.count); sha(value.hash);
  if (value.count === 0) need(value.hash === setHash(value.basis, []), 'BOOK_SOURCE_REVIEW_CANDIDATE_CHANGED');
}
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
function compare(a: BookSourceCandidateRecord, b: BookSourceCandidateRecord): number {
  return compareText(a.producer.scopeId, b.producer.scopeId) || compareText(a.producer.resultId, b.producer.resultId)
    || compareText(a.producer.requestId, b.producer.requestId) || a.producer.candidateIndex - b.producer.candidateIndex;
}
function producerKey(value: BookSourceCandidateProducer): string {
  return JSON.stringify([value.scopeId, value.resultId, value.requestId, value.candidateIndex]);
}
function ordered(records: readonly BookSourceCandidateRecord[]): BookSourceCandidateRecord[] {
  need(Array.isArray(records)); const unique = new Map<string, BookSourceCandidateRecord>();
  for (const item of records) {
    validateBookSourceCandidateRecord(item); const key = producerKey(item.producer), old = unique.get(key);
    need(!old || digest(old) === digest(item), 'BOOK_SOURCE_REVIEW_CANDIDATE_CHANGED'); unique.set(key, item);
  }
  return [...unique.values()].sort(compare);
}
function setHash(basis: BookSourceCandidateBasis, records: readonly BookSourceCandidateRecord[]): string {
  return digest({ version: 'book-source-candidate-set-v1', basis, order: ORDER, producers: records.map(item => item.producer) });
}
function commitment(basis: BookSourceCandidateBasis, records: readonly BookSourceCandidateRecord[]): BookSourceCandidateSet {
  return { version: 'book-source-candidate-set-v1', basis: structuredClone(basis), order: ORDER, count: records.length, hash: setHash(basis, records) };
}
/** Repeated paths to the same exact producer merge once. Equal text from a
 * different producer remains independently represented, never content-deduped. */
export function compileBookSourceCandidateSet(basis: BookSourceCandidateBasis, records: readonly BookSourceCandidateRecord[]): CompiledBookSourceCandidateSet {
  validateBookSourceCandidateBasis(basis); const values = ordered(records);
  return { commitment: commitment(basis, values), records: structuredClone(values) };
}
export function compileBookSourceCandidateCommitment(basis: BookSourceCandidateBasis, records: readonly BookSourceCandidateRecord[]): BookSourceCandidateSet {
  validateBookSourceCandidateBasis(basis); return commitment(basis, ordered(records));
}
export function verifyBookSourceCandidateSet(basis: BookSourceCandidateBasis, records: readonly BookSourceCandidateRecord[], expected: BookSourceCandidateSet): void {
  validateBookSourceCandidateSet(expected);
  need(digest(compileBookSourceCandidateCommitment(basis, records)) === digest(expected), 'BOOK_SOURCE_REVIEW_CANDIDATE_LOST');
}
function original(basis: BookSourceCandidateBasis, record: BookSourceCandidateRecord): BookSourceCandidateDocument {
  validateBookSourceCandidateBasis(basis); validateBookSourceCandidateRecord(record);
  return { version: 'book-source-candidate-document-v1', representation: 'canonical-source-candidate-json',
    basis: structuredClone(basis), producer: structuredClone(record.producer), candidate: structuredClone(record.candidate) };
}
/** Reuses exact Unicode/UTF-8 document pagination. Its explicit representation
 * never labels the canonical projection as the producer's raw JSON bytes. */
export function compileBookSourceCandidateDocument(basis: BookSourceCandidateBasis, record: BookSourceCandidateRecord): CompiledBookReviewDocument {
  const value = original(basis, record);
  return compileBookReviewDocument({ projectId: basis.projectId, taskId: basis.taskId, runId: basis.runId, basisHash: basis.basisHash,
    kind: 'source-assessment', sourceId: `source-candidate-${digest(record.producer)}`, sourceHash: digest(value) }, JSON.stringify(value));
}
export function verifyBookSourceCandidateDocument(basis: BookSourceCandidateBasis, record: BookSourceCandidateRecord,
  manifest: BookReviewDocumentManifest, pages: readonly BookReviewDocumentPage[]): void {
  const value = original(basis, record);
  verifyBookReviewDocumentPages({ projectId: basis.projectId, taskId: basis.taskId, runId: basis.runId, basisHash: basis.basisHash,
    kind: 'source-assessment', sourceId: `source-candidate-${digest(record.producer)}`, sourceHash: digest(value) }, JSON.stringify(value), manifest, pages);
}
