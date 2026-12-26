import test from 'node:test';
import assert from 'node:assert/strict';
import { Value } from 'typebox/value';
import { hashText } from '../dist/core/validation.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { compileBookSourceCandidateSet, compileBookSourceCandidateCommitment, compileBookSourceCandidateDocument,
  validateBookSourceCandidateRecord, verifyBookSourceCandidateDocument, verifyBookSourceCandidateSet } from '../dist/book-closure/source-candidate-domain.js';
import { BOOK_SOURCE_REVIEW_LIMITS, bookSourceReviewV2Schema, buildBookSourceReviewV2Input, buildBookSourceReviewPacket,
  compileBookSourceReviewCandidatePage, compileBookSourceCandidateRecords, collectBookSourceReviewCandidates,
  collectBookSourceReviewNewCandidates, validateBookSourceReviewInput, validateBookSourceReviewSubmission,
  validateBookSourceReviewV2SubmissionShape } from '../dist/book-closure/source-review-domain.js';
import { bookSourceReviewOperationFor, bookSourceReviewV2Operation } from '../dist/agent/book-source-review-operation.js';

const basis = { projectId: 'project', taskId: 'review-task', runId: 'closure-run', basisHash: hash('basis'), inventoryHash: hash('inventory'),
  physicalInventoryHash: hash('physical'), manifestHash: hash('manifest'), sourceId: 'source', sourceHash: hash('source') };
const grant = (index = 0, quote = '承诺') => ({ id: `grant-${index}`, basisHash: basis.basisHash, kind: 'author-explicit', sourceId: basis.sourceId,
  textHash: basis.sourceHash, start: index * 2000, end: index * 2000 + [...quote].length, text: quote });
const proposal = (grants = [grant()]) => ({ title: '完整保留要求', question: '承诺是否得到回应？', rationale: '作者明确提出。', criterion: 'narrative',
  evidence: grants.map(value => ({ grantId: value.id, start: value.start, end: value.end, quote: value.text })) });
function storedCandidate(value = proposal(), grants = [grant()]) {
  const evidence = value.evidence.map(reference => { const source = grants.find(item => item.id === reference.grantId);
    return { ...reference, sourceId: source.sourceId, textHash: source.textHash, kind: source.kind }; });
  const body = { ...value, evidence }; return { ...body, hash: hash(body) };
}
function record(index = 0, candidate = storedCandidate()) {
  return { producer: { scopeId: `producer-scope-${index}`, scopeHash: hash(['scope', index]), resultId: `producer-result-${index}`,
    resultHash: hash(['result', index]), requestId: `producer-request-${index}`, candidateIndex: 0, candidateHash: candidate.hash }, candidate };
}
function scope(purpose, extra = {}) {
  return { version: 'book-source-review-scope-v2', projectId: basis.projectId, taskId: basis.taskId, runId: basis.runId, basisHash: basis.basisHash,
    inputLedgerHash: hash('ledger'), inventoryHash: basis.inventoryHash, physicalInventoryHash: basis.physicalInventoryHash, manifestHash: basis.manifestHash,
    purpose, source: { itemId: basis.sourceId, contentHash: basis.sourceHash, kind: 'author-requirement', status: 'active', origin: 'author-explicit',
      requiresIssue: false, requiresPixels: false }, part: purpose === 'source-part' ? { partId: 'part', contentHash: hash('part') } : null,
    grants: purpose === 'source-part' ? [grant()] : [], dependencies: [], candidateSet: compileBookSourceCandidateCommitment(basis, []), candidatePage: null, ...extra };
}
const projection = (candidateSet, extra = {}) => ({ version: 'book-source-review-projection-v1', resultId: 'dependency-result',
  resultHash: hash('dependency'), requestId: 'dependency-request', purpose: 'source-part', status: 'assessed', summary: '真实依赖的有界投影。', candidateSet, ...extra });
function pageInput(records, candidateIndex = 0, pageIndex = 0) {
  const compiled = compileBookSourceCandidateSet(basis, records), item = compiled.records[candidateIndex];
  const grants = item.candidate.evidence.map(value => ({ id: value.grantId, basisHash: basis.basisHash, kind: value.kind,
    sourceId: value.sourceId, textHash: value.textHash, start: value.start, end: value.end, text: value.quote }));
  return buildBookSourceReviewV2Input(scope('source-reduce', { grants, candidateSet: compiled.commitment,
    dependencies: [projection(compiled.commitment)], candidatePage: compileBookSourceReviewCandidatePage(compiled.commitment, item, candidateIndex, pageIndex) }));
}
function submission(input, extra = {}) {
  return { version: 'book-source-review-v2', scopeId: input.scopeId, scopeHash: input.scopeHash, purpose: input.scope.purpose,
    status: 'assessed', summary: '保留完整集合并处理本轮实际页面。', classification: input.scope.purpose === 'source-classify'
      ? input.scope.candidateSet.count ? 'issues-linked' : 'context-only' : null, candidateSet: structuredClone(input.scope.candidateSet), candidates: [], ...extra };
}
const changed = code => error => error?.code === code;

