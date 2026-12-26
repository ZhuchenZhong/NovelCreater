import test from 'node:test';
import assert from 'node:assert/strict';
import { aggregateFixture, aggregateSubmission, finishAggregate, rawAggregate } from './helpers/book-aggregate-review-fixture.mjs';
import { code, metadata, outcome, deliver, seal } from './helpers/book-review-execution-fixture.mjs';
import { prepareBookReviewDelivery } from '../dist/book-closure/execution-admission.js';
import { validateBillingSnapshot, billingHash } from '../dist/billing/domain.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { hashText } from '../dist/core/domain.js';

const fail = (f, started) => { f.store.settleBookReviewRequest(started.ticket, { status: 'failed', usage: { status: 'unknown' }, errorCode: 'NETWORK' }); f.store.closeBookReviewRequest(started.ticket); };

test('aggregate requests bind all three purposes to exact V3 packets and V5 bills through actual adoption and replay', t => {
  const f = aggregateFixture(t, { sourceText: '她把信放回口袋，沿着河岸走向那座旧桥。'.repeat(80),
    readingLimits: { maxTextCodePoints: 80, maxPayloadCodePoints: 4000, maxPayloadBytes: 16000, maxRanges: 1 } }),
    before = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id), purposes = [];
  for (;;) {
    const input = f.prepareAggregate(); if (!input) break;
    const started = f.beginAggregate(input), binding = started.request.binding, bill = f.store.getBillingRequest(started.request.id);
    purposes.push(input.scope.purpose);
    assert.equal(binding.version, 'book-review-request-v3'); assert.equal(binding.stage, input.scope.purpose === 'book-final' ? 'final-review' : 'synthesis');
    assert.equal(started.packet.stage, binding.stage); assert.equal(started.packet.text, JSON.stringify(input)); assert.equal(binding.inputHash, hashText(started.packet.text));
    assert.equal(binding.scopeId, `aggregate-scope-${hash(input.scope)}`); assert.equal(binding.runId, f.run.id); assert.deepEqual(binding.input, input);
    assert.equal(binding.ownerFence, f.lease.fence); assert.equal(binding.restorationGeneration, f.lease.restorationGeneration);
    const claim = f.store.listBookReviewEvents(f.project.id, f.task.id, { limit: 100 }).items.find(event => event.sequence === binding.claimSequence);
    assert.equal(claim.type, 'book-review.claimed'); assert.deepEqual(claim.data, { fence: f.lease.fence, generation: f.lease.restorationGeneration });
    assert.equal(bill.snapshot.version, 'billing-request-v5'); assert.equal(bill.subject.scopePurpose, input.scope.purpose); assert.equal(bill.subject.stage, binding.stage);
    assert.equal(bill.subject.bindingHash, hash(binding)); assert.equal(bill.subject.policyHash, binding.policyHash); assert.equal(bill.chapter, null); assert.equal(bill.jobId, null);
    assert.equal(Object.hasOwn(binding, 'unitId'), false); assert.equal(Object.hasOwn(bill.subject, 'unitId'), false);
    assert.throws(() => f.store.saveBookReviewAssessment(f.lease, started.request.id, {}), code('BOOK_REVIEW_REQUEST_STAGE'));
    assert.throws(() => f.store.saveBookSourceReview(f.lease, started.request.id, {}));
    assert.throws(() => f.store.saveBookIssueReview(f.lease, started.request.id, {}));
    const saved = finishAggregate(f, started, aggregateSubmission(input, purposes.length === 1 ? { verdict: 'needs-revision',
      concerns: [{ title: '整书节奏仍需修订', detail: '基于所给评述序列的受控整体判断，不声称引用新的正文。', repair: 'revise', evidence: [] }] } : {})); assert.equal(saved.requestId, started.request.id);
  }
  assert.deepEqual([...new Set(purposes)].sort(), ['book-final', 'book-reconcile', 'book-reduce']);
  const after = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id);
  assert.equal(after.totalUnits, before.totalUnits); assert.equal(after.assessedUnits, before.assessedUnits);
  assert.equal(after.usage.totalRequests, before.usage.totalRequests + purposes.length);
  assert.equal(after.usage.knownInputTokens, before.usage.knownInputTokens + outcome.usage.inputTokens * purposes.length);
  assert.equal(f.store.listBillingRequests({ bookReviewTaskId: f.task.id }).summary.totalRequests, after.usage.totalRequests);
  const progress = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id);
  assert.equal(progress.finalVerdict, 'needs-revision'); assert.equal(progress.gateAllowed, false); assert(progress.finalResultId);
  assert.equal(f.store.getBookReviewTask(f.project.id, f.task.id).status, 'running');
  const archive = f.store.exportProjectBackup(f.project.id); assert.doesNotThrow(() => f.store.inspectProjectBackup(archive));
  const target = f.open(); target.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(target.getBookAggregateReviewProgress(f.project.id, f.run.id), progress);
});

