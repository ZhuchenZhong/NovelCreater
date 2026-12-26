import { Type, type TSchema } from 'typebox';
import { Value } from 'typebox/value';
import { array, hash, hashText, id, integer, invalid, keys, record, string } from '../core/validation.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { validateMaterialRef } from '../materials/domain.js';
import { DOCUMENT_ISSUES, DOCUMENT_LIMITS } from '../materials/document-types.js';
import { MATERIAL_PURPOSES } from '../materials/types.js';
import { hashCreationInput } from './domain.js';
import { createIntakeWorkItems, guideHasRequirements, intakeBounded, intakeRefSchema, INTAKE_LIMITS,
  materialImageIntakeSubmissionSchema, materialIntakeSubmissionSchema, materialSourceRefSchema, pointerString } from './intake.js';
import { validateCreationMaterialUpdateInput } from './material-update-domain.js';
import type { CreationMaterialUpdateInput } from './material-update-types.js';
import type { MaterialConstraintConflict, MaterialIntakeGuide, MaterialIntakeSpan, MaterialIntakeWorkItem } from './types.js';
import type { MaterialUpdateImageEvidence, MaterialUpdateIntakeInput, MaterialUpdateIntakeResult,
  MaterialUpdateIntakeScope, MaterialUpdateIntakeSegment, MaterialUpdateIntakeSubmission } from './material-update-intake-types.js';

const INVALID = 'INVALID_MATERIAL_UPDATE_INTAKE';
const CHANGED = 'MATERIAL_UPDATE_INTAKE_CHANGED';
const EVIDENCE = 'INVALID_MATERIAL_EVIDENCE';
const same = (a: unknown, b: unknown): boolean => hashNarrativeValue(a) === hashNarrativeValue(b);
const strict = { additionalProperties: false };
const text = (maxLength: number) => Type.String({ minLength: 1, maxLength, pattern: '\\S' });
const digest = Type.String({ minLength: 64, maxLength: 64, pattern: '^[a-f0-9]{64}$' });
const scopeId = text(160);

export const MATERIAL_UPDATE_INTAKE_LIMITS = Object.freeze({
  inputCodePoints: 120_000, inputBytes: 480_000,
  submissionCodePoints: INTAKE_LIMITS.submissionUnits, submissionBytes: INTAKE_LIMITS.submissionUnits * 4,
});

const textEvidenceSchema = Type.Object({ scopeId, source: materialSourceRefSchema, textHash: digest,
  start: Type.Integer({ minimum: 0 }), end: Type.Integer({ minimum: 1 }), quote: text(2000), path: text(512) }, strict);
const imageEvidenceBase = { kind: Type.Literal('image'), scopeId, source: materialSourceRefSchema,
  artifactHash: digest, viewHash: digest, path: text(512) };
const imageEvidenceSchema = Type.Union([
  Type.Object({ ...imageEvidenceBase, basis: Type.Literal('visual') }, strict),
  Type.Object({ ...imageEvidenceBase, basis: Type.Literal('user-description'), start: Type.Integer({ minimum: 0 }),
    end: Type.Integer({ minimum: 1 }), quote: text(2000) }, strict),
]);
const commonSubmission = { version: Type.Literal('material-update-intake-submission-v1'), scopeId,
  disposition: materialIntakeSubmissionSchema.properties.disposition, summary: materialIntakeSubmissionSchema.properties.summary,
  reason: materialIntakeSubmissionSchema.properties.reason, conflicts: materialIntakeSubmissionSchema.properties.conflicts };
const textSubmissionSchema = Type.Object({ ...commonSubmission, facts: materialIntakeSubmissionSchema.properties.facts,
  sourceUses: Type.Array(textEvidenceSchema, { minItems: 1, maxItems: 64 }) }, strict);
const imageSubmissionSchema = Type.Object({ ...commonSubmission, kind: Type.Literal('image'),
  observations: materialImageIntakeSubmissionSchema.properties.observations, proposals: materialImageIntakeSubmissionSchema.properties.proposals,
  requirements: materialImageIntakeSubmissionSchema.properties.requirements, uncertainties: materialImageIntakeSubmissionSchema.properties.uncertainties,
  sourceUses: Type.Array(imageEvidenceSchema, { minItems: 1, maxItems: 64 }) }, strict);
