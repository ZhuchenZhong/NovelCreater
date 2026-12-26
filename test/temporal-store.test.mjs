import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { TemporalPersistence } from '../dist/temporal/persistence.js';
import { temporalRelation } from '../dist/temporal/domain.js';
import { hashText } from '../dist/core/domain.js';
import { createLiteraryCanonAccess } from '../dist/agent/canon-tools.js';

const root = resolve('.test-runs');
const frame = { worldId: 'harbor', axisId: 'handoffs', coordinateSystem: '以已声明交接锚点为有序坐标；3为第三日交接，5为第五日交接，不隐含零点。' };
const span = c => ({ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text });
const target = a => ({ assertionId: a.assertionId, interpretationVersion: a.interpretationVersion, interpretationHash: a.interpretationHash });
async function setup(t, options) {
  await mkdir(root, { recursive: true }); const dir = await mkdtemp(join(root, 'temporal-store-')), path = join(dir, 'novel.sqlite');
  const f = { store: new NovelStore(path, options), path };
  f.reader = new DatabaseSync(path, { readOnly: true }); f.temporal = new TemporalPersistence(f.reader);
  f.project = f.store.createProject({ title: '回望雾港', genres: ['悬疑'], brief: '倒叙的保管与收信。' });
  f.job = f.store.createJob(f.project.id, 4, { planningMode: 'legacy' }); f.lease = f.store.claimJob(f.project.id, f.job.id);
  t.after(async () => { f.reader.close(); f.store.close(); assert.ok(resolve(dir).startsWith(root + sep)); await rm(dir, { recursive: true, force: true }); });
  return f;
}
function draft(f, text) {
  const run = f.store.getRunSnapshot(f.project.id, f.job.id);
  return f.store.saveCandidate(f.lease, { text, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
}
function reports(f, c, delta) {
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, {
    projectId: f.project.id, candidateId: c.id, kind, status: 'pass', textHash: c.textHash,
    baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, issues: [], summary: '手工领域夹具，无真实模型审稿。',
    ...(kind === 'state' ? { proposedDelta: delta } : {}),
  });
}
function assertion(c, key, value, time, activate = true, entryId = 'key-holder') {
  const evidence = [span(c)];
  return { op: 'assert', key, activate, evidence, content: {
    entry: { id: entryId, layer: 'fact', subject: '铜钥匙', value, evidence }, nature: 'state',
    time: { ...time, frame, expression: c.text, evidence },
  } };
}
function accept(f, c, operations) {
  const delta = { version: 2, operations }; reports(f, c, delta);
  f.store.validateStateProposal(f.lease, c.id, delta);
  return f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: c.id });
}
const state = (f, revision = f.store.getRunSnapshot(f.project.id, f.job.id).canon.revision) => f.temporal.load(f.project.id, revision);
function seed(f) {
  const first = draft(f, '第三日交接时，阿弥开始保管铜钥匙，并一直保管到第四日最后一次查看。');
  accept(f, first, [assertion(first, 'amy-holds', '阿弥保管', { kind: 'ongoing', from: 3, through: 4 })]);
  return { first, a: state(f).assertions[0] };
}
function readScope(f) {
  const run = f.store.getRunSnapshot(f.project.id, f.job.id);
  f.store.setPhase(f.lease, 'draft');
  return f.store.beginCanonReadScope(f.lease, { operation: 'plan', chapter: run.job.startChapter + run.job.completedChapters,
    canonRevision: run.canon.revision, policyHash: run.project.policyHash, seed: [], inputHash: hashText('temporal-author-fixture') });
}

