import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fork } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { TemporalPersistence } from '../dist/temporal/persistence.js';
import { deriveNetworkSupport } from '../dist/network/domain.js';
import { prepareFixtureActors, saveFixturePlan } from './helpers/actor-preparation.mjs';

const root = resolve('.test-runs');
const span = c => ({ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text });
const target = r => ({ id: r.id, version: r.version, hash: r.hash });
const temporalTarget = r => ({ assertionId: r.assertionId, interpretationVersion: r.interpretationVersion, interpretationHash: r.interpretationHash });
const ref = r => ({ kind: 'existing', target: target(r) });
const newRef = key => ({ kind: 'new', key });
const empty = { upsert: [], remove: [] };
const entity = (name, entityType = 'person') => ({ kind: 'entity', entityType, name, aliases: [], description: '确定性开发夹具中的对象。', identity: 'established' });
const create = (c, key, content) => ({ op: 'create', key, content, evidence: [span(c)] });
const envelope = (operations, state = empty) => ({ version: 3, state, network: { operations } });
function fixture(t, count = 3, options = {}) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'network-store-'));
  const f = { dir, path: join(dir, 'novel.sqlite'), children: [] };
  f.open = () => f.store = new NovelStore(f.path, { now: () => 10000, ...options }); f.open();
  f.reader = new DatabaseSync(f.path, { readOnly: true });
  f.temporal = revision => new TemporalPersistence(f.reader).load(f.project.id, revision ?? f.store.getProject(f.project.id).canonRevision);
  f.network = revision => f.store.getStoryNetwork(f.project.id, revision);
  f.project = f.store.createProject({ title: '两位林舟', brief: '同名异人及钥匙交接的领域验证，不是模型创作测试。', genres: ['悬疑'] });
  f.job = f.store.createJob(f.project.id, count, { inceptionMode: 'legacy' }); f.lease = f.store.claimJob(f.project.id, f.job.id);
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '两位林舟', intent: '核对身份与交接' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '渡口', intent: '核对身份与交接' }];
  for (let i = 1; i <= count; i++) nodes.push(
    { id: `chapter-${i}`, kind: 'chapter', parentId: 'volume', order: i, chapter: i, title: `第${i}章`, intent: '核对交接', targetCharacters: 1000 },
    { id: `scene-${i}`, kind: 'scene', parentId: `chapter-${i}`, order: 0, title: '交接', intent: '核对交接', storyTime: i,
      timeFrame: { worldId: 'harbor', axisId: 'handoffs', coordinateSystem: '渡口的交接顺序；只比较已声明的锚点。' },
      actors: [{ id: '临时计划人物', desire: '查明交接' }], viewpoint: '临时计划人物', intendedChange: '查明一次交接', requiredMemoryIds: [] });
  saveFixturePlan(f.store, f.lease, { nodes, links: [], expectedRevision: null, baseCanonRevision: 0 });
  t.after(async () => { for (const h of f.children) { if (h.child.exitCode === null && h.child.signalCode === null) h.child.kill('SIGKILL'); await h.exited; }
    f.reader.close(); f.store?.close(); const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  return f;
}
function draft(f, text) {
  const run = f.store.getRunSnapshot(f.project.id, f.job.id);
  if (run.job.kind === 'revision') {
    const plan = f.store.getRunPlan(f.project.id, f.job.id), nodes = structuredClone(plan.nodes), n = run.job.startChapter + run.job.completedChapters;
    nodes.find(x => x.id === `scene-${n}`).intent = '按修订要求重新核对身份与交接';
    prepareFixtureActors(f.store, f.lease, { nodes, links: plan.links, expectedRevision: plan.revision, baseCanonRevision: run.canon.revision });
  } else prepareFixtureActors(f.store, f.lease);
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } }); assert.equal(context.ready, true);
  return f.store.saveCandidate(f.lease, { text, contextId: context.id, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
}
function reports(f, c, delta) {
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: c.id, kind, status: 'pass',
    textHash: c.textHash, baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, issues: [], summary: '确定性领域夹具。', ...(kind === 'state' ? { proposedDelta: delta } : {}) });
}
const commit = (f, c) => f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: `accept:${c.id}` });
function accept(f, c, delta) { reports(f, c, delta); f.store.validateStateProposal(f.lease, c.id, delta); return commit(f, c); }
function begin(f, chapter = 2) {
  f.job = f.store.createRevisionJob(f.project.id, { chapter, expectedCandidateId: f.store.getAcceptedChapter(f.project.id, chapter).candidateId, instruction: '校正人物名称，保留独立身份。' });
  f.lease = f.store.claimJob(f.project.id, f.job.id);
}
function seed(f) {
  const c = draft(f, '木匠林舟把铜钥匙交给同名的信使林舟。信使却以为木匠还拿着钥匙。交接疑问由此开始。');
  const evidence = [span(c)], support = { kind: 'operation-result', index: 0 };
  const state = { version: 2, operations: [{ op: 'assert', key: 'belief', activate: false, evidence, content: {
    entry: { id: 'believed-holder', layer: 'belief', holder: '@network:messenger', subject: '铜钥匙', value: '木匠仍持有', evidence },
    nature: 'state', time: { kind: 'unknown', expression: '交接时', evidence },
  } }] };
  const delta = envelope([
    create(c, 'carpenter', entity('林舟')), create(c, 'messenger', entity('林舟')), create(c, 'key', entity('铜钥匙', 'item')),
    create(c, 'line', { kind: 'storyline', storylineType: 'mystery', name: '交接疑问', summary: '两人对钥匙位置的理解不同', participants: [newRef('carpenter'), newRef('messenger')] }),
    create(c, 'handoff', entity('渡口交接', 'event')),
    create(c, 'believes', { kind: 'relation', from: newRef('carpenter'), to: newRef('key'), predicate: '持有', support }),
    create(c, 'seed', { kind: 'progress', storyline: newRef('line'), events: [newRef('handoff')], activity: 'seed', summary: '交接问题出现', support }),
  ], state);
  accept(f, c, delta);
  const rows = f.network().records, by = kind => rows.find(x => x.content.kind === kind);
  return { c, delta, rows, relation: by('relation'), line: by('storyline'), actor: rows.find(x => x.id === f.temporal().assertions[0].content.entry.holder) };
}
const amend = (c, r, name) => envelope([{ op: 'amend', target: target(r), content: { ...r.content, name }, reason: '正文明确补充了称呼。', evidence: [span(c)] }]);

