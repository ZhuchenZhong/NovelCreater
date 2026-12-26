import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import { omitBookCompletionTables } from './helpers/backup-schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { issueFixture, assessment, navigation, rawIssue, finishIssue, issueGrants, issuePageInput } from './helpers/book-issue-review-fixture.mjs';
import { code, metadata, outcome, deliver, seal } from './helpers/book-review-execution-fixture.mjs';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';

test('a real source-bound issue searches chapter three, rereads exact original text and adopts a traceable ledger update', t => {
  const f = issueFixture(t), input = f.prepare(); assert(input); assert.equal(issueGrants(input).length, 1);
  const before = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests;
  const first = finishIssue(f, f.beginIssue(input), navigation(input, 'search', { query: { query: '终于把旧信' } }));
  assert.equal(f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items[0].disposition, 'open');
  const found = f.prepare(); assert.equal(issuePageInput(found).scope.page.locations[0].chapter, 3);
  assert.equal(found.scope.navigation.command.resultId, first.id); assert.equal(found.scope.navigation.command.resultHash, first.hash);
  assert.deepEqual(f.prepare(), found);
  const foundGrant = issueGrants(found)[0], offset = [...foundGrant.text.slice(0, foundGrant.text.indexOf('终于把旧信'))].length;
  const range = { candidateId: foundGrant.sourceId, textHash: foundGrant.textHash, start: foundGrant.start + offset, end: foundGrant.start + offset + [...'终于把旧信'].length };
  finishIssue(f, f.beginIssue(found), navigation(found, 'read', { ranges: [range] }));
  const read = f.prepare(), grant = issueGrants(read)[0];
  const submitted = assessment(read, { disposition: 'resolved', rationale: '第三章明确写到交还旧信。',
    evidence: [{ grantId: grant.id, start: grant.start, end: grant.end, quote: grant.text }] });
  const started = f.beginIssue(read), saved = finishIssue(f, started, submitted);
  assert.deepEqual(f.store.saveBookIssueReview(f.lease, started.request.id, submitted), saved);
  assert.equal(f.prepare(), null);
  const head = f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items[0];
  assert.equal(head.version, 2); assert.equal(head.disposition, 'resolved'); assert.equal(head.evidence[0].sourceId, range.candidateId);
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, before + 5);
  assert.equal(f.store.getBillingRequest(started.request.id).subject.stage, 'issue-review');
  assert.equal(f.store.getBookReviewTask(f.project.id, f.task.id).status, 'running');
  const target = f.open(); target.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' });
  assert.deepEqual(target.listBookReviewIssueHeads(f.project.id, f.run.id).items, [head]);
  assert.equal(target.getBookIssueReviewProgress(f.project.id, f.run.id).assessedIssues, 1);
});

test('paid issue output survives pause/reopen and requires explicit local recovery instead of fresh adoption authority or repurchase', t => {
  const f = issueFixture(t), first = f.prepare(), started = f.beginIssue(first), submission = assessment(first);
  const ledgerHash = f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash;
  deliver(f, started); const old = f.lease;
  f.store.pauseBookReviewLease(old, 'pause-mid-request');
  f.store.recordReceivedBookReviewOutput(started.ticket, rawIssue(submission)); f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  const paid = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage;
  const retained = f.store.getReceivedBookReviewOutput(f.project.id, started.request.id);
  const bill = f.store.getBillingRequest(started.request.id);
  f.store.close(); f.store = f.open({ filename: f.filename });
  const task = f.store.resumeBookReviewTask(f.project.id, f.task.id);
  f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id, undefined, { fence: task.fence, restorationGeneration: task.restorationGeneration });
  assert.throws(() => f.store.saveBookIssueReview(old, started.request.id, submission), code('BOOK_REVIEW_LEASE_LOST'));
  assert.throws(() => f.store.saveBookIssueReview(f.lease, started.request.id, submission), code('BOOK_REVIEW_LEASE_LOST'));
  assert.deepEqual(f.prepare(), first);
  assert.throws(() => f.beginIssue(first), code('BOOK_REVIEW_ADOPTION_REQUIRED'));
  assert.equal(f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash, ledgerHash);
  const target = { scopeId: first.scopeId };
  assert.throws(() => f.store.adoptRecoveredBookReviewResult(old, target), code('BOOK_REVIEW_LEASE_LOST'));
  const recovered = f.store.getBookReviewRecoverableResult(f.lease, target);
  assert.deepEqual(recovered, { kind: 'issue', requestId: started.request.id, submission });
  assert.deepEqual(f.store.adoptRecoveredBookReviewResult(f.lease, target), recovered);
  assert.equal(f.prepare(), null);
  assert.equal(f.store.getBookReviewRecoverableResult(f.lease, target), null);
  assert.equal(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).assessedIssues, 1);
  assert.equal(f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items[0].version, 2);
  assert.deepEqual(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage, paid);
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id), retained);
  assert.deepEqual(f.store.getBillingRequest(started.request.id), bill);
  const rows = JSON.parse(f.store.exportProjectBackup(f.project.id)).rows;
  assert.equal(rows.book_review_requests.filter(row => JSON.parse(row.binding).scopeId === first.scopeId).length, 1);
  assert.equal(rows.book_review_work_results.find(row => row.scope_id === first.scopeId).request_id, started.request.id);
});

