import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/validation.js';
import { MATERIAL_LIMITS } from '../dist/materials/types.js';
import { materialRef, validateMaterialVersion } from '../dist/materials/domain.js';
import { decodeMaterial, materialDigest, materialHash } from '../dist/materials/parser.js';
import { materialQueryResult } from '../dist/materials/query.js';
import { planMaterialReads } from '../dist/materials/read-plan.js';
import { assembleDocument } from '../dist/materials/document-contract.js';
import { documentArtifact, documentMaterialExtraction } from '../dist/materials/document-artifact.js';
import { prepareImageMaterial } from '../dist/materials/image-admission.js';
import { compileCreationMaterialChangeSet, hashCreationMaterialSources, validateCreationMaterialChangeSet } from '../dist/creation/material-change-domain.js';
import { compileCreationMaterialUpdateInput, validateCreationMaterialUpdateInput, compileCreationMaterialUpdateCandidate, validateCreationMaterialUpdateCandidate } from '../dist/creation/material-update-domain.js';
import { createCreationStageMaterial, creationStageSubmissionConflicts, creationInput, hashCreationInput } from '../dist/creation/domain.js';
import { creationInputWithMaterials, creationInputFromMaterialVersions, createIntakeWorkItems } from '../dist/creation/intake.js';
import { compileMaterialUpdateIntakeInput, validateMaterialUpdateIntakeInput, validateMaterialUpdateIntakeSubmission,
  compileMaterialUpdateIntakeResult, validateMaterialUpdateIntakeResultShape, MATERIAL_UPDATE_INTAKE_LIMITS } from '../dist/creation/material-update-intake.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { validateNarrativePlan } from '../dist/narrative/planning.js';
import { isUpdatedCreationDesignRef, validateCreationDesignRef } from '../dist/creation/design-ref.js';
import { validateImageTarget } from '../dist/images/domain.js';
import { project, materials as initialMaterials, direction, foundation, architecture, review } from './helpers/creation-fixtures.mjs';

const digest = value => hashText(value);
const basis = { projectId: 'project-one', designHash: digest('approved design'), inputHash: digest('original input'),
  canonHash: digest('published canon'), manuscriptHash: digest('published chapter texts'), planHash: digest('published plan') };
const ref = (materialId, version = 1) => ({ materialId, version, hash: digest(`${materialId}:${version}`) });
const fail = (fn, code) => assert.throws(fn, error => error?.code === code);

test('explicit material updates reopen exact historical versions without inventing visible or selected flags', t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const owner = store.createProject({ title: '历史原件', genres: ['关系'], brief: '保留明确选中的历史版本。' });
  const request = { filename: '想法.txt', title: '旧构思', sourceNote: '', format: 'txt', encoding: 'utf-8', purpose: 'idea',
    selected: false, hidden: true, rawBase64: Buffer.from('旧版本：𠮷在渡口等候。').toString('base64') };
  const old = store.saveMaterial(owner.id, request);
  const newer = store.saveMaterial(owner.id, { ...request, materialId: old.materialId, expected: materialRef(old),
    title: '新构思', selected: true, hidden: false, rawBase64: Buffer.from('新版本：两人已经离开。').toString('base64') });
  const frozen = store.getMaterialVersion(owner.id, materialRef(old)), projectInput = creationInput(owner).project;
  const input = creationInputFromMaterialVersions(projectInput, [frozen]);
  assert.deepEqual(input.sources[0].source, materialRef(old));
  assert.notEqual(input.sources[0].source.hash, newer.hash);
  assert.equal(frozen.hidden, true); assert.equal(frozen.selected, false);
  assert.deepEqual(store.getMaterialVersion(owner.id, materialRef(old)), frozen);
  fail(() => creationInputWithMaterials(projectInput, [frozen]), 'MATERIAL_NOT_READY');
  fail(() => creationInputFromMaterialVersions({ ...projectInput, id: 'another-project' }, [frozen]), 'MATERIAL_NOT_READY');
});

test('material changes preserve the effective source order and append additions in request order without mutating inputs', () => {
  const previous = [ref('first'), ref('second'), ref('third')];
  const changes = [{ kind: 'add', source: ref('new-b') }, { kind: 'replace', expected: previous[1], source: ref('second', 3) },
    { kind: 'add', source: ref('new-a') }, { kind: 'withdraw', expected: previous[0] }];
  const before = structuredClone({ basis, previous, changes });
  const result = compileCreationMaterialChangeSet(basis, previous, changes);
  assert.deepEqual(result.sources, [ref('second', 3), ref('third'), ref('new-b'), ref('new-a')]);
  assert.deepEqual({ basis, previous, changes }, before);
  validateCreationMaterialChangeSet(result, basis, previous);
  changes[1].source.hash = digest('later caller mutation');
  previous[2].hash = digest('later head mutation');
  assert.deepEqual(result.sources, [ref('second', 3), ref('third'), ref('new-b'), ref('new-a')]);
  assert.notEqual(hashCreationMaterialSources([ref('a'), ref('b')]), hashCreationMaterialSources([ref('b'), ref('a')]));
});

