import { createHash } from 'node:crypto';
import { DomainError } from '../core/domain.js';
import { countCodePoints, decodeManuscript, sliceCodePoints } from '../manuscript/parser.js';
import { MATERIAL_LIMITS, type MaterialEncoding, type TextMaterialExtraction } from './types.js';

export const materialHash = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex');
export function materialStable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(materialStable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${JSON.stringify(k)}:${materialStable(v)}`).join(',')}}`;
  return JSON.stringify(value);
}
export const materialDigest = (value: unknown): string => materialHash(materialStable(value));
export const materialUnits = (value: unknown): number => countCodePoints(JSON.stringify(value));
export function materialFail(code: string, message = 'Creative material data is invalid.'): never { throw new DomainError(code, message); }
export function materialBytes(value: unknown, maxBytes: number = MATERIAL_LIMITS.fileBytes): Buffer {
  if (typeof value !== 'string' || value.length > Math.ceil(maxBytes / 3) * 4) materialFail('MATERIAL_TOO_LARGE');
  const bytes = Buffer.from(value, 'base64');
  if (bytes.length > maxBytes) materialFail('MATERIAL_TOO_LARGE');
  if (bytes.toString('base64') !== value) materialFail('INVALID_MATERIAL');
  return bytes;
}
export function decodeMaterial(raw: Uint8Array, encoding: MaterialEncoding): {
  extraction: TextMaterialExtraction; text: string | null;
} {
  if (!(raw instanceof Uint8Array) || raw.byteLength > MATERIAL_LIMITS.fileBytes) materialFail('MATERIAL_TOO_LARGE');
  if (encoding !== 'utf-8' && encoding !== 'gb18030') materialFail('INVALID_MATERIAL');
  try {
    const result = decodeManuscript(raw, encoding);
    return { extraction: { recipe: 'text-lf-bom-v1', status: 'ready', textHash: result.textHash,
      textBytes: Buffer.byteLength(result.text, 'utf8'), codePoints: result.codePoints }, text: result.text };
  } catch (error) {
    if (!(error instanceof DomainError) || !error.code.startsWith('MANUSCRIPT_')) throw error;
    return { extraction: { recipe: 'text-lf-bom-v1', status: 'failed', error: error.code.replace(/^MANUSCRIPT_/u, 'MATERIAL_') }, text: null };
  }
}
export function materialSlice(text: string, start: number, end: number): string {
  try { return sliceCodePoints(text, start, end); }
  catch (error) { if (error instanceof DomainError) materialFail('MATERIAL_RANGE'); throw error; }
}
export { countCodePoints };
