import { DomainError } from '../core/domain.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { materialUpdatePacketImage, validateMaterialUpdateWire } from '../agent/material-update-wire.js';
import type { MaterialUpdateActualWire } from './material-update-transport-types.js';
import type { MaterialUpdateDeliveryProof, MaterialUpdateRequestBinding } from './material-update-task-types.js';
import { hash, keys, record } from '../core/validation.js';

declare const brand: unique symbol;
export interface PreparedMaterialUpdateDelivery { readonly [brand]: true }
const prepared = new WeakMap<object, MaterialUpdateDeliveryProof>();
const fail = (): never => { throw new DomainError('MATERIAL_UPDATE_DELIVERY_INVALID', 'Material update delivery must match its actual request and exact input'); };

export function prepareMaterialUpdateDelivery(binding: MaterialUpdateRequestBinding, actual: MaterialUpdateActualWire): PreparedMaterialUpdateDelivery {
  const token = Object.freeze({});
  const proof: MaterialUpdateDeliveryProof = { ...validateMaterialUpdateWire(actual, binding.packet), protocol: actual.protocol, bindingHash: hashNarrativeValue(binding) };
  validateStoredMaterialUpdateDelivery(binding, proof);
  prepared.set(token, structuredClone(proof));
  return token as PreparedMaterialUpdateDelivery;
}

export function inspectMaterialUpdateDelivery(binding: MaterialUpdateRequestBinding, capability: unknown): MaterialUpdateDeliveryProof {
  const proof = capability && typeof capability === 'object' ? prepared.get(capability) : undefined;
  if (!proof) return fail();
  validateStoredMaterialUpdateDelivery(binding, proof);
  return structuredClone(proof);
}

/** Validates a retained attestation; it cannot recreate a live capability. */
export function validateStoredMaterialUpdateDelivery(binding: MaterialUpdateRequestBinding, proof: MaterialUpdateDeliveryProof): void {
  const code = 'MATERIAL_UPDATE_DELIVERY_INVALID';
  record(proof, code, 'Delivery proof');
  keys(proof, ['protocol', 'requestHash', 'packetHash', 'role', 'occurrences', 'bindingHash'], ['visual'], code, 'Delivery proof');
  hash(proof.requestHash, code, 'Actual wire hash'); hash(proof.packetHash, code, 'Packet hash');
  if (!['openai-completions', 'openai-responses'].includes(proof.protocol) || proof.role !== 'user' || proof.occurrences !== 1
    || proof.bindingHash !== hashNarrativeValue(binding) || proof.packetHash !== binding.packetHash) return fail();
  if (binding.metadata.protocol !== 'copilot-sdk' && proof.protocol !== binding.metadata.protocol) return fail();
  const image = materialUpdatePacketImage(binding.packet);
  const expected = image ? { version: 'book-source-image-delivery-v1', image } : undefined;
  if (image ? proof.visual === undefined || hashNarrativeValue(proof.visual) !== hashNarrativeValue(expected) : proof.visual !== undefined) return fail();
}