test('accepted temporal changes preserve earlier scope and recover an overwritten state at a flashback coordinate', async t => {
  const f = await setup(t), { a } = seed(f), before = state(f, 1);
  const c = draft(f, '阿弥从第三日开始始终保管铜钥匙，直到第五日交接时交给辛午；辛午一直保管至第六日查看。');
  const result = accept(f, c, [
    { op: 'end', target: target(a), until: 5, reason: '有连续保管与第五日交接的明确来源', evidence: [span(c)] },
    assertion(c, 'xinwu-holds', '辛午保管', { kind: 'ongoing', from: 5, through: 6 }),
  ]);
  const current = state(f), old = current.assertions.find(x => x.assertionId === a.assertionId);
  assert.equal(old.interpretationVersion, 2); assert.equal(old.content.time.kind, 'interval');
  assert.deepEqual(current.assertions.filter(x => temporalRelation(x.content.time, { frame, at: 4 }) === 'match').map(x => x.content.entry.value), ['阿弥保管']);
  assert.deepEqual(current.assertions.filter(x => temporalRelation(x.content.time, { frame, at: 6 }) === 'match').map(x => x.content.entry.value), ['辛午保管']);
  assert.equal(temporalRelation(current.assertions.find(x => x.assertionId !== a.assertionId).content.time, { frame, at: 80 }), 'uncertain');
  assert.equal(f.store.getCanon(f.project.id).entries[0].value, '辛午保管');
  assert.deepEqual(state(f, 1), before);
  assert.equal(temporalRelation(before.assertions[0].content.time, { frame, at: 5 }), 'uncertain');
  const rowCount = f.reader.prepare('SELECT COUNT(*) AS n FROM temporal_interpretations').get().n;
  assert.equal(rowCount, 3); assert.equal(f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: c.id }).replayed, true);
  assert.equal(f.reader.prepare('SELECT COUNT(*) AS n FROM temporal_interpretations').get().n, rowCount);
  const bytes = f.reader.prepare('SELECT delta FROM chapter_versions WHERE candidate_id=?').get(c.id).delta;
  f.store.close(); f.store = new NovelStore(f.path);
  assert.deepEqual(state(f), current); assert.equal(f.reader.prepare('SELECT delta FROM chapter_versions WHERE candidate_id=?').get(c.id).delta, bytes);
  assert.equal(result.chapter.canonRevision, 2);
});

test('temporal interpretation and projection roll back with the manuscript and receipt', async t => {
  let fault = false;
  const f = await setup(t, { onCommitStage: stage => { if (fault && stage === 'before-commit') throw new Error('fault'); } });
  const { a } = seed(f), before = state(f), original = f.store.getCanon(f.project.id);
  const c = draft(f, '第五日交接时结束保管；之前一直由阿弥保管。');
  reports(f, c, { version: 2, operations: [{ op: 'end', target: target(a), until: 5, reason: '明确交接', evidence: [span(c)] }] });
  fault = true;
  assert.throws(() => f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: c.id }), /fault/);
  assert.deepEqual(state(f), before); assert.deepEqual(f.store.getCanon(f.project.id), original);
  assert.equal(f.reader.prepare('SELECT COUNT(*) AS n FROM receipts WHERE operation_id=?').get(c.id).n, 0);
  assert.equal(f.reader.prepare('SELECT COUNT(*) AS n FROM temporal_interpretations').get().n, 1);
  fault = false; f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: c.id });
  assert.equal(state(f).assertions[0].interpretationVersion, 2);
});

test('stale interpretation CAS is rejected at preflight and final commit without changing accepted history', async t => {
  const f = await setup(t), { a } = seed(f);
  const c = draft(f, '更正：阿弥持续保管至第四点五坐标。');
  const content = structuredClone(a.content); content.time.through = 4.5; content.time.evidence.push(span(c));
  accept(f, c, [{ op: 'amend', target: target(a), content, reason: '更正解释', evidence: [span(c)] }]);
  const before = state(f), stale = draft(f, '第五日交接时结束保管。');
  const delta = { version: 2, operations: [{ op: 'end', target: target(a), until: 5, reason: '仍用了旧版本', evidence: [span(stale)] }] };
  reports(f, stale, delta);
  assert.throws(() => f.store.validateStateProposal(f.lease, stale.id, delta));
  assert.throws(() => f.store.commitCandidate(f.lease, { candidateId: stale.id, operationId: stale.id }));
  assert.deepEqual(state(f), before); assert.equal(f.store.getProject(f.project.id).acceptedChapterCount, 2);
});

test('legacy active-list edits detach the projection without inventing an end or deleting temporal history', async t => {
  const f = await setup(t), { a } = seed(f), c = draft(f, '此处只移出活动清单，时间语义尚未解释。');
  reports(f, c, { upsert: [], remove: [{ id: 'key-holder', reason: '旧合同移除', evidence: [span(c)] }] });
  f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: c.id });
  const current = state(f); assert.deepEqual(current.assertions, [a]); assert.deepEqual(current.bindings, []);
  assert.deepEqual(f.store.getCanon(f.project.id).entries, []); assert.equal(current.assertions[0].content.time.kind, 'ongoing');
});

