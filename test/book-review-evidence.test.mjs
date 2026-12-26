import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fixture, code } from './helpers/book-review-execution-fixture.mjs';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { makeBookReadingManifest } from '../dist/book-closure/reading-manifest.js';
import { readBookReviewEvidence, searchBookReviewEvidence, BOOK_REVIEW_EVIDENCE_LIMITS as limits } from '../dist/book-closure/evidence-source.js';

// Source-loader fixture only. This does not manufacture accepted model reviews.
function sourceFixture(t, texts) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE candidates(id TEXT,project_id TEXT,payload TEXT);
    CREATE TABLE chapter_versions(candidate_id TEXT,project_id TEXT,chapter INTEGER,canon_revision INTEGER,published INTEGER); BEGIN`);
  const chapters = texts.map((text, at) => {
    const item = { projectId: 'source-book', chapter: at + 1, candidateId: `candidate-${at + 1}`, canonRevision: at + 1, text, textHash: hashText(text) };
    db.prepare('INSERT INTO candidates VALUES(?,?,?)').run(item.candidateId, item.projectId, JSON.stringify({ id: item.candidateId, ...item, baseCanonRevision: at }));
    db.prepare('INSERT INTO chapter_versions VALUES(?,?,?,?,1)').run(item.candidateId, item.projectId, item.chapter, item.canonRevision); return item;
  });
  const manifest = makeBookReadingManifest('source-book', chapters.length, chapters), basisHash = hashNarrativeValue({ source: manifest.hash });
  return { db, chapters, manifest, basisHash,
    read: ranges => readBookReviewEvidence(db, 'source-book', 'task', basisHash, manifest, ranges),
    search: input => searchBookReviewEvidence(db, 'source-book', 'task', basisHash, manifest, input) };
}

test('current leased Store searches and rereads Unicode windows without creating model or reading receipts', t => {
  const f = fixture(t), first = f.store.listBookReviewSources(f.project.id, f.task.id).items[0];
  const before = f.store.getBookReviewTask(f.project.id, f.task.id);
  const a = f.store.searchBookReviewEvidence(f.lease, { query: '𠮷她' });
  assert.equal(a.matches.length, 8); assert(a.next);
  const b = f.store.searchBookReviewEvidence(f.lease, { query: '𠮷她', cursor: a.next });
  assert.equal(b.matches.length, 2); assert.equal(b.next, null);
  const all = [...a.matches, ...b.matches]; assert.equal(new Set(all.map(m => m.range.start)).size, 10);
  assert.equal(all[0].range.start, 0); assert.equal(all[0].range.end, 2);
  const read = f.store.rereadBookReviewEvidence(f.lease, [all[0].range]);
  assert.equal(read.windows[0].grant.text, '𠮷她'); assert.equal(read.windows[0].grant.sourceId, first.candidateId);
  assert.equal(read.windows[0].grant.textHash, first.textHash);
  assert.deepEqual(f.store.rereadBookReviewEvidence(f.lease, [all[0].range]), read);
  assert.equal(f.store.getBookReviewTask(f.project.id, f.task.id).retrievalCount, before.retrievalCount);
  assert.equal(f.store.listBookReviewRequests(f.project.id, f.task.id).total, 0);
  assert.equal(f.store.listBookReviewAssessments(f.project.id, f.task.id).total, 0);
});

test('evidence navigation rejects expired ownership, changed policy, foreign identity and cursor tampering', t => {
  const f = fixture(t), page = f.store.searchBookReviewEvidence(f.lease, { query: '信' }); assert(page.next);
  const range = page.matches[0].range;
  assert.throws(() => f.store.rereadBookReviewEvidence(f.lease, [{ ...range, candidateId: 'foreign' }]), code('BOOK_READING_SOURCE_MISMATCH'));
  assert.throws(() => f.store.rereadBookReviewEvidence(f.lease, [{ ...range, textHash: 'f'.repeat(64) }]), code('BOOK_READING_SOURCE_MISMATCH'));
  assert.throws(() => f.store.searchBookReviewEvidence(f.lease, { query: '船', cursor: page.next }), code('BOOK_REVIEW_EVIDENCE_INVALID'));
  assert.throws(() => f.store.searchBookReviewEvidence(f.lease, { query: '信', cursor: { ...page.next, basisHash: 'e'.repeat(64) } }), code('BOOK_REVIEW_EVIDENCE_INVALID'));
  assert.throws(() => f.store.searchBookReviewEvidence(f.lease, { query: '信', cursor: { ...page.next, offset: -1 } }), code('BOOK_REVIEW_EVIDENCE_INVALID'));
  assert.throws(() => f.store.searchBookReviewEvidence(f.lease, { query: '信', view: 'reader-sequential' }), code('BOOK_REVIEW_EVIDENCE_INVALID'));
  f.now += 31000;
  assert.throws(() => f.store.rereadBookReviewEvidence(f.lease, [range]), code('BOOK_REVIEW_LEASE_LOST'));
  f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  const policy = f.store.getProject(f.project.id).policy; f.store.updatePolicy(f.project.id, { ...policy, version: 'evidence-policy-changed' });
  assert.throws(() => f.store.searchBookReviewEvidence(f.lease, { query: '信' }), code('BOOK_REVIEW_SOURCE_CHANGED'));
});

test('same length corrupt original bytes fail even when candidate and frozen text hashes are left unchanged', t => {
  const f = fixture(t, undefined, true), source = f.store.listBookReviewSources(f.project.id, f.task.id).items[0];
  const db = new DatabaseSync(f.filename);
  try {
    const row = db.prepare('SELECT payload FROM candidates WHERE id=?').get(source.candidateId), candidate = JSON.parse(row.payload);
    candidate.text = candidate.text.replace('船', '车');
    db.prepare('UPDATE candidates SET payload=? WHERE id=?').run(JSON.stringify(candidate), source.candidateId);
  } finally { db.close(); }
  assert.throws(() => f.store.searchBookReviewEvidence(f.lease, { query: '信' }), code('BOOK_READING_SOURCE_MISMATCH'));
  assert.throws(() => f.store.rereadBookReviewEvidence(f.lease, [{ candidateId: source.candidateId, textHash: source.textHash, start: 0, end: 2 }]), code('BOOK_READING_SOURCE_MISMATCH'));
});

test('bounded search reaches a chapter 8 setup and chapter 400 return in a million code point source fixture', t => {
  const texts = Array.from({ length: 400 }, (_, at) => {
    const start = at === 7 ? '𠮷他发誓只有这一把钥匙。' : at === 399 ? '她将第二把钥匙放在桌上。' : '船驶过旧桥。';
    return start + '水'.repeat(2500 - [...start].length);
  });
  const f = sourceFixture(t, texts); assert.equal(f.manifest.codePoints, 1_000_000);
  let cursor, pages = 0, matches = [], previous = -1;
  do {
    const page = f.search({ query: '钥匙', ...(cursor ? { cursor } : {}) }); pages++;
    assert(page.scannedSources <= limits.scannedSources); assert(Buffer.byteLength(JSON.stringify(page)) <= limits.payloadBytes);
    matches.push(...page.matches); cursor = page.next;
    if (cursor) { assert(cursor.sourceOrdinal > previous); previous = cursor.sourceOrdinal; }
  } while (cursor);
  assert(pages > 1); assert.deepEqual(matches.map(match => match.chapter), [8, 400]);
  const reread = f.read(matches.map(match => ({ ...match.range, start: 0, end: 20 })));
  assert.equal(reread.windows[0].grant.text.startsWith('𠮷他发誓只有这一把钥匙。'), true);
  assert.equal(reread.windows[1].grant.text.startsWith('她将第二把钥匙放在桌上。'), true);
  // Search cannot invent narrative fulfillment or attach an assessment receipt.
  assert.equal('verdict' in reread, false); assert.equal('receiptId' in reread, false);
});

test('literal Unicode search retains overlaps and never interprets regular expression metacharacters', t => {
  const f = sourceFixture(t, ['𠮷'.repeat(14) + '.*结束']);
  let cursor, matches = [];
  do { const page = f.search({ query: '𠮷𠮷', ...(cursor ? { cursor } : {}) }); matches.push(...page.matches); cursor = page.next; } while (cursor);
  assert.deepEqual(matches.map(match => match.range.start), Array.from({ length: 13 }, (_, at) => at));
  const literal = f.search({ query: '.*' }); assert.equal(literal.matches.length, 1); assert.equal(literal.matches[0].range.start, 14);
  assert.equal(f.search({ query: '无匹配' }).matches.length, 0);
  for (const query of ['', ' ', '\ud800', '字'.repeat(257)]) assert.throws(() => f.search({ query }), code('BOOK_REVIEW_EVIDENCE_INVALID'));
});

test('reread rejects duplicate overlapping windows, oversized serialized content and private ancestry', t => {
  const f = sourceFixture(t, ['"'.repeat(8000), '𠮷字'.repeat(20)]), first = f.chapters[0], last = f.chapters[1];
  const range = { candidateId: last.candidateId, textHash: last.textHash, start: 0, end: 10 };
  assert.throws(() => f.read([range, { ...range, start: 9, end: 12 }]), code('BOOK_REVIEW_EVIDENCE_INVALID'));
  assert.throws(() => f.read(Array(9).fill(range)), code('BOOK_REVIEW_EVIDENCE_INVALID'));
  assert.throws(() => f.read([{ candidateId: first.candidateId, textHash: first.textHash, start: 0, end: 8000 }]), code('BOOK_REVIEW_PAYLOAD_TOO_LARGE'));
  f.db.prepare('UPDATE chapter_versions SET published=0 WHERE candidate_id=?').run(last.candidateId);
  assert.throws(() => f.read([range]), code('BOOK_READING_SOURCE_MISMATCH'));
});
