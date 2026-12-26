import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { hashText } from '../dist/core/domain.js';
import { NETWORK_SCHEMA, NetworkPersistence } from '../dist/network/persistence.js';
import { networkRecordHash } from '../dist/network/domain.js';

const code = expected => error => error?.code === expected;
function setup(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  // Component fixture preserves the production authority tables and columns.
  // Full report gates, publication and backups are exercised separately.
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE projects (id TEXT PRIMARY KEY) STRICT;
    CREATE TABLE candidates (id TEXT PRIMARY KEY,project_id TEXT NOT NULL,job_id TEXT NOT NULL,payload TEXT NOT NULL,UNIQUE(id,project_id)) STRICT;
    CREATE TABLE snapshots (project_id TEXT NOT NULL,revision INTEGER NOT NULL,entries TEXT NOT NULL,PRIMARY KEY(project_id,revision)) STRICT;
    CREATE TABLE chapter_versions (candidate_id TEXT PRIMARY KEY,project_id TEXT NOT NULL,chapter INTEGER NOT NULL,canon_revision INTEGER NOT NULL,committed_at INTEGER NOT NULL,published INTEGER NOT NULL,delta TEXT,report_ids TEXT) STRICT;
    ${NETWORK_SCHEMA}`);
  for (const id of ['p', 'other']) {
    db.prepare('INSERT INTO projects VALUES (?)').run(id);
    db.prepare('INSERT INTO snapshots VALUES (?,0,?)').run(id, '[]');
  }
  const index = new NetworkPersistence(db);
  const transaction = fn => { db.exec('BEGIN'); try { const value = fn(); db.exec('COMMIT'); return value; } catch (error) { db.exec('ROLLBACK'); throw error; } };
  const version = (revision, parent, { project = 'p', published = 1, chapter } = {}) => {
    const previous = db.prepare('SELECT chapter FROM chapter_versions WHERE project_id=? AND canon_revision=?').get(project, parent);
    const id = `${project}-candidate-${revision}`;
    const text = '原文：阿弥与辛午在渡口交接铜钥匙。';
    const c = { id, projectId: project, jobId: `${project}-job`, chapter: chapter ?? (previous ? previous.chapter + 1 : 1), parentId: null,
      attempt: 0, text, textHash: hashText(text), baseCanonRevision: parent, policyHash: hashText('policy'), createdAt: 10000 };
    db.prepare('INSERT INTO candidates VALUES (?,?,?,?)').run(id, project, c.jobId, JSON.stringify(c));
    db.prepare('INSERT INTO snapshots VALUES (?,?,?)').run(project, revision, '[]');
    db.prepare('INSERT INTO chapter_versions VALUES (?,?,?,?,?,?,?,?)').run(id, project, c.chapter, revision, 10000, published, JSON.stringify({ upsert: [], remove: [] }), '[]');
    return c;
  };
  return { db, index, transaction, version };
}
const span = candidateId => ({ revisionId: candidateId, start: 0, end: 2, quote: '原文' });
const empty = { records: [] };
const target = r => ({ id: r.id, version: r.version, hash: r.hash });
function record(candidateId, chapter, name, { previous = null, id = 'entity-amy', operation = previous ? 'amend' : 'create' } = {}) {
  const body = { id, version: previous ? previous.version + 1 : 1, candidateId, recordedChapter: chapter,
    operation, status: operation === 'retract' ? 'retracted' : 'active',
    content: { kind: 'entity', entityType: 'person', name, aliases: [], description: '正文中的交接人。', identity: 'established' },
    evidence: [span(candidateId)], reason: previous ? '当前正文更正显示名称。' : null, previous: previous ? target(previous) : null };
  return { ...body, hash: networkRecordHash(body) };
}
function initial(f) {
  const value = record('p-candidate-1', 1, '阿弥');
  f.transaction(() => { f.version(1, 0); f.index.write('p', 1, { records: [value] }); }); return value;
}

test('network scopes reject unknown projects/revisions and inconsistent ancestry while C0 is empty', t => {
  const f = setup(t); initial(f);
  assert.deepEqual(f.index.load('p', 0), empty); assert.deepEqual(f.index.load('other', 0), empty);
  for (const [project, revision] of [['missing', 0], ['other', 1], ['p', 99]]) assert.throws(() => f.index.load(project, revision), code('CORRUPT_DATA'));
  assert.throws(() => f.index.load('p', -1), code('INVALID_NETWORK_SCOPE'));
  for (const change of [c => ({ ...c, baseCanonRevision: 1 }), c => ({ ...c, projectId: 'other' }), c => ({ ...c, chapter: 3 }), c => ({ ...c, id: 'foreign' })]) {
    const original = f.db.prepare('SELECT payload FROM candidates WHERE id=?').get('p-candidate-1').payload;
    f.db.prepare('UPDATE candidates SET payload=? WHERE id=?').run(JSON.stringify(change(JSON.parse(original))), 'p-candidate-1');
    assert.throws(() => f.index.load('p', 1), code('CORRUPT_DATA'));
    f.db.prepare('UPDATE candidates SET payload=? WHERE id=?').run(original, 'p-candidate-1');
  }
  f.transaction(() => f.version(3, 2));
  assert.throws(() => f.index.load('p', 3), code('CORRUPT_DATA'));
});

test('same identity/version stays independent on official and private branches without copying unchanged records', t => {
  const f = setup(t), first = initial(f), early = f.index.load('p', 1);
  const official = record('p-candidate-2', 2, '阿弥·正式', { previous: first });
  const branch = record('p-candidate-4', 2, '阿弥·修订', { previous: first });
  f.transaction(() => { f.version(2, 1); f.index.write('p', 2, { records: [official] }); });
  f.transaction(() => { f.version(3, 2); f.index.write('p', 3, empty); });
  f.transaction(() => { f.version(4, 1, { published: 0 }); f.index.write('p', 4, { records: [branch] }); });
  assert.deepEqual(f.index.load('p', 1), early);
  assert.deepEqual(f.index.load('p', 3), { records: [official] });
  assert.deepEqual(f.index.load('p', 4), { records: [branch] });
  assert.equal(official.version, branch.version); assert.notEqual(official.hash, branch.hash);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM network_changes').get().n, 3);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM network_changes WHERE canon_revision=3').get().n, 0);
});

test('network previous targets must match the exact most recent record of this ancestry', t => {
  const f = setup(t), first = initial(f), second = record('p-candidate-2', 2, '新名称', { previous: first });
  f.transaction(() => { f.version(2, 1); f.index.write('p', 2, { records: [second] }); });
  const stale = record('p-candidate-3', 3, '跳过前一解释', { previous: first });
  f.transaction(() => { f.version(3, 2); f.index.write('p', 3, { records: [stale] }); });
  assert.throws(() => f.index.load('p', 3), code('CORRUPT_DATA'));
  const foreign = record('p-candidate-4', 2, '引用另一分支', { previous: second });
  f.transaction(() => { f.version(4, 1, { published: 0 }); f.index.write('p', 4, { records: [foreign] }); });
  assert.throws(() => f.index.load('p', 4), code('CORRUPT_DATA'));
  assert.deepEqual(f.index.load('p', 2), { records: [second] });
});

test('network retractions remain auditable and do not erase earlier identities', t => {
  const f = setup(t), first = initial(f), retired = record('p-candidate-2', 2, first.content.name, { previous: first, operation: 'retract' });
  f.transaction(() => { f.version(2, 1); f.index.write('p', 2, { records: [retired] }); });
  assert.deepEqual(f.index.load('p', 1), { records: [first] });
  assert.deepEqual(f.index.load('p', 2), { records: [retired] });
});

test('network row identities, hashes and chapter/candidate metadata are independently bound', t => {
  const f = setup(t), first = initial(f), original = JSON.stringify(first);
  const tampered = structuredClone(first); tampered.content.name = '伪造';
  f.db.prepare('UPDATE network_changes SET payload=?').run(JSON.stringify(tampered));
  assert.throws(() => f.index.load('p', 1), code('CORRUPT_DATA'));
  f.db.prepare('UPDATE network_changes SET payload=?,object_version=2').run(original);
  assert.throws(() => f.index.load('p', 1), code('CORRUPT_DATA'));
  f.db.prepare('UPDATE network_changes SET object_version=1,object_id=?').run('other-identity');
  assert.throws(() => f.index.load('p', 1), code('CORRUPT_DATA'));
  f.db.prepare('UPDATE network_changes SET object_id=?').run(first.id);
  const wrongChapter = record('p-candidate-1', 9, '阿弥');
  f.db.prepare('UPDATE network_changes SET payload=?').run(JSON.stringify(wrongChapter));
  assert.throws(() => f.index.load('p', 1), code('CORRUPT_DATA'));
});

test('network writes join host transactions, preserve source tables and roll back together', t => {
  const f = setup(t);
  assert.throws(() => f.index.write('p', 1, empty), code('NETWORK_TRANSACTION_REQUIRED'));
  const first = initial(f), versions = f.db.prepare('SELECT * FROM chapter_versions').all(), candidates = f.db.prepare('SELECT * FROM candidates').all();
  assert.throws(() => f.transaction(() => f.index.write('p', 1, { records: [first] })), /UNIQUE constraint failed/u);
  assert.deepEqual(f.db.prepare('SELECT * FROM chapter_versions').all(), versions);
  assert.deepEqual(f.db.prepare('SELECT * FROM candidates').all(), candidates);
  assert.throws(() => f.transaction(() => {
    f.version(2, 1); f.index.write('p', 2, { records: [record('p-candidate-2', 2, '将回滚', { previous: first })] });
    throw new Error('rollback-all');
  }), /rollback-all/u);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM snapshots WHERE revision=2').get().n, 0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM network_changes WHERE canon_revision=2').get().n, 0);
  assert.deepEqual(f.index.load('p', 1), { records: [first] });
});
