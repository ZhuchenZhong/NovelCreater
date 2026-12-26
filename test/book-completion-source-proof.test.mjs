import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { completionFixture, createCompletionFixture } from './helpers/book-completion-fixture.mjs';
import { seal } from './helpers/book-review-execution-fixture.mjs';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { BookRepairPlanningPersistence } from '../dist/book-closure/repair-planning-persistence.js';
import { BookAggregateReviewPersistence } from '../dist/book-closure/aggregate-review-persistence.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';

const replace = (f, serialized) => f.store.restoreProjectBackup(serialized, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });

function rewriteStep(archive, mutate) {
  const step = archive.rows.book_completion_steps.find(row => row.kind === 'write'), payload = JSON.parse(step.payload); mutate(payload);
  const serialized = JSON.stringify(payload), digest = hash(payload); step.payload = serialized; step.hash = digest;
  const anchor = archive.rows.book_completion_anchors.find(row => row.id === step.id); anchor.payload = serialized; anchor.hash = digest;
  const event = archive.rows.book_completion_events.find(row => row.task_id === step.task_id && row.type === 'completion.child-created' && JSON.parse(row.data).childId === step.child_id);
  event.data = JSON.stringify({ ...JSON.parse(event.data), stepHash: digest });
}
test('complete repair target commitments/result/plan are replayed from actual final source despite consistently rehashed parent projections', { timeout: 60000 }, async t => {
  const f = await completionFixture(t), archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(f.repair.version, 'book-completion-repair-v2'); assert.equal(f.repair.targets.concernCount, 1);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(archive)));
  for (const mutate of [p => { p.repair.targets.count = 0; p.repair.targets.concernCount = 0; }, p => {
    p.repair.targets.hash = hash('replaced complete target set'); p.repair.planning.targetSet = structuredClone(p.repair.targets);
  }, p => { p.repair.planning.resultSetHash = hash('invented adopted plans'); },
  p => { p.repair.problemFingerprint = hash('different semantic problems'); },
  p => { p.repair.plan.instruction = '未经原始终审提出的改写'; }, p => { p.repair.source.resultHash = hash('replaced result'); },
  p => { p.repair.expectedCandidateId = 'foreign-candidate'; }, p => { p.manuscriptHash = hash('foreign manuscript'); },
  p => { p.repair.extra = 'model authority'; }]) {
    const changed = structuredClone(archive); rewriteStep(changed, mutate);
    assert.throws(() => f.store.inspectProjectBackup(seal(changed)), error => error.code === 'INVALID_BACKUP');
  }
});
test('live repair getter rejects omission even when local step and retained anchor are rehashed together', { timeout: 60000 }, async t => {
  const f = await completionFixture(t), db = new DatabaseSync(f.filename);
  try {
    const row = db.prepare("SELECT * FROM book_completion_steps WHERE kind='write' AND child_id=?").get(f.child.id), payload = JSON.parse(row.payload);
    payload.repair.targets.hash = hash('omitted source concerns');
    payload.repair.planning.targetSet = structuredClone(payload.repair.targets);
    const serialized = JSON.stringify(payload), digest = hash(payload);
    for (const table of ['book_completion_steps', 'book_completion_anchors']) db.prepare(`UPDATE ${table} SET payload=?,hash=? WHERE id=?`).run(serialized, digest, row.id);
    assert.throws(() => f.store.getJobRepairContext(f.project.id, f.child.id), error => error.code === 'BOOK_COMPLETION_REPAIR_SOURCE_CHANGED');
    for (const table of ['book_completion_steps', 'book_completion_anchors']) db.prepare(`UPDATE ${table} SET payload=?,hash=? WHERE id=?`).run(row.payload, row.hash, row.id);
    assert.deepEqual(f.store.getJobRepairContext(f.project.id, f.child.id), f.repair);
  } finally { db.close(); }
});
test('repair archive fixes child budget and permits cleared restored connection binding', { timeout: 60000 }, async t => {
  const f = await completionFixture(t), archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const changed = structuredClone(archive), budget = changed.rows.model_budgets.find(row => row.job_id === f.child.id);
  const value = JSON.parse(budget.payload); value.maxRequests++; budget.payload = JSON.stringify(value);
  assert.throws(() => f.store.inspectProjectBackup(seal(changed)), error => error.code === 'INVALID_BACKUP');
  const restored = f.open(); restored.restoreProjectBackup(seal(archive), { mode: 'import' });
  assert.deepEqual(restored.getJobRepairContext(f.project.id, f.child.id), f.repair);
  assert.doesNotThrow(() => restored.inspectProjectBackup(restored.exportProjectBackup(f.project.id)));
});
test('historical completed review remains validated after a new formal chapter but does not become current again', { timeout: 60000 }, async t => {
  const f = await completionFixture(t, { createConcern: false }); assert.equal(f.completion.status, 'completed'); assert.equal(f.completion.current, true);
  const job = f.store.createJob(f.project.id, 1, { planningMode: 'legacy', inceptionMode: 'legacy' });
  const written = await new ChapterWorker(f.store, new FixtureProvider()).run(f.project.id, job.id);
  assert.equal(written.status, 'completed'); assert.equal(f.store.getProject(f.project.id).acceptedChapterCount, 2);
  const old = f.refresh(); assert.equal(old.status, 'completed'); assert.equal(old.current, false);
  const archive = f.store.exportProjectBackup(f.project.id); assert.doesNotThrow(() => f.store.inspectProjectBackup(archive));
  const restored = f.open(); restored.restoreProjectBackup(archive, { mode: 'import' });
  const historical = restored.getBookCompletion(f.project.id, old.id); assert.equal(historical.status, 'paused'); assert.equal(historical.current, false);
  assert.doesNotThrow(() => restored.inspectProjectBackup(restored.exportProjectBackup(f.project.id)));
});
test('an older restored parent retains later repair-round anchors and cannot reset its fixed task history', { timeout: 60000 }, async t => {
  const f = await completionFixture(t, { advance: false }), before = f.store.exportProjectBackup(f.project.id);
  f.advance(); assert.equal(f.completion.repairRounds, 1);
  replace(f, before); const restored = f.refresh();
  assert.equal(restored.status, 'paused'); assert.equal(restored.repairRounds, 1);
  assert.throws(() => f.store.resumeBookCompletion(f.project.id, restored.id), error => error.code === 'BOOK_COMPLETION_HISTORY_MISSING');
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});
test('restore before parent creation cannot reuse the startup request identity to reset its retained budget lineage', { timeout: 60000 }, async t => {
  const f = await completionFixture(t), original = f.completion;
  replace(f, f.unconfiguredArchive);
  const { version: _, ...settings } = original.settings;
  assert.throws(() => f.store.createBookCompletion(f.project.id, { requestId: original.requestId, ...settings }), error => error.code === 'BOOK_COMPLETION_HISTORY_MISSING');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(archive.rows.book_completion_tasks.length, 0); assert.ok(archive.rows.book_completion_anchors.some(row => row.task_id === original.id));
  assert.doesNotThrow(() => f.store.inspectProjectBackup(JSON.stringify(archive)));
});
test('a real high-generation completion archive imports into a new host generation and remains exportable', { timeout: 60000 }, t => {
  const f = createCompletionFixture(t);
  for (let i = 0; i < 5; i++) replace(f, f.store.exportProjectBackup(f.project.id));
  assert.equal(f.refresh().generation, 5);
  const archive = f.store.exportProjectBackup(f.project.id), restored = f.open();
  restored.restoreProjectBackup(archive, { mode: 'import' });
  const task = restored.getBookCompletion(f.project.id, f.completion.id);
  assert.equal(task.generation, 1); assert.equal(task.status, 'paused');
  assert.doesNotThrow(() => restored.inspectProjectBackup(restored.exportProjectBackup(f.project.id)));
});
test('ordinary completion events cannot change generation, resurrect terminal tasks, or create a child while paused', { timeout: 60000 }, t => {
  const f = createCompletionFixture(t); f.store.pauseBookCompletion(f.project.id, f.completion.id);
  const paused = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const changedGeneration = structuredClone(paused), changedParent = changedGeneration.rows.book_completion_tasks[0];
  const last = changedGeneration.rows.book_completion_events.at(-1), data = JSON.parse(last.data);
  data.generation++; last.data = JSON.stringify(data); changedParent.generation = data.generation;
  assert.throws(() => f.store.inspectProjectBackup(seal(changedGeneration)), { code: 'INVALID_BACKUP' });
  const pausedChild = structuredClone(paused), events = pausedChild.rows.book_completion_events;
  const child = events.find(event => event.type === 'completion.child-created'), pause = events.find(event => event.type === 'completion.paused');
  child.sequence = 3; pause.sequence = 2;
  child.data = JSON.stringify({ ...JSON.parse(child.data), fence: 2 }); pause.data = JSON.stringify({ ...JSON.parse(pause.data), fence: 1 });
  assert.throws(() => f.store.inspectProjectBackup(seal(pausedChild)), { code: 'INVALID_BACKUP' });
  f.store.cancelBookCompletion(f.project.id, f.completion.id);
  const cancelled = JSON.parse(f.store.exportProjectBackup(f.project.id)), parent = cancelled.rows.book_completion_tasks[0];
  const previous = cancelled.rows.book_completion_events.at(-1);
  cancelled.rows.book_completion_events.push({ ...previous, sequence: previous.sequence + 1, type: 'completion.running',
    data: JSON.stringify({ status: 'running', reason: null, fence: parent.fence + 1, generation: parent.generation }) });
  parent.status = 'running'; parent.reason = null; parent.fence++;
  assert.throws(() => f.store.inspectProjectBackup(seal(cancelled)), { code: 'INVALID_BACKUP' });
});

