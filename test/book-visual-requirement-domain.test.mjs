import assert from 'node:assert/strict';
import test from 'node:test';
import { hashText } from '../dist/core/validation.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { closureInventoryCanonicalText } from '../dist/book-closure/inventory.js';
import { createClosureLedger } from '../dist/book-closure/ledger.js';
import { compileBookVisualRequirement, validateBookVisualRequirement, verifyBookVisualRequirement, validateBookVisualAssessment,
  bookVisualRequirementDescriptionGrants, isBookVisualRequirementDescriptionGrant } from '../dist/book-closure/visual-requirement.js';
import { compileBookSourceCandidateCommitment } from '../dist/book-closure/source-candidate-domain.js';
import { buildBookSourceReviewV2Input, compileBookSourceCandidateRecords, validateBookSourceReviewV2Submission } from '../dist/book-closure/source-review-v2-domain.js';
import { compileBookSourceRegistrationRoot, compileNextBookSourceRegistrationBatch, verifyBookSourceRegistration } from '../dist/book-closure/source-registration-domain.js';
import { bookSourceReviewOperationFor, bookSourceReviewImageOperation, bookSourceReviewVisualRequirementOperation } from '../dist/agent/book-source-review-operation.js';

// Pure frozen-source contracts; these are not actual image delivery, paid
// adoption, manuscript conformance or completed-book evidence.
function item(description = '人物穿蓝色外衣，佩戴“银扣”。\n保留𠮷字纹样。', purpose = 'requirement') {
  const reference = { target: 'character', description, focus: ['衣着'] };
  const material = { materialId: 'image-material', version: 1, hash: hash('frozen material'), purpose, imageReference: reference,
    extraction: { status: 'prepared', artifactHash: hash('artifact'), view: { hash: hash('png'), bytes: 80, mimeType: 'image/png',
      width: 8, height: 8, colourSpace: 'srgb', bitDepth: 8 } } };
  const content = { material, authority: purpose === 'requirement' ? 'author-requirement' : 'author-supplied-reference', userDescription: reference,
    modelObservation: description, coverage: { reviewedForClosure: false } };
  return { id: 'image-source', origin: 'author-explicit', kind: 'author-image-source', status: 'declared', label: description,
    content, contentHash: hash(content) };
}
const basis = source => ({ projectId: 'project', taskId: 'task', runId: 'run', basisHash: hash('book'), inventoryHash: hash('inventory'),
  physicalInventoryHash: hash('physical'), manifestHash: hash('manifest'), sourceId: source.id, sourceHash: source.contentHash });
function inputFor(source = item(), visual = true) {
  const fixed = basis(source), requirement = compileBookVisualRequirement(source);
  return buildBookSourceReviewV2Input({ version: 'book-source-review-scope-v2', projectId: fixed.projectId, taskId: fixed.taskId, runId: fixed.runId,
    basisHash: fixed.basisHash, inputLedgerHash: createClosureLedger(fixed.basisHash).hash, inventoryHash: fixed.inventoryHash,
    physicalInventoryHash: fixed.physicalInventoryHash, manifestHash: fixed.manifestHash, purpose: 'source-part',
    source: { itemId: source.id, contentHash: source.contentHash, kind: source.kind, status: source.status, origin: source.origin, requiresIssue: true, requiresPixels: true },
    part: { partId: 'image-part', contentHash: hash('part') }, visual: requirement.image, ...(visual ? { visualRequirement: requirement } : {}),
    grants: bookVisualRequirementDescriptionGrants(source, fixed.basisHash), dependencies: [], candidateSet: compileBookSourceCandidateCommitment(fixed, []), candidatePage: null });
}
function submission(input, criterion = 'narrative') {
  const grant = input.scope.grants[0], quote = [...grant.text].slice(0, 100).join('');
  return { version: 'book-source-review-v2', scopeId: input.scopeId, scopeHash: input.scopeHash, purpose: 'source-part', status: 'assessed', summary: '分别记录作者要求与可见服装。',
    classification: null, candidateSet: input.scope.candidateSet, candidates: [{ title: '服装要求', question: '正文服装是否符合作者图片要求？', rationale: '作者明确要求。', criterion,
      evidence: [{ grantId: grant.id, start: grant.start, end: grant.start + [...quote].length, quote }] }] };
}

