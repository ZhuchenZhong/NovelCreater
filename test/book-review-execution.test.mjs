import test from 'node:test';
import assert from 'node:assert/strict';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { prepareBookReviewDelivery } from '../dist/book-closure/execution-admission.js';
import { BookReviewWorker } from '../dist/book-closure/worker.js';
import { code, metadata, outcome, budget, fixture, leaf, rawFor, deliver, finish, seal } from './helpers/book-review-execution-fixture.mjs';

test('whole-book requests use independent billing v3, exact delivered raw and immutable leaf progress', t => {
  const f = fixture(t), started = f.begin(f.units[0]), assessment = leaf(started.request);
  const billing = f.store.getBillingRequest(started.request.id); assert.equal(billing.snapshot.version, 'billing-request-v3'); assert.equal(billing.chapter, null); assert.equal(billing.jobId, null);
  assert.equal(billing.subject.bindingHash, hashNarrativeValue(started.request.binding)); assert.equal(billing.subject.kind, 'book-review');
  assert.throws(() => f.store.recordBookReviewDelivery(started.ticket, {}), code('BOOK_REVIEW_DELIVERY_INVALID'));
  assert.throws(() => prepareBookReviewDelivery(started.request.binding, started.packet, { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'system', content: started.packet.text }] }) }), code('BOOK_REVIEW_DELIVERY_INVALID'));
  const saved = finish(f, started, assessment); assert.equal(saved.hash, hashNarrativeValue(assessment));
  assert.deepEqual(f.store.saveBookReviewAssessment(f.lease, started.request.id, assessment), saved);
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).assessedUnits, 1);
  assert.deepEqual(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).byView, {
    'reader-sequential': { totalUnits: f.units.filter(unit => unit.view === 'reader-sequential').length, assessedUnits: 1, unavailableUnits: 0 },
    'author-audit': { totalUnits: f.units.filter(unit => unit.view === 'author-audit').length, assessedUnits: 0, unavailableUnits: 0 },
  });
  assert.equal(f.store.getBookReviewTask(f.project.id, f.task.id).status, 'running');
  assert.equal(f.store.listBookReviewRequests(f.project.id, f.task.id).total, 1); assert.equal(f.store.listBookReviewAssessments(f.project.id, f.task.id).total, 1);
  assert.equal(f.store.listBillingRequests({ bookReviewTaskId: f.task.id }).summary.totalRequests, 1);
  assert.equal(f.store.listBillingRequests({ imageTaskId: f.task.id }).summary.totalRequests, 0);
  assert.throws(() => f.begin(f.units[0]), code('BOOK_REVIEW_ALREADY_ASSESSED'));
});

test('reader order and previous note are selected by the host, never author audit or arbitrary future notes', t => {
  const f = fixture(t), prose = f.units.filter(unit => unit.kind === 'prose'); assert.ok(prose.length > 1);
  const second = f.read(prose[1]); assert.throws(() => f.store.prepareBookReviewLeaf(f.lease, second.receipt.id), code('BOOK_REVIEW_READER_ORDER'));
  const first = f.begin(prose[0]), saved = finish(f, first), next = f.begin(prose[1]);
  assert.deepEqual(next.request.binding.input.previousReaderNote, { assessmentId: saved.id, hash: saved.hash, summary: saved.assessment.summary });
  assert.equal(next.packet.payloadHash, second.receipt.payloadHash); assert.equal(hashText(next.packet.text), next.request.binding.inputHash);
});

