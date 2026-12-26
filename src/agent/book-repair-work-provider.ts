import type { BookRepairWorkInput, BookRepairWorkStage, BookRepairWorkSubmission } from '../book-closure/repair-work-types.js';
import type { BookRepairWorkTransport, BookRepairWorkWirePacket } from '../book-closure/repair-work-transport-types.js';
import type { ApiRequestHooks } from './api-types.js';
import type { BookReviewerConnection } from './book-review-provider.js';
import type { ScopedOperationHooks, ScopedOperationImageInput } from './scoped-operation-provider.js';
import type { LiteraryImageTransport } from './material-image-transport.js';
import { PiScopedOperationProvider } from './pi-scoped-operation-provider.js';
import { CopilotScopedOperationProvider, type CopilotScopedOperationOptions } from './copilot-scoped-operation-provider.js';
import { bookRepairWorkOperation } from './book-repair-work-operation.js';

export type BookRepairWorkProviderHooks = ScopedOperationHooks<BookRepairWorkWirePacket>;
export interface PiBookRepairWorkOptions {
  stage: BookRepairWorkStage; hooks: BookRepairWorkProviderHooks; maxModelTurns?: number;
  initialImage?: ScopedOperationImageInput; visualRequirement?: boolean;
  connect(input: { hooks: ApiRequestHooks; bookRepairWork: BookRepairWorkTransport; imageTransport?: LiteraryImageTransport }): BookReviewerConnection | Promise<BookReviewerConnection>;
}
export class PiBookRepairWorkProvider extends PiScopedOperationProvider<BookRepairWorkInput, BookRepairWorkSubmission, BookRepairWorkWirePacket> {
  constructor(options: PiBookRepairWorkOptions) {
    super({ hooks: options.hooks, maxModelTurns: options.maxModelTurns, initialImage: options.initialImage,
      operation: bookRepairWorkOperation(options.stage, options.visualRequirement ?? options.initialImage !== undefined, options.initialImage !== undefined),
      connect: ({ hooks, imageTransport, ...bookRepairWork }) => options.connect({ hooks, bookRepairWork, ...(imageTransport ? { imageTransport } : {}) }) });
  }
}
export type CopilotBookRepairWorkOptions = Omit<CopilotScopedOperationOptions<BookRepairWorkInput, BookRepairWorkSubmission, BookRepairWorkWirePacket>, 'operation' | 'transport'> & { stage: BookRepairWorkStage; visualRequirement?: boolean };
export class CopilotBookRepairWorkProvider extends CopilotScopedOperationProvider<BookRepairWorkInput, BookRepairWorkSubmission, BookRepairWorkWirePacket> {
  constructor(options: CopilotBookRepairWorkOptions) {
    super({ ...options, operation: bookRepairWorkOperation(options.stage, options.visualRequirement ?? options.initialImage !== undefined, options.initialImage !== undefined), transport: bookRepairWork => ({ bookRepairWork }) });
  }
}