const guideBase = { ref: intakeRefSchema, purposes: Type.Array(Type.Union(MATERIAL_PURPOSES.map(purpose => Type.Literal(purpose)))),
  disposition: commonSubmission.disposition, summary: commonSubmission.summary, reason: commonSubmission.reason };
const guideSchema = Type.Union([
  Type.Object({ ...guideBase, facts: materialIntakeSubmissionSchema.properties.facts }, strict),
  Type.Object({ ...guideBase, kind: Type.Literal('image'), observations: imageSubmissionSchema.properties.observations,
    proposals: imageSubmissionSchema.properties.proposals, requirements: imageSubmissionSchema.properties.requirements,
    uncertainties: imageSubmissionSchema.properties.uncertainties }, strict),
]);

export function materialUpdateIntakeSubmissionSchema(input: MaterialUpdateIntakeInput): TSchema {
  return input.scope.workItem.kind === 'image' ? imageSubmissionSchema : textSubmissionSchema;
}

function bounded(value: unknown, points: number, bytes: number): void {
  intakeBounded(value, points);
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > bytes) invalid('CREATION_BUDGET_EXCEEDED', 'The fixed material packet exceeds its UTF-8 byte budget');
}
function unique(values: string[]): void {
  if (new Set(values).size !== values.length) invalid(INVALID, 'Local keys must be unique');
}
function exact(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  record(value, INVALID, 'Material update intake'); keys(value, required, optional, INVALID, 'Material update intake');
}

function validatePrior(previous: unknown, conflicts: unknown, items: MaterialIntakeWorkItem[], index: number): void {
  array(previous, INVALID, 'Previous intake guides'); array(conflicts, INVALID, 'Material conflicts');
  if (previous.length !== index) invalid(CHANGED, 'Every preceding fixed work item must have its adopted guide');
  intakeBounded(previous, INTAKE_LIMITS.guidesUnits); intakeBounded(conflicts, 24_000);
  for (const [ordinal, value] of previous.entries()) {
    if (!Value.Check(guideSchema, value)) invalid(INVALID, 'Invalid previous material guide');
    const guide = value as MaterialIntakeGuide, item = items[ordinal]!;
    intakeBounded(guide, INTAKE_LIMITS.guideUnits);
    const purposes = item.kind === 'image' ? [item.image.purpose] : [...new Set(item.spans.map(span => span.purpose))];
    if (guide.ref.workItemId !== item.id || (item.kind === 'image') !== (guide.kind === 'image') || !same(guide.purposes, purposes))
      invalid(CHANGED, 'Previous guides must retain the exact work-item order, kind and purposes');
  }
  const ids = new Set<string>();
  for (const conflict of conflicts) {
    exact(conflict, ['id', 'intake', 'description'], ['resolution']);
    hash(conflict.id, INVALID, 'Conflict ID');
    if (ids.has(conflict.id) || !Value.Check(intakeRefSchema, conflict.intake)
      || !previous.some(guide => same((guide as MaterialIntakeGuide).ref, conflict.intake))) invalid(CHANGED, 'A prior hard conflict must retain its exact previous intake reference');
    ids.add(conflict.id); string(conflict.description, INVALID, 'Conflict description');
    if (conflict.resolution !== undefined) {
      exact(conflict.resolution, ['decision', 'reason']);
      string(conflict.resolution.decision, INVALID, 'User decision'); string(conflict.resolution.reason, INVALID, 'User decision reason');
    }
  }
}

