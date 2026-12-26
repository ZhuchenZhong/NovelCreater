/** The host supplies the exact retained source identity and raw text. A source
 * hash can identify a structured record; it is not necessarily its text hash. */
export interface BookReviewDocumentSource {
  projectId: string;
  taskId: string;
  runId: string;
  basisHash: string;
  kind: 'leaf-assessment' | 'source-assessment' | 'issue' | 'concern' | 'material-application-document' | 'book-structure-document';
  sourceId: string;
  sourceHash: string;
}

export interface BookReviewDocumentOriginal {
  source: BookReviewDocumentSource;
  /** Exact authoritative string, including JSON whitespace and key order. */
  text: string;
}

export interface BookReviewDocumentManifest {
  version: 'book-review-document-v1';
  documentId: string;
  source: BookReviewDocumentSource;
  textHash: string;
  totalCodePoints: number;
  totalBytes: number;
  pageCount: number;
  /** Hash of the ordered page-hash array, including its final entry. */
  pagesHash: string;
}

/** Half-open Unicode code-point offsets. No final page count participates in
 * this envelope, so determining its size never depends on later pagination. */
export interface BookReviewDocumentPage {
  version: 'book-review-document-page-v1';
  documentId: string;
  source: BookReviewDocumentSource;
  index: number;
  start: number;
  end: number;
  text: string;
  hash: string;
}

export interface CompiledBookReviewDocument {
  manifest: BookReviewDocumentManifest;
  pages: BookReviewDocumentPage[];
}

/** A commitment to an ordered catalog, not proof that a model received, read,
 * or adopted any document. Verification requires the host's full originals. */
export interface BookReviewDocumentCatalog {
  version: 'book-review-document-catalog-v1';
  count: number;
  hash: string;
}
