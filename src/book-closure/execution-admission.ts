import { DomainError, hashText } from '../core/domain.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { validateBookReviewWire } from '../agent/book-review-wire.js';
import type { BookReviewActualWire, BookReviewWirePacket } from './leaf-types.js';
import type { BookReviewRequestBinding } from './execution-types.js';
import type { BookSourceReviewImageDelivery } from './source-review-types.js';

declare const brand: unique symbol;
export interface PreparedBookReviewDelivery { readonly [brand]: true }
export interface BookReviewDeliveryProof { protocol: BookReviewActualWire['protocol']; requestHash: string; packetHash: string; role: 'user'; occurrences: 1; bindingHash: string;
  visual?: BookSourceReviewImageDelivery }
const prepared = new WeakMap<object, BookReviewDeliveryProof>();
export function prepareBookReviewDelivery(binding: BookReviewRequestBinding, packet: BookReviewWirePacket, actual: BookReviewActualWire): PreparedBookReviewDelivery {
  try {
    if (hashNarrativeValue(packet) !== hashNarrativeValue(binding.packet) || hashText(packet.text) !== binding.inputHash) throw new Error();
    const proof = validateBookReviewWire(actual, packet), token = Object.freeze({});
    prepared.set(token, { ...proof, protocol: actual.protocol, bindingHash: hashNarrativeValue(binding) });
    return token as PreparedBookReviewDelivery;
  } catch { throw new DomainError('BOOK_REVIEW_DELIVERY_INVALID', 'The actual outbound user packet does not match this request.'); }
}
export function inspectBookReviewDelivery(capability: PreparedBookReviewDelivery, binding: BookReviewRequestBinding): BookReviewDeliveryProof {
  const proof = capability && prepared.get(capability);
  if (!proof || proof.bindingHash !== hashNarrativeValue(binding)) throw new DomainError('BOOK_REVIEW_DELIVERY_INVALID', 'Only a verified actual transport packet can create a delivery.');
  return structuredClone(proof);
}