function validateSegment(value: unknown, span: MaterialIntakeSpan, start: number, end: number): void {
  exact(value, ['source', 'textHash', 'start', 'end', 'text'], ['document']);
  validateMaterialRef(value.source); hash(value.textHash, INVALID, 'Source text hash');
  integer(value.start, 0, INVALID, 'Segment start'); integer(value.end, 1, INVALID, 'Segment end');
  string(value.text, INVALID, 'Segment text', true);
  if (!same(value.source, span.source) || value.textHash !== span.textHash || value.start !== start || value.end !== end
    || [...value.text].length !== end - start) invalid(CHANGED, 'A fixed source window is missing, reordered or changed');
  if (!span.document) {
    if (value.document !== undefined) invalid(CHANGED, 'Plain text cannot invent document locators');
    return;
  }
  exact(value.document, ['artifactHash', 'coverage', 'issues', 'segments']);
  if (value.document.artifactHash !== span.document.artifactHash || value.document.coverage !== 'text-only'
    || !same(value.document.issues, span.document.issues)) invalid(CHANGED, 'Document omissions must match the frozen extraction');
  array(value.document.segments, INVALID, 'Document locators');
  if (value.document.segments.length > DOCUMENT_LIMITS.segments) invalid(INVALID, 'Too many document locators');
  let previousIndex = 0, previousEnd = 0;
  for (const locator of value.document.segments) {
    exact(locator, ['kind', 'index', 'start', 'end', 'issues']);
    integer(locator.index, 1, INVALID, 'Document locator index'); integer(locator.start, 0, INVALID, 'Document locator start');
    integer(locator.end, locator.start, INVALID, 'Document locator end', span.codePoints); array(locator.issues, INVALID, 'Document locator issues');
    const locatorIssues = locator.issues;
    const overlaps = locator.start === locator.end ? locator.start >= start && locator.start < end : locator.end > start && locator.start < end;
    if (locator.kind !== (span.document.format === 'pdf' ? 'pdf-page' : 'extracted-paragraph') || locator.index <= previousIndex
      || locator.start < previousEnd || !overlaps || !same(locatorIssues, DOCUMENT_ISSUES.filter(code => locatorIssues.includes(code))))
      invalid(CHANGED, 'Invalid source document locator window');
    previousIndex = locator.index; previousEnd = locator.end;
  }
}

function validateSegments(work: MaterialIntakeWorkItem, value: unknown): void {
  array(value, INVALID, 'Fixed source segments');
  if (work.kind === 'image') {
    if (value.length) invalid(CHANGED, 'An image packet cannot claim extracted source text');
    return;
  }
  const windows = work.spans.flatMap(span => (span.plannedReads ?? [{ start: span.start, end: span.end }]).map(window => ({ span, ...window })));
  if (value.length !== windows.length) invalid('MATERIAL_COVERAGE', 'The complete fixed work item must be present in the packet');
  for (const [index, window] of windows.entries()) validateSegment(value[index], window.span, window.start, window.end);
  // A complete source in this work item can also verify its text hash locally.
  // Partial sources are reopened and checked against storage by the host.
  for (const span of work.spans) if (span.start === 0 && span.end === span.codePoints) {
    const complete = (value as MaterialUpdateIntakeSegment[]).filter(segment => same(segment.source, span.source)).map(segment => segment.text).join('');
    if (hashText(complete) !== span.textHash) invalid(CHANGED, 'Complete source text differs from its frozen hash');
  }
}

/** The host supplies exact source windows, prior adopted guides and conflicts.
 * This compiler checks their content contract, not durable reading authority. */
export function compileMaterialUpdateIntakeInput(
  update: CreationMaterialUpdateInput, taskId: string, ordinal: number, workItemId: string,
  segments: MaterialUpdateIntakeSegment[], previous: MaterialIntakeGuide[], conflicts: MaterialConstraintConflict[],
): MaterialUpdateIntakeInput {
  validateCreationMaterialUpdateInput(update, update); hashCreationInput(update.effectiveInput);
  id(taskId, INVALID, 'Material update task ID'); if (taskId.length > 160) invalid(INVALID, 'Task ID is too long');
  integer(ordinal, 1, INVALID, 'Work ordinal'); hash(workItemId, INVALID, 'Intake work item ID');
  const items = createIntakeWorkItems(update.effectiveInput), index = items.findIndex(item => item.id === workItemId);
  if (index < 0) invalid(CHANGED, 'The work item is not part of the frozen effective sources');
  const workItem = items[index]!;
  validatePrior(previous, conflicts, items, index); validateSegments(workItem, segments);
  const scope: MaterialUpdateIntakeScope = { version: 'material-update-intake-scope-v1', projectId: update.effectiveInput.project.id,
    taskId, inputHash: update.inputHash, ordinal, workItemId, workItem, segments: structuredClone(segments),
    previous: structuredClone(previous), conflicts: structuredClone(conflicts) };
  const scopeHash = hashNarrativeValue(scope);
  const input: MaterialUpdateIntakeInput = { version: 'material-update-intake-input-v1',
    scopeId: `material-update-intake-scope-${scopeHash}`, scopeHash, scope };
  bounded(input, MATERIAL_UPDATE_INTAKE_LIMITS.inputCodePoints, MATERIAL_UPDATE_INTAKE_LIMITS.inputBytes);
  return input;
}