test('material changes use exact old refs, preserve distinct logical materials, and require explicit withdrawal', () => {
  const previous = [ref('original')];
  const sameHash = { materialId: 'another-logical-source', version: 1, hash: previous[0].hash };
  const result = compileCreationMaterialChangeSet(basis, previous, [{ kind: 'add', source: sameHash }]);
  assert.deepEqual(result.sources, [previous[0], sameHash]);
  assert.deepEqual(compileCreationMaterialChangeSet(basis, previous, [{ kind: 'withdraw', expected: previous[0] }]).sources, []);
  // Selecting V1 while V3 is effective is explicit replacement, not a request
  // to rewrite V3 or resolve the mutable library head.
  const restored = compileCreationMaterialChangeSet(basis, [ref('original', 3)],
    [{ kind: 'replace', expected: ref('original', 3), source: ref('original', 1) }]);
  assert.deepEqual(restored.sources, [ref('original', 1)]);
  validateCreationMaterialChangeSet(restored, basis, [ref('original', 3)]);
  for (const kind of ['replace', 'withdraw']) {
    for (const expected of [ref('missing'), ref('original', 2), { ...previous[0], hash: digest('wrong old hash') }]) {
      const changes = [{ kind, expected, ...(kind === 'replace' ? { source: ref(expected.materialId, 3) } : {}) }];
      fail(() => compileCreationMaterialChangeSet(basis, previous, changes), 'CREATION_MATERIAL_CHANGE_SOURCE_CHANGED');
    }
  }
  fail(() => compileCreationMaterialChangeSet(basis, previous, [{ kind: 'add', source: ref('original', 2) }]), 'CREATION_MATERIAL_CHANGE_SOURCE_CHANGED');
});

test('material changes reject no-ops, ambiguous repeated operations, unknown fields, and unbounded source sets', () => {
  const old = ref('a'), previous = [old];
  const invalidChanges = [[], [{ kind: 'replace', expected: old, source: old }],
    [{ kind: 'replace', expected: old, source: ref('b', 2) }],
    [{ kind: 'replace', expected: old, source: { ...old, hash: digest('different hash for same version') } }],
    [{ kind: 'withdraw', expected: old }, { kind: 'add', source: ref('a', 2) }],
    [{ kind: 'add', source: ref('b') }, { kind: 'add', source: ref('b') }],
    [{ kind: 'withdraw', expected: old, hidden: true }]];
  for (const changes of invalidChanges) fail(() => compileCreationMaterialChangeSet(basis, previous, changes), 'INVALID_CREATION_MATERIAL_CHANGE');
  fail(() => compileCreationMaterialChangeSet(basis, [old, ref('a', 2)], [{ kind: 'add', source: ref('b') }]), 'INVALID_CREATION_MATERIAL_CHANGE');
  const full = Array.from({ length: MATERIAL_LIMITS.projectFiles }, (_, index) => ref(`source-${index}`));
  fail(() => compileCreationMaterialChangeSet(basis, full, [{ kind: 'add', source: ref('overflow') }]), 'INVALID_CREATION_MATERIAL_CHANGE');
  assert.equal(compileCreationMaterialChangeSet(basis, full, [{ kind: 'withdraw', expected: full[0] }, { kind: 'add', source: ref('replacement-logical-source') }]).sources.length, MATERIAL_LIMITS.projectFiles);
  for (const bad of [{ ...old, hash: 'invalid' }, { ...old, selected: true }, { ...old, hidden: false }])
    fail(() => compileCreationMaterialChangeSet(basis, [], [{ kind: 'add', source: bad }]), 'INVALID_MATERIAL');
});

test('a re-signed change set cannot cross a trusted project, design, canon, plan, or effective source binding', () => {
  const previous = [ref('a'), ref('b')], changes = [{ kind: 'replace', expected: previous[0], source: ref('a', 2) }];
  const result = compileCreationMaterialChangeSet(basis, previous, changes);
  for (const field of ['projectId', 'designHash', 'inputHash', 'canonHash', 'manuscriptHash', 'planHash']) {
    const changed = { ...basis, [field]: field === 'projectId' ? 'project-two' : digest(`other ${field}`) };
    const signed = compileCreationMaterialChangeSet(changed, previous, changes);
    fail(() => validateCreationMaterialChangeSet(signed, basis, previous), 'CREATION_MATERIAL_CHANGE_BASIS_CHANGED');
  }
  fail(() => validateCreationMaterialChangeSet(result, { ...basis, planHash: null }, previous), 'CREATION_MATERIAL_CHANGE_BASIS_CHANGED');
  fail(() => validateCreationMaterialChangeSet(result, basis, [previous[1], previous[0]]), 'CREATION_MATERIAL_CHANGE_SOURCE_CHANGED');
  for (const mutate of [v => { v.hash = digest('wrong commitment'); }, v => { v.sources[0].hash = digest('wrong derived hash'); },
    v => { v.sources.reverse(); }, v => { v.selected = true; }, v => { v.basis.latest = true; }]) {
    const altered = structuredClone(result); mutate(altered);
    fail(() => validateCreationMaterialChangeSet(altered, basis, previous), 'INVALID_CREATION_MATERIAL_CHANGE');
  }
  const reordered = Object.fromEntries(Object.entries(result).reverse());
  reordered.basis = Object.fromEntries(Object.entries(result.basis).reverse());
  validateCreationMaterialChangeSet(reordered, basis, previous);
});

