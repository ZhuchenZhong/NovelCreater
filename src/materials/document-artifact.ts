import { validateDocumentResult } from './document-contract.js';
import type { DocumentResult } from './document-types.js';
import type { DocumentMaterialExtraction, MaterialDocumentSummary, MaterialDocumentWindow } from './types.js';
import { materialDigest, materialFail } from './parser.js';

/** Immutable parser result; normalized text lives once in material_blobs. */
export type DocumentExtractionArtifact = (
  Omit<Extract<DocumentResult, { status: 'extracted' }>, 'text'>
  | Extract<DocumentResult, { status: 'unreadable' }>
) & { hash: string };

export function documentArtifact(result: DocumentResult): DocumentExtractionArtifact {
  const body = result.status === 'extracted' ? (({ text: _text, ...value }) => value)(result) : result;
  return { ...structuredClone(body), hash: materialDigest(body) };
}
export function documentArtifactResult(artifact: DocumentExtractionArtifact, text: string | null): DocumentResult {
  const { hash: _hash, ...body } = artifact;
  if (body.status === 'extracted') {
    if (text === null) materialFail('INVALID_MATERIAL');
    return { ...body, text };
  }
  if (text !== null) materialFail('INVALID_MATERIAL');
  return body;
}
/** Structural/storage integrity only. Archive admission must also rerun the parser. */
export function validateDocumentArtifact(value: unknown, raw: Uint8Array, text: string | null): asserts value is DocumentExtractionArtifact {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.hasOwn(value, 'text')) throw Error();
    const artifact = value as DocumentExtractionArtifact, { hash, ...body } = artifact;
    if (typeof hash !== 'string' || materialDigest(body) !== hash || !['docx', 'pdf'].includes(artifact.format)) throw Error();
    validateDocumentResult(documentArtifactResult(artifact, text), artifact.format, raw);
  } catch { materialFail('INVALID_MATERIAL'); }
}
export function documentSummary(artifact: DocumentExtractionArtifact): MaterialDocumentSummary {
  return { artifactHash: artifact.hash, coverage: artifact.coverage, issues: structuredClone(artifact.issues) };
}
export function documentMaterialExtraction(artifact: DocumentExtractionArtifact): DocumentMaterialExtraction {
  const common = { recipe: artifact.recipe, ...documentSummary(artifact) };
  return artifact.status === 'extracted'
    ? { ...common, status: 'ready', textHash: artifact.textHash, textBytes: artifact.textBytes, codePoints: artifact.codePoints }
    : { ...common, status: 'failed', error: artifact.reason };
}
export function documentWindow(artifact: DocumentExtractionArtifact, start: number, end: number): MaterialDocumentWindow {
  if (artifact.status !== 'extracted') materialFail('MATERIAL_EXTRACTION_FAILED');
  // Separators are normalized text. Empty paragraphs within the returned window
  // are retained; segment coordinates never grant access outside that window.
  const segments = artifact.segments.filter(s => s.start === s.end ? s.start >= start && s.start < end : s.end > start && s.start < end);
  return { ...documentSummary(artifact), segments: structuredClone(segments) };
}