test('schema 10 migration preserves old authoritative bytes and creates no invented temporal annotations', async t => {
  const f = await setup(t), c = draft(f, '旧稿只有一条没有世界时间的状态。');
  reports(f, c, { upsert: [{ id: 'old', layer: 'fact', subject: '铜钥匙', value: '旧状态', evidence: [span(c)] }], remove: [] });
  f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: c.id });
  f.store.close();
  const db = new DatabaseSync(f.path);
  const capture = () => ['reports', 'candidates', 'snapshots', 'chapter_versions'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  const before = capture(); db.exec('DROP TABLE material_image_deliveries; ALTER TABLE material_reads DROP COLUMN request_anchor; DROP TABLE network_changes; DROP TABLE temporal_bindings; DROP TABLE temporal_interpretations; PRAGMA user_version=10;'); db.close();
  f.store = new NovelStore(f.path); assert.deepEqual(state(f), { assertions: [], bindings: [], axes: [] });
  const after = ['reports', 'candidates', 'snapshots', 'chapter_versions'].map(table => f.reader.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
  assert.deepEqual(after, before); assert.equal(f.reader.prepare('PRAGMA user_version').get().user_version, 50);
});

test('history domain tool returns overwritten statements with exact identities and auditable source windows', async t => {
  const f = await setup(t), { a } = seed(f), earlier = readScope(f);
  f.store.readCanon(f.lease, earlier.id, { callId: 'before', view: 'history', point: { frame, at: 5 } });
  const earlierManifest = f.store.getCanonReadManifest(f.project.id, earlier.id);
  assert.equal(earlierManifest.assertions[0].content.time.kind, 'ongoing');
  const c = draft(f, '阿弥一直保管到第五日交接；辛午接过后一直保管到第六日查看。');
  accept(f, c, [{ op: 'end', target: target(a), until: 5, reason: '连续保管与交接', evidence: [span(c)] },
    assertion(c, 'xinwu', '辛午保管', { kind: 'ongoing', from: 5, through: 6 })]);
  const scope = readScope(f), access = createLiteraryCanonAccess(f.store, f.lease);
  const result = await access.execute(scope.id, 'flashback', 'search_canon', { view: 'history', point: { frame, at: 4 }, entryIds: ['key-holder'] }, new AbortController().signal);
  const page = JSON.parse(result.text);
  assert.deepEqual(page.entries, []); assert.equal(page.history.items.length, 1);
  assert.equal(page.history.items[0].interpretation.content.entry.value, '阿弥保管');
  assert.equal(page.history.items[0].interpretation.interpretationVersion, 2); assert.equal(page.history.outsideCount, 1);
  const first = f.store.readCanon(f.lease, scope.id, { callId: 'page-one', view: 'history', limit: 1 });
  const second = f.store.readCanon(f.lease, scope.id, { callId: 'page-two', view: 'history', limit: 1, cursor: first.nextCursor });
  const ids = [first, second].flatMap(x => x.history.items.map(x => x.interpretation.assertionId));
  assert.equal(new Set(ids).size, 2); assert.equal(second.nextCursor, null);
  assert.throws(() => f.store.readCanon(f.lease, scope.id, { callId: 'cursor-mismatch', view: 'history', point: { frame, at: 7 }, cursor: first.nextCursor }));
  const manifest = access.provided(scope.id);
  assert.equal(manifest.assertions.length, 2); assert.deepEqual(manifest.entries, []);
  assert.ok(manifest.windows.some(x => x.revisionId === c.id && x.text === c.text));
  assert.equal(manifest.reads.find(x => x.query.callId === 'flashback').returnedAssertions, 1);
  assert.deepEqual(f.store.getCanonReadManifest(f.project.id, earlier.id), earlierManifest);
  assert.deepEqual(f.store.readCanon(f.lease, scope.id, { callId: 'page-one', view: 'history', limit: 1 }), first);
});

test('history queries keep unknown legacy and incomparable axes explicit and reject widening parameters', async t => {
  const f = await setup(t); seed(f);
  const c = draft(f, '另有一条尚未解释时间的记录。'); reports(f, c, { upsert: [{ id: 'legacy', layer: 'fact', subject: '纸条', value: '旧无时间条目', evidence: [span(c)] }], remove: [] });
  f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: c.id });
  const scope = readScope(f);
  const page = f.store.readCanon(f.lease, scope.id, { callId: 'other-world', view: 'history', point: { frame: { ...frame, worldId: 'another-world' }, at: 4 } });
  assert.equal(page.history.items[0].relation, 'incomparable'); assert.equal(page.history.unannotatedLegacyCount, 1); assert.equal(page.incomplete, true);
  assert.throws(() => f.store.readCanon(f.lease, scope.id, { callId: 'bad-axis', point: { frame, at: 4 } }));
  assert.throws(() => f.store.readCanon(f.lease, scope.id, { callId: 'foreign', view: 'history', projectId: 'other' }));
  assert.throws(() => f.store.readCanon(f.lease, scope.id, { callId: 'unfixed', view: 'history', canonRevision: 1 }));
});
