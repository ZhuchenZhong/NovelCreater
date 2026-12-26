import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { migrateNetworkRevisionSource, NETWORK_REVISION_SOURCE_COLUMN } from '../dist/network/revision-migration.js';
import { NETWORK_REVISION_LIMITS } from '../dist/network/revision-types.js';
import { TemporalPersistence } from '../dist/temporal/persistence.js';
import { prepareFixtureActors, saveFixturePlan } from './helpers/actor-preparation.mjs';

// Original consecutive chapter material. Real accepted Store transactions and
// browser contracts are exercised, not model extraction or literary judgement.
const root = resolve('.test-runs');
const frame = { worldId: 'clinic', axisId: 'bell', coordinateSystem: '正文明确落定的钟响；不是自然日零点。' };
const official = { kind: 'official' };
const empty = { upsert: [], remove: [] };
const target = r => ({ id: r.id, version: r.version, hash: r.hash });
const temporalTarget = r => ({ assertionId: r.assertionId, interpretationVersion: r.interpretationVersion, interpretationHash: r.interpretationHash });
const ref = r => ({ kind: 'existing', target: target(r) });
const newRef = key => ({ kind: 'new', key });
const entity = (name, entityType = 'person', extra = {}) => ({ kind: 'entity', entityType, name, aliases: [], description: '本测试中有独立出处的叙事对象。', identity: 'established', ...extra });
const envelope = (operations, state = empty) => ({ version: 3, state, network: { operations } });
function span(c, quote = c.text) {
  const index = c.text.indexOf(quote); assert.ok(index >= 0); const start = [...c.text.slice(0, index)].length;
  return { revisionId: c.id, start, end: start + [...quote].length, quote };
}
const create = (c, key, content, quote) => ({ op: 'create', key, content, evidence: [span(c, quote)] });
const amend = (c, record, content) => ({ op: 'amend', target: target(record), content, reason: '本章明确修正同一记录的解释。', evidence: [span(c)] });
const reject = fn => assert.throws(fn, e => e && typeof e.code === 'string', 'Invalid browser authority must be rejected with a domain error.');