test('aggregate delivery rejects borrowed versions and roles while malformed original output stays paid without a result', t => {
  const f = aggregateFixture(t), input = f.prepareAggregate(), started = f.beginAggregate(input), submission = aggregateSubmission(input);
  const wire = { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: started.packet.text }] }) };
  const borrowed = prepareBookReviewDelivery({ ...started.request.binding, version: 'book-review-request-v2' }, started.packet, wire);
  assert.throws(() => f.store.recordBookReviewDelivery(started.ticket, borrowed), code('BOOK_REVIEW_DELIVERY_INVALID'));
  assert.throws(() => prepareBookReviewDelivery(started.request.binding, started.packet, { ...wire, body: JSON.stringify({ messages: [{ role: 'assistant', content: started.packet.text }] }) }), code('BOOK_REVIEW_DELIVERY_INVALID'));
  deliver(f, started);
  const invalid = { ...rawAggregate(submission), toolCalls: [{ id: 'invalid-aggregate', name: 'submit_book_synthesis', arguments: '{"broken":' }] };
  f.store.recordReceivedBookReviewOutput(started.ticket, invalid); f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.throws(() => f.store.saveBookAggregateReview(f.lease, started.request.id, submission));
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, invalid);
  assert.equal(f.store.getBillingRequest(started.request.id).outcome.status, 'succeeded'); assert.deepEqual(f.prepareAggregate(), input);
  assert.equal(f.store.getBookAggregateReviewProgress(f.project.id, f.run.id).finalResultId, null);
});

test('late V3 raw and V5 cost survive pre-scope restoration and remain in the fixed cumulative task budget', t => {
  const f = aggregateFixture(t), before = f.store.exportProjectBackup(f.project.id), usage = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage;
  const input = f.prepareAggregate(), started = f.beginAggregate(input), submission = aggregateSubmission(input); deliver(f, started);
  f.store.pauseBookReviewLease(f.lease, 'restore-before-late-aggregate');
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  f.store.recordReceivedBookReviewOutput(started.ticket, rawAggregate(submission)); f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.throws(() => f.store.saveBookAggregateReview(f.lease, started.request.id, submission));
  assert.throws(() => f.store.getBookReviewRequest(f.project.id, started.request.id), code('BOOK_REVIEW_REQUEST_NOT_FOUND'));
  const task = f.store.getBookReviewTask(f.project.id, f.task.id), settings = { connectionId: metadata.connectionId, budget: f.budget, expectedFence: task.fence, restorationGeneration: task.restorationGeneration };
  assert.throws(() => f.store.configureBookReviewExecution(f.project.id, f.task.id, { ...settings, budget: { ...f.budget, maxRequests: f.budget.maxRequests + 1 } }), code('BOOK_REVIEW_BUDGET_FIXED'));
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, usage.totalRequests + 1);
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.knownInputTokens, usage.knownInputTokens + outcome.usage.inputTokens);
  const retained = f.store.exportProjectBackup(f.project.id); assert.doesNotThrow(() => f.store.inspectProjectBackup(retained));
  const archive = JSON.parse(retained); assert.equal(archive.rows.book_review_work_scopes.filter(row => row.purpose.startsWith('book-')).length, 0);
  const target = f.open(); target.restoreProjectBackup(retained, { mode: 'import' });
  assert.equal(target.getBillingRequest(started.request.id).snapshot.version, 'billing-request-v5');
  assert.deepEqual(target.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, rawAggregate(submission));
  f.store.configureBookReviewExecution(f.project.id, f.task.id, settings); f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  const retry = f.prepareAggregate(); assert.equal(retry.scopeId, input.scopeId);
  assert.throws(() => f.store.getBookReviewRecoverableResult(f.lease, { scopeId: retry.scopeId }), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.throws(() => f.store.adoptRecoveredBookReviewResult(f.lease, { scopeId: retry.scopeId }), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.throws(() => f.beginAggregate(retry), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, usage.totalRequests + 1);
});

test('V5 validates API and subscription identity and rejects source, issue, and stage-purpose impersonation', t => {
  const f = aggregateFixture(t), input = f.prepareAggregate();
  for (const [source, protocol] of [['openrouter', 'openai-completions'], ['chatgpt', 'openai-responses'], ['copilot', 'copilot-sdk']]) {
    const subscription = source !== 'openrouter', descriptor = { ...metadata, protocol, billing: { source, mode: subscription ? 'subscription' : 'api', displayName: source, revision: subscription ? null : 1 } };
    const started = f.store.beginBookAggregateReviewRequest(f.lease, { scopeId: input.scopeId, metadata: descriptor }), snapshot = f.store.getBillingRequest(started.request.id).snapshot;
    assert.doesNotThrow(() => validateBillingSnapshot(snapshot));
    for (const edit of [value => { value.subject.stage = 'issue-review'; }, value => { value.subject.stage = 'final-review'; }, value => { value.subject.scopePurpose = 'source-part'; }, value => { value.version = 'billing-request-v4'; }, value => { value.subject.attemptId = 'borrowed'; }]) {
      const changed = structuredClone(snapshot); edit(changed); assert.throws(() => validateBillingSnapshot(changed), code('INVALID_BILLING_DATA'));
    }
    fail(f, started);
  }
});

test('resigned aggregate request and billing claims cannot impersonate older versions or another immutable scope', t => {
  const f = aggregateFixture(t), started = f.beginAggregate(f.prepareAggregate()); fail(f, started);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  for (const edit of [binding => { binding.version = 'book-review-request-v2'; }, binding => { binding.ownerFence++; }, binding => { binding.stage = 'final-review'; }, binding => { binding.runId = 'other-run'; }]) {
    const forged = structuredClone(archive), row = forged.rows.book_review_requests.find(row => row.id === started.request.id), binding = JSON.parse(row.binding); edit(binding); row.binding = JSON.stringify(binding);
    const billing = forged.rows.billing_requests.find(row => row.request_id === started.request.id), snapshot = JSON.parse(billing.snapshot);
    snapshot.subject.bindingHash = hash(binding); billing.snapshot = JSON.stringify(snapshot); billing.snapshot_hash = billingHash(snapshot);
    assert.throws(() => f.store.inspectProjectBackup(seal(forged)), code('INVALID_BACKUP'));
  }
});