test('visual requirements preserve exact author intent and reject missing, altered or model-generated authority', () => {
  const source = item(), requirement = compileBookVisualRequirement(source);
  validateBookVisualRequirement(requirement); verifyBookVisualRequirement(source, requirement);
  assert.equal(requirement.sourceHash, source.contentHash); assert.deepEqual(requirement.author.reference, source.content.userDescription);
  assert.equal(compileBookVisualRequirement(item('', 'requirement')), undefined);
  assert.equal(compileBookVisualRequirement(item('只是灵感。', 'idea')), undefined);
  const changed = structuredClone(source); changed.content.userDescription = { ...changed.content.userDescription, description: '模型自述' }; changed.contentHash = hash(changed.content);
  assert.throws(() => compileBookVisualRequirement(changed));
  const altered = structuredClone(requirement); altered.author.reference.description = '新要求';
  assert.throws(() => validateBookVisualRequirement(altered)); altered.hash = hash(Object.fromEntries(Object.entries(altered).filter(([key]) => key !== 'hash')));
  assert.throws(() => verifyBookVisualRequirement(source, altered));
  assert.throws(() => validateBookVisualAssessment({ requirementHash: requirement.hash, observation: '', relation: 'matches' }, requirement));
  assert.throws(() => validateBookVisualAssessment({ requirementHash: hash('other'), observation: '蓝衣', relation: 'matches' }, requirement));
  assert.throws(() => validateBookVisualAssessment({ requirementHash: requirement.hash, observation: '蓝衣', relation: 'matches', mandatory: true }, requirement));
});

test('dedicated grants locate author description, preserving JSON escapes and Unicode instead of identical metadata text', () => {
  for (const description of ['同文“银扣”\\蓝衣\n𠮷', '\t'.repeat(1999) + '终']) {
    const source = item(description), requirement = compileBookVisualRequirement(source), fixed = basis(source);
    const text = closureInventoryCanonicalText(source), points = [...text], grants = bookVisualRequirementDescriptionGrants(source, fixed.basisHash);
    assert.equal(grants.map(g => g.text).join(''), JSON.stringify(description).slice(1, -1));
    for (const grant of grants) {
      assert.equal(grant.textHash, hashText(text)); assert.equal(points.slice(grant.start, grant.end).join(''), grant.text);
      assert([...grant.text].length <= 8000); assert.equal(isBookVisualRequirementDescriptionGrant(grant, requirement), true);
      assert.equal(isBookVisualRequirementDescriptionGrant({ ...grant, id: 'ordinary-metadata' }, requirement), false);
    }
    const prefix = points.slice(0, grants[0].start).join(''); assert(prefix.endsWith('"userDescription":{"description":"'));
    assert.equal(JSON.parse(`"${grants.map(g => g.text).join('')}"`), description);
  }
});

test('new source proposals must cite the dedicated author field and cannot manufacture visual candidates in reduce', () => {
  const source = item(), input = inputFor(source), output = submission(input);
  assert.equal(bookSourceReviewOperationFor(input), bookSourceReviewVisualRequirementOperation);
  assert.deepEqual(validateBookSourceReviewV2Submission(output, input), output);
  const legacy = inputFor(source, false); assert.equal(bookSourceReviewOperationFor(legacy), bookSourceReviewImageOperation);
  assert.equal(Object.hasOwn(legacy.scope, 'visualRequirement'), false);
  const fakeGrant = { ...input.scope.grants[0], id: 'ordinary-metadata', start: 0, end: [...input.scope.grants[0].text].length };
  const duplicate = buildBookSourceReviewV2Input({ ...input.scope, grants: [...input.scope.grants, fakeGrant] });
  const bad = submission(duplicate); bad.candidates[0].evidence[0] = { grantId: fakeGrant.id, start: 0, end: 2, quote: [...fakeGrant.text].slice(0, 2).join('') };
  assert.throws(() => validateBookSourceReviewV2Submission(bad, duplicate), error => error.code === 'BOOK_SOURCE_REVIEW_EVIDENCE');
  assert.throws(() => buildBookSourceReviewV2Input({ ...input.scope, grants: [fakeGrant] }));
  const shifted = structuredClone(output); shifted.candidates[0].evidence[0].start++; assert.throws(() => validateBookSourceReviewV2Submission(shifted, input));
  const reduced = buildBookSourceReviewV2Input({ ...input.scope, purpose: 'source-reduce', part: null, grants: [], dependencies: [{ version: 'book-source-review-projection-v1',
    resultId: 'prior', resultHash: hash('prior'), requestId: 'prior-request', purpose: 'source-part', status: 'assessed', summary: '原始投影', candidateSet: input.scope.candidateSet }] });
  assert.throws(() => validateBookSourceReviewV2Submission({ ...output, scopeId: reduced.scopeId, scopeHash: reduced.scopeHash, purpose: 'source-reduce' }, reduced));
});

