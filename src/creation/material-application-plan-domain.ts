import { hash as requireHash, id, integer, invalid, keys, record, string } from '../core/validation.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { materialUpdateBounded, validateMaterialUpdateRawOutput } from './material-update-task-domain.js';
import { MATERIAL_APPLICATION_PLAN_BATCH_LIMITS as BATCH, MATERIAL_APPLICATION_PLAN_LIMITS as LIMIT,
  MATERIAL_APPLICATION_PLAN_TOOL as TOOL } from './material-application-plan-types.js';
import type { MaterialApplicationPlanAdoptedWork, MaterialApplicationPlanResult, MaterialApplicationPlanScope,
  MaterialApplicationPlanWirePacket, MaterialApplicationPlanWorkSpec } from './material-application-plan-types.js';
import type { BookReviewRawOutput } from '../book-closure/transport-types.js';
import type { MaterialApplicationHeader } from './material-application-types.js';
import type { MaterialApplicationPlanInput, MaterialApplicationPlanInputV3 } from './material-application-plan-workflow-types.js';

const CODE = 'MATERIAL_APPLICATION_PLAN_INVALID';
export function materialApplicationPlanInputVersion(header: MaterialApplicationHeader): MaterialApplicationPlanInput['version'] {
  return header.version === 'material-application-header-v1' ? 'material-application-plan-input-v1'
    : header.plannerInputVersion ?? 'material-application-plan-input-v2';
}
/** Transport bounds only. Actual source identities and complete page coverage
 * are reconstructed by the workflow from the frozen catalog and paid packet. */
export function validateMaterialApplicationPlanBatchInput(value: unknown): asserts value is MaterialApplicationPlanInputV3 {
  record(value, CODE, 'Batched planning input'); keys(value, ['version', 'applicationHash', 'evidenceHash', 'request', 'stage',
    'progress', 'notes', 'required', 'pages', 'catalog', 'structure'], ['visual'], CODE, 'Batched planning input');
  if (value.version !== 'material-application-plan-input-v3' || !Array.isArray(value.pages)) invalid(CODE, 'Invalid batched planning input');
  requireHash(value.applicationHash, CODE, 'Application hash'); requireHash(value.evidenceHash, CODE, 'Evidence hash');
  if (!['sources', 'edit', 'coverage', 'targets', 'finish', 'deletion-sources', 'deletion-verification'].includes(String(value.stage)))
    invalid(CODE, 'Invalid batched planning stage');
  if (value.pages.length > BATCH.maxPages) invalid('MATERIAL_APPLICATION_PLAN_INPUT_LIMIT', 'Too many source pages');
  const sourceStage = value.stage === 'sources' || value.stage === 'deletion-sources';
  if (!sourceStage && value.pages.length > 1 || Object.hasOwn(value, 'visual') && value.pages.length !== 1)
    invalid(CODE, 'Only plain source pages may be batched');
  const seen = new Set<string>(); let bodyCodePoints = 0;
  for (const page of value.pages) {
    record(page, CODE, 'Source page'); keys(page, ['id', 'category', 'label', 'hash', 'start', 'end', 'total', 'text'], [], CODE, 'Source page');
    id(page.id, CODE, 'Document'); requireHash(page.hash, CODE, 'Document hash'); string(page.label, CODE, 'Document label');
    if (!['design','material','plan-node','plan-link','memory','assertion','network','manuscript','target','draft-chapter','proposal','deletion-verification'].includes(String(page.category)))
      invalid(CODE, 'Invalid source category');
    integer(page.start, 0, CODE, 'Page start'); integer(page.end, page.start + 1, CODE, 'Page end');
    integer(page.total, page.end, CODE, 'Document length'); string(page.text, CODE, 'Page text', true);
    const length = [...page.text].length;
    if (length !== page.end - page.start || seen.has(page.id)) invalid(CODE, 'Duplicate or incomplete source page');
    seen.add(page.id); bodyCodePoints += length;
  }
  if (bodyCodePoints > BATCH.bodyCodePoints) invalid('MATERIAL_APPLICATION_PLAN_INPUT_LIMIT', 'Source batch body is too large');
  if (sourceStage) {
    record(value.required, CODE, 'Required source');
    if (!value.pages.length || value.required.purpose !== 'source' || value.pages[0].id !== value.required.id || value.pages[0].hash !== value.required.hash)
      invalid(CODE, 'Source batch must start with its required document');
  }
}
export interface MaterialApplicationPlanIdentity {
  projectId: string; applicationId: string; taskId: string; applicationHash: string; evidenceHash: string;
}
export function materialApplicationPlanBounded(value: unknown, codePoints: number = LIMIT.inputCodePoints, bytes: number = LIMIT.inputBytes,
  code = 'MATERIAL_APPLICATION_PLAN_INPUT_LIMIT'): string { return materialUpdateBounded(value, codePoints, bytes, code); }
function identity(value: MaterialApplicationPlanIdentity): void {
  id(value.projectId, CODE, 'Project'); id(value.applicationId, CODE, 'Application'); id(value.taskId, CODE, 'Parent task');
  requireHash(value.applicationHash, CODE, 'Application hash'); requireHash(value.evidenceHash, CODE, 'Impact evidence hash');
}
export function materialApplicationPlanWorkRoot(owner: MaterialApplicationPlanIdentity): string {
  identity(owner); return hash({ version: 'material-application-plan-work-root-v1', ...owner });
}
export function materialApplicationPlanPreviousHash(owner: MaterialApplicationPlanIdentity,
  prior: readonly MaterialApplicationPlanAdoptedWork[]): string { return prior.at(-1)?.workHash ?? materialApplicationPlanWorkRoot(owner); }