test('accepted network uses separate homonym identities and resolves belief holder while preserving raw v3 authority', t => {
  const f = fixture(t), s = seed(f), people = s.rows.filter(x => x.content.kind === 'entity' && x.content.entityType === 'person');
  assert.equal(people.length, 2); assert.equal(people[0].content.name, people[1].content.name); assert.notEqual(people[0].id, people[1].id);
  assert.ok(s.actor); assert.equal(deriveNetworkSupport(s.relation, f.temporal()).interpretation.content.entry.holder, s.actor.id);
  assert.deepEqual(f.store.getCanon(f.project.id).entries, [], 'non-active support does not inflate the flat active list');
  const bytes = f.reader.prepare('SELECT delta FROM chapter_versions WHERE candidate_id=?').get(s.c.id).delta;
  assert.deepEqual(JSON.parse(bytes), s.delta); assert.equal(JSON.parse(bytes).state.operations[0].content.entry.holder, '@network:messenger');
  assert.equal(commit(f, s.c).replayed, true); assert.equal(f.reader.prepare('SELECT count(*) AS n FROM network_changes').get().n, 7);
  f.store.close(); f.open(); assert.deepEqual(f.network().records, s.rows); assert.deepEqual(f.network(0), { records: [] });
  assert.equal(f.reader.prepare('SELECT delta FROM chapter_versions WHERE candidate_id=?').get(s.c.id).delta, bytes);
});

