import { confirmUnboundActors } from './helpers/confirm-unbound-actors.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { collectReadingSnapshot } from '../dist/evaluation/reading-snapshot.js';

const root = resolve('.test-runs');
const mismatch = { code: 'READING_SOURCE_MISMATCH' };
function planNodes(count) {
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '等船' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '雨季', intent: '等待发生变化' }];
  for (let chapter = 1; chapter <= count; chapter++) nodes.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: '码头', intent: '核对来信', targetCharacters: 1000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '窗口', intent: '交还船票', storyTime: chapter,
      actors: [{ id: '小周', desire: '找到来信' }], viewpoint: '小周', intendedChange: '了解失约', requiredMemoryIds: [] });
  return nodes;
}
function fixture(t, count = 2) {
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'reading-source-')), filename = join(directory, 'novels.sqlite');
  const store = new NovelStore(filename, { now: () => 10000 });
  t.after(() => {
    store.close(); const target = relative(root, resolve(directory));
    assert.ok(target && !target.startsWith('..') && !isAbsolute(target)); rmSync(directory, { recursive: true, force: true });
  });
  const project = store.createProject({ title: '渡口', brief: '一次失约引出的生活悬疑。', genres: ['悬疑'] });
  const job = store.createJob(project.id, count, { inceptionMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  store.savePlan(lease, { nodes: planNodes(count), links: [], baseCanonRevision: 0, expectedRevision: null });
  return { store, filename, project, job, lease };
}
function draft(f, text, parentId) {
  const run = f.store.getRunSnapshot(f.project.id, f.job.id);
  confirmUnboundActors(f.store, f.lease);
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } });
  return f.store.saveCandidate(f.lease, { text, parentId, contextId: context.id, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
}
function check(f, candidate) {
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: candidate.id, kind,
    status: 'pass', textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash,
    issues: [], summary: '确定性来源验证夹具，非文学结论。', ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
}
function commit(f, candidate) {
  check(f, candidate); return f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: candidate.id }).chapter;
}
function accept(f, text) { const candidate = draft(f, text); commit(f, candidate); return candidate; }
function snapshot(f, chapter, contextChapters = 0) {
  return f.store.captureReadingSnapshot(f.project.id, { fromChapter: chapter, toChapter: chapter, contextChapters });
}
function revision(f, first) {
  f.job = f.store.createRevisionJob(f.project.id, { chapter: 1, expectedCandidateId: first.id, instruction: '明确停航原因。' });
  f.lease = f.store.claimJob(f.project.id, f.job.id);
}
/** Deliberately captures a private accepted version to exercise the separate publication gate. */
function privateSnapshot(f, chapter) {
  const { store, project } = f;
  return collectReadingSnapshot({
    project: () => store.getProject(project.id), jobs: () => store.listJobs(project.id),
    accepted: n => store.getJobAcceptedChapter(project.id, f.job.id, n), candidate: id => store.getCandidate(project.id, id),
    version: () => { throw Error('This fixture requests no prefix chapters.'); }, policy: () => project.policy,
    checks: id => store.getChecks(project.id, id), context: id => store.getCandidateContext(project.id, id),
    plan: rev => store.getPlan(project.id, rev), job: id => store.getJob(project.id, id),
    budget: id => store.getModelBudget(project.id, id), usage: id => store.getModelUsage(project.id, id),
    requests: id => store.listModelRequests(project.id, id), extensions: id => store.getJobExtensions(project.id, id),
  }, { fromChapter: chapter, toChapter: chapter, contextChapters: 0 }, 10000);
}

test('verifies a scoped batch pair without treating later job, policy, checks or ledger state as its original source', t => {
  const f = fixture(t, 3); accept(f, '第一章，她收到来信。'); accept(f, '第二章，她把信折好。');
  const batch = f.store.captureReadingSnapshot(f.project.id, { fromChapter: 1, toChapter: 2, contextChapters: 2 });
  const selected = { ...batch, pairs: [batch.pairs[1]] };
  assert.doesNotThrow(() => f.store.verifyReadingSnapshot(f.project.id, selected));
  const request = f.store.beginModelRequest(f.lease, { connectionId: 'fixture', modelId: 'fixture', protocol: 'openai-responses' });
  f.store.finishModelRequest(f.lease, request.id, { status: 'succeeded', usage: { status: 'unknown' }, errorCode: null });
  accept(f, '第三章，窗口关了。');
  f.store.updatePolicy(f.project.id, { ...f.project.policy, version: 'later-policy' });
  selected.pairs[0].first.checks = []; selected.pairs[0].final.checks = [];
  const before = f.store.getEvents(f.project.id, f.job.id);
  assert.doesNotThrow(() => f.store.verifyReadingSnapshot(f.project.id, selected));
  assert.deepEqual(f.store.getEvents(f.project.id, f.job.id), before);
  assert.equal(selected.jobs[0].usage.totalRequests, 0); assert.equal(f.store.getModelUsage(f.project.id, f.job.id).totalRequests, 1);
});

