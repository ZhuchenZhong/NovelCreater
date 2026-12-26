/** Versioned extraction contract. This describes text that was extracted, never
 * proof that a document's images, layout, or authorial meaning were understood. */
export const DOCUMENT_RECIPES = Object.freeze({
  docx: 'docx-mammoth-1.13.0-raw-v1',
  pdf: 'pdf-pdfjs-6.4.299-stream-v1',
} as const);
export type DocumentFormat = keyof typeof DOCUMENT_RECIPES;
export const DOCUMENT_LIMITS = Object.freeze({
  rawBytes: 16 * 1024 * 1024, textBytes: 8 * 1024 * 1024, codePoints: 2_000_000,
  segments: 10_000, pdfPages: 200, pdfTextItems: 200_000, imagePixels: 16_000_000,
  zipEntries: 1024, zipEntryBytes: 16 * 1024 * 1024, xmlBytes: 8 * 1024 * 1024,
  zipExpandedBytes: 64 * 1024 * 1024, xmlDepth: 128, xmlNodes: 500_000,
  outputBytes: 16 * 1024 * 1024, stderrBytes: 64 * 1024, timeoutMs: 30_000,
  heapMb: 256, concurrent: 2,
});
export const DOCUMENT_ISSUES = [
  'layout-not-preserved', 'reading-order-unverified', 'images-not-read', 'vector-graphics-not-read',
  'annotations-not-read', 'forms-not-read', 'notes-not-read', 'headers-footers-not-read',
  'line-breaks-omitted', 'checkboxes-not-read', 'tables-linearized', 'fields-not-read',
  'revisions-current-view', 'unrecognized-content', 'external-resources-not-read',
  'embedded-files-not-read', 'parser-warning', 'text-mapping-uncertain', 'empty-segments',
] as const;
export type DocumentIssueCode = typeof DOCUMENT_ISSUES[number];
export interface DocumentIssue { code: DocumentIssueCode; count: number }
export interface DocumentSegment {
  kind: 'pdf-page' | 'extracted-paragraph'; index: number; start: number; end: number;
  issues: DocumentIssueCode[];
}
export const DOCUMENT_FAILURES = [
  'invalid-document', 'encrypted-document', 'unsupported-document', 'empty-text',
  'zip-limit', 'xml-limit', 'page-limit', 'text-limit', 'segment-limit', 'image-limit',
] as const;
export type DocumentFailureCode = typeof DOCUMENT_FAILURES[number];
interface DocumentResultBase {
  version: 'document-extraction-v1'; format: DocumentFormat;
  recipe: typeof DOCUMENT_RECIPES[DocumentFormat]; rawHash: string; rawBytes: number;
  coverage: 'text-only'; issues: DocumentIssue[];
}
export type DocumentResult = DocumentResultBase & (
  { status: 'extracted'; text: string; textHash: string; textBytes: number; codePoints: number; segments: DocumentSegment[] }
  | { status: 'unreadable'; reason: DocumentFailureCode }
);
/** Only content/recipe failures belong in an artifact. Runtime errors throw from
 * the host and must not be treated as reproducible conclusions about the bytes. */
export class DocumentParseError extends Error {
  constructor(readonly code: DocumentFailureCode) { super(code); this.name = 'DocumentParseError'; }
}
