import { array, hash, hashText, id, invalid, keys, record } from '../core/validation.js';
import { validateMaterialRef } from '../materials/domain.js';
import { MATERIAL_LIMITS, type MaterialVersionRef } from '../materials/types.js';
import type { CreationMaterialChange, CreationMaterialChangeBasis, CreationMaterialChangeSet } from './material-change-types.js';

const INVALID = 'INVALID_CREATION_MATERIAL_CHANGE';
const BASIS_CHANGED = 'CREATION_MATERIAL_CHANGE_BASIS_CHANGED';
const SOURCE_CHANGED = 'CREATION_MATERIAL_CHANGE_SOURCE_CHANGED';

function basis(value: unknown): CreationMaterialChangeBasis {
  record(value, INVALID, 'Material change basis');
  keys(value, ['projectId', 'designHash', 'inputHash', 'canonHash', 'manuscriptHash', 'planHash'], [], INVALID, 'Material change basis');
  id(value.projectId, INVALID, 'Project ID');
  if (value.projectId.length > 120) invalid(INVALID, 'Project ID is too long');
  hash(value.designHash, INVALID, 'Effective design hash');
  hash(value.inputHash, INVALID, 'Effective design input hash');
  hash(value.canonHash, INVALID, 'Canon hash');
  hash(value.manuscriptHash, INVALID, 'Manuscript hash');
  if (value.planHash !== null) hash(value.planHash, INVALID, 'Plan hash');
  return { projectId: value.projectId, designHash: value.designHash, inputHash: value.inputHash,
    canonHash: value.canonHash, manuscriptHash: value.manuscriptHash, planHash: value.planHash };
}

function source(value: unknown): MaterialVersionRef {
  record(value, INVALID, 'Material reference');
  validateMaterialRef(value);
  return { materialId: value.materialId, version: value.version, hash: value.hash };
}

function sources(value: unknown): MaterialVersionRef[] {
  array(value, INVALID, 'Material sources');
  if (value.length > MATERIAL_LIMITS.projectFiles) invalid(INVALID, 'Too many material sources');
  const seen = new Set<string>();
  return value.map(item => {
    const ref = source(item);
    if (seen.has(ref.materialId)) invalid(INVALID, 'A logical material can occur only once');
    seen.add(ref.materialId);
    return ref;
  });
}

function change(value: unknown): CreationMaterialChange {
  record(value, INVALID, 'Material change');
  if (value.kind === 'add') {
    keys(value, ['kind', 'source'], [], INVALID, 'Material addition');
    return { kind: 'add', source: source(value.source) };
  }
  if (value.kind === 'replace') {
    keys(value, ['kind', 'expected', 'source'], [], INVALID, 'Material replacement');
    const expected = source(value.expected), next = source(value.source);
    // Explicitly returning to an existing historical version is a new proposal,
    // never a mutation of that history. Equal version with another hash cannot
    // identify a different valid immutable version.
    if (expected.materialId !== next.materialId || next.version === expected.version)
      invalid(INVALID, 'A replacement must use another exact version of the same logical material');
    return { kind: 'replace', expected, source: next };
  }
  if (value.kind === 'withdraw') {
    keys(value, ['kind', 'expected'], [], INVALID, 'Material withdrawal');
    return { kind: 'withdraw', expected: source(value.expected) };
  }
  invalid(INVALID, 'Unknown material change kind');
}

function equalSource(a: MaterialVersionRef, b: MaterialVersionRef): boolean {
  return a.materialId === b.materialId && a.version === b.version && a.hash === b.hash;
}

/** Ordered commitment: source order is meaningful, logical identity is not a
 * content hash. Equal bytes from different materials remain separate sources. */
export function hashCreationMaterialSources(value: readonly MaterialVersionRef[]): string {
  return hashText(JSON.stringify({ version: 'creation-material-sources-v1', sources: sources(value) }));
}

