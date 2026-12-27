import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { creationContext, loadCreationState, withCreationReplay } from '../dist/creation/persistence.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { saveFixturePlan } from './helpers/actor-preparation.mjs';
const root = resolve('.test-runs'), code = expected => error => error.code === expected;
function fixture(t, options) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'creation-store-')), stores = [];
  const f = { dir, now: 10000 };
  f.open = name => { const store = new NovelStore(join(dir, name), { now: () => f.now }); stores.push(store); return store; };
  f.store = f.open('source.sqlite'); f.project = f.store.createProject({ title: '开书闭环', genres: ['关系', '悬疑'], brief: 'BRIEF_SECRET_最终身份不是给场景作者的即时事实。允许安静章节。' });
  f.job = f.store.createJob(f.project.id, 1, options); f.lease = f.store.claimJob(f.project.id, f.job.id, 300000);
  f.state = () => f.store.getJobCreation(f.project.id, f.job.id).state;
  f.submit = (status = 'ready') => {
    let state = f.state(); state = f.store.beginCreationAttempt(f.lease, { revision: state.revision, hash: state.hash }).state;
    return f.store.submitCreation(f.lease, { revision: state.revision, hash: state.hash }, creationSubmission(creationContext(state, f.store.getProject(f.project.id)), status));
  };
  f.ready = () => { for (let i = 0; i < 4; i++) f.submit(); return f.store.getRunCreativeDesign(f.project.id, f.job.id); };
  f.nextJob = options => { f.store.cancelJob(f.project.id, f.job.id); f.job = f.store.createJob(f.project.id, 1, options); f.lease = f.store.claimJob(f.project.id, f.job.id, 300000); };
  t.after(() => { for (const store of stores) store.close(); const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  return f;
}
const draft = () => ({ baseCanonRevision: 0, expectedRevision: null, links: [], nodes: [
  { id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '辨认误会' },
  { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '末班船', intent: '听完一句话' },
  { id: 'chapter', kind: 'chapter', parentId: 'volume', order: 0, title: '等待', intent: '决定等一会', chapter: 1, targetCharacters: 1000 },
  { id: 'scene', kind: 'scene', parentId: 'chapter', order: 0, title: '门口', intent: '放下钥匙', storyTime: 0, actors: [], viewpoint: null, intendedChange: '愿意停留', requiredMemoryIds: [] },
] });
function candidate(f, context) { return f.store.saveCandidate(f.lease, { text: '她把钥匙放下，等对方说完。', baseCanonRevision: 0, policyHash: f.project.policyHash, ...(context ? { contextId: context.id } : {}) }); }
function accept(f, c) {
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: c.id, kind, status: 'pass', issues: [], summary: '确定性机制报告，未调用模型或评定文学质量。',
    textHash: c.textHash, baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  return f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: c.id });
}

