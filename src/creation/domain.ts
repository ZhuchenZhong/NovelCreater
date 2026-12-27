import { Value } from 'typebox/value';
import { Type } from 'typebox';
import { DomainError } from '../core/domain.js';
import { withinCodePointLimit } from '../core/validation.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { validateCreationMaterialsInput, validateCreationSourceUses, intakeBounded, INTAKE_LIMITS, guideHasRequirements,
  intakeRefSchema, materialIntakeSubmissionSchema, materialImageIntakeSubmissionSchema, creationSourceConflictSchema } from './intake.js';
import { MATERIAL_PURPOSES } from '../materials/types.js';
import type { MaterialConstraintConflict } from './types.js';
import { creationContentSchemas, creationInputSchema, creationMaterialRefSchema, creationReviewSchema, creationSubmissionSchema } from './schema.js';
import { CREATION_DIMENSIONS, CREATION_REVIEW_ASPECTS, CREATION_STAGES, type CreationArchitecture, type CreationAuthorProjection,
  type CreationContext, type CreationDesignStageBinding, type CreationDirection, type CreationEvidence, type CreationFoundation, type CreationInputSnapshot,
  type CreationMaterial, type CreationMaterialRef, type CreationMaterialStage, type CreationReview, type CreationStage,
  type CreationSubmission, type CreationWriterProjection } from './types.js';
export { creationInstructions, CREATION_INSTRUCTIONS, creationSubmissionSchema } from './schema.js';

/** Serialization/code-point limits, NOT token-window promises or literary thresholds. */
export const CREATION_LIMITS = Object.freeze({ direction: 16000, foundation: 36000, architecture: 28000, review: 20000, context: 120000, writer: 12000, runtime: 32000 });
const materialStages: CreationMaterialStage[] = ['direction', 'foundation', 'architecture'];
const hashPattern = /^[a-f0-9]{64}$/;
function fail(code = 'INVALID_CREATION', message = 'Creative design violates its bound material contract.'): never { throw new DomainError(code, message); }
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function exactKeys(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  if (!isObject(value) || required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) fail();
}
function jsonValue(value: unknown): void {
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value === 'string') { if (!value.isWellFormed()) fail(); return; }
  if (Array.isArray(value)) { for (const child of value) jsonValue(child); return; }
  if (isObject(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    for (const [key, child] of Object.entries(value)) { if (!key.isWellFormed()) fail(); jsonValue(child); }
    return;
  }
  fail();
}
function bounded(value: unknown, max: number): void {
  jsonValue(value);
  if (!withinCodePointLimit(JSON.stringify(value), max)) fail('CREATION_BUDGET_EXCEEDED', 'Creative material exceeds its serialized code-point budget.');
}
function unique(values: string[]): void { if (new Set(values).size !== values.length) fail(); }
function references(values: string[], available: Set<string>): void { unique(values); if (values.some(value => !available.has(value))) fail(); }
export function creationMaterialRef(material: CreationMaterial): CreationMaterialRef { return { stage: material.stage, hash: material.hash }; }
function sameRefs(actual: CreationMaterialRef[], expected: CreationMaterialRef[]): boolean {
  return actual.length === expected.length && new Set(actual.map(ref => ref.stage)).size === actual.length &&
    actual.every(ref => expected.some(other => ref.stage === other.stage && ref.hash === other.hash));
}
function dependencies(stage: CreationMaterialStage, materials: CreationMaterial[]): CreationMaterialRef[] {
  return materials.filter(material => materialStages.indexOf(material.stage) < materialStages.indexOf(stage)).map(creationMaterialRef);
}

export function hashCreationInput(input: CreationInputSnapshot): string {
  jsonValue(input);
  if (input.version === 'creation-input-v2' || input.version === 'creation-input-v3' || input.version === 'creation-input-v4') validateCreationMaterialsInput(input);
  else if (!Value.Check(creationInputSchema, input)) fail('INVALID_CREATION_INPUT', 'Creation input v1 contains only the project request, with no attachments.');
  return hashNarrativeValue(input);
}
export function creationInput(project: CreationContext['project']): CreationInputSnapshot {
  return { version: 'creation-input-v1', project: { id: project.id, title: project.title, genres: [...project.genres], brief: project.brief }, sources: [] };
}