/** Derive a proposal exclusively from explicit changes to the frozen effective
 * set. selected/hidden/latest heads never participate. New refs must already
 * have been reopened by the host; a syntactically valid hash is not proof that
 * the referenced material exists in this project. */
export function compileCreationMaterialChangeSet(
  inputBasis: CreationMaterialChangeBasis,
  previousSources: readonly MaterialVersionRef[],
  inputChanges: readonly CreationMaterialChange[],
): CreationMaterialChangeSet {
  const frozenBasis = basis(inputBasis), previous = sources(previousSources);
  array(inputChanges, INVALID, 'Material changes');
  if (inputChanges.length === 0 || inputChanges.length > MATERIAL_LIMITS.projectFiles)
    invalid(INVALID, 'A material change set needs a bounded, nonempty change list');
  const changes = inputChanges.map(change), original = new Map(previous.map(ref => [ref.materialId, ref]));
  const touched = new Set<string>(), replacements = new Map<string, MaterialVersionRef>(), withdrawn = new Set<string>();
  const additions: MaterialVersionRef[] = [];
  for (const item of changes) {
    const materialId = item.kind === 'add' ? item.source.materialId : item.expected.materialId;
    if (touched.has(materialId)) invalid(INVALID, 'A logical material can be changed only once');
    touched.add(materialId);
    const old = original.get(materialId);
    if (item.kind === 'add') {
      if (old) invalid(SOURCE_CHANGED, 'An addition cannot replace an effective material');
      additions.push(item.source);
    } else {
      if (!old || !equalSource(old, item.expected)) invalid(SOURCE_CHANGED, 'The expected effective material has changed');
      if (item.kind === 'withdraw') withdrawn.add(materialId);
      else replacements.set(materialId, item.source);
    }
  }
  const next = previous.filter(ref => !withdrawn.has(ref.materialId)).map(ref => replacements.get(ref.materialId) ?? ref).concat(additions);
  if (next.length > MATERIAL_LIMITS.projectFiles) invalid(INVALID, 'Too many effective material sources');
  const body = { version: 'creation-material-change-v1' as const, basis: frozenBasis, previousSources: previous, changes, sources: next };
  return { ...structuredClone(body), hash: hashText(JSON.stringify(body)) };
}

/** Reopen against a trusted current/historical basis, then replay every change.
 * Re-signing a proposal for another project or baseline does not authorize it. */
export function validateCreationMaterialChangeSet(
  value: unknown,
  expectedBasis: CreationMaterialChangeBasis,
  expectedPreviousSources: readonly MaterialVersionRef[],
): asserts value is CreationMaterialChangeSet {
  record(value, INVALID, 'Material change set');
  keys(value, ['version', 'basis', 'previousSources', 'changes', 'sources', 'hash'], [], INVALID, 'Material change set');
  if (value.version !== 'creation-material-change-v1') invalid(INVALID, 'Unknown material change set version');
  hash(value.hash, INVALID, 'Material change set hash');
  const actualBasis = basis(value.basis), expected = basis(expectedBasis);
  if (JSON.stringify(actualBasis) !== JSON.stringify(expected)) invalid(BASIS_CHANGED, 'The material change basis does not match');
  const previous = sources(value.previousSources), expectedPrevious = sources(expectedPreviousSources);
  if (hashCreationMaterialSources(previous) !== hashCreationMaterialSources(expectedPrevious))
    invalid(SOURCE_CHANGED, 'The effective source set does not match');
  array(value.changes, INVALID, 'Material changes');
  const compiled = compileCreationMaterialChangeSet(actualBasis, previous, value.changes.map(change));
  const actualSources = sources(value.sources);
  if (hashCreationMaterialSources(actualSources) !== hashCreationMaterialSources(compiled.sources) || value.hash !== compiled.hash)
    invalid(INVALID, 'Material change sources or commitment do not match the explicit changes');
}
