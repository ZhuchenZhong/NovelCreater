import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { completionFixture, completionResponse } from './helpers/book-completion-fixture.mjs';
import { metadata, outcome, deliver, seal, code } from './helpers/book-review-execution-fixture.mjs';
import { omitEmptyBookRepairWorkTables } from './helpers/backup-schema.mjs';

function resume(f) {
  const current = f.store.getBookReviewTask(f.project.id, f.reviewId);
  f.store.configureBookReviewExecution(f.project.id, f.reviewId, { connectionId: metadata.connectionId, budget: f.budget,
    expectedFence: current.fence, restorationGeneration: current.restorationGeneration });
  f.store.resumeBookReviewTask(f.project.id, f.reviewId);
  f.lease = f.store.claimBookReviewTask(f.project.id, f.reviewId);
}
function receive(f, input, mutate) {
  const started = f.store.beginBookRepairPlanningRequest(f.lease, { scopeId: input.scopeId, metadata });
  const { submission } = completionResponse(input); mutate?.(submission);
  const raw = { protocol: 'openai-completions', terminal: 'tool_calls', text: '',
    toolCalls: [{ id: 'repair-plan-call', name: 'submit_book_synthesis', arguments: `\n${JSON.stringify(submission)}\n` }] };
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, raw);
  f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', usage: outcome.usage, cost: { currency: 'USD', amount: '0.0002' } });
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  return { started, submission, raw };
}
function adoptedRows(archive) {
  const scopes = new Set(archive.rows.book_review_work_scopes.filter(row => row.purpose === 'book-repair-plan').map(row => row.id));
  return archive.rows.book_review_work_results.filter(row => scopes.has(row.scope_id));
}