test('malformed JSON and SDK disagreement retain the complete terminal strings but cannot be adopted', async t => {
  const f = fixture(t), started = f.begin(f.units[0]); deliver(f, started);
  const raw = { ...rawFor(leaf(started.request)), toolCalls: [{ id: 'malformed', name: 'submit_book_assessment', arguments: '{"broken":' }] };
  const saved = f.store.recordReceivedBookReviewOutput(started.ticket, raw); assert.equal(saved.raw.toolCalls[0].arguments, '{"broken":');
  f.store.settleBookReviewRequest(started.ticket, outcome);
  assert.throws(() => f.store.saveBookReviewAssessment(f.lease, started.request.id, leaf(started.request)), code('BOOK_REVIEW_RAW_MISMATCH'));
  assert.deepEqual(f.store.recordReceivedBookReviewOutput(started.ticket, raw), saved);
  assert.throws(() => f.store.recordReceivedBookReviewOutput(started.ticket, rawFor(leaf(started.request))), code('BOOK_REVIEW_OUTPUT_CONFLICT'));
  f.store.closeBookReviewRequest(started.ticket); assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).assessedUnits, 0);
  const target = { unitId: f.units[0].id }, bill = f.store.getBillingRequest(started.request.id);
  assert.throws(() => f.store.getBookReviewRecoverableResult(f.lease, target), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.throws(() => f.store.adoptRecoveredBookReviewResult(f.lease, target), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.throws(() => f.begin(f.units[0]), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  f.store.pauseBookReviewLease(f.lease, 'paid-invalid-output'); f.store.resumeBookReviewTask(f.project.id, f.task.id);
  let providerCalls = 0;
  const result = await new BookReviewWorker(f.store, { metadata, createProvider() { providerCalls++; throw new Error('Must stop before creating another provider.'); } })
    .run(f.project.id, f.task.id, new AbortController().signal);
  assert.equal(result.task.reason, 'review-recovery-unavailable'); assert.equal(result.progress.assessedUnits, 0); assert.equal(providerCalls, 0);
  assert.equal(result.progress.usage.totalRequests, 1); assert.deepEqual(f.store.getBillingRequest(started.request.id), bill);
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id), saved);
});

test('successful output with missing or wrong tool or invalid schema cannot authorize a second request', t => {
  for (const edit of [raw => { raw.toolCalls = []; }, raw => { raw.toolCalls[0].name = 'unrelated_tool'; }, raw => { raw.toolCalls[0].arguments = '{}'; }]) {
    const f = fixture(t), started = f.begin(f.units[0]), raw = rawFor(leaf(started.request)); edit(raw); deliver(f, started);
    f.store.recordReceivedBookReviewOutput(started.ticket, raw); f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
    const target = { unitId: f.units[0].id }, bill = f.store.getBillingRequest(started.request.id);
    assert.throws(() => f.store.getBookReviewRecoverableResult(f.lease, target), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
    assert.throws(() => f.store.adoptRecoveredBookReviewResult(f.lease, target), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
    assert.throws(() => f.begin(f.units[0]), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
    assert.equal(f.store.listBookReviewRequests(f.project.id, f.task.id).total, 1); assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, 1);
    assert.deepEqual(f.store.getBillingRequest(started.request.id), bill); assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, raw);
  }
});

test('cancelled owner retains late raw and token cost but cannot publish leaf results or pause a replacement owner', t => {
  const f = fixture(t), started = f.begin(f.units[0]); deliver(f, started); f.store.cancelBookReviewTask(f.project.id, f.task.id);
  const raw = rawFor(leaf(started.request)); f.store.recordReceivedBookReviewOutput(started.ticket, raw);
  f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', usage: outcome.usage, cost: { currency: 'USD', amount: '0.0001' } });
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.equal(f.store.getBillingRequest(started.request.id).cost.amount, '0.0001');
  assert.throws(() => f.store.saveBookReviewAssessment(f.lease, started.request.id, leaf(started.request)), code('BOOK_REVIEW_LEASE_LOST'));
  assert.throws(() => f.store.pauseBookReviewLease(f.lease, 'old owner'), code('BOOK_REVIEW_LEASE_LOST'));
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, raw);
});

