import test from 'node:test';
import assert from 'node:assert/strict';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { startAuthorPlanRead } from './helpers/plan-read-fixture.mjs';

const code = expected => error => error?.code === expected;
const stable = value => Array.isArray(value) ? `[${value.map(stable).join(',')}]` : value && typeof value === 'object'
  ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}` : JSON.stringify(value);
function seal(archive) { const { hash: _hash, ...body } = archive; return JSON.stringify({ ...body, hash: hashText(stable(body)) }); }

/** Real SQLite stores and accepted manuscript sources, with no files or models. */
function fixture(t) {
  const stores = [], fixture = { now: 10000 };
  fixture.open = clock => {
    const store = new NovelStore(':memory:', { now: clock ?? (() => fixture.now) }); stores.push(store); return store;
  };
  t.after(() => { for (const store of stores) store.close(); });
  const store = fixture.open(), project = store.createProject({ title: '旧信与归舟', brief: '独立机制测试，不证明文学质量。', genres: ['现实'] });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  const plan = { baseCanonRevision: 0, expectedRevision: null, links: [], nodes: [
    { id: 'book', kind: 'book', parentId: null, order: 0, title: '旧信', intent: '作出选择。' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '归舟', intent: '承担后果。' },
    { id: 'chapter', kind: 'chapter', parentId: 'volume', order: 1, chapter: 1, title: '岸', intent: '归还信封。', targetCharacters: 1000 },
    { id: 'scene', kind: 'scene', parentId: 'chapter', order: 0, title: '船', intent: '归还信封。', storyTime: 1,
      actors: [], viewpoint: null, intendedChange: '作出选择。', requiredMemoryIds: [] },
  ] };
  store.savePlan(lease, plan, startAuthorPlanRead(store, lease, plan).id);
  const context = store.compileChapterContext(lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } });
  const candidate = store.saveCandidate(lease, { text: '𠮷她归还了旧信，登上最后一班船。', contextId: context.id, baseCanonRevision: 0, policyHash: project.policyHash });
  for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: project.id, candidateId: candidate.id, kind, status: 'pass', issues: [],
    textHash: candidate.textHash, baseCanonRevision: 0, policyHash: project.policyHash, summary: '确定性保存夹具。',
    ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id });
  const task = store.createBookReviewTask(project.id, { requestId: 'independent-review' });
  return Object.assign(fixture, { store, project, task, archive: () => JSON.parse(store.exportProjectBackup(project.id)) });
}

test('independent review: a cancelled task cannot be revived by changing only the archived current row', t => {
  const f = fixture(t); f.store.cancelBookReviewTask(f.project.id, f.task.id);
  const original = f.archive(); assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(original)));
  assert.equal(original.rows.book_review_events.at(-1).type, 'book-review.cancelled');
  for (const status of ['queued', 'running', 'paused', 'blocked', 'stale']) {
    const forged = structuredClone(original); forged.rows.book_review_tasks[0].status = status; forged.rows.book_review_tasks[0].reason = null;
    assert.throws(() => f.store.inspectProjectBackup(seal(forged)), code('INVALID_BACKUP'), `Cancelled event history cannot authorize ${status}.`);
  }
  const target = f.open(); target.restoreProjectBackup(seal(original), { mode: 'import' });
  assert.equal(target.getBookReviewTask(f.project.id, f.task.id).status, 'cancelled');
  assert.throws(() => target.resumeBookReviewTask(f.project.id, f.task.id), code('BOOK_REVIEW_NOT_RESUMABLE'));
});

test('independent review: a stale source task remains terminal after archive and cannot be relabeled paused', t => {
  const f = fixture(t), lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  f.store.updatePolicy(f.project.id, { ...f.store.getProject(f.project.id).policy, version: 'changed-after-capture' });
  assert.throws(() => f.store.heartbeatBookReviewTask(lease), code('BOOK_REVIEW_SOURCE_CHANGED'));
  assert.equal(f.store.getBookReviewTask(f.project.id, f.task.id).status, 'stale');
  const original = f.archive(); assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(original)));
  for (const status of ['queued', 'paused', 'blocked']) {
    const forged = structuredClone(original); forged.rows.book_review_tasks[0].status = status; forged.rows.book_review_tasks[0].reason = 'backup-restored';
    assert.throws(() => f.store.inspectProjectBackup(seal(forged)), code('INVALID_BACKUP'));
  }
  const target = f.open(); target.restoreProjectBackup(seal(original), { mode: 'import' });
  const task = target.getBookReviewTask(f.project.id, f.task.id); assert.equal(task.status, 'stale'); assert.equal(task.current, false);
  assert.throws(() => target.resumeBookReviewTask(f.project.id, f.task.id), code('BOOK_REVIEW_NOT_RESUMABLE'));
});

test('independent review: paused status, reason, current fence and generation must match the event history', t => {
  const f = fixture(t); f.store.claimBookReviewTask(f.project.id, f.task.id); f.store.pauseBookReviewTask(f.project.id, f.task.id, '暂停核对');
  const original = f.archive(); assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(original)));
  for (const mutate of [row => { row.status = 'queued'; }, row => { row.status = 'cancelled'; }, row => { row.reason = '另一个未记录原因'; },
    row => { row.fence++; }, row => { row.generation++; }]) {
    const forged = structuredClone(original); mutate(forged.rows.book_review_tasks[0]);
    assert.throws(() => f.store.inspectProjectBackup(seal(forged)), code('INVALID_BACKUP'));
  }
});

test('independent review: an earlier-clock host can restore, retrieve, and export valid history across local epochs', t => {
  const f = fixture(t), lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  const unit = f.store.listBookReviewUnits(f.project.id, f.task.id).items.find(item => item.kind === 'prose');
  const oldRead = f.store.retrieveBookReviewUnit(lease, { callId: 'original-host-read', unitId: unit.id });
  const original = f.archive(); let targetNow = 9999;
  const target = f.open(() => targetNow); target.restoreProjectBackup(seal(original), { mode: 'import' });
  assert.deepEqual(target.getBookReviewRead(f.project.id, f.task.id, oldRead.receipt.id), oldRead);
  assert.equal(target.getBookReviewTask(f.project.id, f.task.id).status, 'paused');
  assert.doesNotThrow(() => target.inspectProjectBackup(target.exportProjectBackup(f.project.id)));
  target.resumeBookReviewTask(f.project.id, f.task.id); const newLease = target.claimBookReviewTask(f.project.id, f.task.id);
  assert.throws(() => target.retrieveBookReviewUnit(lease, { callId: 'old-owner', unitId: unit.id }), code('BOOK_REVIEW_LEASE_LOST'));
  targetNow = 9998; // Wall clock can move backwards within a live local epoch too.
  const newRead = target.retrieveBookReviewUnit(newLease, { callId: 'new-host-read', unitId: unit.id });
  assert.deepEqual(newRead.payload, oldRead.payload); assert.notEqual(newRead.receipt.restorationGeneration, oldRead.receipt.restorationGeneration);
  target.pauseBookReviewTask(f.project.id, f.task.id, '已记录新主机读取');
  const exported = target.exportProjectBackup(f.project.id); assert.doesNotThrow(() => target.inspectProjectBackup(exported));
  const third = f.open(() => 1); third.restoreProjectBackup(exported, { mode: 'import' });
  assert.deepEqual(third.getBookReviewRead(f.project.id, f.task.id, oldRead.receipt.id), oldRead);
  assert.deepEqual(third.getBookReviewRead(f.project.id, f.task.id, newRead.receipt.id), newRead);
  assert.doesNotThrow(() => third.inspectProjectBackup(third.exportProjectBackup(f.project.id)));
});

test('independent review: restoring terminal cancellation on an earlier clock preserves cancellation and export validity', t => {
  const f = fixture(t); f.store.cancelBookReviewTask(f.project.id, f.task.id);
  const target = f.open(() => 9999); target.restoreProjectBackup(seal(f.archive()), { mode: 'import' });
  const restored = target.getBookReviewTask(f.project.id, f.task.id); assert.equal(restored.status, 'cancelled');
  assert.throws(() => target.claimBookReviewTask(f.project.id, f.task.id), code('BOOK_REVIEW_NOT_CLAIMABLE'));
  assert.doesNotThrow(() => target.inspectProjectBackup(target.exportProjectBackup(f.project.id)));
});
