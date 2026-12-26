import type { ProviderConfig } from '@github/copilot-sdk';
import type { CopilotAuthorization } from '../auth/copilot-types.js';
import type { BookReviewLeafInput, BookReviewLeafAssessment, BookReviewProvider } from '../book-closure/leaf-types.js';
import type { BookReviewWirePacket } from '../book-closure/transport-types.js';
import type { BookReviewProviderHooks } from './book-review-provider.js';
import { validateBookReviewWire } from './book-review-wire.js';
import { stopCopilotRuntime } from './copilot-runtime-compat.js';
import { assertBookReviewOperation, bookReviewOperationPacket, leafBookReviewOperation,
  type BookReviewOperation } from './book-review-operation.js';
import { CopilotScopedOperationProvider } from './copilot-scoped-operation-provider.js';
import type { ScopedOperationImageInput } from './scoped-operation-provider.js';

export interface CopilotBookReviewerOptions {
  accountId: string; modelId: string; authorization: CopilotAuthorization; hooks: BookReviewProviderHooks; experimental: true;
  timeoutMs?: number; maxModelRequests?: number;
  testOnly?: { runtimePath?: string; provider?: ProviderConfig; fetch?: typeof globalThis.fetch; stopRuntime?: typeof stopCopilotRuntime };
}
export interface CopilotBookReviewOperationProviderOptions<Input, Submission> extends CopilotBookReviewerOptions {
  operation: BookReviewOperation<Input, Submission>;
  initialImage?: ScopedOperationImageInput;
}
/** Review remains a distinct registered contract over the shared empty runtime. */
export class CopilotBookReviewOperationProvider<Input, Submission> extends CopilotScopedOperationProvider<Input, Submission, BookReviewWirePacket> {
  constructor(options: CopilotBookReviewOperationProviderOptions<Input, Submission>) {
    assertBookReviewOperation(options.operation);
    const operation = options.operation;
    super({ ...options,
      operation: { instructions: operation.instructions, schema: operation.schema, toolName: operation.toolName,
        packet: input => bookReviewOperationPacket(operation, input), validateWire: validateBookReviewWire,
        validateSubmission: operation.validateSubmission },
      transport: bookReview => ({ bookReview }) });
  }
}
/** Existing leaf API stays fixed; callers cannot swap its operation. */
export class CopilotBookReviewer extends CopilotBookReviewOperationProvider<BookReviewLeafInput, BookReviewLeafAssessment> implements BookReviewProvider {
  constructor(options: CopilotBookReviewerOptions) { super({ ...options, operation: leafBookReviewOperation }); }
}