function fixture(t) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'network-revision-store-'));
  const path = join(dir, 'novels.sqlite'), store = new NovelStore(path, { now: () => 10000 });
  const db = new DatabaseSync(path, { readOnly: true });
  t.after(() => { db.close(); store.close(); const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  return { store, db };
}
function project(f, count = 3, title = '两位沈澄与铜钥匙') {
  const p = f.store.createProject({ title, brief: '中文对象浏览与历史来源的确定性反例。', genres: ['悬疑'] });
  const job = f.store.createJob(p.id, count, { inceptionMode: 'legacy' }), lease = f.store.claimJob(p.id, job.id);
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title, intent: '检查身份与认知边界' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '诊所', intent: '核对钥匙交接' }];
  for (let n = 1; n <= count; n++) nodes.push(
    { id: `chapter-${n}`, kind: 'chapter', parentId: 'volume', order: n, chapter: n, title: `第${n}章`, intent: '核对交接', targetCharacters: 1000 },
    { id: `scene-${n}`, kind: 'scene', parentId: `chapter-${n}`, order: 0, title: '交接', intent: '核对交接', storyTime: n, timeFrame: frame,
      actors: [{ id: '叙事观察者', desire: '核对原文' }], viewpoint: '叙事观察者', intendedChange: '增加一项可核对的来源', requiredMemoryIds: [] });
  saveFixturePlan(f.store, lease, { nodes, links: [], expectedRevision: null, baseCanonRevision: 0 });
  return { ...f, p, job, lease };
}
function draft(f, text) {
  const run = f.store.getRunSnapshot(f.p.id, f.job.id);
  if (run.job.kind === 'revision') {
    const plan = f.store.getRunPlan(f.p.id, f.job.id), nodes = structuredClone(plan.nodes), chapter = run.job.startChapter + run.job.completedChapters;
    nodes.find(n => n.id === `scene-${chapter}`).intent = '按本次修订重新核对原文身份';
    prepareFixtureActors(f.store, f.lease, { nodes, links: plan.links, expectedRevision: plan.revision, baseCanonRevision: run.canon.revision });
  } else prepareFixtureActors(f.store, f.lease);
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } }); assert.equal(context.ready, true);
  return f.store.saveCandidate(f.lease, { text, contextId: context.id, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
}
function accept(f, candidate, delta = empty) {
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.p.id, candidateId: candidate.id, kind, status: 'pass', textHash: candidate.textHash,
    baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash, issues: [], summary: '仅用于浏览机制测试的手工报告。', ...(kind === 'state' ? { proposedDelta: delta } : {}) });
  return f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: candidate.id });
}
const browse = (f, query, scope = official, options = {}) => f.store.queryStoryNetwork(f.p.id, { scope, query, ...options });
const sources = (f, page, source, options = {}) => f.store.readStoryNetworkSource(f.p.id, {
  scope: { kind: page.scope.kind, ...(page.scope.jobId ? { jobId: page.scope.jobId } : {}), readingThroughChapter: page.scope.readingThroughChapter },
  scopeKey: page.scope.scopeKey, source, ...options,
});
const network = (f, revision) => f.store.getStoryNetwork(f.p.id, revision).records;
const temporal = (f, revision) => new TemporalPersistence(f.db).load(f.p.id, revision ?? f.store.getProject(f.p.id).canonRevision);
function seed(f) {
  const quote = '医生沈澄把带缺口的铜钥匙交给同名的邮差沈澄。';
  const c = draft(f, `𠮷砂在灯下签了名。${quote}第一响落定时，邮差仍保管着这把钥匙。邮差误以为柜中还留着备用钥匙。`);
  const evidence = [span(c, quote)], support = { kind: 'operation-result', index: 0 };
  const state = { version: 2, operations: [{ op: 'assert', key: 'custody', activate: false, evidence: [span(c)], content: {
    entry: { id: 'key-custody', layer: 'fact', subject: '带缺口的铜钥匙', value: '邮差保管钥匙。', evidence }, nature: 'state',
    time: { kind: 'ongoing', frame, from: 1, through: 1, expression: '仅第一响保管情况有明确依据。', evidence: [span(c, '第一响落定时，邮差仍保管着这把钥匙。')] },
  } }] };
  accept(f, c, envelope([
    create(c, 'doctor', entity('沈澄', 'person', { description: '诊所医生，与同名邮差是两个人。' }), quote),
    create(c, 'courier', entity('沈澄', 'person', { description: '邮差，与同名医生是两个人。' }), quote),
    create(c, 'key', entity('带缺口的铜钥匙', 'item'), quote), create(c, 'handover', entity('第一响交钥匙', 'event'), quote),
    create(c, 'line', { kind: 'storyline', storylineType: 'mystery', name: '钥匙去向', summary: '核对交接与保管。', participants: [newRef('doctor'), newRef('courier')] }, quote),
    create(c, 'relation', { kind: 'relation', from: newRef('courier'), to: newRef('key'), predicate: '保管', support }, quote),
    create(c, 'advance', { kind: 'progress', storyline: newRef('line'), events: [newRef('handover')], activity: 'advance', summary: '钥匙已交接。', change: '保管人从医生变成邮差。', support }, quote),
  ], state));
  const rows = network(f), find = predicate => { const value = rows.find(predicate); assert.ok(value); return value; };
  return { c, quote, rows, doctor: find(r => r.content.kind === 'entity' && r.content.description.startsWith('诊所医生')),
    courier: find(r => r.content.kind === 'entity' && r.content.description.startsWith('邮差')),
    key: find(r => r.content.kind === 'entity' && r.content.entityType === 'item'), line: find(r => r.content.kind === 'storyline'),
    relation: find(r => r.content.kind === 'relation'), assertion: temporal(f).assertions[0] };
}
function second(f, s) {
  const c = draft(f, '邮差沈澄说：“小舟是我的旧称。”第二响，他把带缺口的铜钥匙归还诊所。');
  accept(f, c, envelope([amend(c, s.courier, { ...s.courier.content, aliases: ['小舟'] })], { version: 2, operations: [
    { op: 'end', target: temporalTarget(s.assertion), until: 2, reason: '第二响明确归还，结束此前保管状态。', evidence: [span(c)] },
  ] }));
  return c;
}
function finish(f) { const c = draft(f, '第三响，诊所熄了灯。寻找寄信人的疑问仍未解决。'); accept(f, c); return c; }
function revision(f) {
  const job = f.store.createRevisionJob(f.p.id, { chapter: 2, expectedCandidateId: f.store.getAcceptedChapter(f.p.id, 2).candidateId,
    instruction: '核对邮差的旧称；撤销小舟这一认定，不改第一章的两个人。' });
  return { ...f, job, lease: f.store.claimJob(f.p.id, job.id) };
}
function revisedSecond(f, s, alias) {
  const c = draft(f, `邮差澄清：“${alias}才是我的旧称，小舟不是。”钥匙的归还日期尚未确定。`);
  accept(f, c, envelope([amend(c, s.courier, { ...s.courier.content, aliases: [alias] })])); return c;
}