test('actual final targets enter paid planning pages, survive reopen/restore and produce only a compact parent descriptor', { timeout: 120000 }, async t => {
  let early = false;
  const f = await completionFixture(t, { advance: false, planning: false,
    budget: { maxRequests: 300, unknownUsagePolicy: 'allow-with-request-cap' },
    changeSubmission(submission, input) {
      if (!early && input.scope.documentPage) {
        early = true; submission.verdict = 'needs-revision';
        submission.concerns = Array.from({ length: 3 }, (_, index) => ({ title: `早期意见 ${index}`,
          detail: `原件页中的意见必须进入实际规划。EARLY-${index}-尾标记`, repair: 'revise', evidence: [] }));
      }
      if (input.scope.purpose === 'book-final') submission.concerns[0].detail += ' FINAL-NEW-尾标记';
    } });
  assert.equal(f.reviewResult.task.reason, 'book-repair-planning-incomplete');
  assert.equal(f.aggregate.finalVerdict, 'needs-revision');
  const before = f.store.getBookRepairPlanningProgress(f.project.id, f.run.id);
  assert.equal(before.required, true); assert.equal(before.ready, false); assert.equal(before.targetCount, 4);
  resume(f);
  const first = f.store.prepareNextBookRepairPlanning(f.lease, f.run.id), paid = receive(f, first);
  const saved = f.store.saveBookRepairPlanning(f.lease, paid.started.request.id, paid.submission);
  assert.deepEqual(f.store.saveBookRepairPlanning(f.lease, paid.started.request.id, paid.submission), saved);
  const pending = f.store.prepareNextBookRepairPlanning(f.lease, f.run.id); assert(pending);
  f.store.pauseBookReviewLease(f.lease, 'test-planning-reopen');
  const partialText = f.store.exportProjectBackup(f.project.id), partial = JSON.parse(partialText);
  assert.equal(partial.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(adoptedRows(partial).length, 1);
  const downgraded = { ...structuredClone(partial), schema: 31 }; omitEmptyBookRepairWorkTables(downgraded);
  assert.throws(() => f.store.inspectProjectBackup(seal(downgraded)), code('INVALID_BACKUP'));
  f.store.close(); f.store = f.open({ filename: f.filename });
  assert.equal(f.store.getBookRepairPlanningProgress(f.project.id, f.run.id).pendingScopeId, pending.scopeId);
  const imported = f.open(); imported.restoreProjectBackup(partialText, { mode: 'import' });
  assert.deepEqual(adoptedRows(JSON.parse(imported.exportProjectBackup(f.project.id))), adoptedRows(partial));
  resume(f); const delivered = [first];
  for (;;) {
    const input = f.store.prepareNextBookRepairPlanning(f.lease, f.run.id); if (!input) break;
    delivered.push(input); const current = receive(f, input);
    f.store.saveBookRepairPlanning(f.lease, current.started.request.id, current.submission);
  }
  const done = f.store.getBookRepairPlanningProgress(f.project.id, f.run.id);
  assert.equal(done.ready, true); assert.equal(done.plannedTargets, 4); assert.equal(done.unavailableTargets, 0);
  for (const marker of ['EARLY-0-尾标记', 'EARLY-1-尾标记', 'EARLY-2-尾标记', 'FINAL-NEW-尾标记'])
    assert(delivered.some(input => input.scope.document.page.text.includes(marker)), marker);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(adoptedRows(archive).length, delivered.length);
  for (const result of adoptedRows(archive)) {
    const request = f.store.getBookReviewRequest(f.project.id, result.request_id);
    const bill = f.store.getBillingRequest(result.request_id);
    assert.equal(request.binding.version, 'book-review-request-v4'); assert.equal(bill.snapshot.version, 'billing-request-v6');
    assert.equal(bill.subject.scopePurpose, 'book-repair-plan'); assert.equal(bill.cost.amount, '0.0002');
    assert(archive.rows.book_review_deliveries.some(row => row.request_id === result.request_id));
  }
  assert.equal(archive.rows.book_review_requests.filter(row => JSON.parse(row.binding).scopeId === first.scopeId).length, 1);
  f.store.pauseBookReviewLease(f.lease, 'book-needs-revision'); f.advance();
  assert.equal(f.completion.step.kind, 'write'); assert.equal(f.repair.version, 'book-completion-repair-v2');
  assert.equal(f.repair.targets.count, 4); assert.equal(f.repair.planning.resultSetHash, done.resultSetHash);
  assert.equal(Object.hasOwn(f.repair, 'issues'), false); assert.equal(Object.hasOwn(f.repair, 'concerns'), false);
  assert(Buffer.byteLength(JSON.stringify(f.repair)) < 20000);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
  t.diagnostic(JSON.stringify({ actualPlanningRequests: delivered.length, targets: done.targetCount,
    descriptorBytes: Buffer.byteLength(JSON.stringify(f.repair)), originalAdoptedRequestRetried: false }));
});

test('a paid planning response without delivery cannot be adopted or purchased again after resume', { timeout: 120000 }, async t => {
  const f = await completionFixture(t, { advance: false, planning: false }); resume(f);
  const input = f.store.prepareNextBookRepairPlanning(f.lease, f.run.id), { submission } = completionResponse(input);
  const missing = f.store.beginBookRepairPlanningRequest(f.lease, { scopeId: input.scopeId, metadata });
  f.store.recordReceivedBookReviewOutput(missing.ticket, { protocol: 'openai-completions', terminal: 'tool_calls', text: '',
    toolCalls: [{ id: 'undelivered', name: 'submit_book_synthesis', arguments: JSON.stringify(submission) }] });
  f.store.settleBookReviewRequest(missing.ticket, outcome); f.store.closeBookReviewRequest(missing.ticket);
  assert.throws(() => f.store.saveBookRepairPlanning(f.lease, missing.request.id, submission), code('BOOK_REVIEW_ASSESSMENT_REQUIRED'));
  const bill = f.store.getBillingRequest(missing.request.id), raw = f.store.getReceivedBookReviewOutput(f.project.id, missing.request.id);
  const planning = f.store.getBookRepairPlanningProgress(f.project.id, f.run.id);
  const usage = f.store.getBookReviewExecutionProgress(f.project.id, f.reviewId).usage;
  assert.equal(bill.status, 'succeeded'); assert(raw);
  assert.equal(planning.ready, false); assert.equal(planning.plannedTargets, 0); assert.equal(planning.pendingScopeId, input.scopeId);
  const noRepurchase = () => {
    assert.throws(() => f.store.beginBookRepairPlanningRequest(f.lease, { scopeId: input.scopeId, metadata }), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
    const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
    const requests = archive.rows.book_review_requests.filter(row => JSON.parse(row.binding).scopeId === input.scopeId);
    assert.deepEqual(requests.map(row => row.id), [missing.request.id]);
    assert.equal(archive.rows.book_review_deliveries.some(row => row.request_id === missing.request.id), false);
    assert.equal(adoptedRows(archive).length, 0);
    assert.deepEqual(f.store.getBillingRequest(missing.request.id), bill);
    assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, missing.request.id), raw);
    assert.deepEqual(f.store.getBookRepairPlanningProgress(f.project.id, f.run.id), planning);
    assert.deepEqual(f.store.getBookReviewExecutionProgress(f.project.id, f.reviewId).usage, usage);
  };
  noRepurchase();
  f.store.pauseBookReviewLease(f.lease, 'test-undelivered-planning'); resume(f); noRepurchase();
  f.store.pauseBookReviewLease(f.lease, 'book-repair-planning-incomplete'); f.advance();
  assert.equal(f.completion.step.kind, 'review'); assert.equal(f.completion.reason, 'book-repair-planning-incomplete');
  assert.equal(f.completion.repairRounds, 0);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('a delivered unavailable planning assignment is adopted but cannot create a writer', { timeout: 120000 }, async t => {
  const f = await completionFixture(t, { advance: false, planning: false }); resume(f);
  const input = f.store.prepareNextBookRepairPlanning(f.lease, f.run.id);
  const current = receive(f, input, value => { value.status = 'unavailable'; value.actions = []; });
  f.store.saveBookRepairPlanning(f.lease, current.started.request.id, current.submission);
  assert.equal(f.store.getBookRepairPlanningProgress(f.project.id, f.run.id).unavailableTargets, 1);
  f.store.pauseBookReviewLease(f.lease, 'book-repair-planning-unavailable'); f.advance();
  assert.equal(f.completion.step.kind, 'review'); assert.equal(f.completion.reason, 'book-repair-planning-unavailable');
  assert.equal(f.store.getBillingRequest(current.started.request.id).status, 'succeeded');
  assert(f.store.getReceivedBookReviewOutput(f.project.id, current.started.request.id));
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(adoptedRows(archive).length, 1); assert.equal(adoptedRows(archive)[0].request_id, current.started.request.id);
  assert(archive.rows.book_review_deliveries.some(row => row.request_id === current.started.request.id));
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});
