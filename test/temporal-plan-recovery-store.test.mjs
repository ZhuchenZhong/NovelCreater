import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { digest } from '../dist/canon/search.js';
import { saveFixturePlan } from './helpers/actor-preparation.mjs';

const root = resolve('.test-runs'), budget = { maxUnits: 28000, reservedUnits: 4000 };
const frame = { worldId: 'harbor', axisId: 'handoffs', coordinateSystem: '第三、四日交接顺序锚点。' };
const code = expected => error => error?.code === expected;
const target = a => ({ assertionId: a.assertionId, interpretationVersion: a.interpretationVersion, interpretationHash: a.interpretationHash });
const span = c => ({ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text });
function fixture(t, { accepted = true, temporal = true, predecessor = false, extraScene = false } = {}) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'temporal-recovery-')), path = join(dir, 'source.sqlite');
  const f = { dir, path, store: new NovelStore(path), others: [] };
  f.db = new DatabaseSync(path, { readOnly: true });
  t.after(() => { f.db.close(); f.store.close(); for (const other of f.others) other.close();
    const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  f.project = f.store.createProject({ title: '时间规划恢复', brief: '确定性存储协议夹具，无应用模型推理。', genres: ['悬疑'] });
  f.job = f.store.createJob(f.project.id, 3, { inceptionMode: 'legacy' }); f.lease = f.store.claimJob(f.project.id, f.job.id, 300000);
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '雾港', intent: '追查钥匙' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '交接', intent: '核对交接' }];
  for (const chapter of [1, 2, 3]) nodes.push(
    { id: `ch${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: `第${chapter}章`, intent: '核对交接', targetCharacters: 1000 },
    { id: `s${chapter}`, kind: 'scene', parentId: `ch${chapter}`, order: 0, title: '钥匙', intent: '查明保管人', storyTime: predecessor && chapter === 2 ? 0 : chapter,
      actors: [{ id: '阿弥', desire: '保管钥匙' }], viewpoint: '阿弥', intendedChange: '核对锁孔', requiredMemoryIds: [] });
  if (extraScene) nodes.push({ ...structuredClone(nodes.find(n => n.id === 's2')), id: 's2b', order: 1, timeFrame: frame, storyTime: 4 });
  f.plan = saveFixturePlan(f.store, f.lease, { nodes, links: predecessor ? [{ from: 's2', to: 's1', relation: 'causes' }] : [], expectedRevision: null, baseCanonRevision: 0 });
  if (accepted) {
    f.firstContext = f.store.compileChapterContext(f.lease, { budget }); assert.equal(f.firstContext.ready, true);
    f.first = f.store.saveCandidate(f.lease, { text: '第三日阿弥接管铜钥匙，一直保管到第四日。', baseCanonRevision: 0, policyHash: f.project.policyHash, contextId: f.firstContext.id });
    const evidence = [span(f.first)];
    const delta = temporal ? { version: 2, operations: [{ op: 'assert', key: 'amy', activate: true, evidence, content: {
      entry: { id: 'key-holder', layer: 'fact', subject: '铜钥匙', value: '阿弥保管', evidence }, nature: 'state',
      time: { kind: 'ongoing', frame, from: 3, through: 4, expression: f.first.text, evidence },
    } }] } : { upsert: [], remove: [] };
    for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: f.first.id, kind, status: 'pass', issues: [],
      summary: '确定性协议报告，不代表真实模型审稿。', textHash: f.first.textHash, baseCanonRevision: 0, policyHash: f.project.policyHash, ...(kind === 'state' ? { proposedDelta: delta } : {}) });
    f.store.commitCandidate(f.lease, { candidateId: f.first.id, operationId: f.first.id });
  }
  return f;
}
function scope(f, operation = 'replan') {
  f.store.setPhase(f.lease, 'draft'); const run = f.store.getRunSnapshot(f.project.id, f.job.id), plan = f.store.getRunPlan(f.project.id, f.job.id);
  return f.store.beginCanonReadScope(f.lease, { operation, chapter: run.job.startChapter + run.job.completedChapters, canonRevision: run.canon.revision,
    policyHash: run.project.policyHash, planRevision: plan.revision, seed: [], inputHash: hashText('temporal-recovery-author') });
}
function proposal(f, read, { withTarget = true } = {}) {
  const plan = f.store.getRunPlan(f.project.id, f.job.id), run = f.store.getRunSnapshot(f.project.id, f.job.id), chapter = run.job.startChapter + run.job.completedChapters;
  const draft = { nodes: structuredClone(plan.nodes), links: structuredClone(plan.links), expectedRevision: plan.revision, baseCanonRevision: run.canon.revision };
  const assertion = withTarget ? f.store.readCanon(f.lease, read.id, { callId: 'history', view: 'history', point: { frame, at: 4 } }).history.items[0]?.interpretation : undefined;
  for (const scene of draft.nodes.filter(n => n.kind === 'scene' && n.parentId === `ch${chapter}` && !n.timeFrame)) {
    scene.timeFrame = frame; scene.storyTime = 4; scene.requiredMemoryIds = []; scene.requiredAssertions = assertion ? [target(assertion)] : [];
  }
  return draft;
}
function unchanged(f) {
  return { project: f.store.getProject(f.project.id), plan: f.store.getActivePlan(f.project.id), binding: f.store.getJobPlan(f.project.id, f.job.id),
    contexts: f.db.prepare('SELECT * FROM narrative_contexts ORDER BY rowid').all(), plans: f.db.prepare('SELECT * FROM narrative_plans ORDER BY rowid').all(),
    bindings: f.db.prepare('SELECT * FROM canon_plan_reads ORDER BY rowid').all(), events: f.store.getEvents(f.project.id, f.job.id) };
}
const save = (f, read, draft = proposal(f, read)) => f.store.saveTemporalChapterPlan(f.lease, draft, read.id);

test('time repair binds its author history scope, preserves the accepted prefix, and survives backup restore', t => {
  const f = fixture(t, { extraScene: true }), read = scope(f), draft = proposal(f, read), old = f.store.getPlan(f.project.id, 1);
  assert.deepEqual(f.store.getChapterPreparation(f.project.id, f.job.id, 2).missingTimeSceneIds, ['s2']);
  assert.throws(() => f.store.compileChapterContext(f.lease, { budget }), code('ACTOR_IDENTITY_REQUIRED'));
  const next = save(f, read, draft);
  assert.equal(next.revision, 2); assert.equal(f.store.countTemporalPlanRecoveryAttempts(f.project.id, f.job.id, 2), 1);
  assert.equal(f.store.getCanonReadManifest(f.project.id, read.id).scope.sealed, true);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM narrative_chapter_replans').get().n, 0);
  assert.deepEqual(f.store.getPlan(f.project.id, 1), old); assert.deepEqual(f.store.getNarrativeContext(f.project.id, f.firstContext.id), f.firstContext);
  assert.equal(f.store.getAcceptedChapter(f.project.id, 1).candidateId, f.first.id);
  assert.deepEqual(next.nodes.find(n => n.id === 's2b'), old.nodes.find(n => n.id === 's2b'));
  const compiled = f.store.compileChapterContext(f.lease, { budget }); assert.equal(compiled.ready, true); assert.match(compiled.text, /阿弥保管/);
  assert.equal(f.store.getEvents(f.project.id, f.job.id).filter(e => e.type === 'plan.temporal-recovered').length, 1);
  const archive = f.store.exportProjectBackup(f.project.id); f.store.inspectProjectBackup(archive);
  const restored = new NovelStore(join(f.dir, 'restored.sqlite')); f.others.push(restored); restored.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(restored.getPlan(f.project.id, 2), next); assert.deepEqual(restored.getNarrativeContext(f.project.id, compiled.id), compiled);
  assert.equal(restored.countTemporalPlanRecoveryAttempts(f.project.id, f.job.id, 2), 1);
});

test('only missing scene time/memory fields may change; every rejection leaves all plan writes and bindings untouched', t => {
  const f = fixture(t, { extraScene: true }), read = scope(f), good = proposal(f, read), before = unchanged(f);
  const mutations = [
    d => { d.nodes.find(n => n.id === 's2').title = '换标题'; },
    d => { d.nodes.find(n => n.id === 's2').intent = '换意图'; },
    d => { d.nodes.find(n => n.id === 's2').intendedChange = '换变化'; },
    d => { d.nodes.find(n => n.id === 's2').actors[0].desire = '换欲望'; },
    d => { d.nodes.find(n => n.id === 's2').viewpoint = null; },
    d => { d.nodes.find(n => n.id === 'ch2').targetCharacters = 2000; },
    d => { d.nodes.find(n => n.id === 's3').timeFrame = frame; },
    d => { d.nodes.find(n => n.id === 's1').storyTime = 0; },
    d => { d.nodes.find(n => n.id === 's2b').storyTime = 5; },
    d => { const scene = d.nodes.find(n => n.id === 's2'); delete scene.timeFrame; scene.requiredAssertions = []; },
    d => { d.nodes.reverse(); },
    d => { d.links.push({ from: 's1', to: 's2', relation: 'setup-payoff' }); },
  ];
  for (const [index, mutate] of mutations.entries()) {
    const bad = structuredClone(good); mutate(bad); assert.throws(() => save(f, read, bad), code(index === 9 ? 'TEMPORAL_FRAME_REQUIRED' : 'INVALID_TEMPORAL_CHAPTER_PLAN'));
    assert.deepEqual(unchanged(f), before); assert.equal(f.store.getCanonReadManifest(f.project.id, read.id).scope.sealed, false);
  }
  save(f, read, good);
});

test('recovery requires an explicit author replan scope and actually supplied assertion versions', t => {
  const f = fixture(t), read = scope(f), good = proposal(f, read), before = unchanged(f);
  assert.throws(() => f.store.saveTemporalChapterPlan(f.lease, good), code('CANON_BINDING'));
  const wrong = scope(f, 'plan'); proposal(f, wrong);
  assert.throws(() => save(f, wrong, good), code('CANON_BINDING'));
  const forged = structuredClone(good); forged.nodes.find(n => n.id === 's2').requiredAssertions[0].interpretationVersion++;
  assert.throws(() => save(f, read, forged), code('CANON_MEMORY_NOT_PROVIDED'));
  const foreign = structuredClone(good); foreign.nodes.find(n => n.id === 's2').requiredMemoryIds = ['not-read'];
  assert.throws(() => save(f, read, foreign), code('CANON_MEMORY_NOT_PROVIDED'));
  assert.deepEqual(unchanged(f), before);
  assert.equal(f.store.countTemporalPlanRecoveryAttempts(f.project.id, f.job.id, 2), 1, 'ordinary plan scopes do not spend recovery attempts');
  save(f, read, good);
});

test('lease, plan and canon CAS remain authoritative during recovery', t => {
  const f = fixture(t), read = scope(f), good = proposal(f, read), before = unchanged(f);
  assert.throws(() => save(f, read, { ...good, expectedRevision: 0 }), code('PLAN_CONFLICT'));
  assert.throws(() => save(f, read, { ...good, baseCanonRevision: 0 }), code('STALE_BASIS'));
  assert.deepEqual(unchanged(f), before);
  const oldLease = f.lease; f.store.pauseJob(f.project.id, f.job.id); f.store.resumeJob(f.project.id, f.job.id); f.lease = f.store.claimJob(f.project.id, f.job.id);
  assert.throws(() => f.store.saveTemporalChapterPlan(oldLease, good, read.id), code('LEASE_LOST'));
  assert.throws(() => save(f, read, good), code('CANON_SCOPE_OWNER'));
  const current = scope(f), draft = proposal(f, current);
  const active = f.store.getActivePlan(f.project.id);
  f.store.savePlan(f.lease, { nodes: active.nodes, links: active.links, expectedRevision: active.revision, baseCanonRevision: 1 });
  assert.throws(() => save(f, current, draft), code('CANON_SCOPE_CHANGED'));
  assert.equal(f.store.getActivePlan(f.project.id).revision, 2);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM canon_plan_reads').get().n, 1, 'only the original planning receipt remains');
});

test('unbound admission attempts persist across resume, restart and backup; a third attempt cannot save', t => {
  const f = fixture(t); scope(f);
  f.store.blockJob(f.lease, 'temporal-frame-required'); f.store.close(); f.store = new NovelStore(f.path);
  assert.equal(f.store.countTemporalPlanRecoveryAttempts(f.project.id, f.job.id, 2), 1);
  f.store.prepareJobResume(f.project.id, f.job.id); f.lease = f.store.claimJob(f.project.id, f.job.id); scope(f);
  assert.equal(f.store.countTemporalPlanRecoveryAttempts(f.project.id, f.job.id, 2), 2);
  const archive = f.store.exportProjectBackup(f.project.id), restored = new NovelStore(join(f.dir, 'attempts.sqlite')); f.others.push(restored);
  restored.restoreProjectBackup(archive, { mode: 'import' }); assert.equal(restored.countTemporalPlanRecoveryAttempts(f.project.id, f.job.id, 2), 2);
  const third = scope(f), draft = proposal(f, third), before = unchanged(f);
  assert.throws(() => save(f, third, draft), code('TEMPORAL_PLAN_RECOVERY_LIMIT')); assert.deepEqual(unchanged(f), before);
  assert.equal(f.store.countTemporalPlanRecoveryAttempts(f.project.id, f.job.id, 1), 0);
  assert.throws(() => f.store.countTemporalPlanRecoveryAttempts('foreign-project', f.job.id, 2), code('JOB_NOT_FOUND'));
  assert.throws(() => f.store.countTemporalPlanRecoveryAttempts(f.project.id, f.job.id, 0), code('INVALID_INPUT'));
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('a non-temporal prefix cannot acquire an invented time annotation, and revision jobs or candidates cannot invoke append recovery', t => {
  const legacy = fixture(t, { temporal: false }), legacyScope = scope(legacy), legacyDraft = proposal(legacy, legacyScope, { withTarget: false });
  assert.deepEqual(legacy.store.getChapterPreparation(legacy.project.id, legacy.job.id, 2).missingTimeSceneIds, []);
  assert.throws(() => save(legacy, legacyScope, legacyDraft), code('INVALID_TEMPORAL_CHAPTER_PLAN'));
  const revision = fixture(t); revision.store.cancelJob(revision.project.id, revision.job.id);
  revision.job = revision.store.createRevisionJob(revision.project.id, { chapter: 1, expectedCandidateId: revision.first.id, instruction: '核对第一章。' });
  revision.lease = revision.store.claimJob(revision.project.id, revision.job.id);
  const revisionScope = scope(revision), revisionDraft = proposal(revision, revisionScope, { withTarget: false });
  assert.throws(() => save(revision, revisionScope, revisionDraft), code('TEMPORAL_PLAN_RECOVERY_REQUIRED'));
  const pending = fixture(t, { accepted: false }), pendingScope = scope(pending), pendingDraft = proposal(pending, pendingScope, { withTarget: false });
  const context = pending.store.compileChapterContext(pending.lease, { budget });
  pending.store.saveCandidate(pending.lease, { text: '尚未接受的正文。', baseCanonRevision: 0, policyHash: pending.project.policyHash, contextId: context.id });
  assert.throws(() => save(pending, pendingScope, pendingDraft), code('CANON_SCOPE_CHANGED'));
});

test('a future scene read by an already accepted chapter cannot be silently repaired', t => {
  const f = fixture(t, { predecessor: true }), read = scope(f), draft = proposal(f, read), before = unchanged(f);
  assert.ok(f.firstContext.manifest.sceneManifests[0].planReads.some(item => item.id === 's2'));
  assert.throws(() => save(f, read, draft), code('TEMPORAL_PLAN_PREFIX_AFFECTED'));
  assert.deepEqual(unchanged(f), before); assert.equal(f.store.getCanonReadManifest(f.project.id, read.id).scope.sealed, false);
});

test('a rehashed backup cannot turn a temporal repair into an intent rewrite', t => {
  const f = fixture(t), read = scope(f); save(f, read);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), plan = archive.rows.narrative_plans.find(row => row.revision === 2), changed = JSON.parse(plan.payload);
  changed.nodes.find(node => node.id === 's2').intent = '伪造完全不同的创作意图'; plan.payload = JSON.stringify(changed);
  const { hash, ...body } = archive; archive.hash = digest(body);
  const before = unchanged(f), fingerprint = f.store.getRestoration(f.project.id).fingerprint;
  assert.throws(() => f.store.restoreProjectBackup(JSON.stringify(archive), { mode: 'replace', expectedProjectFingerprint: fingerprint }), code('INVALID_BACKUP'));
  assert.deepEqual(unchanged(f), before); assert.equal(f.store.getRestoration(f.project.id).fingerprint, fingerprint);
});
