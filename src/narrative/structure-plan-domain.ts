import { hash as requireHash, id, integer, invalid, keys, record, string } from '../core/validation.js';
import { hashNarrativeValue as hash } from './planning.js';
import { materialUpdateBounded, validateMaterialUpdateRawOutput } from '../creation/material-update-task-domain.js';
import { STRUCTURE_PLAN_LIMITS as LIMIT, STRUCTURE_PLAN_TOOL as TOOL } from './structure-plan-types.js';
import type { StructurePlanAdoptedWork, StructurePlanResult, StructurePlanScope, StructurePlanWirePacket, StructurePlanWorkSpec } from './structure-plan-types.js';
import type { BookReviewRawOutput } from '../book-closure/transport-types.js';
const CODE = 'STRUCTURE_PLAN_INVALID';
export interface StructurePlanIdentity { projectId: string; taskId: string; inputHash: string }
export function structurePlanBounded(value: unknown, codePoints: number = LIMIT.inputCodePoints, bytes: number = LIMIT.inputBytes,
  code = 'STRUCTURE_PLAN_INPUT_LIMIT'): string { return materialUpdateBounded(value, codePoints, bytes, code); }
function identity(value: StructurePlanIdentity) { id(value.projectId, CODE, 'Project'); id(value.taskId, CODE, 'Task'); requireHash(value.inputHash, CODE, 'Input'); }
export function structurePlanWorkRoot(owner: StructurePlanIdentity): string { identity(owner); return hash({ version: 'structure-plan-work-root-v1', ...owner }); }
export function structurePlanPreviousHash(owner: StructurePlanIdentity, prior: readonly StructurePlanAdoptedWork[]): string { return prior.at(-1)?.workHash ?? structurePlanWorkRoot(owner); }
export function compileStructurePlanScope(owner: StructurePlanIdentity, ordinal: number, previousWorkHash: string, spec: StructurePlanWorkSpec): StructurePlanScope {
  identity(owner); integer(ordinal, 0, CODE, 'Ordinal', LIMIT.maxWork - 1); requireHash(previousWorkHash, CODE, 'Previous work');
  record(spec, CODE, 'Work'); keys(spec, ['input'], [], CODE, 'Work');
  record(spec.input, CODE, 'Work input');
  if (spec.input.version !== 'structure-plan-work-input-v1' && spec.input.version !== 'structure-plan-work-input-v2')
    invalid(CODE, 'Unknown structural planning workflow');
  const body = { version: 'structure-plan-scope-v1' as const, ...owner, ordinal, previousWorkHash, phase: 'planning' as const,
    toolName: TOOL as typeof TOOL, input: structuredClone(spec.input) };
  const digest = hash(body), scope = { ...body, id: `structure-plan-scope-${digest}`, hash: digest }; structurePlanBounded(scope); return scope;
}
export function validateStructurePlanScope(value: unknown): asserts value is StructurePlanScope {
  record(value, CODE, 'Scope'); keys(value, ['version','id','hash','projectId','taskId','inputHash','ordinal','previousWorkHash','phase','toolName','input'], [], CODE, 'Scope');
  const expected = compileStructurePlanScope({ projectId: value.projectId as string, taskId: value.taskId as string, inputHash: value.inputHash as string },
    value.ordinal as number, value.previousWorkHash as string, { input: value.input as StructurePlanScope['input'] });
  if (hash(value) !== hash(expected)) invalid(CODE, 'Scope identity differs');
}
export function buildStructurePlanPacket(scope: StructurePlanScope): StructurePlanWirePacket {
  validateStructurePlanScope(scope);
  const packet: StructurePlanWirePacket = { version: 'structure-plan-wire-v1', projectId: scope.projectId, taskId: scope.taskId,
    scopeId: scope.id, scopeHash: scope.hash, inputHash: scope.inputHash, phase: 'planning', toolName: TOOL,
    text: JSON.stringify({ operation: 'structure-plan', scope }) }; structurePlanBounded(packet); return packet;
}
export function validateStructurePlanPacket(value: unknown): asserts value is StructurePlanWirePacket {
  record(value, CODE, 'Packet'); keys(value, ['version','projectId','taskId','scopeId','scopeHash','inputHash','phase','toolName','text'], [], CODE, 'Packet');
  string(value.text, CODE, 'Packet'); structurePlanBounded(value); let body: unknown;
  try { body = JSON.parse(value.text); } catch { invalid(CODE, 'Packet is not JSON'); }
  record(body, CODE, 'Packet body'); keys(body, ['operation','scope'], [], CODE, 'Packet body');
  if (body.operation !== 'structure-plan') invalid(CODE, 'Wrong operation'); validateStructurePlanScope(body.scope);
  if (hash(value) !== hash(buildStructurePlanPacket(body.scope))) invalid(CODE, 'Packet changed');
}
export function structurePlanPacketScope(packet: StructurePlanWirePacket): StructurePlanScope { validateStructurePlanPacket(packet); return JSON.parse(packet.text).scope as StructurePlanScope; }
export function structurePlanResult(scope: StructurePlanScope, requestId: string, submission: unknown, createdAt: number): StructurePlanResult {
  id(requestId, CODE, 'Request'); integer(createdAt, 0, CODE, 'Adoption');
  const body = { version: 'structure-plan-result-v1' as const, scopeId: scope.id, scopeHash: scope.hash, requestId, submission: structuredClone(submission), createdAt };
  const digest = hash(body), result = { ...body, id: `structure-plan-result-${digest}`, hash: digest };
  structurePlanBounded(result, LIMIT.outputCodePoints, LIMIT.outputBytes, 'STRUCTURE_PLAN_OUTPUT_LIMIT'); return result;
}
export function structurePlanWorkHash(scope: StructurePlanScope, result: StructurePlanResult): string { return hash({ version: 'structure-plan-work-chain-v1', previousWorkHash: scope.previousWorkHash, scopeHash: scope.hash, resultHash: result.hash }); }
export function validateStructurePlanRawOutput(value: unknown): asserts value is BookReviewRawOutput { validateMaterialUpdateRawOutput(value); }
