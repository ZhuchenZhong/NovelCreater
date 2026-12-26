import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceFixture, drainSources, sourceSubmission, rawSource, finishSource } from './helpers/book-source-review-fixture.mjs';
import { issueFixture, assessment, finishIssue, navigation, rawIssue } from './helpers/book-issue-review-fixture.mjs';
import { aggregateSubmission, finishAggregate } from './helpers/book-aggregate-review-fixture.mjs';
import { metadata, deliver, outcome, code, seal } from './helpers/book-review-execution-fixture.mjs';
import { BookReviewWorker } from '../dist/book-closure/worker.js';
import { buildBookIssueReviewPacket } from '../dist/book-closure/issue-review-domain.js';
import { buildBookSourceReviewPacket } from '../dist/book-closure/source-review-domain.js';

const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)])) : value;
const begin = (f, input) => f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
function adopt(f, input, extra = {}) { return finishIssue(f, begin(f, input), assessment(input, extra)); }
function resume(f) {
  const task = f.store.getBookReviewTask(f.project.id, f.task.id);
  f.store.configureBookReviewExecution(f.project.id, f.task.id, { connectionId: metadata.connectionId, budget: f.budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
}
function forkPendingIssue(f, input) {
  const fork = { ...f, store: f.open() };
  fork.store.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' });
  resume(fork);
  assert.deepEqual(fork.store.prepareNextBookIssueReview(fork.lease, fork.run.id), input);
  return fork;
}
function rejectPaid(f, input, submission, expected, retryCode = 'BOOK_REVIEW_RECOVERY_UNAVAILABLE') {
  const started = begin(f, input), ledger = f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash;
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, rawIssue(submission));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.throws(() => f.store.saveBookIssueReview(f.lease, started.request.id, submission), code(expected));
  assert.equal(f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash, ledger);
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, rawIssue(submission));
  assert.equal(f.store.getBillingRequest(started.request.id).status, 'succeeded');
  const usage = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage;
  assert.throws(() => begin(f, input), code(retryCode));
  assert.deepEqual(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage, usage);
  return started;
}