/** Reconstruct the grouping and exact range/order from the trusted task root.
 * The host additionally compares these text/locator values to immutable storage
 * and binds the packet to its actual request and delivery. */
export function validateMaterialUpdateIntakeInput(value: unknown, expectedUpdate: CreationMaterialUpdateInput): asserts value is MaterialUpdateIntakeInput {
  bounded(value, MATERIAL_UPDATE_INTAKE_LIMITS.inputCodePoints, MATERIAL_UPDATE_INTAKE_LIMITS.inputBytes);
  exact(value, ['version', 'scopeId', 'scopeHash', 'scope']);
  if (value.version !== 'material-update-intake-input-v1') invalid(INVALID, 'Unknown material intake input version');
  exact(value.scope, ['version', 'projectId', 'taskId', 'inputHash', 'ordinal', 'workItemId', 'workItem', 'segments', 'previous', 'conflicts']);
  if (value.scope.version !== 'material-update-intake-scope-v1' || value.scope.projectId !== expectedUpdate.effectiveInput.project.id
    || value.scope.inputHash !== expectedUpdate.inputHash) invalid(CHANGED, 'The intake scope belongs to another frozen task input');
  id(value.scope.taskId, INVALID, 'Material update task ID'); integer(value.scope.ordinal, 1, INVALID, 'Work ordinal');
  hash(value.scope.workItemId, INVALID, 'Work item ID'); hash(value.scopeHash, INVALID, 'Intake scope hash');
  const compiled = compileMaterialUpdateIntakeInput(expectedUpdate, value.scope.taskId, value.scope.ordinal, value.scope.workItemId,
    value.scope.segments as MaterialUpdateIntakeSegment[], value.scope.previous as MaterialIntakeGuide[], value.scope.conflicts as MaterialConstraintConflict[]);
  if (!same(value, compiled)) invalid(CHANGED, 'The intake packet, work item or scope identity has changed');
}

function priorConflicts(input: MaterialUpdateIntakeInput, against: unknown): MaterialIntakeGuide[] {
  if (against === undefined) return [];
  const refs = against as { workItemId: string; hash: string }[];
  const guides = refs.map(ref => input.scope.previous.find(guide => same(guide.ref, ref)));
  if (guides.some(guide => !guide)) invalid(EVIDENCE, 'Cross-batch conflicts require exact previous adopted guide references');
  return guides as MaterialIntakeGuide[];
}

