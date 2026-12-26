import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { startAuthorPlanRead } from './helpers/plan-read-fixture.mjs';
import { BOOK_REVIEW_TABLES } from '../dist/book-closure/task-schema.js';

const root = resolve('.test-runs'), code = expected => error => error?.code === expected;
function fixture(t, count = 2, brief = '完整来源与真实宿主取回夹具，不证明模型读过或文学质量。') {
  mkdirSync(root, { recursive: true }); const directory = mkdtempSync(join(root, 'book-review-store-')), filename = join(directory, 'novel.sqlite');
  const stores = [], f = { directory, filename, now: 10000 };
  f.open = options => { const store = new NovelStore(filename, { now: () => f.now, ...options }); stores.push(store); return store; };
  f.store = f.open(); f.project = f.store.createProject({ title: '旧渡口', genres: ['现实'], brief });
  f.job = f.store.createJob(f.project.id, count, { inceptionMode: 'legacy' }); f.lease = f.store.claimJob(f.project.id, f.job.id);
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '读完承诺' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '信', intent: '完成选择' }];
  for (let chapter = 1; chapter <= count + 1; chapter++) nodes.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: '旧信', intent: '改变决定', targetCharacters: 1000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '船', intent: '等船', storyTime: chapter,
      actors: [], viewpoint: null, intendedChange: '作出决定', requiredMemoryIds: [] });
  const draft = { nodes, links: [], expectedRevision: null, baseCanonRevision: 0 };
  f.store.savePlan(f.lease, draft, startAuthorPlanRead(f.store, f.lease, draft).id);
  f.db = new DatabaseSync(filename);
  t.after(() => { f.db.close(); for (const store of stores) store.close(); const child = relative(root, directory);
    assert.ok(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  return f;
}
function accept(f, text, makeDelta = () => ({ upsert: [], remove: [] })) {
  const run = f.store.getRunSnapshot(f.project.id, f.job.id);
  if (run.job.kind === 'revision') {
    const plan = f.store.getRunPlan(f.project.id, f.job.id), draft = { nodes: plan.nodes, links: plan.links, expectedRevision: plan.revision, baseCanonRevision: run.canon.revision };
    f.store.saveRevisionChapterPlan(f.lease, draft, startAuthorPlanRead(f.store, f.lease, draft, 'replan').id);
  }
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 20000 + [...f.project.brief].length, reservedUnits: 1000 } });
  const candidate = f.store.saveCandidate(f.lease, { text, contextId: context.id, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: candidate.id, kind, status: 'pass', issues: [],
    textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash, summary: '机制夹具', ...(kind === 'state' ? { proposedDelta: makeDelta(candidate) } : {}) });
  return f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: candidate.id }).chapter;
}
function seed(f) {
  const first = accept(f, '𠮷他说等下一班船就交还旧信。'.repeat(40), candidate => ({ upsert: [{ id: 'letter', layer: 'promise', subject: '旧信', value: '船到就交还。',
    evidence: [{ revisionId: candidate.id, start: 1, end: 2, quote: '他' }] }], remove: [] }));
  const last = accept(f, '他承认这条承诺记错了，并收回这个约定。'.repeat(30), candidate => ({ upsert: [], remove: [{ id: 'letter', reason: '明确撤回。',
    evidence: [{ revisionId: candidate.id, start: 0, end: 1, quote: '他' }] }] })); return { first, last };
}
const options = { requestId: 'review-a', readingLimits: { maxTextCodePoints: 180, maxPayloadCodePoints: 2000, maxPayloadBytes: 6000, maxRanges: 2 },
  inventoryLimits: { maxItems: 1, maxCodePoints: 16000, maxBytes: 64000 } };
function allUnits(store, projectId, taskId) { const units = []; let offset = 0;
  do { const page = store.listBookReviewUnits(projectId, taskId, { offset, limit: 2 }); units.push(...page.items); offset = page.nextOffset; } while (offset !== null); return units; }