test('successor recovery requires closed local proof and never grants old leases or imported paid history execution rights', t => {
  const f = fixture(t, { maxRequests: 1, unknownUsagePolicy: 'stop' }), started = f.begin(f.units[0]), assessment = leaf(started.request), oldLease = f.lease;
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, rawFor(assessment)); f.store.settleBookReviewRequest(started.ticket, outcome);
  f.store.pauseBookReviewLease(oldLease, 'paid-before-close'); f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  const target = { unitId: f.units[0].id };
  assert.throws(() => f.store.getBookReviewRecoverableResult(f.lease, target), code('BOOK_REVIEW_ACCOUNTING_OPEN'));
  assert.throws(() => f.store.adoptRecoveredBookReviewResult(f.lease, target), code('BOOK_REVIEW_ACCOUNTING_OPEN'));
  assert.throws(() => f.store.saveBookReviewAssessment(f.lease, started.request.id, assessment), code('BOOK_REVIEW_LEASE_LOST'));
  f.store.closeBookReviewRequest(started.ticket);
  assert.throws(() => f.store.getBookReviewRecoverableResult(oldLease, target), code('BOOK_REVIEW_LEASE_LOST'));
  assert.throws(() => f.store.adoptRecoveredBookReviewResult(oldLease, target), code('BOOK_REVIEW_LEASE_LOST'));
  assert.throws(() => f.store.saveBookReviewAssessment(oldLease, started.request.id, assessment), code('BOOK_REVIEW_LEASE_LOST'));
  assert.deepEqual(f.store.getBookReviewRecoverableResult(f.lease, target), { kind: 'leaf', requestId: started.request.id, submission: assessment });
  assert.throws(() => f.store.saveBookReviewAssessment(f.lease, started.request.id, assessment), code('BOOK_REVIEW_LEASE_LOST'));
  assert.throws(() => f.begin(f.units[0]), code('BOOK_REVIEW_ADOPTION_REQUIRED'));
  const bill = f.store.getBillingRequest(started.request.id), raw = f.store.getReceivedBookReviewOutput(f.project.id, started.request.id);
  const archive = f.store.exportProjectBackup(f.project.id), restored = f.open(); restored.restoreProjectBackup(archive, { mode: 'import' });
  const task = restored.getBookReviewTask(f.project.id, f.task.id);
  restored.configureBookReviewExecution(f.project.id, f.task.id, { ...f.config, expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  restored.resumeBookReviewTask(f.project.id, f.task.id); const importedLease = restored.claimBookReviewTask(f.project.id, f.task.id);
  assert.throws(() => restored.getBookReviewRecoverableResult(importedLease, target), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.throws(() => restored.adoptRecoveredBookReviewResult(importedLease, target), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.throws(() => restored.saveBookReviewAssessment(importedLease, started.request.id, assessment), code('BOOK_REVIEW_LEASE_LOST'));
  const read = restored.retrieveBookReviewUnit(importedLease, { callId: 'cannot-repurchase-imported-success', unitId: target.unitId });
  assert.throws(() => restored.beginBookReviewRequest(importedLease, { readId: read.receipt.id, metadata }), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.equal(restored.listBookReviewRequests(f.project.id, f.task.id).total, 1);
  const displayed = f.store.getBookReviewRecoverableResult(f.lease, target); displayed.submission.summary = 'A modified display object is not a capability.';
  const saved = f.store.adoptRecoveredBookReviewResult(f.lease, target); assert.equal(saved.requestId, started.request.id); assert.deepEqual(saved.submission, assessment);
  assert.deepEqual(f.store.getBillingRequest(started.request.id), bill); assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id), raw);
  assert.equal(f.store.listBookReviewRequests(f.project.id, f.task.id).total, 1);
});

test('fixed budget counts failed and unknown independent billing requests; raw size failure is explicit', t => {
  const f = fixture(t, { maxRequests: 1, unknownUsagePolicy: 'allow-with-request-cap' }), started = f.begin(f.units[0]);
  assert.throws(() => f.store.recordReceivedBookReviewOutput(started.ticket, { protocol: 'openai-completions', terminal: 'stop', text: '雨'.repeat(50001), toolCalls: [] }), code('BOOK_REVIEW_OUTPUT_LIMIT'));
  assert.equal(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id), null);
  f.store.settleBookReviewRequest(started.ticket, { status: 'failed', usage: { status: 'unknown' }, errorCode: 'PROTOCOL_ERROR' }); f.store.closeBookReviewRequest(started.ticket);
  assert.throws(() => f.begin(f.units[0]), code('MODEL_BUDGET_EXCEEDED'));
  const task = f.store.getBookReviewTask(f.project.id, f.task.id);
  assert.throws(() => f.store.configureBookReviewExecution(f.project.id, f.task.id, { ...f.config, expectedFence: task.fence, budget: { ...budget, maxRequests: 100 } }), code('BOOK_REVIEW_BUDGET_FIXED'));
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, 1);
});

