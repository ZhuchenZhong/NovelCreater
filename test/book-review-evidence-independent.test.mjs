import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { fixture, code } from './helpers/book-review-execution-fixture.mjs';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { makeBookReadingManifest } from '../dist/book-closure/reading-manifest.js';
import { searchBookReviewEvidence, BOOK_REVIEW_EVIDENCE_LIMITS as limits } from '../dist/book-closure/evidence-source.js';

function sourceFixture(t, texts) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec(`CREATE TABLE candidates(id TEXT,project_id TEXT,payload TEXT);
    CREATE TABLE chapter_versions(candidate_id TEXT,project_id TEXT,chapter INTEGER,canon_revision INTEGER,published INTEGER); BEGIN`);
  const chapters = texts.map((text, at) => {
    const item = { projectId: 'p', chapter: at + 1, candidateId: texts.length === 1 ? 'c' : `c-${at}`, canonRevision: at + 1, text, textHash: hashText(text) };
    db.prepare('INSERT INTO candidates VALUES(?,?,?)').run(item.candidateId, item.projectId, JSON.stringify({ id: item.candidateId, ...item, baseCanonRevision: at }));
    db.prepare('INSERT INTO chapter_versions VALUES(?,?,?,?,1)').run(item.candidateId, item.projectId, item.chapter, item.canonRevision); return item;
  });
  const manifest = makeBookReadingManifest('p', chapters.length, chapters), basisHash = hashNarrativeValue({ source: manifest.hash });
  return { chapters, search: input => searchBookReviewEvidence(db, 'p', 't', basisHash, manifest, input) };
}

test('every search page stays bounded when the next match needs a wider cursor offset', t => {
  const points = Array(100100).fill('水');
  for (const at of [1000, 3000, 5000, 9000, 100000]) {
    for (let n = at - 300; n < Math.min(points.length, at + 306); n++) points[n] = '\x01';
    for (let n = 0; n < 6; n++) points[at + n] = 'needle'[n];
  }
  // Escaped source characters make the first four matches exactly fill the
  // serialized limit before the continuation offset grows from 9001 to 100000.
  for (let n = 0; n < 258; n++) points[8700 + n] = '水';
  const f = sourceFixture(t, [points.join('')]);
  let cursor, pages = 0; const starts = [];
  do {
    const page = f.search({ query: 'needle', ...(cursor ? { cursor } : {}) });
    const encoded = JSON.stringify(page);
    assert([...encoded].length <= limits.payloadCodePoints, `page has ${[...encoded].length} code points`);
    assert(Buffer.byteLength(encoded) <= limits.payloadBytes);
    starts.push(...page.matches.map(match => match.range.start)); cursor = page.next;
    assert(++pages < 10);
  } while (cursor);
  assert.deepEqual(starts, [1000, 3000, 5000, 9000, 100000]);
});

test('paged literal matches agree with an independent Unicode point scan', t => {
  let seed = 0x7c339211;
  const random = max => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % max; };
  const alphabet = ['𠮷', 'a', '她', '😀', '\u0301', '\u200d', '"', '\\', '\n'];
  const texts = Array.from({ length: 37 }, (_, at) => {
    const points = Array.from({ length: 130 + at }, () => alphabet[random(alphabet.length)]);
    points.splice(9, 0, ...'𠮷她𠮷她𠮷她');
    return points.join('');
  });
  const f = sourceFixture(t, texts);
  const queries = ['𠮷她', '𠮷她𠮷', '😀', '"', '\\', '不存在', 'a\u0301', '她\n', ...Array.from({ length: 16 }, () => {
    const points = [...texts[random(texts.length)]], start = random(points.length - 3);
    return points.slice(start, start + random(3) + 1).join('');
  })].filter(query => query.trim());
  for (const query of queries) {
    const expected = [], width = [...query].length;
    texts.forEach((text, at) => {
      const points = [...text];
      for (let start = 0; start + width <= points.length; start++) {
        if (points.slice(start, start + width).join('') === query) expected.push([at + 1, start, start + width]);
      }
    });
    const actual = []; let cursor, pages = 0;
    do {
      const page = f.search({ query, ...(cursor ? { cursor } : {}) });
      assert(page.scannedSources <= limits.scannedSources);
      assert([...JSON.stringify(page)].length <= limits.payloadCodePoints);
      for (const match of page.matches) {
        const source = [...texts[match.chapter - 1]], grant = match.context.grant;
        assert.equal(source.slice(match.range.start, match.range.end).join(''), query);
        assert.equal(source.slice(grant.start, grant.end).join(''), grant.text);
        actual.push([match.chapter, match.range.start, match.range.end]);
      }
      cursor = page.next; assert(++pages < 1000);
    } while (cursor);
    assert.deepEqual(actual, expected, JSON.stringify(query));
  }
});

test('restoring the same manuscript fences old evidence leases without manufacturing delivery', t => {
  const f = fixture(t), before = f.store.searchBookReviewEvidence(f.lease, { query: '信' });
  const old = f.lease, range = before.matches[0].range;
  f.store.pauseBookReviewLease(old, 'restore evidence fixture');
  f.store.restoreProjectBackup(f.unconfiguredArchive, {
    mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint,
  });
  assert.throws(() => f.store.searchBookReviewEvidence(old, { query: '信' }), code('BOOK_REVIEW_LEASE_LOST'));
  assert.throws(() => f.store.rereadBookReviewEvidence(old, [range]), code('BOOK_REVIEW_LEASE_LOST'));
  const task = f.store.getBookReviewTask(f.project.id, f.task.id);
  f.store.configureBookReviewExecution(f.project.id, f.task.id, { ...f.config, expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  f.store.resumeBookReviewTask(f.project.id, f.task.id);
  f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  assert.notEqual(f.lease.restorationGeneration, old.restorationGeneration);
  const resumed = f.store.searchBookReviewEvidence(f.lease, { query: '信', cursor: before.next });
  assert.equal(resumed.matches.length, 2);
  assert.equal(f.store.rereadBookReviewEvidence(f.lease, [range]).windows[0].grant.text, '信');
  assert.equal(f.store.getBookReviewTask(f.project.id, f.task.id).retrievalCount, 0);
  assert.equal(f.store.listBookReviewRequests(f.project.id, f.task.id).total, 0);
  assert.equal(f.store.listBookReviewAssessments(f.project.id, f.task.id).total, 0);
});
