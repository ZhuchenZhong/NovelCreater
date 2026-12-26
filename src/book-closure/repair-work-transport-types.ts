import type { BookReviewActualWire, BookReviewRawOutput } from './transport-types.js';
import type { BookRepairWorkStage } from './repair-work-types.js';

/** A writing-job packet. It never carries a review task as its execution owner. */
export interface BookRepairWorkWirePacket {
  version: 'book-repair-work-wire-v1'; projectId: string; jobId: string;
  stage: BookRepairWorkStage; scopeId: string; scopeHash: string; text: string;
}
export type BookRepairWorkActualWire = BookReviewActualWire;
export type BookRepairWorkRawOutput = BookReviewRawOutput;
export interface BookRepairWorkTransport {
  packet: BookRepairWorkWirePacket;
  recordDelivery(requestId: string, wire: BookRepairWorkActualWire): Promise<void>;
  receiveRaw(requestId: string, raw: BookRepairWorkRawOutput): Promise<void>;
}
