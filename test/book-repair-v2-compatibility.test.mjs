import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { aggregateSubmission, finishAggregate } from './helpers/book-aggregate-review-fixture.mjs';
import { metadata } from './helpers/book-review-execution-fixture.mjs';

const V2 = 'book-aggregate-review-scope-v2';
const tables = ['book_review_work_scopes', 'book_review_work_results', 'book_review_received_outputs',
  'book_review_requests', 'book_review_deliveries', 'billing_requests', 'billing_observations',
  'book_completion_steps', 'book_completion_anchors'];
const evidence = archive => Object.fromEntries(tables.map(table => [table, archive.rows[table]]));
function golden(name) {
  const text = readFileSync(new URL(`./helpers/book-repair-v2-${name}-golden.json`, import.meta.url), 'utf8');
  const provenance = JSON.parse(readFileSync(new URL(`./helpers/book-repair-v2-${name}-golden-provenance.json`, import.meta.url), 'utf8'));
  assert.equal(createHash('sha256').update(text).digest('hex'), provenance.archiveFileSha256);
  assert.equal(provenance.sourceCommit, '313a27e'); assert.match(provenance.generatedWith, /unchanged pre-V3 dist/u);
  const archive = JSON.parse(text); assert.equal(archive.schema, 31);
  return { text, provenance, archive };
}
function open(t) {
  const store = new NovelStore(':memory:', { now: () => 10000 }); t.after(() => store.close()); return store;
}

test('unchanged pre-V3 V2 pending history restores exactly and continues only under its frozen original contract', { timeout: 120000 }, t => {
  const old = golden('pending'), p = old.provenance, store = open(t);
  const originalPending = old.archive.rows.book_review_work_scopes.find(row => row.id === p.pendingScopeId); assert(originalPending);
  assert.equal(JSON.parse(originalPending.payload).version, V2);
  assert(old.archive.rows.book_review_work_results.some(row => row.id === p.adoptedResultId));
  store.inspectProjectBackup(old.text); store.restoreProjectBackup(old.text, { mode: 'import' });
  assert.deepEqual(evidence(JSON.parse(store.exportProjectBackup(p.projectId))), evidence(old.archive));
  const baseline = store.getBookReviewExecutionProgress(p.projectId, p.taskId).usage.totalRequests;
  const task = store.getBookReviewTask(p.projectId, p.taskId), runtime = store.getBookReviewRuntime(p.projectId, p.taskId);
  store.configureBookReviewExecution(p.projectId, p.taskId, { connectionId: metadata.connectionId, budget: runtime.policy.budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  store.resumeBookReviewTask(p.projectId, p.taskId);
  const f = { store, lease: store.claimBookReviewTask(p.projectId, p.taskId) }; let continued = 0;
  for (;;) {
    const input = store.prepareNextBookAggregateReview(f.lease, p.runId); if (!input) break;
    assert.equal(input.scope.version, V2); assert.equal(Object.hasOwn(input.scope, 'targets'), false);
    if (continued === 0) {
      assert.equal(input.scopeId, p.pendingScopeId); assert.equal(input.scopeHash, originalPending.hash);
      assert.deepEqual(input.scope, JSON.parse(originalPending.payload));
    }
    const submission = aggregateSubmission(input); assert.equal(submission.version, 'book-aggregate-review-v1');
    const started = store.beginBookAggregateReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
    finishAggregate(f, started, submission); continued++; assert(continued < 300);
  }
  assert(continued > 0); assert(store.getBookAggregateReviewProgress(p.projectId, p.runId).finalResultId);
  assert.equal(store.getBookReviewExecutionProgress(p.projectId, p.taskId).usage.totalRequests, baseline + continued);
  const current = JSON.parse(store.exportProjectBackup(p.projectId));
  assert(current.rows.book_review_work_scopes.filter(row => row.purpose.startsWith('book-')).every(row => JSON.parse(row.payload).version === V2));
  for (const table of tables) for (const row of old.archive.rows[table])
    assert.deepEqual(current.rows[table].find(candidate => (row.id !== undefined ? candidate.id === row.id : candidate.request_id === row.request_id)), row);
  const recovered = open(t); recovered.restoreProjectBackup(store.exportProjectBackup(p.projectId), { mode: 'import' });
  assert.deepEqual(recovered.getBookAggregateReviewProgress(p.projectId, p.runId), store.getBookAggregateReviewProgress(p.projectId, p.runId));
  assert.deepEqual(evidence(JSON.parse(recovered.exportProjectBackup(p.projectId))), evidence(current));
});

test('a genuine V2 final with legacy repairPlan can still authorize its original private suffix writer after restore', { timeout: 120000 }, async t => {
  const old = golden('completion'), p = old.provenance, store = open(t);
  const finalRow = old.archive.rows.book_review_work_results.find(row => row.id === p.finalResultId); assert(finalRow);
  const final = JSON.parse(finalRow.payload); assert.equal(final.version, 'book-aggregate-review-v1');
  assert.equal(final.repairPlan.version, 'book-repair-plan-v1');
  const finalScope = old.archive.rows.book_review_work_scopes.find(row => row.id === final.scopeId); assert.equal(JSON.parse(finalScope.payload).version, V2);
  store.inspectProjectBackup(old.text); store.restoreProjectBackup(old.text, { mode: 'import' });
  assert.deepEqual(evidence(JSON.parse(store.exportProjectBackup(p.projectId))), evidence(old.archive));
  const paused = store.getBookCompletion(p.projectId, p.completionId); assert.equal(paused.status, 'paused');
  assert.equal(paused.step.kind, 'review'); assert.equal(paused.step.childId, p.taskId);
  const running = store.resumeBookCompletion(p.projectId, p.completionId);
  const advanced = store.advanceBookCompletion(p.projectId, p.completionId, { fence: running.fence, generation: running.generation });
  assert.equal(advanced.step.kind, 'write'); assert.equal(advanced.repairRounds, 1);
  const context = store.getJobRepairContext(p.projectId, advanced.step.childId);
  assert.equal(context.version, 'book-completion-repair-v1'); assert.deepEqual(context.plan, final.repairPlan);
  assert.equal(context.source.runId, p.runId); assert.equal(context.source.resultId, p.finalResultId);
  assert.deepEqual(context.concerns.map(({ hash: _hash, ...concern }) => concern), final.concerns);
  const saved = store.exportProjectBackup(p.projectId), target = open(t); target.restoreProjectBackup(saved, { mode: 'import' });
  assert.deepEqual(target.getJobRepairContext(p.projectId, advanced.step.childId), context);
  store.inspectProjectBackup(saved);
  const job = await new ChapterWorker(store, new FixtureProvider()).run(p.projectId, advanced.step.childId);
  assert.equal(job.status, 'completed'); assert.equal(job.revision.status, 'published');
  assert.deepEqual(store.getJobRepairContext(p.projectId, job.id), context, 'historical V1 repair remains exactly replayable after publication');
  const parent = store.getBookCompletion(p.projectId, p.completionId);
  const next = store.advanceBookCompletion(p.projectId, p.completionId, { fence: parent.fence, generation: parent.generation });
  assert.equal(next.step.kind, 'review'); assert.notEqual(next.step.childId, p.taskId);
  assert.notEqual(store.getBookReviewTask(p.projectId, next.step.childId).basis.basisHash, context.source.basisHash);
});