test('repeated design reads isolate caller edits and revalidate changed history at the same revision', t => {
  const f = fixture(t); f.ready();
  const db = new DatabaseSync(f.store.databasePath);
  try {
    db.exec('BEGIN');
    withCreationReplay(db, () => {
      const original = loadCreationState(db, f.project);
      const copy = loadCreationState(db, f.project);
      copy.materials.length = 0;
      assert.equal(original.materials.length, 3);
      assert.deepEqual(loadCreationState(db, f.project), original);
      const row = db.prepare('SELECT payload FROM creation_versions WHERE project_id=? AND revision=?').get(f.project.id, original.revision);
      const changed = { ...JSON.parse(row.payload), previousHash: '0'.repeat(64) };
      db.prepare('UPDATE creation_versions SET payload=? WHERE project_id=? AND revision=?').run(JSON.stringify(changed), f.project.id, original.revision);
      assert.throws(() => loadCreationState(db, f.project), code('CREATION_CORRUPT'));
    });
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
  assert.equal(f.state().status, 'ready');
});

test('new empty required jobs are host-gated until review; approved plan/context pin only writer guidance', t => {
  const f = fixture(t); assert.equal(f.state().stage, 'direction');
  assert.throws(() => f.store.savePlan(f.lease, draft()), code('CREATION_REQUIRED'));
  assert.throws(() => candidate(f), code('CREATION_REQUIRED'));
  assert.throws(() => f.store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } }), code('CREATION_REQUIRED'));
  const design = f.ready(); assert.equal(design.ref.revision, 8); assert.equal(f.state().attempts.length, 4);
  assert.deepEqual(f.store.getCanon(f.project.id), { revision: 0, entries: [] });
  assert.deepEqual(f.store.getStoryNetwork(f.project.id), { records: [] });
  const plan = saveFixturePlan(f.store, f.lease, draft()); assert.deepEqual(plan.creationRef, design.ref);
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } });
  assert.equal(context.ready, true); assert.deepEqual(context.manifest.creationRef, design.ref);
  assert.match(context.text, /creation-writer-v1/); assert.doesNotMatch(context.text, /AUTHOR_SECRET_|FUTURE_ENDING_|BRIEF_SECRET_/);
  accept(f, candidate(f, context));
  const next = f.store.createJob(f.project.id, 1, { planningMode: 'legacy', inceptionMode: 'legacy' });
  assert.equal(next.planningMode, 'required'); assert.deepEqual(f.store.getJobCreation(f.project.id, next.id).design, design.ref);
  f.store.cancelJob(f.project.id, next.id);
  const formal = f.store.getAcceptedChapter(f.project.id, 1);
  const revision = f.store.createRevisionJob(f.project.id, { chapter: 1, expectedCandidateId: formal.candidateId, instruction: '仅改句子。' });
  assert.deepEqual(f.store.getJobCreation(f.project.id, revision.id).design, design.ref);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('stage admission and submission have separate CAS and current-lease ownership', t => {
  const f = fixture(t), initial = f.state(), expected = s => ({ revision: s.revision, hash: s.hash });
  assert.throws(() => f.store.submitCreation(f.lease, expected(initial), creationSubmission(creationContext(initial, f.project))), code('CREATION_ATTEMPT_REQUIRED'));
  const admitted = f.store.beginCreationAttempt(f.lease, expected(initial)).state;
  assert.throws(() => f.store.submitCreation(f.lease, expected(initial), creationSubmission(creationContext(admitted, f.project))), code('CREATION_CONFLICT'));
  const before = f.store.exportProjectBackup(f.project.id);
  assert.throws(() => f.store.submitCreation(f.lease, expected(admitted), { stage: 'review', content: {} }));
  assert.equal(f.state().revision, admitted.revision);
  f.store.pauseJob(f.project.id, f.job.id); f.store.resumeJob(f.project.id, f.job.id);
  const old = f.lease; f.lease = f.store.claimJob(f.project.id, f.job.id);
  assert.throws(() => f.store.submitCreation(old, expected(admitted), creationSubmission(creationContext(admitted, f.project))), code('LEASE_LOST'));
  assert.throws(() => f.store.submitCreation(f.lease, expected(admitted), creationSubmission(creationContext(admitted, f.project))), code('CREATION_ATTEMPT_REQUIRED'));
  f.submit(); assert.equal(f.state().stage, 'foundation'); assert.equal(f.state().attempts[0].count, 2);
  assert.ok(before.includes('backup-owner-removed'));
});