function updateFixture() {
  const input = creationInput(project), materials = initialMaterials();
  const parent = { ref: { revision: 8, hash: digest('verified parent state'), inputHash: hashCreationInput(input) },
    input, materials, review: review(materials).content };
  const current = { ...basis, projectId: project.id, designHash: parent.ref.hash, inputHash: parent.ref.inputHash };
  const source = ref('new-source'), changeSet = compileCreationMaterialChangeSet(current, [], [{ kind: 'add', source }]);
  const effectiveInput = { version: 'creation-input-v2', project: input.project,
    sources: [{ source, purpose: 'idea', textHash: digest('new source text'), codePoints: 100 }] };
  const updated = compileCreationMaterialUpdateInput(parent, current, changeSet, effectiveInput, '让两人的关系变化更缓慢。', { kind: 'future-only' });
  const guide = { ref: { workItemId: digest('verified page work'), hash: digest('verified intake result') }, purposes: ['idea'],
    summary: '允许更缓慢的关系变化。', disposition: 'use', reason: '来自固定材料的测试输入。', facts: [{ key: 'pace', text: '关系变化可缓慢。', authority: 'suggestion' }] };
  return { parent, current, changeSet, effectiveInput, updated, sources: { guides: [guide], conflicts: [] } };
}

function updatedMaterials(inputHash, sources) {
  const result = [], paths = ['/content/selectionReason', '/content/characters/0/desire', '/content/book/throughline'];
  for (const [index, submission] of [direction(), foundation(), architecture()].entries()) {
    if (sources) submission.sourceUses = [{ intake: sources.guides[0].ref, path: paths[index], rationale: '在具体设计处采用已核对的材料。' }];
    result.push(createCreationStageMaterial(submission, { stage: submission.stage, cycle: 1, inputHash, materials: result, sources }));
  }
  return result;
}