test('completion and planning share one verified final review per read and discard it on return', { timeout: 60000 }, async t => {
  const f = await completionFixture(t);
  const replay = t.mock.method(BookAggregateReviewPersistence.prototype, 'repairSource');
  const read = () => f.store.getJobRepairContext(f.project.id, f.child.id);
  const first = read();
  assert.deepEqual(first, f.repair); assert.equal(replay.mock.callCount(), 1);
  first.targets.hash = hash('caller mutation');
  assert.deepEqual(read(), f.repair); assert.equal(replay.mock.callCount(), 2);

  const complete = BookRepairPlanningPersistence.prototype.completedSource;
  const plan = t.mock.method(BookRepairPlanningPersistence.prototype, 'completedSource', function (projectId, runId) {
    // An independent consumer cannot mutate the verified snapshot.
    const copy = this.host.source(projectId, runId);
    copy.targets.commitment.hash = hash('untrusted mutation');
    assert.deepEqual(this.host.source(projectId, runId).targets.commitment, f.repair.targets);
    assert.equal(replay.mock.callCount(), 3);
    // Even an unrelated write must invalidate the earlier replay within this call.
    this.db.exec('CREATE TEMP TABLE replay_probe (n INTEGER); INSERT INTO replay_probe VALUES (1); DROP TABLE replay_probe');
    return complete.call(this, projectId, runId);
  });
  assert.deepEqual(read(), f.repair); assert.equal(replay.mock.callCount(), 4);

  plan.mock.mockImplementationOnce(() => { throw new Error('interrupt after replay'); });
  assert.throws(read, /interrupt after replay/); assert.equal(replay.mock.callCount(), 5);
  plan.mock.restore();
  assert.deepEqual(read(), f.repair); assert.equal(replay.mock.callCount(), 6);
});