function validateDirection(content: CreationDirection): void {
  unique(content.alternatives.map(item => item.key));
  if (!content.alternatives.some(item => item.key === content.selectedKey) || content.length.min > content.length.max ||
    CREATION_DIMENSIONS.some(dimension => !content.writerGuidance.some(item => item.dimension === dimension))) fail();
  bounded(content.writerGuidance, CREATION_LIMITS.writer - 1000);
}
function validateFoundation(content: CreationFoundation): void {
  unique([...content.characters, ...content.relationships, ...content.world, ...content.secrets, ...content.samples].map(item => item.key));
  const characters = new Set(content.characters.map(item => item.key));
  for (const relation of content.relationships) {
    if (relation.from === relation.to) fail();
    references([relation.from, relation.to], characters);
  }
  for (const secret of content.secrets) references(secret.knowerKeys, characters);
  for (const sample of content.samples) references(sample.characterKeys, characters);
}
function validateArchitecture(content: CreationArchitecture, materials: CreationMaterial[]): void {
  const foundation = materials.find((material): material is Extract<CreationMaterial, { stage: 'foundation' }> => material.stage === 'foundation');
  if (!foundation) fail();
  const characters = new Set(foundation.content.characters.map(item => item.key));
  const lines = new Set(content.storylines.map(item => item.key));
  const phases = new Set(content.phases.map(item => item.key));
  unique([...content.storylines, ...content.phases, ...content.setups, ...content.currentArc.beats].map(item => item.key));
  for (const line of content.storylines) references(line.characterKeys, characters);
  for (const phase of content.phases) references(phase.storylineKeys, lines);
  for (const setup of content.setups) { references([setup.payoffLineKey], lines); references([setup.neededBeforePhaseKey], phases); }
  references([content.currentArc.phaseKey], phases);
  for (const beat of content.currentArc.beats) { references(beat.characterKeys, characters); references(beat.storylineKeys, lines); }
}
function validateContent(stage: CreationMaterialStage, value: unknown, materials: CreationMaterial[]): void {
  bounded(value, CREATION_LIMITS[stage]);
  if (!Value.Check(creationContentSchemas[stage], value)) fail();
  const content = value as CreationDirection | CreationFoundation | CreationArchitecture;
  unique(content.unresolved.map(item => item.key));
  if (stage === 'direction') validateDirection(content as CreationDirection);
  else if (stage === 'foundation') validateFoundation(content as CreationFoundation);
  else validateArchitecture(content as CreationArchitecture, materials);
}

/** Validate a complete prefix, including provenance hashes and every upstream dependency. */
export function validateCreationMaterials(value: unknown, inputHash: string): CreationMaterial[] {
  if (!hashPattern.test(inputHash) || !Array.isArray(value) || value.length > 3) fail();
  const materials: CreationMaterial[] = [];
  for (const [index, item] of value.entries()) {
    exactKeys(item, ['stage', 'inputHash', 'hash', 'basedOn', 'content'], ['sourceUses','sourceConflicts']);
    if (item.stage !== materialStages[index] || item.inputHash !== inputHash || typeof item.hash !== 'string' || !hashPattern.test(item.hash) ||
      !Array.isArray(item.basedOn) || item.basedOn.some(ref => !Value.Check(creationMaterialRefSchema, ref))) fail('CREATION_MATERIAL_CHANGED');
    const material = item as unknown as CreationMaterial;
    const expected = dependencies(material.stage, materials);
    if (!sameRefs(material.basedOn, expected)) fail('CREATION_MATERIAL_CHANGED');
    validateContent(material.stage, material.content, materials);
    if (material.sourceUses !== undefined) {
      // Full membership is checked by the v2 context/replay; projections still check shape and concrete targets.
      validateCreationSourceUses(material.sourceUses, { stage: material.stage, content: material.content }, material.sourceUses.map(use => ({ ref: use.intake })) as never);
    }
    const { hash: _hash, ...body } = material;
    if (hashNarrativeValue(body) !== material.hash) fail('CREATION_MATERIAL_CHANGED');
    materials.push(structuredClone(material));
  }
  return materials;
}

