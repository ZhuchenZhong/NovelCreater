import type { BookReviewLeafInput, BookReviewLeafAssessment, BookReviewProvider } from '../book-closure/leaf-types.js';
import type { BookReviewWirePacket } from '../book-closure/transport-types.js';
import type { PiBookReviewerOptions } from './book-review-provider.js';
import { validateBookReviewWire } from './book-review-wire.js';
import { assertBookReviewOperation, bookReviewOperationPacket, leafBookReviewOperation,
  type BookReviewOperation } from './book-review-operation.js';
import { PiScopedOperationProvider } from './pi-scoped-operation-provider.js';
import type { ScopedOperationImageInput } from './scoped-operation-provider.js';

export interface PiBookReviewOperationProviderOptions<Input, Submission> extends PiBookReviewerOptions {
  operation: BookReviewOperation<Input, Submission>;
  initialImage?: ScopedOperationImageInput;
}
/** The published review wrapper retains its registered operation, packet and hooks. */
export class PiBookReviewOperationProvider<Input, Submission> extends PiScopedOperationProvider<Input, Submission, BookReviewWirePacket> {
  constructor(options: PiBookReviewOperationProviderOptions<Input, Submission>) {
    assertBookReviewOperation(options.operation);
    const operation = options.operation;
    super({ hooks: options.hooks, maxModelTurns: options.maxModelTurns, initialImage: options.initialImage,
      operation: { instructions: operation.instructions, schema: operation.schema, toolName: operation.toolName,
        packet: input => bookReviewOperationPacket(operation, input), validateWire: validateBookReviewWire,
        validateSubmission: operation.validateSubmission },
      connect: ({ hooks, imageTransport, ...bookReview }) => options.connect({ hooks, bookReview, ...(imageTransport ? { imageTransport } : {}) }) });
  }
}
/** Existing leaf API stays fixed; callers cannot swap its operation. */
export class PiBookReviewer extends PiBookReviewOperationProvider<BookReviewLeafInput, BookReviewLeafAssessment> implements BookReviewProvider {
  constructor(options: PiBookReviewerOptions) { super({ ...options, operation: leafBookReviewOperation }); }
}