test('later alias correction preserves earlier prefix and rejects stale network CAS', t => {
  const f = fixture(t), s = seed(f), c = draft(f, '信使林舟解释，熟人一直称他为小舟。');
  const delta = amend(c, s.actor, '小舟'); delta.network.operations[0].content.aliases = ['林舟']; accept(f, c, delta);
  assert.deepEqual(f.network(1).records, s.rows); assert.equal(f.network().records.find(x => x.id === s.actor.id).version, 2);
  const stale = draft(f, '小舟再次说明自己的称呼。'), proposal = amend(stale, s.actor, '信使小舟'); reports(f, stale, proposal);
  assert.throws(() => f.store.validateStateProposal(f.lease, stale.id, proposal), e => e.code === 'NETWORK_CAS_CONFLICT');
  assert.throws(() => commit(f, stale), e => e.code === 'NETWORK_CAS_CONFLICT'); assert.equal(f.store.getProject(f.project.id).acceptedChapterCount, 2);
});

test('a corrected temporal assertion leaves the prior network relation explicitly stale, not retargeted', t => {
  const f = fixture(t), s = seed(f), a = f.temporal().assertions[0], c = draft(f, '信使当时其实不确定木匠是否还拿着钥匙。');
  const content = structuredClone(a.content); content.entry.value = '不确定木匠是否持有'; content.entry.evidence = [span(c)]; content.time.evidence = [span(c)];
  accept(f, c, { version: 2, operations: [{ op: 'amend', target: temporalTarget(a), content, reason: '原解释过强', evidence: [span(c)] }] });
  assert.equal(deriveNetworkSupport(f.network().records.find(x => x.id === s.relation.id), f.temporal()).status, 'stale');
  assert.equal(deriveNetworkSupport(f.network(1).records.find(x => x.id === s.relation.id), f.temporal(1)).status, 'current');
  assert.deepEqual(f.network().records, s.rows);
});

test('network operations require exact accessible source and current candidate evidence at acceptance', t => {
  const f = fixture(t), s = seed(f), c = draft(f, '小舟重新说明了姓名。');
  const oldOnly = amend(c, s.actor, '小舟'); oldOnly.network.operations[0].evidence = [span(s.c)]; reports(f, c, oldOnly);
  assert.throws(() => commit(f, c), e => e.code === 'QUALITY_BLOCKED');
  for (const bad of [{ ...span(c), quote: '伪'.repeat([...c.text].length) }, { ...span(c), revisionId: 'foreign-candidate' }]) {
    const delta = amend(c, s.actor, '小舟'); delta.network.operations[0].evidence = [bad];
    assert.throws(() => f.store.validateStateProposal(f.lease, c.id, delta));
  }
  assert.deepEqual(f.network().records, s.rows); assert.equal(f.store.getProject(f.project.id).acceptedChapterCount, 1);
});

