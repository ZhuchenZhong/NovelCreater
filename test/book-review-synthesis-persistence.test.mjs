import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { BookReviewSynthesisPersistence, bookReviewSynthesisSources, validateBookReviewSynthesisArchive } from '../dist/book-closure/synthesis-persistence.js';
import { withHistoryReplay } from '../dist/core/history-replay.js';
import { BOOK_REVIEW_SYNTHESIS_TABLES, migrateBookReviewSynthesis } from '../dist/book-closure/synthesis-schema.js';
import { BOOK_REVIEW_SYNTHESIS_PAGE_MAX_BYTES } from '../dist/book-closure/synthesis-persistence-types.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { rawFor, code, leaf, finish } from './helpers/book-review-execution-fixture.mjs';
import { synthesisFixture, openSynthesis, transaction, findingsFor } from './helpers/book-review-synthesis-fixture.mjs';

const begin = f => transaction(f, () => f.synthesis.begin(f.lease));
const step = (f, run) => transaction(f, () => f.synthesis.importNext(f.lease, run.id));
const all = (f, run) => { let result; do { result = step(f, run); } while (!result.done); return result.run; };
const counts = f => BOOK_REVIEW_SYNTHESIS_TABLES.map(table => Number(f.db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n));

test('repeated synthesis reads isolate callers, detect changed sources and discard the snapshot after rollback', t => {
  const f = openSynthesis(t, synthesisFixture(t)), run = begin(f);
  const load = () => bookReviewSynthesisSources(f.db, run);
  const expected = transaction(f, load);
  f.db.exec('BEGIN IMMEDIATE');
  try {
    withHistoryReplay(f.db, () => {
      load().scopes.length = 0;
      load().inventory.items.length = 0;
      assert.deepEqual(load(), expected);
      assert.throws(() => bookReviewSynthesisSources(f.db, { ...run, sourceManifestHash: 'changed' }), code('BOOK_REVIEW_SYNTHESIS_INVALID'));
      const change = f.db.prepare('UPDATE book_review_sources SET hash=? WHERE task_id=?').run('0'.repeat(64), run.taskId);
      assert(change.changes > 0);
      assert.throws(load, code('BOOK_REVIEW_SYNTHESIS_INVALID'));
    });
  } finally { f.db.exec('ROLLBACK'); }
  transaction(f, () => withHistoryReplay(f.db, () => assert.deepEqual(load(), expected)));
});

test('freezes every actual adopted leaf and both source layers; idempotent begin preserves the imported ledger', t => {
  const f = openSynthesis(t, synthesisFixture(t)), run = begin(f);
  assert.equal(run.leafCount, f.units.length); assert.equal(run.findingCount, f.adopted.reduce((sum, item) => sum + item.assessment.findings.length, 0));
  const scopes = f.db.prepare('SELECT * FROM book_review_work_scopes WHERE run_id=? ORDER BY ordinal').all(run.id);
  assert.equal(hash(scopes.map(row => JSON.parse(row.payload))), run.leafSetHash);
  assert.equal(scopes.length, f.adopted.length);
  f.adopted.forEach((entry, index) => { const scope = JSON.parse(scopes[index].payload);
    assert.equal(scope.assessmentId, entry.saved.id); assert.equal(scope.assessmentHash, entry.saved.hash);
    assert.equal(scope.bindingHash, hash(entry.started.request.binding)); assert.equal(scope.findingCount, entry.assessment.findings.length); });
  const imported = step(f, run).run, before = counts(f);
  assert.deepEqual(begin(f), imported); assert.deepEqual(counts(f), before);
  assert.equal(f.db.prepare('SELECT status FROM book_review_tasks WHERE id=?').get(f.task.id).status, 'running');
  assert.equal(f.synthesis.progress(f.project.id, run.id).hostImportFinished, false);
});

