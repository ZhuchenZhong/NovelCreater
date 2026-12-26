import { hash as requireHash, id, integer, invalid, keys, record, string } from '../core/validation.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { MATERIAL_UPDATE_TASK_LIMITS as LIMIT } from './material-update-task-types.js';
import type { MaterialUpdateAdoptedWork, MaterialUpdateControl, MaterialUpdatePhase, MaterialUpdateResult,
  MaterialUpdateScope, MaterialUpdateTask, MaterialUpdateWirePacket, MaterialUpdateWorkSpec } from './material-update-task-types.js';
import type { BookReviewRawOutput } from '../book-closure/transport-types.js';

const CODE = 'MATERIAL_UPDATE_INVALID';
const phases: MaterialUpdatePhase[] = ['intake', 'direction', 'foundation', 'architecture', 'review'];
export const MATERIAL_UPDATE_TOOLS = Object.freeze({ intake: 'submit_material_update_intake', design: 'submit_material_update_design' });
export function materialUpdateToolName(phase: MaterialUpdatePhase): string {
  if (!phases.includes(phase)) invalid(CODE, 'Unknown material update phase');
  return phase === 'intake' ? MATERIAL_UPDATE_TOOLS.intake : MATERIAL_UPDATE_TOOLS.design;
}
export function materialUpdateBounded(value: unknown, codePoints: number, bytes: number, code = 'MATERIAL_UPDATE_INPUT_LIMIT'): string {
  let text: string | undefined;
  try { text = JSON.stringify(value); } catch { invalid(code, 'Material update payload is not serializable'); }
  if (typeof text !== 'string' || [...text].length > codePoints || Buffer.byteLength(text) > bytes)
    invalid(code, 'Material update payload exceeds its complete envelope budget');
  return text;
}
export function materialUpdateWorkRoot(task: Pick<MaterialUpdateTask, 'id' | 'input'>): string {
  return hash({ version: 'material-update-work-root-v1', taskId: task.id, inputHash: task.input.inputHash });
}
export function materialUpdatePreviousHash(task: Pick<MaterialUpdateTask, 'id' | 'input'>, prior: readonly MaterialUpdateAdoptedWork[]): string {
  return prior.at(-1)?.workHash ?? materialUpdateWorkRoot(task);
}
export function compileMaterialUpdateScope(task: Pick<MaterialUpdateTask, 'id' | 'projectId' | 'input'>,
  ordinal: number, previousWorkHash: string, spec: MaterialUpdateWorkSpec): MaterialUpdateScope {
  integer(ordinal, 0, CODE, 'Work ordinal', LIMIT.maxWork - 1); requireHash(previousWorkHash, CODE, 'Prior work');
  record(spec, CODE, 'Work specification'); keys(spec, ['phase', 'toolName', 'input'], [], CODE, 'Work specification');
  if (!phases.includes(spec.phase)) invalid(CODE, 'Unknown material update phase');
  if (spec.toolName !== materialUpdateToolName(spec.phase)) invalid(CODE, 'Wrong submission tool for this phase');
  materialUpdateBounded(spec.input, LIMIT.inputCodePoints, LIMIT.inputBytes);
  const body = { version: 'material-update-scope-v1' as const, projectId: task.projectId, taskId: task.id,
    ordinal, inputHash: task.input.inputHash, previousWorkHash, phase: spec.phase, toolName: spec.toolName, input: structuredClone(spec.input) };
  const digest = hash(body), scope = { ...body, id: `material-update-scope-${digest}`, hash: digest };
  materialUpdateBounded(scope, LIMIT.inputCodePoints, LIMIT.inputBytes); return scope;
}
export function validateMaterialUpdateScope(value: unknown): asserts value is MaterialUpdateScope {
  record(value, CODE, 'Work scope'); keys(value, ['version', 'id', 'hash', 'projectId', 'taskId', 'ordinal', 'inputHash',
    'previousWorkHash', 'phase', 'toolName', 'input'], [], CODE, 'Work scope');
  if (value.version !== 'material-update-scope-v1') invalid(CODE, 'Unknown work scope version');
  id(value.projectId, CODE, 'Project'); id(value.taskId, CODE, 'Task'); requireHash(value.inputHash, CODE, 'Input hash');
  const scope = compileMaterialUpdateScope({ id: value.taskId, projectId: value.projectId,
    input: { inputHash: value.inputHash } as MaterialUpdateTask['input'] }, value.ordinal as number, value.previousWorkHash as string,
  { phase: value.phase as MaterialUpdatePhase, toolName: value.toolName as string, input: value.input });
  if (hash(value) !== hash(scope)) invalid(CODE, 'Scope identity differs from its complete payload');
}
export function buildMaterialUpdatePacket(scope: MaterialUpdateScope): MaterialUpdateWirePacket {
  validateMaterialUpdateScope(scope);
  const packet: MaterialUpdateWirePacket = { version: 'material-update-wire-v1', projectId: scope.projectId, taskId: scope.taskId,
    scopeId: scope.id, scopeHash: scope.hash, inputHash: scope.inputHash, phase: scope.phase, toolName: scope.toolName,
    text: JSON.stringify({ operation: 'material-update', scope }) };
  materialUpdateBounded(packet, LIMIT.inputCodePoints, LIMIT.inputBytes); return packet;
}
export function validateMaterialUpdatePacket(value: unknown): asserts value is MaterialUpdateWirePacket {
  record(value, CODE, 'Wire packet'); keys(value, ['version', 'projectId', 'taskId', 'scopeId', 'scopeHash', 'inputHash', 'phase', 'toolName', 'text'], [], CODE, 'Wire packet');
  if (value.version !== 'material-update-wire-v1') invalid(CODE, 'Unknown wire packet');
  string(value.text, CODE, 'Wire text');
  materialUpdateBounded(value, LIMIT.inputCodePoints, LIMIT.inputBytes);
  let body: unknown; try { body = JSON.parse(value.text); } catch { invalid(CODE, 'Wire text is not exact JSON'); }
  record(body, CODE, 'Wire body'); keys(body, ['operation', 'scope'], [], CODE, 'Wire body');
  if (body.operation !== 'material-update') invalid(CODE, 'Wrong wire operation');
  validateMaterialUpdateScope(body.scope);
  if (hash(value) !== hash(buildMaterialUpdatePacket(body.scope))) invalid(CODE, 'Wire packet differs from its bound scope');
}
export function materialUpdatePacketScope(packet: MaterialUpdateWirePacket): MaterialUpdateScope {
  validateMaterialUpdatePacket(packet); return JSON.parse(packet.text).scope as MaterialUpdateScope;
}
export function materialUpdateResult(scope: MaterialUpdateScope, requestId: string, submission: unknown, createdAt: number): MaterialUpdateResult {
  id(requestId, CODE, 'Request'); integer(createdAt, 0, CODE, 'Adoption time');
  const body = { version: 'material-update-result-v1' as const, scopeId: scope.id, scopeHash: scope.hash, requestId, submission: structuredClone(submission), createdAt };
  const digest = hash(body), result = { ...body, id: `material-update-result-${digest}`, hash: digest };
  materialUpdateBounded(result, LIMIT.outputCodePoints, LIMIT.outputBytes, 'MATERIAL_UPDATE_OUTPUT_LIMIT'); return result;
}
export function materialUpdateWorkHash(scope: MaterialUpdateScope | MaterialUpdateControl, result: MaterialUpdateResult | null): string {
  return hash({ version: 'material-update-work-chain-v1', previousWorkHash: scope.previousWorkHash, scopeHash: scope.hash, resultHash: result?.hash ?? null });
}
export function compileMaterialUpdateControl(task: Pick<MaterialUpdateTask, 'id' | 'projectId' | 'input'>,
  ordinal: number, previousWorkHash: string, requestId: string, value: unknown): MaterialUpdateControl {
  integer(ordinal, 0, CODE, 'Control ordinal', LIMIT.maxWork - 1); id(requestId, CODE, 'Control request'); requireHash(previousWorkHash, CODE, 'Prior work');
  const body = { version: 'material-update-control-v1' as const, projectId: task.projectId, taskId: task.id, ordinal,
    inputHash: task.input.inputHash, previousWorkHash, requestId, kind: 'conflict-resolution' as const, value: structuredClone(value) };
  const digest = hash(body), result = { ...body, id: `material-update-control-${digest}`, hash: digest };
  materialUpdateBounded(result, LIMIT.outputCodePoints, LIMIT.outputBytes); return result;
}
/** Separate new protocol budget; no existing review/writing limit is widened. */
export function validateMaterialUpdateRawOutput(value: unknown): asserts value is BookReviewRawOutput {
  materialUpdateBounded(value, LIMIT.outputCodePoints, LIMIT.outputBytes, 'MATERIAL_UPDATE_OUTPUT_LIMIT');
  record(value, CODE, 'Terminal output'); keys(value, ['protocol', 'terminal', 'text', 'toolCalls'], [], CODE, 'Terminal output');
  if ((value.protocol !== 'openai-completions' && value.protocol !== 'openai-responses')
    || (value.terminal !== 'stop' && value.terminal !== 'tool_calls' && value.terminal !== 'completed') || !Array.isArray(value.toolCalls) || value.toolCalls.length > 32)
    invalid(CODE, 'Invalid terminal output');
  if (typeof value.text !== 'string') invalid(CODE, 'Terminal text must be an original string');
  for (const call of value.toolCalls) {
    record(call, CODE, 'Tool call'); keys(call, ['id', 'name', 'arguments'], [], CODE, 'Tool call');
    // Preserve structurally complete but invalid business arguments verbatim.
    // Empty names/IDs and malformed JSON are rejected at adoption, not receipt.
    if (typeof call.id !== 'string' || typeof call.name !== 'string' || typeof call.arguments !== 'string') invalid(CODE, 'Original tool fields must be strings');
    if (call.id.length > 256 || call.name.length > 256) invalid(CODE, 'Tool call identity is too long');
  }
}
