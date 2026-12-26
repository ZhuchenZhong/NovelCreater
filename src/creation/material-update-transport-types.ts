import type { BookReviewActualWire, BookReviewRawOutput } from '../book-closure/transport-types.js';
import type { MaterialUpdateWirePacket } from './material-update-task-types.js';

/** Shared transport envelopes; their book-specific execution authority is not reused. */
export type MaterialUpdateActualWire = BookReviewActualWire;
export type MaterialUpdateRawOutput = BookReviewRawOutput;
export interface MaterialUpdateTransport {
  packet: MaterialUpdateWirePacket;
  recordDelivery(requestId: string, actual: MaterialUpdateActualWire): Promise<void>;
  receiveRaw(requestId: string, raw: MaterialUpdateRawOutput): Promise<void>;
}