test('missing raw/delivery and forged original quotes retain paid evidence without ledger adoption or repurchase; independent valid work adopts', t => {
  for (const missing of ['raw', 'delivery']) {
    const f = issueFixture(t), input = f.prepare(), started = f.beginIssue(input), valid = assessment(input);
    const before = f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash;
    assert.throws(() => f.store.saveBookIssueReview(f.lease, started.request.id, valid), code('BOOK_REVIEW_REQUEST_UNSETTLED'));
    if (missing !== 'delivery') deliver(f, started);
    if (missing !== 'raw') f.store.recordReceivedBookReviewOutput(started.ticket, rawIssue(valid));
    f.store.settleBookReviewRequest(started.ticket, outcome);
    if (missing === 'raw') assert.throws(() => f.store.closeBookReviewRequest(started.ticket), code('BOOK_REVIEW_OUTPUT_MISSING'));
    else f.store.closeBookReviewRequest(started.ticket);
    const paid = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage;
    const recoveryCode = missing === 'raw' ? 'BOOK_REVIEW_ACCOUNTING_OPEN' : 'BOOK_REVIEW_RECOVERY_UNAVAILABLE';
    assert.throws(() => f.store.saveBookIssueReview(f.lease, started.request.id, valid), code('BOOK_REVIEW_ASSESSMENT_REQUIRED'));
    assert.throws(() => f.store.saveBookReviewAssessment(f.lease, started.request.id, {}));
    assert.throws(() => f.store.getBookReviewRecoverableResult(f.lease, { scopeId: input.scopeId }), code(recoveryCode));
    assert.throws(() => f.store.adoptRecoveredBookReviewResult(f.lease, { scopeId: input.scopeId }), code(recoveryCode));
    assert.throws(() => f.beginIssue(input), code(recoveryCode));
    assert.equal(f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash, before);
    assert.equal(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).assessedIssues, 0);
    assert.deepEqual(f.prepare(), input);
    assert.deepEqual(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage, paid);
    assert.equal(f.store.getBillingRequest(started.request.id).status, 'succeeded');
    if (missing !== 'raw') assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, rawIssue(valid));
  }
  const rejected = issueFixture(t), input = rejected.prepare(), started = rejected.beginIssue(input), forged = assessment(input);
  forged.evidence[0].quote = '假文';
  const before = rejected.store.getBookReviewSynthesis(rejected.project.id, rejected.task.id).ledgerHash;
  deliver(rejected, started); rejected.store.recordReceivedBookReviewOutput(started.ticket, rawIssue(forged));
  rejected.store.settleBookReviewRequest(started.ticket, outcome); rejected.store.closeBookReviewRequest(started.ticket);
  const paid = rejected.store.getBookReviewExecutionProgress(rejected.project.id, rejected.task.id).usage;
  assert.throws(() => rejected.store.saveBookIssueReview(rejected.lease, started.request.id, forged), code('BOOK_ISSUE_REVIEW_EVIDENCE'));
  assert.throws(() => rejected.store.saveBookIssueReview(rejected.lease, started.request.id, assessment(input)), code('BOOK_REVIEW_ASSESSMENT_REQUIRED'));
  assert.throws(() => rejected.store.adoptRecoveredBookReviewResult(rejected.lease, { scopeId: input.scopeId }), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.throws(() => rejected.beginIssue(input), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.equal(rejected.store.getBookReviewSynthesis(rejected.project.id, rejected.task.id).ledgerHash, before);
  assert.equal(rejected.store.getBookIssueReviewProgress(rejected.project.id, rejected.run.id).assessedIssues, 0);
  assert.deepEqual(rejected.store.getBookReviewExecutionProgress(rejected.project.id, rejected.task.id).usage, paid);
  assert.deepEqual(rejected.store.getReceivedBookReviewOutput(rejected.project.id, started.request.id).raw, rawIssue(forged));
  assert.equal(rejected.store.getBillingRequest(started.request.id).status, 'succeeded');
  const valid = issueFixture(t), validInput = valid.prepare(), validRequest = valid.beginIssue(validInput);
  const saved = finishIssue(valid, validRequest, assessment(validInput));
  assert.equal(saved.requestId, validRequest.request.id); assert.equal(valid.prepare(), null);
  assert.equal(valid.store.getBookIssueReviewProgress(valid.project.id, valid.run.id).assessedIssues, 1);
});

