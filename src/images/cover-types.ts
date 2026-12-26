import type { ImageFormat } from '../materials/image-types.js';
import type { ImageBinding, ImageTarget, ImageOutputQuery, ImageOutputCursor } from './types.js';

export const COVER_RECIPE = 'cover-sharp-0.35.5-noto-sans-cjk-sc-v1' as const;
export const COVER_FONT = Object.freeze({
  id: 'noto-sans-cjk-sc-regular-2.004', family: 'Noto Sans CJK SC',
  file: 'NotoSansCJKsc-Regular.otf', bytes: 16_437_364,
  sha256: '2c76254f6fc379fddfce0a7e84fb5385bb135d3e399294f6eeb6680d0365b74b',
  license: 'OFL-1.1', commit: 'f8d157532fbfaeda587e826d4cd5b21a49186f7c',
});
export const COVER_LIMITS = Object.freeze({
  rawBytes: 16 * 1024 * 1024, titleCharacters: 80, authorCharacters: 40,
  outputBytes: 24 * 1024 * 1024, stderrBytes: 64 * 1024,
  timeoutMs: 30_000, heapMb: 256, concurrent: 2,
});
export interface CoverRecipe {
  title: string; author: string; layout: 'top' | 'center' | 'bottom'; ink: 'light' | 'dark';
  width: 800 | 1200 | 1280; height: 1200 | 1800 | 1920;
}
export interface CoverManifest {
  version: 'cover-composition-v1'; renderer: typeof COVER_RECIPE; recipe: CoverRecipe;
  font: { id: string; sha256: string; license: 'OFL-1.1' };
  background: { format: ImageFormat; hash: string; bytes: number; preparedHash: string };
  runtime: { sharp: string; vips: string; pango: string; freetype: string; harfbuzz: string; fontconfig: string; platform: string; arch: string };
  typography: { titleSize: number; authorSize: number; titleWidth: number; titleHeight: number };
  view: { hash: string; bytes: number; mimeType: 'image/png'; width: number; height: number; colourSpace: 'srgb'; bitDepth: 8 };
}
export interface CoverResult { manifest: CoverManifest; manifestHash: string; dataBase64: string }
export interface CoverSource {
  target: Extract<ImageTarget, { kind: 'cover' }>; targetHash: string;
  binding: ImageBinding; outputId: string; rawHash: string;
}
/** Internal host input. Never serialize its raw bytes to a browser or model. */
export interface CoverPreparedSource { projectId: string; source: CoverSource; raw: Uint8Array; format: ImageFormat; restorationGeneration: number }
export interface CoverSourceSelection { outputId: string; expectedBackgroundRevision: number; targetHash: string }
export interface CoverComposition { id: string; projectId: string; source: CoverSource; manifest: CoverManifest; manifestHash: string; createdAt: number }
export interface CoverBinding { id: string; projectId: string; compositionId: string; revision: number; adoptedAt: number }
export interface CoverWorkspace {
  restorationGeneration: number;
  currentTarget: Extract<ImageTarget, { kind: 'cover' }> | null; targetHash: string | null;
  backgroundBinding: ImageBinding | null; binding: CoverBinding | null; composition: CoverComposition | null;
  compositionCurrent: boolean;
  status: 'ready' | 'design-required' | 'background-required' | 'background-stale';
}
export type CoverCompositionQuery = ImageOutputQuery;
export interface CoverCompositionPage { items: CoverComposition[]; nextCursor: ImageOutputCursor | null }
export interface CoverCompositionBytes { compositionId: string; hash: string; mimeType: 'image/png'; data: Uint8Array }
export type CoverRuntimeCode = 'COVER_INVALID_INPUT' | 'COVER_TOO_LARGE' | 'COVER_BUSY' | 'COVER_CANCELLED'
  | 'COVER_TIMEOUT' | 'COVER_OUTPUT_LIMIT' | 'COVER_RUNTIME_FAILED' | 'COVER_FONT_UNAVAILABLE' | 'COVER_MISSING_GLYPH'
  | 'COVER_INVALID_BACKGROUND' | 'COVER_TEXT_OVERFLOW';
export class CoverRuntimeError extends Error {
  constructor(readonly code: CoverRuntimeCode) { super(code); this.name = 'CoverRuntimeError'; }
}
