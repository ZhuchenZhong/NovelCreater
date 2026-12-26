import { DomainError } from '../core/domain.js';
import { validateBookRepairWorkInput } from '../book-closure/repair-work-validation.js';
import type { BookRepairWorkInput } from '../book-closure/repair-work-types.js';
import type { BookRepairWorkActualWire, BookRepairWorkRawOutput, BookRepairWorkWirePacket } from '../book-closure/repair-work-transport-types.js';
import { validateExactUserWire, validateExactUserImageWire } from './book-review-wire.js';
import type { BookSourceReviewImage } from '../book-closure/source-review-types.js';

export const BOOK_REPAIR_WORK_RAW_LIMITS = Object.freeze({ codePoints: 200000, bytes: 800000 });
const fail = (code = 'BOOK_REPAIR_WORK_WIRE_INVALID'): never => { throw new DomainError(code, 'Repair work requires its exact writing-job packet and bounded untouched terminal output.'); };
export function buildBookRepairWorkPacket(input: BookRepairWorkInput): BookRepairWorkWirePacket {
  validateBookRepairWorkInput(input);
  return { version: 'book-repair-work-wire-v1', projectId: input.scope.projectId, jobId: input.scope.jobId,
    stage: input.scope.stage, scopeId: input.scopeId, scopeHash: input.scopeHash, text: JSON.stringify(input) };
}
export function validateBookRepairWorkPacket(packet: BookRepairWorkWirePacket): void {
  if (!packet || packet.version !== 'book-repair-work-wire-v1' || Object.keys(packet).sort().join() !==
    ['version', 'projectId', 'jobId', 'stage', 'scopeId', 'scopeHash', 'text'].sort().join() || typeof packet.text !== 'string'
    || [...packet.text].length > 60000 || Buffer.byteLength(packet.text) > 120000) return fail();
  let input: unknown; try { input = JSON.parse(packet.text); } catch { return fail(); }
  validateBookRepairWorkInput(input);
  if (packet.projectId !== input.scope.projectId || packet.jobId !== input.scope.jobId || packet.stage !== input.scope.stage
    || packet.scopeId !== input.scopeId || packet.scopeHash !== input.scopeHash || packet.text !== JSON.stringify(input)) return fail();
}
export function validateBookRepairWorkWire(actual: BookRepairWorkActualWire, packet: BookRepairWorkWirePacket) {
  validateBookRepairWorkPacket(packet);
  try {
    const image = validatedPacketImage(packet);
    return image ? validateExactUserImageWire(actual, packet.text, packet.scopeId, image) : validateExactUserWire(actual, packet.text);
  } catch { return fail(); }
}
export function bookRepairWorkPacketImage(packet: BookRepairWorkWirePacket): BookSourceReviewImage | undefined {
  validateBookRepairWorkPacket(packet);
  return validatedPacketImage(packet);
}
function validatedPacketImage(packet: BookRepairWorkWirePacket): BookSourceReviewImage | undefined {
  const input: BookRepairWorkInput = JSON.parse(packet.text);
  const image = input.scope.visualRequirement?.image ?? input.scope.visual;
  return image ? structuredClone(image) : undefined;
}
/** Independent limit includes JSON escaping of already serialized arguments.
 * Invalid JSON arguments are deliberately retained before any SDK repair. */
export function validateBookRepairWorkRawOutput(value: BookRepairWorkRawOutput): void {
  const json = JSON.stringify(value);
  if (!json || [...json].length > BOOK_REPAIR_WORK_RAW_LIMITS.codePoints || Buffer.byteLength(json) > BOOK_REPAIR_WORK_RAW_LIMITS.bytes) return fail('BOOK_REPAIR_WORK_RAW_LIMIT');
  if (!value || !['openai-completions', 'openai-responses'].includes(value.protocol) || !['stop', 'tool_calls', 'completed'].includes(value.terminal)
    || typeof value.text !== 'string' || !Array.isArray(value.toolCalls) || value.toolCalls.length > 32
    || value.toolCalls.some(call => !call || typeof call.id !== 'string' || call.id.length > 256 || typeof call.name !== 'string'
      || call.name.length > 256 || typeof call.arguments !== 'string')) return fail();
}
