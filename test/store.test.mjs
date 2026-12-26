import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { resolve, join, sep } from 'node:path';
import { NovelStore } from '../dist/core/store.js';

const root = resolve('.test-runs');
async function fixture(t, { target = 2, options } = {}) {
  await mkdir(root, { recursive: true });
  const dir = await mkdtemp(join(root, 'store-'));
  const store = new NovelStore(join(dir, 'novel.sqlite'), options);
  t.after(async () => {
    store.close();
    assert.ok(resolve(dir).startsWith(root + sep));
    await rm(dir, { recursive: true, force: true });
  });
  const project = store.createProject({ title: '雾港', brief: '围绕一枚铜印的悬疑故事。', genres: ['mystery'] });
  const job = store.createJob(project.id, target, { planningMode: 'legacy' });
  const lease = store.claimJob(project.id, job.id);
  return { store, project, job, lease };
}
function draft(f, text = '许砚把铜印交给岑照，独自走上码头。', parentId) {
  const p = f.store.getProject(f.project.id);
  return f.store.saveCandidate(f.lease, { text, baseCanonRevision: p.canonRevision, policyHash: p.policyHash, ...(parentId ? { parentId } : {}) });
}
const span = (c) => ({ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text });
function check(f, c, kind, extra = {}) {
  return f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: c.id, kind, status: 'pass', textHash: c.textHash,
    baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, issues: [], summary: '确定性测试提供的检查结果，非真实语义审稿。',
    ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}), ...extra });
}
function good(f, c, entries = []) { check(f, c, 'continuity'); check(f, c, 'state', { proposedDelta: { upsert: entries, remove: [] } }); }
const commit = (f, c, operationId = `commit:${c.id}`) => f.store.commitCandidate(f.lease, { candidateId: c.id, operationId });
const code = (expected) => (error) => error?.code === expected;
const baseline = (f) => ({ project: f.store.getProject(f.project.id), canon: f.store.getCanon(f.project.id), accepted: f.store.listAccepted(f.project.id), job: f.store.getJob(f.project.id, f.job.id) });

test('candidate stays separate; two accepted chapters advance text, canon and job together', async (t) => {
  const f = await fixture(t);
  const c = draft(f);
  assert.equal(f.store.listAccepted(f.project.id).length, 0);
  assert.equal(f.store.getCanon(f.project.id).revision, 0);
  const fact = { id: 'seal-holder', layer: 'fact', subject: '铜印', value: '由岑照持有', evidence: [span(c)] };
  good(f, c, [fact]);
  const accepted = commit(f, c);
  assert.equal(accepted.replayed, false);
  assert.deepEqual(f.store.getCanon(f.project.id), { revision: 1, entries: [fact] });
  assert.equal(f.store.getJob(f.project.id, f.job.id).phase, 'draft');
  assert.equal(f.store.getJob(f.project.id, f.job.id).candidateId, null);
  const c2 = draft(f, '岑照将铜印收进袖中，追问许砚为何离开。');
  assert.equal(c2.chapter, 2);
  assert.equal(c2.baseCanonRevision, 1);
  good(f, c2);
  commit(f, c2);
  const final = baseline(f);
  assert.equal(final.job.status, 'completed');
  assert.equal(final.job.completedChapters, 2);
  assert.equal(final.project.acceptedChapterCount, 2);
  assert.equal(final.canon.revision, 2);
  assert.deepEqual(final.accepted.map(x => x.text), [c.text, c2.text]);
  assert.equal(f.store.getEvents(f.project.id, f.job.id).filter(x => x.type === 'chapter.committed').length, 2);
});

test('missing checks and contradictory pass with critical evidence cannot change accepted state', async (t) => {
  const f = await fixture(t), c = draft(f);
  const before = baseline(f);
  assert.throws(() => commit(f, c), code('QUALITY_BLOCKED'));
  assert.deepEqual(baseline(f), before);
  good(f, c);
  check(f, c, 'continuity', { status: 'pass', issues: [{ code: 'holder-conflict', severity: 'critical', message: '注入严重问题', evidence: [span(c)] }] });
  const blocked = baseline(f);
  assert.throws(() => commit(f, c), code('QUALITY_BLOCKED'));
  assert.deepEqual(baseline(f), blocked);
  assert.equal(f.store.getCandidate(f.project.id, c.id).text, c.text);
});

