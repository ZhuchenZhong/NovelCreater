import { IMAGE_REFERENCE_TARGETS, MATERIAL_ENCODINGS, MATERIAL_FORMATS, MATERIAL_LIMITS, MATERIAL_PURPOSES } from './types.js';
import type { MaterialCreationBinding, MaterialEvidence, MaterialReadQuery, MaterialReadScope, MaterialVersion, MaterialVersionRef, SaveMaterialInput } from './types.js';
import { materialDigest, materialFail as fail, materialUnits } from './parser.js';
import { DOCUMENT_FAILURES, DOCUMENT_ISSUES, DOCUMENT_LIMITS, DOCUMENT_RECIPES } from './document-types.js';
import { IMAGE_FAILURES, IMAGE_LIMITS, IMAGE_RECIPE } from './image-types.js';
import { imageViewDimensions } from './image-contract.js';
import { isImageFormat } from './image-material.js';

export const materialInteger = (v: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
export const materialHashString = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/u.test(v);
export const materialString = (v: unknown, max: number, empty = false): v is string => typeof v === 'string' && (empty || !!v.trim()) && v.length <= max && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ud800-\udfff\ufffe\uffff]/u.test(v);
export function materialExact(v: unknown, required: string[], optional: string[] = []): asserts v is Record<string, unknown> {
  if (!v || typeof v !== 'object' || Array.isArray(v) || required.some(k => !Object.hasOwn(v, k)) || Object.keys(v).some(k => (!required.includes(k) && !optional.includes(k)) || (v as Record<string, unknown>)[k] === undefined)) fail('INVALID_MATERIAL');
}
export function validateMaterialRef(v: unknown): asserts v is MaterialVersionRef {
  materialExact(v, ['materialId', 'version', 'hash']);
  if (!materialString(v.materialId, 120) || !materialInteger(v.version, 1, MATERIAL_LIMITS.projectVersions) || !materialHashString(v.hash)) fail('INVALID_MATERIAL');
}
export function validateMaterialBinding(v: unknown): asserts v is MaterialCreationBinding {
  materialExact(v, ['inputHash', 'creationRevision', 'creationHash', 'attemptKey']);
  if (!materialHashString(v.inputHash) || !materialHashString(v.creationHash) || !materialInteger(v.creationRevision) || !materialString(v.attemptKey, 240)) fail('INVALID_MATERIAL_SCOPE');
}
export const materialRef = (v: MaterialVersion): MaterialVersionRef => ({ materialId: v.materialId, version: v.version, hash: v.hash });
export function validateMaterialInput(v: unknown): asserts v is SaveMaterialInput {
  materialExact(v, ['filename', 'title', 'sourceNote', 'format', 'encoding', 'purpose', 'selected', 'hidden'], ['materialId', 'expected', 'rawBase64', 'acceptedTextOnly', 'imageReference']);
  if (!materialString(v.filename, 240) || /[/\\\r\n\t]/u.test(v.filename) || !materialString(v.title, 240) || /[\r\n\t]/u.test(v.title)
    || !materialString(v.sourceNote, 2000, true) || !MATERIAL_FORMATS.includes(v.format as never) || !MATERIAL_ENCODINGS.includes(v.encoding as never)
    || !MATERIAL_PURPOSES.includes(v.purpose as never) || typeof v.selected !== 'boolean' || typeof v.hidden !== 'boolean') fail('INVALID_MATERIAL');
  const document = v.format === 'docx' || v.format === 'pdf', image = isImageFormat(v.format);
  if ((document || image) !== (v.encoding === 'binary') || !document && Object.hasOwn(v, 'acceptedTextOnly')
    || !image && Object.hasOwn(v, 'imageReference') || image && v.purpose === 'existing-prose') fail('INVALID_MATERIAL');
  if (v.imageReference !== undefined && v.imageReference !== null) {
    materialExact(v.imageReference, ['target', 'description', 'focus']);
    const ref = v.imageReference;
    if (!IMAGE_REFERENCE_TARGETS.includes(ref.target as never) || !materialString(ref.description, 2000, true)
      || !Array.isArray(ref.focus) || ref.focus.length > 8 || ref.focus.some(item => !materialString(item, 80))) fail('INVALID_MATERIAL');
  }
  if (v.acceptedTextOnly !== undefined && v.acceptedTextOnly !== null) {
    materialExact(v.acceptedTextOnly, ['artifactHash']); if (!materialHashString(v.acceptedTextOnly.artifactHash)) fail('INVALID_MATERIAL');
  }
  if (v.materialId !== undefined || v.expected !== undefined) {
    validateMaterialRef(v.expected); if (v.materialId !== v.expected.materialId) fail('INVALID_MATERIAL');
  } else if (typeof v.rawBase64 !== 'string') fail('INVALID_MATERIAL');
  if (v.rawBase64 !== undefined && typeof v.rawBase64 !== 'string') fail('INVALID_MATERIAL');
}
export function materialVersionHash(v: Omit<MaterialVersion, 'hash'>): string { return materialDigest(v); }
export function validateMaterialVersion(v: unknown): asserts v is MaterialVersion {
  materialExact(v, ['materialId', 'version', 'hash', 'projectId', 'previous', 'filename', 'title', 'sourceNote', 'format', 'encoding', 'purpose', 'selected', 'hidden', 'rawHash', 'rawBytes', 'extraction', 'createdAt'], ['acceptedTextOnly', 'imageReference']);
  const { materialId, version, hash } = v; validateMaterialRef({ materialId, version, hash });
  validateMaterialInput({ filename: v.filename, title: v.title, sourceNote: v.sourceNote, format: v.format, encoding: v.encoding, purpose: v.purpose, selected: v.selected, hidden: v.hidden, rawBase64: '', ...(Object.hasOwn(v, 'acceptedTextOnly') ? { acceptedTextOnly: v.acceptedTextOnly } : {}), ...(Object.hasOwn(v, 'imageReference') ? { imageReference: v.imageReference } : {}) });
  if (v.acceptedTextOnly === null) fail('INVALID_MATERIAL');
  if (!materialString(v.projectId, 120) || !materialInteger(v.createdAt) || !materialHashString(v.rawHash) || !materialInteger(v.rawBytes, 0, MATERIAL_LIMITS.fileBytes)) fail('INVALID_MATERIAL');
  if (version === 1) { if (v.previous !== null) fail('INVALID_MATERIAL'); }
  else { validateMaterialRef(v.previous); if (v.previous.materialId !== materialId || v.previous.version !== Number(version) - 1) fail('INVALID_MATERIAL'); }
  materialExact(v.extraction, ['recipe', 'status'], ['textHash', 'textBytes', 'codePoints', 'error', 'artifactHash', 'coverage', 'issues', 'source', 'view']);
  const e = v.extraction;
  if (isImageFormat(v.format)) {
    if (!v.imageReference || e.recipe !== IMAGE_RECIPE || !materialHashString(e.artifactHash)) fail('INVALID_MATERIAL');
    if (e.status === 'prepared') {
      materialExact(e, ['recipe', 'status', 'artifactHash', 'source', 'view']);
      materialExact(e.source, ['width', 'height', 'orientation', 'hasAlpha']);
      materialExact(e.view, ['hash', 'bytes', 'mimeType', 'width', 'height', 'colourSpace', 'bitDepth']);
      let expected: { width: number; height: number };
      try { expected = imageViewDimensions(e.source.width as number, e.source.height as number, e.source.orientation as number); } catch { return fail('INVALID_MATERIAL'); }
      if (typeof e.source.hasAlpha !== 'boolean' || !materialHashString(e.view.hash) || !materialInteger(e.view.bytes, 1, IMAGE_LIMITS.viewBytes)
        || e.view.mimeType !== 'image/png' || e.view.width !== expected.width || e.view.height !== expected.height || e.view.colourSpace !== 'srgb' || e.view.bitDepth !== 8) fail('INVALID_MATERIAL');
    } else {
      materialExact(e, ['recipe', 'status', 'artifactHash', 'error']);
      if (e.status !== 'failed' || !IMAGE_FAILURES.includes(e.error as never)) fail('INVALID_MATERIAL');
      if (v.selected) fail('MATERIAL_EXTRACTION_FAILED');
    }
    const { hash: _hash, ...body } = v; if (materialDigest(body) !== hash) fail('INVALID_MATERIAL');
    return;
  }
  const document = v.format === 'docx' || v.format === 'pdf';
  if (e.recipe !== (document ? DOCUMENT_RECIPES[v.format as 'docx' | 'pdf'] : 'text-lf-bom-v1')) fail('INVALID_MATERIAL');
  const documentFields = document && e.status !== 'unprocessed' ? ['artifactHash', 'coverage', 'issues'] : [];
  if (documentFields.length) {
    if (!materialHashString(e.artifactHash) || e.coverage !== 'text-only' || !Array.isArray(e.issues) || e.issues.length > DOCUMENT_ISSUES.length) fail('INVALID_MATERIAL');
    let previousIssue = -1;
    for (const issue of e.issues) {
      materialExact(issue, ['code', 'count']); const index = DOCUMENT_ISSUES.indexOf(issue.code as never);
      if (index <= previousIssue || !materialInteger(issue.count, 1, 1_000_000)) fail('INVALID_MATERIAL'); previousIssue = index;
    }
  }
  if (e.status === 'ready') {
    materialExact(e, ['recipe', 'status', 'textHash', 'textBytes', 'codePoints', ...documentFields]);
    if (!materialHashString(e.textHash) || !materialInteger(e.textBytes, 1, document ? DOCUMENT_LIMITS.textBytes : MATERIAL_LIMITS.projectTextBytes)
      || !materialInteger(e.codePoints, 1, document ? DOCUMENT_LIMITS.codePoints : MATERIAL_LIMITS.projectTextBytes)) fail('INVALID_MATERIAL');
    if (document && v.acceptedTextOnly !== undefined && (v.acceptedTextOnly as { artifactHash: string }).artifactHash !== e.artifactHash) fail('MATERIAL_TEXT_ONLY_REQUIRED');
    if (document && v.selected && v.acceptedTextOnly === undefined) fail('MATERIAL_TEXT_ONLY_REQUIRED');
  } else if (document && e.status === 'unprocessed') {
    materialExact(e, ['recipe', 'status', 'error']);
    if (!['DOCUMENT_TIMEOUT', 'DOCUMENT_OUTPUT_LIMIT', 'DOCUMENT_RUNTIME_FAILED'].includes(String(e.error))) fail('INVALID_MATERIAL');
    if (v.selected || v.acceptedTextOnly !== undefined) fail('MATERIAL_EXTRACTION_FAILED');
  } else {
    materialExact(e, ['recipe', 'status', 'error', ...documentFields]);
    if (e.status !== 'failed' || !(document ? DOCUMENT_FAILURES : ['MATERIAL_EMPTY', 'MATERIAL_ENCODING', 'MATERIAL_ENCODING_UNAVAILABLE', 'MATERIAL_CONTROL_CHARACTER']).includes(String(e.error) as never)) fail('INVALID_MATERIAL');
    if (v.selected || v.acceptedTextOnly !== undefined) fail('MATERIAL_EXTRACTION_FAILED');
  }
  const { hash: _hash, ...body } = v;
  if (materialDigest(body) !== hash) fail('INVALID_MATERIAL');
}
export function validateMaterialQuery(v: unknown): asserts v is MaterialReadQuery {
  materialExact(v, ['kind'], ['query', 'purpose', 'source', 'offset', 'limit', 'cursor']);
  if (v.kind === 'image') {
    materialExact(v, ['kind', 'source']); validateMaterialRef(v.source);
  } else if (v.kind === 'text') {
    materialExact(v, ['kind', 'source', 'offset'], ['limit']); validateMaterialRef(v.source);
    if (!materialInteger(v.offset) || v.limit !== undefined && !materialInteger(v.limit, 1, MATERIAL_LIMITS.textCodePoints)) fail('INVALID_MATERIAL_QUERY');
  } else if (v.kind === 'list' || v.kind === 'search') {
    materialExact(v, v.kind === 'search' ? ['kind', 'query'] : ['kind'], v.kind === 'search' ? ['source', 'limit', 'cursor'] : ['query', 'purpose', 'limit', 'cursor']);
    if (v.query !== undefined && !materialString(v.query, 200) || v.limit !== undefined && !materialInteger(v.limit, 1, MATERIAL_LIMITS.pageItems)
      || v.cursor !== undefined && !materialString(v.cursor, 2048) || v.purpose !== undefined && !MATERIAL_PURPOSES.includes(v.purpose as never)) fail('INVALID_MATERIAL_QUERY');
    if (v.source !== undefined) validateMaterialRef(v.source);
  } else fail('INVALID_MATERIAL_QUERY');
}
export function validateMaterialScope(v: unknown): asserts v is MaterialReadScope {
  materialExact(v, ['version', 'id', 'projectId', 'jobId', 'binding', 'sources', 'generation', 'createdAt', 'sealed', 'limits']);
  if (!['material-read-v1', 'material-read-v2'].includes(String(v.version)) || !materialString(v.id, 120) || !materialString(v.projectId, 120) || !materialString(v.jobId, 120)
    || !materialInteger(v.generation) || !materialInteger(v.createdAt) || typeof v.sealed !== 'boolean' || !Array.isArray(v.sources) || v.sources.length > MATERIAL_LIMITS.projectFiles) fail('INVALID_MATERIAL_SCOPE');
  validateMaterialBinding(v.binding); const ids = new Set<string>();
  for (const source of v.sources) { validateMaterialRef(source); if (ids.has(source.materialId)) fail('INVALID_MATERIAL_SCOPE'); ids.add(source.materialId); }
  materialExact(v.limits, ['pageItems', 'pageUnits', 'textCodePoints', 'reads', 'readUnits']);
  for (const key of Object.keys(v.limits) as (keyof MaterialReadScope['limits'])[]) if (v.limits[key] !== MATERIAL_LIMITS[key]) fail('INVALID_MATERIAL_SCOPE');
}
export function validateMaterialEvidenceShape(v: unknown): asserts v is MaterialEvidence {
  if (v && typeof v === 'object' && 'kind' in v) {
    const image = v as Record<string, unknown>;
    materialExact(image, ['kind', 'basis', 'readId', 'source', 'artifactHash', 'viewHash', 'path'], ['start', 'end', 'quote']);
    validateMaterialRef(image.source);
    if (image.kind !== 'image' || !['visual', 'user-description'].includes(String(image.basis)) || !materialString(image.readId, 120)
      || !materialHashString(image.artifactHash) || !materialHashString(image.viewHash) || typeof image.path !== 'string' || image.path.length > 1000
      || !/^(?:\/(?:[^~]|~[01])*)*$/u.test(image.path) || materialUnits(image) > MATERIAL_LIMITS.pageUnits) fail('MATERIAL_EVIDENCE');
    if (image.basis === 'visual') materialExact(image, ['kind', 'basis', 'readId', 'source', 'artifactHash', 'viewHash', 'path']);
    else if (!materialInteger(image.start) || !materialInteger(image.end, Number(image.start) + 1) || !materialString(image.quote, 4000)) fail('MATERIAL_EVIDENCE');
    return;
  }
  materialExact(v, ['readId', 'source', 'textHash', 'start', 'end', 'quote', 'path']); validateMaterialRef(v.source);
  if (!materialString(v.readId, 120) || !materialHashString(v.textHash) || !materialInteger(v.start) || !materialInteger(v.end, Number(v.start) + 1)
    || !materialString(v.quote, MATERIAL_LIMITS.textCodePoints * 2) || typeof v.path !== 'string' || v.path.length > 1000 || !/^(?:\/(?:[^~]|~[01])*)*$/u.test(v.path) || materialUnits(v) > MATERIAL_LIMITS.pageUnits) fail('MATERIAL_EVIDENCE');
}
export function materialPointer(value: unknown, path: string): unknown {
  let result = value;
  if (!path) return result;
  for (const raw of path.slice(1).split('/')) {
    const key = raw.replace(/~1/gu, '/').replace(/~0/gu, '~');
    if (!result || typeof result !== 'object' || !Object.hasOwn(result, key)) return undefined;
    if (Array.isArray(result) && !/^(?:0|[1-9][0-9]*)$/u.test(key)) return undefined;
    result = (result as Record<string, unknown>)[key];
  }
  return result;
}
