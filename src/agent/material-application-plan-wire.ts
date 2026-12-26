import { DomainError } from '../core/domain.js';
import { hash, keys, record } from '../core/validation.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { materialApplicationPlanPacketScope, validateMaterialApplicationPlanPacket,
  validateMaterialApplicationPlanBatchInput } from '../creation/material-application-plan-domain.js';
import type { MaterialApplicationPlanActualWire, MaterialApplicationPlanDeliveryProof, MaterialApplicationPlanRequestBinding,
  MaterialApplicationPlanWirePacket } from '../creation/material-application-plan-types.js';
import type { BookSourceReviewImage } from '../book-closure/source-review-types.js';
import { validateBookSourceReviewImage } from '../book-closure/source-review-image.js';
import { validateExactUserImageWire, validateExactUserWire } from './book-review-wire.js';

export { validateMaterialApplicationPlanPacket, validateMaterialApplicationPlanRawOutput } from '../creation/material-application-plan-domain.js';
const CODE = 'MATERIAL_APPLICATION_PLAN_DELIVERY_INVALID';
const fail = (): never => { throw new DomainError(CODE, 'Planning delivery requires the exact fixed packet and original image, when assigned.'); };

/** Only the trusted input's explicit descriptor can request pixels. Catalog
 * labels, tool arguments or text mentioning an image never grant that right. */
export function materialApplicationPlanPacketImage(packet: MaterialApplicationPlanWirePacket): BookSourceReviewImage | undefined {
  const scope = materialApplicationPlanPacketScope(packet), input = scope.input;
  record(input, CODE, 'Planning input');
  if (input.version === 'material-application-plan-input-v3') validateMaterialApplicationPlanBatchInput(input);
  else if (input.version !== 'material-application-plan-input-v1' && input.version !== 'material-application-plan-input-v2') return fail();
  if (!Object.hasOwn(input, 'visual')) return undefined;
  validateBookSourceReviewImage(input.visual);
  return structuredClone(input.visual);
}

export function validateMaterialApplicationPlanWire(actual: MaterialApplicationPlanActualWire, packet: MaterialApplicationPlanWirePacket) {
  validateMaterialApplicationPlanPacket(packet);
  const image = materialApplicationPlanPacketImage(packet);
  return image ? validateExactUserImageWire(actual, packet.text, packet.scopeId, image) : validateExactUserWire(actual, packet.text);
}

declare const brand: unique symbol;
export interface PreparedMaterialApplicationPlanDelivery { readonly [brand]: true }
const prepared = new WeakMap<object, MaterialApplicationPlanDeliveryProof>();

/** An actual final-wire check creates this process-local capability. A saved
 * proof cannot be supplied back as live delivery or recreated by a model. */
export function prepareMaterialApplicationPlanDelivery(binding: MaterialApplicationPlanRequestBinding,
  actual: MaterialApplicationPlanActualWire): PreparedMaterialApplicationPlanDelivery {
  const token = Object.freeze({});
  const proof: MaterialApplicationPlanDeliveryProof = { ...validateMaterialApplicationPlanWire(actual, binding.packet),
    protocol: actual.protocol, bindingHash: hashNarrativeValue(binding) };
  validateStoredMaterialApplicationPlanDelivery(binding, proof);
  prepared.set(token, structuredClone(proof)); return token as PreparedMaterialApplicationPlanDelivery;
}

export function inspectMaterialApplicationPlanDelivery(binding: MaterialApplicationPlanRequestBinding,
  capability: unknown): MaterialApplicationPlanDeliveryProof {
  const proof = capability && typeof capability === 'object' ? prepared.get(capability) : undefined;
  if (!proof) return fail();
  validateStoredMaterialApplicationPlanDelivery(binding, proof); return structuredClone(proof);
}

/** Historical attestation validation only; it cannot mint a live capability. */
export function validateStoredMaterialApplicationPlanDelivery(binding: MaterialApplicationPlanRequestBinding,
  proof: MaterialApplicationPlanDeliveryProof): void {
  record(proof, CODE, 'Planning delivery');
  keys(proof, ['protocol', 'requestHash', 'packetHash', 'role', 'occurrences', 'bindingHash'], ['visual'], CODE, 'Planning delivery');
  hash(proof.requestHash, CODE, 'Actual wire hash'); hash(proof.packetHash, CODE, 'Packet hash');
  if (!['openai-completions', 'openai-responses'].includes(proof.protocol) || proof.role !== 'user' || proof.occurrences !== 1
    || proof.bindingHash !== hashNarrativeValue(binding) || proof.packetHash !== binding.packetHash) return fail();
  if (binding.metadata.protocol !== 'copilot-sdk' && proof.protocol !== binding.metadata.protocol) return fail();
  const image = materialApplicationPlanPacketImage(binding.packet);
  const expected = image ? { version: 'book-source-image-delivery-v1', image } : undefined;
  if (image ? proof.visual === undefined || hashNarrativeValue(proof.visual) !== hashNarrativeValue(expected) : proof.visual !== undefined) return fail();
}
