import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareBookReviewDelivery } from '../dist/book-closure/execution-admission.js';
import { validateBillingSnapshot, billingHash } from '../dist/billing/domain.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { hashText } from '../dist/core/domain.js';
import { issueFixture, assessment, rawIssue, finishIssue } from './helpers/book-issue-review-fixture.mjs';
import { code, metadata, outcome, deliver, seal } from './helpers/book-review-execution-fixture.mjs';

const failed = { status: 'failed', usage: { status: 'unknown' }, errorCode: 'NETWORK' };
function fail(f, started, result = failed) { f.store.settleBookReviewRequest(started.ticket, result); f.store.closeBookReviewRequest(started.ticket); }
function resignRequest(archive, requestId, edit) {
  const row = archive.rows.book_review_requests.find(row => row.id === requestId), binding = JSON.parse(row.binding);
  edit(binding); row.binding = JSON.stringify(binding);
  const bill = archive.rows.billing_requests.find(row => row.request_id === requestId), snapshot = JSON.parse(bill.snapshot);
  snapshot.subject.bindingHash = hash(binding); bill.snapshot = JSON.stringify(snapshot); bill.snapshot_hash = billingHash(snapshot);
}

test('V2 requests bind exact stored issue inputs to V4 billing without adding synthetic leaf units', t => {
  const f = issueFixture(t), input = f.prepare(), before = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id), started = f.beginIssue(input);
  const binding = started.request.binding, bill = f.store.getBillingRequest(started.request.id);
  assert.equal(binding.version, 'book-review-request-v2'); assert.equal(binding.stage, 'issue-review');
  assert.equal(binding.runId, f.run.id); assert.equal(binding.scopeId, input.scopeId); assert.equal(binding.scopeHash, hash(input.scope));
  assert.deepEqual(binding.input, input); assert.equal(binding.packet.version, 'book-review-wire-v2');
  assert.equal(binding.inputHash, hashText(started.packet.text)); assert.deepEqual(JSON.parse(started.packet.text), input);
  assert.equal(binding.ownerFence, f.lease.fence); assert.equal(binding.restorationGeneration, f.lease.restorationGeneration);
  const claim = f.store.listBookReviewEvents(f.project.id, f.task.id, { limit: 100 }).items.find(event => event.sequence === binding.claimSequence);
  assert.equal(claim.type, 'book-review.claimed'); assert.deepEqual(claim.data, { fence: f.lease.fence, generation: f.lease.restorationGeneration });
  assert.equal(bill.snapshot.version, 'billing-request-v4'); assert.equal(bill.subject.bindingHash, hash(binding));
  assert.equal(bill.subject.scopeId, input.scopeId); assert.equal(bill.subject.policyHash, binding.policyHash); assert.equal(bill.subject.stage, 'issue-review');
  assert.equal(bill.chapter, null); assert.equal(bill.jobId, null); assert.equal(bill.imageTaskId, null); assert.equal(bill.phase, null);
  assert.equal(Object.hasOwn(binding, 'unitId'), false); assert.equal(Object.hasOwn(bill.subject, 'unitId'), false);
  assert.equal(f.store.listBookReviewUnits(f.project.id, f.task.id, { limit: 100 }).total, before.totalUnits);
  assert.throws(() => f.store.saveBookReviewAssessment(f.lease, started.request.id, {}), code('BOOK_REVIEW_REQUEST_STAGE'));
  const saved = finishIssue(f, started, assessment(input)); assert.equal(saved.requestId, started.request.id);
  const after = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id);
  assert.equal(after.assessedUnits, before.assessedUnits); assert.equal(after.usage.totalRequests, before.usage.totalRequests + 1);
  assert.equal(after.usage.knownInputTokens, before.usage.knownInputTokens + outcome.usage.inputTokens);
  const filtered = f.store.listBillingRequests({ projectId: f.project.id, bookReviewTaskId: f.task.id });
  assert.equal(filtered.summary.totalRequests, before.usage.totalRequests + 1);
  assert(filtered.rows.some(row => row.subject.kind === 'book-review' && row.subject.stage === 'leaf'));
  assert(filtered.rows.some(row => row.subject.kind === 'book-review' && row.subject.stage === 'issue-review'));
  assert.equal(f.store.listBillingRequests({ imageTaskId: f.task.id }).summary.totalRequests, 0);
});

