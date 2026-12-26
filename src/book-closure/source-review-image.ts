import { DomainError } from '../core/domain.js';
import { record, keys, string, integer, hash } from '../core/validation.js';
import { IMAGE_LIMITS } from '../materials/image-types.js';
import { MATERIAL_IMAGE_READ_LIMITS, type MaterialVersion } from '../materials/types.js';
import type { ClosureInventoryItem } from './inventory-types.js';
import type { BookSourceReviewImage, BookSourceReviewInput } from './source-review-types.js';

const CODE = 'BOOK_SOURCE_IMAGE_INVALID';
function need(value: unknown): asserts value { if (!value) throw new DomainError(CODE, 'An image review requires its exact frozen material and bounded prepared view.'); }
function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  record(value, CODE, 'Source image'); keys(value, fields, [], CODE, 'Source image');
}
export function validateBookSourceReviewImage(value: unknown): asserts value is BookSourceReviewImage {
  exact(value, ['version', 'source', 'artifactHash', 'view']); need(value.version === 'book-source-image-v1');
  exact(value.source, ['materialId', 'version', 'hash']); string(value.source.materialId, CODE, 'Material ID');
  need([...value.source.materialId].length <= 256); integer(value.source.version, 1, CODE, 'Material version'); hash(value.source.hash, CODE, 'Material hash');
  hash(value.artifactHash, CODE, 'Image artifact');
  exact(value.view, ['hash', 'bytes', 'mimeType', 'width', 'height', 'colourSpace', 'bitDepth']); hash(value.view.hash, CODE, 'Image view');
  integer(value.view.bytes, 1, CODE, 'Image bytes', MATERIAL_IMAGE_READ_LIMITS.viewBytes);
  integer(value.view.width, 1, CODE, 'Image width', IMAGE_LIMITS.viewEdge); integer(value.view.height, 1, CODE, 'Image height', IMAGE_LIMITS.viewEdge);
  need(value.view.width * value.view.height <= IMAGE_LIMITS.viewPixels && value.view.mimeType === 'image/png'
    && value.view.colourSpace === 'srgb' && value.view.bitDepth === 8);
}
/** Read identity from the task's frozen inventory, never the current material head.
 * Unprepared or over-budget images retain the explicit unavailable path. */
export function bookSourceReviewImage(item: ClosureInventoryItem): BookSourceReviewImage | undefined {
  if (item.kind !== 'author-image-source') return undefined;
  const material = (item.content as { material?: MaterialVersion })?.material;
  if (!material || material.extraction.status !== 'prepared' || !('view' in material.extraction)
    || material.extraction.view.bytes > MATERIAL_IMAGE_READ_LIMITS.viewBytes) return undefined;
  const image: BookSourceReviewImage = { version: 'book-source-image-v1',
    source: { materialId: material.materialId, version: material.version, hash: material.hash },
    artifactHash: material.extraction.artifactHash, view: structuredClone(material.extraction.view) };
  validateBookSourceReviewImage(image); return image;
}
export function bookSourceReviewInputImage(input: BookSourceReviewInput): BookSourceReviewImage | undefined {
  return input.scope.version === 'book-source-review-scope-v2' && input.scope.purpose === 'source-part' ? input.scope.visual : undefined;
}