const action = (f, selected, overrides = {}) => ({ requestId: 'network-action-1', scope: official,
  scopeKey: browse(f, { kind: 'entities' }).scope.scopeKey, target: target(selected), chapter: 2,
  expectedCandidateId: f.store.getAcceptedChapter(f.p.id, overrides.chapter ?? 2).candidateId, instruction: '核对这一段的交接过程。',
  connectionId: 'fixture-connection', budget: { maxRequests: 20, unknownUsagePolicy: 'stop' }, ...overrides });
const sourceOf = (f, job) => f.store.getNetworkRevisionSource(f.p.id, job.id);
const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object'
  ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)])) : value;
const seal = value => { const { hash: _old, ...body } = value; return JSON.stringify({ ...body, hash: hashNarrativeValue(body) }); };

test('network revision captures complete exact historical support without browser truncation or writer knowledge authority', t => {
  const f = project(fixture(t)), s = seed(f); second(f, s); finish(f);
  const input = action(f, s.relation), before = f.db.prepare('SELECT count(*) n FROM canon_reads').get().n;
  const result = f.store.createNetworkRevision(f.p.id, input); assert.equal(result.replayed, false);
  const source = sourceOf(f, result.job);
  assert.equal(source.version, 'network-revision-source-v1'); assert.deepEqual(source.reference.record, s.relation);
  assert.equal(source.reference.supportStatus, 'stale'); assert.deepEqual(source.reference.support, s.assertion);
  assert.equal(source.reference.support.content.time.kind, 'ongoing');
  assert.equal(source.reference.sources.length, s.relation.evidence.length + s.assertion.evidence.length
    + s.assertion.content.entry.evidence.length + s.assertion.content.time.evidence.length);
  for (const item of source.reference.sources) {
    assert.equal(item.textHash, s.c.textHash); assert.equal(item.quote, [...s.c.text].slice(item.start, item.end).join(''));
    assert.equal(Object.hasOwn(item, 'preview'), false);
  }
  const row = f.db.prepare('SELECT instruction,network_source_hash FROM revision_jobs WHERE job_id=?').get(result.job.id);
  assert.equal(row.instruction, input.instruction); assert.equal(row.network_source_hash, source.hash);
  assert.equal(f.db.prepare('SELECT count(*) n FROM canon_reads').get().n, before, 'Selection is not a model read receipt');
  const run = f.store.getRunSnapshot(f.p.id, result.job.id); assert.equal(run.canon.revision, 1);
  assert.equal(run.revision.instruction, input.instruction); assert.equal(JSON.stringify(run.revision).includes('network-revision-source-v1'), false);
  assert.equal(f.store.findNetworkRevision(f.p.id, input).job.id, result.job.id);
  assert.equal(f.store.createNetworkRevision(f.p.id, input).replayed, true);
  for (const changed of [{ instruction: input.instruction + '变更' }, { budget: { ...input.budget, maxRequests: 21 } },
    { connectionId: 'different' }, { target: target(s.key) }])
    assert.throws(() => f.store.createNetworkRevision(f.p.id, { ...input, ...changed }), { code: 'NETWORK_REVISION_REQUEST_CONFLICT' });
  f.store.cancelJob(f.p.id, result.job.id);
  const repeated = f.store.createNetworkRevision(f.p.id, input); assert.equal(repeated.job.id, result.job.id); assert.equal(repeated.job.status, 'cancelled');
  assert.deepEqual(sourceOf(f, repeated.job), source);
});

