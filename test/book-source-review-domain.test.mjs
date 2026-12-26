import assert from 'node:assert/strict';
import test from 'node:test';
import { Value } from 'typebox/value';
import { hashText } from '../dist/core/validation.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { BOOK_SOURCE_REVIEW_LIMITS, bookSourceReviewSchema, bookSourceReviewCandidateHash, buildBookSourceReviewPacket,
  collectBookSourceReviewCandidates, validateBookSourceReviewInput, validateBookSourceReviewScope, validateBookSourceReviewSubmission } from '../dist/book-closure/source-review-domain.js';
import { bookSourceReviewOperation } from '../dist/agent/book-source-review-operation.js';
import { assertBookReviewOperation, bookReviewOperationPacket } from '../dist/agent/book-review-operation.js';
import { validateBookReviewWire } from '../dist/agent/book-review-wire.js';
import { bind, sourceInput, proposal, submission, nextInput } from './helpers/book-source-review-domain-fixture.mjs';

const code = wanted => error => error?.code === wanted;

test('source operation binds complete scope and actual user packet to fixed synthesis capability', () => {
  const input = sourceInput(), packet = buildBookSourceReviewPacket(input);
  assert.equal(packet.stage, 'synthesis'); assert.equal(packet.text, JSON.stringify(input));
  assert.equal(bookSourceReviewOperation.toolName, 'submit_book_synthesis'); assertBookReviewOperation(bookSourceReviewOperation);
  assert.deepEqual(bookReviewOperationPacket(bookSourceReviewOperation, input), packet);
  assert.throws(() => assertBookReviewOperation({ ...bookSourceReviewOperation }));
  validateBookReviewWire({ protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: packet.text }] }) }, packet);
  assert.throws(() => validateBookReviewWire({ protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'assistant', content: packet.text }] }) }, packet));
  for (const field of ['inputLedgerHash', 'basisHash', 'manifestHash', 'inventoryHash', 'physicalInventoryHash']) {
    const changed = structuredClone(input); changed.scope[field] = hashText('different');
    assert.throws(() => validateBookSourceReviewInput(changed), code(field === 'basisHash' ? 'BOOK_SOURCE_REVIEW_INVALID' : 'BOOK_SOURCE_REVIEW_SCOPE_CHANGED'));
  }
});

test('original Unicode quotes use absolute code-point offsets and retain full source identity', () => {
  const input = sourceInput(), g = input.scope.grants[0], offset = g.start + [...g.text].indexOf('e');
  const good = submission(input, { candidates: [proposal(input, { evidence: [{ grantId: g.id, start: offset, end: offset + 2, quote: 'e\u0301' }] })] });
  const collected = collectBookSourceReviewCandidates(input, good);
  assert.equal(collected[0].evidence[0].sourceId, g.sourceId); assert.equal(collected[0].evidence[0].textHash, g.textHash);
  assert.equal(collected[0].evidence[0].kind, 'author-explicit');
  assert.equal(collected[0].hash, bookSourceReviewCandidateHash(good.candidates.map(p => ({ ...p, evidence: collected[0].evidence }))[0]));
  for (const ref of [
    { ...good.candidates[0].evidence[0], start: offset + 1, end: offset + 3 },
    { ...good.candidates[0].evidence[0], quote: 'é', end: offset + 1 },
    { ...good.candidates[0].evidence[0], grantId: 'old-unsupplied-window' },
    { ...good.candidates[0].evidence[0], start: 0, end: 2 },
  ]) assert.throws(() => validateBookSourceReviewSubmission(submission(input, { candidates: [proposal(input, { evidence: [ref] })] }), input));
  collected[0].evidence[0].quote = 'changed'; assert.equal(good.candidates[0].evidence[0].quote, 'e\u0301');
});

test('cross-part proposals cite separate exact original ranges without synthetic concatenated quotes', () => {
  const input = sourceInput(), first = input.scope.grants[0];
  const second = { ...first, id: 'next-window', start: first.end, end: first.end + 5, text: '且必须回信' };
  input.scope.grants.push(second); const bound = bind(input.scope);
  const good = submission(bound, { candidates: [proposal(bound, { question: '结尾是否寄信并回信？', evidence: [proposal(bound).evidence[0],
    { grantId: second.id, start: second.start, end: second.end, quote: second.text }] })] });
  assert.equal(collectBookSourceReviewCandidates(bound, good)[0].evidence.length, 2);
  good.candidates[0].evidence = [{ grantId: first.id, start: first.start, end: first.start + 7, quote: '𠮷她且必须回信' }];
  assert.throws(() => validateBookSourceReviewSubmission(good, bound), code('BOOK_SOURCE_REVIEW_EVIDENCE'));
});

