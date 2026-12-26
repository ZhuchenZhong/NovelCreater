import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { makeBookReadingManifest } from '../dist/book-closure/reading-manifest.js';
import { startAuthorPlanRead } from './helpers/plan-read-fixture.mjs';

const root = resolve('.test-runs');
const code = expected => error => error?.code === expected;
function fixture(t, count = 3) {
  mkdirSync(root, { recursive: true }); const directory = mkdtempSync(join(root, 'book-reading-')), filename = join(directory, 'novel.sqlite');
  const stores = [], open = options => { const store = new NovelStore(filename, { now: () => 10000, ...options }); stores.push(store); return store; };
  const store = open(), project = store.createProject({ title: '渡口', brief: '全书阅读覆盖验证夹具，不代表文学质量。', genres: ['现实'] });
  const job = store.createJob(project.id, count, { inceptionMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '结束等待' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '雨季', intent: '告别' }];
  for (let chapter = 1; chapter <= count; chapter++) nodes.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: '来信', intent: '等待', targetCharacters: 1000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '渡口', intent: '等待', storyTime: chapter,
      actors: [], viewpoint: null, intendedChange: '回答问题', requiredMemoryIds: [] });
  const initial = { nodes, links: [], baseCanonRevision: 0, expectedRevision: null };
  store.savePlan(lease, initial, startAuthorPlanRead(store, lease, initial).id);
  const f = { store, project, job, lease, filename, open };
  t.after(() => { for (const instance of stores) instance.close(); const target = relative(root, directory);
    assert(target && !target.startsWith('..') && !isAbsolute(target)); rmSync(directory, { recursive: true, force: true }); });
  return f;
}
function accept(f, text) {
  const run = f.store.getRunSnapshot(f.project.id, f.job.id);
  if (run.job.kind === 'revision') {
    const plan = f.store.getRunPlan(f.project.id, f.job.id), next = { nodes: plan.nodes, links: plan.links, expectedRevision: plan.revision, baseCanonRevision: run.canon.revision };
    f.store.saveRevisionChapterPlan(f.lease, next, startAuthorPlanRead(f.store, f.lease, next, 'replan').id);
  }
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } });
  const candidate = f.store.saveCandidate(f.lease, { text, contextId: context.id, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: candidate.id, kind,
    status: 'pass', issues: [], textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash,
    summary: '来源验证夹具。', ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  return f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: candidate.id }).chapter;
}
const readingChapter = accepted => ({ projectId: accepted.projectId, chapter: accepted.chapter, candidateId: accepted.candidateId,
  canonRevision: accepted.canonRevision, textHash: accepted.textHash, text: accepted.text });

test('real store captures the entire exact published prefix without a job, request or completion side effect', t => {
  const f = fixture(t); assert.throws(() => f.store.captureBookReadingManifest(f.project.id), code('BOOK_READING_EMPTY'));
  const accepted = [accept(f, '𠮷雨中，他拆开信。'), accept(f, '第二封信使他改变了主意。'), accept(f, '最后一班船没有等他。')];
  const before = f.store.getEvents(f.project.id, f.job.id), manifest = f.store.captureBookReadingManifest(f.project.id);
  assert.equal(manifest.chapterCount, 3); assert.equal(manifest.canonRevision, accepted[2].canonRevision);
  f.store.verifyBookReadingManifest(f.project.id, manifest, { current: true });
  const whole = f.store.captureBookClosureSources(f.project.id);
  assert.deepEqual(whole.reading, manifest); assert.equal(whole.inventory.canonRevision, manifest.canonRevision);
  assert.equal(whole.inventory.chapterCount, 3); assert.equal(whole.inventory.designRef, null);
  assert.equal(whole.restorationGeneration, f.store.getRestorationState(f.project.id).generation);
  assert.equal(whole.planRef.revision, f.store.getActivePlan(f.project.id).revision);
  assert.deepEqual(f.store.getEvents(f.project.id, f.job.id), before);
  const reopened = f.open(); assert.deepEqual(reopened.captureBookReadingManifest(f.project.id), manifest);
  assert.equal(reopened.readBookReadingUnit(f.project.id, manifest, 'prose-1').payload.ranges.map(r => r.text).join(''), accepted.map(a => a.text).join(''));
  const foreign = f.store.createProject({ title: '别书', brief: '项目隔离', genres: ['现实'] });
  assert.throws(() => f.store.readBookReadingUnit(foreign.id, manifest, 'prose-1'), code('BOOK_READING_SOURCE_MISMATCH'));
});

