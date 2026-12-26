import { confirmUnboundActors } from './helpers/confirm-unbound-actors.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { collectReadingSnapshot } from '../dist/evaluation/reading-snapshot.js';

const root = resolve('.test-runs');
const code = expected => error => error?.code === expected;
function fixture(t, count = 3, mode = 'legacy') {
  mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'reading-snapshot-')), filename = join(directory, 'novels.sqlite');
  const store = new NovelStore(filename, { now: () => 10000 });
  t.after(() => {
    store.close(); const target = relative(root, resolve(directory));
    assert.ok(target && !target.startsWith('..') && !isAbsolute(target)); rmSync(directory, { recursive: true, force: true });
  });
  const project = store.createProject({ title: '渡口', brief: '围绕一次失约写生活悬疑，保留克制语气。', genres: ['悬疑', '现实'] });
  const f = { store, filename, project, job: null, lease: null };
  f.start = () => {
    f.job = store.createJob(project.id, count, { inceptionMode: 'legacy', planningMode: mode });
    f.lease = store.claimJob(project.id, f.job.id);
    if (mode === 'required') store.savePlan(f.lease, { nodes: nodes(count), links: [], baseCanonRevision: 0, expectedRevision: null });
  };
  return f;
}
function nodes(count) {
  const result = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '失约的原因' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '雨季', intent: '寻找来信' }];
  for (let chapter = 1; chapter <= count; chapter++) result.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: '等船', intent: '让等待产生变化', targetCharacters: 1000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '码头', intent: '核对来信', storyTime: chapter,
      actors: [{ id: '小周', desire: '找到来信' }], viewpoint: '小周', intendedChange: '更了解失约', requiredMemoryIds: [] });
  return result;
}
function draft(f, text, parentId) {
  const run = f.store.getRunSnapshot(f.project.id, f.job.id);
  let contextId;
  if (run.job.planningMode === 'required') {
    confirmUnboundActors(f.store, f.lease);
    contextId = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } }).id;
  }
  return f.store.saveCandidate(f.lease, { text, parentId, contextId, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
}
function checks(f, candidate) {
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: candidate.id,
    kind, status: 'pass', textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash,
    issues: [], summary: '离线验收夹具，非文学质量结论。', ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
}
function commit(f, candidate) { checks(f, candidate); return f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: `commit:${candidate.id}` }).chapter; }
function accept(f, text) { const candidate = draft(f, text); commit(f, candidate); return candidate; }
const options = (fromChapter = 1, toChapter = fromChapter, contextChapters = 0) => ({ fromChapter, toChapter, contextChapters });
function mutateCandidate(f, candidate, change) {
  const db = new DatabaseSync(f.filename); try { db.prepare('UPDATE candidates SET payload=? WHERE id=?').run(JSON.stringify({ ...candidate, ...change }), candidate.id); } finally { db.close(); }
}

test('captures real first-to-accepted candidate lineage and retains unchanged chapters without writing', t => {
  const f = fixture(t, 2); f.start();
  const first = draft(f, '小周在码头等船。'), second = draft(f, '小周捏着潮湿的船票。', first.id), final = draft(f, '小周把湿船票折成四折，仍没起身。', second.id);
  commit(f, final); const unchanged = accept(f, '最后一班船进港，他终于松开了手。');
  const before = f.store.getEvents(f.project.id, f.job.id);
  const result = f.store.captureReadingSnapshot(f.project.id, options(1, 2, 1));
  assert.equal(result.version, 'reading-snapshot-v1'); assert.equal(result.capturedAt, 10000);
  assert.equal(result.pairs[0].first.candidateId, first.id); assert.equal(result.pairs[0].final.candidateId, final.id);
  assert.equal(result.pairs[0].first.text, first.text); assert.equal(result.pairs[0].final.textHash, hashText(final.text));
  assert.equal(result.pairs[0].unchanged, false); assert.equal(result.pairs[1].unchanged, true);
  assert.equal(result.pairs[1].first.candidateId, unchanged.id); assert.equal(result.pairs[1].final.candidateId, unchanged.id);
  assert.equal(result.pairs[1].context[0].candidateId, final.id);
  assert.deepEqual(result.projectContract, { title: f.project.title, brief: f.project.brief, genres: f.project.genres });
  assert.equal(result.jobs.length, 1); assert.equal(result.jobs[0].usage.totalRequests, 0);
  assert.deepEqual(f.store.getEvents(f.project.id, f.job.id), before);
  result.projectContract.genres.push('mutated'); assert.deepEqual(f.store.getProject(f.project.id).genres, f.project.genres);
});

