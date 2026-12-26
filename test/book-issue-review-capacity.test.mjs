import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { issueFixture, assessment, navigation, rawIssue, finishIssue, issueGrants } from './helpers/book-issue-review-fixture.mjs';
import { code, outcome, deliver } from './helpers/book-review-execution-fixture.mjs';

const limits = usage => ({ compressedBytes: usage.frameBytes, expandedBytes: usage.logicalBytes, totalRows: usage.rows,
  stagePages: usage.stagePages, recordBytes: usage.maxRecordBytes, tableRows: Math.max(...Object.values(usage.tableRows)) });
function inspect(f, run) { const db = new DatabaseSync(f.filename); try { return run(db); } finally { db.close(); } }
const cost = (f, id) => inspect(f, db => JSON.parse(db.prepare('SELECT cost FROM capacity_book_review_channels WHERE request_id=?').get(id).cost));
const counts = f => inspect(f, db => Object.fromEntries(['book_review_requests', 'book_review_request_authorities', 'capacity_book_review_channels',
  'book_review_work_scopes', 'book_review_work_results', 'book_review_ledger_rounds', 'book_review_issue_versions', 'billing_requests']
  .map(table => [table, Number(db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE project_id=?`).get(f.project.id).n)])));
const material = { filename: 'extra.txt', title: '不能挤占已发请求', sourceNote: '', format: 'txt', encoding: 'utf-8', purpose: 'research',
  selected: false, hidden: false, rawBase64: Buffer.from('仍须保留审读结果和账单。').toString('base64') };
function domainSlots(value, count) {
  for (const table of ['book_review_work_results', 'book_review_ledger_rounds', 'book_review_issue_versions']) assert.equal(value.tableRows[table] ?? 0, count, table);
  assert.equal(value.tableRows.book_review_assessments ?? 0, 0, 'V2 never reserves a fabricated leaf assessment');
}
function closeSuccessful(f, started, submission, text = '') {
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, { ...rawIssue(submission), text });
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
}

test('V2 request admission reserves result, round, issue version and run growth atomically before external I/O', t => {
  const f = issueFixture(t), input = f.prepare(), before = f.usage(), original = counts(f);
  f.tight(limits(before.usage));
  assert.throws(() => f.beginIssue(input), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.deepEqual(counts(f), original); assert.deepEqual(f.usage().usage, before.usage);
  f.tight(undefined); const started = f.beginIssue(input), reserved = f.usage(); domainSlots(cost(f, started.request.id), 1);
  assert(cost(f, started.request.id).logicalBytes > 2 * (3 * 262144 + 64000 + 16000));
  f.tight(limits(reserved.usage));
  assert.throws(() => f.store.saveMaterial(f.project.id, material), code('PROJECT_CAPACITY_EXCEEDED'));
  const submission = assessment(input); closeSuccessful(f, started, submission, '𠮷'.repeat(47000));
  f.store.saveBookIssueReview(f.lease, started.request.id, submission); f.store.pauseBookReviewLease(f.lease, 'done');
  assert.equal(cost(f, started.request.id).rows, 0);
  for (const key of ['frameBytes', 'logicalBytes', 'rows', 'stagePages']) assert(f.usage().usage[key] <= reserved.usage[key], key);
  const after = counts(f); assert.equal(after.book_review_work_results, original.book_review_work_results + 1);
  assert.equal(after.book_review_ledger_rounds, original.book_review_ledger_rounds + 1);
  assert.equal(after.book_review_issue_versions, original.book_review_issue_versions + 1);
});

test('accounting closure and reopen preserve the three V2 adoption rows until the successful result is adopted', t => {
  const f = issueFixture(t), input = f.prepare(), started = f.beginIssue(input), submission = assessment(input);
  const reserved = f.usage(); f.tight(limits(reserved.usage)); closeSuccessful(f, started, submission);
  domainSlots(cost(f, started.request.id), 1); assert.equal(cost(f, started.request.id).rows, 3);
  f.tight(limits(reserved.usage)); domainSlots(cost(f, started.request.id), 1);
  f.store.saveBookIssueReview(f.lease, started.request.id, submission);
  assert.equal(cost(f, started.request.id).rows, 0); assert.equal(cost(f, started.request.id).logicalBytes, 0);
});

test('search/read consume only a result and each next scope and request is independently admitted', t => {
  const f = issueFixture(t); let input = f.prepare();
  const initial = counts(f);
  for (const action of ['search', 'read']) {
    const started = f.beginIssue(input), reserved = f.usage(); f.tight(limits(reserved.usage));
    const submission = action === 'search' ? navigation(input, action, { query: { query: '终于把旧信' } })
      : navigation(input, action, { ranges: [(() => { const grant = issueGrants(input)[0]; return {
        candidateId: grant.sourceId, textHash: grant.textHash, start: grant.start, end: grant.end }; })()] });
    const before = counts(f); finishIssue(f, started, submission);
    assert.equal(cost(f, started.request.id).rows, 0); const adopted = counts(f);
    assert.equal(adopted.book_review_work_results, before.book_review_work_results + 1);
    assert.equal(adopted.book_review_ledger_rounds, initial.book_review_ledger_rounds);
    assert.equal(adopted.book_review_issue_versions, initial.book_review_issue_versions);
    assert.equal(adopted.book_review_work_scopes, before.book_review_work_scopes);
    f.tight(limits(f.usage().usage)); assert.throws(() => f.prepare(), code('PROJECT_CAPACITY_EXCEEDED'));
    assert.equal(counts(f).book_review_work_scopes, adopted.book_review_work_scopes);
    f.tight(undefined); input = f.prepare(); assert.equal(counts(f).book_review_work_scopes, adopted.book_review_work_scopes + 2);
  }
});

test('a closed navigation response blocks repurchase and releases its slot when adopted without advancing the ledger', t => {
  const f = issueFixture(t), input = f.prepare(), first = f.beginIssue(input), submission = navigation(input, 'search', { query: { query: '终于' } });
  closeSuccessful(f, first, submission); domainSlots(cost(f, first.request.id), 1);
  assert.throws(() => f.beginIssue(input), code('BOOK_REVIEW_ADOPTION_REQUIRED'));
  const ledgerHash = f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash;
  f.store.saveBookIssueReview(f.lease, first.request.id, submission);
  assert.equal(f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash, ledgerHash);
  assert.equal(cost(f, first.request.id).rows, 0);
});

test('pause retains same-generation V2 result capacity while all late raw and billing slots remain spendable', t => {
  const f = issueFixture(t), input = f.prepare(), started = f.beginIssue(input), reserved = f.usage();
  deliver(f, started); f.tight(limits(reserved.usage)); f.store.pauseBookReviewLease(f.lease, 'cancel transport');
  const paused = cost(f, started.request.id); domainSlots(paused, 1); assert(paused.rows >= 130);
  const raw = { ...rawIssue(assessment(input)), text: '𠮷'.repeat(47000) };
  f.store.recordReceivedBookReviewOutput(started.ticket, raw);
  for (let i = 0; i < 128; i++) f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', actualModel: `模型${i}`, usage: outcome.usage });
  assert.throws(() => f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', actualModel: 'overflow', usage: outcome.usage }), code('BILLING_OBSERVATION_LIMIT'));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  domainSlots(cost(f, started.request.id), 1); assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, raw);
  assert.throws(() => f.store.saveBookIssueReview(f.lease, started.request.id, assessment(input)), code('BOOK_REVIEW_LEASE_LOST'));
  // Resume/claim events require their own capacity; the paid result stays reserved.
  assert.throws(() => f.store.resumeBookReviewTask(f.project.id, f.task.id), code('PROJECT_CAPACITY_EXCEEDED'));
  f.tight(undefined); f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  const recovered = f.store.getBookReviewRecoverableResult(f.lease, { scopeId: input.scopeId }); assert.equal(recovered.kind, 'issue');
  assert.throws(() => f.store.saveBookIssueReview(f.lease, recovered.requestId, recovered.submission), code('BOOK_REVIEW_LEASE_LOST'));
  f.store.adoptRecoveredBookReviewResult(f.lease, { scopeId: input.scopeId }); assert.equal(cost(f, started.request.id).rows, 0);
});

test('pre-scope restore drops only adoption capacity while original V2 late raw and reconciliation stay reserved', t => {
  const f = issueFixture(t), before = f.store.exportProjectBackup(f.project.id), input = f.prepare(), started = f.beginIssue(input);
  deliver(f, started); f.store.pauseBookReviewLease(f.lease, 'restore-before-scope');
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  domainSlots(cost(f, started.request.id), 0); assert(cost(f, started.request.id).rows >= 129);
  f.tight(limits(f.usage().usage));
  f.store.observeBookReviewRequest(started.ticket, { source: 'response-header', generationId: 'gen-issue-retained' });
  const ticket = f.store.beginBillingReconciliation(started.request.id, 1);
  f.store.finishBillingReconciliation(ticket, { source: 'generation', generationId: 'gen-issue-retained', cost: { currency: 'USD', amount: '0.01' }, usage: outcome.usage });
  const raw = rawIssue(assessment(input)); f.store.recordReceivedBookReviewOutput(started.ticket, raw);
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.equal(cost(f, started.request.id).rows, 0); assert.equal(f.store.getBillingRequest(started.request.id).cost.amount, '0.01');
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, raw);
  assert.throws(() => f.store.saveBookIssueReview(f.lease, started.request.id, assessment(input)), code('BOOK_REVIEW_LEASE_LOST'));
});