test('append invalidates current adoption basis while exact old full text remains readable', t => {
  const f = fixture(t, 2), first = accept(f, '第一章原文。'), old = f.store.captureBookReadingManifest(f.project.id);
  accept(f, '第二章原文。'); assert.throws(() => f.store.verifyBookReadingManifest(f.project.id, old, { current: true }), code('BOOK_READING_BASIS_CHANGED'));
  f.store.verifyBookReadingManifest(f.project.id, old);
  assert.equal(f.store.readBookReadingUnit(f.project.id, old, 'prose-1').payload.ranges[0].text, first.text);
});

test('private revisions are excluded; publishing same chapter count changes the basis and preserves old historical sources', t => {
  const f = fixture(t, 2), first = accept(f, '旧稿第一章。'); accept(f, '旧稿第二章。');
  const old = f.store.captureBookReadingManifest(f.project.id);
  f.job = f.store.createRevisionJob(f.project.id, { chapter: 1, expectedCandidateId: first.candidateId, instruction: '改写人物的选择。' });
  f.lease = f.store.claimJob(f.project.id, f.job.id);
  const staged = accept(f, '新稿第一章，仍在私有修订区。');
  assert.deepEqual(f.store.captureBookReadingManifest(f.project.id), old);
  const privateManifest = makeBookReadingManifest(f.project.id, staged.canonRevision, [readingChapter(staged)]);
  assert.throws(() => f.store.readBookReadingUnit(f.project.id, privateManifest, 'prose-1'), code('BOOK_READING_SOURCE_MISMATCH'));
  accept(f, '新稿第二章，发表后才能作为全书来源。');
  assert.throws(() => f.store.verifyBookReadingManifest(f.project.id, old, { current: true }), code('BOOK_READING_BASIS_CHANGED'));
  f.store.verifyBookReadingManifest(f.project.id, old);
  const current = f.store.captureBookReadingManifest(f.project.id); assert.equal(current.chapterCount, old.chapterCount); assert.notEqual(current.hash, old.hash);
  assert.equal(f.store.readBookReadingUnit(f.project.id, old, 'prose-1').payload.ranges[0].text, first.text);
});

test('single read transaction captures the earlier prefix despite a concurrent accepted append', t => {
  const f = fixture(t, 2); accept(f, '第一章。'); const before = f.store.captureBookReadingManifest(f.project.id);
  let ran = false;
  const reader = f.open({ onSnapshotRead: () => { if (!ran) { ran = true; accept(f, '另一个连接提交第二章。'); } } });
  const snapshot = reader.captureBookReadingManifest(f.project.id); assert(ran); assert.deepEqual(snapshot, before);
  assert.equal(f.store.captureBookReadingManifest(f.project.id).chapterCount, 2);
});

test('combined source compiler freezes prose, obligations and plan in the same read transaction', t => {
  const f = fixture(t, 2); accept(f, '第一章。'); const before = f.store.captureBookClosureSources(f.project.id);
  let ran = false;
  const reader = f.open({ onSnapshotRead: () => { if (!ran) { ran = true; accept(f, '在资料编译期间提交的新章。'); } } });
  assert.deepEqual(reader.captureBookClosureSources(f.project.id), before); assert(ran);
  const after = f.store.captureBookClosureSources(f.project.id); assert.notEqual(after.basisHash, before.basisHash);
  assert.equal(after.reading.chapterCount, 2); assert.equal(after.inventory.chapterCount, 2);
});

test('corrupt body or published ancestry cannot be hidden behind a saved manifest hash', t => {
  const f = fixture(t, 1), first = accept(f, '完整正文。'), manifest = f.store.captureBookReadingManifest(f.project.id);
  const db = new DatabaseSync(f.filename);
  try {
  const row = db.prepare('SELECT payload FROM candidates WHERE id=?').get(first.candidateId), candidate = JSON.parse(row.payload);
  db.prepare('UPDATE candidates SET payload=? WHERE id=?').run(JSON.stringify({ ...candidate, text: '已经篡改' }), first.candidateId);
  assert.throws(() => f.store.readBookReadingUnit(f.project.id, manifest, 'prose-1'), code('BOOK_READING_SOURCE_MISMATCH'));
  assert.throws(() => f.store.verifyBookReadingManifest(f.project.id, manifest), code('BOOK_READING_SOURCE_MISMATCH'));
  db.prepare('UPDATE candidates SET payload=? WHERE id=?').run(row.payload, first.candidateId);
  db.prepare('UPDATE chapter_versions SET published=0 WHERE candidate_id=?').run(first.candidateId);
  assert.throws(() => f.store.captureBookReadingManifest(f.project.id), code('BOOK_READING_SOURCE_MISMATCH'));
  } finally { db.close(); }
});
