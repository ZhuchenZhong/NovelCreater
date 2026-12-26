import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { DatabaseSync } from 'node:sqlite';
import { TemporalPersistence } from '../dist/temporal/persistence.js';
import { digest } from '../dist/canon/search.js';
import { hashText } from '../dist/core/domain.js';
import { prepareFixtureActors, saveFixturePlan } from './helpers/actor-preparation.mjs';

const root = resolve('.test-runs');
function fixture(t) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'temporal-review-'));
  const store = new NovelStore(join(dir, 'novel.sqlite'));
  t.after(() => { store.close(); const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  const project = store.createProject({ title: '不可变项目契约', brief: '写一部以人物抉择为中心的原创小说。', genres: ['悬疑'] });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  const frame = { worldId: 'main', axisId: 'day', coordinateSystem: '虚构世界的日序' };
  saveFixturePlan(store, lease, { expectedRevision: null, baseCanonRevision: 0, links: [], nodes: [
    { id: 'book', kind: 'book', parentId: null, order: 0, title: '全书', intent: '保持人物动机' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '第一卷', intent: '调查事件' },
    { id: 'chapter', kind: 'chapter', parentId: 'volume', order: 0, title: '第一章', intent: '调查钥匙', chapter: 1, targetCharacters: 1000 },
    { id: 'scene', kind: 'scene', parentId: 'chapter', order: 0, title: '调查', intent: '发现线索', storyTime: 1,
      timeFrame: frame, actors: [{ id: '阿弥', desire: '找到钥匙' }], viewpoint: '阿弥', intendedChange: '提出疑问', requiredMemoryIds: [], requiredAssertions: [] },
  ] });
  const context = store.compileChapterContext(lease, { budget: { maxUnits: 10000, reservedUnits: 1000 } }); assert.equal(context.ready, true);
  return { store, project, context };
}

test('temporal backup recompilation rejects a forged scene contract even when all derived hashes are updated', t => {
  const { store, project } = fixture(t), archive = JSON.parse(store.exportProjectBackup(project.id));
  store.inspectProjectBackup(JSON.stringify(archive));
  const row = archive.rows.narrative_contexts[0], context = JSON.parse(row.payload), packageBody = JSON.parse(context.text);
  const scene = packageBody.scenes[0], before = scene.contract;
  scene.contract = [...before].map(c => c === '\n' ? c : '伪').join(''); assert.notEqual(scene.contract, before);
  const sceneText = JSON.stringify(scene); context.manifest.sceneManifests[0].textHash = hashText(sceneText);
  context.manifest.sceneManifests[0].budget.usedUnits = [...sceneText].length;
  context.text = JSON.stringify(packageBody); context.manifest.textHash = hashText(context.text); context.manifest.budget.usedUnits = [...context.text].length;
  row.payload = JSON.stringify(context); const { hash: previousHash, ...content } = archive; archive.hash = digest(content);
  const fingerprint = store.getRestoration(project.id).fingerprint;
  assert.throws(() => store.inspectProjectBackup(JSON.stringify(archive)), error => error.code === 'INVALID_BACKUP');
  assert.equal(store.getRestoration(project.id).fingerprint, fingerprint);
});

test('real revision jobs retain same-version interpretations on cancelled and private branches without cross-branch sources', t => {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'temporal-branches-')), path = join(dir, 'source.sqlite');
  const store = new NovelStore(path), db = new DatabaseSync(path, { readOnly: true }), temporal = new TemporalPersistence(db), targetStore = new NovelStore(join(dir, 'target.sqlite'));
  t.after(() => { db.close(); store.close(); targetStore.close(); const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  const p = store.createProject({ title: '分叉中的钥匙', genres: ['悬疑'], brief: '验证编辑分支不是世界时间轴。' });
  let job = store.createJob(p.id, 3, { planningMode: 'legacy' }), lease = store.claimJob(p.id, job.id);
  const frame = { worldId: 'main', axisId: 'day', coordinateSystem: '虚构交接日序' };
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '全书', intent: '保管钥匙' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '第一卷', intent: '保管钥匙' }];
  for (let chapter = 1; chapter <= 3; chapter++) nodes.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, title: `第${chapter}章`, intent: '保管钥匙', chapter, targetCharacters: 1000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '铜钥匙', intent: '核对铜钥匙', storyTime: 1,
      timeFrame: frame, actors: [{ id: '阿弥', desire: '保管钥匙' }], viewpoint: '阿弥', intendedChange: '保管钥匙', requiredMemoryIds: [], requiredAssertions: [] });
  saveFixturePlan(store, lease, { expectedRevision: null, baseCanonRevision: 0, nodes, links: [] });
  const source = c => ({ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text });
  const target = item => ({ assertionId: item.assertionId, interpretationVersion: item.interpretationVersion, interpretationHash: item.interpretationHash });
  const content = (c, value) => ({ entry: { id: 'key', layer: 'fact', subject: '铜钥匙', value, evidence: [source(c)] }, nature: 'state',
    time: { kind: 'ongoing', frame, from: 1, through: 4, expression: c.text, evidence: [source(c)] } });
  const draft = text => {
    const run = store.getRunSnapshot(p.id, job.id); let contextId;
    if (run.job.kind === 'revision') {
      const current = store.getRunPlan(p.id, job.id), revised = structuredClone(current.nodes), chapter = run.job.startChapter + run.job.completedChapters;
      revised.find(node => node.id === `scene-${chapter}`).intent = '按本分支的来源重新解释铜钥匙';
      prepareFixtureActors(store, lease, { nodes: revised, links: current.links, expectedRevision: current.revision, baseCanonRevision: run.canon.revision });
    } else prepareFixtureActors(store, lease);
    const context = store.compileChapterContext(lease, { budget: { maxUnits: 10000, reservedUnits: 1000 } }); assert.equal(context.ready, true); contextId = context.id;
    return store.saveCandidate(lease, { text, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash, ...(contextId ? { contextId } : {}) });
  };
  const accept = (c, operations) => {
    for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: p.id, candidateId: c.id, kind, status: 'pass', textHash: c.textHash,
      baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, issues: [], summary: '确定性分支夹具。', ...(kind === 'state' ? { proposedDelta: { version: 2, operations } } : {}) });
    return store.commitCandidate(lease, { candidateId: c.id, operationId: c.id }).chapter.canonRevision;
  };
  const first = draft('第一日至第四日阿弥一直保管铜钥匙。'); accept(first, [{ op: 'assert', key: 'key', activate: true, content: content(first, '阿弥保管'), evidence: [source(first)] }]);
  const original = temporal.load(p.id, 1).assertions[0], second = draft('正式解释：第一日至第四日阿弥为公会代管铜钥匙。');
  accept(second, [{ op: 'amend', target: target(original), content: content(second, '正式解释'), reason: '明确代管关系', evidence: [source(second)] }]);
  accept(draft('第三章继续核对钥匙，未改变已有声明。'), []);
  const official = temporal.load(p.id, 3), officialCanon = store.getCanon(p.id);
  const begin = label => { job = store.createRevisionJob(p.id, { chapter: 2, expectedCandidateId: second.id, instruction: label, replacementText: label }); lease = store.claimJob(p.id, job.id); };
  begin('第一分支：阿弥替个人代管。'); const branchA = draft('第一分支解释：第一日至第四日阿弥替个人代管铜钥匙。');
  const revA = accept(branchA, [{ op: 'amend', target: target(original), content: content(branchA, '第一分支解释'), reason: '第一分支更正', evidence: [source(branchA)] }]);
  assert.equal(store.getJob(p.id, job.id).revision.status, 'staging');
  store.cancelJob(p.id, job.id);
  begin('第二分支：阿弥自行保管。'); const branchB = draft('第二分支解释：第一日至第四日阿弥自行保管铜钥匙。');
  const crossBranch = { version: 2, operations: [{ op: 'amend', target: target(original), content: content(branchB, '来源越界'), reason: '借用了被取消分支', evidence: [source(branchB), source(branchA)] }] };
  assert.throws(() => store.validateStateProposal(lease, branchB.id, crossBranch), error => error.code === 'INVALID_EVIDENCE');
  const revB = accept(branchB, [{ op: 'amend', target: target(original), content: content(branchB, '第二分支解释'), reason: '第二分支更正', evidence: [source(branchB)] }]);
  assert.notEqual(revA, revB); assert.deepEqual(store.getCanon(p.id), officialCanon); assert.deepEqual(temporal.load(p.id, 3), official);
  const a = temporal.load(p.id, revA).assertions[0], b = temporal.load(p.id, revB).assertions[0];
  assert.equal(a.assertionId, b.assertionId); assert.equal(a.interpretationVersion, 2); assert.equal(b.interpretationVersion, 2); assert.notEqual(a.interpretationHash, b.interpretationHash);
  assert.equal(a.content.entry.value, '第一分支解释'); assert.equal(b.content.entry.value, '第二分支解释');
  targetStore.restoreProjectBackup(store.exportProjectBackup(p.id), { mode: 'import' });
  const restoredDb = new DatabaseSync(targetStore.databasePath, { readOnly: true });
  try { const restored = new TemporalPersistence(restoredDb); assert.deepEqual(restored.load(p.id, revA), temporal.load(p.id, revA)); assert.deepEqual(restored.load(p.id, revB), temporal.load(p.id, revB)); assert.deepEqual(restored.load(p.id, 3), official); }
  finally { restoredDb.close(); }
});