test('updated design has its own frozen input and dependency chain without weakening initial creation or trusting a re-signed baseline', () => {
  const f = updateFixture(), { updated, sources } = f;
  validateCreationMaterialUpdateInput(updated, structuredClone(updated));
  const records = updatedMaterials(updated.inputHash, sources), check = review(records);
  check.sourceUses = [{ intake: sources.guides[0].ref, path: '/content/summary', rationale: '复核该来源在新设计中的采用。' }];
  const candidate = compileCreationMaterialUpdateCandidate(updated, updated, 1, records, check, sources);
  validateCreationMaterialUpdateCandidate(candidate, updated, sources);
  assert.notEqual(updated.inputHash, hashCreationInput(f.effectiveInput));
  assert.ok(records.every(item => item.inputHash === updated.inputHash));
  assert.deepEqual(records.map(item => item.basedOn.length), [0, 1, 2]);
  assert.deepEqual(updatedMaterials(f.parent.ref.inputHash, null), f.parent.materials, 'legacy material hashes and dependency bodies stay identical');
  fail(() => compileCreationMaterialUpdateCandidate(updated, updated, 1, f.parent.materials, check, sources), 'CREATION_MATERIAL_CHANGED');
  const otherBasis = { ...f.current, manuscriptHash: digest('new official manuscript') };
  const resigned = compileCreationMaterialChangeSet(otherBasis, [], f.changeSet.changes);
  fail(() => compileCreationMaterialUpdateInput(f.parent, f.current, resigned, f.effectiveInput, updated.intent, updated.scope), 'CREATION_MATERIAL_CHANGE_BASIS_CHANGED');
  const changedInput = { ...updated, intent: '另一种意图' }, { inputHash: _, ...body } = changedInput;
  changedInput.inputHash = hashNarrativeValue(body);
  fail(() => validateCreationMaterialUpdateInput(changedInput, updated), 'CREATION_MATERIAL_UPDATE_INPUT_CHANGED');
  fail(() => compileCreationMaterialUpdateInput(f.parent, f.current, f.changeSet, { ...f.effectiveInput, sources: [] }, updated.intent, updated.scope), 'INVALID_CREATION_INPUT');
  fail(() => compileCreationMaterialUpdateCandidate(updated, updated, 1, records, check, null), 'CREATION_MATERIAL_UPDATE_SOURCES_REQUIRED');
  const unresolved = { ...sources, conflicts: [{ id: digest('hard conflict'), intake: sources.guides[0].ref, description: '两项作者要求不能同时成立。' }] };
  fail(() => compileCreationMaterialUpdateCandidate(updated, updated, 1, records, check, unresolved), 'MATERIAL_CONFLICT_UNRESOLVED');
  const historicalReview = structuredClone(check); historicalReview.content.materials = f.parent.review.materials;
  fail(() => compileCreationMaterialUpdateCandidate(updated, updated, 1, records, historicalReview, sources), 'CREATION_MATERIAL_CHANGED');

  const requirementSources = structuredClone(sources);
  const requirementInput = compileCreationMaterialUpdateInput(f.parent, f.current, f.changeSet,
    { ...f.effectiveInput, sources: f.effectiveInput.sources.map(item => ({ ...item, purpose: 'requirement' })) }, updated.intent, updated.scope);
  requirementSources.guides[0].purposes = ['requirement'];
  requirementSources.guides[0].facts[0].authority = 'requirement';
  const conflictDirection = direction();
  conflictDirection.sourceUses = [{ intake: requirementSources.guides[0].ref, path: '/content/selectionReason', rationale: '保留互相冲突的作者要求。' }];
  conflictDirection.sourceConflicts = [{ key: 'incompatible', description: '同一人物必须同时在两处。', intakes: [requirementSources.guides[0].ref] }];
  const binding = { stage: 'direction', cycle: 1, inputHash: requirementInput.inputHash, materials: [], sources: requirementSources };
  const first = createCreationStageMaterial(conflictDirection, binding);
  requirementSources.conflicts = creationStageSubmissionConflicts(binding, conflictDirection);
  const withConflict = [first];
  for (const [submission, path] of [[foundation(), '/content/characters/0/desire'], [architecture(), '/content/book/throughline']]) {
    submission.sourceUses = [{ intake: requirementSources.guides[0].ref, path, rationale: '保留冲突来源。' }];
    withConflict.push(createCreationStageMaterial(submission, { ...binding, stage: submission.stage, materials: withConflict, sources: requirementSources }));
  }
  const resolvedReview = review(withConflict); resolvedReview.sourceUses = check.sourceUses;
  fail(() => compileCreationMaterialUpdateCandidate(requirementInput, requirementInput, 1, withConflict, resolvedReview, { ...requirementSources, conflicts: [] }), 'MATERIAL_CONFLICT_CHANGED');
  fail(() => compileCreationMaterialUpdateCandidate(requirementInput, requirementInput, 1, withConflict, resolvedReview, requirementSources), 'MATERIAL_CONFLICT_UNRESOLVED');
  requirementSources.conflicts[0].resolution = { decision: '保留第一处位置要求。', reason: '这里模拟宿主核实过的作者决定。' };
  assert.equal(compileCreationMaterialUpdateCandidate(requirementInput, requirementInput, 1, withConflict, resolvedReview, requirementSources).review.content.status, 'ready');
});

test('explicit withdrawal of every material permits a new material-free candidate without reusing old source evidence', () => {
  const f = updateFixture(), inputHash = hashCreationInput(f.effectiveInput), oldMaterials = updatedMaterials(inputHash, f.sources);
  const parent = { ref: { revision: 12, hash: digest('verified material-backed parent'), inputHash },
    input: f.effectiveInput, materials: oldMaterials, review: review(oldMaterials).content };
  const current = { ...f.current, inputHash, designHash: parent.ref.hash };
  const changes = compileCreationMaterialChangeSet(current, [f.effectiveInput.sources[0].source], [{ kind: 'withdraw', expected: f.effectiveInput.sources[0].source }]);
  const input = compileCreationMaterialUpdateInput(parent, current, changes, creationInput(project), '撤回原参考，重新判断后续写法。', { kind: 'rewrite-from', chapter: 2 });
  const records = updatedMaterials(input.inputHash, null), check = review(records);
  const candidate = compileCreationMaterialUpdateCandidate(input, input, 1, records, check, null);
  validateCreationMaterialUpdateCandidate(candidate, input, null);
  fail(() => compileCreationMaterialUpdateCandidate(input, input, 1, records, check, f.sources), 'CREATION_MATERIAL_UPDATE_SOURCES_REQUIRED');
  const wrong = structuredClone(candidate); wrong.review.content.materials[0].hash = digest('other reviewed direction');
  const { hash: _, ...body } = wrong; wrong.hash = hashNarrativeValue(body);
  fail(() => validateCreationMaterialUpdateCandidate(wrong, input, null), 'CREATION_MATERIAL_CHANGED');
  assert.equal(Object.hasOwn(candidate, 'activated'), false);
});

