/** Trusted writer operation contract. Providers retain their existing
 * read_context, actual next-request, raw-submission and accounting boundaries. */
export { BOOK_INTENT_INSTRUCTIONS, bookIntentSubmissionSchema, validateBookIntentContext, validateBookIntentSubmission } from '../book-closure/intent-domain.js';
export type { BookIntentContext, BookIntentSubmission } from '../book-closure/intent-types.js';
export const BOOK_INTENT_OPERATION = 'book-intent' as const;
export const BOOK_INTENT_TOOL = 'submit_book_intent' as const;