test('network revision requires current official full scope and exact target and rolls back rejected creation', t => {
  const f = project(fixture(t)), s = seed(f); second(f, s); finish(f);
  const current = network(f).find(r => r.id === s.courier.id), input = action(f, current);
  const before = f.db.prepare('SELECT * FROM jobs').all(), events = f.db.prepare('SELECT count(*) n FROM events').get().n;
  const earlier = browse(f, { kind: 'entities' }, { kind: 'official', readingThroughChapter: 1 });
  for (const altered of [
    { target: target(s.courier) }, { scopeKey: '0'.repeat(64) }, { expectedCandidateId: s.c.id },
    { scope: { kind: 'official', readingThroughChapter: 1 }, scopeKey: earlier.scope.scopeKey },
    { scope: { kind: 'revision', jobId: f.job.id } }, { target: { ...input.target, hash: 'a'.repeat(64) } },
    { reference: { record: current } }, { instruction: '字'.repeat(NETWORK_REVISION_LIMITS.instructionCodePoints + 1) },
  ]) reject(() => f.store.createNetworkRevision(f.p.id, { ...input, ...altered }));
  assert.deepEqual(f.db.prepare('SELECT * FROM jobs').all(), before); assert.equal(f.db.prepare('SELECT count(*) n FROM events').get().n, events);
  const created = f.store.createNetworkRevision(f.p.id, input);
  assert.deepEqual(sourceOf(f, created.job).reference.record, current);
});

test('network revision exact source survives suffix publication and restore while missing or forged anchors cannot downgrade', t => {
  const f = project(fixture(t)), s = seed(f); second(f, s); finish(f);
  const selected = network(f).find(r => r.id === s.courier.id), input = action(f, selected);
  const created = f.store.createNetworkRevision(f.p.id, input), source = sourceOf(f, created.job);
  const work = { ...f, job: created.job, lease: f.store.claimJob(f.p.id, created.job.id) };
  revisedSecond(work, s, '白鹭'); finish(work);
  assert.equal(f.store.getJob(f.p.id, work.job.id).status, 'completed');
  assert.notEqual(network(f).find(r => r.id === selected.id).hash, selected.hash);
  assert.deepEqual(sourceOf(f, work.job), source);
  const archive = JSON.parse(f.store.exportProjectBackup(f.p.id)); assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  const sourceRow = value => value.rows.events.find(row => row.type === 'network.revision-requested');
  for (const mutate of [
    value => { value.rows.events = value.rows.events.filter(row => row.type !== 'network.revision-requested'); },
    value => { const row = sourceRow(value), body = JSON.parse(row.data); body.reference.sources[0].quote = '伪造原文'; row.data = JSON.stringify(body); },
    value => { const row = sourceRow(value), parsed = JSON.parse(row.data), { hash: _old, ...body } = parsed;
      body.reference.sources[0].quote = '重算散列也不能制造真实引文';
      const changed = { ...body, hash: hashText(JSON.stringify(canonical(body))) }; row.data = JSON.stringify(changed);
      value.rows.revision_jobs.find(row => row.job_id === work.job.id).network_source_hash = changed.hash; },
    value => { value.rows.revision_jobs.find(row => row.job_id === work.job.id).network_source_hash = null; },
    value => { value.schema = 36; for (const row of value.rows.revision_jobs) delete row.network_source_hash; },
  ]) { const changed = structuredClone(archive); mutate(changed); reject(() => f.store.inspectProjectBackup(seal(changed))); }
  f.store.inspectProjectBackup(seal(archive));
  f.store.restoreProjectBackup(seal(archive), { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.p.id).fingerprint });
  assert.deepEqual(sourceOf(f, work.job), source);
  assert.ok(browse(f, { kind: 'entities' }).scope.restorationGeneration > source.scope.restorationGeneration);
  const replay = f.store.createNetworkRevision(f.p.id, input); assert.equal(replay.replayed, true); assert.equal(replay.job.status, 'completed');
  assert.equal(replay.job.id, work.job.id);
});

