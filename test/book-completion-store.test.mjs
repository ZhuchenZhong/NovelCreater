import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createCompletionFixture, completionFixture, completionReviewWorker } from './helpers/book-completion-fixture.mjs';
import { metadata, outcome, finish } from './helpers/book-review-execution-fixture.mjs';
import { writingFixture } from './helpers/book-writing-fixture.mjs';
import { runControlledWriter } from './helpers/book-repair-work-fixture.mjs';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
const code = value => error => error?.code === value;

async function repair(f, unchanged = false) {
  f.workMetadata = metadata;
  return (await runControlledWriter(f, { overrides: input => input.scope.stage === 'apply' && !unchanged
    ? { status: 'changed', revisedText: `${input.scope.scratch.text}\n她把旧信交给弟弟，向他说明了隐瞒的缘由。` } : {} })).result;
}

test('book completion billing filter retains writer and review history across parent rollback with scoped pagination', async t => {
  const f = writingFixture(t), pid = f.project.id, parent = f.refresh(), taskId = parent.id;
  assert.equal((await f.write('begin-review')).status, 'completed');
  const writerId = parent.step.childId, written = f.store.listBillingRequests({ bookCompletionTaskId: taskId });
  assert.equal(written.rows.length, 1); assert.equal(written.rows[0].activity.operation, 'book-intent');
  const next = f.advance(), review = f.store.getBookReviewTask(pid, next.step.childId);
  f.store.configureBookReviewExecution(pid, review.id, { connectionId: metadata.connectionId, budget: parent.settings.budget,
    expectedFence: review.fence, restorationGeneration: review.restorationGeneration });
  f.now += 100;
  f.lease = f.store.claimBookReviewTask(pid, review.id);
  const unit = f.store.listBookReviewUnits(pid, review.id, { limit: 1 }).items[0];
  const read = f.store.retrieveBookReviewUnit(f.lease, { callId: 'parent-billing-review', unitId: unit.id });
  const started = f.store.beginBookReviewRequest(f.lease, { readId: read.receipt.id, metadata });
  f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', cost: { currency: 'USD', amount: '0.003' } });
  finish(f, started);
  const selection = { bookCompletionTaskId: taskId, projectId: pid, source: 'openrouter', modelId: metadata.modelId, limit: 1 };
  const first = f.store.listBillingRequests(selection), second = f.store.listBillingRequests({ ...selection, cursor: first.nextCursor });
  assert.deepEqual(first.rows.map(row => row.id), [started.request.id]); assert.deepEqual(second.rows.map(row => row.id), [written.rows[0].id]);
  assert.equal(first.summary.totalRequests, 2); assert.equal(first.summary.knownInputTokens, '200'); assert.equal(first.summary.knownOutputTokens, '100');
  assert.equal(first.summary.actualUSD, '0.003'); assert.equal(first.summary.actualRequests, 1); assert.equal(first.summary.unknownRequests, 1);
  assert.equal(first.summary.estimatedUSD, '0');
  assert.deepEqual(second.summary, first.summary); assert.equal(second.nextCursor, null);
  assert.equal(f.refresh().usage.totalRequests, first.summary.totalRequests);
  assert.throws(() => f.store.listBillingRequests({ ...selection, bookCompletionTaskId: 'other-parent', cursor: first.nextCursor }), code('INVALID_BILLING_CURSOR'));
  for (const filter of [{ jobId: writerId }, { operation: 'book-intent' }])
    assert.deepEqual(f.store.listBillingRequests({ bookCompletionTaskId: taskId, ...filter }).rows.map(row => row.id), [written.rows[0].id]);
  for (const filter of [{ bookReviewTaskId: review.id }, { operation: 'review' }, { from: f.now, to: f.now + 1 }])
    assert.deepEqual(f.store.listBillingRequests({ bookCompletionTaskId: taskId, ...filter }).rows.map(row => row.id), [started.request.id]);
  const foreign = f.store.createProject({ title: '另一部小说', genres: ['现实'], brief: '不属于这项成书任务。' });
  for (const filter of [{ projectId: foreign.id }, { source: 'chatgpt' }, { creationUpdateTaskId: taskId }, { imageTaskId: review.id }, { jobId: writerId, bookReviewTaskId: review.id }])
    assert.equal(f.store.listBillingRequests({ bookCompletionTaskId: taskId, ...filter }).summary.totalRequests, 0);
  assert.equal(f.store.listBillingRequests({ bookCompletionTaskId: 'unknown-parent' }).summary.totalRequests, 0);
  const bills = [started.request.id, written.rows[0].id].map(id => f.store.getBillingRequest(id)), hashBefore = hash(bills);
  f.store.pauseBookCompletion(pid, taskId);
  f.store.restoreProjectBackup(f.unconfiguredArchive, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(pid).fingerprint });
  assert.throws(() => f.store.getBookCompletion(pid, taskId), code('BOOK_COMPLETION_NOT_FOUND'));
  assert.deepEqual(f.store.listBillingRequests(selection), first, 'The absent parent cannot hide independently retained child bills');
  assert.deepEqual(f.store.listBillingRequests({ ...selection, cursor: first.nextCursor }), second);
  assert.equal(hash(bills.map(row => f.store.getBillingRequest(row.id))), hashBefore);
});