test('imports every finding, keeps duplicate statements distinct, and resumes the normalized ledger after reopening', t => {
  const f = openSynthesis(t, synthesisFixture(t)), run = begin(f), first = step(f, run), originalIds = first.issueIds;
  assert.equal(originalIds.length, 2); assert.notEqual(originalIds[0], originalIds[1]);
  const firstHead = f.synthesis.history(f.project.id, run.id, originalIds[0]).items[0];
  f.db.close(); f.db = new DatabaseSync(f.filename); f.db.exec('PRAGMA foreign_keys=ON');
  f.synthesis = new BookReviewSynthesisPersistence(f.db, { now: () => f.now, generation: () => f.generation, assertAvailable: () => {} });
  const done = all(f, run), progress = f.synthesis.progress(f.project.id, run.id);
  assert.equal(progress.hostImportFinished, true); assert.equal(progress.issueCount, run.findingCount);
  assert.equal(progress.versionCount, run.findingCount); assert.equal(progress.dispositions.open, run.findingCount);
  assert.equal(done.ledgerRevision, run.leafCount); assert.equal(progress.importedLeafCount, run.leafCount);
  assert.deepEqual(f.synthesis.history(f.project.id, run.id, originalIds[0]).items[0], firstHead);
  assert.deepEqual(step(f, run), { run: done, importedScopeId: null, issueIds: [], done: true });
  for (const issue of f.synthesis.heads(f.project.id, run.id, { limit: 100 }).items) {
    assert.equal(issue.origin, 'inferred-from-prose'); assert.equal(issue.mandatory, false); assert.deepEqual(issue.inventoryItemIds, []);
    assert.equal(issue.disposition, 'open'); assert.equal(issue.previousHash, null); assert.equal(issue.version, 1);
    assert.equal(issue.question, '读者还不知道信中写了什么。');
    for (const evidence of issue.evidence) {
      const candidate = JSON.parse(f.db.prepare('SELECT payload FROM candidates WHERE id=?').get(evidence.sourceId).payload);
      assert.equal([...candidate.text].slice(evidence.start, evidence.end).join(''), evidence.quote); assert.equal(candidate.textHash, evidence.textHash);
    }
  }
  assert.equal(Number(f.db.prepare('SELECT COUNT(*) n FROM book_review_work_results').get().n), 0);
  assert.equal(Number(f.db.prepare('SELECT COUNT(*) n FROM book_review_source_decisions').get().n), 0);
  assert.equal(typeof f.synthesis.applyModelRound, 'undefined');
  validateBookReviewSynthesisArchive(f.db, f.project.id);
});

test('zero-finding leaves create explicit empty registration rounds without fabricating literary verdicts', t => {
  const f = openSynthesis(t, synthesisFixture(t, { makeFindings: () => [] })), run = all(f, begin(f));
  assert.equal(run.findingCount, 0); assert.equal(run.ledgerRevision, f.units.length);
  assert.equal(f.synthesis.heads(f.project.id, run.id).total, 0);
  const rounds = f.synthesis.rounds(f.project.id, run.id, { limit: 100 }).items;
  assert.equal(rounds.length, f.units.length);
  for (const round of rounds) { assert.equal(round.kind, 'host-import'); assert.equal(round.requestId, null);
    assert.deepEqual(round.round.operations, []); assert.deepEqual(round.receipt.changed, []);
    assert.equal(round.provenance.modelVerdict, null); assert.equal(round.provenance.findingCount, 0); }
  validateBookReviewSynthesisArchive(f.db, f.project.id);
});

test('complete coverage is required before freezing and unavailable adopted leaves do not qualify', t => {
  const f = synthesisFixture(t, { adopt: false });
  for (const unit of f.units) {
    const started = f.begin(unit); finish(f, started, leaf(started.request, { status: unit.kind === 'inventory' ? 'unavailable' : 'assessed' }));
  }
  openSynthesis(t, f); assert.throws(() => begin(f), code('BOOK_REVIEW_LEAF_INCOMPLETE')); assert.deepEqual(counts(f), [0, 0, 0, 0, 0, 0]);
});

test('a missing leaf is not hidden by summaries or counts from other adopted units', t => {
  const f = synthesisFixture(t, { adopt: false }), started = f.begin(f.units[0]); finish(f, started);
  openSynthesis(t, f); assert.throws(() => begin(f), code('BOOK_REVIEW_LEAF_INCOMPLETE')); assert.deepEqual(counts(f), [0, 0, 0, 0, 0, 0]);
});

test('actual delivery and retained raw proof are required both before freeze and before registration', t => {
  const f = openSynthesis(t, synthesisFixture(t)), requestId = f.adopted[0].started.request.id;
  const raw = f.db.prepare('SELECT * FROM book_review_received_outputs WHERE request_id=?').get(requestId);
  f.db.prepare('DELETE FROM book_review_received_outputs WHERE request_id=?').run(requestId);
  assert.throws(() => begin(f), code('INVALID_BACKUP')); assert.deepEqual(counts(f), [0, 0, 0, 0, 0, 0]);
  f.db.prepare('INSERT INTO book_review_received_outputs VALUES(?,?,?,?,?,?,?,?,?)').run(...Object.values(raw));
  const run = begin(f), before = counts(f);
  f.db.prepare('DELETE FROM book_review_deliveries WHERE request_id=?').run(requestId);
  assert.throws(() => step(f, run), code('BOOK_REVIEW_ASSESSMENT_REQUIRED')); assert.deepEqual(counts(f), before);
});

