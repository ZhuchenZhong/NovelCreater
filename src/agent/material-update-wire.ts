import { DomainError } from '../core/domain.js';
import { validateExactUserImageWire, validateExactUserWire } from './book-review-wire.js';
import { materialUpdatePacketScope, validateMaterialUpdatePacket } from '../creation/material-update-task-domain.js';
import type { MaterialUpdateWirePacket } from '../creation/material-update-task-types.js';
import type { MaterialUpdateActualWire } from '../creation/material-update-transport-types.js';
import type { BookSourceReviewImage } from '../book-closure/source-review-types.js';
import { validateBookSourceReviewImage } from '../book-closure/source-review-image.js';

export { validateMaterialUpdatePacket, validateMaterialUpdateRawOutput } from '../creation/material-update-task-domain.js';
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

/** Reuse the exact-pixel descriptor/checker, not a book-review task's read or
 * adoption authority. The enclosing packet binds this independent work scope. */
export function materialUpdatePacketImage(packet: MaterialUpdateWirePacket): BookSourceReviewImage | undefined {
  const scope = materialUpdatePacketScope(packet);
  if (scope.phase !== 'intake') return undefined;
  const input = scope.input;
  if (!object(input) || input.version !== 'material-update-intake-input-v1' || !object(input.scope) || !object(input.scope.workItem))
    throw new DomainError('MATERIAL_UPDATE_WIRE_INVALID', 'Material intake packet has no fixed source work item');
  const item = input.scope.workItem;
  if (item.kind !== 'image') return undefined;
  if (!object(item.image) || !object(item.image.image)) throw new DomainError('MATERIAL_UPDATE_WIRE_INVALID', 'Material image descriptor is missing');
  const image = { version: 'book-source-image-v1', source: item.image.source, artifactHash: item.image.image.artifactHash, view: item.image.image.view };
  validateBookSourceReviewImage(image);
  return structuredClone(image) as BookSourceReviewImage;
}

export function validateMaterialUpdateWire(actual: MaterialUpdateActualWire, packet: MaterialUpdateWirePacket) {
  validateMaterialUpdatePacket(packet);
  const image = materialUpdatePacketImage(packet);
  return image ? validateExactUserImageWire(actual, packet.text, packet.scopeId, image) : validateExactUserWire(actual, packet.text);
}
