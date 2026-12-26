import { validateBookIssueReviewScope as validateV1Scope, validateBookIssueReviewInput as validateV1Input,
  validateBookIssueReviewSubmission as validateV1Submission, buildBookIssueReviewPacket as packetV1 } from './issue-review-v1-domain.js';
import { validateBookIssueReviewV2Scope, validateBookIssueReviewV2Input, validateBookIssueReviewV2Submission, buildBookIssueReviewV2Packet } from './issue-review-v2-domain.js';
import type { BookIssueReviewInput, BookIssueReviewInputV1, BookIssueReviewInputV2, BookIssueReviewScope,
  BookIssueReviewSubmission, BookIssueReviewSubmissionV1, BookIssueReviewSubmissionV2 } from './issue-review-types.js';
import type { BookReviewWirePacketV2 } from './transport-types.js';

// Existing V1 tools, schema and instructions remain byte-for-byte unchanged.
export { BOOK_ISSUE_REVIEW_LIMITS, BOOK_ISSUE_REVIEW_INSTRUCTIONS, bookIssueReviewSchema } from './issue-review-v1-domain.js';
function own(value: unknown, key: string): unknown {
  if (value === null || typeof value !== 'object') return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(value, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}
function v2(value: unknown): boolean { return own(value, 'version') === 'book-issue-review-scope-v2'; }
export function validateBookIssueReviewScope(value: unknown): asserts value is BookIssueReviewScope {
  if (v2(value)) validateBookIssueReviewV2Scope(value); else validateV1Scope(value);
}
export function validateBookIssueReviewInput(value: unknown): asserts value is BookIssueReviewInput {
  if (v2(own(value, 'scope'))) validateBookIssueReviewV2Input(value); else validateV1Input(value);
}
export function buildBookIssueReviewPacket(input: BookIssueReviewInput): BookReviewWirePacketV2 {
  if (v2(own(input, 'scope'))) { validateBookIssueReviewV2Input(input); return buildBookIssueReviewV2Packet(input); }
  validateV1Input(input); return packetV1(input);
}
export function validateBookIssueReviewSubmission(value: unknown, input: BookIssueReviewInputV1): BookIssueReviewSubmissionV1;
export function validateBookIssueReviewSubmission(value: unknown, input: BookIssueReviewInputV2): BookIssueReviewSubmissionV2;
export function validateBookIssueReviewSubmission(value: unknown, input: BookIssueReviewInput): BookIssueReviewSubmission;
export function validateBookIssueReviewSubmission(value: unknown, input: BookIssueReviewInput): BookIssueReviewSubmission {
  if (v2(own(input, 'scope'))) { validateBookIssueReviewV2Input(input); return validateBookIssueReviewV2Submission(value, input); }
  validateV1Input(input); return validateV1Submission(value, input);
}
