import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkFixture, receiveWork, runControlledWriter } from './helpers/book-repair-work-fixture.mjs';
import { seal, code } from './helpers/book-review-execution-fixture.mjs';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';

const unavailable = { status: 'unavailable', findings: ['本次无法确认全文与目标一致，保留原稿重新核验。'] };
const expectation = (f, pass) => ({ previousPassId: pass.id, previousPassHash: pass.hash,
  previousResultSetHash: f.store.getBookRepairWorkProgress(f.project.id, pass.id).resultSetHash,
  currentCandidateId: pass.start.currentCandidateId, textHash: pass.start.initialScratch.textHash });
function claim(f) {
  const job = f.store.getJob(f.project.id, f.child.id);
  if (job.status === 'running') f.store.pauseJob(f.project.id, f.child.id, 'Controlled retry handoff.');
  f.store.resumeJob(f.project.id, f.child.id); f.lease = f.store.claimJob(f.project.id, f.child.id);
}
function drain(f, pass, overrides) {
  const sent = [];
  for (;;) {
    const input = f.store.prepareNextBookRepairWork(f.lease, pass.id); if (!input) break;
    const paid = receiveWork(f, input, { overrides }); f.store.saveBookRepairWork(f.lease, paid.requestId, paid.submission); sent.push({ input, ...paid });
  }
  return sent;
}
const archive = f => JSON.parse(f.store.exportProjectBackup(f.project.id));
function retained(before, after) {
  for (const table of ['book_repair_work_passes', 'book_repair_work_scopes', 'book_repair_work_results', 'book_repair_work_materializations',
    'book_repair_work_requests', 'book_repair_work_deliveries', 'book_repair_work_received_outputs', 'billing_requests', 'billing_observations', 'model_requests']) {
    for (const row of before.rows[table] ?? []) assert(after.rows[table].some(current => JSON.stringify(current) === JSON.stringify(row)), `${table} retains each old row`);
  }
}

test('explicit verify attempts are bounded, idempotent, candidate fixed and fully paid without changing old evidence', { timeout: 120000 }, async t => {
  const f = await createWorkFixture(t), stopped = await runControlledWriter(f, { overrides: input => input.scope.stage === 'verify' ? unavailable : {} });
  assert.equal(stopped.result.status, 'blocked'); assert.equal(stopped.result.reason, 'book-repair-work-unavailable');
  const original = f.store.getLatestBookRepairWork(f.project.id, f.child.id, f.input.scope.chapter, 'verify'); assert.equal(original.attempt, 0);
  const originalExpected = expectation(f, original), originalCandidate = f.store.getCandidate(f.project.id, originalExpected.currentCandidateId);
  const saved = archive(f), beforeUsage = f.store.getModelUsage(f.project.id, f.child.id);
  const resumed = await runControlledWriter(f); assert.equal(resumed.sent.length, 0); assert.equal(resumed.result.status, 'blocked');
  claim(f);
  for (const changed of [{ ...originalExpected, textHash: hash('wrong-text') }, { ...originalExpected, previousResultSetHash: hash('wrong-results') }])
    assert.throws(() => f.store.retryBookRepairVerification(f.lease, changed), code('BOOK_REPAIR_VERIFY_RETRY_CHANGED'));
  const first = f.store.retryBookRepairVerification(f.lease, originalExpected); assert.equal(first.attempt, 1);
  assert.equal(first.start.version, 'book-repair-work-start-v2'); assert.equal(first.start.retry.previousPassId, original.id);
  assert.deepEqual(f.store.retryBookRepairVerification(f.lease, originalExpected), first);
  assert.equal(archive(f).rows.book_repair_work_scopes.length, saved.rows.book_repair_work_scopes.length, 'authorizing retry does not compile a future page');
  const input = f.store.prepareNextBookRepairWork(f.lease, first.id);
  assert.equal(input.scope.version, 'book-repair-work-scope-v2'); assert.equal(input.scope.document.page.index, 0);
  assert.equal(input.scope.previousWorkResultId, null); assert.equal(input.scope.previousStatus, null);
  assert.equal(input.scope.currentCandidateId, originalCandidate.id); assert.equal(input.scope.scratch.text, originalCandidate.text);
  assert.throws(() => f.store.retryBookRepairVerification(f.lease, expectation(f, first)));
  const firstSent = drain(f, first, unavailable); assert(firstSent.length >= 2);
  const second = f.store.retryBookRepairVerification(f.lease, expectation(f, first)); assert.equal(second.attempt, 2);
  assert.deepEqual(f.store.retryBookRepairVerification(f.lease, originalExpected), first, 'old double submit cannot authorize attempt two');
  const secondSent = drain(f, second, unavailable); assert.equal(secondSent.length, firstSent.length);
  assert.throws(() => f.store.retryBookRepairVerification(f.lease, expectation(f, second)), code('BOOK_REPAIR_VERIFY_RETRY_LIMIT'));
  assert.deepEqual(f.store.getCandidate(f.project.id, originalCandidate.id), originalCandidate);
  assert.equal(f.store.getLatestBookRepairWork(f.project.id, f.child.id, original.chapter, 'verify').id, second.id);
  for (const sent of [...firstSent, ...secondSent]) {
    const bill = f.store.getBillingRequest(sent.requestId); assert.equal(bill.snapshot.version, 'billing-request-v8');
    assert.deepEqual(bill.snapshot.repair.retry, sent.input.scope.retry);
  }
  const usage = f.store.getModelUsage(f.project.id, f.child.id);
  assert.equal(usage.totalRequests, beforeUsage.totalRequests + firstSent.length + secondSent.length);
  const final = archive(f); retained(saved, final); assert.doesNotThrow(() => f.store.inspectProjectBackup(JSON.stringify(final)));
  const tampered = structuredClone(final), row = tampered.rows.book_repair_work_passes.find(value => value.id === second.id), start = JSON.parse(row.payload);
  start.retry.previousPassId = original.id; start.retry.previousPassHash = original.hash;
  row.payload = JSON.stringify(start); row.hash = hash(start); row.id = `repair-work-pass-${row.hash}`;
  assert.throws(() => f.store.inspectProjectBackup(seal(tampered)), code('INVALID_BACKUP'));
});

