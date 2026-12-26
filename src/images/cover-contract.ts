import { imageHash, validatePreparedPng } from '../materials/image-contract.js';
import { IMAGE_FORMATS } from '../materials/image-types.js';
import type { ImageFormat } from '../materials/image-types.js';
import { COVER_FONT, COVER_LIMITS, COVER_RECIPE, CoverRuntimeError } from './cover-types.js';
import type { CoverManifest, CoverRecipe, CoverResult } from './cover-types.js';

function invalid(): never { throw new CoverRuntimeError('COVER_INVALID_INPUT'); }
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length
      || keys.some(key => !Object.hasOwn(value, key))) invalid();
}
function text(value: unknown, author: boolean): string {
  if (typeof value !== 'string' || value.length > 512) invalid();
  const normalized = value.normalize('NFC').trim();
  if ((!author && !normalized) || [...normalized].length > (author ? COVER_LIMITS.authorCharacters : COVER_LIMITS.titleCharacters)
      || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(normalized.replaceAll('\n', ''))
      || (author ? normalized.includes('\n') : normalized.split('\n').length > 4)) invalid();
  return normalized;
}
/** Only these layouts and canvas sizes are rendered. Strings are literal text,
 * never SVG/Pango markup, font names, filesystem paths or image URLs. */
export function normalizeCoverRecipe(value: unknown): CoverRecipe {
  exact(value, ['title', 'author', 'layout', 'ink', 'width', 'height']);
  if (typeof value.layout !== 'string' || !['top', 'center', 'bottom'].includes(value.layout)
      || typeof value.ink !== 'string' || !['light', 'dark'].includes(value.ink)
      || ![[800, 1200], [1200, 1800], [1280, 1920]].some(([w, h]) => value.width === w && value.height === h)) invalid();
  return { title: text(value.title, false), author: text(value.author, true), layout: value.layout as CoverRecipe['layout'],
    ink: value.ink as CoverRecipe['ink'], width: value.width as CoverRecipe['width'], height: value.height as CoverRecipe['height'] };
}
export const escapeCoverText = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&apos;');
export function coverManifest(value: CoverManifest): CoverManifest {
  return { version: value.version, renderer: value.renderer, recipe: normalizeCoverRecipe(value.recipe),
    font: { id: value.font.id, sha256: value.font.sha256, license: value.font.license },
    background: { format: value.background.format, hash: value.background.hash, bytes: value.background.bytes, preparedHash: value.background.preparedHash },
    runtime: { sharp: value.runtime.sharp, vips: value.runtime.vips, pango: value.runtime.pango, freetype: value.runtime.freetype,
      harfbuzz: value.runtime.harfbuzz, fontconfig: value.runtime.fontconfig, platform: value.runtime.platform, arch: value.runtime.arch },
    typography: { titleSize: value.typography.titleSize, authorSize: value.typography.authorSize, titleWidth: value.typography.titleWidth, titleHeight: value.typography.titleHeight },
    view: { hash: value.view.hash, bytes: value.view.bytes, mimeType: value.view.mimeType, width: value.view.width, height: value.view.height, colourSpace: value.view.colourSpace, bitDepth: value.view.bitDepth } };
}
export const coverManifestHash = (value: CoverManifest): string => imageHash(JSON.stringify(coverManifest(value)));
/** No native decoder enters the parent. Full content provenance is checked
 * against the owned input and explicit recipe, not just a claimed output hash. */
export function validateCoverResult(value: unknown, raw: Uint8Array, format: ImageFormat, recipe: CoverRecipe,
  portable = false): asserts value is CoverResult {
  exact(value, ['manifest', 'manifestHash', 'dataBase64']);
  exact(value.manifest, ['version', 'renderer', 'recipe', 'font', 'background', 'runtime', 'typography', 'view']);
  const m = value.manifest;
  exact(m.font, ['id', 'sha256', 'license']); exact(m.background, ['format', 'hash', 'bytes', 'preparedHash']);
  exact(m.runtime, ['sharp', 'vips', 'pango', 'freetype', 'harfbuzz', 'fontconfig', 'platform', 'arch']);
  exact(m.typography, ['titleSize', 'authorSize', 'titleWidth', 'titleHeight']); exact(m.view, ['hash', 'bytes', 'mimeType', 'width', 'height', 'colourSpace', 'bitDepth']);
  if (m.version !== 'cover-composition-v1' || m.renderer !== COVER_RECIPE || !IMAGE_FORMATS.includes(format)
      || JSON.stringify(normalizeCoverRecipe(m.recipe)) !== JSON.stringify(normalizeCoverRecipe(recipe))
      || m.font.id !== COVER_FONT.id || m.font.sha256 !== COVER_FONT.sha256 || m.font.license !== COVER_FONT.license
      || m.background.format !== format || m.background.hash !== imageHash(raw) || m.background.bytes !== raw.byteLength
      || typeof m.background.preparedHash !== 'string' || !/^[a-f0-9]{64}$/u.test(m.background.preparedHash)
      || m.runtime.sharp !== '0.35.5' || !portable && (m.runtime.platform !== process.platform || m.runtime.arch !== process.arch)
      || Object.values(m.runtime).some(v => typeof v !== 'string' || !v || v.length > 64)
      || !Number.isInteger(m.typography.titleSize) || Number(m.typography.titleSize) < 20 || Number(m.typography.titleSize) > 141
      || !Number.isInteger(m.typography.authorSize) || Number(m.typography.authorSize) < 0 || Number(m.typography.authorSize) > 52
      || !Number.isInteger(m.typography.titleWidth) || Number(m.typography.titleWidth) < 1 || Number(m.typography.titleWidth) > recipe.width
      || !Number.isInteger(m.typography.titleHeight) || Number(m.typography.titleHeight) < 1 || Number(m.typography.titleHeight) > recipe.height
      || m.view.width !== recipe.width || m.view.height !== recipe.height || m.view.mimeType !== 'image/png'
      || m.view.colourSpace !== 'srgb' || m.view.bitDepth !== 8 || !Number.isInteger(m.view.bytes) || Number(m.view.bytes) < 57
      || Number(m.view.bytes) > COVER_LIMITS.rawBytes || typeof value.dataBase64 !== 'string'
      || value.dataBase64.length !== 4 * Math.ceil(Number(m.view.bytes) / 3)) invalid();
  const bytes = Buffer.from(value.dataBase64, 'base64');
  if (bytes.length !== m.view.bytes || bytes.toString('base64') !== value.dataBase64 || imageHash(bytes) !== m.view.hash
      || value.manifestHash !== coverManifestHash(m as unknown as CoverManifest)) invalid();
  validatePreparedPng(bytes, recipe.width, recipe.height);
}
