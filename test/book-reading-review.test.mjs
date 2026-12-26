import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { hashText } from '../dist/core/domain.js';
import { BookReadingPlan, makeBookReadingManifest } from '../dist/book-closure/reading-manifest.js';
import { captureBookReadingManifest, readBookReadingUnit, verifyBookReadingManifest } from '../dist/book-closure/reading-source.js';

const code = expected => error => error?.code === expected;
const chapter = (number, text) => ({ projectId: 'review-novel', chapter: number, candidateId: `candidate-${number}`,
  canonRevision: number, textHash: hashText(text), text });

// Relational source-layer fixture, deliberately not a claim of full creation/commit coverage.
// The existing book-reading-source tests separately exercise real NovelStore acceptance.
function sqlFixture(t, count, text) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE candidates (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, payload TEXT NOT NULL);
    CREATE TABLE chapter_versions (candidate_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, chapter INTEGER NOT NULL,
      canon_revision INTEGER NOT NULL, published INTEGER NOT NULL);
    CREATE INDEX chapter_versions_by_chapter ON chapter_versions(project_id,chapter,published,canon_revision);
    CREATE TABLE accepted (project_id TEXT NOT NULL, chapter INTEGER NOT NULL, candidate_id TEXT NOT NULL,
      canon_revision INTEGER NOT NULL, PRIMARY KEY(project_id,chapter));`);
  const insertCandidate = db.prepare('INSERT INTO candidates VALUES (?,?,?)');
  const insertVersion = db.prepare('INSERT INTO chapter_versions VALUES (?,?,?,?,1)');
  const insertAccepted = db.prepare('INSERT INTO accepted VALUES (?,?,?,?)');
  db.exec('BEGIN');
  for (let number = 1; number <= count; number++) {
    const value = chapter(number, text(number));
    insertCandidate.run(value.candidateId, value.projectId, JSON.stringify({ id: value.candidateId,
      projectId: value.projectId, chapter: number, baseCanonRevision: number - 1, text: value.text, textHash: value.textHash }));
    insertVersion.run(value.candidateId, value.projectId, number, number);
    insertAccepted.run(value.projectId, number, value.candidateId, number);
  }
  db.exec('COMMIT');
  db.exec('BEGIN');
  return { db, project: { id: 'review-novel', canonRevision: count, acceptedChapterCount: count } };
}

test('independent review: source capture, delivery and verification require one caller-owned transaction', t => {
  const f = sqlFixture(t, 1, () => '同一事务中的正式原文。');
  const manifest = captureBookReadingManifest(f.db, f.project);
  assert.equal(f.db.isTransaction, true);
  f.db.exec('COMMIT');
  assert.equal(f.db.isTransaction, false);
  for (const operation of [
    () => captureBookReadingManifest(f.db, f.project),
    () => readBookReadingUnit(f.db, f.project.id, manifest, 'prose-1'),
    () => verifyBookReadingManifest(f.db, f.project, manifest),
    () => verifyBookReadingManifest(f.db, f.project, manifest, true),
  ]) assert.throws(operation, code('BOOK_READING_TRANSACTION_REQUIRED'));
});

test('independent review: duplicate published revision identity cannot be silently selected as ancestry', t => {
  const f = sqlFixture(t, 1, () => '原版正文。');
  const manifest = captureBookReadingManifest(f.db, f.project);
  const other = { id: 'ambiguous-candidate', projectId: f.project.id, chapter: 1, baseCanonRevision: 0,
    text: '冲突的同版本正文。', textHash: hashText('冲突的同版本正文。') };
  f.db.prepare('INSERT INTO candidates VALUES (?,?,?)').run(other.id, other.projectId, JSON.stringify(other));
  f.db.prepare('INSERT INTO chapter_versions VALUES (?,?,?,?,1)').run(other.id, other.projectId, 1, 1);
  for (const operation of [
    () => captureBookReadingManifest(f.db, f.project),
    () => readBookReadingUnit(f.db, f.project.id, manifest, 'prose-1'),
    () => verifyBookReadingManifest(f.db, f.project, manifest),
  ]) assert.throws(operation, code('BOOK_READING_SOURCE_MISMATCH'));
});

test('independent review: an invalid candidate join cannot hide an ambiguous historical revision', t => {
  const f = sqlFixture(t, 1, () => '仍可读到的合法正文。');
  const manifest = captureBookReadingManifest(f.db, f.project);
  // Model a damaged store: no valid candidate row for this second revision identity.
  f.db.prepare('INSERT INTO chapter_versions VALUES (?,?,?,?,1)').run('missing-candidate', f.project.id, 1, 1);
  assert.throws(() => captureBookReadingManifest(f.db, f.project), code('BOOK_READING_SOURCE_MISMATCH'));
  assert.throws(() => readBookReadingUnit(f.db, f.project.id, manifest, 'prose-1'), code('BOOK_READING_SOURCE_MISMATCH'));
});

test('independent review: small hostile JSON boundaries reconstruct text exactly across unit-id widths', () => {
  const text = ('\u0001\\"\n𠮷é\t甲'.repeat(300));
  const source = chapter(1, text);
  for (const payloadBytes of [700, 777, 999, 1111]) {
    const limits = { maxTextCodePoints: 200, maxPayloadCodePoints: 800, maxPayloadBytes: payloadBytes, maxRanges: 1 };
    const manifest = makeBookReadingManifest(source.projectId, 1, [source], limits);
    const plan = new BookReadingPlan(manifest); const received = [];
    assert(manifest.units.length > 10);
    for (const unit of manifest.units) {
      const delivery = plan.read(unit.id, () => source);
      assert(delivery.payloadBytes <= payloadBytes);
      assert(delivery.payloadCodePoints <= limits.maxPayloadCodePoints);
      received.push(...delivery.payload.ranges.map(range => range.text));
    }
    assert.equal(received.join(''), text);
  }
});
