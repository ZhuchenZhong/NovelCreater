import sharp from 'sharp';
import type { Metadata } from 'sharp';
import { crc32 } from 'node:zlib';
import { IMAGE_LIMITS, IMAGE_RECIPE, ImageParseError } from './image-types.js';
import type { ImageFormat, ImageResult } from './image-types.js';
import { imageHash, imageViewDimensions, validatePreparedPng } from './image-contract.js';

// This module belongs to the one-shot image process. Avoid native caches or a
// second pool of decoder threads; these are not native-memory/RSS guarantees.
sharp.cache(false);
sharp.concurrency(1);
function invalid(): never { throw new ImageParseError('invalid-image'); }
function unsupported(): never { throw new ImageParseError('unsupported-image'); }
function geometry(width: number, height: number): { width: number; height: number } {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) invalid();
  if (width > IMAGE_LIMITS.sourceEdge || height > IMAGE_LIMITS.sourceEdge || width * height > IMAGE_LIMITS.sourcePixels) throw new ImageParseError('pixel-limit');
  return { width, height };
}

function png(bytes: Buffer): { width: number; height: number } {
  let offset = 8, count = 0, dimensions: { width: number; height: number } | undefined, data = false, endedData = false;
  while (offset < bytes.length) {
    if (++count > IMAGE_LIMITS.chunks || offset + 12 > bytes.length) invalid();
    const length = bytes.readUInt32BE(offset), end = offset + 12 + length;
    if (end > bytes.length) invalid();
    const kind = bytes.toString('latin1', offset + 4, offset + 8);
    if (!/^[A-Za-z]{4}$/u.test(kind) || crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) invalid();
    if (['acTL', 'fcTL', 'fdAT'].includes(kind)) throw new ImageParseError('animated-image');
    if (kind === 'IHDR') {
      if (count !== 1 || length !== 13 || dimensions) invalid();
      dimensions = geometry(bytes.readUInt32BE(offset + 8), bytes.readUInt32BE(offset + 12));
    } else if (!dimensions) invalid();
    if (kind === 'IDAT') { if (endedData) invalid(); data = true; }
    else if (data) endedData = true;
    if (kind === 'IEND') { if (length || end !== bytes.length || !data || !dimensions) invalid(); return dimensions; }
    offset = end;
  }
  return invalid();
}

function jpeg(bytes: Buffer): { width: number; height: number } {
  let offset = 2, count = 0, entropy = false, scan = false, dimensions: { width: number; height: number } | undefined;
  while (offset < bytes.length) {
    if (entropy) {
      // Entropy-coded bytes may contain escaped FF or restart markers. Only an
      // unescaped marker changes the enclosing JPEG structure.
      while (offset < bytes.length && bytes[offset] !== 0xff) offset++;
    }
    if (offset + 1 >= bytes.length || bytes[offset++] !== 0xff) invalid();
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) invalid();
    const marker = bytes[offset++]!;
    if (entropy && marker === 0) continue;
    if (++count > IMAGE_LIMITS.chunks) invalid();
    if (marker >= 0xd0 && marker <= 0xd7) { if (!entropy) invalid(); continue; }
    entropy = false;
    if (marker === 0xd9) { if (offset !== bytes.length || !scan || !dimensions) invalid(); return dimensions; }
    if (marker === 0 || marker === 0xd8 || marker === 0x01 || offset + 2 > bytes.length) invalid();
    const length = bytes.readUInt16BE(offset), end = offset + length;
    if (length < 2 || end > bytes.length) invalid();
    // The supported baseline/extended-sequential/progressive DCT frames have
    // known dimensions before decoding. Lossless/arithmetic/DNL are not read.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (![0xc0, 0xc1, 0xc2].includes(marker)) unsupported();
      if (dimensions || length < 8) invalid();
      dimensions = geometry(bytes.readUInt16BE(offset + 5), bytes.readUInt16BE(offset + 3));
      const components = bytes[offset + 7]!;
      if (![1, 3, 4].includes(components) || length !== 8 + 3 * components) invalid();
    }
    if (marker === 0xdc) unsupported();
    if (marker === 0xda) { if (!dimensions || length < 6) invalid(); scan = true; entropy = true; }
    offset = end;
  }
  return invalid();
}

function webp(bytes: Buffer): { width: number; height: number } {
  if (bytes.length < 20 || bytes.readUInt32LE(4) + 8 !== bytes.length) invalid();
  let offset = 12, count = 0, canvas: { width: number; height: number } | undefined, image: { width: number; height: number } | undefined;
  while (offset < bytes.length) {
    if (++count > IMAGE_LIMITS.chunks || offset + 8 > bytes.length) invalid();
    const kind = bytes.toString('latin1', offset, offset + 4), length = bytes.readUInt32LE(offset + 4), start = offset + 8, end = start + length;
    if (end + (length % 2) > bytes.length || length % 2 && bytes[end] !== 0) invalid();
    if (kind === 'ANIM' || kind === 'ANMF') throw new ImageParseError('animated-image');
    if (kind === 'VP8X') {
      if (count !== 1 || canvas || length !== 10) invalid();
      if (bytes[start]! & 2) throw new ImageParseError('animated-image');
      if (bytes[start]! & 0xc1 || bytes.readUIntLE(start + 1, 3)) invalid();
      canvas = geometry(bytes.readUIntLE(start + 4, 3) + 1, bytes.readUIntLE(start + 7, 3) + 1);
    }
    if (kind === 'VP8 ' || kind === 'VP8L') {
      if (image) invalid();
      if (kind === 'VP8 ') {
        if (length < 10 || bytes[start]! & 1 || !bytes.subarray(start + 3, start + 6).equals(Buffer.from([0x9d, 0x01, 0x2a]))) invalid();
        image = geometry(bytes.readUInt16LE(start + 6) & 0x3fff, bytes.readUInt16LE(start + 8) & 0x3fff);
      } else {
        if (length < 5 || bytes[start] !== 0x2f) invalid();
        const bits = bytes.readUInt32LE(start + 1);
        if (bits >>> 29) invalid();
        image = geometry((bits & 0x3fff) + 1, ((bits >>> 14) & 0x3fff) + 1);
      }
    }
    offset = end + (length % 2);
  }
  if (!image || canvas && (canvas.width !== image.width || canvas.height !== image.height)) invalid();
  return image;
}