test('a pending explicit attempt restores on the same candidate and only its complete fresh verification permits publication', { timeout: 120000 }, async t => {
  const f = await createWorkFixture(t);
  await runControlledWriter(f, { overrides: input => input.scope.stage === 'verify' ? unavailable : {} });
  const original = f.store.getLatestBookRepairWork(f.project.id, f.child.id, f.input.scope.chapter, 'verify'), expected = expectation(f, original);
  claim(f); const retry = f.store.retryBookRepairVerification(f.lease, expected), input = f.store.prepareNextBookRepairWork(f.lease, retry.id);
  const first = receiveWork(f, input); f.store.saveBookRepairWork(f.lease, first.requestId, first.submission);
  const pending = f.store.prepareNextBookRepairWork(f.lease, retry.id); assert(pending);
  assert.equal(f.store.getBookRepairWorkProgress(f.project.id, retry.id).complete, false);
  f.store.pauseJob(f.project.id, f.child.id, 'Controlled retry recovery.'); const before = archive(f);
  const oldLease = f.lease, restored = f.open(); restored.restoreProjectBackup(JSON.stringify(before), { mode: 'import' }); f.store = restored;
  assert.deepEqual(archive(f).rows.book_repair_work_results, before.rows.book_repair_work_results);
  assert.throws(() => restored.beginBookRepairWorkRequest(oldLease, { scopeId: pending.scopeId, metadata: f.workMetadata }));
  restored.configureRestoredJob(f.project.id, f.child.id, { expectedFence: restored.getJob(f.project.id, f.child.id).fence, connectionId: f.workMetadata.connectionId, mcpBindings: [] });
  restored.resumeBookCompletion(f.project.id, f.completion.id);
  const finished = await runControlledWriter(f); assert.equal(finished.result.status, 'completed', finished.result.reason);
  assert.equal(finished.result.revision.status, 'published'); assert.equal(finished.sent.length, 1);
  assert.equal(finished.sent[0].input.scopeId, pending.scopeId); assert.equal(finished.sent[0].input.scope.currentCandidateId, expected.currentCandidateId);
  assert.equal(restored.getBookRepairWorkProgress(f.project.id, retry.id).status, 'satisfied');
  const after = archive(f); retained(before, after);
  assert.doesNotThrow(() => restored.inspectProjectBackup(JSON.stringify(after)));
  const missing = structuredClone(after); missing.rows.book_repair_work_results = missing.rows.book_repair_work_results.filter(row => row.request_id !== finished.sent[0].requestId);
  assert.throws(() => restored.inspectProjectBackup(seal(missing)), code('INVALID_BACKUP'));
});
