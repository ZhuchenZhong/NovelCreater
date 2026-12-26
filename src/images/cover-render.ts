import sharp from 'sharp';
import { normalizeImage } from '../materials/image-normalize.js';
import { imageHash, validatePreparedPng } from '../materials/image-contract.js';
import { ImageParseError } from '../materials/image-types.js';
import type { ImageFormat } from '../materials/image-types.js';
import { coverManifestHash, escapeCoverText, normalizeCoverRecipe } from './cover-contract.js';
import { coverFontPath } from './cover-font.js';
import { COVER_FONT, COVER_LIMITS, COVER_RECIPE, CoverRuntimeError } from './cover-types.js';
import type { CoverManifest, CoverRecipe, CoverResult } from './cover-types.js';

sharp.cache(false); sharp.concurrency(1);
function pixelPng(bytes: Buffer): Buffer {
  const kept = [bytes.subarray(0, 8)];
  for (let at = 8; at < bytes.length;) {
    const end = at + 12 + bytes.readUInt32BE(at), type = bytes.toString('ascii', at + 4, at + 8);
    if (end > bytes.length || end <= at) throw Error('Invalid PNG');
    if (['IHDR', 'IDAT', 'IEND'].includes(type)) kept.push(bytes.subarray(at, end));
    at = end;
  }
  return Buffer.concat(kept);
}
async function lettering(value: string, width: number, height: number, maxSize: number, colour: string) {
  for (let size = maxSize; size >= 20; size -= 2) {
    const result = await sharp({ text: {
      text: `<span foreground="${colour}" fallback="false" lang="zh-cn">${escapeCoverText(value)}</span>`,
      font: `${COVER_FONT.family} ${size}`, fontfile: coverFontPath, width, dpi: 72, align: 'center', wrap: 'word-char', rgba: true,
    }, limitInputPixels: 4_000_000 }).png().toBuffer({ resolveWithObject: true });
    if (result.info.width <= width && result.info.height <= height) return { ...result, fontSize: size };
  }
  throw new CoverRuntimeError('COVER_TEXT_OVERFLOW');
}
/** Private renderer: use composeCover so native decoding/text work stays in a
 * killable, joined, credential-free process. Never write over the background. */
export async function renderCover(raw: Buffer, format: ImageFormat, requested: CoverRecipe): Promise<CoverResult> {
  const recipe = normalizeCoverRecipe(requested);
  if (sharp.versions.sharp !== '0.35.5' || !sharp.versions.pango || !sharp.versions.fontconfig) throw new CoverRuntimeError('COVER_FONT_UNAVAILABLE');
  let prepared;
  try { prepared = await normalizeImage(raw, format); }
  catch (error) { if (error instanceof ImageParseError) throw new CoverRuntimeError('COVER_INVALID_BACKGROUND'); throw error; }
  if (prepared.status !== 'prepared') throw new CoverRuntimeError('COVER_INVALID_BACKGROUND');
  const { width, height } = recipe, margin = Math.round(width * 0.08), textWidth = width - margin * 2;
  const titleHeight = Math.floor(height * 0.29), gap = Math.round(height * 0.025), authorHeight = Math.floor(height * 0.07);
  const ink = recipe.ink === 'light' ? '#fff8e8' : '#14202c';
  const title = await lettering(recipe.title, textWidth, titleHeight, Math.round(width * 0.11), ink);
  const author = recipe.author ? await lettering(recipe.author, textWidth, authorHeight, Math.round(width * 0.04), ink) : undefined;
  const blockHeight = title.info.height + (author ? gap + author.info.height : 0);
  const top = recipe.layout === 'top' ? Math.round(height * 0.09) : recipe.layout === 'bottom'
    ? height - Math.round(height * 0.09) - blockHeight : Math.round((height - blockHeight) / 2);
  const backingColour = recipe.ink === 'light' ? { r: 12, g: 20, b: 29, alpha: 0.48 } : { r: 255, g: 248, b: 232, alpha: 0.68 };
  const backingHeight = blockHeight + gap * 2;
  const backing = await sharp({ create: { width, height: backingHeight, channels: 4, background: backingColour } }).png().toBuffer();
  const composite = [{ input: backing, left: 0, top: top - gap },
    { input: title.data, left: Math.round((width - title.info.width) / 2), top },
    ...(author ? [{ input: author.data, left: Math.round((width - author.info.width) / 2), top: top + title.info.height + gap }] : [])];
  // Fixed centre crop is explicit in the recipe version. Background bytes are
  // retained by the caller; the composite is a separate, opaque PNG artifact.
  const output = pixelPng(await sharp(Buffer.from(prepared.dataBase64, 'base64'), { limitInputPixels: 4_000_000 })
    .resize(width, height, { fit: 'cover', position: 'centre', kernel: 'lanczos3' })
    .flatten({ background: '#14202c' }).composite(composite).toColourspace('srgb')
    .png({ compressionLevel: 6, palette: false, progressive: false, adaptiveFiltering: false }).toBuffer());
  if (output.length > COVER_LIMITS.rawBytes) throw new CoverRuntimeError('COVER_OUTPUT_LIMIT');
  validatePreparedPng(output, width, height);
  const manifest: CoverManifest = { version: 'cover-composition-v1', renderer: COVER_RECIPE, recipe,
    font: { id: COVER_FONT.id, sha256: COVER_FONT.sha256, license: COVER_FONT.license },
    background: { format, hash: imageHash(raw), bytes: raw.length, preparedHash: prepared.view.hash },
    runtime: { sharp: sharp.versions.sharp, vips: sharp.versions.vips, pango: sharp.versions.pango, freetype: sharp.versions.freetype!,
      harfbuzz: sharp.versions.harfbuzz!, fontconfig: sharp.versions.fontconfig, platform: process.platform, arch: process.arch },
    typography: { titleSize: title.fontSize, authorSize: author?.fontSize ?? 0, titleWidth: title.info.width, titleHeight: title.info.height },
    view: { hash: imageHash(output), bytes: output.length, mimeType: 'image/png', width, height, colourSpace: 'srgb', bitDepth: 8 } };
  return { manifest, manifestHash: coverManifestHash(manifest), dataBase64: output.toString('base64') };
}