test('part then two real reductions then parent classification preserve exact candidates', () => {
  const initial = sourceInput(), raw = submission(initial), original = collectBookSourceReviewCandidates(initial, raw);
  const reduced = nextInput(initial, raw), r1 = submission(reduced), second = nextInput(reduced, r1, 'source-reduce', 'result-2'), r2 = submission(second);
  const classified = nextInput(second, r2, 'source-classify', 'result-3'), r3 = submission(classified);
  assert.equal(r3.classification, 'issues-linked');
  assert.deepEqual(collectBookSourceReviewCandidates(classified, r3), original);
  assert.ok(Value.Check(bookSourceReviewSchema, r3));
  for (const result of [r1, r2, r3]) assert.equal(result.candidates.length, 0);
});

test('every dependency candidate survives reductions, including unavailable outputs and cross-child duplicates', () => {
  const input = sourceInput(), first = submission(input), reduced = nextInput(input, first);
  reduced.scope.dependencies.push({ ...structuredClone(reduced.scope.dependencies[0]), resultId: 'same-candidate-other-child' });
  const bound = bind(reduced.scope), good = submission(bound); assert.equal(good.retainedCandidateHashes.length, 1);
  assert.equal(collectBookSourceReviewCandidates(bound, good).length, 1);
  for (const retainedCandidateHashes of [[], [...good.retainedCandidateHashes, ...good.retainedCandidateHashes], [hashText('invented')]])
    assert.throws(() => validateBookSourceReviewSubmission({ ...good, retainedCandidateHashes }, bound), code('BOOK_SOURCE_REVIEW_CANDIDATE_LOST'));
  assert.throws(() => validateBookSourceReviewSubmission({ ...good, status: 'unavailable', retainedCandidateHashes: [] }, bound), code('BOOK_SOURCE_REVIEW_CANDIDATE_LOST'));
});

test('candidate text, criterion and exact quote cannot be rewritten under an inherited hash', () => {
  const input = sourceInput(), reduced = nextInput(input, submission(input));
  for (const field of ['question', 'criterion', 'rationale']) {
    const changed = structuredClone(reduced.scope); changed.dependencies[0].candidates[0][field] = field === 'criterion' ? 'style' : 'edited';
    assert.throws(() => validateBookSourceReviewInput(bind(changed)), code('BOOK_SOURCE_REVIEW_CANDIDATE_CHANGED'));
  }
  const changed = structuredClone(reduced.scope); changed.dependencies[0].candidates[0].evidence[0].sourceId = 'fake-original';
  assert.throws(() => validateBookSourceReviewInput(bind(changed)), code('BOOK_SOURCE_REVIEW_CANDIDATE_CHANGED'));
});

test('model cannot assign issue identity, requirement authority, provenance, coverage or final verdict', () => {
  const input = sourceInput(), good = submission(input);
  for (const field of ['issueId', 'origin', 'mandatory', 'inventoryItemIds', 'grants', 'coverageHash', 'verdict']) {
    assert.throws(() => validateBookSourceReviewSubmission({ ...good, [field]: true }, input));
    assert.throws(() => validateBookSourceReviewSubmission({ ...good, candidates: [{ ...good.candidates[0], [field]: true }] }, input));
  }
  assert.throws(() => validateBookSourceReviewSubmission({ ...good, candidates: [{ ...good.candidates[0], hash: hashText('model-id') }] }, input));
  assert.throws(() => validateBookSourceReviewSubmission({ ...good, candidates: [{ ...good.candidates[0], evidence: [{ ...good.candidates[0].evidence[0], kind: 'prose' }] }] }, input));
});