test('archive replay rejects rehashed navigation, assessments and scope omissions and forbids schema25 downgrade', t => {
  const f = issueFixture(t), input = f.prepare(); finishIssue(f, f.beginIssue(input), navigation(input, 'search', { query: { query: '终于' } }));
  const next = f.prepare(); finishIssue(f, f.beginIssue(next), assessment(next));
  const original = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.equal(original.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  const changes = [
    value => { value.schema = 25; omitBookCompletionTables(value); },
    value => { value.rows.book_review_work_scopes = value.rows.book_review_work_scopes.filter(row => row.id !== input.scopeId); },
    value => { const row = value.rows.book_review_work_results.find(row => row.scope_id === input.scopeId), payload = JSON.parse(row.payload); payload.query.query = '不存在'; row.payload = JSON.stringify(payload); row.hash = hash(payload); },
    value => { const row = value.rows.book_review_work_scopes.find(row => JSON.parse(row.payload).phase === 'navigation-page'), scope = JSON.parse(row.payload); scope.page.locations[0].chapter = 2; row.payload = JSON.stringify(scope); row.hash = hash(scope); },
    value => { value.rows.book_review_ledger_rounds = value.rows.book_review_ledger_rounds.filter(row => row.kind !== 'model'); },
  ];
  for (const change of changes) { const bad = structuredClone(original); change(bad); assert.throws(() => f.store.inspectProjectBackup(seal(bad)), code('INVALID_BACKUP')); }
});

test('restoring a pre-scope archive keeps late issue raw and billing while source scopes and adoption rights stay removed', t => {
  const f = issueFixture(t), before = f.store.exportProjectBackup(f.project.id), input = f.prepare(), started = f.beginIssue(input), submission = assessment(input);
  const paidRequests = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests;
  deliver(f, started); f.store.pauseBookReviewLease(f.lease, 'restore-before-scope');
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  f.store.recordReceivedBookReviewOutput(started.ticket, rawIssue(submission)); f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.throws(() => f.store.saveBookIssueReview(f.lease, started.request.id, submission), code('BOOK_REVIEW_LEASE_LOST'));
  assert.equal(f.store.getBillingRequest(started.request.id).subject.stage, 'issue-review');
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, paidRequests);
  const retained = f.store.exportProjectBackup(f.project.id); assert.doesNotThrow(() => f.store.inspectProjectBackup(retained));
  const target = f.open(); target.restoreProjectBackup(retained, { mode: 'import' });
  assert.deepEqual(target.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, rawIssue(submission));
  assert.equal(target.getBookIssueReviewProgress(f.project.id, f.run.id).pendingScopeId, null);
  const task = f.store.getBookReviewTask(f.project.id, f.task.id);
  assert.throws(() => f.store.configureBookReviewExecution(f.project.id, f.task.id, { connectionId: metadata.connectionId, budget: { ...f.budget, maxRequests: 101 },
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration }), code('BOOK_REVIEW_BUDGET_FIXED'));
});