test('stale fence, token, epoch, expiry and changed sources reject atomically with the current ledger unchanged', t => {
  const f = openSynthesis(t, synthesisFixture(t)), run = begin(f), initial = counts(f);
  assert.throws(() => f.synthesis.importNext(f.lease, run.id), code('BOOK_REVIEW_TRANSACTION_REQUIRED'));
  for (const lease of [{ ...f.lease, token: 'wrong' }, { ...f.lease, fence: f.lease.fence + 1 }, { ...f.lease, restorationGeneration: f.lease.restorationGeneration + 1 }]) {
    assert.throws(() => transaction(f, () => f.synthesis.importNext(lease, run.id)), code('BOOK_REVIEW_LEASE_LOST')); assert.deepEqual(counts(f), initial);
  }
  f.generation++; assert.throws(() => step(f, run), code('BOOK_REVIEW_LEASE_LOST')); f.generation--;
  f.now += 30000; assert.throws(() => step(f, run), code('BOOK_REVIEW_LEASE_LOST')); f.now -= 30000;
  f.db.prepare('UPDATE projects SET brief=? WHERE id=?').run('当前材料已改变', f.project.id);
  assert.throws(() => step(f, run), code('BOOK_REVIEW_SOURCE_CHANGED')); assert.deepEqual(counts(f), initial);
  assert.deepEqual(f.synthesis.get(f.project.id, f.task.id), run);
});

test('caller rollback preserves retry identities without partial rounds or issues', t => {
  const f = openSynthesis(t, synthesisFixture(t)), run = begin(f), before = counts(f); let attempted;
  assert.throws(() => transaction(f, () => { attempted = f.synthesis.importNext(f.lease, run.id); throw new Error('rollback after import'); }), /rollback after import/);
  assert.deepEqual(counts(f), before); const committed = step(f, run); assert.deepEqual(committed, attempted);
});

test('4000-point exact leaf quotations become bounded evidence without losing Unicode offsets or original text', t => {
  const sourceText = '𠮷她说：“回来。”\n'.repeat(500);
  const f = openSynthesis(t, synthesisFixture(t, { sourceText, makeFindings(request) {
    if (request.binding.input.payload.version !== 'book-reading-unit-v1') return [];
    const range = request.binding.input.payload.ranges[0], quote = [...range.text].slice(0, 3900).join('');
    return [{ kind: 'language', severity: 'note', statement: '需要整段保留的原文。', evidence: [{ sourceId: range.candidateId, sourceHash: range.textHash,
      start: range.start, end: range.start + [...quote].length, quote }] }];
  } })), run = begin(f); all(f, run);
  const issue = f.synthesis.heads(f.project.id, run.id).items[0], original = f.adopted[0].assessment.findings[0].evidence[0];
  assert.equal(issue.evidence.length, 2); assert.equal(issue.evidence.map(evidence => evidence.quote).join(''), original.quote);
  assert.equal(issue.evidence[0].start, original.start); assert.equal(issue.evidence[1].end, original.end);
  assert(issue.evidence.every(evidence => [...evidence.quote].length <= 2000)); validateBookReviewSynthesisArchive(f.db, f.project.id);
});

