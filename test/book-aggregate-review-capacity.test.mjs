import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { aggregateFixture, aggregateSubmission, rawAggregate, finishAggregate } from './helpers/book-aggregate-review-fixture.mjs';
import { code, outcome, deliver } from './helpers/book-review-execution-fixture.mjs';

const limits = usage => ({ compressedBytes: usage.frameBytes, expandedBytes: usage.logicalBytes, totalRows: usage.rows,
  stagePages: usage.stagePages, recordBytes: usage.maxRecordBytes, tableRows: Math.max(...Object.values(usage.tableRows)) });
function inspect(f, run) { const db = new DatabaseSync(f.filename, { readOnly: true }); try { return run(db); } finally { db.close(); } }
const cost = (f, id) => inspect(f, db => JSON.parse(db.prepare('SELECT cost FROM capacity_book_review_channels WHERE request_id=?').get(id).cost));
const counts = f => inspect(f, db => Object.fromEntries(['book_review_requests', 'book_review_request_authorities', 'capacity_book_review_channels',
  'book_review_work_scopes', 'book_review_work_results', 'book_review_source_decisions', 'book_review_ledger_rounds', 'book_review_issue_versions', 'billing_requests']
  .map(table => [table, Number(db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE project_id=?`).get(f.project.id).n)])));
function closeSuccessful(f, started, submission, text = '') {
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, { ...rawAggregate(submission), text });
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
}
function onlyResult(value) {
  assert.equal(value.tableRows.book_review_work_results ?? 0, 1);
  for (const table of ['book_review_source_decisions', 'book_review_ledger_rounds', 'book_review_issue_versions', 'book_review_assessments'])
    assert.equal(value.tableRows[table] ?? 0, 0, table);
}
function advanceTo(f, purpose) {
  for (let count = 0; count < 100; count++) {
    const input = f.prepareAggregate(); assert(input);
    if (input.scope.purpose === purpose) return input;
    finishAggregate(f, f.beginAggregate(input), aggregateSubmission(input, count === 0 ? {
      verdict: 'needs-revision', concerns: [{ title: '整体衔接需要修订', detail: '受控机制输出，保留整体判断直到新稿复评。', repair: 'revise', evidence: [] }],
    } : {}));
  }
  assert.fail(`Fixture did not reach ${purpose}`);
}

test('V3 aggregate admission is atomic and its closed paid output retains one adopted-result slot across reopen', t => {
  const f = aggregateFixture(t), input = f.prepareAggregate(), before = f.usage(), original = counts(f);
  f.tight(limits(before.usage)); assert.throws(() => f.beginAggregate(input), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.deepEqual(counts(f), original); assert.deepEqual(f.usage().usage, before.usage);
  f.tight(undefined); const started = f.beginAggregate(input), reserved = f.usage();
  assert.equal(started.request.binding.version, 'book-review-request-v3'); onlyResult(cost(f, started.request.id));
  const submission = aggregateSubmission(input), ledgerHash = f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash;
  f.tight(limits(reserved.usage)); closeSuccessful(f, started, submission, '𠮷'.repeat(47000));
  assert.equal(cost(f, started.request.id).rows, 1);
  f.tight(limits(reserved.usage)); onlyResult(cost(f, started.request.id));
  f.store.saveBookAggregateReview(f.lease, started.request.id, submission);
  assert.equal(f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash, ledgerHash);
  assert.equal(cost(f, started.request.id).rows, 0);
  f.store.pauseBookReviewLease(f.lease, 'aggregate-adopted');
  const after = counts(f); assert.equal(after.book_review_work_results, original.book_review_work_results + 1);
  for (const table of ['book_review_ledger_rounds', 'book_review_source_decisions', 'book_review_issue_versions']) assert.equal(after[table], original[table], table);
  for (const key of ['frameBytes', 'logicalBytes', 'rows', 'stagePages']) assert(f.usage().usage[key] <= reserved.usage[key], key);
});

test('final review uses one result row and the existing stop reservation without manufacturing ledger decisions', t => {
  const f = aggregateFixture(t), input = advanceTo(f, 'book-final'), original = counts(f), started = f.beginAggregate(input), reserved = f.usage();
  assert.equal(started.request.binding.stage, 'final-review'); onlyResult(cost(f, started.request.id));
  assert.equal(f.store.getBillingRequest(started.request.id).snapshot.version, 'billing-request-v5');
  const submission = aggregateSubmission(input); f.tight(limits(reserved.usage)); closeSuccessful(f, started, submission);
  onlyResult(cost(f, started.request.id)); f.store.saveBookAggregateReview(f.lease, started.request.id, submission);
  f.store.pauseBookReviewLease(f.lease, 'book-needs-revision'); assert.equal(cost(f, started.request.id).rows, 0);
  const progress = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id);
  assert(progress.finalResultId); assert.equal(progress.finalVerdict, 'needs-revision'); assert.equal(progress.gateAllowed, false);
  const after = counts(f); assert.equal(after.book_review_work_results, original.book_review_work_results + 1);
  for (const table of ['book_review_ledger_rounds', 'book_review_source_decisions', 'book_review_issue_versions']) assert.equal(after[table], original[table], table);
  for (const key of ['frameBytes', 'logicalBytes', 'rows', 'stagePages']) assert(f.usage().usage[key] <= reserved.usage[key], key);
});

test('closed aggregate work blocks repurchase and the next host scope admits separately after adoption', t => {
  const f = aggregateFixture(t), input = f.prepareAggregate(), submission = aggregateSubmission(input);
  const first = f.beginAggregate(input); closeSuccessful(f, first, submission); onlyResult(cost(f, first.request.id));
  const ledgerHash = f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash;
  assert.throws(() => f.beginAggregate(input), code('BOOK_REVIEW_ADOPTION_REQUIRED'));
  const original = counts(f); f.store.saveBookAggregateReview(f.lease, first.request.id, submission);
  assert.equal(f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash, ledgerHash);
  assert.equal(cost(f, first.request.id).rows, 0);
  assert.equal(counts(f).book_review_work_scopes, original.book_review_work_scopes);
  f.tight(limits(f.usage().usage)); assert.throws(() => f.prepareAggregate(), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.equal(counts(f).book_review_work_scopes, original.book_review_work_scopes);
  f.tight(undefined); assert(f.prepareAggregate()); assert.equal(counts(f).book_review_work_scopes, original.book_review_work_scopes + 1);
});

test('paused V3 output keeps late observations and same-generation result capacity for a successor', t => {
  const f = aggregateFixture(t), input = f.prepareAggregate(), submission = aggregateSubmission(input), started = f.beginAggregate(input), reserved = f.usage();
  deliver(f, started); f.tight(limits(reserved.usage)); f.store.pauseBookReviewLease(f.lease, 'stop-aggregate');
  assert.equal(cost(f, started.request.id).tableRows.book_review_work_results, 1);
  assert.equal(cost(f, started.request.id).tableRows.billing_observations, 128);
  const raw = { ...rawAggregate(submission), text: '𠮷'.repeat(47000) }; f.store.recordReceivedBookReviewOutput(started.ticket, raw);
  for (let index = 0; index < 128; index++) f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', actualModel: `aggregate-${index}`, usage: outcome.usage });
  assert.throws(() => f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', actualModel: 'aggregate-overflow', usage: outcome.usage }), code('BILLING_OBSERVATION_LIMIT'));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.equal(cost(f, started.request.id).rows, 1); assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, raw);
  assert.throws(() => f.store.saveBookAggregateReview(f.lease, started.request.id, submission), code('BOOK_REVIEW_LEASE_LOST'));
  // Resume/claim events require their own capacity; the paid result stays reserved.
  assert.throws(() => f.store.resumeBookReviewTask(f.project.id, f.task.id), code('PROJECT_CAPACITY_EXCEEDED'));
  f.tight(undefined); f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  const recovered = f.store.getBookReviewRecoverableResult(f.lease, { scopeId: input.scopeId }); assert.equal(recovered.kind, 'aggregate');
  assert.throws(() => f.store.saveBookAggregateReview(f.lease, recovered.requestId, recovered.submission), code('BOOK_REVIEW_LEASE_LOST'));
  f.store.adoptRecoveredBookReviewResult(f.lease, { scopeId: input.scopeId }); assert.equal(cost(f, started.request.id).rows, 0);
});

test('restoring before aggregate preparation releases the domain slot while late V5 costs and raw fit retained capacity', t => {
  const f = aggregateFixture(t), before = f.store.exportProjectBackup(f.project.id), input = f.prepareAggregate(), submission = aggregateSubmission(input), started = f.beginAggregate(input);
  deliver(f, started); f.store.pauseBookReviewLease(f.lease, 'restore-before-aggregate');
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  assert.equal(cost(f, started.request.id).tableRows.book_review_work_results ?? 0, 0); f.tight(limits(f.usage().usage));
  const raw = { ...rawAggregate(submission), text: '𠮷'.repeat(47000) }; f.store.recordReceivedBookReviewOutput(started.ticket, raw);
  f.store.observeBookReviewRequest(started.ticket, { source: 'response-header', generationId: 'gen-late-aggregate' });
  const reconciliation = f.store.beginBillingReconciliation(started.request.id, 1);
  f.store.finishBillingReconciliation(reconciliation, { source: 'generation', generationId: 'gen-late-aggregate', cost: { currency: 'USD', amount: '0.01' }, usage: outcome.usage });
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.equal(cost(f, started.request.id).rows, 0); assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, raw);
  const bill = f.store.getBillingRequest(started.request.id); assert.equal(bill.snapshot.version, 'billing-request-v5');
  assert.equal(bill.subject.scopePurpose, input.scope.purpose); assert.equal(bill.cost.amount, '0.01');
  assert.throws(() => f.store.saveBookAggregateReview(f.lease, started.request.id, submission), code('BOOK_REVIEW_LEASE_LOST'));
});