function preflight(bytes: Buffer, format: ImageFormat): { width: number; height: number } {
  let detected: ImageFormat;
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) detected = 'png';
  else if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) detected = 'jpeg';
  else if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') detected = 'webp';
  else return unsupported();
  if (format !== detected) throw new ImageParseError('format-mismatch');
  return detected === 'png' ? png(bytes) : detected === 'jpeg' ? jpeg(bytes) : webp(bytes);
}

/** Strip ancillary chunks from the freshly encoded PNG. In particular sharp
 * can retain pHYs density even without keepMetadata; no source tags are copied. */
function pixelPng(bytes: Buffer): Buffer {
  const kept = [bytes.subarray(0, 8)]; let offset = 8, count = 0;
  while (offset < bytes.length) {
    if (++count > IMAGE_LIMITS.chunks || offset + 12 > bytes.length) throw Error('Invalid encoded PNG');
    const end = offset + bytes.readUInt32BE(offset) + 12;
    if (end > bytes.length) throw Error('Invalid encoded PNG');
    const kind = bytes.toString('latin1', offset + 4, offset + 8);
    if (['IHDR', 'IDAT', 'IEND'].includes(kind)) kept.push(bytes.subarray(offset, end));
    offset = end;
  }
  return Buffer.concat(kept);
}

function decoderFailure(error: unknown): never {
  // These are pinned libvips/Sharp content errors. Allocation, module loading,
  // I/O and unknown errors stay runtime failures, not permanent source verdicts.
  if (error instanceof Error) {
    if (/Input image exceeds pixel limit/u.test(error.message)) throw new ImageParseError('pixel-limit');
    if (!/memory|alloc|timeout|timed out|operation was blocked|cancel/iu.test(error.message)
        && /^(?:Input (?:buffer|file) (?:has corrupt header|contains unsupported image format)|(?:pngload|jpegload|webpload)(?:_buffer)?:|(?:VipsJpeg|libspng|spng|libpng):|vipspng: libpng read error|webp2vips: unable to read pixels)/u.test(error.message)) invalid();
  }
  throw error;
}

/** Only owned bounded bytes enter the decoder: never filenames, URLs, streams,
 * SVG, caller options or first-frame fallbacks. Run in the isolated image host. */
export async function normalizeImage(bytes: Buffer, format: ImageFormat): Promise<ImageResult> {
  if (!Buffer.isBuffer(bytes) || !['png', 'jpeg', 'webp'].includes(format) || bytes.length > IMAGE_LIMITS.rawBytes) throw Error('Invalid image input');
  const dimensions = preflight(bytes, format);
  const options = { failOn: 'warning' as const, limitInputPixels: IMAGE_LIMITS.sourcePixels, limitInputChannels: 4, unlimited: false, animated: false, pages: 1 };
  let metadata: Metadata;
  try { metadata = await sharp(bytes, options).metadata(); } catch (error) { return decoderFailure(error); }
  if (metadata.format !== format || metadata.width !== dimensions.width || metadata.height !== dimensions.height) invalid();
  if (metadata.pages !== undefined && metadata.pages !== 1) throw new ImageParseError('animated-image');
  const orientation = metadata.orientation ?? 1;
  if (!Number.isInteger(orientation) || orientation < 1 || orientation > 8) invalid();
  const view = imageViewDimensions(dimensions.width, dimensions.height, orientation);
  let encoded: Buffer;
  try {
    encoded = await sharp(bytes, options).autoOrient().resize(view.width, view.height, { fit: 'fill', withoutEnlargement: true, kernel: 'lanczos3' })
      .toColourspace('srgb').png({ compressionLevel: 6, palette: false, progressive: false, adaptiveFiltering: false }).toBuffer();
  } catch (error) { return decoderFailure(error); }
  const data = pixelPng(encoded);
  if (data.length > IMAGE_LIMITS.viewBytes) throw new ImageParseError('image-output-limit');
  validatePreparedPng(data, view.width, view.height);
  return { version: 'image-preparation-v1', format, recipe: IMAGE_RECIPE, rawHash: imageHash(bytes), rawBytes: bytes.length,
    status: 'prepared', source: { ...dimensions, orientation, hasAlpha: metadata.hasAlpha },
    view: { ...view, hash: imageHash(data), bytes: data.length, mimeType: 'image/png', colourSpace: 'srgb', bitDepth: 8 }, dataBase64: data.toString('base64') };
}