test('narrative cannot downgrade a visual obligation; parent registration retains the same policy and unsupported criteria stay unavailable', () => {
  const source = item(), input = inputFor(source), output = submission(input), fixed = basis(source), requirement = input.scope.visualRequirement;
  const records = compileBookSourceCandidateRecords(input, output, { scopeId: input.scopeId, scopeHash: input.scopeHash, resultId: 'part-result', resultHash: hash(output), requestId: 'part-request' });
  const set = compileBookSourceCandidateCommitment(fixed, records), candidate = records[0].candidate;
  const entry = { record: records[0], allocation: { localKey: candidate.hash, issueId: `source-issue-${hash({ taskId: fixed.taskId, candidateHash: candidate.hash })}`,
    origin: 'author-explicit', mandatory: true, inventoryItemIds: [source.id], sourceGrantIds: [input.scope.grants[0].id] }, grants: input.scope.grants, visualRequirement: requirement };
  const ledger = createClosureLedger(fixed.basisHash), classification = { scopeId: 'classification-scope', scopeHash: hash('classification'), resultId: 'classification-result',
    resultHash: hash('classification-result'), requestId: 'classification-request', inputLedgerHash: ledger.hash };
  const root = compileBookSourceRegistrationRoot(set, classification, [entry]), batch = compileNextBookSourceRegistrationBatch(root, [entry], ledger, null);
  assert.equal(batch.input.scope.batch.mappings[0].reviewMode, 'visual'); assert.deepEqual(batch.input.scope.batch.mappings[0].visualRequirement, requirement);
  assert.equal(batch.result.state.issues[0].disposition, 'open');
  verifyBookSourceRegistration(root, [{ scopeId: batch.input.scopeId, scopeHash: batch.input.scopeHash, batch: batch.input.scope.batch, receipt: batch.result.receipt }],
    new Map(batch.result.state.issues.map(issue => [issue.issueId, issue])));
  const old = { ...entry }; delete old.visualRequirement; const oldRoot = compileBookSourceRegistrationRoot(set, classification, [old]);
  assert.notEqual(root.hash, oldRoot.hash); assert.throws(() => compileNextBookSourceRegistrationBatch(root, [old], ledger, null));
  const parentSet = compileBookSourceCandidateCommitment({ ...fixed, sourceId: 'parent-source', sourceHash: hash('parent') }, records);
  const parentEntry = { ...entry, allocation: { ...entry.allocation, inventoryItemIds: [source.id, 'parent-source'] } };
  const parentRoot = compileBookSourceRegistrationRoot(parentSet, classification, [parentEntry]);
  assert.equal(compileNextBookSourceRegistrationBatch(parentRoot, [parentEntry], ledger, null).input.scope.batch.mappings[0].visualRequirement.hash, requirement.hash);
  const unsupportedOutput = submission(input, 'quantitative'), unsupportedRecords = compileBookSourceCandidateRecords(input, unsupportedOutput,
    { scopeId: input.scopeId, scopeHash: input.scopeHash, resultId: 'quant-result', resultHash: hash(unsupportedOutput), requestId: 'quant-request' });
  const unsupportedCandidate = unsupportedRecords[0].candidate, unsupportedSet = compileBookSourceCandidateCommitment(fixed, unsupportedRecords);
  const unsupportedEntry = { ...old, record: unsupportedRecords[0], allocation: { ...entry.allocation, localKey: unsupportedCandidate.hash,
    issueId: `source-issue-${hash({ taskId: fixed.taskId, candidateHash: unsupportedCandidate.hash })}` } };
  const unsupportedRoot = compileBookSourceRegistrationRoot(unsupportedSet, classification, [unsupportedEntry]);
  assert.equal(compileNextBookSourceRegistrationBatch(unsupportedRoot, [unsupportedEntry], ledger, null).result.state.issues[0].disposition, 'unavailable');
  assert.throws(() => compileBookSourceRegistrationRoot(unsupportedSet, classification, [{ ...unsupportedEntry, visualRequirement: requirement }]));
});