test('network revision refuses a legally stored oversized source instead of truncating its evidence', t => {
  const f = project(fixture(t), 1), c = draft(f, '𠮷'.repeat(16000));
  accept(f, c, envelope([create(c, 'large', entity('长原件'))]));
  const selected = network(f)[0], input = action(f, selected, { chapter: 1, expectedCandidateId: c.id });
  const before = f.db.prepare('SELECT count(*) n FROM jobs').get().n;
  assert.throws(() => f.store.createNetworkRevision(f.p.id, input), { code: 'NETWORK_REVISION_SOURCE_TOO_LARGE' });
  assert.equal(f.db.prepare('SELECT count(*) n FROM jobs').get().n, before);
  assert.equal(f.db.prepare("SELECT count(*) n FROM events WHERE type='network.revision-requested'").get().n, 0);
});

test('network revision nullable source migration preserves old rows, rowids and dependencies and is idempotent under the write lock', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE revision_jobs(job_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,target_chapter INTEGER NOT NULL,
    original_chapter_count INTEGER NOT NULL,expected_canon_revision INTEGER NOT NULL,expected_policy_hash TEXT NOT NULL,
    expected_plan_revision INTEGER,working_canon_revision INTEGER NOT NULL,instruction TEXT NOT NULL,replacement_text TEXT,
    status TEXT NOT NULL CHECK(status IN ('staging','published','discarded'))) STRICT;
    CREATE TABLE audit(value TEXT) STRICT;
    CREATE TRIGGER revision_audit AFTER INSERT ON revision_jobs BEGIN INSERT INTO audit VALUES(NEW.instruction); END;
    CREATE VIEW old_revisions AS SELECT job_id,instruction FROM revision_jobs;
    INSERT INTO revision_jobs(rowid,job_id,project_id,target_chapter,original_chapter_count,expected_canon_revision,expected_policy_hash,
      expected_plan_revision,working_canon_revision,instruction,replacement_text,status) VALUES(77,'old','p',1,1,1,'hash',NULL,0,' 旧要求\n𠮷 ',NULL,'staging');`);
  const old = db.prepare('SELECT rowid,* FROM revision_jobs').all();
  const dependents = db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE type IN ('view','trigger','index') ORDER BY name").all();
  let locked = false;
  const raced = new Proxy(db, { get(targetDb, property) {
    if (property === 'exec') return sql => {
      if (sql === 'BEGIN IMMEDIATE' && !locked) { locked = true; assert.equal(migrateNetworkRevisionSource(db), true); }
      return db.exec(sql);
    };
    const value = Reflect.get(targetDb, property, targetDb); return typeof value === 'function' ? value.bind(targetDb) : value;
  } });
  assert.equal(migrateNetworkRevisionSource(raced), false);
  assert.deepEqual(db.prepare('SELECT rowid,* FROM revision_jobs').all().map(row => ({ ...row })), old.map(row => ({ ...row, network_source_hash: null })));
  assert.deepEqual(db.prepare("SELECT type,name,sql FROM sqlite_schema WHERE type IN ('view','trigger','index') ORDER BY name").all(), dependents);
  assert.equal(db.prepare('SELECT count(*) n FROM audit').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM old_revisions').get().n, 1);
  assert.equal(migrateNetworkRevisionSource(db), false);
  assert.throws(() => db.prepare('UPDATE revision_jobs SET network_source_hash=?').run('bad'));
  db.exec('BEGIN'); assert.throws(() => migrateNetworkRevisionSource(db), { code: 'NETWORK_REVISION_MIGRATION_FAILED' }); db.exec('ROLLBACK');
  assert.ok(db.prepare("SELECT sql FROM sqlite_schema WHERE name='revision_jobs'").get().sql.includes(NETWORK_REVISION_SOURCE_COLUMN));
});