// These fixtures compile content only. They do not mint a request, delivery,
// read receipt or adoption; those authorities belong to the task's host layer.
function fixedTextSource(materialId, text, purpose = 'idea', documentParts) {
  const raw = Buffer.from(documentParts ? 'fixed-intake-artifact-fixture' : text);
  // Same exact synthetic parser-artifact contract as material-read-plan.test;
  // raw DOCX decoding is outside this domain regression.
  const extracted = documentParts ? assembleDocument('docx', raw, documentParts, [{ code: 'images-not-read', count: 1 }]) : decodeMaterial(raw, 'utf-8');
  const artifact = documentParts ? documentArtifact(extracted) : undefined;
  const body = { materialId, version: 1, projectId: project.id, previous: null, filename: documentParts ? '原件.docx' : '材料.txt',
    title: '精确来源', sourceNote: '', format: documentParts ? 'docx' : 'txt', encoding: documentParts ? 'binary' : 'utf-8',
    purpose, selected: true, hidden: false, rawHash: materialHash(raw), rawBytes: raw.length,
    extraction: artifact ? documentMaterialExtraction(artifact) : extracted.extraction, createdAt: 1000,
    ...(artifact ? { acceptedTextOnly: { artifactHash: artifact.hash } } : {}) };
  const version = { ...body, hash: materialDigest(body) }; validateMaterialVersion(version);
  return { version, text: extracted.text, artifact };
}
function fixedUpdate(fixtures, owner = project) {
  const input = creationInput(owner), inputHash = hashCreationInput(input), materials = updatedMaterials(inputHash, null);
  const parent = { ref: { revision: 8, hash: digest('fixed-intake-parent'), inputHash }, input, materials, review: review(materials).content };
  const current = { ...basis, projectId: owner.id, designHash: parent.ref.hash, inputHash };
  const changes = compileCreationMaterialChangeSet(current, [], fixtures.map(f => ({ kind: 'add', source: materialRef(f.version) })));
  const effectiveInput = creationInputWithMaterials(input.project, fixtures.map(f => f.version), version => {
    const f = fixtures.find(f => f.version.hash === version.hash);
    return planMaterialReads(version, f.text, f.artifact);
  });
  const update = compileCreationMaterialUpdateInput(parent, current, changes, effectiveInput, '完整整理本次确切版本，保留要求和不确定性。', { kind: 'future-only' });
  return { update, items: createIntakeWorkItems(effectiveInput), segments(item) {
    if (item.kind === 'image') return [];
    return item.spans.flatMap(span => (span.plannedReads ?? [{ start: span.start, end: span.end }]).map(window => {
      const f = fixtures.find(f => f.version.hash === span.source.hash);
      const result = materialQueryResult([f.version], () => f.text, '',
        { kind: 'text', source: span.source, offset: window.start, limit: window.end - window.start }, () => f.artifact);
      assert.equal(result.end, window.end);
      const { kind, total, nextOffset, ...segment } = result;
      return segment;
    }));
  } };
}
function fixedTextSubmission(input) {
  return { version: 'material-update-intake-submission-v1', scopeId: input.scopeId, disposition: 'use', summary: '保留本组全部来源。', reason: '按固定原件整理。',
    facts: [], conflicts: [], sourceUses: input.scope.segments.map(segment => {
      const points = [...segment.text], offset = points.findIndex(point => /\S/u.test(point)), quote = points.slice(offset, offset + 4).join('');
      assert.ok(offset >= 0);
      return { scopeId: input.scopeId, source: segment.source, textHash: segment.textHash,
        start: segment.start + offset, end: segment.start + offset + [...quote].length, quote, path: '/summary' };
    }) };
}

