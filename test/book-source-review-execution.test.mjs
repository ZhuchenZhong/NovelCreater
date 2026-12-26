import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceFixture, sourceSubmission, finishSource, rawSource } from './helpers/book-source-review-fixture.mjs';
import { code, metadata, outcome, deliver, seal } from './helpers/book-review-execution-fixture.mjs';
import { prepareBookReviewDelivery } from '../dist/book-closure/execution-admission.js';
import { validateBillingSnapshot, billingHash } from '../dist/billing/domain.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { hashText } from '../dist/core/domain.js';

const failed = { status: 'failed', usage: { status: 'unknown' }, errorCode: 'NETWORK' };
const fail = (f, started) => { f.store.settleBookReviewRequest(started.ticket, failed); f.store.closeBookReviewRequest(started.ticket); };

test('source V2 binds synthesis scope, original packet and V4 billing without pretending to review an issue or leaf', t => {
  const f = sourceFixture(t), input = f.prepareSource(), before = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id), started = f.beginSource(input);
  const binding = started.request.binding, bill = f.store.getBillingRequest(started.request.id);
  assert.equal(input.scope.version, 'book-source-review-scope-v2');
  assert.equal(binding.version, 'book-review-request-v2'); assert.equal(binding.stage, 'synthesis'); assert.equal(started.packet.stage, 'synthesis');
  assert.deepEqual(binding.input, input); assert.equal(binding.inputHash, hashText(started.packet.text)); assert.equal(started.packet.text, JSON.stringify(input));
  assert.equal(binding.scopeId, `source-scope-${hash(input.scope)}`); assert.equal(binding.runId, f.run.id);
  assert.equal(binding.ownerFence, f.lease.fence); assert.equal(binding.restorationGeneration, f.lease.restorationGeneration);
  const claim = f.store.listBookReviewEvents(f.project.id, f.task.id, { limit: 100 }).items.find(event => event.sequence === binding.claimSequence);
  assert.equal(claim.type, 'book-review.claimed'); assert.deepEqual(claim.data, { fence: f.lease.fence, generation: f.lease.restorationGeneration });
  assert.equal(bill.snapshot.version, 'billing-request-v4'); assert.equal(bill.subject.stage, 'synthesis'); assert.equal(bill.subject.bindingHash, hash(binding));
  assert.equal(bill.subject.scopeHash, input.scopeHash); assert.equal(bill.subject.policyHash, binding.policyHash);
  assert.equal(Object.hasOwn(binding, 'unitId'), false); assert.equal(Object.hasOwn(bill.subject, 'unitId'), false);
  assert.equal(bill.chapter, null); assert.equal(bill.jobId, null);
  assert.throws(() => f.store.saveBookReviewAssessment(f.lease, started.request.id, {}), code('BOOK_REVIEW_REQUEST_STAGE'));
  assert.throws(() => f.store.saveBookIssueReview(f.lease, started.request.id, {}));
  const submitted = sourceSubmission(input, { propose: true }); assert.equal(submitted.version, 'book-source-review-v2');
  assert.deepEqual(submitted.candidateSet, input.scope.candidateSet);
  const saved = finishSource(f, started, submitted); assert.equal(saved.requestId, started.request.id);
  const after = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id);
  assert.equal(after.totalUnits, before.totalUnits); assert.equal(after.assessedUnits, before.assessedUnits);
  assert.equal(after.usage.totalRequests, before.usage.totalRequests + 1); assert.equal(after.usage.knownInputTokens, before.usage.knownInputTokens + outcome.usage.inputTokens);
  assert.equal(f.store.listBillingRequests({ bookReviewTaskId: f.task.id }).summary.totalRequests, after.usage.totalRequests);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('source delivery validates exact actual user bytes and malformed original output remains paid but unadopted', t => {
  const f = sourceFixture(t), input = f.prepareSource(), started = f.beginSource(input);
  const wire = { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: started.packet.text }] }) };
  assert.throws(() => prepareBookReviewDelivery(started.request.binding, { ...started.packet, stage: 'issue-review' }, wire), code('BOOK_REVIEW_DELIVERY_INVALID'));
  assert.throws(() => prepareBookReviewDelivery(started.request.binding, started.packet, { ...wire, body: JSON.stringify({ messages: [{ role: 'assistant', content: started.packet.text }] }) }), code('BOOK_REVIEW_DELIVERY_INVALID'));
  const borrowed = prepareBookReviewDelivery({ ...started.request.binding, requestId: 'other-request' }, started.packet, wire);
  assert.throws(() => f.store.recordBookReviewDelivery(started.ticket, borrowed), code('BOOK_REVIEW_DELIVERY_INVALID'));
  deliver(f, started);
  const invalid = { ...rawSource(sourceSubmission(input)), toolCalls: [{ id: 'invalid-source', name: 'submit_book_synthesis', arguments: '{"broken":' }] };
  f.store.recordReceivedBookReviewOutput(started.ticket, invalid); f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.throws(() => f.store.saveBookSourceReview(f.lease, started.request.id, sourceSubmission(input)));
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, invalid);
  assert.equal(f.store.getBillingRequest(started.request.id).outcome.status, 'succeeded'); assert.deepEqual(f.prepareSource(), input);
  assert.equal(JSON.parse(f.store.exportProjectBackup(f.project.id)).rows.book_review_work_results.length, 0);
});