test('a real long leaf issue is read through every V2 original page, restored midway, and reaches actual aggregate V5 final', { timeout: 180000 }, t => {
  // Leaf-v1 intentionally retains its historical grapheme schema. This is a
  // legal adopted statement, not a manufactured ledger row or enlarged limit.
  const question = `尚未说明的选择：汉${'\uFE0F'.repeat(41000)}。`;
  assert(Buffer.byteLength(question) > 120000); let emitted = false;
  const f = sourceFixture(t, { executionBudget: { maxRequests: 500, unknownUsagePolicy: 'allow-with-request-cap' }, makeFindings: request => {
    if (emitted || request.binding.input.payload.version !== 'book-reading-unit-v1') return [];
    emitted = true; const range = request.binding.input.payload.ranges[0];
    return [{ kind: 'reader-promise', severity: 'concern', statement: question, evidence: [{ sourceId: range.candidateId,
      sourceHash: range.textHash, start: range.start, end: range.start + 4, quote: [...range.text].slice(0, 4).join('') }] }];
  } });
  drainSources(f);
  const original = f.store.listBookReviewIssueHeads(f.project.id, f.run.id, { limit: 100 }).items.find(issue => issue.question === question);
  assert(original, 'the long original must be adopted through a real leaf import');
  const baseline = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests;
  const seen = [], documents = []; let restored = false;
  for (let index = 0; index < 100; index++) {
    let input = f.store.prepareNextBookIssueReview(f.lease, f.run.id); if (!input) break;
    assert.equal(input.scope.version, 'book-issue-review-scope-v2');
    assert(Buffer.byteLength(JSON.stringify(input)) <= 120000); assert([...JSON.stringify(input)].length <= 60000);
    if (input.scope.issue.issueId === original.issueId && input.scope.page?.kind === 'issue-document') {
      const page = input.scope.page.page; documents.push(page);
      assert.equal(page.text, [...JSON.stringify(canonical(original))].slice(page.start, page.end).join(''));
      if (page.index === 2) {
        const before = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests;
        const serialized = f.store.exportProjectBackup(f.project.id), target = f.open();
        target.restoreProjectBackup(serialized, { mode: 'import' }); f.store = target; resume(f);
        const resumed = f.store.prepareNextBookIssueReview(f.lease, f.run.id); assert.deepEqual(resumed, input); input = resumed;
        assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, before); restored = true;
      }
    }
    const started = begin(f, input), submission = assessment(input), saved = finishIssue(f, started, submission);
    seen.push({ input, started, saved });
    assert.equal(f.store.getBillingRequest(started.request.id).snapshot.version, 'billing-request-v4');
    assert.equal(f.store.getBillingRequest(started.request.id).subject.stage, 'issue-review');
    assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, rawIssue(submission));
    assert(index < 99);
  }
  assert(restored); assert(documents.length > 1);
  assert.equal(documents.map(page => page.text).join(''), JSON.stringify(canonical(original)));
  const progress = f.store.getBookIssueReviewProgress(f.project.id, f.run.id);
  assert.equal(progress.assessedIssues, progress.issueCount); assert.equal(progress.navigationRequests, 0);
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, baseline + seen.length);
  const head = f.store.listBookReviewIssueHeads(f.project.id, f.run.id, { limit: 100 }).items.find(issue => issue.issueId === original.issueId);
  assert.equal(head.version, 2); assert.equal(head.question, question);
  const afterIssues = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const finalPage = seen.findLast(item => item.input.scope.issue.issueId === original.issueId && item.input.scope.phase !== 'decision');
  const missing = structuredClone(afterIssues);
  missing.rows.book_review_work_results = missing.rows.book_review_work_results.filter(row => row.id !== finalPage.saved.id);
  assert.throws(() => f.store.inspectProjectBackup(seal(missing)), code('INVALID_BACKUP'));
  const aggregate = [], aggregatePages = [];
  for (let index = 0; index < 150; index++) {
    const input = f.store.prepareNextBookAggregateReview(f.lease, f.run.id); if (!input) break;
    assert.equal(input.scope.version, 'book-aggregate-review-scope-v5');
    const page = input.scope.issueDocumentPage;
    if (page?.issue.issueId === original.issueId) aggregatePages.push(page.page);
    const started = f.store.beginBookAggregateReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
    finishAggregate(f, started, aggregateSubmission(input)); aggregate.push(input); assert(index < 149);
  }
  assert(aggregatePages.length > 1); assert.equal(aggregatePages.map(page => page.text).join(''), JSON.stringify(head));
  assert(aggregate.some(input => input.scope.purpose === 'book-reconcile' && !input.scope.issueDocumentPage));
  assert.equal(aggregate.at(-1).scope.purpose, 'book-final');
  const final = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id);
  assert(final.finalResultId); assert.equal(final.gateAllowed, false);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
  t.diagnostic(JSON.stringify({ questionCodePoints: [...question].length, questionBytes: Buffer.byteLength(question),
    originalPages: documents.length, issueRequests: seen.length, aggregateIssuePages: aggregatePages.length, aggregateRequests: aggregate.length,
    maximumIssueInputBytes: Math.max(...seen.map(item => Buffer.byteLength(JSON.stringify(item.input)))), finalVerdict: final.finalVerdict }));
});

