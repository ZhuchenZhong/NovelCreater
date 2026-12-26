import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { sourceFixture, sourceSubmission, rawSource, finishSource, registerSourceCandidates } from './helpers/book-source-review-fixture.mjs';
import { code, outcome, deliver, metadata, seal } from './helpers/book-review-execution-fixture.mjs';
import { BOOK_SOURCE_REVIEW_LIMITS } from '../dist/book-closure/source-review-domain.js';

const limits = usage => ({ compressedBytes: usage.frameBytes, expandedBytes: usage.logicalBytes, totalRows: usage.rows,
  stagePages: usage.stagePages, recordBytes: usage.maxRecordBytes, tableRows: Math.max(...Object.values(usage.tableRows)) });
function inspect(f, run) { const db = new DatabaseSync(f.filename, { readOnly: true }); try { return run(db); } finally { db.close(); } }
const cost = (f, id) => inspect(f, db => JSON.parse(db.prepare('SELECT cost FROM capacity_book_review_channels WHERE request_id=?').get(id).cost));
const counts = f => inspect(f, db => Object.fromEntries(['book_review_requests', 'book_review_request_authorities', 'capacity_book_review_channels',
  'book_review_work_scopes', 'book_review_work_results', 'book_review_source_decisions', 'book_review_ledger_rounds', 'book_review_issue_versions', 'billing_requests']
  .map(table => [table, Number(db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE project_id=?`).get(f.project.id).n)])));
function closeSuccessful(f, started, submission, text = '') {
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, { ...rawSource(submission), text });
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
}
function slots(value, classify) {
  assert.equal(value.tableRows.book_review_work_results ?? 0, 1);
  assert.equal(value.tableRows.book_review_source_decisions ?? 0, classify ? 1 : 0);
  assert.equal(value.tableRows.book_review_ledger_rounds ?? 0, classify ? 1 : 0);
  assert.equal(value.tableRows.book_review_issue_versions ?? 0, classify ? BOOK_SOURCE_REVIEW_LIMITS.candidates : 0);
  assert.equal(value.tableRows.book_review_assessments ?? 0, 0);
}
function firstClassification(f, propose = false) {
  let input;
  for (let count = 0; count < 100; count++) {
    input = f.prepareSource(); assert(input);
    if (input.scope.purpose === 'source-classify') return input;
    const submission = sourceSubmission(input, { propose });
    if (propose && submission.candidates.length) {
      const candidate = submission.candidates[0];
      submission.candidates = Array.from({ length: BOOK_SOURCE_REVIEW_LIMITS.newCandidates }, (_, index) => ({ ...candidate,
        title: `真实来源候选 ${index + 1}`, question: `正文如何回应这段来源中的第 ${index + 1} 项要求？` }));
    }
    finishSource(f, f.beginSource(input), submission);
  }
  assert.fail('Fixture did not reach a classification');
}

test('source-part admission fails atomically without capacity and its raw plus adoption fit the reserved envelope', t => {
  const f = sourceFixture(t), input = f.prepareSource(), before = f.usage(), original = counts(f);
  assert.equal(input.scope.purpose, 'source-part'); f.tight(limits(before.usage));
  assert.throws(() => f.beginSource(input), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.deepEqual(counts(f), original); assert.deepEqual(f.usage().usage, before.usage);
  f.tight(undefined); const started = f.beginSource(input), reserved = f.usage(); slots(cost(f, started.request.id), false);
  f.tight(limits(reserved.usage)); const submission = sourceSubmission(input);
  closeSuccessful(f, started, submission, '𠮷'.repeat(47000));
  assert.equal(cost(f, started.request.id).rows, 1);
  f.store.saveBookSourceReview(f.lease, started.request.id, submission); f.store.pauseBookReviewLease(f.lease, 'done');
  assert.equal(cost(f, started.request.id).rows, 0);
  for (const key of ['frameBytes', 'logicalBytes', 'rows', 'stagePages']) assert(f.usage().usage[key] <= reserved.usage[key], key);
  const after = counts(f); assert.equal(after.book_review_work_results, original.book_review_work_results + 1);
  assert.equal(after.book_review_ledger_rounds, original.book_review_ledger_rounds);
  assert.equal(after.book_review_source_decisions, original.book_review_source_decisions);
});

test('paid classification reserves only its result; a full project can resume independent host registration without repeating the model', t => {
  const f = sourceFixture(t), input = firstClassification(f, true), original = counts(f), before = f.usage();
  assert.equal(input.scope.candidateSet.count, BOOK_SOURCE_REVIEW_LIMITS.newCandidates);
  f.tight(limits(before.usage)); assert.throws(() => f.beginSource(input), code('PROJECT_CAPACITY_EXCEEDED')); assert.deepEqual(counts(f), original);
  f.tight(undefined); const started = f.beginSource(input), reserved = f.usage(); slots(cost(f, started.request.id), false);
  const submission = sourceSubmission(input); f.tight(limits(reserved.usage)); closeSuccessful(f, started, submission);
  assert.equal(cost(f, started.request.id).rows, 1);
  f.tight(limits(reserved.usage)); slots(cost(f, started.request.id), false);
  f.store.saveBookSourceReview(f.lease, started.request.id, submission);
  assert.equal(cost(f, started.request.id).rows, 0); assert.equal(cost(f, started.request.id).logicalBytes, 0);
  const adopted = counts(f);
  assert.equal(adopted.book_review_work_results, original.book_review_work_results + 1);
  for (const table of ['book_review_source_decisions', 'book_review_ledger_rounds', 'book_review_issue_versions']) assert.equal(adopted[table], original[table], table);
  for (const key of ['frameBytes', 'logicalBytes', 'rows', 'stagePages']) assert(f.usage().usage[key] <= reserved.usage[key], key);
  const paid = f.store.getBillingRequest(started.request.id), raw = f.store.getReceivedBookReviewOutput(f.project.id, started.request.id);
  f.tight(limits(f.usage().usage));
  assert.throws(() => f.store.registerNextBookSourceCandidates(f.lease, f.run.id), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.deepEqual(counts(f), adopted); assert.deepEqual(f.store.getBillingRequest(started.request.id), paid);
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id), raw);
  f.tight(undefined); registerSourceCandidates(f);
  const after = counts(f);
  assert.equal(after.book_review_requests, adopted.book_review_requests); assert.equal(after.billing_requests, adopted.billing_requests);
  assert.equal(after.book_review_work_results, adopted.book_review_work_results);
  for (const table of ['book_review_source_decisions', 'book_review_ledger_rounds']) assert.equal(after[table], original[table] + 1, table);
  assert.equal(after.book_review_issue_versions, original.book_review_issue_versions + BOOK_SOURCE_REVIEW_LIMITS.newCandidates);
  assert.deepEqual(f.store.getBillingRequest(started.request.id), paid);
});

test('a zero-candidate classification completes independently with an explicit decision and no fabricated host or paid round', t => {
  const f = sourceFixture(t), input = firstClassification(f), original = counts(f), started = f.beginSource(input);
  slots(cost(f, started.request.id), false);
  const submission = sourceSubmission(input); assert.equal(submission.candidateSet.count, 0);
  finishSource(f, started, submission);
  assert.equal(counts(f).book_review_source_decisions, original.book_review_source_decisions);
  const progress = registerSourceCandidates(f); assert.equal(progress.done, true); assert.equal(progress.totalCandidates, 0);
  const after = counts(f);
  assert.equal(after.book_review_issue_versions, original.book_review_issue_versions);
  assert.equal(after.book_review_ledger_rounds, original.book_review_ledger_rounds);
  assert.equal(after.book_review_source_decisions, original.book_review_source_decisions + 1);
  assert.equal(cost(f, started.request.id).rows, 0);
});

test('144 actually admitted candidates keep a frozen page traversal and resume registration after an archived partial batch', { timeout: 240000 }, t => {
  const f = sourceFixture(t), pages = []; let proposed = 0, classification, classifiedRequest;
  for (let step = 0; step < 40; step++) {
    const input = f.prepareSource(); assert(input);
    const submission = sourceSubmission(input, { propose: false });
    if (input.scope.purpose !== 'source-classify' && proposed < 144) {
      const grant = input.scope.grants.find(value => /\S/u.test(value.text)); assert(grant);
      const points = [...grant.text], offset = points.findIndex(value => /\S/u.test(value)), quote = points.slice(offset, offset + 2).join('');
      submission.candidates = Array.from({ length: 16 }, () => {
        const index = ++proposed;
        return { title: `第 ${index} 项来源解释`, question: `正文如何回应第 ${index} 项来源解释？`, rationale: '实际受控回复中的独立候选，保留原始引用。', criterion: 'narrative',
          evidence: [{ grantId: grant.id, start: grant.start + offset, end: grant.start + offset + [...quote].length, quote }] };
      });
    }
    if (input.scope.purpose === 'source-reduce') {
      const page = input.scope.candidatePage; assert(page); pages.push(page);
      // A page's fresh proposals grow the inherited set, never its own traversal.
      assert.equal(page.candidateSet.count, 16);
    }
    const started = f.beginSource(input); finishSource(f, started, submission);
    if (input.scope.purpose === 'source-classify') { classification = input; classifiedRequest = started.request.id; break; }
  }
  assert(classification); assert.equal(proposed, 144); assert.equal(classification.scope.candidateSet.count, 144);
  assert.equal(pages.length, 16); assert.deepEqual(pages.map(page => page.candidateIndex), Array.from({ length: 16 }, (_, i) => i));
  assert(pages.every(page => page.page.index === 0 && page.manifest.pageCount === 1));
  const before = counts(f), first = f.store.registerNextBookSourceCandidates(f.lease, f.run.id);
  assert.equal(first.done, false); assert.equal(first.totalCandidates, 144); assert(first.registeredCandidates > 0 && first.registeredCandidates <= 128);
  assert.equal(f.store.getBookSourceReviewProgress(f.project.id, f.run.id).classifiedSources, 0);
  assert.throws(() => f.store.prepareNextBookSourceReview(f.lease, f.run.id), code('BOOK_SOURCE_REGISTRATION_INCOMPLETE'));
  const partial = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(partial.rows.book_review_source_decisions.length, 0);
  const registrations = partial.rows.book_review_work_scopes.filter(row => row.purpose === 'source-register'); assert.equal(registrations.length, 1);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(JSON.stringify(partial)));
  const target = f.open(); target.restoreProjectBackup(JSON.stringify(partial), { mode: 'import' });
  const task = target.getBookReviewTask(f.project.id, f.task.id), runtime = target.getBookReviewRuntime(f.project.id, f.task.id);
  target.configureBookReviewExecution(f.project.id, f.task.id, { connectionId: metadata.connectionId, budget: runtime.policy.budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  target.resumeBookReviewTask(f.project.id, f.task.id);
  const lease = target.claimBookReviewTask(f.project.id, f.task.id), resumed = { store: target, lease, run: f.run };
  const complete = registerSourceCandidates(resumed); assert.equal(complete.registeredCandidates, 144); assert.equal(complete.totalCandidates, 144);
  assert.equal(target.listBookReviewIssueHeads(f.project.id, f.run.id).total, 144);
  const archive = JSON.parse(target.exportProjectBackup(f.project.id));
  assert.equal(archive.rows.book_review_requests.length, before.book_review_requests);
  assert.equal(archive.rows.billing_requests.length, before.billing_requests);
  assert.equal(archive.rows.book_review_work_results.length, before.book_review_work_results);
  const batches = archive.rows.book_review_work_scopes.filter(row => row.purpose === 'source-register').sort((a, b) => a.ordinal - b.ordinal);
  assert.equal(batches.length, 2); assert.deepEqual(batches[0], registrations[0]);
  const mappings = batches.flatMap(row => JSON.parse(row.payload).batch.mappings);
  assert.deepEqual(mappings.map(value => value.ordinal), Array.from({ length: 144 }, (_, index) => index));
  assert.equal(new Set(mappings.map(value => value.issueId)).size, 144);
  for (const mapping of mappings) {
    const producer = mapping.producer, result = archive.rows.book_review_work_results.find(row => row.request_id === producer.requestId);
    assert(result); assert.equal(result.id, producer.resultId); assert.equal(result.hash, producer.resultHash);
    assert(JSON.parse(result.payload).candidates[producer.candidateIndex]);
  }
  const decision = JSON.parse(archive.rows.book_review_source_decisions[0].payload);
  assert.equal(decision.assessment.registration.lastBatchHash, JSON.parse(batches.at(-1).payload).batch.hash);
  assert.equal(archive.rows.book_review_source_decisions[0].request_id, classifiedRequest);
  assert.equal(Object.hasOwn(decision.assessment, 'issueIds'), false);
  assert.doesNotThrow(() => target.inspectProjectBackup(JSON.stringify(archive)));
  const missing = structuredClone(archive); missing.rows.book_review_source_decisions = [];
  assert.throws(() => target.inspectProjectBackup(seal(missing)), code('INVALID_BACKUP'));
});

test('a closed source part blocks repurchase and adoption releases its capacity without changing the ledger', t => {
  const f = sourceFixture(t), input = f.prepareSource(), submission = sourceSubmission(input);
  const first = f.beginSource(input); closeSuccessful(f, first, submission); slots(cost(f, first.request.id), false);
  const ledger = f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash;
  assert.throws(() => f.beginSource(input), code('BOOK_REVIEW_ADOPTION_REQUIRED'));
  f.store.saveBookSourceReview(f.lease, first.request.id, submission);
  assert.equal(f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash, ledger);
  assert.equal(cost(f, first.request.id).rows, 0);
});

test('source adoption does not reserve the next scope which must pass its own host transaction admission', t => {
  const f = sourceFixture(t), input = f.prepareSource(), original = counts(f), started = f.beginSource(input);
  finishSource(f, started, sourceSubmission(input)); assert.equal(cost(f, started.request.id).rows, 0);
  assert.equal(counts(f).book_review_work_scopes, original.book_review_work_scopes);
  f.tight(limits(f.usage().usage)); assert.throws(() => f.prepareSource(), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.equal(counts(f).book_review_work_scopes, original.book_review_work_scopes);
  f.tight(undefined); assert(f.prepareSource()); assert.equal(counts(f).book_review_work_scopes, original.book_review_work_scopes + 1);
});

test('pause retains same-generation source result capacity and all paid observation slots', t => {
  const f = sourceFixture(t), input = f.prepareSource(), submission = sourceSubmission(input), started = f.beginSource(input), reserved = f.usage();
  deliver(f, started); f.tight(limits(reserved.usage)); f.store.pauseBookReviewLease(f.lease, 'stop-source-request');
  assert.equal(cost(f, started.request.id).tableRows.book_review_work_results, 1);
  assert.equal(cost(f, started.request.id).tableRows.billing_observations, 128);
  const raw = { ...rawSource(submission), text: '𠮷'.repeat(47000) }; f.store.recordReceivedBookReviewOutput(started.ticket, raw);
  for (let index = 0; index < 128; index++) f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', actualModel: `source-${index}`, usage: outcome.usage });
  assert.throws(() => f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', actualModel: 'source-overflow', usage: outcome.usage }), code('BILLING_OBSERVATION_LIMIT'));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.equal(cost(f, started.request.id).rows, 1); assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, raw);
  assert.throws(() => f.store.saveBookSourceReview(f.lease, started.request.id, submission), code('BOOK_REVIEW_LEASE_LOST'));
  // Resume/claim events require their own capacity; the paid result stays reserved.
  assert.throws(() => f.store.resumeBookReviewTask(f.project.id, f.task.id), code('PROJECT_CAPACITY_EXCEEDED'));
  f.tight(undefined); f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  const recovered = f.store.getBookReviewRecoverableResult(f.lease, { scopeId: input.scopeId }); assert.equal(recovered.kind, 'source');
  assert.throws(() => f.store.saveBookSourceReview(f.lease, recovered.requestId, recovered.submission), code('BOOK_REVIEW_LEASE_LOST'));
  f.store.adoptRecoveredBookReviewResult(f.lease, { scopeId: input.scopeId }); assert.equal(cost(f, started.request.id).rows, 0);
});

test('restoring before a source scope releases domain reservations but late raw and billing still fit', t => {
  const f = sourceFixture(t), before = f.store.exportProjectBackup(f.project.id), input = f.prepareSource(), submission = sourceSubmission(input), started = f.beginSource(input);
  deliver(f, started); f.store.pauseBookReviewLease(f.lease, 'restore-before-source');
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  const remaining = cost(f, started.request.id); assert.equal(remaining.tableRows.book_review_work_results ?? 0, 0);
  assert(remaining.rows >= 129); f.tight(limits(f.usage().usage));
  const raw = { ...rawSource(submission), text: '𠮷'.repeat(47000) }; f.store.recordReceivedBookReviewOutput(started.ticket, raw);
  f.store.observeBookReviewRequest(started.ticket, { source: 'response-header', generationId: 'gen-late-source' });
  const reconciliation = f.store.beginBillingReconciliation(started.request.id, 1);
  f.store.finishBillingReconciliation(reconciliation, { source: 'generation', generationId: 'gen-late-source', cost: { currency: 'USD', amount: '0.01' }, usage: outcome.usage });
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.equal(cost(f, started.request.id).rows, 0); assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, raw);
  assert.equal(f.store.getBillingRequest(started.request.id).subject.stage, 'synthesis');
  assert.equal(f.store.getBillingRequest(started.request.id).cost.amount, '0.01');
  assert.throws(() => f.store.saveBookSourceReview(f.lease, started.request.id, submission), code('BOOK_REVIEW_LEASE_LOST'));
});