test('fixed update intake keeps 100 short sources grouped and permits global ordinal gaps without skipping the prior prefix', () => {
  const fixtures = Array.from({ length: 100 }, (_, index) => fixedTextSource(`short-${index}`, `来源${index}：甲𠮷乙，尾标记${index}。`));
  const f = fixedUpdate(fixtures), previous = [], inputs = [];
  assert.equal(f.items.length, 7);
  for (const [index, item] of f.items.entries()) {
    const input = compileMaterialUpdateIntakeInput(f.update, 'independent-update', 11 + index * 3, item.id, f.segments(item), previous, []);
    inputs.push(input); validateMaterialUpdateIntakeInput(input, f.update);
    assert.equal(input.scope.ordinal, 11 + index * 3);
    assert.equal(input.scope.previous.length, index);
    assert.ok([...JSON.stringify(input)].length <= MATERIAL_UPDATE_INTAKE_LIMITS.inputCodePoints);
    assert.ok(Buffer.byteLength(JSON.stringify(input)) <= MATERIAL_UPDATE_INTAKE_LIMITS.inputBytes);
    previous.push(compileMaterialUpdateIntakeResult(input, fixedTextSubmission(input), f.update).guide);
  }
  assert.equal(inputs.flatMap(input => input.scope.segments).length, 100);
  assert.equal(inputs.at(-1).scope.segments.at(-1).text, fixtures.at(-1).text);
  fail(() => compileMaterialUpdateIntakeInput(f.update, 'independent-update', 99, f.items[2].id, f.segments(f.items[2]), previous.slice(0, 1), []), 'MATERIAL_UPDATE_INTAKE_CHANGED');
  fail(() => compileMaterialUpdateIntakeInput(f.update, 'independent-update', 99, f.items[2].id, f.segments(f.items[2]), previous.slice(0, 2).reverse(), []), 'MATERIAL_UPDATE_INTAKE_CHANGED');
  const original = inputs[0], wrongInput = structuredClone(original); wrongInput.scope.workItem.spans.pop();
  fail(() => validateMaterialUpdateIntakeSubmission(fixedTextSubmission(original), wrongInput, f.update), 'MATERIAL_UPDATE_INTAKE_CHANGED');
  const alteredRoot = structuredClone(f.update); alteredRoot.intent = '另一项请求';
  const { inputHash: _, ...rootBody } = alteredRoot; alteredRoot.inputHash = hashNarrativeValue(rootBody);
  fail(() => validateMaterialUpdateIntakeInput(original, alteredRoot), 'MATERIAL_UPDATE_INTAKE_CHANGED');
  const bad = fixedTextSubmission(original); bad.facts.push({ key: 'hard', text: '不准改变。', authority: 'requirement' });
  bad.sourceUses.push({ ...bad.sourceUses[0], path: '/facts/0/text' });
  fail(() => validateMaterialUpdateIntakeSubmission(bad, original, f.update), 'MATERIAL_AUTHORITY');
  bad.facts[0].authority = 'suggestion'; bad.sourceUses[0].readId = 'not-a-real-job-read';
  fail(() => validateMaterialUpdateIntakeSubmission(bad, original, f.update), 'INVALID_MATERIAL_UPDATE_INTAKE');
});

test('fixed update intake carries every real document window and Unicode tail while preserving hard conflict references', () => {
  const parts = Array.from({ length: 1200 }, (_, index) => ({ text: index === 1199 ? '末页𠮷尾标记。' : '甲𠮷' }));
  const fixture = fixedTextSource('document-source', '', 'requirement', parts), f = fixedUpdate([fixture]);
  assert.ok(f.items.length > 1);
  const previous = [], conflicts = [], actual = [];
  for (const [index, item] of f.items.entries()) {
    const segments = f.segments(item), input = compileMaterialUpdateIntakeInput(f.update, 'document-update', index * 2 + 7, item.id, segments, previous, conflicts);
    const submission = fixedTextSubmission(input);
    if (index === 0) {
      fail(() => compileMaterialUpdateIntakeInput(f.update, 'document-update', 7, item.id, segments.slice(0, -1), [], []), 'MATERIAL_COVERAGE');
      const changed = structuredClone(segments); changed[0].document.artifactHash = digest('other extraction');
      fail(() => compileMaterialUpdateIntakeInput(f.update, 'document-update', 7, item.id, changed, [], []), 'MATERIAL_UPDATE_INTAKE_CHANGED');
      const bad = structuredClone(submission); bad.sourceUses[0].quote = '篡改';
      fail(() => validateMaterialUpdateIntakeSubmission(bad, input, f.update), 'INVALID_MATERIAL_EVIDENCE');
      const crossed = structuredClone(submission); crossed.sourceUses[0].scopeId = 'another-scope';
      fail(() => validateMaterialUpdateIntakeSubmission(crossed, input, f.update), 'INVALID_MATERIAL_EVIDENCE');
      submission.conflicts.push({ key: 'incompatible', description: '两项明确要求无法同时成立。', hard: true });
      submission.sourceUses.push({ ...submission.sourceUses[0], path: '/conflicts/0/description' });
    } else {
      assert.deepEqual(input.scope.conflicts, conflicts);
      const changed = structuredClone(conflicts); changed[0].intake.hash = digest('other result');
      fail(() => compileMaterialUpdateIntakeInput(f.update, 'document-update', 41, item.id, segments, previous, changed), 'MATERIAL_UPDATE_INTAKE_CHANGED');
    }
    const result = compileMaterialUpdateIntakeResult(input, submission, f.update);
    previous.push(result.guide); conflicts.push(...result.hardConflicts); actual.push(...input.scope.segments);
  }
  assert.equal(actual.map(segment => segment.text).join(''), fixture.text);
  assert.ok(actual.at(-1).text.endsWith('末页𠮷尾标记。'));
  assert.equal(actual.at(-1).end, [...fixture.text].length);
  assert.ok(actual.every(segment => segment.document.artifactHash === fixture.artifact.hash && segment.document.coverage === 'text-only'
    && segment.document.issues.some(issue => issue.code === 'images-not-read')));
  assert.equal(conflicts.length, 1);
  assert.deepEqual(conflicts[0].intake, previous[0].ref);
});