function stringAtPointer(content: unknown, pointer: string): string {
  if (!pointer.startsWith('/') || /~(?![01])/u.test(pointer)) fail('INVALID_CREATION_EVIDENCE');
  let value = content;
  for (const encoded of pointer.slice(1).split('/')) {
    const key = encoded.replaceAll('~1', '/').replaceAll('~0', '~');
    if (Array.isArray(value)) {
      if (!/^(0|[1-9][0-9]*)$/u.test(key) || !Object.hasOwn(value, key)) fail('INVALID_CREATION_EVIDENCE');
      value = value[Number(key)];
    } else {
      if (!isObject(value) || !Object.hasOwn(value, key)) fail('INVALID_CREATION_EVIDENCE');
      value = value[key];
    }
  }
  if (typeof value !== 'string') fail('INVALID_CREATION_EVIDENCE');
  return value;
}
function validateEvidence(evidence: CreationEvidence, materials: CreationMaterial[]): void {
  const material = materials.find(item => item.stage === evidence.material.stage && item.hash === evidence.material.hash);
  if (!material) fail('CREATION_MATERIAL_CHANGED');
  const characters = [...stringAtPointer(material.content, evidence.path)];
  if (!Number.isSafeInteger(evidence.start) || !Number.isSafeInteger(evidence.end) || evidence.start >= evidence.end || evidence.end > characters.length ||
    characters.slice(evidence.start, evidence.end).join('') !== evidence.quote) fail('INVALID_CREATION_EVIDENCE');
}
function validateReview(review: CreationReview, materials: CreationMaterial[]): void {
  if (!sameRefs(review.materials, materials.map(creationMaterialRef))) fail('CREATION_MATERIAL_CHANGED');
  unique(review.checks.map(item => item.aspect));
  unique(review.issues.map(item => item.id));
  for (const issue of review.issues) for (const evidence of issue.evidence) validateEvidence(evidence, materials);
  if (review.status !== 'unavailable' && CREATION_REVIEW_ASPECTS.some(aspect => !review.checks.some(item => item.aspect === aspect))) fail();
  const blocking = review.issues.some(item => item.severity === 'blocking');
  if (review.status === 'revise' && !blocking) fail('CREATION_REVIEW_CONFLICT');
  if (review.status === 'ready' && (blocking || materials.some(item => item.content.unresolved.some(question => question.blocking)) ||
    review.checks.some(item => item.assessment === 'needs-revision' || item.assessment === 'uncertain'))) fail('CREATION_REVIEW_CONFLICT');
}

