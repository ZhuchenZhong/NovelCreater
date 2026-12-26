import { extractDocument, DocumentRuntimeError } from './document-host.js';
import { DOCUMENT_LIMITS, DOCUMENT_RECIPES, type DocumentFormat } from './document-types.js';
import { documentArtifact, documentMaterialExtraction, documentSummary, documentWindow, type DocumentExtractionArtifact } from './document-artifact.js';
import type { DocumentMaterialExtraction, MaterialDocumentRuntimeCode, MaterialDocumentSummary } from './types.js';
import { MATERIAL_LIMITS } from './types.js';
import { materialHash, materialFail, materialSlice, materialUnits } from './parser.js';

declare const preparedBrand: unique symbol;
export interface PreparedDocumentMaterial { readonly [preparedBrand]: true }
interface PreparedData {
  projectId: string; generation: number; format: DocumentFormat; raw: Buffer;
  extraction: DocumentMaterialExtraction; artifact: DocumentExtractionArtifact | null; text: string | null;
}
const capabilities = new WeakMap<PreparedDocumentMaterial, PreparedData>();
const runtimeFailures: readonly string[] = ['DOCUMENT_TIMEOUT', 'DOCUMENT_OUTPUT_LIMIT', 'DOCUMENT_RUNTIME_FAILED'];
function data(prepared: PreparedDocumentMaterial): PreparedData {
  const value = prepared && typeof prepared === 'object' ? capabilities.get(prepared) : undefined;
  if (!value) return materialFail('MATERIAL_PREPARATION_REQUIRED');
  return value;
}
export async function prepareDocumentMaterial(projectId: string, generation: number, raw: Uint8Array, format: DocumentFormat,
  options: { signal?: AbortSignal } = {}): Promise<PreparedDocumentMaterial> {
  if (typeof projectId !== 'string' || !projectId.trim() || projectId.length > 120 || !Number.isSafeInteger(generation) || generation < 0
      || !(raw instanceof Uint8Array) || !['docx', 'pdf'].includes(format) || !options || typeof options !== 'object' || Array.isArray(options)
      || Object.keys(options).some(key => key !== 'signal') || options.signal !== undefined && !(options.signal instanceof AbortSignal)) throw new DocumentRuntimeError('DOCUMENT_INVALID_INPUT');
  if (raw.byteLength > DOCUMENT_LIMITS.rawBytes) throw new DocumentRuntimeError('DOCUMENT_TOO_LARGE');
  const bytes = Buffer.from(raw);
  let artifact: DocumentExtractionArtifact | null = null, text: string | null = null, extraction: DocumentMaterialExtraction;
  try {
    const result = await extractDocument(bytes, format, options);
    artifact = documentArtifact(result); text = result.status === 'extracted' ? result.text : null;
    extraction = documentMaterialExtraction(artifact);
  } catch (error) {
    if (!(error instanceof DocumentRuntimeError) || !runtimeFailures.includes(error.code)) throw error;
    extraction = { recipe: DOCUMENT_RECIPES[format], status: 'unprocessed', error: error.code as MaterialDocumentRuntimeCode };
  }
  if (options.signal?.aborted) throw new DocumentRuntimeError('DOCUMENT_CANCELLED');
  const prepared = Object.freeze({}) as PreparedDocumentMaterial;
  capabilities.set(prepared, { projectId, generation, format, raw: bytes, artifact, text, extraction });
  return prepared;
}
export function preparedDocumentPreview(prepared: PreparedDocumentMaterial): {
  format: DocumentFormat; encoding: 'binary'; rawHash: string; rawBytes: number; extraction: DocumentMaterialExtraction; document?: MaterialDocumentSummary;
} {
  const value = data(prepared);
  return { format: value.format, encoding: 'binary', rawHash: materialHash(value.raw), rawBytes: value.raw.length,
    extraction: structuredClone(value.extraction), ...(value.artifact ? { document: documentSummary(value.artifact) } : {}) };
}
export function preparedDocumentPage(prepared: PreparedDocumentMaterial, offset: number, limit: number = MATERIAL_LIMITS.textCodePoints) {
  const value = data(prepared);
  if (!value.artifact || value.artifact.status !== 'extracted' || value.text === null) return materialFail('MATERIAL_EXTRACTION_FAILED');
  const { artifact, text } = value;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > artifact.codePoints || !Number.isSafeInteger(limit) || limit < 1 || limit > MATERIAL_LIMITS.textCodePoints) materialFail('MATERIAL_RANGE');
  const page = (end: number) => ({ offset, text: materialSlice(text, offset, end), length: end - offset, total: artifact.codePoints,
    nextOffset: end < artifact.codePoints ? end : null, document: documentWindow(artifact, offset, end) });
  let low = offset, high = Math.min(artifact.codePoints, offset + limit);
  while (low < high) { const mid = Math.ceil((low + high) / 2); if (materialUnits(page(mid)) <= MATERIAL_LIMITS.pageUnits - 2048) low = mid; else high = mid - 1; }
  if (low === offset && offset < artifact.codePoints) materialFail('MATERIAL_READ_BUDGET');
  return page(low);
}
/** Same-process capability only; JSON, a hash, and a caller-made parser result cannot mint it. */
export function consumePreparedDocumentMaterial(prepared: PreparedDocumentMaterial, projectId: string, generation: number, raw: Uint8Array, format: DocumentFormat): PreparedData {
  const value = data(prepared);
  if (value.projectId !== projectId || value.generation !== generation || value.format !== format || !value.raw.equals(raw)) materialFail('MATERIAL_PREPARATION_CHANGED');
  capabilities.delete(prepared);
  return value;
}