test('cancel/reopen retains material and stage attempts, including calls without any result', t => {
  const f = fixture(t), firstJob = f.job.id;
  f.submit(); const materialHash = f.state().materials[0].hash;
  for (let i = 0; i < 3; i++) {
    const s = f.state(); f.store.beginCreationAttempt(f.lease, { revision: s.revision, hash: s.hash });
    f.nextJob({ inceptionMode: 'legacy' });
  }
  const s = f.state(), blocked = f.store.beginCreationAttempt(f.lease, { revision: s.revision, hash: s.hash }).state;
  assert.equal(blocked.status, 'blocked'); assert.equal(blocked.blockReason, 'attempt-limit'); assert.equal(blocked.attempts.find(a => a.stage === 'foundation').count, 3);
  assert.equal(blocked.materials[0].hash, materialHash);
  assert.throws(() => f.store.savePlan(f.lease, draft()), code('CREATION_REQUIRED'));
  assert.equal(f.store.getJobCreation(f.project.id, firstJob).state.hash, blocked.hash);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('review failure restarts all material stages, preserves old versions and exhausts two revisions across jobs', t => {
  const f = fixture(t); let previous;
  for (let cycle = 1; cycle <= 3; cycle++) {
    for (let i = 0; i < 3; i++) f.submit();
    assert.equal(f.state().stage, 'review'); const old = f.state(); f.submit('revise');
    if (cycle < 3) { assert.equal(f.state().cycle, cycle + 1); assert.deepEqual(f.state().materials, []); assert.equal(f.state().stage, 'direction'); f.nextJob(); }
    else { assert.equal(f.state().status, 'blocked'); assert.equal(f.state().blockReason, 'revision-limit'); }
    previous = old;
  }
  const db = new DatabaseSync(join(f.dir, 'source.sqlite'), { readOnly: true });
  try { assert.equal(db.prepare('SELECT COUNT(*) AS n FROM creation_versions').get().n, 24); assert.equal(db.prepare("SELECT COUNT(*) AS n FROM creation_versions WHERE json_extract(payload,'$.submission.stage')='direction'").get().n, 3); }
  finally { db.close(); }
  assert.equal(previous.materials.length, 3); f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('unavailable review stays on the same material hashes and can retry only within persisted admissions', t => {
  const f = fixture(t); for (let i = 0; i < 3; i++) f.submit(); const hashes = f.state().materials.map(m => m.hash);
  f.submit('unavailable'); assert.equal(f.state().status, 'pending'); assert.equal(f.state().cycle, 1);
  f.nextJob(); f.submit(); assert.equal(f.state().status, 'ready'); assert.deepEqual(f.state().materials.map(m => m.hash), hashes);
  assert.equal(f.state().attempts.find(a => a.stage === 'review').count, 2);
});

test('trusted legacy compatibility preserves old mechanisms but cannot bypass an existing design', t => {
  const f = fixture(t, { inceptionMode: 'legacy' }); assert.deepEqual(f.store.getJobCreation(f.project.id, f.job.id), { mode: 'legacy' });
  f.store.savePlan(f.lease, draft()); assert.equal(f.store.getProjectCreation(f.project.id), null);
  f.nextJob(); assert.equal(f.state().stage, 'direction');
  f.nextJob({ inceptionMode: 'legacy', planningMode: 'legacy' }); assert.equal(f.store.getJobCreation(f.project.id, f.job.id).mode, 'required');
  assert.throws(() => candidate(f), code('CREATION_REQUIRED'));
});

test('creative input snapshots reject changed brief; independent quality policy changes do not rewrite design', t => {
  const f = fixture(t); f.submit(); const state = f.state();
  f.store.updatePolicy(f.project.id, { ...f.project.policy, maxRevisions: 3 }); assert.equal(f.state().hash, state.hash);
  const db = new DatabaseSync(join(f.dir, 'source.sqlite'));
  try { db.prepare('UPDATE projects SET brief=? WHERE id=?').run('已改变的创作需求。', f.project.id);
    assert.throws(() => f.state(), code('CREATION_INPUT_CHANGED'));
    db.prepare('UPDATE projects SET brief=? WHERE id=?').run(f.project.brief, f.project.id);
  } finally { db.close(); }
  assert.equal(f.state().hash, state.hash);
});

test('unfinished opening design rejects manuscript import before creating a stuck source job', t => {
  const f = fixture(t); f.store.cancelJob(f.project.id, f.job.id);
  const before = f.store.getRestoration(f.project.id), text = '第一章\n这是一份已有正文。';
  const input = { filename: 'chapter.txt', format: 'txt', encoding: 'utf-8', rawBase64: Buffer.from(text).toString('base64'),
    sections: [{ title: '第一章', start: 0, end: [...text].length }], expectedProjectFingerprint: before.fingerprint };
  assert.throws(() => f.store.createImportJob(f.project.id, input), code('CREATION_IN_PROGRESS'));
  assert.deepEqual(f.store.getRestoration(f.project.id), before); assert.equal(f.store.listManuscriptSources(f.project.id).length, 0); assert.equal(f.store.listJobs(f.project.id).length, 1);
});

test('a legacy draft failure with frozen context can cancel and continue by default without forced inception', async t => {
  const f = fixture(t, { inceptionMode: 'legacy' });
  saveFixturePlan(f.store, f.lease, draft());
  f.store.pauseJob(f.project.id, f.job.id); f.store.resumeJob(f.project.id, f.job.id);
  class FailedDraft extends FixtureProvider { async draft() { throw new Error('deterministic transport failure'); } }
  const options = { leaseMs: 10000, heartbeatMs: 100, providerTimeoutMs: 3000 };
  const failed = await new ChapterWorker(f.store, new FailedDraft()).run(f.project.id, f.job.id, options);
  assert.equal(failed.status, 'blocked'); assert.equal(failed.candidateId, null); assert.equal(f.store.listAccepted(f.project.id).length, 0);
  assert.ok(f.store.getEvents(f.project.id, f.job.id).some(e => e.type === 'context.compiled'));
  f.store.cancelJob(f.project.id, f.job.id); f.job = f.store.createJob(f.project.id, 1);
  assert.deepEqual(f.store.getJobCreation(f.project.id, f.job.id), { mode: 'legacy' });
  class ContinueLegacy extends FixtureProvider { async design() { assert.fail('Do not force a new design onto a previously started legacy book.'); } }
  const result = await new ChapterWorker(f.store, new ContinueLegacy()).run(f.project.id, f.job.id, options);
  assert.equal(result.status, 'completed'); assert.equal(f.store.getProjectCreation(f.project.id), null);
  assert.equal(f.store.listAccepted(f.project.id).length, 1); f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});
