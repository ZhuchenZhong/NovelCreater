import { hash, integer, invalid, keys, record, string } from '../core/validation.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { creationRunProjections, hashCreationInput, validateCreationMaterials, validateCreationStageSubmission } from './domain.js';
import { isUpdatedCreationDesignRef, validateCreationDesignRef } from './design-ref.js';
import { hashCreationMaterialSources, validateCreationMaterialChangeSet } from './material-change-domain.js';
import type { CreationMaterialChangeBasis, CreationMaterialChangeSet } from './material-change-types.js';
import type { CreationMaterialUpdateCandidate, CreationMaterialUpdateInput, CreationMaterialUpdateScope } from './material-update-types.js';
import type { ApprovedCreationDesign, CreationDesignRef, CreationInputSnapshot, CreationMaterial, MaterialConstraintConflict, MaterialIntakeGuide } from './types.js';

const INVALID = 'INVALID_CREATION_MATERIAL_UPDATE';
const CHANGED = 'CREATION_MATERIAL_UPDATE_INPUT_CHANGED';
type UpdateSources = { guides: MaterialIntakeGuide[]; conflicts: MaterialConstraintConflict[] } | null;

function parentRef(value: unknown): CreationDesignRef {
  validateCreationDesignRef(value, INVALID);
  return structuredClone(value);
}

function updateScope(value: unknown): CreationMaterialUpdateScope {
  record(value, INVALID, 'Material update scope');
  if (value.kind === 'future-only') {
    keys(value, ['kind'], [], INVALID, 'Future material update');
    return { kind: value.kind };
  }
  if (value.kind === 'rewrite-from') {
    keys(value, ['kind', 'chapter'], [], INVALID, 'Prose material update');
    integer(value.chapter, 1, INVALID, 'First permitted revision chapter');
    return { kind: value.kind, chapter: value.chapter };
  }
  invalid(INVALID, 'Unknown material update scope');
}

/** No source resolver is hidden here. effectiveInput is built from exact
 * versions by the host, including document coverage and prepared image facts. */
export function compileCreationMaterialUpdateInput(
  parent: ApprovedCreationDesign,
  expectedBasis: CreationMaterialChangeBasis,
  changeSet: CreationMaterialChangeSet,
  effectiveInput: CreationInputSnapshot,
  intent: string,
  scope: CreationMaterialUpdateScope,
): CreationMaterialUpdateInput {
  const ref = parentRef(parent.ref);
  // Updated design materials bind the complete update root. The effective
  // source input still validates, but is intentionally a different commitment.
  const sourceInputHash = hashCreationInput(parent.input);
  if ((!isUpdatedCreationDesignRef(ref) && sourceInputHash !== ref.inputHash) || parent.input.project.id !== changeSet.basis.projectId
    || ref.hash !== changeSet.basis.designHash || ref.inputHash !== changeSet.basis.inputHash)
    invalid(CHANGED, 'The change set does not name the reopened parent design');
  validateCreationMaterials(parent.materials, ref.inputHash);
  if (parent.review.status !== 'ready') invalid(INVALID, 'The parent design has not passed its review');
  validateCreationMaterialChangeSet(changeSet, expectedBasis, parent.input.sources.map(item => item.source));
  hashCreationInput(effectiveInput);
  if (hashNarrativeValue(effectiveInput.project) !== hashNarrativeValue(parent.input.project)
    || hashCreationMaterialSources(effectiveInput.sources.map(item => item.source)) !== hashCreationMaterialSources(changeSet.sources))
    invalid(CHANGED, 'Effective input must contain the exact derived source list and project request');
  string(intent, INVALID, 'Material update intent');
  if ([...intent].length > 8000) invalid(INVALID, 'Material update intent is too long');
  const body = { version: 'creation-material-update-input-v1' as const, parent: ref, changeSet: structuredClone(changeSet),
    effectiveInput: structuredClone(effectiveInput), intent, scope: updateScope(scope) };
  return { ...body, inputHash: hashNarrativeValue(body) };
}

/** The trusted expected input is compiled from a fresh task snapshot or from
 * verified historical records, never from fields supplied by the candidate. */
export function validateCreationMaterialUpdateInput(value: unknown, expected: CreationMaterialUpdateInput): asserts value is CreationMaterialUpdateInput {
  record(value, INVALID, 'Material update input');
  keys(value, ['version', 'parent', 'changeSet', 'effectiveInput', 'intent', 'scope', 'inputHash'], [], INVALID, 'Material update input');
  if (value.version !== 'creation-material-update-input-v1') invalid(INVALID, 'Unknown material update input');
  hash(value.inputHash, INVALID, 'Material update input hash');
  const { inputHash, ...body } = value;
  if (inputHash !== hashNarrativeValue(body) || hashNarrativeValue(value) !== hashNarrativeValue(expected))
    invalid(CHANGED, 'Material update input differs from its trusted frozen input');
}

/** Shared creative schema, new input/dependency chain. Source guides are
 * already-proven host inputs; this compiler cannot manufacture their receipts. */
export function compileCreationMaterialUpdateCandidate(
  input: CreationMaterialUpdateInput,
  expectedInput: CreationMaterialUpdateInput,
  cycle: number,
  materials: CreationMaterial[],
  review: unknown,
  sources: UpdateSources,
): CreationMaterialUpdateCandidate {
  validateCreationMaterialUpdateInput(input, expectedInput);
  if (input.effectiveInput.sources.length === 0 ? sources !== null : !sources || sources.guides.length === 0)
    invalid('CREATION_MATERIAL_UPDATE_SOURCES_REQUIRED', 'Design source guides must match the effective material contract');
  const submission = validateCreationStageSubmission(review, { stage: 'review', cycle, inputHash: input.inputHash, materials, sources });
  if (submission.stage !== 'review' || submission.content.status !== 'ready')
    invalid('CREATION_MATERIAL_UPDATE_REVIEW_REQUIRED', 'The new design must pass its own complete review');
  // A legal final design must still yield the bounded public/private guides.
  creationRunProjections(materials, input.inputHash);
  const body = { version: 'creation-material-update-candidate-v1' as const, inputHash: input.inputHash,
    cycle, materials: structuredClone(materials), review: submission };
  return { ...body, hash: hashNarrativeValue(body) };
}

export function validateCreationMaterialUpdateCandidate(
  value: unknown,
  input: CreationMaterialUpdateInput,
  sources: UpdateSources,
): asserts value is CreationMaterialUpdateCandidate {
  record(value, INVALID, 'Material update candidate');
  keys(value, ['version', 'inputHash', 'cycle', 'materials', 'review', 'hash'], [], INVALID, 'Material update candidate');
  if (value.version !== 'creation-material-update-candidate-v1' || value.inputHash !== input.inputHash)
    invalid(CHANGED, 'Candidate uses another material update input');
  integer(value.cycle, 1, INVALID, 'Material update cycle', 3);
  hash(value.hash, INVALID, 'Material update candidate hash');
  const compiled = compileCreationMaterialUpdateCandidate(input, input, value.cycle, value.materials as CreationMaterial[], value.review, sources);
  if (hashNarrativeValue(value) !== hashNarrativeValue(compiled)) invalid(INVALID, 'Material update candidate commitment does not match');
}