function validateTextSubmission(submission: Extract<MaterialUpdateIntakeSubmission, { kind?: never }>, input: MaterialUpdateIntakeInput): void {
  const work = input.scope.workItem;
  if (work.kind === 'image') invalid(INVALID, 'An image work item needs a visual submission');
  unique(submission.facts.map(fact => fact.key)); unique(submission.conflicts.map(conflict => conflict.key));
  if (submission.disposition === 'ignore' && (work.spans.some(span => span.purpose === 'requirement') || submission.facts.length))
    invalid('MATERIAL_AUTHORITY', 'Required sources cannot be discarded or adopted as ignored facts');
  for (const evidence of submission.sourceUses) {
    const segment = input.scope.segments.find(segment => same(segment.source, evidence.source) && segment.textHash === evidence.textHash
      && evidence.start >= segment.start && evidence.end <= segment.end);
    if (evidence.scopeId !== input.scopeId || !segment || evidence.start >= evidence.end || [...evidence.quote].length !== evidence.end - evidence.start
      || [...segment.text].slice(evidence.start - segment.start, evidence.end - segment.start).join('') !== evidence.quote
      || evidence.path.startsWith('/sourceUses/')) invalid(EVIDENCE, 'Quote the exact original text in this fixed packet');
    pointerString(submission, evidence.path);
  }
  for (const [index, fact] of submission.facts.entries()) {
    const evidence = submission.sourceUses.filter(item => item.path === `/facts/${index}/text`);
    if (!evidence.length) invalid(EVIDENCE, 'Every extracted fact needs exact source evidence');
    if (fact.authority === 'requirement' && !evidence.every(item => work.spans.some(span => span.purpose === 'requirement' && same(span.source, item.source))))
      invalid('MATERIAL_AUTHORITY', 'Reference, style and idea sources cannot become hard requirements');
  }
  for (const [index, conflict] of submission.conflicts.entries()) {
    const evidence = submission.sourceUses.filter(item => item.path === `/conflicts/${index}/description`), prior = priorConflicts(input, conflict.against);
    const currentRequirement = evidence.some(item => work.spans.some(span => span.purpose === 'requirement' && same(span.source, item.source)));
    if (!evidence.length || conflict.hard && !currentRequirement && !prior.some(guideHasRequirements)) invalid(EVIDENCE, 'Hard conflicts need a current or previously organized explicit requirement');
  }
  for (const span of work.spans) if (!submission.sourceUses.some(evidence => same(evidence.source, span.source)
    && evidence.textHash === span.textHash && evidence.start >= span.start && evidence.end <= span.end))
    invalid('MATERIAL_COVERAGE', 'Every fixed source span needs a supported use or ignore disposition');
}

function validateImageSubmission(submission: Extract<MaterialUpdateIntakeSubmission, { kind: 'image' }>, input: MaterialUpdateIntakeInput): void {
  const work = input.scope.workItem;
  if (work.kind !== 'image') invalid(INVALID, 'Text work items cannot submit image evidence');
  const source = work.image;
  for (const values of [submission.observations, submission.proposals, submission.requirements, submission.uncertainties, submission.conflicts]) unique(values.map(value => value.key));
  if (submission.disposition === 'ignore' && (source.purpose === 'requirement' || submission.proposals.length || submission.requirements.length))
    invalid('MATERIAL_AUTHORITY', 'Required images cannot be ignored or adopted through ignored proposals');
  for (const evidence of submission.sourceUses) {
    if (evidence.scopeId !== input.scopeId || !same(evidence.source, source.source) || evidence.artifactHash !== source.image.artifactHash
      || evidence.viewHash !== source.image.view.hash || evidence.path.startsWith('/sourceUses/')) invalid(EVIDENCE, 'Image evidence must name this fixed scope and exact prepared image');
    pointerString(submission, evidence.path);
    if (evidence.basis === 'user-description' && (evidence.start >= evidence.end || [...evidence.quote].length !== evidence.end - evidence.start
      || [...source.reference.description].slice(evidence.start, evidence.end).join('') !== evidence.quote)) invalid(EVIDENCE, 'User description evidence must match its frozen original');
  }
  const evidenceAt = (path: string): MaterialUpdateImageEvidence[] => submission.sourceUses.filter(evidence => evidence.path === path);
  const visualAt = (path: string): boolean => evidenceAt(path).some(evidence => evidence.basis === 'visual');
  if (!submission.sourceUses.some(evidence => evidence.basis === 'visual')) invalid('MATERIAL_COVERAGE', 'Image intake requires the actual visual descriptor, not only a text description');
  for (const [index] of submission.observations.entries()) if (!visualAt(`/observations/${index}/text`)) invalid(EVIDENCE, 'Every observation needs visual evidence');
  for (const [index, proposal] of submission.proposals.entries()) {
    unique(proposal.basedOn);
    if (!visualAt(`/proposals/${index}/text`) || proposal.basedOn.some(key => !submission.observations.some(observation => observation.key === key)))
      invalid(EVIDENCE, 'Proposals need exact observed keys and visual evidence');
  }
  for (const [index] of submission.requirements.entries()) {
    const evidence = evidenceAt(`/requirements/${index}/text`);
    if (source.purpose !== 'requirement' || !evidence.length || evidence.some(item => item.basis !== 'user-description'))
      invalid('MATERIAL_AUTHORITY', 'Only explicit quoted user requirements can create hard image requirements');
  }
  for (const [index] of submission.uncertainties.entries()) if (!evidenceAt(`/uncertainties/${index}/text`).length) invalid(EVIDENCE, 'Uncertainty must retain its source');
  for (const [index, conflict] of submission.conflicts.entries()) {
    const evidence = evidenceAt(`/conflicts/${index}/description`), prior = priorConflicts(input, conflict.against);
    const currentRequirement = source.purpose === 'requirement' && (evidence.some(item => item.basis === 'user-description') || !source.reference.description.trim());
    if (!evidence.length || conflict.hard && !currentRequirement && !prior.some(guideHasRequirements)) invalid('MATERIAL_AUTHORITY', 'A visual guess cannot authorize a hard conflict');
  }
  if (source.purpose === 'requirement' && (!source.reference.description.trim() || !submission.requirements.length) && !submission.conflicts.some(conflict => conflict.hard))
    invalid('MATERIAL_AUTHORITY', 'An unrepresentable required image needs an explicit blocking conflict');
}