test('only parent classify can classify and no classification may waive retained candidates', () => {
  const input = sourceInput(), part = submission(input), reduced = nextInput(input, part);
  assert.throws(() => validateBookSourceReviewSubmission({ ...part, classification: 'issues-linked' }, input));
  assert.throws(() => validateBookSourceReviewSubmission({ ...part, purpose: 'source-classify' }, input), code('BOOK_SOURCE_REVIEW_SCOPE_CHANGED'));
  const parent = nextInput(reduced, submission(reduced), 'source-classify'), good = submission(parent);
  for (const classification of ['context-only', 'historical'])
    assert.throws(() => validateBookSourceReviewSubmission({ ...good, classification }, parent), code('BOOK_SOURCE_REVIEW_CANDIDATE_LOST'));
  assert.doesNotThrow(() => validateBookSourceReviewSubmission({ ...good, status: 'unavailable', classification: 'unavailable' }, parent));
});

test('required parent source cannot be assessed without an identified requirement', () => {
  const input = sourceInput(), empty = submission(input, { candidates: [] }), parent = nextInput(input, empty, 'source-classify');
  assert.throws(() => validateBookSourceReviewSubmission(submission(parent), parent), code('BOOK_SOURCE_REVIEW_REQUIRED_CANDIDATE'));
  assert.doesNotThrow(() => validateBookSourceReviewSubmission(submission(parent, { status: 'unavailable', classification: 'unavailable' }), parent));
  parent.scope.source.requiresIssue = false; const optional = bind(parent.scope);
  for (const classification of ['context-only', 'historical']) assert.doesNotThrow(() => validateBookSourceReviewSubmission(submission(optional, { classification }), optional));
  assert.throws(() => validateBookSourceReviewSubmission(submission(optional, { classification: 'issues-linked' }), optional));
});

test('image descriptions do not prove pixels and unavailable child cannot become assessed by reduction', () => {
  const initial = sourceInput(); initial.scope.source.requiresPixels = true; initial.scope.grants = []; const image = bind(initial.scope);
  const unavailable = submission(image); assert.doesNotThrow(() => validateBookSourceReviewSubmission(unavailable, image));
  assert.throws(() => validateBookSourceReviewSubmission({ ...unavailable, status: 'assessed' }, image), code('BOOK_SOURCE_REVIEW_UNAVAILABLE'));
  const parent = nextInput(image, unavailable, 'source-classify'); parent.scope.source.requiresPixels = false; const bound = bind(parent.scope);
  assert.throws(() => validateBookSourceReviewSubmission(submission(bound, { status: 'assessed', classification: 'context-only' }), bound), code('BOOK_SOURCE_REVIEW_UNAVAILABLE'));
});

test('all four criterion categories and inventory original kind remain explicit through reduction', () => {
  const input = sourceInput(); input.scope.grants[0].kind = 'inventory'; input.scope.source.origin = 'inferred-from-prose'; const bound = bind(input.scope);
  const output = submission(bound, { candidates: ['narrative', 'quantitative', 'global-negative', 'style'].map(criterion => proposal(bound, { criterion })) });
  const parent = nextInput(bound, output, 'source-classify'), collected = collectBookSourceReviewCandidates(parent, submission(parent));
  assert.deepEqual(collected.map(c => c.criterion), ['narrative', 'quantitative', 'global-negative', 'style']);
  assert.ok(collected.every(c => c.evidence[0].kind === 'inventory'));
});

test('part/dependency shapes, duplicate identities and fan-in are bounded', () => {
  const input = sourceInput(), reduced = nextInput(input, submission(input));
  for (const scope of [ { ...input.scope, part: null }, { ...input.scope, grants: [] }, { ...input.scope, dependencies: reduced.scope.dependencies },
    { ...reduced.scope, dependencies: [] }, { ...reduced.scope, part: input.scope.part },
    { ...reduced.scope, dependencies: [reduced.scope.dependencies[0], reduced.scope.dependencies[0]] },
    { ...reduced.scope, dependencies: Array.from({ length: 17 }, (_, i) => ({ ...reduced.scope.dependencies[0], resultId: `r-${i}` })) },
    { ...input.scope, grants: [input.scope.grants[0], input.scope.grants[0]] } ]) assert.throws(() => validateBookSourceReviewScope(scope));
});