test('pins original context, plan, policy and job accounting while excluding extension bodies and lease data', t => {
  const f = fixture(t, 1, 'required');
  const skill = f.store.installSkill({ id: 'reading-skill', files: { 'SKILL.md': '---\nname: reading-style\ndescription: offline fixture\n---\nPRIVATE_SKILL_BODY\n' } });
  const server = f.store.upsertMcpServer({ id: 'reading-mcp', displayName: '资料', transport: { type: 'http', url: 'https://example.invalid/PRIVATE_TRANSPORT' },
    credentialRef: 'PRIVATE_VAULT_REFERENCE', tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] });
  f.start();
  const request = f.store.beginModelRequest(f.lease, { connectionId: 'fixture-connection', modelId: 'fixture-model', protocol: 'openai-responses' });
  f.store.finishModelRequest(f.lease, request.id, { status: 'succeeded', usage: { status: 'known', inputTokens: 40, outputTokens: 12, cachedInputTokens: 5, reasoningTokens: 0 }, errorCode: null });
  const admission = f.store.beginExtensionCall(f.lease, { operationId: 'fixture-lookup', operation: 'draft', kind: 'mcp', extensionId: server.id, toolName: 'lookup', args: {},
    contextHash: hashText('fixture'), expectedChapter: 1, expectedCandidateId: null });
  f.store.finishExtensionCall(f.lease, admission.call.id, { status: 'succeeded', text: 'PRIVATE_MCP_RESPONSE_BODY', errorCode: null });
  const candidate = accept(f, '雨落进船票上的缺口，小周抹了一下。');
  const context = f.store.getCandidateContext(f.project.id, candidate.id), plan = f.store.getPlan(f.project.id, context.planRevision);
  f.store.updatePolicy(f.project.id, { ...f.project.policy, version: 'changed-after-acceptance' });
  const snapshot = f.store.captureReadingSnapshot(f.project.id, options());
  assert.equal(snapshot.pairs[0].final.contextId, context.id);
  assert.equal(snapshot.pairs[0].final.planHash, hashNarrativeValue(plan));
  assert.equal(snapshot.pairs[0].final.contextTextHash, context.manifest.textHash);
  assert.equal(snapshot.pairs[0].final.policy.version, f.project.policy.version);
  assert.equal(snapshot.project.policy.version, 'changed-after-acceptance');
  assert.deepEqual(snapshot.pairs[0].final.checks.map(report => report.kind), ['continuity', 'state']);
  assert.equal(snapshot.jobs[0].requests[0].modelId, 'fixture-model'); assert.equal(snapshot.jobs[0].usage.knownInputTokens, 40);
  assert.equal(snapshot.jobs[0].extensions.skills[0].versionId, skill.version.id);
  assert.equal(snapshot.jobs[0].extensions.servers[0].versionId, server.version.id);
  const serialized = JSON.stringify(snapshot);
  for (const denied of ['PRIVATE_SKILL_BODY', 'PRIVATE_TRANSPORT', 'PRIVATE_VAULT_REFERENCE', 'PRIVATE_MCP_RESPONSE_BODY', f.lease.token]) assert.equal(serialized.includes(denied), false);
});

