import type { MaterialReadHit, MaterialReadQuery, MaterialReadResult, MaterialVersion, MaterialVersionRef } from './types.js';
import { MATERIAL_LIMITS, MATERIAL_IMAGE_READ_LIMITS } from './types.js';
import { materialExact, materialInteger, materialRef, validateMaterialQuery } from './domain.js';
import { countCodePoints, materialDigest, materialFail as fail, materialSlice, materialStable, materialUnits } from './parser.js';
import { documentWindow, type DocumentExtractionArtifact } from './document-artifact.js';
import { isDocumentExtraction, isImageFormat } from './image-material.js';

const RESULT_UNITS = MATERIAL_LIMITS.pageUnits - 2048;
function cursor(key: string, position: number, offset = 0): string { return Buffer.from(JSON.stringify({ key, position, offset })).toString('base64url'); }
function position(value: string | undefined, key: string): { position: number; offset: number } {
  if (!value) return { position: 0, offset: 0 };
  try {
    const raw = Buffer.from(value, 'base64url'); if (raw.toString('base64url') !== value) fail('MATERIAL_CURSOR_CHANGED');
    const parsed: unknown = JSON.parse(raw.toString('utf8')); materialExact(parsed, ['key', 'position', 'offset']);
    if (parsed.key !== key || !materialInteger(parsed.position, 0, MATERIAL_LIMITS.projectFiles) || !materialInteger(parsed.offset, 0, MATERIAL_LIMITS.projectTextBytes)) fail('MATERIAL_CURSOR_CHANGED');
    return { position: parsed.position, offset: parsed.offset };
  } catch { return fail('MATERIAL_CURSOR_CHANGED'); }
}
export function materialQueryResult(sources: MaterialVersion[], resolveText: (source: MaterialVersion) => string, basis: string, query: MaterialReadQuery,
  resolveDocument?: (source: MaterialVersion) => DocumentExtractionArtifact | undefined): MaterialReadResult {
  validateMaterialQuery(query);
  const { cursor: _cursor, ...baseQuery } = query as MaterialReadQuery & { cursor?: string };
  const key = materialDigest({ basis, query: baseQuery });
  if (query.kind === 'image') {
    const source = sources.find(v => sameMaterialRef(materialRef(v), query.source));
    if (!source) fail('MATERIAL_SOURCE_NOT_ALLOWED');
    if (!isImageFormat(source.format)) fail('MATERIAL_NOT_IMAGE');
    if (source.extraction.status !== 'prepared' || !source.imageReference) fail('MATERIAL_IMAGE_NOT_PREPARED');
    if (source.extraction.view.bytes > MATERIAL_IMAGE_READ_LIMITS.viewBytes) fail('MATERIAL_IMAGE_READ_LIMIT');
    const result = { kind: 'image' as const, source: materialRef(source), artifactHash: source.extraction.artifactHash,
      view: structuredClone(source.extraction.view), reference: structuredClone(source.imageReference) };
    if (materialUnits(result) > RESULT_UNITS) fail('MATERIAL_READ_BUDGET');
    return result;
  }
  if (query.kind === 'text') {
    const source = sources.find(v => materialStable(materialRef(v)) === materialStable(query.source));
    if (!source) fail('MATERIAL_SOURCE_NOT_ALLOWED');
    if (isImageFormat(source.format)) fail('MATERIAL_NOT_TEXT');
    if (source.extraction.status !== 'ready') fail('MATERIAL_EXTRACTION_FAILED');
    const start = query.offset, total = source.extraction.codePoints;
    let end = Math.min(total, start + (query.limit ?? MATERIAL_LIMITS.textCodePoints));
    if (start > total) fail('MATERIAL_RANGE');
    const original = resolveText(source);
    const artifact = isDocumentExtraction(source.extraction) ? resolveDocument?.(source) : undefined;
    if (isDocumentExtraction(source.extraction) && !artifact) fail('INVALID_MATERIAL');
    const page = (to: number): Extract<MaterialReadResult, { kind: 'text' }> => ({ kind: 'text', source: materialRef(source), textHash: source.extraction.status === 'ready' ? source.extraction.textHash : '', start, end: to,
      text: materialSlice(original, start, to), total, nextOffset: to < total ? to : null, ...(artifact ? { document: documentWindow(artifact, start, to) } : {}) });
    // JSON escaping (e.g. newlines/backslashes) counts against the response budget.
    if (materialUnits(page(end)) > RESULT_UNITS) {
      let low = start, high = end;
      while (low < high) { const mid = Math.ceil((low + high) / 2); if (materialUnits(page(mid)) <= RESULT_UNITS) low = mid; else high = mid - 1; }
      end = low; if (end === start && start < total) fail('MATERIAL_READ_BUDGET');
    }
    return page(end);
  }
  const limit = query.limit ?? MATERIAL_LIMITS.pageItems;
  if (query.kind === 'list') {
    const needle = query.query?.toLowerCase(), matching = sources.filter(v => (!query.purpose || v.purpose === query.purpose) && (!needle ||
      (`${v.filename}\n${v.title}\n${v.sourceNote}` + (v.imageReference ? `\n${v.imageReference.target}\n${v.imageReference.description}\n${v.imageReference.focus.join('\n')}` : '')).toLowerCase().includes(needle)));
    let { position: offset, offset: textOffset } = position(query.cursor, key); if (offset > matching.length || textOffset) fail('MATERIAL_CURSOR_CHANGED');
    const result: Extract<MaterialReadResult, { kind: 'list' }> = { kind: 'list', items: [], total: matching.length, nextCursor: null, skipped: 0, truncated: false };
    while (offset < matching.length && result.items.length < limit) {
      const item = matching[offset]!;
      const candidate = { ...result, items: [...result.items, item], nextCursor: cursor(key, offset + 1), truncated: true };
      if (materialUnits(candidate) > RESULT_UNITS) {
        if (materialUnits({ ...candidate, items: [item] }) > RESULT_UNITS) { result.skipped++; offset++; continue; }
        break;
      }
      result.items.push(item); offset++;
    }
    result.nextCursor = offset < matching.length ? cursor(key, offset) : null; result.truncated = result.nextCursor !== null || result.skipped > 0;
    return result;
  }
  let selected = sources;
  if (query.source) {
    const found = selected.find(v => materialStable(materialRef(v)) === materialStable(query.source)); if (!found) fail('MATERIAL_SOURCE_NOT_ALLOWED'); selected = [found];
    if (isImageFormat(found.format)) fail('MATERIAL_NOT_TEXT');
  }
  let { position: sourceIndex, offset } = position(query.cursor, key); if (sourceIndex > selected.length || sourceIndex === selected.length && offset !== 0) fail('MATERIAL_CURSOR_CHANGED');
  const result: Extract<MaterialReadResult, { kind: 'search' }> = { kind: 'search', items: [], nextCursor: null, skipped: 0, truncated: false };
  while (sourceIndex < selected.length && result.items.length < limit) {
    const source = selected[sourceIndex]!;
    if (source.extraction.status !== 'ready') { result.skipped++; sourceIndex++; offset = 0; continue; }
    const text = resolveText(source);
    if (offset > text.length || offset > 0 && /[\uDC00-\uDFFF]/u.test(text[offset]!)) fail('MATERIAL_CURSOR_CHANGED');
    const match = text.indexOf(query.query, offset);
    if (match < 0) { sourceIndex++; offset = 0; continue; }
    const point = countCodePoints(text.slice(0, match)), start = Math.max(0, point - 80), end = Math.min(source.extraction.codePoints, point + countCodePoints(query.query) + 160);
    const artifact = isDocumentExtraction(source.extraction) ? resolveDocument?.(source) : undefined;
    if (isDocumentExtraction(source.extraction) && !artifact) fail('INVALID_MATERIAL');
    const item: MaterialReadHit = { source: materialRef(source), textHash: source.extraction.textHash, start, end, text: materialSlice(text, start, end),
      ...(artifact ? { document: documentWindow(artifact, start, end) } : {}) };
    const next = match + query.query.length;
    const candidate = { ...result, items: [...result.items, item], nextCursor: cursor(key, sourceIndex, next), truncated: true };
    if (materialUnits(candidate) > RESULT_UNITS) {
      if (materialUnits({ ...candidate, items: [item] }) > RESULT_UNITS) { result.skipped++; offset = next; continue; }
      break;
    }
    result.items.push(item); offset = next;
  }
  result.nextCursor = sourceIndex < selected.length ? cursor(key, sourceIndex, offset) : null; result.truncated = result.nextCursor !== null || result.skipped > 0;
  return result;
}

export function materialResultWindows(result: MaterialReadResult): MaterialReadHit[] {
  if (result.kind === 'list' || result.kind === 'image') return [];
  if (result.kind === 'search') return result.items;
  const { source, textHash, start, end, text } = result;
  return [{ source, textHash, start, end, text }];
}
export const sameMaterialRef = (a: MaterialVersionRef, b: MaterialVersionRef): boolean => a.materialId === b.materialId && a.version === b.version && a.hash === b.hash;