test('257 producer-owned candidates retain equal content, stable ordering and exact full-set membership', () => {
  const records = Array.from({ length: 257 }, (_, index) => record(index));
  const compiled = compileBookSourceCandidateSet(basis, records);
  assert.equal(BOOK_SOURCE_REVIEW_LIMITS.candidates, 64, 'legacy prompt bound is unchanged');
  assert.equal(compiled.commitment.count, 257);
  assert.equal(new Set(compiled.records.map(item => item.candidate.hash)).size, 1, 'producer identity is not content identity');
  assert.deepEqual(compileBookSourceCandidateSet(basis, [...records].reverse()), compiled);
  assert.deepEqual(compileBookSourceCandidateSet(basis, [...records, records[0]]), compiled, 'the same DAG producer is counted once');
  assert.doesNotThrow(() => verifyBookSourceCandidateSet(basis, JSON.parse(JSON.stringify(records)), compiled.commitment));
  assert.throws(() => verifyBookSourceCandidateSet(basis, records.slice(1), compiled.commitment), changed('BOOK_SOURCE_REVIEW_CANDIDATE_LOST'));
  const conflict = structuredClone(records[0]); conflict.producer.resultHash = hash('different paid result');
  assert.throws(() => compileBookSourceCandidateSet(basis, [...records, conflict]), changed('BOOK_SOURCE_REVIEW_CANDIDATE_CHANGED'));
});

test('legal long Chinese candidate is read as complete bounded canonical pages without loss after serialization', () => {
  const grants = Array.from({ length: 3 }, (_, index) => grant(index, '承'.repeat(1800)));
  const value = { ...proposal(grants), question: '问'.repeat(3990), rationale: '由'.repeat(1990) };
  const part = buildBookSourceReviewV2Input(scope('source-part', { grants })), output = submission(part, { candidates: [value] });
  const actual = collectBookSourceReviewNewCandidates(part, output), item = record(0, actual[0]);
  const document = compileBookSourceCandidateDocument(basis, item);
  assert(document.manifest.pageCount > 1);
  assert.equal(document.pages.map(page => page.text).join(''), JSON.stringify({ version: 'book-source-candidate-document-v1',
    representation: 'canonical-source-candidate-json', basis, producer: item.producer, candidate: item.candidate }));
  for (let index = 0; index < document.pages.length; index++) {
    const input = pageInput([item], 0, index), restored = JSON.parse(JSON.stringify(input));
    validateBookSourceReviewInput(restored);
    assert(Buffer.byteLength(JSON.stringify(input)) <= 120000);
    assert(Buffer.byteLength(JSON.stringify(input.scope.candidatePage.page)) <= 32000);
    assert.equal(bookSourceReviewOperationFor(restored), bookSourceReviewV2Operation);
    assert.equal(buildBookSourceReviewPacket(restored).text, JSON.stringify(input));
  }
  verifyBookSourceCandidateDocument(basis, item, document.manifest, document.pages);
  assert.throws(() => verifyBookSourceCandidateDocument(basis, item, document.manifest, document.pages.slice(0, -1)));
  const other = record(1, actual[0]);
  assert.throws(() => verifyBookSourceCandidateDocument(basis, other, document.manifest, document.pages));
});

test('a compact page cannot drop the inherited set or substitute a count-only commitment', () => {
  const input = pageInput(Array.from({ length: 257 }, (_, index) => record(index)), 256), output = submission(input);
  assert(Value.Check(bookSourceReviewV2Schema, output));
  assert.deepEqual(validateBookSourceReviewSubmission(output, input), output);
  assert.throws(() => validateBookSourceReviewSubmission({ ...output, candidateSet: compileBookSourceCandidateCommitment(basis, []) }, input),
    changed('BOOK_SOURCE_REVIEW_CANDIDATE_LOST'));
  assert.throws(() => validateBookSourceReviewSubmission({ ...output, candidateSet: { ...output.candidateSet, hash: hash('omitted producer') } }, input),
    changed('BOOK_SOURCE_REVIEW_CANDIDATE_LOST'));
  assert.throws(() => validateBookSourceReviewSubmission({ ...output, retainedCandidateHashes: [] }, input));
  assert.throws(() => collectBookSourceReviewCandidates(input, output), changed('BOOK_SOURCE_REVIEW_INVALID'));
});

