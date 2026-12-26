import { DomainError } from '../core/validation.js';
import * as legacy from './source-review-v1-domain.js';
import { validateBookSourceReviewV2Input, validateBookSourceReviewV2Scope, validateBookSourceReviewV2Submission,
  buildBookSourceReviewV2Packet } from './source-review-v2-domain.js';
import type { BookSourceReviewCandidate, BookSourceReviewInput, BookSourceReviewInputV1, BookSourceReviewInputV2,
  BookSourceReviewScope, BookSourceReviewSubmission, BookSourceReviewSubmissionV1 } from './source-review-types.js';
import type { BookReviewWirePacketV2 } from './transport-types.js';

export { BOOK_SOURCE_REVIEW_LIMITS } from './source-review-limits.js';
export { bookSourceReviewCandidateHash, bookSourceReviewSchema, BOOK_SOURCE_REVIEW_INSTRUCTIONS } from './source-review-v1-domain.js';
export * from './source-review-v2-domain.js';

// Inspect only data descriptors before choosing a validator. An untrusted getter
// must not run before the original V1/V2 JSON-shape validation rejects it.
function field(value: unknown, name: string): unknown {
  return value && typeof value === 'object' ? Object.getOwnPropertyDescriptor(value, name)?.value : undefined;
}
function v2Scope(value: unknown): boolean { return field(value, 'version') === 'book-source-review-scope-v2'; }
function v2Input(value: unknown): value is BookSourceReviewInputV2 { return v2Scope(field(value, 'scope')); }
export function validateBookSourceReviewScope(value: unknown): asserts value is BookSourceReviewScope {
  if (v2Scope(value)) validateBookSourceReviewV2Scope(value); else legacy.validateBookSourceReviewScope(value);
}
export function validateBookSourceReviewInput(value: unknown): asserts value is BookSourceReviewInput {
  if (v2Input(value)) validateBookSourceReviewV2Input(value); else legacy.validateBookSourceReviewInput(value);
}
export function buildBookSourceReviewPacket(input: BookSourceReviewInput): BookReviewWirePacketV2 {
  return v2Input(input) ? buildBookSourceReviewV2Packet(input) : legacy.buildBookSourceReviewPacket(input);
}
export function validateBookSourceReviewSubmission(value: unknown, input: BookSourceReviewInput): BookSourceReviewSubmission {
  return v2Input(input) ? validateBookSourceReviewV2Submission(value, input) : legacy.validateBookSourceReviewSubmission(value, input);
}
/** Legacy complete inherited-candidate projection. V2 callers must reconstruct
 * the complete producer set from admitted dependencies and fresh proposals. */
export function collectBookSourceReviewCandidates(input: BookSourceReviewInput, submission: BookSourceReviewSubmission): BookSourceReviewCandidate[] {
  if (v2Input(input) || field(submission, 'version') === 'book-source-review-v2')
    throw new DomainError('BOOK_SOURCE_REVIEW_INVALID', 'V2 candidate sets must be reconstructed from their complete adopted producers.');
  return legacy.collectBookSourceReviewCandidates(input as BookSourceReviewInputV1, submission as BookSourceReviewSubmissionV1);
}