test('near-limit legal actual raw output imports every long statement and all evidence within row bounds', t => {
  let rawBytes = 0, rawPoints = 0, assessmentBytes = 0;
  const sourceText = '𠮷她说："信\\在这里。"\n'.repeat(300);
  const f = synthesisFixture(t, { sourceText, makeFindings(request) {
    if (request.binding.input.payload.version !== 'book-reading-unit-v1') return [];
    const range = request.binding.input.payload.ranges[0], quote = [...range.text].slice(0, 40).join('');
    const evidence = Array.from({ length: 4 }, () => ({ sourceId: range.candidateId, sourceHash: range.textHash, start: range.start, end: range.start + [...quote].length, quote }));
    let low = 1, high = 2000, best;
    while (low <= high) {
      const count = Math.floor((low + high) / 2);
      const findings = Array.from({ length: 32 }, (_, index) => ({ kind: 'continuity', severity: index % 2 ? 'note' : 'concern',
        statement: ('𠮷'.repeat(count) + '引号"和反斜线\\保留。'), evidence }));
      const assessment = leaf(request, { findings }), raw = rawFor(assessment), text = JSON.stringify(raw);
      if ([...text].length > 50000 || Buffer.byteLength(text) > 199900 || [...findings[0].statement].length > 2000) { high = count - 1; continue; }
      best = findings; rawBytes = Buffer.byteLength(text); rawPoints = [...text].length;
      assessmentBytes = Buffer.byteLength(JSON.stringify(assessment)); low = count + 1;
    }
    assert(best); return best;
  } });
  assert(rawPoints >= 49800 || rawBytes >= 199000, `actual raw size ${rawPoints} code points / ${rawBytes} bytes`);
  openSynthesis(t, f); const run = all(f, begin(f)); assert.equal(run.findingCount, 32);
  const issues = f.synthesis.heads(f.project.id, run.id, { limit: 100 }).items;
  assert.equal(issues.length, 32);
  assert(issues.every(issue => issue.evidence.length === 4 && f.adopted[0].assessment.findings.some(finding => finding.statement === issue.question)));
  for (const row of f.db.prepare('SELECT payload,receipt,provenance FROM book_review_ledger_rounds WHERE run_id=?').all(run.id)) {
    assert(Buffer.byteLength(row.payload) <= 262144); assert(Buffer.byteLength(row.receipt) <= 64000); assert(Buffer.byteLength(row.provenance) <= 16000);
  }
  for (const row of f.db.prepare('SELECT payload FROM book_review_issue_versions WHERE run_id=?').all(run.id)) assert(Buffer.byteLength(row.payload) <= 262144);
  validateBookReviewSynthesisArchive(f.db, f.project.id);
  t.diagnostic(`real adopted raw=${rawPoints}/50000 code points, ${rawBytes}/200000 bytes; assessment=${assessmentBytes} bytes; 32 findings with 4 original evidence references each retained`);
});

test('already legal grapheme-bounded leaves preserve a >2000-point question and >8000-point quote', t => {
  const quote = 'a\u0301\u0302'.repeat(3000), question = '👩‍🚀'.repeat(800), sourceText = `${quote}她终于读完了信。`;
  const f = openSynthesis(t, synthesisFixture(t, { sourceText, makeFindings(request) {
    if (request.binding.input.payload.version !== 'book-reading-unit-v1') return [];
    const range = request.binding.input.payload.ranges[0];
    return [{ kind: 'other', severity: 'note', statement: question, evidence: [{ sourceId: range.candidateId, sourceHash: range.textHash,
      start: 0, end: [...quote].length, quote }] }];
  } })), run = all(f, begin(f)), issue = f.synthesis.heads(f.project.id, run.id).items[0];
  assert.equal(issue.question, question); assert.equal([...issue.question].length, 2400);
  assert.equal(issue.evidence.length, 5); assert.equal(issue.evidence.map(evidence => evidence.quote).join(''), quote);
  assert.equal(new Set(issue.evidence.map(evidence => evidence.grantId)).size, issue.evidence.length);
  for (const evidence of issue.evidence) assert([...evidence.quote].length <= 2000);
  validateBookReviewSynthesisArchive(f.db, f.project.id);
});

test('full serialized head/history/round pages respect the byte bound and reject invalid query values', t => {
  const f = openSynthesis(t, synthesisFixture(t)), run = all(f, begin(f));
  // Exercise the pagination mechanism at maximum legal row size; these temporary
  // rows are intentionally NOT trusted archive/ledger fixtures.
  const head = f.synthesis.heads(f.project.id, run.id).items[0], round = f.synthesis.rounds(f.project.id, run.id).items[0];
  f.db.exec('BEGIN');
  try {
    const insert = f.db.prepare('INSERT INTO book_review_issue_versions VALUES(?,?,?,?,?,?,?,?,?,?)');
    for (let index = 0; index < 30; index++) { const issue = { ...head, issueId: `page-${index}`, question: '长'.repeat(60000) };
      insert.run(f.project.id, f.task.id, run.id, issue.issueId, 1, round.id, round.revision, JSON.stringify(issue), hash(issue), f.now); }
    let offset = 0, seen = 0, pages = 0;
    do { const value = f.synthesis.heads(f.project.id, run.id, { offset, limit: 100 }); assert(Buffer.byteLength(JSON.stringify(value)) <= BOOK_REVIEW_SYNTHESIS_PAGE_MAX_BYTES);
      seen += value.items.length; pages++; offset = value.nextOffset; } while (offset !== null);
    assert(pages > 1); assert.equal(seen, run.findingCount + 30);
    assert(Buffer.byteLength(JSON.stringify(f.synthesis.history(f.project.id, run.id, head.issueId))) <= BOOK_REVIEW_SYNTHESIS_PAGE_MAX_BYTES);
    assert(Buffer.byteLength(JSON.stringify(f.synthesis.rounds(f.project.id, run.id, { limit: 100 }))) <= BOOK_REVIEW_SYNTHESIS_PAGE_MAX_BYTES);
    for (const bad of [{ limit: 0 }, { limit: 101 }, { offset: -1 }, { offset: 0.5 }, { extra: true }, null])
      assert.throws(() => f.synthesis.heads(f.project.id, run.id, bad), code('INVALID_INPUT'));
  } finally { f.db.exec('ROLLBACK'); }
});