test('new reduce proposals require actual grants and do not extend the frozen traversal set', () => {
  const original = record(), first = pageInput([original]);
  const value = { ...proposal(), question: '跨片要求是否前后一致？' }, output = submission(first, { candidates: [value] });
  const fresh = compileBookSourceCandidateRecords(first, output, { scopeId: first.scopeId, scopeHash: first.scopeHash,
    resultId: 'fresh-result', resultHash: hash(output), requestId: 'fresh-request' });
  assert.equal(fresh.length, 1); assert.equal(fresh[0].candidate.evidence[0].sourceId, basis.sourceId);
  const nextSet = compileBookSourceCandidateCommitment(basis, [original, ...fresh]);
  const next = buildBookSourceReviewV2Input({ ...first.scope, candidateSet: nextSet,
    dependencies: [projection(nextSet, { purpose: 'source-reduce', resultId: 'fresh-result', resultHash: hash(output), requestId: 'fresh-request' })] });
  assert.equal(next.scope.candidateSet.count, 2);
  assert.equal(next.scope.candidatePage.candidateSet.count, 1, 'new proposals stay out of this already frozen traversal');
  validateBookSourceReviewSubmission(submission(next), next);
  const forged = structuredClone(output); forged.candidates[0].evidence[0].quote = '伪造';
  assert.throws(() => validateBookSourceReviewSubmission(forged, first), changed('BOOK_SOURCE_REVIEW_EVIDENCE'));
});

test('final classification cannot erase candidates, add unprovided proposals or clear unavailable dependencies', () => {
  const set = compileBookSourceCandidateCommitment(basis, Array.from({ length: 129 }, (_, index) => record(index)));
  const input = buildBookSourceReviewV2Input(scope('source-classify', { candidateSet: set, dependencies: [projection(set)] }));
  const output = submission(input); validateBookSourceReviewV2SubmissionShape(output); validateBookSourceReviewSubmission(output, input);
  assert.throws(() => validateBookSourceReviewSubmission({ ...output, classification: 'context-only' }, input), changed('BOOK_SOURCE_REVIEW_CANDIDATE_LOST'));
  assert.throws(() => validateBookSourceReviewSubmission({ ...output, candidates: [proposal()] }, input));
  const unavailable = buildBookSourceReviewV2Input({ ...input.scope, dependencies: [projection(set, { status: 'unavailable' })] });
  assert.throws(() => validateBookSourceReviewSubmission(submission(unavailable), unavailable), changed('BOOK_SOURCE_REVIEW_UNAVAILABLE'));
  validateBookSourceReviewSubmission(submission(unavailable, { status: 'unavailable', classification: 'unavailable' }), unavailable);
  const empty = compileBookSourceCandidateCommitment(basis, []);
  const required = buildBookSourceReviewV2Input(scope('source-classify', { candidateSet: empty, dependencies: [projection(empty)],
    source: { ...input.scope.source, requiresIssue: true } }));
  assert.throws(() => validateBookSourceReviewSubmission(submission(required), required), changed('BOOK_SOURCE_REVIEW_REQUIRED_CANDIDATE'));
});

test('candidate/page ownership and strict JSON checks reject replay substitutions and getters without executing them', () => {
  const input = pageInput([record()]);
  const wrongOwner = structuredClone(input.scope); wrongOwner.candidatePage.producer.requestId = 'other-request';
  assert.throws(() => buildBookSourceReviewV2Input(wrongOwner), changed('BOOK_SOURCE_REVIEW_SCOPE_CHANGED'));
  const badCriterion = record(); badCriterion.candidate.criterion = ['narrative'];
  const { hash: _hash, ...body } = badCriterion.candidate; badCriterion.candidate.hash = hash(body); badCriterion.producer.candidateHash = badCriterion.candidate.hash;
  assert.throws(() => validateBookSourceCandidateRecord(badCriterion));
  let reads = 0; const malformed = { scopeId: input.scopeId, scopeHash: input.scopeHash };
  Object.defineProperty(malformed, 'scope', { enumerable: true, get() { reads++; return input.scope; } });
  assert.throws(() => validateBookSourceReviewInput(malformed)); assert.equal(reads, 0);
  assert.equal(hashText(input.scope.candidatePage.page.text).length, 64);
});
