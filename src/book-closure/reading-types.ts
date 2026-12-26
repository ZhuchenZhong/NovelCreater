/** Manuscript coverage only. A reading manifest is never a literary completion verdict. */
export interface BookReadingLimits {
  maxTextCodePoints: number;
  maxPayloadCodePoints: number;
  maxPayloadBytes: number;
  maxRanges: number;
}
export interface BookReadingChapter {
  projectId: string; chapter: number; candidateId: string; canonRevision: number;
  textHash: string; text: string;
}
export interface BookReadingIdentity {
  chapter: number; candidateId: string; canonRevision: number; textHash: string;
  codePoints: number; hanCharacters: number;
}
export interface BookReadingRange {
  chapter: number; candidateId: string; canonRevision: number; textHash: string;
  start: number; end: number; rangeHash: string;
}
export interface BookReadingUnit {
  id: string; ordinal: number; ranges: BookReadingRange[];
  codePoints: number; payloadCodePoints: number; payloadBytes: number; hash: string;
}
export interface BookReadingManifest {
  version: 'book-reading-manifest-v1';
  projectId: string; canonRevision: number;
  chapterCount: number; codePoints: number; hanCharacters: number; identityHash: string;
  limits: BookReadingLimits; chapters: BookReadingIdentity[]; units: BookReadingUnit[]; hash: string;
}
export interface BookReadingPayload {
  version: 'book-reading-unit-v1'; projectId: string; canonRevision: number;
  manifestHash: string; unitId: string;
  ranges: (BookReadingRange & { text: string })[];
}
export interface BookReadingDelivery {
  payload: BookReadingPayload; payloadHash: string;
  payloadCodePoints: number; payloadBytes: number;
}
export type BookReadingResolver = (candidateId: string) => BookReadingChapter;