/** Validate only this delivered work item. No next packet is compiled and no
 * accumulated future guide budget can reject an otherwise legal current result. */
export function validateMaterialUpdateIntakeSubmission(value: unknown, input: MaterialUpdateIntakeInput, expectedUpdate: CreationMaterialUpdateInput): MaterialUpdateIntakeSubmission {
  validateMaterialUpdateIntakeInput(input, expectedUpdate);
  bounded(value, MATERIAL_UPDATE_INTAKE_LIMITS.submissionCodePoints, MATERIAL_UPDATE_INTAKE_LIMITS.submissionBytes);
  if (!Value.Check(materialUpdateIntakeSubmissionSchema(input), value)) invalid(INVALID, 'Invalid fixed material intake submission');
  const submission = value as MaterialUpdateIntakeSubmission;
  if (submission.scopeId !== input.scopeId) invalid(CHANGED, 'Submission belongs to another intake scope');
  if (submission.kind === 'image') validateImageSubmission(submission, input);
  else validateTextSubmission(submission, input);
  const result = compileResult(input, submission);
  intakeBounded(result.guide, INTAKE_LIMITS.guideUnits);
  return structuredClone(submission);
}

function compileResult(input: MaterialUpdateIntakeInput, submission: MaterialUpdateIntakeSubmission): MaterialUpdateIntakeResult {
  return compileResultForWorkItem(input, input.scope.workItem, submission);
}

function compileResultForWorkItem(scope: Pick<MaterialUpdateIntakeInput, 'scopeId' | 'scopeHash'>,
  work: MaterialIntakeWorkItem, submission: MaterialUpdateIntakeSubmission): MaterialUpdateIntakeResult {
  const body = { version: 'material-update-intake-result-v1' as const, scopeId: scope.scopeId, scopeHash: scope.scopeHash, submission: structuredClone(submission) };
  const resultHash = hashNarrativeValue(body), ref = { workItemId: work.id, hash: resultHash };
  let guide: MaterialIntakeGuide;
  if (work.kind === 'image' && submission.kind === 'image') {
    const { kind, disposition, summary, reason, observations, proposals, requirements, uncertainties } = submission;
    guide = { kind, ref, purposes: [work.image.purpose], disposition, summary, reason, observations, proposals, requirements, uncertainties };
  } else if (work.kind !== 'image' && submission.kind !== 'image') {
    const { disposition, summary, reason, facts } = submission;
    guide = { ref, purposes: [...new Set(work.spans.map(span => span.purpose))], disposition, summary, reason, facts };
  } else invalid(INVALID, 'The guide must retain its source kind');
  const hardConflicts = submission.conflicts.filter(conflict => conflict.hard).map(conflict => ({
    id: hashNarrativeValue({ ref, key: conflict.key }), intake: ref, description: conflict.description,
  }));
  return structuredClone({ ...body, hash: resultHash, guide, hardConflicts });
}

/** Check the self-contained result and its exact host-rebuilt work item. This
 * does not invent a packet/read receipt or prove that any original was read:
 * source text, wire delivery and adoption still require the task host replay. */
