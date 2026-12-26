import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { hashText } from '../dist/core/domain.js';
import { TEMPORAL_SCHEMA, TemporalPersistence } from '../dist/temporal/persistence.js';
import { interpretationHash } from '../dist/temporal/domain.js';

const code = expected => error => error?.code === expected;
const frame = { worldId: 'world', axisId: 'journey', coordinateSystem: 'explicit-event-anchors' };
const empty = { assertions: [], bindings: [], axes: [] };
function setup(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  // Independent SQLite component fixture with the production source-table names/columns.
  // It deliberately does not claim complete NovelStore acceptance or backup coverage.
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE projects (id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE candidates (id TEXT PRIMARY KEY,project_id TEXT NOT NULL,job_id TEXT NOT NULL,payload TEXT NOT NULL,UNIQUE(id,project_id)) STRICT;
    CREATE TABLE snapshots (project_id TEXT NOT NULL,revision INTEGER NOT NULL,entries TEXT NOT NULL,PRIMARY KEY(project_id,revision)) STRICT;
    CREATE TABLE chapter_versions (candidate_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,chapter INTEGER NOT NULL,canon_revision INTEGER NOT NULL,committed_at INTEGER NOT NULL,published INTEGER NOT NULL,delta TEXT,report_ids TEXT) STRICT;
    ${TEMPORAL_SCHEMA}`);
  for (const id of ['p', 'other']) {
    db.prepare('INSERT INTO projects VALUES (?)').run(id);
    db.prepare('INSERT INTO snapshots VALUES (?,0,?)').run(id, '[]');
  }
  const index = new TemporalPersistence(db);
  const transaction = fn => { db.exec('BEGIN'); try { const value = fn(); db.exec('COMMIT'); return value; } catch (error) { db.exec('ROLLBACK'); throw error; } };
  const version = (revision, parent, entries = [], { project = 'p', published = 1, chapter } = {}) => {
    const previous = db.prepare('SELECT chapter FROM chapter_versions WHERE project_id=? AND canon_revision=?').get(project, parent);
    const id = `${project}-candidate-${revision}`;
    const c = { id, projectId: project, jobId: `${project}-job`, chapter: chapter ?? (previous ? previous.chapter + 1 : 1), parentId: null,
      attempt: 0, text: '原文：钥匙在阿弥手中。', textHash: hashText('原文：钥匙在阿弥手中。'), baseCanonRevision: parent, policyHash: hashText('policy'), createdAt: 10000 };
    db.prepare('INSERT INTO candidates VALUES (?,?,?,?)').run(id, project, c.jobId, JSON.stringify(c));
    db.prepare('INSERT INTO snapshots VALUES (?,?,?)').run(project, revision, JSON.stringify(entries));
    db.prepare('INSERT INTO chapter_versions VALUES (?,?,?,?,?,?,?,?)').run(id, project, c.chapter, revision, 10000, published, JSON.stringify({ upsert: entries, remove: [] }), '[]');
    return c;
  };
  return { db, index, transaction, version };
}
const span = candidateId => ({ revisionId: candidateId, start: 0, end: 2, quote: '原文' });
const entry = (candidateId, value = '阿弥持有钥匙') => ({ id: 'key-holder', subject: '钥匙', layer: 'fact', value, evidence: [span(candidateId)] });
function interpretation(candidateId, value, { previous = null, assertionId = 'assert-key', time, about, operation = previous ? 'amend' : 'assert', status = 'asserted' } = {}) {
  const body = { assertionId, interpretationVersion: previous ? previous.interpretationVersion + 1 : 1, candidateId, operation, status,
    content: { entry: value, nature: 'state', time: time ?? { kind: 'interval', frame, from: 3, until: 5, expression: '第三至第五锚点', evidence: [span(candidateId)] }, ...(about ? { about } : {}) },
    evidence: [span(candidateId)], reason: previous ? '新的已接受证据' : null,
    previous: previous ? { assertionId: previous.assertionId, interpretationVersion: previous.interpretationVersion, interpretationHash: previous.interpretationHash } : null };
  return { ...body, interpretationHash: interpretationHash(body) };
}
const effect = (value, active = true) => ({ interpretations: [value], bindingChanges: active ? [{ entryId: value.content.entry.id, assertionId: value.assertionId }] : [], axes: [], projection: { upsert: active ? [value.content.entry] : [], remove: [] } });
function initial(f) {
  const e = entry('p-candidate-1'), value = interpretation('p-candidate-1', e);
  f.transaction(() => { f.version(1, 0, [e]); f.index.write('p', 1, effect(value)); }); return value;
}

test('C0 stays empty; scopes reject missing projects/revisions and malformed ancestry metadata', async t => {
  const f = setup(t); initial(f);
  assert.deepEqual(f.index.load('p', 0), empty);
  assert.deepEqual(f.index.load('other', 0), empty);
  assert.throws(() => f.index.load('missing', 0), code('CORRUPT_DATA'));
  assert.throws(() => f.index.load('other', 1), code('CORRUPT_DATA'));
  assert.throws(() => f.index.load('p', 99), code('CORRUPT_DATA'));
  assert.throws(() => f.index.load('p', -1), code('INVALID_TEMPORAL_SCOPE'));
  for (const change of [
    c => ({ ...c, baseCanonRevision: 1 }),
    c => ({ ...c, projectId: 'other' }),
    c => ({ ...c, chapter: 3 }),
    c => ({ ...c, id: 'another-candidate' }),
  ]) {
    const original = f.db.prepare('SELECT payload FROM candidates WHERE id=?').get('p-candidate-1').payload;
    f.db.prepare('UPDATE candidates SET payload=? WHERE id=?').run(JSON.stringify(change(JSON.parse(original))), 'p-candidate-1');
    assert.throws(() => f.index.load('p', 1), code('CORRUPT_DATA'));
    f.db.prepare('UPDATE candidates SET payload=? WHERE id=?').run(original, 'p-candidate-1');
  }
  f.transaction(() => f.version(3, 2));
  assert.throws(() => f.index.load('p', 3), code('CORRUPT_DATA'));
});

test('latest interpretation follows ancestry, with same assertion version independent on private forks', t => {
  const f = setup(t), first = initial(f), early = f.index.load('p', 1);
  const official = interpretation('p-candidate-2', entry('p-candidate-2', '阿弥第五日交出钥匙'), { previous: first });
  const branch = interpretation('p-candidate-4', entry('p-candidate-4', '阿弥第七日才交出钥匙'), { previous: first });
  f.transaction(() => { f.version(2, 1, [official.content.entry]); f.index.write('p', 2, effect(official)); });
  f.transaction(() => { f.version(3, 2, [official.content.entry]); f.index.write('p', 3, { interpretations: [], bindingChanges: [], axes: [], projection: { upsert: [], remove: [] } }); });
  f.transaction(() => { f.version(4, 1, [branch.content.entry], { published: 0 }); f.index.write('p', 4, effect(branch)); });
  assert.equal(official.interpretationVersion, branch.interpretationVersion);
  assert.deepEqual(f.index.load('p', 1), early);
  assert.deepEqual(f.index.load('p', 3).assertions, [official]);
  assert.deepEqual(f.index.load('p', 4).assertions, [branch]);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM temporal_interpretations').get().n, 3);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM temporal_bindings').get().n, 3, 'No full-state row copies for unchanged revision 3');
});

test('index previous target must be the exact latest interpretation in the selected branch', t => {
  const f = setup(t), first = initial(f);
  const second = interpretation('p-candidate-2', entry('p-candidate-2'), { previous: first });
  f.transaction(() => { f.version(2, 1, [second.content.entry]); f.index.write('p', 2, effect(second)); });
  const stale = interpretation('p-candidate-3', entry('p-candidate-3'), { previous: first });
  f.transaction(() => { f.version(3, 2, [stale.content.entry]); f.index.write('p', 3, effect(stale)); });
  assert.throws(() => f.index.load('p', 3), code('CORRUPT_DATA'));
  const foreignBranch = interpretation('p-candidate-4', entry('p-candidate-4'), { previous: second });
  f.transaction(() => { f.version(4, 1, [foreignBranch.content.entry]); f.index.write('p', 4, effect(foreignBranch)); });
  assert.throws(() => f.index.load('p', 4), code('CORRUPT_DATA'));
  assert.deepEqual(f.index.load('p', 2).assertions, [second]);
});

test('old time/about frame definitions survive amendment and retraction without a frame table', t => {
  const f = setup(t), first = initial(f);
  const anotherFrame = { worldId: 'world', axisId: 'letter-clock', coordinateSystem: 'delivery-sequence' };
  const thirdFrame = { worldId: 'world', axisId: 'event-clock', coordinateSystem: 'event-sequence' };
  const second = interpretation('p-candidate-2', entry('p-candidate-2'), { previous: first,
    time: { kind: 'point', frame: anotherFrame, at: 7, expression: '第七锚点', evidence: [span('p-candidate-2')] },
    about: { kind: 'point', frame: thirdFrame, at: 3, expression: '第三锚点', evidence: [span('p-candidate-2')] } });
  f.transaction(() => { f.version(2, 1, [second.content.entry]); f.index.write('p', 2, effect(second)); });
  const third = interpretation('p-candidate-3', second.content.entry, { previous: second, time: second.content.time, about: second.content.about, operation: 'retract', status: 'retracted' });
  f.transaction(() => { f.version(3, 2, []); f.index.write('p', 3, { ...effect(third, false), bindingChanges: [{ entryId: 'key-holder', assertionId: null }] }); });
  const result = f.index.load('p', 3);
  assert.deepEqual(result.assertions, [third]); assert.deepEqual(result.bindings, []);
  assert.deepEqual(result.axes.map(axis => axis.axisId), ['event-clock', 'journey', 'letter-clock']);
  assert.deepEqual(f.index.load('p', 1).axes, [frame]);
});

test('legacy updates detach only actually active bindings and preserve historical assertions', t => {
  const f = setup(t), first = initial(f), replacement = entry('p-candidate-2', '无时间标注的新版活动值');
  f.transaction(() => { f.version(2, 1, [replacement]); f.index.legacy('p', 2, { upsert: [replacement], remove: [] }); });
  assert.deepEqual(f.index.load('p', 2).bindings, []);
  assert.deepEqual(f.index.load('p', 2).assertions, [first]);
  assert.equal(f.db.prepare('SELECT assertion_id FROM temporal_bindings WHERE canon_revision=2').get().assertion_id, null);
  f.transaction(() => { f.version(3, 2, []); f.index.legacy('p', 3, { upsert: [], remove: [{ id: 'key-holder', reason: '移出活动列表', evidence: [span('p-candidate-3')] }] }); });
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM temporal_bindings WHERE canon_revision=3').get().n, 0);
  f.transaction(() => { const old = entry('other-candidate-1'); f.version(1, 0, [old], { project: 'other' }); f.index.legacy('other', 1, { upsert: [old], remove: [] }); });
  assert.deepEqual(f.index.load('other', 1), empty);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM temporal_bindings WHERE project_id=?').get('other').n, 0, 'Old archives need no synthetic null rows');
});

test('bindings fail closed for missing/retracted assertions, foreign entries, and changed head values', t => {
  const f = setup(t); initial(f);
  for (const assertionId of ['absent', 'another-project-assertion']) {
    f.db.prepare('UPDATE temporal_bindings SET assertion_id=? WHERE project_id=?').run(assertionId, 'p');
    assert.throws(() => f.index.load('p', 1), code('CORRUPT_DATA'));
  }
  f.db.prepare('UPDATE temporal_bindings SET assertion_id=? WHERE project_id=?').run('assert-key', 'p');
  const original = f.db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=1').get('p').entries;
  f.db.prepare('UPDATE snapshots SET entries=? WHERE project_id=? AND revision=1').run(JSON.stringify([entry('p-candidate-1', '冒改的值')]), 'p');
  assert.throws(() => f.index.load('p', 1), code('CORRUPT_DATA'));
  f.db.prepare('UPDATE snapshots SET entries=? WHERE project_id=? AND revision=1').run(original, 'p');
  f.db.prepare('UPDATE temporal_bindings SET entry_id=? WHERE project_id=?').run('wrong-entry', 'p');
  assert.throws(() => f.index.load('p', 1), code('CORRUPT_DATA'));
});

test('payload hash, row identity, and historic coordinate definition changes are rejected', t => {
  const f = setup(t), first = initial(f);
  const original = f.db.prepare('SELECT payload FROM temporal_interpretations').get().payload;
  const tampered = JSON.parse(original); tampered.content.entry.value = '篡改';
  f.db.prepare('UPDATE temporal_interpretations SET payload=?').run(JSON.stringify(tampered));
  assert.throws(() => f.index.load('p', 1), code('CORRUPT_DATA'));
  f.db.prepare('UPDATE temporal_interpretations SET payload=?,interpretation_version=2').run(original);
  assert.throws(() => f.index.load('p', 1), code('CORRUPT_DATA'));
  f.db.prepare('UPDATE temporal_interpretations SET interpretation_version=1').run();
  const bad = interpretation('p-candidate-2', entry('p-candidate-2'), { previous: first,
    time: { kind: 'point', frame: { ...frame, coordinateSystem: 'redefined-axis' }, at: 3, expression: '重定义', evidence: [span('p-candidate-2')] } });
  f.transaction(() => { f.version(2, 1, [bad.content.entry]); f.index.write('p', 2, effect(bad)); });
  assert.throws(() => f.index.load('p', 2), code('CORRUPT_DATA'));
});

test('writes require the host transaction, do not mutate source tables, and roll back with it', t => {
  const f = setup(t);
  assert.throws(() => f.index.write('p', 1, { interpretations: [], bindingChanges: [], axes: [], projection: { upsert: [], remove: [] } }), code('TEMPORAL_TRANSACTION_REQUIRED'));
  const first = initial(f), sources = f.db.prepare('SELECT * FROM chapter_versions').all();
  assert.throws(() => f.transaction(() => f.index.write('p', 1, effect(first))), /UNIQUE constraint failed/u);
  assert.deepEqual(f.db.prepare('SELECT * FROM chapter_versions').all(), sources);
  assert.throws(() => f.transaction(() => {
    const next = interpretation('p-candidate-2', entry('p-candidate-2'), { previous: first });
    f.version(2, 1, [next.content.entry]); f.index.write('p', 2, effect(next)); throw new Error('rollback-all');
  }), /rollback-all/u);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM snapshots WHERE revision=2').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM temporal_interpretations WHERE canon_revision=2').get().n, 0);
  assert.deepEqual(f.index.load('p', 1).assertions, [first]);
});