test('full serialized JSON limits include escaping and UTF-8 bytes; originals are never truncated', () => {
  for (const [character, count] of [['中', 5], ['a', 8], ['\n', 8]]) {
    const input = sourceInput(), original = input.scope.grants[0]; input.scope.grants = Array.from({ length: count }, (_, i) => ({ ...original,
      id: `large-${i}`, start: i * 8000, end: (i + 1) * 8000, text: character.repeat(8000) }));
    assert.throws(() => buildBookSourceReviewPacket(bind(input.scope)), code('BOOK_REVIEW_PAYLOAD_TOO_LARGE'));
    assert.equal([...input.scope.grants[0].text].length, 8000);
  }
  const input = sourceInput(), base = proposal(input), output = submission(input, { candidates: Array.from({ length: 5 }, (_, i) => ({ ...base, question: `${i}${'中'.repeat(3999)}` })) });
  assert.throws(() => validateBookSourceReviewSubmission(output, input), code('BOOK_REVIEW_PAYLOAD_TOO_LARGE'));
});

test('candidate count ceilings reject overflow without dropping the 65th requirement', () => {
  const input = sourceInput(), base = collectBookSourceReviewCandidates(input, submission(input))[0], { hash: _old, ...body } = base;
  const candidates = Array.from({ length: 65 }, (_, i) => { const candidate = { ...body, title: `要求${i}` }; return { ...candidate, hash: bookSourceReviewCandidateHash(candidate) }; });
  const scope = { ...input.scope, purpose: 'source-reduce', part: null, dependencies: Array.from({ length: 5 }, (_, i) => ({ resultId: `r-${i}`,
    resultHash: hashText(`r-${i}`), purpose: 'source-part', status: 'assessed', summary: '分片要求', candidates: candidates.slice(i * 13, i * 13 + 13) })) };
  assert.throws(() => validateBookSourceReviewInput(bind(scope)), code('BOOK_REVIEW_PAYLOAD_TOO_LARGE'));
  scope.dependencies[4].candidates.pop(); const bound = bind(scope); validateBookSourceReviewInput(bound);
  assert.equal(collectBookSourceReviewCandidates(bound, submission(bound)).length, 64);
  assert.throws(() => validateBookSourceReviewSubmission(submission(bound, { candidates: [proposal(bound)] }), bound), code('BOOK_REVIEW_PAYLOAD_TOO_LARGE'));
  assert.throws(() => validateBookSourceReviewSubmission(submission(input, { candidates: Array.from({ length: 17 }, (_, i) => proposal(input, { title: String(i) })) }), input));
});

test('strict JSON rejects accessors, hidden/unknown keys, invalid Unicode, cycles and sparse arrays', () => {
  const input = sourceInput(); let invoked = 0;
  Object.defineProperty(input.scope.source, 'secret', { get() { invoked++; return 'hidden'; }, enumerable: true });
  assert.throws(() => validateBookSourceReviewInput(input)); assert.equal(invoked, 0);
  for (const mutate of [
    value => Object.defineProperty(value.scope, 'secret', { value: true, enumerable: false }),
    value => { value.scope[Symbol('hidden')] = true; },
    value => { value.scope.source.extra = undefined; },
    value => { value.scope.source.kind = '\ud800'; },
    value => { value.scope.grants[0].end = NaN; },
    value => { value.scope.dependencies = Array(1); },
    value => { value.scope.source.loop = value.scope; },
  ]) { const changed = sourceInput(); mutate(changed); assert.throws(() => validateBookSourceReviewInput(changed)); }
});

test('new proposals reject duplicate quotes and candidates, forged grants and overlong grapheme text', () => {
  const input = sourceInput(), good = submission(input), base = good.candidates[0];
  assert.throws(() => validateBookSourceReviewSubmission({ ...good, candidates: [base, base] }, input), code('BOOK_SOURCE_REVIEW_DUPLICATE_CANDIDATE'));
  assert.throws(() => validateBookSourceReviewSubmission({ ...good, candidates: [{ ...base, evidence: [base.evidence[0], base.evidence[0]] }] }, input));
  assert.throws(() => validateBookSourceReviewSubmission({ ...good, candidates: [{ ...base, question: 'e\u0301'.repeat(2001) }] }, input));
  const changed = sourceInput(); changed.scope.grants[0].basisHash = hashText('other-basis');
  assert.throws(() => validateBookSourceReviewInput(bind(changed.scope)));
  assert.equal(BOOK_SOURCE_REVIEW_LIMITS.dependencies, 16); assert.equal(BOOK_SOURCE_REVIEW_LIMITS.candidates, 64);
});
