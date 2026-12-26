import test from 'node:test';
import assert from 'node:assert/strict';
import { NovelStore } from '../dist/core/store.js';
import { startAuthorPlanRead } from './helpers/plan-read-fixture.mjs';
import { metadata, finish } from './helpers/book-review-execution-fixture.mjs';

const code = expected => error => error?.code === expected;

/** Real accepted chapter ancestry; navigation never invents assessment or billing rows. */
function fixture(t) {
  let now = 10000;
  const store = new NovelStore(':memory:', { now: () => now });
  t.after(() => store.close());
  const project = store.createProject({ title: '读者前缀', genres: ['悬疑'], brief: 'AUTHOR_SECRET_CANARY 作者才知道的谜底。' });
  const points = Array(220).fill('雨');
  for (const at of [40, 70]) { points[at] = '𠮷'; points[at + 1] = '针'; }
  points[78] = '断'; points[79] = '𠮷'; points[80] = '界';
  for (const [offset, point] of [...'UNREAD_SUFFIX_CANARY'].entries()) points[100 + offset] = point;
  const texts = ['𠮷她把铜钥匙交给弟弟。' + '回声'.repeat(10), '第二章她乘船离岸。', '第三章门一直没有打开。', '第四章她回到河岸。',
    points.join(''), 'FUTURE_CHAPTER_CANARY 后文才揭示钥匙去向。'];
  const job = store.createJob(project.id, texts.length, { inceptionMode: 'legacy' });
  const lease = store.claimJob(project.id, job.id);
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '钥匙', intent: '找到来由。' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '渡口', intent: '逐渐揭示。' }];
  texts.forEach((_, index) => { const chapter = index + 1; nodes.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: '渡口', intent: '作出选择。', targetCharacters: 1000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '河岸', intent: '继续寻找。', storyTime: chapter,
      actors: [], viewpoint: null, intendedChange: '知道更多。', requiredMemoryIds: [] }); });
  const plan = { nodes, links: [], baseCanonRevision: 0, expectedRevision: null };
  store.savePlan(lease, plan, startAuthorPlanRead(store, lease, plan).id);
  const accepted = [];
  for (const text of texts) {
    const run = store.getRunSnapshot(project.id, job.id);
    const context = store.compileChapterContext(lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } });
    const candidate = store.saveCandidate(lease, { text, contextId: context.id, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
    for (const kind of run.project.policy.requiredChecks) store.recordCheck(lease, { projectId: project.id, candidateId: candidate.id, kind,
      status: 'pass', issues: [], summary: '机制夹具，不代表文学判断。', textHash: candidate.textHash,
      baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash,
      ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
    accepted.push(store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id }).chapter);
  }
  const task = store.createBookReviewTask(project.id, { requestId: 'prefix-navigation',
    readingLimits: { maxTextCodePoints: 80, maxPayloadCodePoints: 4000, maxPayloadBytes: 16000, maxRanges: 1 } });
  const budget = { maxRequests: 30, unknownUsagePolicy: 'allow-with-request-cap' };
  store.configureBookReviewExecution(project.id, task.id, { connectionId: metadata.connectionId, budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  const reviewLease = store.claimBookReviewTask(project.id, task.id);
  const units = store.listBookReviewUnits(project.id, task.id, { limit: 100 }).items;
  const current = units.find(unit => unit.readerPrefix?.chapter === 5 && unit.readerPrefix.end === 80);
  assert.ok(current, 'The real source plan must split chapter 5 exactly at Unicode point 80.');
  const f = { store, project, job, task, lease: reviewLease, units, current, accepted, texts, budget, advance: ms => { now += ms; } };
  f.read = unit => f.store.retrieveBookReviewUnit(f.lease, { callId: `${f.lease.fence}:${unit.id}`, unitId: unit.id });
  f.begin = unit => f.store.beginBookReviewRequest(f.lease, { readId: f.read(unit).receipt.id, metadata });
  for (const unit of units.filter(unit => unit.kind === 'prose' && unit.ordinal < current.ordinal)) finish(f, f.begin(unit));
  f.currentRead = f.read(current);
  assert.equal(store.getBookReviewExecutionProgress(project.id, task.id).assessedUnits, 4);
  return f;
}

function observedState(f) {
  return { task: f.store.getBookReviewTask(f.project.id, f.task.id),
    progress: f.store.getBookReviewExecutionProgress(f.project.id, f.task.id),
    requests: f.store.listBookReviewRequests(f.project.id, f.task.id),
    assessments: f.store.listBookReviewAssessments(f.project.id, f.task.id),
    bills: f.store.listBillingRequests({ projectId: f.project.id }) };
}
const sourceRange = (source, start, end) => ({ candidateId: source.candidateId, textHash: source.textHash, start, end });
const search = (f, query, readId = f.currentRead.receipt.id) => f.store.searchBookReaderEvidence(f.lease, { readId, query });
const reread = (f, ranges, readId = f.currentRead.receipt.id) => f.store.rereadBookReaderEvidence(f.lease, { readId, ranges });

test('reader navigation reaches distant exact prose while clipping matches, snippets and metadata at the current Unicode prefix', t => {
  const f = fixture(t), before = observedState(f);
  const remote = search(f, { query: '铜钥匙' });
  assert.equal(remote.kind, 'host-navigation'); assert.equal(remote.unitId, f.current.id);
  assert.deepEqual(remote.prefix, f.current.readerPrefix); assert.equal(remote.matches.length, 1);
  assert.equal(remote.matches[0].chapter, 1); assert.equal(remote.matches[0].range.start, 3);
  const exact = reread(f, [remote.matches[0].range, sourceRange(f.accepted[4], 70, 80)]);
  assert.equal(exact.kind, 'host-navigation'); assert.equal(exact.windows[0].grant.text, '铜钥匙');
  assert.equal(exact.windows[1].grant.text, [...f.texts[4]].slice(70, 80).join(''));
  assert.equal([...exact.windows[1].grant.text].length, 10);
  const near = search(f, { query: '𠮷针' });
  assert.deepEqual(near.matches.map(item => item.range.start), [40, 70]);
  for (const match of near.matches) {
    assert.equal(match.context.grant.end, 80);
    assert.equal(match.context.grant.text, [...f.texts[4]].slice(match.context.grant.start, 80).join(''));
  }
  const empty = ['𠮷界', 'UNREAD_SUFFIX_CANARY', 'FUTURE_CHAPTER_CANARY', 'AUTHOR_SECRET_CANARY']
    .map(query => search(f, { query }));
  for (const page of empty) { assert.deepEqual(page.matches, []); assert.equal(page.next, null); }
  for (const result of [remote, exact, near, ...empty]) {
    const encoded = JSON.stringify(result);
    for (const secret of ['AUTHOR_SECRET_CANARY', 'UNREAD_SUFFIX_CANARY', 'FUTURE_CHAPTER_CANARY', f.accepted[5].candidateId,
      'manifestHash', 'chapterCount', 'hanCharacters', 'codePoints']) {
      // The requested literal is echoed as navigation data, not a discovered source.
      const body = JSON.stringify({ ...result, query: undefined });
      assert.ok(!body.includes(secret), `${secret} must not leak in the reader response`);
    }
    assert.ok(encoded.length < 16000);
  }
  assert.throws(() => reread(f, [sourceRange(f.accepted[4], 79, 81)]), code('BOOK_READER_PREFIX'));
  assert.throws(() => reread(f, [sourceRange(f.accepted[5], 0, 1)]), code('BOOK_READER_PREFIX'));
  assert.throws(() => reread(f, [{ ...remote.matches[0].range, textHash: '0'.repeat(64) }]), code('BOOK_READING_SOURCE_MISMATCH'));
  assert.deepEqual(observedState(f), before, 'Host navigation cannot create model delivery, assessments or charges.');
  assert.equal(f.store.searchBookReviewEvidence(f.lease, { query: '𠮷界' }).matches.length, 1);
  assert.equal(f.store.searchBookReviewEvidence(f.lease, { query: 'FUTURE_CHAPTER_CANARY' }).matches[0].chapter, 6);
  assert.equal(f.store.rereadBookReviewEvidence(f.lease, [sourceRange(f.accepted[4], 79, 81)]).windows[0].grant.text, '𠮷界');
  assert.deepEqual(observedState(f), before, 'The unchanged full-book host API is also only navigation.');
});

test('reader cursor and receipt authority cannot cross query, unit or pending reader order', t => {
  const f = fixture(t), first = search(f, { query: '回声' });
  assert.equal(first.matches.length, 8); assert.ok(first.next);
  const last = search(f, { query: '回声', cursor: first.next });
  assert.equal(last.matches.length, 2); assert.equal(last.next, null);
  assert.equal(new Set([...first.matches, ...last.matches].map(item => item.range.start)).size, 10);
  assert.throws(() => search(f, { query: '针', cursor: first.next }), code('BOOK_READER_CURSOR_CHANGED'));
  const authorCursor = f.store.searchBookReviewEvidence(f.lease, { query: '回声' }).next;
  assert.throws(() => search(f, { query: '回声', cursor: authorCursor }));
  const next = f.units.find(unit => unit.kind === 'prose' && unit.ordinal > f.current.ordinal);
  const nextRead = f.read(next);
  assert.throws(() => search(f, { query: '回声' }, nextRead.receipt.id), code('BOOK_REVIEW_READER_ORDER'));
  const author = f.units.find(unit => unit.view === 'author-audit'), authorRead = f.read(author);
  assert.throws(() => search(f, { query: '回声' }, authorRead.receipt.id), code('BOOK_REVIEW_READER_ORDER'));
  const before = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id);
  finish(f, f.begin(f.current));
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).assessedUnits, before.assessedUnits + 1);
  assert.throws(() => search(f, { query: '回声' }), code('BOOK_REVIEW_READER_ORDER'));
  assert.throws(() => search(f, { query: '回声', cursor: first.next }, nextRead.receipt.id), code('BOOK_READER_CURSOR_CHANGED'));
  assert.equal(search(f, { query: '𠮷界' }, nextRead.receipt.id).matches.length, 1);
});