test('fixed image update uses a genuinely prepared PNG and separates visual observations from quoted author requirements', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const owner = store.createProject({ title: '更新图片要求', genres: ['关系'], brief: '保留作者给出的视觉要求。' });
  const raw = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#23587a' } }).png().toBuffer();
  const prepared = await prepareImageMaterial(owner.id, 0, raw, 'png');
  const image = store.savePreparedImageMaterial(owner.id, { filename: '参考.png', title: '固定图片', sourceNote: '', format: 'png', encoding: 'binary',
    purpose: 'requirement', selected: true, hidden: false, rawBase64: raw.toString('base64'),
    imageReference: { target: 'scene', description: '甲𠮷说：保留蓝色屋顶。', focus: ['屋顶'] } }, prepared);
  const version = store.getMaterialVersion(owner.id, materialRef(image));
  const f = fixedUpdate([{ version }], owner), item = f.items[0];
  const input = compileMaterialUpdateIntakeInput(f.update, 'image-update', 23, item.id, [], [], []), source = item.image;
  const evidence = (path, basis = 'visual') => ({ kind: 'image', scopeId: input.scopeId, source: source.source,
    artifactHash: source.image.artifactHash, viewHash: source.image.view.hash, basis, path });
  const quote = source.reference.description;
  const submission = { version: 'material-update-intake-submission-v1', scopeId: input.scopeId, kind: 'image', disposition: 'use',
    summary: '蓝色参考与作者文字要求分开。', reason: '固定图片及描述。', observations: [{ key: 'blue', text: '蓝色块面。', certainty: 'clear' }],
    proposals: [], requirements: [{ key: 'roof', text: '保留蓝色屋顶。' }], uncertainties: [], conflicts: [],
    sourceUses: [evidence('/observations/0/text'), { ...evidence('/requirements/0/text', 'user-description'), start: 0, end: [...quote].length, quote }] };
  const result = compileMaterialUpdateIntakeResult(input, submission, f.update);
  validateMaterialUpdateIntakeResultShape(result, item);
  assert.equal(result.guide.kind, 'image'); assert.deepEqual(result.guide.ref, { workItemId: item.id, hash: result.hash });
  assert.equal(Object.hasOwn(result, 'readId'), false); assert.equal(Object.hasOwn(result, 'requestId'), false);
  const wrong = structuredClone(submission); wrong.sourceUses[0].viewHash = digest('another PNG');
  fail(() => validateMaterialUpdateIntakeSubmission(wrong, input, f.update), 'INVALID_MATERIAL_EVIDENCE');
  const visualCommand = structuredClone(submission); visualCommand.sourceUses[1] = evidence('/requirements/0/text');
  fail(() => validateMaterialUpdateIntakeSubmission(visualCommand, input, f.update), 'MATERIAL_AUTHORITY');
  const utf16 = structuredClone(submission); utf16.sourceUses[1].end = quote.length;
  fail(() => validateMaterialUpdateIntakeSubmission(utf16, input, f.update), 'INVALID_MATERIAL_EVIDENCE');
  const ignored = structuredClone(submission); ignored.disposition = 'ignore';
  fail(() => validateMaterialUpdateIntakeSubmission(ignored, input, f.update), 'MATERIAL_AUTHORITY');
  const noVisual = structuredClone(submission); noVisual.observations = []; noVisual.sourceUses.shift();
  fail(() => validateMaterialUpdateIntakeSubmission(noVisual, input, f.update), 'MATERIAL_COVERAGE');
});

test('design reference union preserves legacy bytes and rejects mixed or unbound version shapes in plan and cover inputs', () => {
  const legacy = { revision: 8, hash: digest('old design'), inputHash: digest('old input') };
  const updated = { version: 'creation-updated-design-ref-v1', taskId: 'fixed-update-task', hash: digest('new candidate'), inputHash: digest('complete update input') };
  for (const value of [legacy, updated]) {
    const bytes = JSON.stringify(value);
    validateCreationDesignRef(value);
    assert.equal(isUpdatedCreationDesignRef(value), value === updated);
    const plan = { id: 'ref-plan', projectId: project.id, revision: 1, createdAgainstCanonRevision: 0,
      creationRef: value, nodes: [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '等待来信。' }], links: [] };
    validateNarrativePlan(plan, project.id);
    validateImageTarget({ kind: 'cover', projectId: project.id, title: project.title, titleHash: digest(project.title), creationRef: value });
    assert.equal(JSON.stringify(value), bytes);
  }
  for (const value of [{ ...updated, revision: 8 }, { ...legacy, taskId: updated.taskId }, { ...updated, version: 'another-version' },
    { ...updated, taskId: '' }, { ...updated, taskId: 'not a task id' }, { ...updated, hash: 'not-a-hash' },
    { ...updated, inputHash: 'not-a-hash' }, { ...legacy, revision: 0 }, { hash: updated.hash, inputHash: updated.inputHash }])
    fail(() => validateCreationDesignRef(value, 'TEST_DESIGN_REF'), 'TEST_DESIGN_REF');
  const bad = { ...updated, revision: 8 };
  fail(() => validateNarrativePlan({ id: 'bad-plan', projectId: project.id, revision: 1, createdAgainstCanonRevision: 0,
    creationRef: bad, nodes: [], links: [] }, project.id), 'INVALID_NARRATIVE_PLAN');
  fail(() => validateImageTarget({ kind: 'cover', projectId: project.id, title: project.title,
    titleHash: digest(project.title), creationRef: bad }), 'INVALID_IMAGE_TASK');
  // This historical image-target shape remains accepted at the pure boundary;
  // it cannot supply the missing stored approved C0 design or grant authority.
  validateImageTarget({ kind: 'cover', projectId: project.id, title: project.title,
    titleHash: digest(project.title), creationRef: { ...legacy, revision: 0 } });
});