export function validateCreationContext(value: unknown): CreationContext {
  bounded(value, CREATION_LIMITS.context);
  exactKeys(value, ['project', 'chapter', 'canon', 'previousChapters', 'creation']);
  if (!isObject(value.project) || value.chapter !== 1 || !isObject(value.canon) || value.canon.revision !== 0 ||
    !Array.isArray(value.canon.entries) || value.canon.entries.length || !Array.isArray(value.previousChapters) || value.previousChapters.length) fail();
  exactKeys(value.canon, ['revision', 'entries']);
  exactKeys(value.creation, ['stage', 'cycle', 'inputHash', 'materials'], ['previousReview', 'input', 'intake', 'conflicts']);
  const creation = value.creation;
  if (!CREATION_STAGES.includes(creation.stage as CreationStage) || !Number.isInteger(creation.cycle) || Number(creation.cycle) < 1 || Number(creation.cycle) > 3 ||
    typeof creation.inputHash !== 'string' || !hashPattern.test(creation.inputHash)) fail();
  const project = value.project;
  if (typeof project.id !== 'string' || typeof project.title !== 'string' || !Array.isArray(project.genres) || typeof project.brief !== 'string') fail();
  if (creation.input !== undefined) exactKeys(creation.input,['version','sources']);
  const input: CreationInputSnapshot = creation.input === undefined ? { version: 'creation-input-v1', project: { id: project.id, title: project.title, genres: project.genres as string[], brief: project.brief }, sources: [] } : { ...creation.input as object, project: { id: project.id, title: project.title, genres: project.genres as string[], brief: project.brief } } as CreationInputSnapshot;
  if (input.version !== 'creation-input-v1') {
    if (hashNarrativeValue(input.project) !== hashNarrativeValue({ id: project.id, title: project.title, genres: project.genres, brief: project.brief }) || !Array.isArray(creation.intake) || !Array.isArray(creation.conflicts)) fail('CREATION_INPUT_CHANGED');
    intakeBounded(creation.intake, INTAKE_LIMITS.guidesUnits);
  } else if (creation.intake !== undefined || creation.conflicts !== undefined || creation.input !== undefined) fail();
  if (hashCreationInput(input) !== creation.inputHash) fail('CREATION_INPUT_CHANGED');
  const materials = validateCreationMaterials(creation.materials, creation.inputHash);
  for (const material of materials) {
    if (input.version !== 'creation-input-v1') validateCreationSourceUses(material.sourceUses, { stage: material.stage, content: material.content }, creation.intake as never);
    else if (material.sourceUses !== undefined || material.sourceConflicts !== undefined) fail('CREATION_MATERIAL_CHANGED');
  }
  if (materials.length !== CREATION_STAGES.indexOf(creation.stage as CreationStage)) fail('CREATION_STAGE_MISMATCH');
  // Historical feedback is guidance; its old refs must not masquerade as current evidence.
  if (creation.previousReview !== undefined && (!Value.Check(creationReviewSchema, creation.previousReview) || creation.cycle === 1)) fail();
  if (creation.previousReview !== undefined) bounded(creation.previousReview, CREATION_LIMITS.review);
  return structuredClone(value) as unknown as CreationContext;
}

const guideProperties = { ref: intakeRefSchema, purposes: Type.Array(Type.Union(MATERIAL_PURPOSES.map(purpose => Type.Literal(purpose)))),
  summary: materialIntakeSubmissionSchema.properties.summary, disposition: materialIntakeSubmissionSchema.properties.disposition,
  reason: materialIntakeSubmissionSchema.properties.reason };
const stageGuideSchema = Type.Union([
  Type.Object({ ...guideProperties, facts: materialIntakeSubmissionSchema.properties.facts }, { additionalProperties: false }),
  Type.Object({ ...guideProperties, kind: Type.Literal('image'), observations: materialImageIntakeSubmissionSchema.properties.observations,
    proposals: materialImageIntakeSubmissionSchema.properties.proposals, requirements: materialImageIntakeSubmissionSchema.properties.requirements,
    uncertainties: materialImageIntakeSubmissionSchema.properties.uncertainties }, { additionalProperties: false }),
]);

