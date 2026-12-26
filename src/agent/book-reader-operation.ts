import { defineBookReaderOperation } from './book-review-operation.js';
import { BOOK_READER_INSTRUCTIONS, bookReaderSchema, buildBookReaderPacket, validateBookReaderSubmission } from '../book-closure/reader-domain.js';
import type { BookReaderInput, BookReaderSubmission } from '../book-closure/reader-types.js';

export const bookReaderOperation = defineBookReaderOperation<BookReaderInput, BookReaderSubmission>({
  instructions: BOOK_READER_INSTRUCTIONS, schema: bookReaderSchema,
  buildPacket: buildBookReaderPacket, validateSubmission: validateBookReaderSubmission,
});
