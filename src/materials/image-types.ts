/** Pixel preparation only. Neither successful decoding nor this record proves
 * that a model received, understood, or adopted anything from an image. */
export const IMAGE_FORMATS = ['png', 'jpeg', 'webp'] as const;
export type ImageFormat = typeof IMAGE_FORMATS[number];
export const IMAGE_RECIPE = 'image-sharp-0.35.5-png-srgb-v1' as const;
export const IMAGE_LIMITS = Object.freeze({
  rawBytes: 16 * 1024 * 1024, sourceEdge: 8192, sourcePixels: 16_000_000,
  viewEdge: 2048, viewPixels: 4_000_000, viewBytes: 16 * 1024 * 1024,
  chunks: 4096, outputBytes: 24 * 1024 * 1024, stderrBytes: 64 * 1024,
  timeoutMs: 30_000, heapMb: 256, concurrent: 2,
});
export const IMAGE_FAILURES = ['invalid-image', 'format-mismatch', 'unsupported-image',
  'animated-image', 'pixel-limit', 'image-output-limit'] as const;
export type ImageFailureCode = typeof IMAGE_FAILURES[number];
export interface ImageSourceGeometry {
  /** Dimensions before EXIF orientation. */
  width: number; height: number; orientation: number; hasAlpha: boolean;
}
export interface PreparedImageView {
  hash: string; bytes: number; mimeType: 'image/png'; width: number; height: number;
  colourSpace: 'srgb'; bitDepth: 8;
}
interface ImageResultBase {
  version: 'image-preparation-v1'; format: ImageFormat; recipe: typeof IMAGE_RECIPE;
  rawHash: string; rawBytes: number;
}
export type ImageResult = ImageResultBase & (
  { status: 'prepared'; source: ImageSourceGeometry; view: PreparedImageView; dataBase64: string }
  | { status: 'unreadable'; reason: ImageFailureCode }
);
export type ImageArtifact = ImageResultBase & (
  { status: 'prepared'; source: ImageSourceGeometry; view: PreparedImageView }
  | { status: 'unreadable'; reason: ImageFailureCode }
);
export class ImageParseError extends Error {
  constructor(readonly code: ImageFailureCode) { super(code); this.name = 'ImageParseError'; }
}
