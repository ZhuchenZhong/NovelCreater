import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { writingFixture } from './helpers/book-writing-fixture.mjs';
import { completionReviewWorker } from './helpers/book-completion-fixture.mjs';
import { seal } from './helpers/book-review-execution-fixture.mjs';
import { validateBookCompletionSettings } from '../dist/book-closure/completion-persistence.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
const code = expected => error => error?.code === expected;

test('versioned writing goal requires finite batch bounds while exact historical settings remain valid', () => {
  const old = { version: 'book-completion-settings-v1', connectionId: 'test', budget: { maxRequests: 100, unknownUsagePolicy: 'allow-with-request-cap' }, maxRepairRounds: 2, maxNoProgressRounds: 1 };
  validateBookCompletionSettings(old);
  const v2 = { ...old, version: 'book-completion-settings-v2', goal: { kind: 'write-to-book', initialChapters: 1, maxWritingBatches: 3, maxBatchChapters: 2 } };
  validateBookCompletionSettings(v2);
  for (const bad of [{ ...old, goal: v2.goal }, { ...v2, goal: { ...v2.goal, initialChapters: 3 } }, { ...v2, goal: { ...v2.goal, maxWritingBatches: 0 } }, { ...v2, goal: { ...v2.goal, maxBatchChapters: 101 } }])
    assert.throws(() => validateBookCompletionSettings(bad), code('BOOK_COMPLETION_INVALID'));
});