test('persistent review captures every source, pages units, preserves withdrawn promises, and records host retrieval only', t => {
  const f = fixture(t), chapters = seed(f), before = f.store.getJob(f.project.id, f.job.id);
  const task = f.store.createBookReviewTask(f.project.id, options), again = f.store.createBookReviewTask(f.project.id, options);
  assert.deepEqual(task, again); assert.equal(task.status, 'queued'); assert.equal(task.current, true); assert.equal(task.basis.sourceCount, 2);
  assert.equal(Object.hasOwn(task.basis.reading, 'chapters'), false); assert.equal(Object.hasOwn(task.basis.inventory, 'items'), false);
  assert.deepEqual(f.store.getJob(f.project.id, f.job.id), before);
  const sources = f.store.listBookReviewSources(f.project.id, task.id, { limit: 1 }); assert.equal(sources.nextOffset, 1); assert.equal(sources.items[0].candidateId, chapters.first.candidateId);
  const units = allUnits(f.store, f.project.id, task.id); assert.equal(units.length, task.basis.unitCount); assert.ok(units.length > 5);
  const lease = f.store.claimBookReviewTask(f.project.id, task.id), receipts = [], inventory = [], texts = [];
  for (const unit of units) {
    const result = f.store.retrieveBookReviewUnit(lease, { callId: `call-${unit.id}`, unitId: unit.id }); receipts.push(result);
    assert.equal(result.receipt.kind, 'host-retrieval'); assert.equal(result.receipt.claimSequence, 2);
    if (unit.kind === 'prose') { assert.equal(unit.view, 'reader-sequential'); assert.ok(unit.readerPrefix); assert.equal(Object.hasOwn(result.payload, 'items'), false);
      texts.push(...result.payload.ranges.map(range => range.text));
    } else { assert.equal(unit.view, 'author-audit'); assert.equal(unit.readerPrefix, null); inventory.push(...result.payload.items); }
  }
  assert.equal(texts.join(''), chapters.first.text + chapters.last.text);
  assert.equal(inventory.length, task.basis.inventoryCount); assert.ok(inventory.some(item => item.status === 'removed'));
  assert.equal(f.store.getBookReviewTask(f.project.id, task.id).status, 'running');
  assert.equal(f.store.getBookReviewTask(f.project.id, task.id).retrievalCount, units.length);
  assert.deepEqual(f.store.retrieveBookReviewUnit(lease, { callId: `call-${units[0].id}`, unitId: units[0].id }), receipts[0]);
  assert.throws(() => f.store.retrieveBookReviewUnit(lease, { callId: `call-${units[0].id}`, unitId: units[1].id }), code('BOOK_REVIEW_READ_CONFLICT'));
  const reopened = f.open(); assert.deepEqual(reopened.getBookReviewRead(f.project.id, task.id, receipts[0].receipt.id), receipts[0]);
  assert.equal(reopened.listBookReviewTasks(f.project.id).total, 1);
  assert.throws(() => reopened.createBookReviewTask(f.project.id, { ...options, inventoryLimits: { ...options.inventoryLimits, maxItems: 2 } }), code('BOOK_REVIEW_REQUEST_CONFLICT'));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM model_requests').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM billing_requests').get().n, 0);
});

test('creation event shares the saved task timestamp even when the host clock advances on every read', t => {
  const f = fixture(t, 1); accept(f, '𠮷她在渡口归还了信。');
  const advancing = f.open({ now: () => ++f.now });
  const task = advancing.createBookReviewTask(f.project.id, { requestId: 'advancing-clock-review' });
  const created = f.db.prepare('SELECT created_at FROM book_review_events WHERE task_id=? AND sequence=1').get(task.id);
  assert.equal(created.created_at, task.createdAt);
  const archive = advancing.exportProjectBackup(f.project.id); advancing.inspectProjectBackup(archive);
  const target = new NovelStore(':memory:', { now: () => ++f.now }); t.after(() => target.close());
  target.restoreProjectBackup(archive, { mode: 'import' });
  assert.equal(target.getBookReviewTask(f.project.id, task.id).createdAt, task.createdAt);
  target.inspectProjectBackup(target.exportProjectBackup(f.project.id));
});

