import test from 'node:test';
import assert from 'node:assert/strict';
import { issueFixture, assessment, navigation, rawIssue, finishIssue, issueGrants } from './helpers/book-issue-review-fixture.mjs';
import { code, outcome, deliver, seal } from './helpers/book-review-execution-fixture.mjs';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';

const longOptions = { texts: ['𠮷她答应到岸以后把信交给弟弟。', '𠮷'.repeat(8000), '𠮷'.repeat(8000)],
  readingLimits: { maxTextCodePoints: 8000, maxPayloadCodePoints: 12000, maxPayloadBytes: 48000, maxRanges: 1 } };
function rangesFor(f, end) {
  return f.store.listBookReviewSources(f.project.id, f.task.id, { limit: 10 }).items.slice(1)
    .map(source => ({ candidateId: source.candidateId, textHash: source.textHash, start: 0, end }));
}
function closed(f, input, submission) {
  const started = f.beginIssue(input); deliver(f, started);
  f.store.recordReceivedBookReviewOutput(started.ticket, rawIssue(submission));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  return started;
}
function assertRejectedWithoutAdoption(f, input, submission, expectedCode, retryCode) {
  const ledgerHash = f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash;
  const before = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const started = closed(f, input, submission);
  assert.throws(() => f.store.saveBookIssueReview(f.lease, started.request.id, submission), code(expectedCode));
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, rawIssue(submission));
  assert.equal(f.store.getBillingRequest(started.request.id).status, 'succeeded');
  assert.equal(f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash, ledgerHash);
  assert.deepEqual(f.prepare(), input);
  const usage = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage;
  assert.throws(() => f.beginIssue(input), code(retryCode));
  assert.deepEqual(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage, usage);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.deepEqual(archive.rows.book_review_work_results, before.rows.book_review_work_results);
  assert.deepEqual(archive.rows.book_review_work_scopes, before.rows.book_review_work_scopes);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(archive)));
}
function adoptNavigationPages(f, ranges) {
  const pages = [];
  for (;;) {
    const input = f.preparePage(); assert(input);
    assert.equal(input.scope.version, 'book-issue-review-scope-v2');
    assert(Buffer.byteLength(JSON.stringify(input)) <= 120000);
    assert([...JSON.stringify(input)].length <= 60000);
    if (input.scope.phase === 'decision') {
      assert.equal(input.scope.coverage.navigationPageCount, pages.length);
      assert.equal(input.scope.coverage.adoptedNavigationPages, pages.length);
      for (const range of ranges) {
        const grants = pages.flatMap(page => page.scope.grants).filter(grant => grant.sourceId === range.candidateId)
          .sort((left, right) => left.start - right.start);
        assert(grants.length > 0); let offset = range.start;
        for (const grant of grants) {
          assert.equal(grant.textHash, range.textHash); assert.equal(grant.start, offset);
          assert.equal([...grant.text].length, grant.end - grant.start);
          assert.equal(grant.text, '𠮷'.repeat(grant.end - grant.start)); offset = grant.end;
        }
        assert.equal(offset, range.end);
      }
      return { input, pages };
    }
    assert.equal(input.scope.phase, 'navigation-page'); pages.push(input);
    finishIssue(f, f.beginIssue(input), assessment(input));
  }
}
function replaceNavigation(archive, requestId, change) {
  const result = archive.rows.book_review_work_results.find(row => row.request_id === requestId);
  const submission = JSON.parse(result.payload); change(submission);
  result.payload = JSON.stringify(submission); result.hash = hash(submission);
  const raw = archive.rows.book_review_received_outputs.find(row => row.request_id === requestId);
  const payload = JSON.parse(raw.payload); payload.toolCalls[0].arguments = JSON.stringify(submission);
  raw.payload = JSON.stringify(payload); raw.payload_hash = hash(payload);
  raw.bytes = Buffer.byteLength(raw.payload); raw.code_points = [...raw.payload].length;
}

test('invalid source, hash and out-of-chapter reads retain paid raw without ledger adoption or repurchase', t => {
  for (const invalid of [{ candidateId: 'missing-source' }, { textHash: '0'.repeat(64) }, { start: 7999, end: 8000 }]) {
    const f = issueFixture(t), input = f.prepare(), grant = issueGrants(input)[0];
    const range = { candidateId: grant.sourceId, textHash: grant.textHash, start: grant.start, end: grant.start + 2, ...invalid };
    assertRejectedWithoutAdoption(f, input, navigation(input, 'read', { ranges: [range] }),
      'BOOK_READING_SOURCE_MISMATCH', 'BOOK_REVIEW_ADOPTION_REQUIRED');
  }
  const f = issueFixture(t), input = f.prepare();
  finishIssue(f, f.beginIssue(input), assessment(input)); assert.equal(f.prepare(), null);
});