test('published revision pairs start in their own job and context follows new immutable prefix; private suffix is excluded', t => {
  const f = fixture(t, 3, 'required'); f.start();
  const old = [accept(f, '旧一，小周在等船。'), accept(f, '旧二，他摸出船票。'), accept(f, '旧三，船进港了。')];
  f.job = f.store.createRevisionJob(f.project.id, { chapter: 1, expectedCandidateId: old[0].id, instruction: '将渡船停航写清楚。' });
  f.lease = f.store.claimJob(f.project.id, f.job.id);
  const revisedPrefix = accept(f, '新一，停航告示刚刚贴好。');
  const staged = f.store.captureReadingSnapshot(f.project.id, options(1, 3, 2));
  assert.deepEqual(staged.pairs.map(pair => pair.final.candidateId), old.map(candidate => candidate.id));
  const first = draft(f, '新二，他还捏着船票。'), final = draft(f, '新二，他把船票递回窗口。', first.id); commit(f, final);
  accept(f, '新三，窗口里面熄了灯。');
  const snapshot = f.store.captureReadingSnapshot(f.project.id, options(2, 3, 2));
  assert.equal(snapshot.pairs[0].first.candidateId, first.id); assert.notEqual(snapshot.pairs[0].first.candidateId, old[1].id);
  assert.equal(snapshot.pairs[0].context[0].candidateId, revisedPrefix.id);
  assert.deepEqual(snapshot.pairs[1].context.map(chapter => chapter.candidateId), [revisedPrefix.id, final.id]);
  assert.equal(snapshot.jobs[0].kind, 'revision');
});

test('single SQLite snapshot survives concurrent publication without mixing project head, prose or ledger', t => {
  const f = fixture(t, 2); f.start(); const first = accept(f, '第一章已经正式接受。');
  const second = draft(f, '第二章等待提交。'); checks(f, second);
  const pending = f.store.beginModelRequest(f.lease, { connectionId: 'fixture', modelId: 'fixture', protocol: 'openai-responses' });
  let ran = false;
  const reader = new NovelStore(f.filename, { now: () => 10000, onSnapshotRead() {
    if (ran) return; ran = true;
    f.store.finishModelRequest(f.lease, pending.id, { status: 'succeeded', usage: { status: 'unknown' }, errorCode: null });
    f.store.commitCandidate(f.lease, { candidateId: second.id, operationId: 'during-read' });
  } });
  try {
    const snapshot = reader.captureReadingSnapshot(f.project.id, options());
    assert.equal(snapshot.project.acceptedChapterCount, 1); assert.equal(snapshot.project.canonRevision, 1);
    assert.equal(snapshot.pairs[0].final.candidateId, first.id); assert.equal(snapshot.jobs[0].completedChapters, 1);
    assert.equal(snapshot.jobs[0].requests[0].status, 'pending'); assert.equal(snapshot.jobs[0].usage.pendingRequests, 1);
    assert.equal(f.store.getProject(f.project.id).acceptedChapterCount, 2);
    assert.equal(reader.captureReadingSnapshot(f.project.id, options(2)).pairs[0].final.candidateId, second.id);
  } finally { reader.close(); }
});

test('limited context resolves original base revision rather than a later chapter pointer', t => {
  const f = fixture(t, 2); f.start(); const original = accept(f, '原前文，小周相信今天通航。'), target = accept(f, '后文，他又看了看时刻表。');
  const captured = f.store.captureReadingSnapshot(f.project.id, options(2, 2, 1));
  const db = new DatabaseSync(f.filename);
  const versions = new Map(db.prepare('SELECT canon_revision,candidate_id FROM chapter_versions WHERE project_id=?').all(f.project.id).map(row => [row.canon_revision, row.candidate_id]));
  db.close();
  let versionReads = 0;
  const reader = {
    project: () => f.store.getProject(f.project.id), jobs: () => f.store.listJobs(f.project.id), accepted: chapter => f.store.getAcceptedChapter(f.project.id, chapter),
    candidate: id => f.store.getCandidate(f.project.id, id), version: revision => { versionReads++; return f.store.listChapterVersions(f.project.id, 1).find(chapter => chapter.candidateId === versions.get(revision)); },
    policy: () => f.project.policy, checks: id => f.store.getChecks(f.project.id, id), context: () => null,
    plan: () => { throw Error('Legacy reading must not invent a plan.'); }, job: id => f.store.getJob(f.project.id, id),
    budget: id => f.store.getModelBudget(f.project.id, id), usage: id => f.store.getModelUsage(f.project.id, id),
    requests: id => f.store.listModelRequests(f.project.id, id), extensions: id => f.store.getJobExtensions(f.project.id, id),
  };
  // A caller's current-accepted lookup is deliberately unusable for chapter 1.
  reader.accepted = chapter => { assert.equal(chapter, 2); return f.store.getAcceptedChapter(f.project.id, chapter); };
  const result = collectReadingSnapshot(reader, options(2, 2, 1), 10000);
  assert.equal(versionReads, 1); assert.equal(result.pairs[0].first.candidateId, target.id);
  assert.equal(result.pairs[0].context[0].text, original.text); assert.deepEqual(result, captured);
});

