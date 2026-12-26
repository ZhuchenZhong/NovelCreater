import assert from 'node:assert/strict';
import test from 'node:test';
import { Value } from 'typebox/value';
import { bookAggregateFinalReviewSchema, bookAggregateReviewSchema, validateBookAggregateReviewInput, validateBookAggregateReviewSubmission,
  collectBookAggregateConcerns } from '../dist/book-closure/aggregate-review-domain.js';
import { bookAggregateFinalOperation, bookAggregateSynthesisOperation } from '../dist/agent/book-aggregate-review-operation.js';
import { aggregateInput, aggregateSubmission, bind, currentIssue, hash, nextAggregate, withRepairContext, repairPlanFor } from './helpers/book-aggregate-review-domain-fixture.mjs';
const code = expected => error => error.code === expected;
function planned(verdict = 'needs-revision', action) {
  const input = withRepairContext(), output = aggregateSubmission(input, { verdict }); output.repairPlan = repairPlanFor(input, output, action);
  return { input, output };
}
test('needs-writing may select revision of an existing chapter with a fully bound plan', () => {
  const { input, output } = planned('needs-writing', { kind: 'revision', startChapter: 2 });
  const checked = validateBookAggregateReviewSubmission(output, input);
  assert.equal(checked.repairPlan.action.kind, 'revision'); assert.equal(checked.repairPlan.action.startChapter, 2);
  assert.equal(Value.Check(bookAggregateFinalReviewSchema, output), true); assert.equal(Value.Check(bookAggregateReviewSchema, output), false);
  assert.ok(bookAggregateFinalOperation.schema.properties.repairPlan); assert.equal(bookAggregateSynthesisOperation.schema.properties.repairPlan, undefined);
  checked.repairPlan.instruction = 'copy'; assert.notEqual(checked.repairPlan.instruction, output.repairPlan.instruction);
});
test('append uses explicit host-bounded chapter count, independent from verdict wording', () => {
  for (const verdict of ['needs-writing', 'needs-revision']) {
    const { input, output } = planned(verdict, { kind: 'append', chapters: 3 });
    assert.equal(validateBookAggregateReviewSubmission(output, input).repairPlan.action.chapters, 3);
  }
  const { input, output } = planned('needs-writing', { kind: 'append', chapters: 3 }); input.scope.repairContext.maxAppendChapters = 2;
  const bound = bind(input.scope); output.scopeHash = bound.scopeHash; output.scopeId = bound.scopeId;
  assert.throws(() => validateBookAggregateReviewSubmission(output, bound), code('BOOK_REPAIR_ACTION_INVALID'));
});
test('all current unresolved issue references are required even when not repeated in existingFindings', () => {
  const { input, output } = planned(); input.scope.repairContext.issues = [{ issueId: 'unseen-in-findings', version: 2, hash: hash('actual current head') }];
  const bound = bind(input.scope); output.scopeId = bound.scopeId; output.scopeHash = bound.scopeHash; output.repairPlan = repairPlanFor(bound, output);
  assert.deepEqual(validateBookAggregateReviewSubmission(output, bound).repairPlan.issues, bound.scope.repairContext.issues);
  for (const issues of [[], [{ ...output.repairPlan.issues[0], version: 1 }], [{ ...output.repairPlan.issues[0], hash: hash('stale') }],
    [...output.repairPlan.issues, { issueId: 'foreign', version: 1, hash: hash('foreign') }], [output.repairPlan.issues[0], output.repairPlan.issues[0]]])
    assert.throws(() => validateBookAggregateReviewSubmission({ ...output, repairPlan: { ...output.repairPlan, issues } }, bound));
});
test('inherited concerns and newly proposed final concerns have complete independent references', () => {
  const first = aggregateInput(), prior = aggregateSubmission(first), input = withRepairContext(nextAggregate(first, prior));
  const output = aggregateSubmission(input); output.concerns[0].title = '最后一场仍需铺垫'; output.repairPlan = repairPlanFor(input, output);
  assert.equal(output.repairPlan.concernHashes.length, 1); assert.deepEqual(output.repairPlan.newConcernIndices, [0]);
  assert.equal(collectBookAggregateConcerns(input, output).length, 2);
  for (const change of [p => { p.concernHashes = []; }, p => { p.concernHashes = [hash('invented')]; }, p => { p.concernHashes.push(p.concernHashes[0]); },
    p => { p.newConcernIndices = []; }, p => { p.newConcernIndices = [1]; }, p => { p.newConcernIndices = [0, 0]; }]) {
    const changed = structuredClone(output); change(changed.repairPlan); assert.throws(() => validateBookAggregateReviewSubmission(changed, input));
  }
});
test('historical final submissions without plan/context remain valid but no plan is synthesized', () => {
  const input = aggregateInput('book-final'), output = aggregateSubmission(input), checked = validateBookAggregateReviewSubmission(output, input);
  assert.equal(Object.hasOwn(checked, 'repairPlan'), false); assert.equal(Object.hasOwn(input.scope, 'repairContext'), false);
  const current = withRepairContext(); assert.equal(Object.hasOwn(validateBookAggregateReviewSubmission(aggregateSubmission(current), current), 'repairPlan'), false);
  output.repairPlan = repairPlanFor(withRepairContext(input), output);
  assert.throws(() => validateBookAggregateReviewSubmission(output, input), code('BOOK_REPAIR_CONTEXT_REQUIRED'));
});
test('repair plans are rejected outside final write/revise judgements', () => {
  for (const purpose of ['book-reduce', 'book-reconcile']) {
    const input = aggregateInput(purpose), output = aggregateSubmission(input); output.repairPlan = planned().output.repairPlan;
    assert.throws(() => validateBookAggregateReviewSubmission(output, input), code('BOOK_REPAIR_PLAN_NOT_ALLOWED'));
  }
  for (const verdict of ['complete', 'unavailable', 'assessed']) {
    const { input, output } = planned(); output.verdict = verdict;
    assert.throws(() => validateBookAggregateReviewSubmission(output, input));
  }
});
test('repair action has exact keys and cannot let a model assign candidate identities or invalid chapter bounds', () => {
  for (const action of [{ kind: 'revision', startChapter: 0 }, { kind: 'revision', startChapter: 4 }, { kind: 'revision', startChapter: 1.5 },
    { kind: 'revision', startChapter: 1, expectedCandidateId: 'model-created-candidate' }, { kind: 'append', chapters: 0 }, { kind: 'append', chapters: 101 },
    { kind: 'append', chapters: 1, startChapter: 1 }, { kind: 'delete', startChapter: 1 }]) {
    const { input, output } = planned(); output.repairPlan.action = action; assert.throws(() => validateBookAggregateReviewSubmission(output, input));
  }
});
test('scope repair context cannot omit a supplied unresolved head, include a supplied resolved head, or change identities', () => {
  for (const disposition of ['open', 'unavailable', 'resolved']) {
    const input = aggregateInput('book-final'); input.scope.issueHeads = [currentIssue(input, disposition)]; const bound = withRepairContext(input);
    assert.doesNotThrow(() => validateBookAggregateReviewInput(bound));
    if (disposition === 'resolved') { const head = bound.scope.issueHeads[0]; bound.scope.repairContext.issues = [{ issueId: head.issueId, version: head.version, hash: head.hash }]; }
    else bound.scope.repairContext.issues = [];
    assert.throws(() => validateBookAggregateReviewInput(bind(bound.scope)), code('BOOK_REPAIR_TARGETS_CHANGED'));
  }
});
test('repair context alone prevents complete when a full unresolved target was not in the local findings projection', () => {
  const input = withRepairContext(); input.scope.repairContext.issues = [{ issueId: 'required', version: 1, hash: hash('required') }]; const bound = bind(input.scope);
  assert.throws(() => validateBookAggregateReviewSubmission(aggregateSubmission(bound, { verdict: 'complete', concerns: [] }), bound), code('BOOK_AGGREGATE_COMPLETION_BLOCKED'));
});
test('repair context is final-only, fully hashed, bounded and without a chapter candidate list', () => {
  const input = withRepairContext(); input.scope.repairContext.chapterCount = 4;
  assert.throws(() => validateBookAggregateReviewInput(input), code('BOOK_AGGREGATE_REVIEW_SCOPE_CHANGED'));
  for (const change of [s => { s.purpose = 'book-reduce'; }, s => { s.repairContext.chapters = []; }, s => { s.repairContext.chapterCount = 0; },
    s => { s.repairContext.maxAppendChapters = 101; }, s => { s.repairContext.issues = Array.from({ length: 129 }, (_, i) => ({ issueId: `i${i}`, version: 1, hash: hash(i) })); }]) {
    const value = withRepairContext(); change(value.scope); assert.throws(() => validateBookAggregateReviewInput(bind(value.scope)));
  }
});
test('repair reason/instruction use Unicode codepoint caps and reject hidden/coerced fields', () => {
  for (const change of [p => { p.reason = ' '; }, p => { p.instruction = 'e\u0301'.repeat(2001); }, p => { p.reason = '中'.repeat(2001); },
    p => { p.instruction = '\ud800'; }, p => { p.optional = undefined; }, p => { Object.defineProperty(p, 'hidden', { value: true }); },
    p => { p.newConcernIndices[Symbol('hidden')] = 1; }]) {
    const { input, output } = planned(); change(output.repairPlan); assert.throws(() => validateBookAggregateReviewSubmission(output, input));
  }
});
test('coverage reference order may change without permitting a missing or extra target', () => {
  const input = withRepairContext(); input.scope.repairContext.issues = [1, 2].map(i => ({ issueId: `issue-${i}`, version: 1, hash: hash(i) }));
  const bound = bind(input.scope), output = aggregateSubmission(bound); output.concerns.push({ ...output.concerns[0], title: '另一个待修问题' });
  output.repairPlan = repairPlanFor(bound, output); output.repairPlan.issues.reverse(); output.repairPlan.newConcernIndices.reverse();
  assert.doesNotThrow(() => validateBookAggregateReviewSubmission(output, bound));
});
