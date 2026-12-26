import type { TSchema } from 'typebox';
import type { ApiRequestHooks } from './api-types.js';
import type { BookReviewerConnection } from './book-review-provider.js';
import type { BookReviewActualWire, BookReviewRawOutput } from '../book-closure/transport-types.js';
import type { ImageContent } from '@earendil-works/pi-ai';
import type { LiteraryImageTransport } from './material-image-transport.js';

/** Host-owned pixels and their final-wire checker; never a model/browser option. */
export interface ScopedOperationImageInput {
  content: ImageContent;
  transport: LiteraryImageTransport;
}

/** Host-only executable adapter. Versioned review and writing-job wrappers keep
 * their own packet validators, tools and durable execution ownership. */
export interface ScopedOperation<Input, Submission, Packet extends { text: string }> {
  instructions: string; schema: TSchema; toolName: string;
  toolMessages?: { label: string; description: string; invalidSubmission: string; acceptedSubmission: string };
  packet(input: Input): Packet;
  validateWire(actual: BookReviewActualWire, packet: Packet): unknown;
  validateSubmission(value: unknown, input: Input): Submission;
}
export interface ScopedOperationResult<Submission> { requestId: string; submission: Submission }
export interface ScopedOperationHooks<Packet> extends ApiRequestHooks {
  recordDelivery(requestId: string, packet: Packet, actual: BookReviewActualWire): Promise<void>;
  receiveRaw(requestId: string, raw: BookReviewRawOutput): Promise<void>;
}
export interface ScopedOperationTransport<Packet> {
  packet: Packet;
  recordDelivery(requestId: string, actual: BookReviewActualWire): Promise<void>;
  receiveRaw(requestId: string, raw: BookReviewRawOutput): Promise<void>;
}
export interface PiScopedOperationOptions<Input, Submission, Packet extends { text: string }> {
  operation: ScopedOperation<Input, Submission, Packet>; hooks: ScopedOperationHooks<Packet>; maxModelTurns?: number;
  initialImage?: ScopedOperationImageInput;
  connect(input: ScopedOperationTransport<Packet> & { hooks: ApiRequestHooks; imageTransport?: LiteraryImageTransport }): BookReviewerConnection | Promise<BookReviewerConnection>;
}