test('unavailable report can be replaced after resume without losing report history', async (t) => {
  const f = await fixture(t), c = draft(f);
  check(f, c, 'continuity', { status: 'unavailable' });
  check(f, c, 'state');
  f.store.blockJob(f.lease, 'review unavailable');
  assert.throws(() => f.store.createJob(f.project.id, 1, { planningMode: 'legacy' }), code('JOB_EXISTS'));
  assert.throws(() => f.store.claimJob(f.project.id, f.job.id), code('JOB_NOT_CLAIMABLE'));
  f.store.resumeJob(f.project.id, f.job.id);
  f.lease = f.store.claimJob(f.project.id, f.job.id);
  check(f, c, 'continuity');
  commit(f, c);
  assert.equal(f.store.getEvents(f.project.id, f.job.id).filter(e => e.type === 'check.recorded').length, 3);
  assert.equal(f.store.getChecks(f.project.id, c.id).length, 2);
});

test('new revision requires its own reports and cannot silently exhaust the revision limit', async (t) => {
  const f = await fixture(t), c = draft(f);
  good(f, c);
  const revised = draft(f, '许砚留下铜印，岑照先核对封条再收下。', c.id);
  assert.equal(revised.attempt, 1);
  assert.deepEqual(f.store.getChecks(f.project.id, revised.id), []);
  assert.throws(() => commit(f, revised), code('QUALITY_BLOCKED'));
  assert.throws(() => commit(f, c), code('WRONG_CANDIDATE'));
  const second = draft(f, '封条没有破损，岑照收好铜印，将查验记在簿上。', revised.id);
  assert.throws(() => draft(f, '第三次改写仍然只是一个未检查的候选。', second.id), code('REVISION_LIMIT'));
  assert.equal(f.store.getJob(f.project.id, f.job.id).candidateId, second.id);
});

test('policy edits invalidate completed checks even when the policy version label is unchanged', async (t) => {
  const f = await fixture(t), c = draft(f);
  good(f, c);
  const policy = { ...f.project.policy, requiredChecks: ['continuity', 'state', 'style'] };
  f.store.updatePolicy(f.project.id, policy);
  assert.throws(() => commit(f, c), code('QUALITY_BLOCKED'));
  assert.equal(f.store.getCanon(f.project.id).revision, 0);
});

test('cross-project source evidence, candidate reads and report targets are rejected', async (t) => {
  const f = await fixture(t), c = draft(f);
  const other = f.store.createProject({ title: '另一部书', brief: '一个独立的幻想世界。', genres: ['fantasy'] });
  const j = f.store.createJob(other.id, 1, { planningMode: 'legacy' }), lease = f.store.claimJob(other.id, j.id);
  const foreign = f.store.saveCandidate(lease, { text: '此书独有暗号：玄鹭七甲。', baseCanonRevision: 0, policyHash: other.policyHash });
  assert.throws(() => f.store.getCandidate(other.id, c.id), code('CANDIDATE_NOT_FOUND'));
  assert.throws(() => f.store.getJob(other.id, f.job.id), code('JOB_NOT_FOUND'));
  good(f, c, [{ id: 'bad', layer: 'fact', subject: '密语', value: '玄鹭七甲', evidence: [span(c), span(foreign)] }]);
  assert.throws(() => commit(f, c), code('QUALITY_BLOCKED'));
  assert.equal(f.store.getCanon(f.project.id).entries.length, 0);
  assert.equal(f.store.getCanon(other.id).entries.length, 0);
});

test('unknown state deletion rolls back every part of promotion', async (t) => {
  const f = await fixture(t), c = draft(f);
  good(f, c);
  check(f, c, 'state', { proposedDelta: { upsert: [], remove: [{ id: 'nonexistent-entry', reason: '测试不存在的移除目标', evidence: [span(c)] }] } });
  const before = baseline(f), eventCount = f.store.getEvents(f.project.id, f.job.id).length;
  assert.throws(() => commit(f, c), code('UNKNOWN_CANON_ENTRY'));
  assert.deepEqual(baseline(f), before);
  assert.equal(f.store.getEvents(f.project.id, f.job.id).length, eventCount);
});

test('deleting canon requires current chapter evidence and preserves the earlier snapshot sources', async (t) => {
  const f = await fixture(t), first = draft(f);
  good(f, first, [{ id: 'seal-holder', layer: 'fact', subject: '铜印', value: '由岑照持有', evidence: [span(first)] }]);
  commit(f, first);
  const second = draft(f, '铜印彻底熔毁，岑照在销毁登记上签了名。');
  good(f, second);
  for (const remove of [
    ['seal-holder'],
    [{ id: 'seal-holder', reason: '铜印已销毁', evidence: [span(first)] }],
  ]) {
    check(f, second, 'state', { proposedDelta: { upsert: [], remove } });
    const before = baseline(f), events = f.store.getEvents(f.project.id, f.job.id);
    assert.throws(() => commit(f, second), code('QUALITY_BLOCKED'));
    assert.deepEqual(baseline(f), before);
    assert.deepEqual(f.store.getEvents(f.project.id, f.job.id), events);
  }
  check(f, second, 'state', { proposedDelta: { upsert: [], remove: [{ id: 'seal-holder', reason: '当前持有状态因销毁而终止', evidence: [span(second)] }] } });
  commit(f, second);
  assert.deepEqual(f.store.getCanon(f.project.id).entries, []);
  assert.equal(f.store.getCandidate(f.project.id, first.id).text, first.text);
  assert.equal(f.store.getChecks(f.project.id, first.id).find(r => r.kind === 'state').proposedDelta.upsert[0].id, 'seal-holder');
});