test('V2 delivery capability requires the exact scope packet in actual user bytes and cannot be forged or borrowed', t => {
  const f = issueFixture(t), input = f.prepare(), started = f.beginIssue(input);
  assert.throws(() => f.store.recordBookReviewDelivery(started.ticket, {}), code('BOOK_REVIEW_DELIVERY_INVALID'));
  const actual = { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: started.packet.text }] }) };
  assert.throws(() => prepareBookReviewDelivery(started.request.binding, { ...started.packet, scopeId: 'another-scope' }, actual), code('BOOK_REVIEW_DELIVERY_INVALID'));
  for (const messages of [[{ role: 'assistant', content: started.packet.text }], [{ role: 'user', content: started.packet.text }, { role: 'user', content: started.packet.text }]])
    assert.throws(() => prepareBookReviewDelivery(started.request.binding, started.packet, { ...actual, body: JSON.stringify({ messages }) }), code('BOOK_REVIEW_DELIVERY_INVALID'));
  const forgedBinding = { ...started.request.binding, requestId: 'another-request' };
  const borrowed = prepareBookReviewDelivery(forgedBinding, started.packet, actual);
  assert.throws(() => f.store.recordBookReviewDelivery(started.ticket, borrowed), code('BOOK_REVIEW_DELIVERY_INVALID'));
  const capability = prepareBookReviewDelivery(started.request.binding, started.packet, actual);
  f.store.recordBookReviewDelivery(started.ticket, capability); f.store.recordBookReviewDelivery(started.ticket, capability);
  f.store.recordReceivedBookReviewOutput(started.ticket, rawIssue(assessment(input))); f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('V2 reuses immutable raw output and accounting closure while keeping malformed model JSON as unadopted evidence', t => {
  const f = issueFixture(t), input = f.prepare(), started = f.beginIssue(input); deliver(f, started);
  assert.throws(() => f.store.closeBookReviewRequest(started.ticket), code('BOOK_REVIEW_ACCOUNTING_OPEN'));
  assert.throws(() => f.beginIssue(input), code('BOOK_REVIEW_REQUEST_BUSY'));
  const raw = { ...rawIssue(assessment(input)), toolCalls: [{ id: 'broken', name: 'submit_book_issue_review', arguments: '{"broken":' }] };
  const stored = f.store.recordReceivedBookReviewOutput(started.ticket, raw);
  assert.deepEqual(f.store.recordReceivedBookReviewOutput(started.ticket, raw), stored);
  assert.throws(() => f.store.recordReceivedBookReviewOutput(started.ticket, rawIssue(assessment(input))), code('BOOK_REVIEW_OUTPUT_CONFLICT'));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.throws(() => f.store.saveBookIssueReview(f.lease, started.request.id, assessment(input)));
  assert.equal(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).assessedIssues, 0);
  assert.equal(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw.toolCalls[0].arguments, '{"broken":');
});

test('request caps, unknown-usage stop and token caps apply cumulatively across real V1 and V2 attempts', t => {
  for (const budget of [
    { maxRequests: 5, unknownUsagePolicy: 'allow-with-request-cap' },
    { maxRequests: 100, unknownUsagePolicy: 'stop' },
    { maxRequests: 100, unknownUsagePolicy: 'allow-with-request-cap', maxTotalTokens: 700 },
  ]) {
    const f = issueFixture(t, { budget }); assert.equal(f.units.length, 4);
    const input = f.preparePage(), started = f.beginIssue(input);
    fail(f, started, budget.maxTotalTokens ? { ...failed, usage: outcome.usage } : failed);
    const usage = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage;
    assert.equal(usage.totalRequests, 5); assert.equal(usage.pendingRequests, 0);
    assert.throws(() => f.beginIssue(input), code('MODEL_BUDGET_EXCEEDED'));
    assert.equal(f.store.listBillingRequests({ bookReviewTaskId: f.task.id }).summary.totalRequests, 5);
  }
});