test('rejects missing, cyclic, cross-job and mismatched-prefix parent chains instead of substituting drafts', t => {
  const f = fixture(t, 2); f.start(); const earlier = accept(f, '前一章。');
  const first = draft(f, '第二章首稿。'), final = draft(f, '第二章修稿。', first.id); commit(f, final);
  for (const change of [{ parentId: 'missing' }, { parentId: final.id }, { parentId: earlier.id }]) {
    mutateCandidate(f, final, change);
    assert.throws(() => f.store.captureReadingSnapshot(f.project.id, options(2)), code('CORRUPT_READING_SNAPSHOT'));
  }
  mutateCandidate(f, final, {});
  mutateCandidate(f, first, { jobId: 'other-job' });
  assert.throws(() => f.store.captureReadingSnapshot(f.project.id, options(2)), code('CORRUPT_READING_SNAPSHOT'));
  mutateCandidate(f, first, { baseCanonRevision: 0 });
  assert.throws(() => f.store.captureReadingSnapshot(f.project.id, options(2)), code('CORRUPT_READING_SNAPSHOT'));
  mutateCandidate(f, first, {});
  assert.equal(f.store.captureReadingSnapshot(f.project.id, options(2)).pairs[0].first.candidateId, first.id);
});

test('rejects missing ancestral versions, altered source hashes and out-of-range requests', t => {
  const f = fixture(t, 2); f.start(); const first = accept(f, '第一章的准确来源。'); accept(f, '第二章。');
  for (const invalid of [options(0), options(2, 1), options(1, 21), options(1, 3), options(1, 1, 4), options(1, 1, -1), { ...options(), extra: true }, options(1.5)]) {
    assert.throws(() => f.store.captureReadingSnapshot(f.project.id, invalid), code('INVALID_READING_RANGE'));
  }
  mutateCandidate(f, first, { text: '未经哈希同步的变动。' });
  assert.throws(() => f.store.captureReadingSnapshot(f.project.id, options(2, 2, 1)), code('CORRUPT_READING_SNAPSHOT'));
  mutateCandidate(f, first, {});
  const db = new DatabaseSync(f.filename);
  try { db.prepare('DELETE FROM chapter_versions WHERE candidate_id=?').run(first.id); } finally { db.close(); }
  assert.throws(() => f.store.captureReadingSnapshot(f.project.id, options(2, 2, 1)), code('CORRUPT_READING_SNAPSHOT'));
});

test('refuses comparison after a changed policy instead of calling unlike conditions a rewrite effect', t => {
  const f = fixture(t, 1); f.start(); const first = draft(f, '第一次按旧验收约定写作。');
  f.store.updatePolicy(f.project.id, { ...f.project.policy, version: 'second-policy' });
  const final = draft(f, '第二次按新验收约定写作。', first.id); commit(f, final);
  assert.throws(() => f.store.captureReadingSnapshot(f.project.id, options()), code('READING_COMPARISON_BASIS_CHANGED'));
});

test('selection inventory includes unfinished and cancelled jobs without exposing freeform reasons', t => {
  const f = fixture(t, 1); f.start(); accept(f, '正式章节。');
  const cancelled = f.store.createJob(f.project.id, 1, { planningMode: 'legacy' }); f.store.cancelJob(f.project.id, cancelled.id);
  const paused = f.store.createJob(f.project.id, 1, { planningMode: 'legacy' }); f.store.pauseJob(f.project.id, paused.id, 'PRIVATE_FREEFORM_REASON');
  const snapshot = f.store.captureReadingSnapshot(f.project.id, options());
  assert.deepEqual(snapshot.inventory.jobs.map(job => job.status).sort(), ['cancelled', 'completed', 'paused']);
  assert.equal(snapshot.jobs.length, 1, 'Only the selected chapter jobs have full private ledgers.');
  assert.equal(JSON.stringify(snapshot).includes('PRIVATE_FREEFORM_REASON'), false);
});