test('an existing canon ID cannot change layer, subject or holder but its value may advance', async (t) => {
  const f = await fixture(t), first = draft(f);
  const entry = { id: 'seal-belief', layer: 'belief', subject: '铜印', holder: '许砚', value: '以为铜印是真品', evidence: [span(first)] };
  good(f, first, [entry]);
  commit(f, first);
  const second = draft(f, '许砚验过成色，才知道铜印是仿造的。');
  for (const replacement of [
    { ...entry, layer: 'fact', holder: undefined },
    { ...entry, subject: '另一枚铜印' },
    { ...entry, holder: '岑照' },
  ]) {
    good(f, second, [{ ...replacement, evidence: [span(second)] }]);
    const before = baseline(f), events = f.store.getEvents(f.project.id, f.job.id);
    assert.throws(() => commit(f, second), code('CANON_IDENTITY_CONFLICT'));
    assert.deepEqual(baseline(f), before);
    assert.deepEqual(f.store.getEvents(f.project.id, f.job.id), events);
  }
  good(f, second, [{ ...entry, value: '不再认为铜印是真品', evidence: [span(second)] }]);
  commit(f, second);
  assert.equal(f.store.getCanon(f.project.id).entries[0].value, '不再认为铜印是真品');
});

test('pause and cancellation fence out late provider output; cancelled work can be replaced without losing draft', async (t) => {
  const f = await fixture(t), c = draft(f);
  good(f, c);
  f.store.pauseJob(f.project.id, f.job.id);
  assert.throws(() => commit(f, c), code('LEASE_LOST'));
  assert.throws(() => draft(f, '迟到结果不能覆盖已有候选。', c.id), code('LEASE_LOST'));
  f.store.resumeJob(f.project.id, f.job.id);
  f.lease = f.store.claimJob(f.project.id, f.job.id);
  f.store.cancelJob(f.project.id, f.job.id);
  assert.throws(() => commit(f, c), code('LEASE_LOST'));
  assert.equal(f.store.getCandidate(f.project.id, c.id).text, c.text);
  assert.equal(f.store.createJob(f.project.id, 1, { planningMode: 'legacy' }).startChapter, 1);
});

test('worker cancellation compares lease before pausing and cannot stop a new owner', async (t) => {
  const f = await fixture(t), c = draft(f);
  f.store.pauseOwnedJob(f.lease, 'caller aborted');
  assert.equal(f.store.getJob(f.project.id, f.job.id).status, 'paused');
  f.store.resumeJob(f.project.id, f.job.id);
  const next = f.store.claimJob(f.project.id, f.job.id);
  const before = baseline(f), events = f.store.getEvents(f.project.id, f.job.id);
  assert.throws(() => f.store.pauseOwnedJob(f.lease), code('LEASE_LOST'));
  assert.deepEqual(baseline(f), before);
  assert.deepEqual(f.store.getEvents(f.project.id, f.job.id), events);
  assert.equal(f.store.getJob(f.project.id, f.job.id).candidateId, c.id);
  f.store.pauseOwnedJob(next);
  assert.equal(f.store.getJob(f.project.id, f.job.id).status, 'paused');
});

test('commit receipts replay after completion but reject key reuse for another candidate', async (t) => {
  const f = await fixture(t, { target: 1 }), c = draft(f);
  good(f, c);
  const first = commit(f, c, 'stable-operation');
  const before = baseline(f), events = f.store.getEvents(f.project.id, f.job.id);
  assert.deepEqual(commit(f, c, 'stable-operation'), { chapter: first.chapter, replayed: true });
  assert.deepEqual(baseline(f), before);
  assert.deepEqual(f.store.getEvents(f.project.id, f.job.id), events);
  assert.throws(() => commit(f, { id: 'different-candidate' }, 'stable-operation'), code('IDEMPOTENCY_CONFLICT'));
});

test('input report binding cannot point at an older text; returned objects cannot mutate stored data', async (t) => {
  const f = await fixture(t), c = draft(f);
  assert.throws(() => check(f, c, 'continuity', { textHash: 'wrong-hash' }), code('REPORT_BINDING'));
  c.text = '修改返回值不等于编辑数据库。';
  assert.notEqual(f.store.getCandidate(f.project.id, c.id).text, c.text);
});