test('book completion connection recovery evidence uses retained review bills and the global revision without changing history', t => {
  const f = createCompletionFixture(t), pid = f.project.id, taskId = f.completion.id;
  const evidence = () => f.store.getBookCompletionConnectionRecoveryEvidence(pid, taskId);
  assert.deepEqual(evidence(), { targetConnectionId: metadata.connectionId, latest: null, maxKnownRevision: null });
  const other = f.store.createProject({ title: '另一项费用历史', genres: ['现实'], brief: '只共享本机连接编号。' });
  const job = f.store.createJob(other.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' });
  const otherLease = f.store.claimJob(other.id, job.id, 300000);
  const record = (connectionId, revision) => {
    const request = f.store.beginModelRequest(otherLease, { ...metadata, connectionId, billing: { ...metadata.billing, revision } });
    f.store.finishModelRequest(otherLease, request.id, outcome); f.store.closeModelRequestAccounting(otherLease, request.id);
  };
  record(metadata.connectionId, 17); record('unrelated-connection', 999);
  assert.deepEqual(evidence(), { targetConnectionId: metadata.connectionId, latest: null, maxKnownRevision: 17 });
  const task = f.store.getBookReviewTask(pid, f.reviewId);
  f.store.configureBookReviewExecution(pid, task.id, { connectionId: metadata.connectionId, budget: f.budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  const before = f.store.exportProjectBackup(pid);
  f.lease = f.store.claimBookReviewTask(pid, task.id);
  const unit = f.store.listBookReviewUnits(pid, task.id, { limit: 1 }).items[0];
  const read = f.store.retrieveBookReviewUnit(f.lease, { callId: 'connection-recovery-review', unitId: unit.id });
  const started = f.store.beginBookReviewRequest(f.lease, { readId: read.receipt.id, metadata }); finish(f, started);
  const expected = { targetConnectionId: metadata.connectionId, latest: { requestId: started.request.id,
    source: metadata.billing.source, mode: metadata.billing.mode, modelId: metadata.modelId, protocol: metadata.protocol,
    revision: 1 }, maxKnownRevision: 17 };
  const bills = () => hash(f.store.listBillingRequests().rows.map(row => f.store.getBillingRequest(row.id)));
  const paidHash = bills(), settings = structuredClone(f.refresh().settings);
  assert.deepEqual(evidence(), expected); assert.equal(f.refresh().usage.totalRequests, 1);
  assert.throws(() => f.store.getBookCompletionConnectionRecoveryEvidence(other.id, taskId), code('BOOK_COMPLETION_NOT_FOUND'));
  assert.throws(() => f.store.getBookCompletionConnectionRecoveryEvidence(pid, 'missing-task'), code('BOOK_COMPLETION_NOT_FOUND'));
  f.store.pauseBookCompletion(pid, taskId);
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(pid).fingerprint });
  assert.equal(f.store.listBookReviewRequests(pid, task.id).total, 0, 'The old local request is absent after rollback');
  assert.deepEqual(evidence(), expected, 'Retained independent bills still identify the parent connection');
  assert.equal(f.refresh().usage.totalRequests, 1); assert.deepEqual(f.refresh().settings, settings); assert.equal(bills(), paidHash);
  const db = new DatabaseSync(f.filename);
  try {
    db.prepare("UPDATE book_completion_tasks SET settings=json_set(settings,'$.connectionId','changed-without-original-request') WHERE id=?").run(taskId);
    assert.throws(evidence, code('BOOK_COMPLETION_HISTORY_MISSING'));
  } finally { db.close(); }
});

test('book completion connection recovery evidence includes retained initial writer bills after rollback', t => {
  const f = writingFixture(t), pid = f.project.id, parent = f.refresh(), taskId = parent.id;
  const evidence = () => f.store.getBookCompletionConnectionRecoveryEvidence(pid, taskId);
  assert.deepEqual(evidence(), { targetConnectionId: metadata.connectionId, latest: null, maxKnownRevision: null });
  const before = f.store.exportProjectBackup(pid), lease = f.store.claimJob(pid, parent.step.childId, 300000);
  const request = f.store.beginModelRequest(lease, { ...metadata, billing: { ...metadata.billing, revision: 3 } });
  f.store.finishModelRequest(lease, request.id, outcome); f.store.closeModelRequestAccounting(lease, request.id);
  const expected = { targetConnectionId: metadata.connectionId, latest: { requestId: request.id,
    source: metadata.billing.source, mode: metadata.billing.mode, modelId: metadata.modelId, protocol: metadata.protocol,
    revision: 3 }, maxKnownRevision: 3 };
  const bill = f.store.getBillingRequest(request.id);
  assert.deepEqual(evidence(), expected); assert.equal(f.refresh().usage.totalRequests, 1);
  f.store.pauseBookCompletion(pid, taskId);
  f.store.restoreProjectBackup(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(pid).fingerprint });
  assert.equal(f.store.listModelRequests(pid, parent.step.childId).length, 0);
  assert.deepEqual(evidence(), expected); assert.deepEqual(f.store.getBillingRequest(request.id), bill);
  assert.equal(f.refresh().usage.totalRequests, 1); assert.deepEqual(f.refresh().settings, parent.settings);
});