test('reopens an earlier published final with its own prefix after replacement of the entire manuscript', t => {
  const f = fixture(t); const first = accept(f, '旧前文：今天照常开船。');
  const initial = draft(f, '旧章初稿：她准备登船。'), final = draft(f, '旧章修稿：她拿起船票。', initial.id); commit(f, final);
  const saved = snapshot(f, 2, 1);
  revision(f, first); accept(f, '新前文：渡船已经停航。'); accept(f, '新章：她退回船票。');
  assert.notEqual(f.store.getAcceptedChapter(f.project.id, 2).candidateId, final.id);
  assert.doesNotThrow(() => f.store.verifyReadingSnapshot(f.project.id, saved));
  const wrongPrefix = structuredClone(saved), current = f.store.getAcceptedChapter(f.project.id, 1);
  wrongPrefix.pairs[0].context[0] = { chapter: 1, candidateId: current.candidateId, canonRevision: current.canonRevision, text: current.text, textHash: current.textHash };
  assert.throws(() => f.store.verifyReadingSnapshot(f.project.id, wrongPrefix), mismatch);
});

test('rejects a private staged or cancelled version even when all of its source fields are authentic', t => {
  const f = fixture(t); const first = accept(f, '正式前文。'); accept(f, '正式后文。'); revision(f, first);
  accept(f, '尚未发布的修订前文。'); const saved = privateSnapshot(f, 1);
  assert.throws(() => f.store.verifyReadingSnapshot(f.project.id, saved), mismatch);
  f.store.cancelJob(f.project.id, f.job.id);
  assert.throws(() => f.store.verifyReadingSnapshot(f.project.id, saved), mismatch);
});

test('publication eligibility and source rebuilding share one SQLite read transaction', t => {
  const f = fixture(t); const first = accept(f, '正式前文。'); accept(f, '正式后文。'); revision(f, first);
  accept(f, '修订前文。'); const saved = privateSnapshot(f, 1);
  const last = draft(f, '修订后文。'); check(f, last);
  let published = false;
  const reader = new NovelStore(f.filename, { onSnapshotRead() {
    if (published) return; published = true;
    f.store.commitCandidate(f.lease, { candidateId: last.id, operationId: 'publish-during-read' });
  } });
  try {
    assert.throws(() => reader.verifyReadingSnapshot(f.project.id, saved), mismatch);
    assert.equal(published, true);
    assert.doesNotThrow(() => reader.verifyReadingSnapshot(f.project.id, saved));
  } finally { reader.close(); }
});

test('rejects cross-project identity even when prose and project contract are the same', t => {
  const f = fixture(t, 1); accept(f, '她把木匣放在窗下。'); const saved = snapshot(f, 1);
  const other = f.store.createProject({ title: f.project.title, brief: f.project.brief, genres: f.project.genres });
  assert.throws(() => f.store.verifyReadingSnapshot(other.id, saved), mismatch);
  const forged = structuredClone(saved); forged.project.id = other.id;
  assert.throws(() => f.store.verifyReadingSnapshot(other.id, forged), mismatch);
  assert.throws(() => f.store.verifyReadingSnapshot('absent-project', saved), mismatch);
});

test('rejects substituted first drafts, recomputed prose hashes and altered immutable provenance', t => {
  const f = fixture(t); accept(f, '前文，她错过了渡船。');
  const first = draft(f, '第一稿，她坐在窗口前。'), middle = draft(f, '第二稿，她拿出船票。', first.id), final = draft(f, '第三稿，她把票递了进去。', middle.id); commit(f, final);
  const saved = snapshot(f, 2, 1);
  const changes = [
    s => { Object.assign(s.pairs[0].first, { candidateId: middle.id, text: middle.text, textHash: middle.textHash, attempt: middle.attempt, parentId: middle.parentId }); },
    s => { s.pairs[0].final.text = '凭空替换后的稿件。'; s.pairs[0].final.textHash = hashText(s.pairs[0].final.text); },
    s => { s.pairs[0].context[0].text = '凭空替换后的前文。'; s.pairs[0].context[0].textHash = hashText(s.pairs[0].context[0].text); },
    s => { s.pairs[0].context[0].candidateId = final.id; },
    s => { s.pairs[0].final.contextTextHash = hashText('different-context'); },
    s => { s.pairs[0].final.contextManifestHash = hashText('different-manifest'); },
    s => { s.pairs[0].final.planHash = hashText('different-plan'); },
    s => { s.pairs[0].first.policy.version = 'invented-policy'; },
    s => { s.pairs[0].accepted.canonRevision++; },
    s => { s.pairs[0].accepted.committedAt++; },
    s => { s.pairs[0].unchanged = true; },
    s => { s.range.fromChapter = 1; s.range.toChapter = 1; },
    s => { s.range.contextChapters = 0; },
    s => { s.project.genres = ['伪造题材']; s.projectContract.genres = ['伪造题材']; },
  ];
  for (const change of changes) { const modified = structuredClone(saved); change(modified); assert.throws(() => f.store.verifyReadingSnapshot(f.project.id, modified), mismatch); }
  assert.doesNotThrow(() => f.store.verifyReadingSnapshot(f.project.id, saved));
});

test('normalizes missing source rows and malformed imported shapes to the public mismatch code', t => {
  const f = fixture(t, 1); const accepted = accept(f, '正文来源。'); const saved = snapshot(f, 1);
  for (const value of [null, {}, [], { ...saved, version: 'unknown' }, { ...saved, pairs: [] },
    { ...saved, pairs: [saved.pairs[0], saved.pairs[0]] }, { ...saved, pairs: [{ chapter: 1 }] }]) {
    assert.throws(() => f.store.verifyReadingSnapshot(f.project.id, value), mismatch);
  }
  const db = new DatabaseSync(f.filename);
  try { db.prepare('DELETE FROM chapter_versions WHERE candidate_id=?').run(accepted.id); } finally { db.close(); }
  assert.throws(() => f.store.verifyReadingSnapshot(f.project.id, saved), mismatch);
});
