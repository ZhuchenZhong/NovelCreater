import { DOCUMENT_RECIPES } from './document-types.js';
import { IMAGE_FORMATS, IMAGE_RECIPE } from './image-types.js';
import type { ImageArtifact, ImageFormat } from './image-types.js';
import { imageArtifact, imageArtifactHash, validateImageResult } from './image-contract.js';
import type { DocumentMaterialExtraction, ImageMaterialExtraction, MaterialImageReference, MaterialVersion } from './types.js';

export const isImageFormat = (format: unknown): format is ImageFormat => IMAGE_FORMATS.includes(format as ImageFormat);
export function isDocumentExtraction(value: MaterialVersion['extraction']): value is DocumentMaterialExtraction {
  return value.recipe === DOCUMENT_RECIPES.docx || value.recipe === DOCUMENT_RECIPES.pdf;
}
export function isImageExtraction(value: MaterialVersion['extraction']): value is ImageMaterialExtraction { return value.recipe === IMAGE_RECIPE; }
export function defaultImageReference(): MaterialImageReference { return { target: 'other', description: '', focus: [] }; }
export function imageMaterialExtraction(artifact: ImageArtifact): ImageMaterialExtraction {
  const artifactHash = imageArtifactHash(artifact);
  return artifact.status === 'prepared'
    ? { recipe: IMAGE_RECIPE, status: 'prepared', artifactHash, source: structuredClone(artifact.source), view: structuredClone(artifact.view) }
    : { recipe: IMAGE_RECIPE, status: 'failed', artifactHash, error: artifact.reason };
}
/** This proves structural/hash consistency only. Admission and archive replay
 * separately establish that these exact bytes came from the fixed recipe. */
export function validateStoredImageArtifact(value: unknown, raw: Uint8Array, view: Uint8Array | null): asserts value is ImageArtifact {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid image artifact');
  const v = value as ImageArtifact;
  if (v.status === 'prepared') {
    if (!(view instanceof Uint8Array)) throw Error('Invalid image view');
    validateImageResult({ ...v, dataBase64: Buffer.from(view.buffer, view.byteOffset, view.byteLength).toString('base64') }, v.format, raw);
  } else {
    if (view !== null) throw Error('Invalid image view');
    validateImageResult(value, v.format, raw);
  }
  // Strip nothing from user/DB values: extra keys must fail before hashing.
  const normalized = imageArtifact(v);
  if (Object.keys(v).length !== Object.keys(normalized).length) throw Error('Invalid image artifact');
}