test('repair child creation is durable, changes parent fence and rejects delayed advance after reopen', async t => {
  const f = await completionFixture(t, { advance: false }), before = f.refresh();
  const first = f.advance(); assert.equal(first.step.kind, 'write'); assert(first.fence > before.fence);
  assert.throws(() => f.store.advanceBookCompletion(f.project.id, first.id, { fence: before.fence, generation: before.generation }), code('BOOK_COMPLETION_OWNER_CHANGED'));
  f.tight(undefined); assert.equal(f.advance().step.childId, first.step.childId);
  const parent = f.refresh();
  assert.equal(f.store.createBookCompletion(f.project.id, { requestId: parent.requestId, ...(({ version, ...s }) => s)(parent.settings) }).step.childId, first.step.childId);
  assert.throws(() => f.store.createBookCompletion(f.project.id, { requestId: parent.requestId, ...(({ version, ...s }) => s)(parent.settings), maxRepairRounds: 4 }), code('BOOK_COMPLETION_REQUEST_CONFLICT'));
});

test('a clean actual complete review completes only its current manuscript; later policy edits make it historical', async t => {
  const f = await completionFixture(t, { createConcern: false });
  assert.equal(f.refresh().status, 'completed'); assert.equal(f.refresh().current, true);
  const project = f.store.getProject(f.project.id);
  f.store.updatePolicy(f.project.id, { ...project.policy, maxRevisions: project.policy.maxRevisions + 1 });
  assert.equal(f.refresh().current, false); assert.equal(f.refresh().status, 'completed');
});

test('missing repair plan pauses with all final findings intact and creates no writing job', async t => {
  const f = await completionFixture(t, { repairPlan: false });
  assert.equal(f.refresh().status, 'paused'); assert.equal(f.refresh().reason, 'book-repair-plan-unavailable');
  assert.equal(f.refresh().repairRounds, 0); assert.equal(f.refresh().step.kind, 'review');
  assert.equal(f.aggregate.finalVerdict, 'needs-revision');
});

test('identical republished prose is no textual progress even when candidate and plan identities changed', async t => {
  const f = await completionFixture(t);
  const job = await repair(f, true);
  assert.equal(job.status, 'completed'); assert.equal(job.revision.status, 'published');
  assert.equal(f.advance().reason, 'book-repair-no-text-change');
  assert.equal(f.refresh().step.kind, 'write');
});