test('archive replays admitted leaf exact source/raw/delivery and rejects re-signed missing or forged proofs', t => {
  const f = fixture(t), started = f.begin(f.units[0]), saved = finish(f, started); f.store.pauseBookReviewLease(f.lease, 'done unit');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(archive)));
  assert(!JSON.stringify(archive).includes(started.ticket.token)); const restored = f.open(); restored.restoreProjectBackup(seal(archive), { mode: 'import' });
  assert.deepEqual(restored.getBookReviewAssessment(f.project.id, saved.id), saved); assert.equal(restored.getBookReviewRuntime(f.project.id, f.task.id).connectionId, null);
  for (const mutate of [a => { a.rows.book_review_deliveries = []; }, a => { a.rows.book_review_received_outputs = []; }, a => {
    const row = a.rows.book_review_received_outputs[0], raw = JSON.parse(row.payload); raw.toolCalls[0].arguments = '{}'; row.payload = JSON.stringify(raw); row.payload_hash = hashNarrativeValue(raw);
    row.code_points = [...row.payload].length; row.bytes = Buffer.byteLength(row.payload);
  }]) { const forged = structuredClone(archive); mutate(forged); assert.throws(() => f.store.inspectProjectBackup(seal(forged)), code('INVALID_BACKUP')); }
});

