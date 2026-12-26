import type { Api, Model } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { ApiRequestHooks } from './api-types.js';
import type { BookReviewActualWire, BookReviewRawOutput, BookReviewTransport, BookReviewWirePacket } from '../book-closure/leaf-types.js';
import type { LiteraryImageTransport } from './material-image-transport.js';

export interface BookReviewProviderHooks extends ApiRequestHooks {
  recordDelivery(requestId: string, packet: BookReviewWirePacket, actual: BookReviewActualWire): Promise<void>;
  receiveRaw(requestId: string, raw: BookReviewRawOutput): Promise<void>;
}
export interface BookReviewerConnection { model: Model<Api>; streamFn: StreamFn; drain(): Promise<void> }
export interface PiBookReviewerOptions {
  hooks: BookReviewProviderHooks;
  connect(input: { hooks: ApiRequestHooks; bookReview: BookReviewTransport; imageTransport?: LiteraryImageTransport }): BookReviewerConnection | Promise<BookReviewerConnection>;
  maxModelTurns?: number;
}