test('published repair creates a fresh complete review basis and retains old concerns as historical repair input', async t => {
  const f = await completionFixture(t), originalBasis = f.repair.source.basisHash, originalResult = f.repair.source.resultId;
  const job = await repair(f);
  assert.equal(job.status, 'completed');
  const next = f.advance(); assert.equal(next.step.kind, 'review'); assert.equal(next.step.ordinal, 2);
  const newReview = f.store.getBookReviewTask(f.project.id, next.step.childId);
  assert.notEqual(newReview.basis.basisHash, originalBasis); assert.equal(newReview.current, true);
  assert.equal(f.store.getBookReviewTask(f.project.id, f.reviewId).current, false);
  const result = await completionReviewWorker(f, { createConcern: false }).run(f.project.id, next.step.childId, new AbortController().signal);
  assert.equal(result.task.reason, 'book-review-passed'); assert.equal(f.advance().status, 'completed');
  assert.equal(f.store.getJobRepairContext(f.project.id, job.id).source.resultId, originalResult);
  assert(f.refresh().usage.totalRequests > f.actual.filter(r => r.input.taskId === f.reviewId).length);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('same unresolved semantic problems stop automatic retries at the configured no-progress limit', async t => {
  const f = await completionFixture(t, { maxNoProgressRounds: 1 });
  assert.equal((await repair(f)).status, 'completed');
  const next = f.advance();
  await completionReviewWorker(f).run(f.project.id, next.step.childId, new AbortController().signal);
  assert.equal(f.advance().reason, 'book-repair-no-progress'); assert.equal(f.refresh().repairRounds, 1);
});

test('repair round cap still applies when the next review identifies a different problem', async t => {
  const f = await completionFixture(t, { maxRepairRounds: 1, maxNoProgressRounds: 1 });
  assert.equal((await repair(f)).status, 'completed');
  const next = f.advance();
  await completionReviewWorker(f, { changeSubmission(submission) {
    if (submission.purpose === 'book-final') submission.concerns[0].detail = '这次发现另一项节奏问题，仍需修订。';
  } }).run(f.project.id, next.step.childId, new AbortController().signal);
  assert.equal(f.advance().reason, 'book-repair-round-limit'); assert.equal(f.refresh().repairRounds, 1);
});

test('revision publication with an unsettled writing request cannot start a new review', async t => {
  const f = await completionFixture(t), lease = f.store.claimJob(f.project.id, f.child.id);
  const request = f.store.beginModelRequest(lease, metadata);
  f.store.pauseOwnedJob(lease, 'simulated-restart'); f.store.prepareJobResume(f.project.id, f.child.id);
  assert.equal((await repair(f)).status, 'completed');
  assert.throws(() => f.advance(), code('BOOK_COMPLETION_SETTLEMENT_PENDING'));
  f.store.finishModelRequest(lease, request.id, outcome); f.store.closeModelRequestAccounting(lease, request.id);
  assert.equal(f.advance().step.kind, 'review');
});

test('global request cap includes earlier review, rejects child budget changes and stops before creating another bill', async t => {
  const measure = await completionFixture(t, { advance: false }), cap = measure.refresh().usage.totalRequests + 1;
  const f = await completionFixture(t, { budget: { maxRequests: cap, unknownUsagePolicy: 'allow-with-request-cap' } });
  assert.throws(() => f.store.setModelBudget(f.project.id, f.child.id, { maxRequests: 10000, unknownUsagePolicy: 'allow-with-request-cap' }), code('BOOK_COMPLETION_BUDGET_FIXED'));
  const lease = f.store.claimJob(f.project.id, f.child.id), first = f.store.beginModelRequest(lease, metadata);
  f.store.finishModelRequest(lease, first.id, outcome); f.store.closeModelRequestAccounting(lease, first.id);
  assert.equal(f.refresh().usage.totalRequests, cap);
  assert.throws(() => f.store.beginModelRequest(lease, metadata), code('BOOK_COMPLETION_REQUEST_LIMIT'));
  assert.equal(f.refresh().usage.totalRequests, cap);
});

test('parent pause fences the child, blocks late mutation and preserves complete repair requirements on resume', async t => {
  const f = await completionFixture(t), lease = f.store.claimJob(f.project.id, f.child.id), context = f.store.getBookRepairWritingContext(lease);
  const paused = f.store.pauseBookCompletion(f.project.id, f.completion.id);
  assert.equal(paused.status, 'paused'); assert.equal(f.store.getJob(f.project.id, f.child.id).status, 'paused');
  assert.throws(() => f.store.beginModelRequest(lease, metadata), code('BOOK_COMPLETION_NOT_RUNNING'));
  f.store.resumeBookCompletion(f.project.id, f.completion.id); f.store.prepareJobResume(f.project.id, f.child.id);
  const fresh = f.store.claimJob(f.project.id, f.child.id);
  assert.throws(() => f.store.getBookRepairWritingContext(lease), error => ['LEASE_LOST', 'JOB_LEASE_LOST'].includes(error.code));
  assert.deepEqual(f.store.getBookRepairWritingContext(fresh), context);
});

test('a missing original final raw output cannot authorize child creation', async t => {
  const f = await completionFixture(t, { advance: false }), db = new DatabaseSync(f.filename);
  const final = db.prepare("SELECT r.request_id FROM book_review_work_results r JOIN book_review_work_scopes s ON s.id=r.scope_id WHERE r.task_id=? AND s.purpose='book-final'").get(f.reviewId);
  db.prepare('DELETE FROM book_review_received_outputs WHERE request_id=?').run(final.request_id); db.close();
  assert.throws(() => f.advance()); assert.equal(f.refresh().step.kind, 'review'); assert.equal(f.refresh().repairRounds, 0);
});
