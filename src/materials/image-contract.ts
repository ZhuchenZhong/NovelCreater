import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { IMAGE_FAILURES, IMAGE_FORMATS, IMAGE_LIMITS, IMAGE_RECIPE } from './image-types.js';
import type { ImageArtifact, ImageFailureCode, ImageFormat, ImageResult } from './image-types.js';

export const imageHash = (bytes: Uint8Array | string): string => createHash('sha256').update(bytes).digest('hex');
const validInteger = (n: unknown, min: number, max: number): n is number => Number.isSafeInteger(n) && Number(n) >= min && Number(n) <= max;
function invalid(): never { throw Error('Invalid image result'); }
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length
      || keys.some(key => !Object.hasOwn(value, key))) invalid();
}
/** Fit the complete oriented picture inside the declared budgets. No crop,
 * enlargement, or padding. Flooring makes the pixel limit deterministic. */
export function imageViewDimensions(width: number, height: number, orientation: number): { width: number; height: number } {
  if (!validInteger(width, 1, IMAGE_LIMITS.sourceEdge) || !validInteger(height, 1, IMAGE_LIMITS.sourceEdge)
      || width * height > IMAGE_LIMITS.sourcePixels || !validInteger(orientation, 1, 8)) invalid();
  const w = orientation >= 5 ? height : width, h = orientation >= 5 ? width : height;
  const scale = Math.min(1, IMAGE_LIMITS.viewEdge / Math.max(w, h), Math.sqrt(IMAGE_LIMITS.viewPixels / (w * h)));
  return { width: Math.max(1, Math.floor(w * scale)), height: Math.max(1, Math.floor(h * scale)) };
}
export function unreadableImage(format: ImageFormat, bytes: Uint8Array, reason: ImageFailureCode): ImageResult {
  return { version: 'image-preparation-v1', format, recipe: IMAGE_RECIPE, rawHash: imageHash(bytes), rawBytes: bytes.byteLength,
    status: 'unreadable', reason };
}

/** Structural validation of the small normalized PNG. Only pixel chunks remain:
 * no original EXIF, GPS, XMP, comments, DPI, ICC profile or animation chunks.
 * This intentionally does not run a second native decoder in the parent. */
export function validatePreparedPng(bytes: Uint8Array, width: number, height: number): void {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > IMAGE_LIMITS.viewBytes || bytes.byteLength < 57
      || !validInteger(width, 1, IMAGE_LIMITS.viewEdge) || !validInteger(height, 1, IMAGE_LIMITS.viewEdge)
      || width * height > IMAGE_LIMITS.viewPixels) invalid();
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!b.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) invalid();
  let offset = 8, chunks = 0, data = 0, ended = false;
  while (offset < b.length) {
    if (ended || ++chunks > IMAGE_LIMITS.chunks || offset + 12 > b.length) invalid();
    const length = b.readUInt32BE(offset), end = offset + 12 + length;
    if (end > b.length) invalid();
    const type = b.toString('latin1', offset + 4, offset + 8);
    if (crc32(b.subarray(offset + 4, end - 4)) !== b.readUInt32BE(end - 4)) invalid();
    if (chunks === 1) {
      if (type !== 'IHDR' || length !== 13 || b.readUInt32BE(offset + 8) !== width || b.readUInt32BE(offset + 12) !== height
          || b[offset + 16] !== 8 || ![2, 6].includes(b[offset + 17]!) || b[offset + 18] !== 0 || b[offset + 19] !== 0 || b[offset + 20] !== 0) invalid();
    } else if (type === 'IDAT') data += length;
    else if (type === 'IEND' && length === 0 && data > 0) ended = true;
    else invalid();
    offset = end;
  }
  if (!ended || offset !== b.length) invalid();
}

/** Validate a reply against the immutable request. Caller-made JSON passing this
 * check still is not an admission capability or proof of model observation. */
export function validateImageResult(value: unknown, format: ImageFormat, raw: Uint8Array): asserts value is ImageResult {
  if (!(raw instanceof Uint8Array) || raw.byteLength > IMAGE_LIMITS.rawBytes || !IMAGE_FORMATS.includes(format)) invalid();
  if (!value || typeof value !== 'object') invalid();
  const v = value as Record<string, unknown>, ready = v.status === 'prepared';
  exact(v, ['version', 'format', 'recipe', 'rawHash', 'rawBytes', 'status', ...(ready ? ['source', 'view', 'dataBase64'] : ['reason'])]);
  if (v.version !== 'image-preparation-v1' || v.format !== format || v.recipe !== IMAGE_RECIPE || v.rawHash !== imageHash(raw) || v.rawBytes !== raw.byteLength) invalid();
  if (!ready) { if (v.status !== 'unreadable' || !IMAGE_FAILURES.includes(v.reason as never)) invalid(); return; }
  exact(v.source, ['width', 'height', 'orientation', 'hasAlpha']);
  exact(v.view, ['hash', 'bytes', 'mimeType', 'width', 'height', 'colourSpace', 'bitDepth']);
  const source = v.source, view = v.view;
  if (typeof source.hasAlpha !== 'boolean') invalid();
  const expected = imageViewDimensions(source.width as number, source.height as number, source.orientation as number);
  if (view.width !== expected.width || view.height !== expected.height || view.mimeType !== 'image/png' || view.colourSpace !== 'srgb'
      || view.bitDepth !== 8 || !validInteger(view.bytes, 1, IMAGE_LIMITS.viewBytes) || typeof v.dataBase64 !== 'string'
      || v.dataBase64.length !== 4 * Math.ceil(view.bytes / 3)) invalid();
  const data = Buffer.from(v.dataBase64, 'base64');
  if (data.length !== view.bytes || data.toString('base64') !== v.dataBase64 || imageHash(data) !== view.hash) invalid();
  validatePreparedPng(data, expected.width, expected.height);
  // The recipe preserves alpha; a decoder must not silently flatten it.
  if ((data[25] === 6) !== source.hasAlpha) invalid();
}

/** A compact, canonical manifest, kept separately from its content-addressed
 * bytes. Its recipe fixes transforms; neither base64 nor current timestamps are
 * included in the artifact hash. */
export function imageArtifact(value: ImageResult | ImageArtifact): ImageArtifact {
  const base = { version: value.version, format: value.format, recipe: value.recipe, rawHash: value.rawHash, rawBytes: value.rawBytes };
  return value.status === 'unreadable' ? { ...base, status: 'unreadable', reason: value.reason } : {
    ...base, status: 'prepared', source: { width: value.source.width, height: value.source.height, orientation: value.source.orientation, hasAlpha: value.source.hasAlpha },
    view: { hash: value.view.hash, bytes: value.view.bytes, mimeType: value.view.mimeType, width: value.view.width, height: value.view.height, colourSpace: value.view.colourSpace, bitDepth: value.view.bitDepth },
  };
}
export const imageArtifactHash = (value: ImageArtifact): string => imageHash(JSON.stringify(imageArtifact(value)));