test('failed V2 attempts retained across replacement still consume the fixed budget and cannot reset policy', t => {
  const f = issueFixture(t, { budget: { maxRequests: 5, unknownUsagePolicy: 'allow-with-request-cap' } });
  const before = f.store.exportProjectBackup(f.project.id), input = f.preparePage(), started = f.beginIssue(input); fail(f, started);
  f.store.pauseBookReviewLease(f.lease, 'restore before scope');
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  assert.throws(() => f.store.getBookReviewRequest(f.project.id, started.request.id), code('BOOK_REVIEW_REQUEST_NOT_FOUND'));
  assert.equal(f.store.getBillingRequest(started.request.id).snapshot.version, 'billing-request-v4');
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, 5);
  const task = f.store.getBookReviewTask(f.project.id, f.task.id), settings = { connectionId: metadata.connectionId,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration, budget: f.budget };
  assert.throws(() => f.store.configureBookReviewExecution(f.project.id, f.task.id, { ...settings, budget: { ...f.budget, maxRequests: 6 } }), code('BOOK_REVIEW_BUDGET_FIXED'));
  f.store.configureBookReviewExecution(f.project.id, f.task.id, settings);
  f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  assert.throws(() => f.beginIssue(f.preparePage()), code('MODEL_BUDGET_EXCEEDED'));
});

test('V4 supports explicit API and subscription snapshots while rejecting protocol/source and legacy-field ambiguity', t => {
  const f = issueFixture(t), input = f.prepare();
  for (const [source, protocol] of [['chatgpt', 'openai-responses'], ['copilot', 'copilot-sdk'], ['openrouter', 'openai-completions']]) {
    const subscription = source !== 'openrouter';
    const descriptor = { ...metadata, protocol, billing: { source, mode: subscription ? 'subscription' : 'api', displayName: source, revision: subscription ? null : 1 } };
    const started = f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata: descriptor });
    const snapshot = f.store.getBillingRequest(started.request.id).snapshot;
    assert.doesNotThrow(() => validateBillingSnapshot(snapshot)); assert.equal(snapshot.billing.mode, descriptor.billing.mode);
    for (const mutate of [value => { value.subject.unitId = 'fake-leaf'; }, value => { value.subject.stage = 'leaf'; }, value => { value.subject.attemptId = 'other'; },
      value => { value.subject.scopeHash = 'bad'; }, value => { value.billing.source = 'legacy'; value.billing.mode = 'unknown'; }]) {
      const altered = structuredClone(snapshot); mutate(altered); assert.throws(() => validateBillingSnapshot(altered), code('INVALID_BILLING_DATA'));
    }
    fail(f, started);
  }
});

test('V2 archive rejects resigned changed owner claims, request identities, scope inputs and scope hashes', t => {
  const f = issueFixture(t), input = f.prepare(), started = f.beginIssue(input); fail(f, started);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(archive)));
  for (const mutate of [
    binding => { binding.ownerFence++; }, binding => { binding.claimSequence = 1; },
    binding => { binding.runId = 'unrelated-run'; }, binding => { binding.scopeHash = '0'.repeat(64); },
    binding => { binding.unitId = 'synthetic-unit'; },
    binding => { binding.input.scope.inputLedgerHash = '0'.repeat(64); binding.input.scopeHash = hash(binding.input.scope);
      binding.scopeHash = binding.input.scopeHash; binding.input.scopeId = binding.scopeId = `issue-scope-${binding.scopeHash}`;
      binding.packet.scopeHash = binding.scopeHash; binding.packet.scopeId = binding.scopeId; binding.packet.text = JSON.stringify(binding.input); binding.inputHash = hashText(binding.packet.text); },
  ]) {
    const forged = structuredClone(archive); resignRequest(forged, started.request.id, mutate);
    assert.throws(() => f.store.inspectProjectBackup(seal(forged)), code('INVALID_BACKUP'));
  }
});
