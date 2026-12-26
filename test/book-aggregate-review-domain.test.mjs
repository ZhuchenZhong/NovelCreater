import assert from 'node:assert/strict';
import test from 'node:test';
import { Value } from 'typebox/value';
import { bookAggregateReviewSchema, buildBookAggregateReviewPacket, collectBookAggregateConcerns,
  validateBookAggregateReviewInput, validateBookAggregateReviewSubmission } from '../dist/book-closure/aggregate-review-domain.js';
import { bookAggregateSynthesisOperation, bookAggregateFinalOperation, bookAggregateReviewOperation } from '../dist/agent/book-aggregate-review-operation.js';
import { bookReviewOperationPacket } from '../dist/agent/book-review-operation.js';
import { aggregateInput, aggregateSubmission, bind, hash, currentIssue, nextAggregate, proseDependency, storedConcern } from './helpers/book-aggregate-review-domain-fixture.mjs';
const code = expected => error => error.code === expected;

for (const purpose of ['book-reduce', 'book-reconcile', 'book-final']) test(`${purpose} hashes the entire bounded fixed input and preserves exact raw quote`, () => {
  const input = aggregateInput(purpose), output = aggregateSubmission(input), packet = buildBookAggregateReviewPacket(input);
  assert.equal(packet.text, JSON.stringify(input)); assert.equal(packet.stage, purpose === 'book-final' ? 'final-review' : 'synthesis');
  assert.deepEqual(validateBookAggregateReviewSubmission(output, input), output); assert.equal(Value.Check(bookAggregateReviewSchema, output), true);
  const concerns = collectBookAggregateConcerns(input, output); assert.equal(concerns[0].evidence[0].quote, '𠮷她');
  assert.equal(concerns[0].evidence[0].textHash, input.scope.grants[0].textHash); assert.equal(concerns[0].evidence[0].kind, 'prose');
  concerns[0].detail = 'mutable copy'; assert.notEqual(output.concerns[0].detail, concerns[0].detail);
});
test('ordered dependencies reject reversed, overlapping, skipped and false full prefix ranges', () => {
  for (const change of [s => s.dependencies.reverse(), s => { s.dependencies[1] = proseDependency(0); s.dependencies[1].nodeId = 'duplicate-order'; },
    s => { s.dependencies[1] = proseDependency(2); s.sequence.end = 3; s.sequence.total = 3; }, s => { s.sequence.start = 1; }]) {
    const input = aggregateInput(); change(input.scope); assert.throws(() => validateBookAggregateReviewInput(bind(input.scope)));
  }
  const input = aggregateInput('book-final'); input.scope.sequence.total = 3;
  assert.throws(() => validateBookAggregateReviewInput(bind(input.scope)), code('BOOK_AGGREGATE_ORDER'));
});
test('observation assessed is never accepted as an aggregate judgement', () => {
  const input = aggregateInput(); assert.throws(() => validateBookAggregateReviewSubmission(aggregateSubmission(input, { verdict: 'assessed' }), input));
  input.scope.dependencies[0].verdict = 'complete'; assert.throws(() => validateBookAggregateReviewInput(bind(input.scope)));
});
test('zero issues still permit a concrete holistic problem without fabricated raw prose', () => {
  const input = aggregateInput(), output = aggregateSubmission(input); output.concerns[0].evidence = [];
  assert.deepEqual(validateBookAggregateReviewSubmission(output, input), output);
  assert.throws(() => validateBookAggregateReviewSubmission({ ...output, concerns: [] }, input), code('BOOK_AGGREGATE_FINDINGS_REQUIRED'));
  assert.deepEqual(validateBookAggregateReviewSubmission({ ...output, concerns: [], verdict: 'complete' }, input).concerns, []);
});
test('inherited concerns are preserved without model repetition and final cannot cover them', () => {
  const first = aggregateInput(), output = aggregateSubmission(first), input = nextAggregate(first, output);
  const final = aggregateSubmission(input, { concerns: [] }); const kept = collectBookAggregateConcerns(input, final);
  assert.deepEqual(kept, collectBookAggregateConcerns(first, output));
  assert.throws(() => validateBookAggregateReviewSubmission({ ...final, verdict: 'complete' }, input), code('BOOK_AGGREGATE_COMPLETION_BLOCKED'));
  assert.throws(() => validateBookAggregateReviewSubmission(aggregateSubmission(input), input), code('BOOK_AGGREGATE_DUPLICATE_CONCERN'));
  input.scope.dependencies[0].concerns = []; assert.throws(() => validateBookAggregateReviewInput(bind(input.scope)), code('BOOK_AGGREGATE_CONCERN_LOST'));
});
test('concern hashes, authority additions and exact Unicode evidence are immutable', () => {
  const input = aggregateInput();
  for (const change of [o => { o.concerns[0].evidence[0].quote = '吉她'; }, o => { o.concerns[0].evidence[0].grantId = 'unread'; },
    o => { o.concerns[0].evidence[0].start = 0; o.concerns[0].evidence[0].end = 2; }, o => { o.concerns[0].origin = 'author-explicit'; },
    o => { o.concerns[0].hash = hash('model id'); }, o => { o.concerns[0].mandatory = false; }]) {
    const output = aggregateSubmission(input); change(output); assert.throws(() => validateBookAggregateReviewSubmission(output, input));
  }
  const inherited = nextAggregate(input, aggregateSubmission(input)); inherited.scope.dependencies[0].concerns[0].detail += '篡改';
  assert.throws(() => validateBookAggregateReviewInput(bind(inherited.scope)), code('BOOK_AGGREGATE_CONCERN_CHANGED'));
});
test('only exact current unresolved issue heads can be findings; historical resolved heads cannot reopen by summary', () => {
  let input = aggregateInput(); input.scope.issueHeads = [currentIssue(input)]; input = bind(input.scope);
  const head = input.scope.issueHeads[0], finding = { issueId: head.issueId, version: head.version, hash: head.hash };
  assert.equal(validateBookAggregateReviewSubmission(aggregateSubmission(input, { concerns: [], existingFindings: [finding] }), input).existingFindings.length, 1);
  for (const changed of [{ ...finding, version: 2 }, { ...finding, hash: hash('changed') }, { ...finding, issueId: 'other' }])
    assert.throws(() => validateBookAggregateReviewSubmission(aggregateSubmission(input, { existingFindings: [changed] }), input), code('BOOK_AGGREGATE_FINDING_CHANGED'));
  input.scope.issueHeads = [currentIssue(input, 'resolved')]; input = bind(input.scope); const resolved = input.scope.issueHeads[0];
  assert.throws(() => validateBookAggregateReviewSubmission(aggregateSubmission(input, { existingFindings: [{ issueId: resolved.issueId, version: resolved.version, hash: resolved.hash }] }), input), code('BOOK_AGGREGATE_FINDING_CHANGED'));
});
test('final complete requires valid source coverage and cannot override unavailable child or current issue', () => {
  for (const change of [s => { s.hostChecks.sourceCoverageValid = false; }, s => { s.hostChecks.reasons = ['CLOSURE_AUTHOR_REQUIREMENT']; },
    s => { s.dependencies[0].assessment.status = 'unavailable'; s.dependencies[0].verdict = 'unavailable'; }, s => { s.issueHeads = [currentIssue({ scope: s })]; }]) {
    const input = aggregateInput('book-final'); change(input.scope); const bound = bind(input.scope);
    assert.throws(() => validateBookAggregateReviewSubmission(aggregateSubmission(bound, { verdict: 'complete', concerns: [] }), bound), code('BOOK_AGGREGATE_COMPLETION_BLOCKED'));
  }
});
test('reconcile page is bounded, explicit, nonempty unless both universes are empty', () => {
  const input = aggregateInput('book-reconcile'); input.scope.page.issueTotal = 1;
  assert.throws(() => validateBookAggregateReviewInput(bind(input.scope)));
  input.scope.issueHeads = [currentIssue(input)]; assert.doesNotThrow(() => validateBookAggregateReviewInput(bind(input.scope)));
  input.scope.page.issueOffset = 1; assert.throws(() => validateBookAggregateReviewInput(bind(input.scope)));
});
test('old long adopted observations and questions are never silently shortened', () => {
  let input = aggregateInput(); const summary = 'e\u0301'.repeat(2200); input.scope.dependencies[0].summary = summary; input.scope.dependencies[0].assessment.summary = summary;
  input = bind(input.scope); assert.equal(JSON.parse(buildBookAggregateReviewPacket(input).text).scope.dependencies[0].assessment.summary, summary);
  input = aggregateInput('book-reconcile'); const issue = currentIssue(input); issue.question = 'q'.repeat(50000); const { hash: _, ...body } = issue; issue.hash = hash(body);
  input.scope.issueHeads = [issue]; input.scope.page.issueTotal = 1; input = bind(input.scope);
  assert.equal(JSON.parse(buildBookAggregateReviewPacket(input).text).scope.issueHeads[0].question.length, 50000);
  issue.question = '中'.repeat(50000); const { hash: __, ...large } = issue; issue.hash = hash(large);
  assert.throws(() => buildBookAggregateReviewPacket(bind(input.scope)), code('BOOK_REVIEW_INPUT_LIMIT'));
});
test('complete serialized byte/codepoint caps reject oversized and silently omitted JSON', () => {
  for (const change of [s => { s.secret = undefined; }, s => { s.dependencies[0].summary = '\ud800'; },
    s => { Object.defineProperty(s, 'hidden', { value: true }); }, s => { s.dependencies[Symbol('extra')] = 1; }, s => { s.dependencies.push(s); }]) {
    const input = aggregateInput(); change(input.scope); assert.throws(() => validateBookAggregateReviewInput(input));
  }
  const input = aggregateInput(), output = aggregateSubmission(input); output.concerns = Array.from({ length: 16 }, (_, i) => ({ ...output.concerns[0], title: String(i), detail: '文'.repeat(4000) }));
  assert.throws(() => validateBookAggregateReviewSubmission(output, input), code('BOOK_REVIEW_PAYLOAD_TOO_LARGE'));
});
test('dependency and concern fan-in reject overflow rather than dropping context', () => {
  const input = aggregateInput(); input.scope.dependencies = Array.from({ length: 17 }, (_, i) => proseDependency(i)); input.scope.sequence = { start: 0, end: 17, total: 17 };
  assert.throws(() => validateBookAggregateReviewInput(bind(input.scope)));
  const first = aggregateInput(), reduced = nextAggregate(first, aggregateSubmission(first));
  const dep = reduced.scope.dependencies[0]; dep.concerns = Array.from({ length: 64 }, (_, i) => storedConcern({ title: `问题${i}`, detail: '待复核。', repair: 'revise', evidence: [] }));
  dep.assessment = { ...dep.assessment, concerns: [] }; const bound = bind(reduced.scope);
  assert.throws(() => validateBookAggregateReviewSubmission(aggregateSubmission(bound), bound), code('BOOK_REVIEW_PAYLOAD_TOO_LARGE'));
});
test('scope mutation, foreign purpose and caller supplied descriptor cannot select final authority', () => {
  const input = aggregateInput(), final = aggregateInput('book-final'); input.scope.hostChecks.sourceCoverageValid = false;
  assert.throws(() => validateBookAggregateReviewInput(input), code('BOOK_AGGREGATE_REVIEW_SCOPE_CHANGED'));
  assert.throws(() => bookReviewOperationPacket(bookAggregateFinalOperation, aggregateInput()));
  assert.throws(() => bookReviewOperationPacket(bookAggregateSynthesisOperation, final));
  assert.throws(() => bookReviewOperationPacket({ ...bookAggregateFinalOperation }, final));
  assert.equal(bookAggregateReviewOperation('book-final'), bookAggregateFinalOperation);
  assert.equal(bookAggregateReviewOperation('book-reconcile'), bookAggregateSynthesisOperation);
  assert.throws(() => bookAggregateReviewOperation('source-classify'));
  assert.throws(() => validateBookAggregateReviewSubmission({ ...aggregateSubmission(final), purpose: 'book-reduce' }, final), code('BOOK_AGGREGATE_REVIEW_SCOPE_CHANGED'));
});