test('book review and writing cannot own simultaneous leases; expired owners and pause/resume cannot write old receipts', t => {
  const f = fixture(t); accept(f, '第一章。');
  assert.throws(() => f.store.createBookReviewTask(f.project.id, options), code('JOB_BUSY'));
  f.store.pauseJob(f.project.id, f.job.id); const task = f.store.createBookReviewTask(f.project.id, options);
  const first = f.store.claimBookReviewTask(f.project.id, task.id, 1000), unit = allUnits(f.store, f.project.id, task.id)[0];
  f.store.resumeJob(f.project.id, f.job.id); assert.throws(() => f.store.claimJob(f.project.id, f.job.id), code('BOOK_REVIEW_BUSY'));
  f.now += 1001; const second = f.store.claimBookReviewTask(f.project.id, task.id, 1000); assert.ok(second.fence > first.fence);
  assert.throws(() => f.store.retrieveBookReviewUnit(first, { callId: 'old', unitId: unit.id }), code('BOOK_REVIEW_LEASE_LOST'));
  f.store.pauseBookReviewTask(f.project.id, task.id); assert.throws(() => f.store.heartbeatBookReviewTask(second), code('BOOK_REVIEW_LEASE_LOST'));
  f.store.resumeBookReviewTask(f.project.id, task.id); const third = f.store.claimBookReviewTask(f.project.id, task.id);
  assert.ok(third.fence > second.fence); f.store.retrieveBookReviewUnit(third, { callId: 'new', unitId: unit.id });
  f.store.pauseBookReviewTask(f.project.id, task.id); f.lease = f.store.claimJob(f.project.id, f.job.id);
  assert.throws(() => f.store.resumeBookReviewTask(f.project.id, task.id).status === 'queued' && f.store.claimBookReviewTask(f.project.id, task.id), code('JOB_BUSY'));
});

test('append or policy changes atomically stale frozen tasks and stale is terminal except cancellation', t => {
  const f = fixture(t); accept(f, '第一章原文。'); f.store.pauseJob(f.project.id, f.job.id);
  const task = f.store.createBookReviewTask(f.project.id, options), lease = f.store.claimBookReviewTask(f.project.id, task.id), unit = allUnits(f.store, f.project.id, task.id)[0];
  const old = f.store.retrieveBookReviewUnit(lease, { callId: 'old-source', unitId: unit.id }); f.store.pauseBookReviewTask(f.project.id, task.id);
  f.store.resumeJob(f.project.id, f.job.id); f.lease = f.store.claimJob(f.project.id, f.job.id); accept(f, '第二章新原文。');
  assert.equal(f.store.getBookReviewTask(f.project.id, task.id).current, false);
  assert.equal(f.store.resumeBookReviewTask(f.project.id, task.id).status, 'stale');
  assert.throws(() => f.store.pauseBookReviewTask(f.project.id, task.id), code('BOOK_REVIEW_TERMINAL'));
  assert.throws(() => f.store.resumeBookReviewTask(f.project.id, task.id), code('BOOK_REVIEW_NOT_RESUMABLE'));
  assert.deepEqual(f.store.getBookReviewRead(f.project.id, task.id, old.receipt.id), old);
  f.store.cancelBookReviewTask(f.project.id, task.id);
  const current = f.store.createBookReviewTask(f.project.id, { requestId: 'current' }), currentLease = f.store.claimBookReviewTask(f.project.id, current.id);
  const policy = f.store.getProject(f.project.id).policy; f.store.updatePolicy(f.project.id, { ...policy, version: 'changed-for-review' });
  assert.throws(() => f.store.heartbeatBookReviewTask(currentLease), code('BOOK_REVIEW_SOURCE_CHANGED'));
  assert.equal(f.store.getBookReviewTask(f.project.id, current.id).status, 'stale');
  assert.equal(f.store.listBookReviewEvents(f.project.id, current.id).items.at(-1).type, 'book-review.stale');
});

