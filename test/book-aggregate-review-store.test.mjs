import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { aggregateFixture, aggregateSubmission, finishAggregate } from './helpers/book-aggregate-review-fixture.mjs';
import { sourceFixture, drainSources } from './helpers/book-source-review-fixture.mjs';
import { metadata, seal } from './helpers/book-review-execution-fixture.mjs';
import { findingsFor } from './helpers/book-review-synthesis-fixture.mjs';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';

const complete = input => aggregateSubmission(input, { verdict: 'complete', concerns: [], existingFindings: [], summary: '受控响应：这一稿本的本次评审通过；不证明真实文学质量。' });
function drain(f, submit = complete) {
  const seen = [];
  for (;;) {
    const input = f.store.prepareNextBookAggregateReview(f.lease, f.run.id); if (!input) return seen;
    const started = f.store.beginBookAggregateReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
    const result = finishAggregate(f, started, submit(input)); seen.push({ input, started, result });
  }
}

test('whole-book review adopts real pages, reconcile and final requests while preserving the original assessed leaves', { timeout: 60000 }, t => {
  const f = aggregateFixture(t), before = f.store.getBookReviewSynthesisProgress(f.project.id, f.run.id), seen = drain(f);
  assert.ok(seen.some(item => item.input.scope.purpose === 'book-reconcile'));
  const final = seen.at(-1); assert.equal(final.input.scope.purpose, 'book-final');
  assert.equal(final.started.request.binding.version, 'book-review-request-v3'); assert.equal(final.started.request.binding.stage, 'final-review');
  assert.equal(final.input.scope.version, 'book-aggregate-review-scope-v5');
  const originals = f.store.listBookReviewAssessments(f.project.id, f.task.id, { limit: 100 }).items
    .filter(item => f.units.some(unit => unit.kind === 'prose' && unit.id === item.unitId));
  assert.equal(originals.length, f.units.filter(unit => unit.kind === 'prose').length);
  for (const original of originals) {
    assert.equal(original.assessment.status, 'assessed', 'document reading cannot upgrade the original observation to a book verdict');
    const pages = seen.filter(item => item.input.scope.documentPage?.manifest.source.sourceId === original.id);
    assert(pages.length > 0); assert.equal(pages.length, pages[0].input.scope.documentPage.manifest.pageCount);
    const raw = f.store.getReceivedBookReviewOutput(f.project.id, original.requestId).raw;
    assert.equal(pages.map(item => item.input.scope.documentPage.page.text).join(''), raw.toolCalls[0].arguments);
    const projection = final.input.scope.dependencies.find(dep => dep.assessment.version === 'book-review-document-projection-v1'
      && dep.assessment.manifest.source.sourceId === original.id);
    assert(projection); assert.equal(projection.assessment.manifest.source.sourceHash, original.hash);
    assert.equal(projection.nodeId, `book-aggregate-node-${pages.at(-1).result.id}`);
    assert.equal(projection.verdict, 'complete');
  }
  assert.deepEqual(final.input.scope.sequence, { start: 0, end: f.units.filter(unit => unit.kind === 'prose').length, total: f.units.filter(unit => unit.kind === 'prose').length });
  const progress = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id);
  assert.equal(progress.finalVerdict, 'complete'); assert.equal(progress.gateAllowed, true); assert.deepEqual(progress.gateReasons, []);
  assert.equal(progress.finalResultId, final.result.id); assert.equal(progress.current, true);
  assert.deepEqual(f.store.getBookReviewSynthesisProgress(f.project.id, f.run.id), before, 'aggregate concerns do not silently mutate the issue ledger');
  const archive = f.store.exportProjectBackup(f.project.id), target = f.open();
  assert.equal(JSON.parse(archive).schema, PROJECT_BACKUP_SCHEMA_VERSION); target.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(target.getBookAggregateReviewProgress(f.project.id, f.run.id), progress);
});

test('an aggregate concern is retained through final review and cannot be cleared by a later summary', { timeout: 60000 }, t => {
  const f = aggregateFixture(t); let added = false;
  const seen = drain(f, input => {
    if (!added) { added = true; return aggregateSubmission(input, { verdict: 'needs-revision', concerns: [
      { title: '整书节奏仍需修订', detail: '根据前后评述，高潮前的情绪转变过快；这是受控整体判断。', repair: 'revise', evidence: [] },
    ] }); }
    const inherited = input.scope.targets.concernCount > 0;
    return aggregateSubmission(input, { verdict: inherited ? 'needs-revision' : 'complete', concerns: [], existingFindings: [] });
  });
  const final = seen.at(-1); assert.equal(final.result.submission.concerns.length, 0);
  assert.equal(final.input.scope.targets.concernCount, 1);
  assert(final.input.scope.dependencies.every(dep => dep.concerns.length === 0), 'V3 does not repeat the full inherited concern body');
  const original = seen.find(item => item.result.submission.concerns.length);
  assert.equal(original.result.submission.concerns[0].title, '整书节奏仍需修订');
  const retained = JSON.parse(f.store.exportProjectBackup(f.project.id)).rows.book_review_work_results.find(row => row.id === original.result.id);
  assert.deepEqual(JSON.parse(retained.payload).concerns, original.result.submission.concerns, 'the exact original producer remains in the replayable history');
  const progress = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id);
  assert.equal(progress.gateAllowed, false); assert.equal(progress.finalVerdict, 'needs-revision');
  assert.ok(progress.gateReasons.includes('CLOSURE_REVIEW_CONCERNS_UNRESOLVED'));
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('all open current heads reach assigned reconciliation pages and block final completion', { timeout: 60000 }, t => {
  const f = aggregateFixture(t, { makeFindings: findingsFor }), seen = drain(f, input => aggregateSubmission(input));
  const heads = f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items;
  assert.ok(heads.length > 0);
  const assigned = seen.filter(item => item.input.scope.purpose === 'book-reconcile').flatMap(item => item.input.scope.issueHeads);
  assert.deepEqual(assigned.map(item => item.issueId).sort(), heads.map(item => item.issueId).sort());
  const progress = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id);
  assert.equal(progress.gateAllowed, false); assert.ok(progress.gateReasons.includes('CLOSURE_ISSUES_OPEN'));
});