test('pause and archive restore require a fresh retrieval receipt without resetting review usage or granting old ownership', t => {
  const f = fixture(t), originalRead = f.currentRead, oldLease = f.lease;
  const before = observedState(f), original = search(f, { query: '铜钥匙' });
  f.store.pauseBookReviewTask(f.project.id, f.task.id, '检索后暂停');
  f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  assert.throws(() => search(f, { query: '铜钥匙' }), code('BOOK_REVIEW_LEASE_LOST'));
  f.currentRead = f.read(f.current);
  assert.deepEqual(search(f, { query: '铜钥匙' }), original);
  assert.throws(() => f.store.searchBookReaderEvidence(oldLease, { readId: originalRead.receipt.id, query: { query: '铜钥匙' } }), code('BOOK_REVIEW_LEASE_LOST'));
  f.store.pauseBookReviewTask(f.project.id, f.task.id, '保存检索前缀');
  const archive = f.store.exportProjectBackup(f.project.id), restored = new NovelStore(':memory:', { now: () => 9000 });
  t.after(() => restored.close());
  restored.restoreProjectBackup(archive, { mode: 'import' });
  const task = restored.getBookReviewTask(f.project.id, f.task.id);
  restored.configureBookReviewExecution(f.project.id, f.task.id, { connectionId: metadata.connectionId, budget: f.budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  restored.resumeBookReviewTask(f.project.id, f.task.id);
  const restoredLease = restored.claimBookReviewTask(f.project.id, f.task.id);
  assert.throws(() => restored.searchBookReaderEvidence(restoredLease, { readId: f.currentRead.receipt.id, query: { query: '铜钥匙' } }), code('BOOK_REVIEW_LEASE_LOST'));
  const fresh = restored.retrieveBookReviewUnit(restoredLease, { callId: 'restored-reader', unitId: f.current.id });
  assert.deepEqual(restored.searchBookReaderEvidence(restoredLease, { readId: fresh.receipt.id, query: { query: '铜钥匙' } }), original);
  assert.equal(restored.getBookReviewExecutionProgress(f.project.id, f.task.id).assessedUnits, before.progress.assessedUnits);
  assert.equal(restored.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, before.progress.usage.totalRequests);
  assert.equal(restored.listBillingRequests({ projectId: f.project.id }).summary.totalRequests, before.bills.summary.totalRequests);
  assert.deepEqual(restored.getBookReviewRuntime(f.project.id, f.task.id).policy.budget, f.budget);
});
