import { DomainError } from '../core/validation.js';
import type { BookReviewRawOutput } from './transport-types.js';

const fail = (code = 'BOOK_REVIEW_LEAF_INVALID'): never => { throw new DomainError(code, 'The book review leaf does not match its assigned source window.'); };

/** Bound the original transport envelope before any assessment schema or JSON argument parsing. */
export function validateBookReviewRawOutput(value: BookReviewRawOutput): void {
  const json = JSON.stringify(value);
  if (!json || [...json].length > 50_000 || Buffer.byteLength(json) > 200_000) fail('BOOK_REVIEW_OUTPUT_LIMIT');
  if (!value || !['openai-completions', 'openai-responses', 'copilot-sdk-event'].includes(value.protocol) ||
    !['stop', 'tool_calls', 'completed'].includes(value.terminal) || typeof value.text !== 'string' || !Array.isArray(value.toolCalls) || value.toolCalls.length > 32 ||
    value.toolCalls.some(call => !call || typeof call.id !== 'string' || call.id.length > 256 || typeof call.name !== 'string' || call.name.length > 256 || typeof call.arguments !== 'string')) fail();
}