test('six-table schema rejects cross-run relationships, cross-task requests and nonobject or oversized payloads', t => {
  const f = openSynthesis(t, synthesisFixture(t)), run = begin(f), scope = f.db.prepare('SELECT * FROM book_review_work_scopes WHERE run_id=? ORDER BY ordinal').get(run.id);
  migrateBookReviewSynthesis(f.db); // Idempotent migration.
  f.db.exec('BEGIN');
  try {
    const insert = f.db.prepare('INSERT INTO book_review_work_scopes VALUES(?,?,?,?,?,?,?,?,?,?)');
    assert.throws(() => insert.run('wrong-task', f.project.id, 'other-task', run.id, 999, 'synthesis', 'test', '{}', 'hash', f.now), /FOREIGN KEY/);
    assert.throws(() => insert.run('not-object', f.project.id, f.task.id, run.id, 999, 'synthesis', 'test', '[]', 'hash', f.now), /CHECK/);
    assert.throws(() => insert.run('too-big', f.project.id, f.task.id, run.id, 999, 'synthesis', 'test', JSON.stringify({ text: '长'.repeat(90000) }), 'hash', f.now), /CHECK/);
    const result = f.db.prepare('INSERT INTO book_review_work_results VALUES(?,?,?,?,?,?,?,?,?)');
    assert.throws(() => result.run('wrong-run', f.project.id, f.task.id, 'another-run', scope.id, f.adopted[0].started.request.id, '{}', 'hash', f.now), /FOREIGN KEY/);
    assert.throws(() => f.db.prepare('INSERT INTO book_review_ledger_rounds VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('no-proof-model', f.project.id, f.task.id, run.id, 1, 'model', scope.id, f.adopted[0].started.request.id, run.ledgerHash, 'hash', '{}', '{}', '{}', f.now), /FOREIGN KEY/);
    assert.throws(() => f.db.prepare('INSERT INTO book_review_issue_versions VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(f.project.id, f.task.id, run.id, 'unowned', 1, 'no-round', 1, '{}', 'hash', f.now), /FOREIGN KEY/);
  } finally { f.db.exec('ROLLBACK'); }
});

test('archive replay rejects resigned omitted findings, replaced evidence and fake closure dispositions', t => {
  const f = openSynthesis(t, synthesisFixture(t)), run = all(f, begin(f)), row = f.db.prepare('SELECT * FROM book_review_issue_versions WHERE run_id=? LIMIT 1').get(run.id);
  for (const mutate of [
    () => f.db.prepare('DELETE FROM book_review_issue_versions WHERE run_id=? AND issue_id=?').run(run.id, row.issue_id),
    () => { const payload = JSON.parse(row.payload); payload.question = '替换原问题'; payload.hash = hash(payload);
      f.db.prepare('UPDATE book_review_issue_versions SET payload=?,hash=? WHERE run_id=? AND issue_id=?').run(JSON.stringify(payload), payload.hash, run.id, row.issue_id); },
    () => { const payload = JSON.parse(row.payload); payload.disposition = 'resolved'; payload.hash = hash(payload);
      f.db.prepare('UPDATE book_review_issue_versions SET payload=?,hash=? WHERE run_id=? AND issue_id=?').run(JSON.stringify(payload), payload.hash, run.id, row.issue_id); },
    () => f.db.prepare('UPDATE book_review_closure_runs SET source_manifest_hash=? WHERE id=?').run('0'.repeat(64), run.id),
  ]) {
    f.db.exec('BEGIN'); try { mutate(); assert.throws(() => validateBookReviewSynthesisArchive(f.db, f.project.id), code('INVALID_BACKUP')); } finally { f.db.exec('ROLLBACK'); }
  }
  validateBookReviewSynthesisArchive(f.db, f.project.id);
});
