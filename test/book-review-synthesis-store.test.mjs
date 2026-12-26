import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { synthesisFixture } from './helpers/book-review-synthesis-fixture.mjs';
import { code } from './helpers/book-review-execution-fixture.mjs';
import { BOOK_REVIEW_SYNTHESIS_TABLES } from '../dist/book-closure/synthesis-schema.js';

const limits = usage => ({ compressedBytes: usage.frameBytes, expandedBytes: usage.logicalBytes, totalRows: usage.rows,
  stagePages: usage.stagePages, recordBytes: usage.maxRecordBytes, tableRows: Math.max(...Object.values(usage.tableRows)) });
function counts(f) {
  const db = new DatabaseSync(f.filename, { readOnly: true });
  try { return Object.fromEntries(BOOK_REVIEW_SYNTHESIS_TABLES.map(table => [table,
    Number(db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE project_id=?`).get(f.project.id).n)])); }
  finally { db.close(); }
}
test('Store registers every adopted finding with resumable host work and no extra model charges', t => {
  const f = synthesisFixture(t), requests = f.store.listBillingRequests().summary.totalRequests;
  const findings = f.adopted.reduce((n, item) => n + item.assessment.findings.length, 0);
  const run = f.store.beginBookReviewSynthesis(f.lease);
  assert.equal(counts(f).book_review_work_scopes, f.units.length);
  assert.equal(f.store.getBookReviewSynthesisProgress(f.project.id, run.id).issueCount, 0);
  f.store.importNextBookReviewLeaf(f.lease, run.id);
  f.store.pauseBookReviewLease(f.lease, 'checkpoint');
  assert.throws(() => f.store.importNextBookReviewLeaf(f.lease, run.id), code('BOOK_REVIEW_LEASE_LOST'));
  f.tight(undefined); f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  assert.equal(f.store.beginBookReviewSynthesis(f.lease).id, run.id);
  while (!f.store.importNextBookReviewLeaf(f.lease, run.id).done) {}
  const after = counts(f), progress = f.store.getBookReviewSynthesisProgress(f.project.id, run.id);
  assert.equal(progress.hostImportFinished, true); assert.equal(progress.issueCount, findings); assert.equal(progress.dispositions.open, findings);
  assert.equal(after.book_review_ledger_rounds, f.units.length); assert.equal(after.book_review_issue_versions, findings);
  assert.equal(Object.values(after).reduce((n, count) => n + count, 0), 1 + 2 * f.units.length + findings);
  assert.equal(after.book_review_work_results, 0); assert.equal(after.book_review_source_decisions, 0);
  assert.equal(f.store.listBillingRequests().summary.totalRequests, requests);
  assert.equal(f.store.importNextBookReviewLeaf(f.lease, run.id).done, true); assert.deepEqual(counts(f), after);
  const head = f.store.listBookReviewIssueHeads(f.project.id, run.id, { limit: 1 }).items[0];
  assert.equal(f.store.listBookReviewIssueHistory(f.project.id, run.id, head.issueId).items[0].hash, head.hash);
  assert.equal(f.store.getBookReviewTask(f.project.id, f.task.id).status, 'running');
});

test('Store capacity rejects complete begin/import atomically while already retained model work stays readable', t => {
  const f = synthesisFixture(t), original = f.usage(); f.tight(limits(original.usage));
  assert.throws(() => f.store.beginBookReviewSynthesis(f.lease), code('PROJECT_CAPACITY_EXCEEDED'));
  assert(Object.values(counts(f)).every(count => count === 0)); assert.deepEqual(f.usage().usage, original.usage);
  f.tight(undefined); const run = f.store.beginBookReviewSynthesis(f.lease), before = counts(f), frozen = f.usage();
  f.tight(limits(frozen.usage));
  assert.throws(() => f.store.importNextBookReviewLeaf(f.lease, run.id), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.deepEqual(counts(f), before); assert.deepEqual(f.usage().usage, frozen.usage);
  assert.equal(f.store.getBookReviewSynthesis(f.project.id, f.task.id).importedLeafCount, 0);
  assert.equal(f.store.listBookReviewAssessments(f.project.id, f.task.id).total, f.units.length);
  f.tight(undefined); assert.equal(f.store.importNextBookReviewLeaf(f.lease, run.id).run.importedLeafCount, 1);
});
