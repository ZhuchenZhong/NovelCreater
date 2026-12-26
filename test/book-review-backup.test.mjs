import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { startAuthorPlanRead } from './helpers/plan-read-fixture.mjs';
import { omitBookReviewTables } from './helpers/backup-schema.mjs';
import { BOOK_REVIEW_TABLES } from '../dist/book-closure/task-schema.js';
import { decodeBackupBlockFile } from '../dist/backup/block-codec.js';

const root = resolve('.test-runs'), code = expected => error => error?.code === expected;
const stable = value => Array.isArray(value) ? `[${value.map(stable).join(',')}]` : value && typeof value === 'object'
  ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}` : JSON.stringify(value);
function seal(value) { const { hash, ...body } = value; return JSON.stringify({ ...body, hash: hashText(stable(body)) }); }
function fixture(t) {
  mkdirSync(root, { recursive: true }); const directory = mkdtempSync(join(root, 'book-review-backup-'));
  const stores = [], f = { directory, now: 10000 };
  f.open = (name = 'source.sqlite', options = {}) => { const store = new NovelStore(join(directory, name), { now: () => f.now, ...options }); stores.push(store); return store; };
  f.store = f.open(); f.project = f.store.createProject({ title: '归舟', genres: ['现实'], brief: '整书审读备份机制夹具，不证明文学质量。' });
  f.job = f.store.createJob(f.project.id, 2, { inceptionMode: 'legacy' }); f.lease = f.store.claimJob(f.project.id, f.job.id);
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '归舟', intent: '回答等待。' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '信', intent: '保留来源。' }];
  for (let chapter = 1; chapter <= 3; chapter++) nodes.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: '渡口', intent: '读信。', targetCharacters: 1000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '归舟', intent: '改变决定。', storyTime: chapter,
      actors: [], viewpoint: null, intendedChange: '作出选择。', requiredMemoryIds: [] });
  const plan = { nodes, links: [], baseCanonRevision: 0, expectedRevision: null };
  f.store.savePlan(f.lease, plan, startAuthorPlanRead(f.store, f.lease, plan).id);
  f.accept = text => {
    const run = f.store.getRunSnapshot(f.project.id, f.job.id);
    if (run.job.kind === 'revision') {
      const current = f.store.getRunPlan(f.project.id, f.job.id), next = { nodes: current.nodes, links: current.links, expectedRevision: current.revision, baseCanonRevision: run.canon.revision };
      f.store.saveRevisionChapterPlan(f.lease, next, startAuthorPlanRead(f.store, f.lease, next, 'replan').id);
    }
    const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } });
    const candidate = f.store.saveCandidate(f.lease, { text, contextId: context.id, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
    for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: candidate.id, kind,
      status: 'pass', issues: [], textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash,
      summary: '确定性保存夹具。', ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
    return f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: candidate.id });
  };
  f.accept('𠮷她读完旧信，决定等最后一班船。'); f.accept('𠮷船已靠岸。她把信放进口袋，走了上去。');
  f.task = f.store.createBookReviewTask(f.project.id, { requestId: 'review-book' });
  f.reviewLease = f.store.claimBookReviewTask(f.project.id, f.task.id, 1000);
  f.unit = f.store.listBookReviewUnits(f.project.id, f.task.id).items.find(unit => unit.kind === 'prose');
  f.read = f.store.retrieveBookReviewUnit(f.reviewLease, { callId: 'read-prose', unitId: f.unit.id });
  f.options = { scratchDirectory: join(directory, 'scratch') };
  mkdirSync(f.options.scratchDirectory);
  t.after(() => { for (const store of stores) store.close(); const child = relative(root, directory);
    assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  return f;
}

test('book review sources and retrievals roundtrip both archive codecs without portable execution authority or completion claims', async t => {
  const f = fixture(t), archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(Object.keys(archive.rows).length, 128);
  for (const table of BOOK_REVIEW_TABLES) assert(archive.rows[table].length > 0, table);
  assert.equal(archive.rows.book_review_tasks[0].lease_token, null); assert.equal(archive.rows.book_review_tasks[0].lease_until, null);
  assert(!JSON.stringify(archive).includes(f.reviewLease.token));
  for (const [name, file] of [['json', false], ['blocks', true]]) {
    const target = f.open(`${name}.sqlite`); let restored;
    if (file) {
      const path = join(f.directory, 'book.novelbackup'); await f.store.exportProjectBackupFile(f.project.id, path, f.options);
      let header; await decodeBackupBlockFile(path, { onHeader: value => { header = value; } }); assert.equal(header.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(header.tables.length, 128);
      restored = await target.restoreProjectBackupFile(path, { mode: 'import' }, f.options);
    } else restored = target.restoreProjectBackup(seal(archive), { mode: 'import' });
    assert.deepEqual(restored.pausedBookReviewTaskIds, [f.task.id]);
    const task = target.getBookReviewTask(f.project.id, f.task.id);
    assert.equal(task.status, 'paused'); assert.equal(task.current, true); assert.deepEqual(task.basis, f.task.basis);
    assert.equal(task.restorationGeneration, restored.generation); assert.equal(task.retrievalCount, 1);
    assert.deepEqual(target.getBookReviewRead(f.project.id, f.task.id, f.read.receipt.id), f.read);
    assert.equal(f.read.receipt.kind, 'host-retrieval');
    assert.equal(target.getProject(f.project.id).acceptedChapterCount, 2);
    assert.equal(target.getModelUsage(f.project.id, f.job.id).totalRequests, 0);
  }
});

test('another live reader blocks restore; expired owner cannot resume after replacement or archive', t => {
  const f = fixture(t), snapshot = f.store.exportProjectBackup(f.project.id), peer = f.open();
  assert.throws(() => peer.restoreProjectBackup(snapshot, { mode: 'replace', expectedProjectFingerprint: peer.getRestoration(f.project.id).fingerprint }), code('BOOK_REVIEW_BUSY'));
  assert.equal(peer.listRestorePoints(f.project.id).length, 0);
  f.now += 1001;
  const replaced = peer.restoreProjectBackup(snapshot, { mode: 'replace', expectedProjectFingerprint: peer.getRestoration(f.project.id).fingerprint });
  assert.deepEqual(replaced.pausedBookReviewTaskIds, [f.task.id]);
  const task = peer.getBookReviewTask(f.project.id, f.task.id); assert(task.fence > f.reviewLease.fence);
  assert.throws(() => f.store.retrieveBookReviewUnit(f.reviewLease, { callId: 'late', unitId: f.unit.id }));
  peer.resumeBookReviewTask(f.project.id, f.task.id); const lease = peer.claimBookReviewTask(f.project.id, f.task.id);
  peer.setProjectArchived(f.project.id, true);
  assert.equal(peer.getBookReviewTask(f.project.id, f.task.id).status, 'paused');
  assert.throws(() => peer.retrieveBookReviewUnit(lease, { callId: 'archived', unitId: f.unit.id }));
  assert.deepEqual(peer.getBookReviewRead(f.project.id, f.task.id, f.read.receipt.id), f.read);
});

test('archive replay rejects deleted or forged source, inventory, unit and retrieval rows even after envelope resigning', t => {
  const f = fixture(t), original = JSON.parse(f.store.exportProjectBackup(f.project.id));
  for (const mutate of [
    a => { a.rows.book_review_sources.pop(); },
    a => { a.rows.book_review_inventory.pop(); },
    a => { a.rows.book_review_units.pop(); },
    a => { const row = a.rows.book_review_inventory[0], item = JSON.parse(row.payload); item.label = '伪造原始意图'; row.payload = JSON.stringify(item); row.hash = hashNarrativeValue(item); },
    a => { const row = a.rows.book_review_reads[0], read = JSON.parse(row.payload); read.payloadHash = '0'.repeat(64); row.payload = JSON.stringify(read); },
    a => { const row = a.rows.book_review_reads[0], read = JSON.parse(row.payload); read.ownerFence += 10; row.payload = JSON.stringify(read); },
    a => { a.rows.book_review_events[0].data = JSON.stringify({ basisHash: '0'.repeat(64), sources: 2, items: 3, units: 2 }); },
    a => { a.rows.book_review_tasks[0].status = 'completed'; },
    a => { a.rows.book_review_tasks[0].lease_token = 'forged-live-token'; },
  ]) {
    const forged = structuredClone(original); mutate(forged);
    assert.throws(() => f.store.inspectProjectBackup(seal(forged)), code('INVALID_BACKUP'));
  }
});

test('schema22 remains importable with no invented review tasks and rejects injected future tables', t => {
  const f = fixture(t), old = JSON.parse(f.store.exportProjectBackup(f.project.id)); old.schema = 22; omitBookReviewTables(old);
  const target = f.open('legacy.sqlite'); target.restoreProjectBackup(seal(old), { mode: 'import' });
  assert.equal(target.listBookReviewTasks(f.project.id).total, 0);
  old.rows.book_review_tasks = []; assert.throws(() => target.inspectProjectBackup(seal(old)), code('INVALID_BACKUP'));
});

test('historical frozen review remains reconstructible after a real official append and backup import', t => {
  const f = fixture(t); f.store.pauseBookReviewTask(f.project.id, f.task.id);
  f.job = f.store.createJob(f.project.id, 1, { inceptionMode: 'legacy' }); f.lease = f.store.claimJob(f.project.id, f.job.id);
  f.accept('后来她在另一处渡口寄出了回信。');
  assert.equal(f.store.getBookReviewTask(f.project.id, f.task.id).current, false);
  assert.deepEqual(f.store.getBookReviewRead(f.project.id, f.task.id, f.read.receipt.id), f.read);
  const target = f.open('historical.sqlite'); target.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' });
  assert.equal(target.getBookReviewTask(f.project.id, f.task.id).current, false);
  assert.deepEqual(target.getBookReviewRead(f.project.id, f.task.id, f.read.receipt.id), f.read);
  const db = new DatabaseSync(join(f.directory, 'historical.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []); }
  finally { db.close(); }
});

test('source snapshot and new retrieval roll back atomically at project capacity; old exact retrieval stays reusable', t => {
  const f = fixture(t), constrained = f.open('source.sqlite', { capacityLimits: { totalRows: 1 } });
  const before = JSON.parse(f.store.exportProjectBackup(f.project.id)).rows;
  assert.throws(() => constrained.createBookReviewTask(f.project.id, { requestId: 'too-large' }), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.throws(() => constrained.retrieveBookReviewUnit(f.reviewLease, { callId: 'new-call', unitId: f.unit.id }), code('PROJECT_CAPACITY_EXCEEDED'));
  const after = JSON.parse(f.store.exportProjectBackup(f.project.id)).rows;
  for (const table of BOOK_REVIEW_TABLES) assert.deepEqual(after[table], before[table]);
  assert.deepEqual(constrained.retrieveBookReviewUnit(f.reviewLease, { callId: 'read-prose', unitId: f.unit.id }), f.read);
  assert.equal(constrained.getBookReviewTask(f.project.id, f.task.id).retrievalCount, 1);
});

test('same-length published suffix revision invalidates the task but retains the old complete book through restore', t => {
  const f = fixture(t); f.store.pauseBookReviewTask(f.project.id, f.task.id);
  const original = f.store.getAcceptedChapter(f.project.id, 1);
  f.job = f.store.createRevisionJob(f.project.id, { chapter: 1, expectedCandidateId: original.candidateId, instruction: '重写她登船前后的选择。' });
  f.lease = f.store.claimJob(f.project.id, f.job.id);
  f.accept('𠮷她没有读信，先把渡口的灯点亮。');
  assert.equal(f.store.getBookReviewTask(f.project.id, f.task.id).current, true);
  f.accept('𠮷船靠岸时，她决定继续留在渡口。');
  assert.equal(f.store.getProject(f.project.id).acceptedChapterCount, 2);
  assert.equal(f.store.getBookReviewTask(f.project.id, f.task.id).current, false);
  assert.deepEqual(f.store.getBookReviewRead(f.project.id, f.task.id, f.read.receipt.id), f.read);
  const target = f.open('revised.sqlite'); target.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' });
  assert.equal(target.getBookReviewTask(f.project.id, f.task.id).current, false);
  assert.deepEqual(target.getBookReviewRead(f.project.id, f.task.id, f.read.receipt.id), f.read);
  assert.notEqual(target.getAcceptedChapter(f.project.id, 1).text, f.read.payload.ranges[0].text);
});