test('pending original evidence is cleared only by a real revisit and unavailable remains sticky through later ready pages', t => {
  const f = issueFixture(t), first = f.preparePage();
  const firstResult = adopt(f, first, { status: 'needs-evidence', summary: '第一页仍需核实后文兑现。' });
  let decision = f.prepare(); assert.equal(decision.scope.coverage.pendingCount, 1);
  assert.equal(decision.scope.focus.originalPageIndex, 0); assert.equal(decision.scope.focus.lastResult.resultId, firstResult.id);
  rejectPaid(forkPendingIssue(f, decision), decision, assessment(decision, { disposition: 'resolved' }), 'BOOK_ISSUE_REVIEW_PENDING_EVIDENCE');
  finishIssue(f, begin(f, decision), navigation(decision, 'revisit', { originalPageIndex: 0 }));
  const revisited = f.preparePage(); assert.equal(revisited.scope.page.index, 0);
  adopt(f, revisited, { status: 'unavailable', summary: '本页仍无法作出判定。' });
  decision = f.prepare(); assert.equal(decision.scope.coverage.pendingCount, 1); assert.equal(decision.scope.coverage.unavailableCount, 1);
  finishIssue(f, begin(f, decision), navigation(decision, 'revisit', { originalPageIndex: 0 }));
  adopt(f, f.preparePage()); decision = f.prepare();
  assert.equal(decision.scope.coverage.pendingCount, 0); assert.equal(decision.scope.coverage.unavailableCount, 1);
  assert.notEqual(decision.scope.evidenceResult.scopeId, decision.scope.previousResult.scopeId,
    'a document page carries no quotes, so the host preserves the last actual evidence page separately');
  rejectPaid(forkPendingIssue(f, decision), decision, assessment(decision, { disposition: 'resolved' }), 'BOOK_ISSUE_REVIEW_UNAVAILABLE');
  adopt(f, decision, { disposition: 'unavailable', rationale: '本轮保留已记录的不可判定状态。' });
  assert.equal(f.preparePage(), null);
  assert.equal(f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items[0].disposition, 'unavailable');
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('an actual adopted page receipt cannot be replaced by an undelivered receipt while the paid rejection remains retained', t => {
  const f = issueFixture(t), input = f.prepare(), submission = assessment(input);
  submission.evidence[0].resultHash = '0'.repeat(64);
  const rejected = forkPendingIssue(f, input);
  const failed = rejectPaid(rejected, input, submission, 'BOOK_ISSUE_REVIEW_EVIDENCE', 'BOOK_REVIEW_ADOPTION_REQUIRED');
  assert.deepEqual(rejected.store.prepareNextBookIssueReview(rejected.lease, rejected.run.id), input);
  assert.deepEqual(f.prepare(), input);
  adopt(f, input); assert.equal(f.preparePage(), null);
  const serialized = rejected.store.exportProjectBackup(f.project.id), target = f.open();
  target.restoreProjectBackup(serialized, { mode: 'import' });
  assert.equal(target.getBillingRequest(failed.request.id).status, 'succeeded');
  assert.deepEqual(target.getReceivedBookReviewOutput(f.project.id, failed.request.id).raw, rawIssue(submission));
});

test('source work cannot interleave an adopted but unfinished V2 issue pass, while completed issue-first work remains valid', async t => {
  const f = issueFixture(t), first = f.preparePage(), saved = adopt(f, first);
  assert.equal(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).pendingScopeId, null);
  assert.equal(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).activeIssueId, first.scope.issue.issueId);
  const before = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage;
  assert.throws(() => f.store.prepareNextBookSourceReview(f.lease, f.run.id), code('BOOK_REVIEW_PENDING_WORK'));
  assert.throws(() => f.store.registerNextBookSourceCandidates(f.lease, f.run.id), code('BOOK_REVIEW_PENDING_WORK'));
  assert.deepEqual(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage, before);
  // Resume without preparing another scope: the worker must recognize the
  // logical pass even though every existing request is already adopted.
  f.store.pauseBookReviewLease(f.lease, 'resume-between-issue-pages'); f.store.resumeBookReviewTask(f.project.id, f.task.id);
  const observed = [];
  const provider = (input, hooks, kind) => ({ async assess() {
    const submission = kind === 'issue' ? assessment(input) : sourceSubmission(input);
    observed.push({ input, kind, action: submission.action });
    const packet = kind === 'issue' ? buildBookIssueReviewPacket(input) : buildBookSourceReviewPacket(input);
    const requestId = await hooks.beforeRequest();
    await hooks.recordDelivery(requestId, packet, { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: packet.text }] }) });
    await hooks.receiveRaw(requestId, kind === 'issue' ? rawIssue(submission) : rawSource(submission));
    await hooks.afterRequest(requestId, outcome); await hooks.closeRequestAccounting(requestId); await hooks.closeRequestOutput(requestId);
    return { requestId, submission };
  }, async drain() {} });
  const worker = new BookReviewWorker(f.store, { metadata, createProvider() { throw new Error('All leaves were actually adopted already.'); },
    createIssueProvider(input, hooks) { return provider(input, hooks, 'issue'); },
    createSourceProvider(input, hooks) {
      assert.equal(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).activeIssueId, null);
      assert.equal(f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items.find(issue => issue.issueId === first.scope.issue.issueId).version, 2);
      return provider(input, hooks, 'source');
    } });
  const completed = await worker.run(f.project.id, f.task.id, new AbortController().signal);
  assert.equal(completed.task.reason, 'issue-review-finished'); assert.equal(observed[0].kind, 'issue');
  assert.equal(observed[0].input.scope.page.index, 1); assert.notEqual(observed[0].input.scopeId, first.scopeId);
  assert(observed.findIndex(item => item.kind === 'source') > observed.findIndex(item => item.kind === 'issue' && item.action === 'assess'));
  assert.equal(completed.progress.usage.totalRequests, before.totalRequests + observed.length);
  assert.equal(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).activeIssueId, null);
  assert.equal(f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).items.filter(request => request.binding.scopeId === first.scopeId).length, 1);
  assert.equal(f.store.getBillingRequest(saved.requestId).status, 'succeeded');
  assert.equal(f.store.getBookSourceReviewProgress(f.project.id, f.run.id).classifiedSources,
    f.store.getBookSourceReviewProgress(f.project.id, f.run.id).sourceCount);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('an active V2 issue pass preserves exact adopted source retries but rejects a cross-scope paid request and old ownership', t => {
  const f = issueFixture(t), input = f.store.prepareNextBookSourceReview(f.lease, f.run.id), submission = sourceSubmission(input);
  const started = f.store.beginBookSourceReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, rawSource(submission));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  const paid = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage;
  assert.throws(() => f.store.beginBookSourceReviewRequest(f.lease, { scopeId: input.scopeId, metadata }), code('BOOK_REVIEW_ADOPTION_REQUIRED'));
  assert.deepEqual(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage, paid);
  const saved = f.store.saveBookSourceReview(f.lease, started.request.id, submission);
  const otherInput = f.store.prepareNextBookSourceReview(f.lease, f.run.id); assert(otherInput); assert.notEqual(otherInput.scopeId, input.scopeId);
  const other = f.store.beginBookSourceReviewRequest(f.lease, { scopeId: otherInput.scopeId, metadata }), otherSubmission = sourceSubmission(otherInput);
  finishSource(f, other, otherSubmission); drainSources(f);
  adopt(f, f.preparePage()); assert(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).activeIssueId);
  const before = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage;
  assert.deepEqual(f.store.saveBookSourceReview(f.lease, started.request.id, submission), saved);
  assert.throws(() => f.store.saveBookSourceReview(f.lease, started.request.id, { ...submission, summary: '伪造重试' }), code('BOOK_REVIEW_ASSESSMENT_REQUIRED'));
  assert.throws(() => f.store.saveBookSourceReview(f.lease, other.request.id, submission), code('BOOK_REVIEW_PENDING_WORK'));
  assert.deepEqual(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage, before);
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, other.request.id).raw, rawSource(otherSubmission));
  const old = f.lease; f.store.pauseBookReviewLease(old, 'check-source-retry-owner');
  f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  assert.throws(() => f.store.saveBookSourceReview(old, started.request.id, submission), code('BOOK_REVIEW_LEASE_LOST'));
  assert.throws(() => f.store.saveBookSourceReview(f.lease, started.request.id, submission), code('BOOK_REVIEW_LEASE_LOST'));
  assert.deepEqual(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage, before);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});