test('a forged search cursor is rejected without consuming the pending scope', t => {
  const f = issueFixture(t), input = f.prepare();
  assertRejectedWithoutAdoption(f, input, navigation(input, 'search', { query: { query: '信',
    cursor: { basisHash: input.scope.basisHash, queryHash: '0'.repeat(64), sourceOrdinal: 0, offset: 0 } } }),
  'BOOK_ISSUE_REVIEW_CURSOR_INVALID', 'BOOK_REVIEW_RECOVERY_UNAVAILABLE');
  const valid = issueFixture(t), validInput = valid.prepare();
  finishIssue(valid, valid.beginIssue(validInput), navigation(validInput, 'search', { query: { query: '信' } }));
  assert.equal(valid.store.getBookIssueReviewProgress(valid.project.id, valid.run.id).navigationRequests, 1);
  assert(issueGrants(valid.prepare()).length > 0);
});

test('V2 splits individually legal reads exceeding the legacy cumulative payload into actual adopted pages', t => {
  const f = issueFixture(t, longOptions), input = f.prepare(), ranges = rangesFor(f, 8000);
  assert.throws(() => f.store.rereadBookReviewEvidence(f.lease, ranges), code('BOOK_REVIEW_PAYLOAD_TOO_LARGE'));
  finishIssue(f, f.beginIssue(input), navigation(input, 'read', { ranges }));
  const read = adoptNavigationPages(f, ranges); assert(read.pages.length > 1);
  finishIssue(f, f.beginIssue(read.input), assessment(read.input)); assert.equal(f.prepare(), null);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('V2 bounds every actual input when the old combined issue and navigation input would overflow', t => {
  const f = issueFixture(t, longOptions), input = f.prepare(), ranges = rangesFor(f, 7300);
  const read = f.store.rereadBookReviewEvidence(f.lease, ranges);
  assert.equal(read.windows.length, 2); assert(Buffer.byteLength(JSON.stringify(read)) < 64000);
  finishIssue(f, f.beginIssue(input), navigation(input, 'read', { ranges }));
  const actual = adoptNavigationPages(f, ranges); assert(actual.pages.length > 1);
  assert.deepEqual(actual.input.scope.grants, actual.pages.at(-1).scope.grants);
  finishIssue(f, f.beginIssue(actual.input), assessment(actual.input));
  assert.equal(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).assessedIssues, 1);
});

test('archive replay validates the last navigation even when no next scope has been created', t => {
  const f = issueFixture(t, longOptions), input = f.prepare(), grant = issueGrants(input)[0];
  const scopeCount = JSON.parse(f.store.exportProjectBackup(f.project.id)).rows.book_review_work_scopes.length;
  const valid = navigation(input, 'read', { ranges: [{ candidateId: grant.sourceId, textHash: grant.textHash, start: 0, end: 2 }] });
  const started = f.beginIssue(input); finishIssue(f, started, valid);
  const original = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(original.rows.book_review_work_scopes.length, scopeCount);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(original)));
  const changes = [
    submission => { submission.ranges[0].candidateId = 'missing-source'; },
    submission => { submission.ranges[0].start = 7999; submission.ranges[0].end = 8000; },
    submission => { submission.ranges[0].textHash = '0'.repeat(64); },
    submission => { submission.ranges = rangesFor(f, 8001); },
    submission => { delete submission.ranges; submission.action = 'search'; submission.query = { query: '信',
      cursor: { basisHash: input.scope.basisHash, queryHash: '0'.repeat(64), sourceOrdinal: 0, offset: 0 } }; },
  ];
  for (const change of changes) {
    const bad = structuredClone(original); replaceNavigation(bad, started.request.id, change);
    assert.throws(() => f.store.inspectProjectBackup(seal(bad)), code('INVALID_BACKUP'));
  }
});

test('an adopted historical result remains restorable when the destination wall clock goes backwards', t => {
  const f = issueFixture(t), input = f.prepare(); finishIssue(f, f.beginIssue(input), assessment(input));
  f.now = 11000; f.store.pauseBookReviewLease(f.lease, 'completed-review');
  const archive = f.store.exportProjectBackup(f.project.id); f.now = 9000;
  const target = f.open(); target.restoreProjectBackup(archive, { mode: 'import' });
  assert.equal(target.getBookIssueReviewProgress(f.project.id, f.run.id).assessedIssues, 1);
  const restored = target.exportProjectBackup(f.project.id);
  assert.doesNotThrow(() => target.inspectProjectBackup(restored));
  const replay = f.open(); replay.restoreProjectBackup(restored, { mode: 'import' });
  assert.equal(replay.getBookIssueReviewProgress(f.project.id, f.run.id).assessedIssues, 1);
});
