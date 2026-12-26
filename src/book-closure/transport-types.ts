/** Transport receipts describe actual bytes, independently of the review stage. */
export type BookReviewOperationStage = 'synthesis' | 'issue-review' | 'final-review';
export interface BookReviewWirePacketV1 {
  version: 'book-review-wire-v1'; taskId: string; basisHash: string; unitId: string; unitHash: string;
  readId: string; payloadHash: string; text: string;
}
export interface BookReviewWirePacketV2 {
  version: 'book-review-wire-v2'; taskId: string; basisHash: string; stage: BookReviewOperationStage;
  scopeId: string; scopeHash: string; text: string;
}
export interface BookReviewWirePacketV3 {
  version: 'book-review-wire-v3'; taskId: string; basisHash: string; stage: 'reader';
  scopeId: string; scopeHash: string; text: string;
}
export type BookReviewWirePacket = BookReviewWirePacketV1 | BookReviewWirePacketV2 | BookReviewWirePacketV3;

/** Complete original terminal content, before JSON repair or tool dispatch. */
export interface BookReviewRawOutput {
  protocol: 'openai-completions' | 'openai-responses' | 'copilot-sdk-event';
  terminal: 'stop' | 'tool_calls' | 'completed'; text: string;
  toolCalls: { id: string; name: string; arguments: string }[];
}
export interface BookReviewActualWire { protocol: 'openai-completions' | 'openai-responses'; body: string }
export interface BookReviewTransport {
  packet: BookReviewWirePacket;
  /** Validated actual outbound body, only after HTTP responded. */
  recordDelivery(requestId: string, wire: BookReviewActualWire): Promise<void>;
  /** Late failed/cancelled output can be retained without adoption authority. */
  receiveRaw(requestId: string, raw: BookReviewRawOutput): Promise<void>;
}