test('final results, dependency order and historical raw output are independently required by archive replay', { timeout: 60000 }, t => {
  const f = aggregateFixture(t); drain(f);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  for (const mutate of [value => {
    const scope = value.rows.book_review_work_scopes.find(row => row.purpose === 'book-final'), payload = JSON.parse(scope.payload);
    payload.dependencies.reverse(); scope.payload = JSON.stringify(payload); scope.hash = hash(payload);
  }, value => { value.rows.book_review_received_outputs = value.rows.book_review_received_outputs.filter(row => JSON.parse(row.binding).version !== 'book-review-request-v3'); },
  value => { const result = value.rows.book_review_work_results.find(row => JSON.parse(row.payload).purpose === 'book-final');
    const payload = JSON.parse(result.payload); payload.summary = '伪造通过理由'; result.payload = JSON.stringify(payload); result.hash = hash(payload); },
  value => { value.rows.book_review_source_decisions.pop(); }]) {
    const changed = structuredClone(archive); mutate(changed);
    assert.throws(() => f.store.inspectProjectBackup(seal(changed)), error => error.code === 'INVALID_BACKUP');
  }
  const db = new DatabaseSync(f.filename);
  try {
    const result = archive.rows.book_review_work_results.find(row => JSON.parse(row.payload).purpose === 'book-final');
    db.prepare('DELETE FROM book_review_received_outputs WHERE request_id=?').run(result.request_id);
    assert.throws(() => f.store.getBookAggregateReviewProgress(f.project.id, f.run.id), error => error.code === 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  } finally { db.close(); }
});

test('aggregate cannot start before source completion and globally excludes other pending model scopes', { timeout: 60000 }, t => {
  const f = sourceFixture(t);
  assert.throws(() => f.store.prepareNextBookAggregateReview(f.lease, f.run.id), error => error.code === 'BOOK_SOURCE_REVIEW_INCOMPLETE');
  drainSources(f);
  const input = f.store.prepareNextBookAggregateReview(f.lease, f.run.id); assert.ok(input);
  assert.throws(() => f.store.prepareNextBookSourceReview(f.lease, f.run.id), error => error.code === 'BOOK_REVIEW_PENDING_WORK');
  assert.throws(() => f.store.prepareNextBookIssueReview(f.lease, f.run.id), error => error.code === 'BOOK_REVIEW_PENDING_WORK');
  assert.deepEqual(f.store.prepareNextBookAggregateReview(f.lease, f.run.id), input);
});

test('seventeen prose units are reduced in contiguous reader order with no omitted first or last segment', { timeout: 120000 }, t => {
  const f = aggregateFixture(t, { sourceText: '天亮以后，她终于把那封信交给弟弟。'.repeat(100),
    readingLimits: { maxTextCodePoints: 100, maxPayloadCodePoints: 4000, maxPayloadBytes: 16000, maxRanges: 1 } });
  const proseCount = f.units.filter(unit => unit.kind === 'prose').length; assert.ok(proseCount >= 17);
  const seen = drain(f), reduce = seen.filter(item => item.input.scope.purpose === 'book-reduce'); assert.ok(reduce.length > 0);
  for (const item of seen.filter(item => item.input.scope.purpose !== 'book-reconcile')) {
    const ranges = item.input.scope.dependencies.flatMap(dep => dep.order ? [dep.order] : []);
    ranges.slice(1).forEach((range, index) => assert.equal(range.start, ranges[index].end));
  }
  assert.deepEqual(seen.at(-1).input.scope.sequence, { start: 0, end: proseCount, total: proseCount });
  assert.equal(f.store.getBookAggregateReviewProgress(f.project.id, f.run.id).gateAllowed, true);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('an adopted final review becomes historical when the current manuscript policy changes', { timeout: 60000 }, t => {
  const f = aggregateFixture(t); drain(f);
  const before = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id); assert.equal(before.gateAllowed, true);
  f.store.updatePolicy(f.project.id, { ...f.project.policy, version: `${f.project.policy.version}-changed` });
  const after = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id);
  assert.equal(after.finalResultId, before.finalResultId); assert.equal(after.finalVerdict, 'complete');
  assert.equal(after.current, false); assert.equal(after.gateAllowed, false); assert.ok(after.gateReasons.includes('BOOK_REVIEW_SOURCE_CHANGED'));
  assert.throws(() => f.store.prepareNextBookAggregateReview(f.lease, f.run.id), error => error.code === 'BOOK_REVIEW_SOURCE_CHANGED');
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});
