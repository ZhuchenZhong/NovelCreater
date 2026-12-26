import { DomainError } from '../core/domain.js';
import { hash, keys, record } from '../core/validation.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { validateStructurePlanPacket } from '../narrative/structure-plan-domain.js';
import type { StructurePlanActualWire, StructurePlanDeliveryProof, StructurePlanRequestBinding,
  StructurePlanWirePacket } from '../narrative/structure-plan-types.js';
import { validateExactUserWire } from './book-review-wire.js';

export { validateStructurePlanPacket, validateStructurePlanRawOutput } from '../narrative/structure-plan-domain.js';
const CODE = 'STRUCTURE_PLAN_DELIVERY_INVALID';
const fail = (): never => { throw new DomainError(CODE, 'Structure planning delivery requires the exact fixed user packet.'); };

export function validateStructurePlanWire(actual: StructurePlanActualWire, packet: StructurePlanWirePacket) {
  validateStructurePlanPacket(packet);
  return validateExactUserWire(actual, packet.text);
}

declare const brand: unique symbol;
export interface PreparedStructurePlanDelivery { readonly [brand]: true }
const prepared = new WeakMap<object, StructurePlanDeliveryProof>();

/** Only a final outgoing-wire check mints live delivery authority. Historical
 * proofs remain inspectable but cannot be used as a new actual delivery. */
export function prepareStructurePlanDelivery(binding: StructurePlanRequestBinding,
  actual: StructurePlanActualWire): PreparedStructurePlanDelivery {
  const token = Object.freeze({});
  const proof: StructurePlanDeliveryProof = { ...validateStructurePlanWire(actual, binding.packet),
    protocol: actual.protocol, bindingHash: hashNarrativeValue(binding) };
  validateStoredStructurePlanDelivery(binding, proof);
  prepared.set(token, structuredClone(proof)); return token as PreparedStructurePlanDelivery;
}

export function inspectStructurePlanDelivery(binding: StructurePlanRequestBinding,
  capability: unknown): StructurePlanDeliveryProof {
  const proof = capability && typeof capability === 'object' ? prepared.get(capability) : undefined;
  if (!proof) return fail();
  validateStoredStructurePlanDelivery(binding, proof); return structuredClone(proof);
}

export function validateStoredStructurePlanDelivery(binding: StructurePlanRequestBinding,
  proof: StructurePlanDeliveryProof): void {
  validateStructurePlanPacket(binding.packet);
  record(proof, CODE, 'Planning delivery');
  keys(proof, ['protocol', 'requestHash', 'packetHash', 'role', 'occurrences', 'bindingHash'], [], CODE, 'Planning delivery');
  hash(proof.requestHash, CODE, 'Actual wire hash'); hash(proof.packetHash, CODE, 'Packet hash');
  if (!['openai-completions', 'openai-responses'].includes(proof.protocol) || proof.role !== 'user' || proof.occurrences !== 1
    || proof.bindingHash !== hashNarrativeValue(binding) || proof.packetHash !== binding.packetHash) return fail();
  if (binding.metadata.protocol !== 'copilot-sdk' && proof.protocol !== binding.metadata.protocol) return fail();
}