test('source pages and retrievals reject malformed bounds, foreign scopes and changed exact chapter bytes', t => {
  const f = fixture(t); seed(f); const task = f.store.createBookReviewTask(f.project.id, options), lease = f.store.claimBookReviewTask(f.project.id, task.id);
  const unit = allUnits(f.store, f.project.id, task.id)[0];
  const other = f.store.createProject({ title: '另一本', brief: '隔离', genres: ['现实'] });
  assert.throws(() => f.store.getBookReviewTask(other.id, task.id), code('BOOK_REVIEW_NOT_FOUND'));
  assert.throws(() => f.store.listBookReviewUnits(f.project.id, task.id, { limit: 101 }), code('INVALID_INPUT'));
  assert.throws(() => f.store.listBookReviewUnits(f.project.id, task.id, { offset: -1 }), code('INVALID_INPUT'));
  assert.throws(() => f.store.retrieveBookReviewUnit(lease, { callId: 'extra', unitId: unit.id, claimedDelivered: true }), code('INVALID_INPUT'));
  assert.throws(() => f.store.readBookReviewInventory(f.project.id, task.id, { maxItems: 1, maxCodePoints: 1000, maxBytes: 4000,
    cursor: { inventoryHash: '0'.repeat(64), offset: 0 } }), code('BOOK_REVIEW_CURSOR_CHANGED'));
  const candidateId = f.store.getAcceptedChapter(f.project.id, 1).candidateId, before = f.db.prepare('SELECT payload FROM candidates WHERE id=?').get(candidateId).payload;
  const broken = JSON.parse(before); broken.text += '篡改'; f.db.prepare('UPDATE candidates SET payload=? WHERE id=?').run(JSON.stringify(broken), candidateId);
  assert.throws(() => f.store.retrieveBookReviewUnit(lease, { callId: 'corrupt', unitId: unit.id }), code('BOOK_READING_SOURCE_MISMATCH'));
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM book_review_reads').get().n, 0);
  f.db.prepare('UPDATE candidates SET payload=? WHERE id=?').run(before, candidateId);
});

test('capture capacity failure rolls back all six tables and leaves accepted text unchanged', t => {
  const f = fixture(t); const accepted = seed(f), limited = f.open({ capacityLimits: { tableRows: 5 } });
  assert.throws(() => limited.createBookReviewTask(f.project.id, options), code('PROJECT_CAPACITY_EXCEEDED'));
  for (const table of BOOK_REVIEW_TABLES) assert.equal(f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n, 0);
  assert.equal(f.store.getAcceptedChapter(f.project.id, 1).text, accepted.first.text);
  assert.equal(f.store.createBookReviewTask(f.project.id, options).status, 'queued');
});

test('oversized single source is fully fragmented while unavailable original extraction still fails atomically', t => {
  const f = fixture(t, 2, '构思'.repeat(10000)); seed(f);
  const task = f.store.createBookReviewTask(f.project.id, { requestId: 'large' });
  assert.equal(task.basis.version, 'book-review-basis-v2'); assert.equal(task.current, true);
  assert.ok(allUnits(f.store, f.project.id, task.id).some(unit => unit.inventory?.sourceParts.some(part => part.role === 'fragment')));
  const counts = BOOK_REVIEW_TABLES.map(table => f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  f.db.prepare('UPDATE chapter_versions SET delta=NULL WHERE project_id=? AND chapter=1').run(f.project.id);
  assert.throws(() => f.store.createBookReviewTask(f.project.id, { requestId: 'missing' }), code('CLOSURE_INVENTORY_HISTORY_UNAVAILABLE'));
  assert.deepEqual(BOOK_REVIEW_TABLES.map(table => f.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n), counts);
});