test('leaf and source attempts spend one fixed task budget including failed and retained source requests', t => {
  const f = sourceFixture(t, { executionBudget: { maxRequests: 5, unknownUsagePolicy: 'allow-with-request-cap' } });
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, 4);
  const before = f.store.exportProjectBackup(f.project.id), input = f.prepareSource(), started = f.beginSource(input); fail(f, started);
  assert.throws(() => f.beginSource(input), code('MODEL_BUDGET_EXCEEDED'));
  f.store.pauseBookReviewLease(f.lease, 'restore-before-source-request');
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  assert.throws(() => f.store.getBookReviewRequest(f.project.id, started.request.id), code('BOOK_REVIEW_REQUEST_NOT_FOUND'));
  assert.equal(f.store.getBillingRequest(started.request.id).subject.stage, 'synthesis');
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, 5);
  const task = f.store.getBookReviewTask(f.project.id, f.task.id), settings = { connectionId: metadata.connectionId, budget: f.budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration };
  assert.throws(() => f.store.configureBookReviewExecution(f.project.id, f.task.id, { ...settings, budget: { ...f.budget, maxRequests: 6 } }), code('BOOK_REVIEW_BUDGET_FIXED'));
  f.store.configureBookReviewExecution(f.project.id, f.task.id, settings); f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  assert.throws(() => f.beginSource(f.prepareSource()), code('MODEL_BUDGET_EXCEEDED'));
});

test('late source raw survives pre-scope restoration as cost evidence without recreated work or adoption authority', t => {
  const f = sourceFixture(t), before = f.store.exportProjectBackup(f.project.id), input = f.prepareSource(), started = f.beginSource(input), submission = sourceSubmission(input); deliver(f, started);
  f.store.pauseBookReviewLease(f.lease, 'restore-before-late-source-response');
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  f.store.recordReceivedBookReviewOutput(started.ticket, rawSource(submission)); f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.throws(() => f.store.saveBookSourceReview(f.lease, started.request.id, submission));
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, rawSource(submission));
  const retained = f.store.exportProjectBackup(f.project.id); assert.doesNotThrow(() => f.store.inspectProjectBackup(retained));
  const archive = JSON.parse(retained); assert.equal(archive.rows.book_review_work_scopes.filter(row => row.stage === 'synthesis').length, 0);
  assert.equal(archive.rows.book_review_work_results.length, 0);
  const target = f.open(); target.restoreProjectBackup(retained, { mode: 'import' });
  assert.equal(target.getBillingRequest(started.request.id).subject.stage, 'synthesis');
  assert.deepEqual(target.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, rawSource(submission));
});

test('source V4 supports API and subscription metadata while rejecting unsupported stages and synthetic leaf fields', t => {
  const f = sourceFixture(t), input = f.prepareSource();
  for (const [source, protocol] of [['openrouter', 'openai-completions'], ['chatgpt', 'openai-responses'], ['copilot', 'copilot-sdk']]) {
    const subscription = source !== 'openrouter', descriptor = { ...metadata, protocol, billing: { source, mode: subscription ? 'subscription' : 'api', displayName: source, revision: subscription ? null : 1 } };
    const started = f.store.beginBookSourceReviewRequest(f.lease, { scopeId: input.scopeId, metadata: descriptor }), snapshot = f.store.getBillingRequest(started.request.id).snapshot;
    assert.equal(snapshot.subject.stage, 'synthesis'); assert.doesNotThrow(() => validateBillingSnapshot(snapshot));
    for (const edit of [value => { value.subject.stage = 'final-review'; }, value => { value.subject.unitId = 'synthetic'; }, value => { value.subject.attemptId = 'borrowed'; }, value => { value.subject.scopeHash = 'invalid'; }]) {
      const changed = structuredClone(snapshot); edit(changed); assert.throws(() => validateBillingSnapshot(changed), code('INVALID_BILLING_DATA'));
    }
    fail(f, started);
  }
});

test('resigned source request stages, claims and manifest bindings cannot impersonate another immutable scope', t => {
  const f = sourceFixture(t), started = f.beginSource(f.prepareSource()); fail(f, started);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  for (const edit of [binding => { binding.stage = 'issue-review'; }, binding => { binding.ownerFence++; }, binding => { binding.runId = 'other-run'; },
    binding => { binding.input.scope.manifestHash = '0'.repeat(64); binding.scopeHash = binding.input.scopeHash = hash(binding.input.scope);
      binding.scopeId = binding.input.scopeId = `source-scope-${binding.scopeHash}`; binding.packet.scopeId = binding.scopeId; binding.packet.scopeHash = binding.scopeHash;
      binding.packet.text = JSON.stringify(binding.input); binding.inputHash = hashText(binding.packet.text); }]) {
    const forged = structuredClone(archive), row = forged.rows.book_review_requests.find(row => row.id === started.request.id), binding = JSON.parse(row.binding);
    edit(binding); row.binding = JSON.stringify(binding);
    const billing = forged.rows.billing_requests.find(row => row.request_id === started.request.id), snapshot = JSON.parse(billing.snapshot);
    snapshot.subject.bindingHash = hash(binding); billing.snapshot = JSON.stringify(snapshot); billing.snapshot_hash = billingHash(snapshot);
    assert.throws(() => f.store.inspectProjectBackup(seal(forged)), code('INVALID_BACKUP'));
  }
});
