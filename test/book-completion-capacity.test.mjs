import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createCompletionFixture, completionFixture } from './helpers/book-completion-fixture.mjs';
import { fixture, budget, metadata, code } from './helpers/book-review-execution-fixture.mjs';

const limits = usage => ({ compressedBytes: usage.frameBytes, expandedBytes: usage.logicalBytes, totalRows: usage.rows,
  stagePages: usage.stagePages, recordBytes: usage.maxRecordBytes, tableRows: Math.max(...Object.values(usage.tableRows)) });
function inspect(f, run) { const db = new DatabaseSync(f.filename, { readOnly: true }); try { return run(db); } finally { db.close(); } }
const counts = f => inspect(f, db => Object.fromEntries(['jobs', 'book_review_tasks', 'book_completion_tasks', 'book_completion_steps', 'book_completion_anchors', 'book_completion_events']
  .map(table => [table, Number(db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE project_id=?`).get(f.project.id).n)])));

test('completion creation admits parent, immutable anchor and actual child atomically', t => {
  const f = fixture(t, budget, true); f.store.cancelBookReviewTask(f.project.id, f.task.id);
  const before = f.usage(), original = counts(f), input = { requestId: 'capacity-parent', connectionId: metadata.connectionId,
    budget, maxRepairRounds: 2, maxNoProgressRounds: 1 };
  f.tight(limits(before.usage)); assert.throws(() => f.store.createBookCompletion(f.project.id, input), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.deepEqual(counts(f), original); assert.deepEqual(f.usage().usage, before.usage);
  f.tight(undefined); const task = f.store.createBookCompletion(f.project.id, input), after = counts(f);
  assert.equal(after.book_completion_tasks, original.book_completion_tasks + 1);
  assert.equal(after.book_completion_steps, original.book_completion_steps + 1);
  assert.equal(after.book_completion_anchors, original.book_completion_anchors + 1);
  assert.equal(after.book_review_tasks, original.book_review_tasks + 1);
  assert.equal(f.store.createBookCompletion(f.project.id, input).step.childId, task.step.childId);
  assert.deepEqual(counts(f), after);
});

test('prepaid completion control allows long-reason pause then cancellation at exact capacity across reopen', t => {
  const f = createCompletionFixture(t), before = f.usage();
  assert.equal(before.completionReserved.tableRows.book_completion_events, 2);
  f.tight(limits(before.usage));
  const paused = f.store.pauseBookCompletion(f.project.id, f.completion.id, '雨'.repeat(2000)); assert.equal(paused.status, 'paused');
  assert.equal(f.usage().completionReserved.tableRows.book_completion_events, 1);
  f.tight(limits(before.usage));
  assert.equal(f.store.cancelBookCompletion(f.project.id, f.completion.id).status, 'cancelled');
  assert.equal(f.usage().completionReserved.rows, 0);
  for (const key of ['frameBytes', 'logicalBytes', 'rows', 'stagePages']) assert(f.usage().usage[key] <= before.usage[key], key);
});

test('the repair child and its full context need new host admission; failure keeps the original step', async t => {
  const f = await completionFixture(t, { advance: false }), original = counts(f), before = f.usage();
  assert(f.aggregate.finalResultId); assert.equal(f.aggregate.finalVerdict, 'needs-revision');
  f.tight(limits(before.usage)); assert.throws(() => f.advance(), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.deepEqual(counts(f), original); assert.equal(f.refresh().step.kind, 'review');
  f.tight(undefined); const writing = f.advance(), after = counts(f);
  assert.equal(writing.step.kind, 'write'); assert.equal(after.jobs, original.jobs + 1);
  assert.equal(after.book_completion_steps, original.book_completion_steps + 1); assert.equal(after.book_completion_anchors, original.book_completion_anchors + 1);
  assert.equal(f.store.getJobRepairContext(f.project.id, writing.step.childId).source.resultId, f.aggregate.finalResultId);
  f.tight(undefined); assert.equal(f.advance().step.childId, writing.step.childId); assert.deepEqual(counts(f), after);
});