test('initial writer and exact intent continuation remain one parent budget without spending repair rounds', async t => {
  const f = writingFixture(t), first = f.refresh().step, settings = structuredClone(f.parent.settings);
  assert.equal(first.payload.purpose, 'initial-write'); assert.equal(f.parent.writingBatches, 1); assert.equal(f.parent.repairRounds, 0);
  assert.equal(f.store.getJobRepairContext(f.project.id, first.childId), null);
  assert.deepEqual(f.store.getBookCompletionWritingContext(f.project.id, first.childId), { version: 'book-completion-writing-v1', completionTaskId: f.parent.id,
    stepId: first.id, batch: 1, source: null, instruction: null });
  const written = await f.write(); assert.equal(written.status, 'completed', written.reason);
  const result = f.store.getBookIntentResult(f.project.id, first.childId); assert.equal(result.submission.action, 'continue-writing');
  assert.equal(f.refresh().status, 'running'); assert.equal(f.parent.usage.totalRequests, 1);
  const oldFence = f.parent.fence, next = f.advance(); assert.equal(next.step.payload.purpose, 'continue-write'); assert(next.fence > oldFence);
  assert.equal(next.writingBatches, 2); assert.equal(next.repairRounds, 0); assert.deepEqual(next.settings, settings);
  assert.deepEqual(next.step.payload.intentSource, { jobId: first.childId, resultId: result.id, resultHash: result.hash });
  const context = f.store.getBookCompletionWritingContext(f.project.id, next.step.childId);
  assert.equal(context.instruction, result.submission.instruction); assert.equal(context.source.scopeHash, result.submission.scopeHash);
  assert.equal(f.advance().step.childId, next.step.childId, 'Repeated advance cannot create an extra batch');
  assert.throws(() => f.store.advanceBookCompletion(f.project.id, f.parent.id, { fence: oldFence, generation: f.parent.generation }), code('BOOK_COMPLETION_OWNER_CHANGED'));
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('begin-review creates a real review child; only its actual complete final gate can complete parent', { timeout: 60000 }, async t => {
  const f = writingFixture(t); assert.equal((await f.write('begin-review')).status, 'completed');
  const next = f.advance(); assert.equal(next.step.kind, 'review'); assert.equal(next.step.payload.purpose, 'review'); assert(next.step.payload.intentSource);
  assert.equal(next.status, 'running'); assert.equal(next.repairRounds, 0);
  const result = await completionReviewWorker(f, { createConcern: false }).run(f.project.id, next.step.childId, new AbortController().signal);
  assert.equal(result.task.reason, 'book-review-passed'); assert.equal(f.advance().status, 'completed');
  assert.equal(f.parent.writingBatches, 1); f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('batch limit pauses with the real intent intact instead of falsely beginning review or resetting counters', async t => {
  const f = writingFixture(t, { goal: { maxWritingBatches: 1 } }); assert.equal((await f.write()).status, 'completed');
  const before = f.refresh().step.childId, paused = f.advance();
  assert.equal(paused.status, 'paused'); assert.equal(paused.reason, 'book-writing-batch-limit'); assert.equal(paused.step.childId, before);
  assert.equal(paused.repairRounds, 0); assert.equal(paused.writingBatches, 1);
  f.store.resumeBookCompletion(f.project.id, paused.id); assert.equal(f.advance().reason, 'book-writing-batch-limit');
  assert.equal(f.store.getBookIntentResult(f.project.id, before).submission.action, 'continue-writing');
});

test('unavailable intent blocks current child and prevents creating a followup from missing evidence', async t => {
  const f = writingFixture(t), first = f.parent.step.childId;
  const written = await f.write('unavailable', { submission: { evidence: [], reason: '当前窗口不足以安排下一步。' } });
  assert.equal(written.status, 'blocked', written.reason); const paused = f.advance();
  assert.equal(paused.status, 'paused'); assert.equal(paused.step.childId, first); assert.equal(paused.writingBatches, 1);
  assert.equal(f.store.getBookIntentResult(f.project.id, first).submission.action, 'unavailable');
});

test('a changed current policy rejects an older intent as permission for another batch', async t => {
  const f = writingFixture(t); assert.equal((await f.write()).status, 'completed');
  const project = f.store.getProject(f.project.id); f.store.updatePolicy(f.project.id, { ...project.policy, maxRevisions: project.policy.maxRevisions + 1 });
  assert.equal(f.advance().reason, 'book-intent-source-changed'); assert.equal(f.parent.writingBatches, 1);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('continuation source is replayed from raw intent despite consistently rehashed parent links', async t => {
  const f = writingFixture(t); assert.equal((await f.write()).status, 'completed'); f.advance();
  const original = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(original);
  for (const mutate of [p => p.intentSource.resultHash = hash('foreign'), p => p.intentSource.jobId = 'other-writer',
    p => p.basisHash = hash('foreign basis'), p => p.manuscriptHash = hash('foreign manuscript'), p => p.purpose = 'repair-write']) {
    const changed = structuredClone(archive), row = changed.rows.book_completion_steps.find(item => item.ordinal === 1), payload = JSON.parse(row.payload); mutate(payload);
    row.payload = JSON.stringify(payload); row.hash = hash(payload);
    Object.assign(changed.rows.book_completion_anchors.find(item => item.id === row.id), { payload: row.payload, hash: row.hash });
    const event = changed.rows.book_completion_events.find(item => item.type === 'completion.child-created' && JSON.parse(item.data).ordinal === 1);
    event.data = JSON.stringify({ ...JSON.parse(event.data), stepHash: row.hash });
    assert.throws(() => f.store.inspectProjectBackup(seal(changed)), code('INVALID_BACKUP'));
  }
  const restored = f.open(); restored.restoreProjectBackup(original, { mode: 'import' });
  assert.equal(restored.getBookCompletionWritingContext(f.project.id, f.parent.step.childId).instruction, f.actual[0].submission.instruction);
  restored.inspectProjectBackup(restored.exportProjectBackup(f.project.id));
});

test('a second batch preserves historical source after new publication and v2 review archive replay', async t => {
  const f = writingFixture(t); assert.equal((await f.write()).status, 'completed'); f.advance();
  const second = f.parent.step.childId, before = f.store.getBookCompletionWritingContext(f.project.id, second);
  assert.equal((await f.write('begin-review')).status, 'completed'); assert.deepEqual(f.store.getBookCompletionWritingContext(f.project.id, second), before);
  assert.equal(f.advance().step.kind, 'review'); assert.equal(f.parent.writingBatches, 2); assert.equal(f.parent.repairRounds, 0);
  const archive = f.store.exportProjectBackup(f.project.id); f.store.inspectProjectBackup(archive);
  const restored = f.open(); restored.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(restored.getBookCompletionWritingContext(f.project.id, second), before); restored.inspectProjectBackup(restored.exportProjectBackup(f.project.id));
});

test('restored adopted intent continues with its original source hash under the new parent generation', async t => {
  const f = writingFixture(t); assert.equal((await f.write()).status, 'completed');
  const historical = f.actual[0].context.intent.basis, first = f.refresh().step, usage = f.parent.usage.totalRequests;
  const restored = f.open(); restored.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' });
  const paused = restored.getBookCompletion(f.project.id, f.parent.id);
  assert.notEqual(paused.generation, historical.restorationGeneration);
  const resumed = restored.resumeBookCompletion(f.project.id, paused.id);
  const next = restored.advanceBookCompletion(f.project.id, resumed.id, { fence: resumed.fence, generation: resumed.generation });
  assert.equal(next.step.payload.purpose, 'continue-write'); assert.equal(next.writingBatches, 2); assert.equal(next.repairRounds, 0);
  assert.equal(next.generation, paused.generation); assert.equal(next.usage.totalRequests, usage, 'Restore and scheduling must not manufacture another model request');
  assert.equal(next.step.payload.basisHash, hash({ canonRevision: historical.canonRevision, policyHash: historical.policyHash,
    accepted: historical.accepted, generation: historical.restorationGeneration }));
  assert.equal(next.step.payload.intentSource.jobId, first.childId);
  assert.equal(restored.getBookCompletionWritingContext(f.project.id, next.step.childId).instruction, f.actual[0].submission.instruction);
  restored.inspectProjectBackup(restored.exportProjectBackup(f.project.id));
});