function validateStageBinding(value: unknown): asserts value is CreationDesignStageBinding {
  exactKeys(value, ['stage', 'cycle', 'inputHash', 'materials', 'sources']);
  if (!CREATION_STAGES.includes(value.stage as CreationStage) || !Number.isInteger(value.cycle) || Number(value.cycle) < 1 || Number(value.cycle) > 3 ||
    typeof value.inputHash !== 'string' || !hashPattern.test(value.inputHash)) fail();
  const materials = validateCreationMaterials(value.materials, value.inputHash);
  if (materials.length !== CREATION_STAGES.indexOf(value.stage as CreationStage)) fail('CREATION_STAGE_MISMATCH');
  if (value.sources === null) {
    if (materials.some(material => material.sourceUses !== undefined || material.sourceConflicts !== undefined)) fail('CREATION_MATERIAL_CHANGED');
    return;
  }
  exactKeys(value.sources, ['guides', 'conflicts']);
  if (!Array.isArray(value.sources.guides) || !Array.isArray(value.sources.conflicts)) fail();
  intakeBounded(value.sources.guides, INTAKE_LIMITS.guidesUnits);
  intakeBounded(value.sources.conflicts, 24000);
  for (const guide of value.sources.guides) if (!Value.Check(stageGuideSchema, guide)) fail('INVALID_MATERIAL_INTAKE', 'Invalid bound material guide.');
  for (const conflict of value.sources.conflicts) {
    exactKeys(conflict, ['id', 'intake', 'description'], ['resolution']);
    if (typeof conflict.id !== 'string' || !hashPattern.test(conflict.id) || !Value.Check(intakeRefSchema, conflict.intake) ||
      typeof conflict.description !== 'string' || !conflict.description.trim()) fail('INVALID_MATERIAL_INTAKE', 'Invalid bound material conflict.');
    if (conflict.resolution !== undefined) {
      exactKeys(conflict.resolution, ['decision', 'reason']);
      if (typeof conflict.resolution.decision !== 'string' || !conflict.resolution.decision.trim() ||
        typeof conflict.resolution.reason !== 'string' || !conflict.resolution.reason.trim()) fail('INVALID_MATERIAL_RESOLUTION', 'Invalid bound user resolution.');
    }
  }
  const sources = value.sources as unknown as NonNullable<CreationDesignStageBinding['sources']>;
  unique(sources.conflicts.map(conflict => conflict.id));
  for (const material of materials) {
    validateCreationSourceUses(material.sourceUses, { stage: material.stage, content: material.content }, sources.guides);
    if (material.sourceConflicts !== undefined && !Value.Check(Type.Array(creationSourceConflictSchema, { maxItems: 8 }), material.sourceConflicts))
      fail('INVALID_MATERIAL_INTAKE', 'Invalid historical source conflict.');
    unique((material.sourceConflicts ?? []).map(conflict => conflict.key));
    for (const declared of material.sourceConflicts ?? []) {
      if (!declared.intakes.every(ref => sources.guides.some(guide => hashNarrativeValue(guide.ref) === hashNarrativeValue(ref))) ||
        !declared.intakes.some(ref => sources.guides.some(guide => hashNarrativeValue(guide.ref) === hashNarrativeValue(ref) && guideHasRequirements(guide))))
        fail('MATERIAL_AUTHORITY', 'Historical hard conflicts need their exact requirement sources.');
      const id = hashNarrativeValue({ inputHash: value.inputHash, cycle: value.cycle, stage: material.stage, key: declared.key });
      const registered = sources.conflicts.find(conflict => conflict.id === id);
      if (!registered || registered.description !== declared.description || hashNarrativeValue(registered.intake) !== hashNarrativeValue(declared.intakes[0]))
        fail('MATERIAL_CONFLICT_CHANGED', 'A declared design conflict cannot disappear or change in a later stage.');
    }
  }
}

function stageBinding(context: CreationContext): CreationDesignStageBinding {
  const { stage, cycle, inputHash, materials, input, intake, conflicts } = context.creation;
  return { stage, cycle, inputHash, materials, sources: input ? { guides: intake!, conflicts: conflicts! } : null };
}

/** Current content/schema/source relations only. The caller separately proves
 * where the binding came from and admits any subsequent request. */