export function validateMaterialUpdateIntakeResultShape(value: unknown, workItem: MaterialIntakeWorkItem): asserts value is MaterialUpdateIntakeResult {
  exact(value, ['version', 'scopeId', 'scopeHash', 'submission', 'hash', 'guide', 'hardConflicts']);
  if (value.version !== 'material-update-intake-result-v1') invalid(INVALID, 'Unknown material intake result version');
  id(value.scopeId, INVALID, 'Intake scope ID');
  hash(value.scopeHash, INVALID, 'Intake scope hash'); hash(value.hash, INVALID, 'Intake result hash');
  hash(workItem.id, INVALID, 'Fixed intake work item ID');
  if (value.scopeId !== `material-update-intake-scope-${value.scopeHash}`) invalid(CHANGED, 'The result has another scope identity');
  bounded(value.submission, MATERIAL_UPDATE_INTAKE_LIMITS.submissionCodePoints, MATERIAL_UPDATE_INTAKE_LIMITS.submissionBytes);
  if (!Value.Check(workItem.kind === 'image' ? imageSubmissionSchema : textSubmissionSchema, value.submission))
    invalid(INVALID, 'Invalid fixed material intake submission');
  const submission = value.submission as MaterialUpdateIntakeSubmission;
  if (submission.scopeId !== value.scopeId || submission.sourceUses.some(use => use.scopeId !== value.scopeId))
    invalid(CHANGED, 'Submission evidence belongs to another intake scope');
  if (!Value.Check(guideSchema, value.guide)) invalid(INVALID, 'Invalid material intake guide');
  intakeBounded(value.guide, INTAKE_LIMITS.guideUnits);
  array(value.hardConflicts, INVALID, 'Hard conflicts');
  for (const conflict of value.hardConflicts) {
    exact(conflict, ['id', 'intake', 'description']); hash(conflict.id, INVALID, 'Hard conflict ID');
    if (!Value.Check(intakeRefSchema, conflict.intake)) invalid(INVALID, 'Invalid hard conflict source');
    string(conflict.description, INVALID, 'Hard conflict description');
  }
  const rebuilt = compileResultForWorkItem({ scopeId: value.scopeId, scopeHash: value.scopeHash }, workItem, submission);
  if (!same(value, rebuilt)) invalid(INVALID, 'The intake result, guide or hard conflicts differ from their exact commitment');
}

export function compileMaterialUpdateIntakeResult(input: MaterialUpdateIntakeInput, value: unknown, expectedUpdate: CreationMaterialUpdateInput): MaterialUpdateIntakeResult {
  return compileResult(input, validateMaterialUpdateIntakeSubmission(value, input, expectedUpdate));
}

export const materialUpdateIntakeInstructions = `这是独立材料更新任务的固定原件整理，不是开书job，也不是正文或正史采用。完整阅读scope.workItem的每个来源和scope.segments的全部文字；图片工作单元查看本轮附带的确切图片。无需也不得虚构readId、旧job或读取工具回执。只提交当前scopeId的submit_material_update_intake，sourceUses.scopeId也必须相同。文字证据须逐字引用本packet实际segments内Unicode范围，并给出当前提交中具体字符串的JSON pointer；每条fact和conflict都有证据，每个固定span都说明采用或忽略，不能遗漏。图片视觉证据固定source/artifactHash/viewHash，观察、提案、用户要求与不确定性分别保留；proposal必须关联本轮observations的key。仅purpose=requirement的用户description原文可成为硬图像要求，像素猜测不是作者命令；无法表达的硬要求登记hard冲突，不擅自忽略。idea/research/style/existing-prose不得升级为用户硬要求或既成正史。previous是此前已采用整理的精确guide；跨批冲突against使用其ref，不能捏造。已有conflicts保持有效，不能通过不再提及解除，只有宿主明确resolution可解。文档coverage=text-only及issues保留遗漏边界，不宣称看过未送达的图片、批注或原版布局。列表、文字或图像送达证明只由宿主核验，不由模型自报。当前submission最多16000序列化码点，返回给后续设计的完整guide最多800码点；不得通过截断引文或遗漏来源伪装成功。`;
