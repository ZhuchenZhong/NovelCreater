import { DomainError } from '../core/domain.js';
import type { BookReviewActualWire } from '../book-closure/transport-types.js';
import { STRUCTURE_WRITING_LIMITS } from './structure-writing-types.js';

/** Bound the persisted representation before dispatch, including JSON escaping. */
export function validateStructureWritingWireBounds(wire: BookReviewActualWire): void {
  if (!wire || !['openai-completions', 'openai-responses'].includes(wire.protocol) || typeof wire.body !== 'string'
    || Buffer.byteLength(JSON.stringify({ wire })) > STRUCTURE_WRITING_LIMITS.wireBytes)
    throw new DomainError('STRUCTURE_WRITING_LIMIT', 'The structural writing request exceeds its retained wire budget.');
}