export function validateCreationStageSubmission(value: unknown, binding: CreationDesignStageBinding): CreationSubmission {
  validateStageBinding(binding);
  bounded(value, CREATION_LIMITS[binding.stage] + 1000);
  if (!Value.Check(creationSubmissionSchema(binding.stage, binding.sources !== null), value)) fail('CREATION_STAGE_MISMATCH');
  const submission = value as CreationSubmission;
  if (binding.sources !== null) {
    const { guides, conflicts } = binding.sources;
    validateCreationSourceUses(submission.sourceUses, submission, guides);
    unique((submission.sourceConflicts ?? []).map(x => x.key));
    for (const conflict of submission.sourceConflicts ?? []) {
      if (!conflict.intakes.every(ref => guides.some(x => hashNarrativeValue(x.ref) === hashNarrativeValue(ref))) ||
        !conflict.intakes.some(ref => guides.some(x => hashNarrativeValue(x.ref) === hashNarrativeValue(ref) && guideHasRequirements(x)))) fail('MATERIAL_AUTHORITY','Hard source conflicts need sealed user-requirement evidence.');
    }
    if (submission.stage === 'review') {
      if (!guides.every(guide => submission.sourceUses!.some(use => hashNarrativeValue(use.intake) === hashNarrativeValue(guide.ref)))) fail('MATERIAL_COVERAGE','Review must account for every organized source group.');
      if (submission.content.status === 'ready' && (conflicts.some(x => !x.resolution) || submission.sourceConflicts?.length)) fail('MATERIAL_CONFLICT_UNRESOLVED', 'Resolve registered hard material conflicts before approving the design.');
    }
  }
  if (submission.stage === 'review') {
    bounded(submission.content, CREATION_LIMITS.review);
    validateReview(submission.content, binding.materials);
  } else validateContent(submission.stage, submission.content, binding.materials);
  return structuredClone(submission);
}

function collectStageConflicts(binding: CreationDesignStageBinding, submission: CreationSubmission): MaterialConstraintConflict[] {
  const result=structuredClone(binding.sources?.conflicts ?? []);
  for(const item of submission.sourceConflicts ?? []) {
    const conflict={id:hashNarrativeValue({inputHash:binding.inputHash,cycle:binding.cycle,stage:binding.stage,key:item.key}),intake:item.intakes[0]!,description:item.description};
    const existing=result.find(x=>x.id===conflict.id);
    if(existing && (existing.description!==conflict.description || hashNarrativeValue(existing.intake)!==hashNarrativeValue(conflict.intake))) fail('MATERIAL_CONFLICT_CHANGED','A registered conflict cannot be reinterpreted with the same identity.');
    if(!existing) result.push(conflict);
  }
  intakeBounded(result,24000); return result;
}
export function creationStageSubmissionConflicts(binding: CreationDesignStageBinding, value: CreationSubmission): MaterialConstraintConflict[] {
  return collectStageConflicts(binding, validateCreationStageSubmission(value, binding));
}
export function creationSubmissionConflicts(context: CreationContext, submission: CreationSubmission): MaterialConstraintConflict[] {
  // Initial creation already validates the context and submission before this
  // deterministic accumulator; do not revalidate every prefix during replay.
  return collectStageConflicts(stageBinding(context), submission);
}
export function validateCreationSubmission(value: unknown, context: CreationContext, extras?: { extensions: unknown }): CreationSubmission {
  return prepareCreationSubmission(value, context, extras).submission;
}

/** Replay can use the very material whose successor and projections were
 * checked here. Never accept a caller-supplied material or a skip-validation flag. */
export function prepareCreationSubmission(value: unknown, context: CreationContext, extras?: { extensions: unknown }) {
  validateCreationContext(context);
  const binding = stageBinding(context), submission = validateCreationStageSubmission(value, binding);
  let successor = context;
  if (context.creation.input) {
    successor={...context,creation:{...context.creation,conflicts:creationSubmissionConflicts(context,submission)}};
  }
  if (submission.stage === 'review') {
    const retry = submission.content.status === 'unavailable';
    const revise = submission.content.status === 'revise' && context.creation.cycle < 3;
    if (retry || revise) {
      const cycle = context.creation.cycle + (revise ? 1 : 0);
      const next: CreationContext = { ...successor, creation: { ...successor.creation, stage: revise ? 'direction' : 'review', cycle,
        inputHash: context.creation.inputHash, materials: revise ? [] : context.creation.materials,
        ...(cycle > 1 ? { previousReview: submission.content } : {}) } };
      bounded({ operation: 'design', context: next, ...extras }, CREATION_LIMITS.context);
    }
    return { submission, material: null };
  } else {
    // Validate the next read before accepting this material. Stage-local limits
    // alone can otherwise persist a review packet that neither runtime can read.
    const material = uncheckedMaterial(submission, binding);
    const next: CreationContext = { ...successor, creation: { ...successor.creation,
      stage: CREATION_STAGES[CREATION_STAGES.indexOf(submission.stage) + 1]!,
      materials: [...context.creation.materials, material] } };
    bounded({ operation: 'design', context: next, ...extras }, CREATION_LIMITS.context);
    // All retained stages must leave a usable author/writer guide for later work.
    // Reject within submit_design so the current stage can be shortened and retried.
    creationRunProjections(next.creation.materials, context.creation.inputHash);
    return { submission, material };
  }
}
/** Only called after schema/content validation; separated to avoid recursive validation. */
function uncheckedMaterial(submission: Exclude<CreationSubmission, { stage: 'review' }>, binding: CreationDesignStageBinding): CreationMaterial {
  const body = { stage: submission.stage, inputHash: binding.inputHash,
    basedOn: dependencies(submission.stage, binding.materials), content: submission.content,
    ...(submission.sourceUses ? { sourceUses: submission.sourceUses } : {}), ...(submission.sourceConflicts ? {sourceConflicts:submission.sourceConflicts} : {}) };
  return { ...structuredClone(body), hash: hashNarrativeValue(body) } as CreationMaterial;
}
/** Construct a stage material without pretending an independent update occurs
 * at chapter 1 / canon 0. This does not pre-admit its successor or adopt it. */