test('a second material update binds the full previous update root while validating its separate effective source input', () => {
  const f = updateFixture(), records = updatedMaterials(f.updated.inputHash, f.sources), check = review(records);
  check.sourceUses = [{ intake: f.sources.guides[0].ref, path: '/content/summary', rationale: '完整复核固定材料。' }];
  const candidate = compileCreationMaterialUpdateCandidate(f.updated, f.updated, 1, records, check, f.sources);
  const parent = { ref: { version: 'creation-updated-design-ref-v1', taskId: 'previous-update', hash: candidate.hash, inputHash: candidate.inputHash },
    input: f.effectiveInput, materials: records, review: check.content };
  const expected = { ...f.current, designHash: candidate.hash, inputHash: candidate.inputHash };
  const change = compileCreationMaterialChangeSet(expected, parent.input.sources.map(item => item.source),
    [{ kind: 'withdraw', expected: parent.input.sources[0].source }]);
  const next = compileCreationMaterialUpdateInput(parent, expected, change, creationInput(project), '明确撤回上次新增的构思。', { kind: 'future-only' });
  assert.notEqual(parent.ref.inputHash, hashCreationInput(parent.input));
  assert.deepEqual(next.parent, parent.ref);
  assert.deepEqual(next.changeSet.sources, []);
  validateCreationMaterialUpdateInput(next, structuredClone(next));
  fail(() => compileCreationMaterialUpdateInput({ ...parent, materials: f.parent.materials }, expected, change, creationInput(project), next.intent, next.scope), 'CREATION_MATERIAL_CHANGED');
  fail(() => compileCreationMaterialUpdateInput({ ...parent, ref: { revision: 8, hash: candidate.hash, inputHash: candidate.inputHash } },
    expected, change, creationInput(project), next.intent, next.scope), 'CREATION_MATERIAL_UPDATE_INPUT_CHANGED');
  const invalidInput = { ...parent.input, selected: true };
  assert.throws(() => compileCreationMaterialUpdateInput({ ...parent, input: invalidInput }, expected, change, creationInput(project), next.intent, next.scope));
  // Pure candidate/root equality grants no activation or ordinary-job adoption.
  assert.equal(Object.hasOwn(next, 'activated'), false);
});

test('fixed intake result shape reconstructs the guide and hard conflicts without fabricating an original-read receipt', () => {
  const f = fixedUpdate([fixedTextSource('required-source', '甲必须保留钥匙。乙必须拿走同一把钥匙。', 'requirement')]), item = f.items[0];
  const input = compileMaterialUpdateIntakeInput(f.update, 'shape-check-task', 1, item.id, f.segments(item), [], []);
  const submission = fixedTextSubmission(input);
  submission.conflicts.push({ key: 'two-owners', description: '钥匙的归属需要作者明确。', hard: true });
  submission.sourceUses.push({ ...submission.sourceUses[0], path: '/conflicts/0/description' });
  const result = compileMaterialUpdateIntakeResult(input, submission, f.update), before = JSON.stringify(result);
  validateMaterialUpdateIntakeResultShape(result, item);
  assert.equal(JSON.stringify(result), before);
  assert.equal(result.hardConflicts.length, 1);
  for (const mutate of [v => { v.hash = digest('other result'); }, v => { v.scopeHash = digest('other scope'); },
    v => { v.submission.scopeId = 'another-scope'; }, v => { v.guide.summary = '被换掉的摘要'; },
    v => { v.guide.ref.workItemId = digest('other-work'); }, v => { v.hardConflicts = []; },
    v => { v.hardConflicts[0].description = '不同的冲突'; }, v => { v.hardConflicts[0].resolution = undefined; },
    v => { v.readId = 'invented-old-job-read'; }]) {
    const changed = structuredClone(result); mutate(changed);
    assert.throws(() => validateMaterialUpdateIntakeResultShape(changed, item));
  }
  assert.throws(() => validateMaterialUpdateIntakeResultShape(result, { ...item, id: digest('another-work-item') }));
  assert.equal(Object.hasOwn(result, 'requestId'), false);
  assert.equal(Object.hasOwn(result, 'readId'), false);
});
