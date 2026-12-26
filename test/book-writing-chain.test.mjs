import assert from 'node:assert/strict';
import test from 'node:test';
import { hashText } from '../dist/core/domain.js';
import { bookWritingChainFixture, originalChapters, repairedChapter } from './helpers/book-writing-chain-fixture.mjs';

// Both complete reviews now include real source, issue and aggregate pages.
// The worker's 30-second lease and request budgets remain unchanged.
test('empty novel and uploaded material autonomously pass design, two batches, full review, one repair and a fresh final gate over actual sessions', { timeout: 900000 }, async t => {
  const started = performance.now();
  const trace = progress => { if (process.env.NOVEL_CHAIN_TRACE === '1') process.stdout.write(`${JSON.stringify({ elapsedMs: Math.round(performance.now() - started), ...progress })}\n`); };
  const f = await bookWritingChainFixture(t, process.env.NOVEL_CHAIN_TRACE === '1' ? {
    ...(process.env.NOVEL_CHAIN_DATABASE ? { filename: process.env.NOVEL_CHAIN_DATABASE } : {}),
    onProgress: trace,
  } : {});
  assert.equal(f.store.listAccepted(f.project.id).length, 0);
  assert.equal(f.parent.step.payload.purpose, 'initial-write');
  f.runner.resume(f.project.id, f.parent.id); await f.runner.wait(f.parent.id); f.verify();
  trace({ phase: 'verification', operation: 'runner-finished' });
  const done = f.current();
  assert.equal(done.status, 'completed', JSON.stringify({ reason: done.reason, child: f.store.listJobs(f.project.id), operations: f.operations.map(x => x.operation) }));
  assert.equal(done.reason, 'current-manuscript-review-passed'); assert.equal(done.current, true);
  assert.equal(done.writingBatches, 2); assert.equal(done.repairRounds, 1);
  assert.deepEqual(f.operations.filter(row => row.operation === 'design').map(row => row.stage), ['direction', 'foundation', 'architecture', 'review']);
  assert.equal(f.operations.filter(row => row.operation === 'organize').length, 1);
  assert.equal(f.operations.filter(row => row.operation === 'book-intent').length, 2);
  assert.equal(f.writingRemotes.length, 3, 'Initial writer, continuation writer and repair writer all have separate drained production sessions');
  const creation = f.store.getProjectCreation(f.project.id);
  assert.equal(creation.status, 'ready'); assert.equal(creation.intake.completed.length, 1);
  assert.equal(creation.input.sources[0].source.materialId, f.material.materialId);
  const jobs = f.store.listJobs(f.project.id);
  for (const job of jobs) assert.equal(job.status, 'completed');
  const initial = jobs.find(job => job.startChapter === 1), continuation = jobs.find(job => job.startChapter === 2 && job.kind === 'append');
  const repair = jobs.find(job => job.kind === 'revision');
  assert.equal(f.store.getBookIntentResult(f.project.id, initial.id).submission.action, 'continue-writing');
  assert.equal(f.store.getBookIntentResult(f.project.id, continuation.id).submission.action, 'begin-review');
  assert.equal(f.store.getBookIntentResult(f.project.id, repair.id), null, 'Repair follows review directly and does not consume another writing batch');
  assert.equal(repair.revision.status, 'published');
  assert.deepEqual(f.store.listAccepted(f.project.id).map(row => row.text), [originalChapters[0], repairedChapter]);
  const repairContext = f.store.getJobRepairContext(f.project.id, repair.id);
  assert.equal(repairContext.version, 'book-completion-repair-v2');
  const workInputs = f.writingRemotes.flatMap(remote => remote.workPayloads);
  for (const stage of ['apply', 'verify']) {
    const work = workInputs.filter(input => input.scope.stage === stage);
    assert(work.length > 0, `The actual repair writer must execute ${stage}`);
    assert.deepEqual([...new Set(work.map(input => input.scope.assignment.targetIndex))].sort((a, b) => a - b),
      Array.from({ length: repairContext.targets.count }, (_value, index) => index));
    for (const input of work) {
      assert.equal(input.scope.jobId, repair.id); assert.deepEqual(input.scope.parent, repairContext);
      const pages = work.filter(item => item.scope.assignment.targetIndex === input.scope.assignment.targetIndex
        && item.scope.assignment.actionIndex === input.scope.assignment.actionIndex).map(item => item.scope.document.page.index);
      assert.deepEqual(pages, Array.from({ length: input.scope.document.manifest.pageCount }, (_value, index) => index));
    }
  }
  const first = f.store.getBookReviewTask(f.project.id, f.firstReviewId()), last = f.store.getBookReviewTask(f.project.id, done.step.childId);
  assert.notEqual(first.id, last.id); assert.notEqual(first.basis.basisHash, last.basis.basisHash);
  assert.equal(first.current, false); assert.equal(last.current, true);
  const run = f.store.getBookReviewSynthesis(f.project.id, last.id), final = f.store.getBookAggregateReviewProgress(f.project.id, run.id);
  assert.equal(final.finalVerdict, 'complete'); assert.equal(final.gateAllowed, true);
  const issues = f.store.listBookReviewIssueHeads(f.project.id, run.id).items;
  assert.equal(issues.length, 1); assert.equal(issues[0].disposition, 'resolved');
  assert(issues[0].evidence.some(item => item.sourceId === f.store.getAcceptedChapter(f.project.id, 2).candidateId));
  assert.equal(new Set(f.reviewInputs.map(input => input.taskId ?? input.scope.taskId)).size, 2);
  const requestCount = f.reviewInputs.length + f.writingRemotes.reduce((sum, remote) => sum + remote.requests.length, 0);
  assert.equal(done.usage.totalRequests, requestCount); assert.equal(done.usage.pendingRequests, 0); assert.equal(done.usage.unknownRequests, 0);
  assert.equal(done.usage.knownInputTokens, requestCount * 100); assert.equal(done.usage.knownOutputTokens, requestCount * 30);
  for (const operation of f.operations) {
    const receipts = f.store.listReceivedModelSubmissions(f.project.id, { jobId: operation.jobId, limit: 100 }).items;
    if (operation.operation === 'book-intent') {
      const boundHash = hashText(JSON.stringify({ operation: 'book-intent', context: operation.context }));
      const result = f.store.getBookIntentResult(f.project.id, operation.jobId);
      const receipt = receipts.find(row => row.id === result.receivedSubmissionId);
      assert.equal(receipt.contextHash, boundHash); assert.equal(receipt.requestId, result.requestId);
      assert.equal(receipt.binding.intentScopeId, operation.context.intent.scopeId);
    }
  }
  assert.equal(f.runner.isActive(done.id), false);
  for (const job of jobs) assert.equal(f.writing.isActive(job.id), false);
  trace({ phase: 'verification', operation: 'archive-export-start' });
  const archive = f.store.exportProjectBackup(f.project.id);
  trace({ phase: 'verification', operation: 'archive-exported', bytes: Buffer.byteLength(archive) });
  f.store.inspectProjectBackup(archive);
  trace({ phase: 'verification', operation: 'archive-inspected' });
  const rows = JSON.parse(archive).rows;
  assert.equal(rows.book_repair_work_requests.length, workInputs.length);
  for (const input of workInputs) {
    const request = rows.book_repair_work_requests.find(row => JSON.parse(row.binding).scopeId === input.scopeId); assert(request);
    assert.deepEqual(JSON.parse(request.binding).input, input);
    const raw = JSON.parse(rows.book_repair_work_received_outputs.find(row => row.request_id === request.id).payload);
    const adopted = rows.book_repair_work_results.find(row => row.request_id === request.id); assert(adopted);
    assert.deepEqual(JSON.parse(raw.toolCalls[0].arguments), JSON.parse(adopted.payload));
    assert(rows.book_repair_work_deliveries.some(row => row.request_id === request.id));
    assert.equal(f.store.getBillingRequest(request.id).snapshot.version, 'billing-request-v7');
    assert.equal(f.store.getBillingRequest(request.id).status, 'succeeded');
  }
  assert.deepEqual(rows.book_completion_steps.map(row => JSON.parse(row.payload).purpose), ['initial-write', 'continue-write', 'review', 'repair-write', 'review']);
  const restored = f.open(); restored.restoreProjectBackup(archive, { mode: 'import' });
  trace({ phase: 'verification', operation: 'archive-restored' });
  const imported = restored.getBookCompletion(f.project.id, done.id);
  assert.equal(imported.status, 'paused'); assert.equal(imported.reason, 'book-completion-restored');
  assert.equal(imported.writingBatches, 2); assert.equal(imported.repairRounds, 1);
  assert.equal(imported.usage.totalRequests, requestCount);
  assert.deepEqual(restored.getJobRepairContext(f.project.id, repair.id), f.store.getJobRepairContext(f.project.id, repair.id));
  restored.inspectProjectBackup(restored.exportProjectBackup(f.project.id));
  trace({ phase: 'verification', operation: 'restored-archive-inspected' });
});