test('restore retains displaced successful requests in the independent ledger and cannot repurchase them with spare budget', t => {
  const f = fixture(t), before = f.store.exportProjectBackup(f.project.id), started = f.begin(f.units[0]);
  deliver(f, started); f.store.pauseBookReviewLease(f.lease, 'restore');
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  f.store.recordReceivedBookReviewOutput(started.ticket, rawFor(leaf(started.request)));
  f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', usage: outcome.usage }); f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.throws(() => f.store.getBookReviewRequest(f.project.id, started.request.id), code('BOOK_REVIEW_REQUEST_NOT_FOUND'));
  assert.ok(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id)); assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, 1);
  const task = f.store.getBookReviewTask(f.project.id, f.task.id); f.store.configureBookReviewExecution(f.project.id, f.task.id, { ...f.config, expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  const target = { unitId: f.units[0].id }, bill = f.store.getBillingRequest(started.request.id);
  assert.throws(() => f.store.getBookReviewRecoverableResult(f.lease, target), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.throws(() => f.store.adoptRecoveredBookReviewResult(f.lease, target), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.throws(() => f.begin(f.units[0]), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.equal(f.store.listBookReviewRequests(f.project.id, f.task.id).total, 0);
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, 1); assert.deepEqual(f.store.getBillingRequest(started.request.id), bill);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('restoring before runtime configuration cannot raise a task budget anchored by independent billing', t => {
  const f = fixture(t, { maxRequests: 1, unknownUsagePolicy: 'allow-with-request-cap' }), started = f.begin(f.units[0]);
  f.store.settleBookReviewRequest(started.ticket, { status: 'failed', usage: { status: 'unknown' }, errorCode: 'NETWORK' }); f.store.closeBookReviewRequest(started.ticket);
  f.store.pauseBookReviewLease(f.lease, 'restore to before config'); f.store.restoreProjectBackup(f.unconfiguredArchive, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  assert.equal(f.store.getBookReviewRuntime(f.project.id, f.task.id), null); const task = f.store.getBookReviewTask(f.project.id, f.task.id);
  assert.throws(() => f.store.configureBookReviewExecution(f.project.id, f.task.id, { ...f.config, budget, expectedFence: task.fence, restorationGeneration: task.restorationGeneration }), code('BOOK_REVIEW_BUDGET_FIXED'));
  f.store.configureBookReviewExecution(f.project.id, f.task.id, { ...f.config, expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id); assert.throws(() => f.begin(f.units[0]), code('MODEL_BUDGET_EXCEEDED'));
});

test('real subscription descriptors may have no profile revision but cannot masquerade as API billing', t => {
  for (const [source, protocol] of [['chatgpt', 'openai-responses'], ['copilot', 'copilot-sdk']]) {
    const f = fixture(t), read = f.read(f.units[0]);
    const descriptor = { ...metadata, protocol, billing: { source, mode: 'subscription', displayName: source, revision: null } };
    const started = f.store.beginBookReviewRequest(f.lease, { readId: read.receipt.id, metadata: descriptor });
    assert.equal(f.store.getBillingRequest(started.request.id).revision, null); assert.equal(f.store.getBillingRequest(started.request.id).mode, 'subscription');
    f.store.settleBookReviewRequest(started.ticket, { status: 'failed', usage: { status: 'unknown' }, errorCode: 'NETWORK' }); f.store.closeBookReviewRequest(started.ticket);
    assert.throws(() => f.store.beginBookReviewRequest(f.lease, { readId: read.receipt.id, metadata: { ...descriptor, billing: { ...descriptor.billing, mode: 'api' } } }), code('INVALID_MODEL_METADATA'));
  }
});

test('queued preflight failures pause only the exact task epoch and never a running or replacement owner', t => {
  const f = fixture(t); assert.equal(f.store.pauseQueuedBookReviewTask(f.project.id, f.task.id, f.task.fence, f.task.restorationGeneration, 'old preflight').status, 'running');
  f.store.pauseBookReviewLease(f.lease, 'prepare'); const queued = f.store.resumeBookReviewTask(f.project.id, f.task.id);
  assert.equal(f.store.pauseQueuedBookReviewTask(f.project.id, f.task.id, queued.fence - 1, queued.restorationGeneration, 'old preflight').status, 'queued');
  assert.equal(f.store.pauseQueuedBookReviewTask(f.project.id, f.task.id, queued.fence, queued.restorationGeneration, 'auth unavailable').reason, 'auth unavailable');
  assert.equal(f.store.pauseQueuedBookReviewTask(f.project.id, 'absent-task', 0, 0, 'absent'), null);
});

test('restored pending execution stays interrupted while its original authority records a late succeeded ledger outcome', t => {
  const f = fixture(t), started = f.begin(f.units[0]); deliver(f, started); const pending = f.store.exportProjectBackup(f.project.id);
  f.store.pauseBookReviewLease(f.lease, 'replace pending'); f.store.restoreProjectBackup(pending, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  f.store.recordReceivedBookReviewOutput(started.ticket, rawFor(leaf(started.request))); f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  const interrupted = f.store.getBookReviewRequest(f.project.id, started.request.id); assert.equal(interrupted.outcome.status, 'failed'); assert.equal(interrupted.outcome.errorCode, 'PROVIDER_ERROR');
  assert.equal(f.store.getBillingRequest(started.request.id).outcome.status, 'succeeded');
  assert.throws(() => f.store.saveBookReviewAssessment(f.lease, started.request.id, leaf(started.request)), code('BOOK_REVIEW_LEASE_LOST'));
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(archive)));
  const forged = structuredClone(archive); forged.rows.book_review_requests[0].outcome = JSON.stringify({ status: 'cancelled', usage: { status: 'unknown' }, errorCode: 'CANCELLED' });
  assert.throws(() => f.store.inspectProjectBackup(seal(forged)), code('INVALID_BACKUP'));
  const task = f.store.getBookReviewTask(f.project.id, f.task.id);
  f.store.configureBookReviewExecution(f.project.id, f.task.id, { ...f.config, expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  const target = { unitId: f.units[0].id }, bill = f.store.getBillingRequest(started.request.id);
  assert.throws(() => f.store.getBookReviewRecoverableResult(f.lease, target), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.throws(() => f.store.adoptRecoveredBookReviewResult(f.lease, target), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.throws(() => f.begin(f.units[0]), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.equal(f.store.listBookReviewRequests(f.project.id, f.task.id).total, 1);
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, 1); assert.deepEqual(f.store.getBillingRequest(started.request.id), bill);
});