export function createCreationStageMaterial(value: CreationSubmission, binding: CreationDesignStageBinding): CreationMaterial {
  const submission = validateCreationStageSubmission(value, binding);
  if (submission.stage === 'review') fail('CREATION_STAGE_MISMATCH');
  return uncheckedMaterial(submission, binding);
}
/** Hashes and upstream refs are supplied by the host, never trusted from model arguments. */
export function createCreationMaterial(value: CreationSubmission, context: CreationContext): CreationMaterial {
  const { material } = prepareCreationSubmission(value, context);
  if (!material) fail('CREATION_STAGE_MISMATCH');
  return material;
}
/** A structural allowlist. Semantic secrecy inside an instruction still requires creative review. */
export function writerProjection(value: CreationMaterial[], inputHash: string): CreationWriterProjection {
  return projectWriter(validateCreationMaterials(value, inputHash), inputHash);
}
function projectWriter(materials: CreationMaterial[], inputHash: string): CreationWriterProjection {
  const direction = materials[0];
  if (!direction || direction.stage !== 'direction') fail('CREATION_STAGE_MISMATCH');
  const result: CreationWriterProjection = { version: 'creation-writer-v1', inputHash, materials: [creationMaterialRef(direction)],
    writerGuidance: structuredClone(direction.content.writerGuidance) };
  bounded(result, CREATION_LIMITS.writer);
  return result;
}
export function createAuthorProjection(value: CreationMaterial[], inputHash: string): CreationAuthorProjection {
  return projectAuthor(validateCreationMaterials(value, inputHash), inputHash);
}
function projectAuthor(materials: CreationMaterial[], inputHash: string): CreationAuthorProjection {
  const guide: CreationAuthorProjection['guide'] = {};
  for (const material of materials) {
    if (material.stage === 'direction') {
      const { alternatives, selectedKey, selectionReason, length, unresolved } = material.content;
      guide.direction = { selected: alternatives.find(item => item.key === selectedKey)!, selectionReason, length, unresolved };
    } else if (material.stage === 'foundation') {
      const { samples: _samples, ...foundation } = material.content;
      guide.foundation = foundation;
    } else guide.architecture = material.content;
  }
  return { version: 'creation-author-v1', inputHash, refs: materials.map(creationMaterialRef), guide };
}

/** Trials and unselected alternatives remain in history, outside every chapter packet. */
export function creationRunProjections(materials: CreationMaterial[], inputHash: string): { writing: CreationWriterProjection; author: CreationAuthorProjection } {
  const snapshot = validateCreationMaterials(materials, inputHash);
  const result = { writing: projectWriter(snapshot, inputHash), author: projectAuthor(snapshot, inputHash) };
  bounded(result, CREATION_LIMITS.runtime);
  return result;
}