export function compileMaterialApplicationPlanScope(owner: MaterialApplicationPlanIdentity, ordinal: number,
  previousWorkHash: string, spec: MaterialApplicationPlanWorkSpec): MaterialApplicationPlanScope {
  identity(owner); integer(ordinal, 0, CODE, 'Planning ordinal', LIMIT.maxWork - 1); requireHash(previousWorkHash, CODE, 'Previous work');
  record(spec, CODE, 'Planning work'); keys(spec, ['input'], [], CODE, 'Planning work');
  if (spec.input !== null && typeof spec.input === 'object' && (spec.input as { version?: unknown }).version === 'material-application-plan-input-v3')
    validateMaterialApplicationPlanBatchInput(spec.input);
  const body = { version: 'material-application-plan-scope-v1' as const, projectId: owner.projectId, applicationId: owner.applicationId,
    taskId: owner.taskId, applicationHash: owner.applicationHash, evidenceHash: owner.evidenceHash, inputHash: owner.evidenceHash,
    ordinal, previousWorkHash, phase: 'planning' as const, toolName: TOOL as typeof TOOL, input: structuredClone(spec.input) };
  const digest = hash(body), scope = { ...body, id: `material-application-plan-scope-${digest}`, hash: digest };
  materialApplicationPlanBounded(scope); return scope;
}
export function validateMaterialApplicationPlanScope(value: unknown): asserts value is MaterialApplicationPlanScope {
  record(value, CODE, 'Planning scope'); keys(value, ['version', 'id', 'hash', 'projectId', 'applicationId', 'taskId', 'applicationHash',
    'evidenceHash', 'inputHash', 'ordinal', 'previousWorkHash', 'phase', 'toolName', 'input'], [], CODE, 'Planning scope');
  const expected = compileMaterialApplicationPlanScope({ projectId: value.projectId as string, applicationId: value.applicationId as string,
    taskId: value.taskId as string, applicationHash: value.applicationHash as string, evidenceHash: value.evidenceHash as string },
  value.ordinal as number, value.previousWorkHash as string, { input: value.input });
  if (hash(value) !== hash(expected)) invalid(CODE, 'Planning scope differs from its complete identity');
}
export function buildMaterialApplicationPlanPacket(scope: MaterialApplicationPlanScope): MaterialApplicationPlanWirePacket {
  validateMaterialApplicationPlanScope(scope);
  const packet: MaterialApplicationPlanWirePacket = { version: 'material-application-plan-wire-v1', projectId: scope.projectId,
    applicationId: scope.applicationId, taskId: scope.taskId, scopeId: scope.id, scopeHash: scope.hash, inputHash: scope.inputHash,
    phase: 'planning', toolName: TOOL, text: JSON.stringify({ operation: 'material-application-plan', scope }) };
  materialApplicationPlanBounded(packet); return packet;
}
export function validateMaterialApplicationPlanPacket(value: unknown): asserts value is MaterialApplicationPlanWirePacket {
  record(value, CODE, 'Planning wire'); keys(value, ['version', 'projectId', 'applicationId', 'taskId', 'scopeId', 'scopeHash', 'inputHash',
    'phase', 'toolName', 'text'], [], CODE, 'Planning wire'); string(value.text, CODE, 'Planning wire text'); materialApplicationPlanBounded(value);
  let body: unknown; try { body = JSON.parse(value.text); } catch { invalid(CODE, 'Planning wire is not exact JSON'); }
  record(body, CODE, 'Planning wire body'); keys(body, ['operation', 'scope'], [], CODE, 'Planning wire body');
  if (body.operation !== 'material-application-plan') invalid(CODE, 'Wrong planning operation'); validateMaterialApplicationPlanScope(body.scope);
  if (hash(value) !== hash(buildMaterialApplicationPlanPacket(body.scope))) invalid(CODE, 'Planning wire differs from its scope');
}
export function materialApplicationPlanPacketScope(packet: MaterialApplicationPlanWirePacket): MaterialApplicationPlanScope {
  validateMaterialApplicationPlanPacket(packet); return JSON.parse(packet.text).scope as MaterialApplicationPlanScope;
}
export function materialApplicationPlanResult(scope: MaterialApplicationPlanScope, requestId: string,
  submission: unknown, createdAt: number): MaterialApplicationPlanResult {
  id(requestId, CODE, 'Planning request'); integer(createdAt, 0, CODE, 'Adoption time');
  const body = { version: 'material-application-plan-result-v1' as const, scopeId: scope.id, scopeHash: scope.hash,
    requestId, submission: structuredClone(submission), createdAt };
  const digest = hash(body), result = { ...body, id: `material-application-plan-result-${digest}`, hash: digest };
  materialApplicationPlanBounded(result, LIMIT.outputCodePoints, LIMIT.outputBytes, 'MATERIAL_APPLICATION_PLAN_OUTPUT_LIMIT'); return result;
}
export function materialApplicationPlanWorkHash(scope: MaterialApplicationPlanScope, result: MaterialApplicationPlanResult): string {
  return hash({ version: 'material-application-plan-work-chain-v1', previousWorkHash: scope.previousWorkHash,
    scopeHash: scope.hash, resultHash: result.hash });
}
/** Identical raw transport shape/budget, without reusing candidate-task scope,
 * submission, billing or read authority. Invalid business JSON stays verbatim. */
export function validateMaterialApplicationPlanRawOutput(value: unknown): asserts value is BookReviewRawOutput {
  validateMaterialUpdateRawOutput(value);
}