test('network index rolls back with accepted prose, temporal state and operation receipt', t => {
  let fault = true; const f = fixture(t, 2, { onCommitStage: stage => { if (fault && stage === 'before-commit') throw new Error('injected'); } });
  const c = draft(f, '林舟来到渡口。'), delta = envelope([create(c, 'person', entity('林舟'))]); reports(f, c, delta);
  assert.throws(() => commit(f, c), /injected/); assert.deepEqual(f.network(), { records: [] });
  for (const table of ['accepted', 'network_changes', 'chapter_versions', 'receipts']) assert.equal(f.reader.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
  fault = false; commit(f, c); assert.equal(f.network().records.length, 1);
});

test('private network uses genuine ancestry; cancel preserves official state and publish switches the whole suffix', t => {
  const f = fixture(t), s = seed(f), two = draft(f, '信使林舟补充，旁人称自己为小舟。'); accept(f, two, amend(two, s.actor, '小舟'));
  const three = draft(f, '小舟离开渡口。'); accept(f, three, empty); const official = f.network(), chapters = f.store.listAccepted(f.project.id);
  begin(f); const revised = draft(f, '信使澄清，他一直叫林舟，没有小名。');
  const futureTarget = official.records.find(x => x.id === s.actor.id);
  assert.throws(() => f.store.validateStateProposal(f.lease, revised.id, amend(revised, futureTarget, '信使林舟')), e => e.code === 'NETWORK_CAS_CONFLICT');
  const futureSource = amend(revised, s.actor, '信使林舟'); futureSource.network.operations[0].evidence.push(span(two));
  assert.throws(() => f.store.validateStateProposal(f.lease, revised.id, futureSource));
  accept(f, revised, amend(revised, s.actor, '信使林舟'));
  const privateRevision = f.store.getRunSnapshot(f.project.id, f.job.id).canon.revision;
  assert.deepEqual(f.network(), official); assert.deepEqual(f.store.listAccepted(f.project.id), chapters);
  assert.equal(f.network(privateRevision).records.find(x => x.id === s.actor.id).content.name, '信使林舟');
  f.store.cancelJob(f.project.id, f.job.id); assert.deepEqual(f.network(), official);
  begin(f); const retry = draft(f, '信使再次澄清，他一直叫林舟。'); accept(f, retry, amend(retry, s.actor, '信使林舟'));
  const last = draft(f, '信使林舟离开渡口。'); accept(f, last, empty);
  assert.equal(f.store.getJob(f.project.id, f.job.id).revision.status, 'published');
  assert.equal(f.network().records.find(x => x.id === s.actor.id).candidateId, retry.id);
  assert.deepEqual(f.network(3), official); assert.deepEqual(f.network(1).records, s.rows);
  assert.equal(f.network().records.filter(x => x.id === s.actor.id).length, 1);
});

test('DB11 upgrade preserves exact accepted authority and leaves unannotated manuscripts empty', t => {
  const f = fixture(t, 1), c = draft(f, '林舟来到渡口，旧稿没有结构化对象。'); accept(f, c, empty);
  const tables = ['candidates', 'reports', 'snapshots', 'chapter_versions'], capture = db => tables.map(name => db.prepare(`SELECT * FROM ${name} ORDER BY rowid`).all());
  const before = capture(f.reader); f.store.close(); const edit = new DatabaseSync(f.path); edit.exec('DROP TABLE material_image_deliveries; ALTER TABLE material_reads DROP COLUMN request_anchor; DROP TABLE network_changes; PRAGMA user_version=11;'); edit.close();
  f.open(); assert.deepEqual(capture(f.reader), before); assert.deepEqual(f.network(), { records: [] });
  assert.equal(f.reader.prepare('PRAGMA user_version').get().user_version, 50);
});

async function killAt(f, c, barrier) {
  const child = fork(resolve('test/helpers/store-process.mjs'), ['commit', f.path, JSON.stringify({ projectId: f.project.id, jobId: f.job.id,
    candidateId: c.id, lease: f.lease, operationId: `accept:${c.id}`, now: 10000, barrier })], { execArgv: [], windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  const exited = new Promise(done => child.once('close', (code, signal) => done({ code, signal }))); f.children.push({ child, exited });
  let output = '', errors = '';
  child.stderr.on('data', chunk => errors += chunk);
  await new Promise((done, reject) => {
    const timer = setTimeout(() => reject(new Error(`No ${barrier}: ${errors}`)), 8000);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.stdout.on('data', chunk => { output += chunk; let n; while ((n = output.indexOf('\n')) >= 0) {
      const message = JSON.parse(output.slice(0, n)); output = output.slice(n + 1);
      if (message.type === 'ready') child.send({ type: 'go' });
      if (message.type === 'barrier') { clearTimeout(timer); done(); }
      if (message.type === 'result') { clearTimeout(timer); reject(new Error(JSON.stringify(message))); }
    } });
  });
  assert.equal(child.kill('SIGKILL'), true); await exited;
}
for (const barrier of ['before-commit', 'after-commit']) test(`real process kill ${barrier} preserves network and manuscript atomicity`, async t => {
  const f = fixture(t, 1), c = draft(f, '林舟来到渡口。'); reports(f, c, envelope([create(c, 'person', entity('林舟'))])); f.store.close(); f.store = null;
  await killAt(f, c, barrier); f.open();
  const committed = barrier === 'after-commit'; assert.equal(f.network().records.length, committed ? 1 : 0);
  assert.equal(f.store.listAccepted(f.project.id).length, committed ? 1 : 0); assert.equal(commit(f, c).replayed, committed);
  assert.equal(f.network().records[0].candidateId, c.id); assert.equal(f.reader.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
});
