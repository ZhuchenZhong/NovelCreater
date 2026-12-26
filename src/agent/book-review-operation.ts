import type { TSchema } from 'typebox';
import { BOOK_REVIEW_INSTRUCTIONS, bookReviewLeafSchema, buildBookReviewPacket, validateNewBookReviewLeafAssessment } from '../book-closure/leaf-domain.js';
import type { BookReviewLeafInput, BookReviewLeafAssessment } from '../book-closure/leaf-types.js';
import type { BookReviewOperationStage, BookReviewWirePacket, BookReviewWirePacketV2, BookReviewWirePacketV3 } from '../book-closure/transport-types.js';
import { validateBookReviewPacket } from './book-review-wire.js';
import { BOOK_REVIEW_OPERATION_TOOLS } from './book-review-tool-names.js';

export { BOOK_REVIEW_OPERATION_TOOLS } from './book-review-tool-names.js';
export interface BookReviewOperationResult<Submission> { requestId: string; submission: Submission }
export interface BookReviewOperationProvider<Input, Submission> {
  assess(input: Input, signal: AbortSignal): Promise<BookReviewOperationResult<Submission>>;
  drain(): Promise<void>;
}
interface Definition<Input, Submission> {
  instructions: string; schema: TSchema;
  buildPacket(input: Input): BookReviewWirePacket;
  validateSubmission(value: unknown, input: Input): Submission;
}
declare const trusted: unique symbol;
export interface BookReviewOperation<Input, Submission> extends Definition<Input, Submission> {
  readonly [trusted]: true;
  readonly stage: 'leaf' | 'reader' | BookReviewOperationStage;
  readonly toolName: (typeof BOOK_REVIEW_OPERATION_TOOLS)[keyof typeof BOOK_REVIEW_OPERATION_TOOLS];
}
const registered = new WeakSet<object>();
const fail = (): never => { throw new Error('BOOK_REVIEW_OPERATION_INVALID'); };
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') { Object.freeze(value); for (const child of Object.values(value)) freeze(child); }
  return value;
}
function define<Input, Submission>(stage: BookReviewOperation<Input, Submission>['stage'], definition: Definition<Input, Submission>): BookReviewOperation<Input, Submission> {
  if (!Object.hasOwn(BOOK_REVIEW_OPERATION_TOOLS, stage) || typeof definition.instructions !== 'string' || !definition.instructions.trim()
    || !definition.schema || typeof definition.schema !== 'object' || typeof definition.buildPacket !== 'function' || typeof definition.validateSubmission !== 'function') return fail();
  const operation = Object.freeze({ stage, toolName: BOOK_REVIEW_OPERATION_TOOLS[stage], instructions: definition.instructions,
    schema: freeze(structuredClone(definition.schema)), buildPacket: definition.buildPacket, validateSubmission: definition.validateSubmission });
  registered.add(operation); return operation as BookReviewOperation<Input, Submission>;
}
/** Host-module API only. HTTP/model data cannot reconstruct the registered capability,
 * functions or choose a tool name. Domain modules provide the stage-specific validator. */
export function defineBookReviewOperation<Input, Submission>(definition: Omit<Definition<Input, Submission>, 'buildPacket'> & {
  stage: BookReviewOperationStage; buildPacket(input: Input): BookReviewWirePacketV2;
}): BookReviewOperation<Input, Submission> {
  if (!definition || !['synthesis', 'issue-review', 'final-review'].includes(definition.stage)
    || Object.keys(definition).some(key => !['stage', 'instructions', 'schema', 'buildPacket', 'validateSubmission'].includes(key))) return fail();
  return define(definition.stage, definition);
}
export function assertBookReviewOperation<Input, Submission>(operation: BookReviewOperation<Input, Submission>): void {
  if (!operation || !registered.has(operation)) fail();
}
/** Reader navigation is a separate version; existing stage contracts stay fixed. */
export function defineBookReaderOperation<Input, Submission>(definition: Omit<Definition<Input, Submission>, 'buildPacket'> & {
  buildPacket(input: Input): BookReviewWirePacketV3;
}): BookReviewOperation<Input, Submission> {
  if (!definition || Object.keys(definition).some(key => !['instructions', 'schema', 'buildPacket', 'validateSubmission'].includes(key))) return fail();
  return define('reader', definition);
}
export function bookReviewOperationPacket<Input, Submission>(operation: BookReviewOperation<Input, Submission>, input: Input): BookReviewWirePacket {
  assertBookReviewOperation(operation);
  const packet = structuredClone(operation.buildPacket(input));
  if (!packet || (operation.stage === 'leaf' ? packet.version !== 'book-review-wire-v1'
    : operation.stage === 'reader' ? packet.version !== 'book-review-wire-v3' || packet.stage !== 'reader'
      : packet.version !== 'book-review-wire-v2' || packet.stage !== operation.stage)) return fail();
  validateBookReviewPacket(packet);
  return packet;
}
export const leafBookReviewOperation = define<BookReviewLeafInput, BookReviewLeafAssessment>('leaf', {
  instructions: BOOK_REVIEW_INSTRUCTIONS, schema: bookReviewLeafSchema,
  buildPacket: buildBookReviewPacket, validateSubmission: validateNewBookReviewLeafAssessment,
});
