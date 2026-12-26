import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { bookSourceImageFixture } from './helpers/book-source-image-fixture.mjs';
import { visualCompletionFixture, visualNewText } from './helpers/book-visual-requirement-fixture.mjs';
import { NovelStore } from '../dist/core/store.js';
import { issueV1Fixture } from './helpers/book-issue-review-fixture.mjs';

const requirement = '正文中她的衣领必须采用参考图的蓝色；人物身份不由图片认定。';
const oldText = '她穿着红色衣领的外套，在渡口将旧信交还弟弟，当面说明迟到是为了救助伤者。弟弟收下信，两人登船离开。';

test('genuine V1 issue histories remain readable without acquiring independent visual review authority', t => {
  for (const state of ['partial', 'completed']) {
    const f = issueV1Fixture(t, state), before = JSON.parse(f.store.exportProjectBackup(f.project.id));
    assert(before.rows.book_review_work_scopes.filter(row => row.stage === 'issue-review')
      .every(row => JSON.parse(row.payload).version === 'book-issue-review-scope-v1'));
    const issue = f.store.listBookReviewIssueHeads(f.project.id, f.run.id, { limit: 100 }).items[0]; assert(issue);
    assert.equal(f.store.getBookIssueVisualEvidence(f.project.id, f.task.id,
      { issueId: issue.issueId, version: issue.version, hash: issue.hash }), null);
    assert.throws(() => f.store.getBookIssueVisualEvidence(f.project.id, f.task.id,
      { issueId: issue.issueId, version: issue.version, hash: '0'.repeat(64) }), error => error.code === 'BOOK_REVIEW_CURSOR_CHANGED');
    assert.deepEqual(JSON.parse(f.store.exportProjectBackup(f.project.id)).rows, before.rows,
      `${state}: browsing genuine historical scope cannot write, charge, or grant visual authority`);
  }
});

test('explicit author image requirements enter source review with the exact image and separately quoted author instruction', async t => {
  const f = await bookSourceImageFixture(t, { requirement, proseText: oldText });
  assert.equal(f.image.purpose, 'requirement');
  assert.equal(f.store.listAccepted(f.project.id)[0].text, oldText);
  const input = f.store.prepareNextBookSourceReview(f.lease, f.run.id);
  assert.equal(input.scope.source.requiresPixels, true);
  assert(input.scope.visualRequirement, 'an explicit visual requirement must not collapse into image context-only coverage');
  const visual = input.scope.visualRequirement;
  assert.equal(visual.version, 'book-visual-requirement-v1');
  assert.deepEqual(visual.image, input.scope.visual);
  assert.deepEqual(visual.image.source, { materialId: f.image.materialId, version: f.image.version, hash: f.image.hash });
  assert.equal(visual.author.purpose, 'requirement');
  assert.equal(visual.author.reference.description, requirement);
  assert(input.scope.grants.some(grant => grant.text === requirement), 'the author instruction is a separate exact source grant');
});

test('an explicit image requirement crosses actual source and prose review, repair and fresh manuscript review before parent completion', { timeout: 1800000 }, async t => {
  const f = await visualCompletionFixture(t), completed = await f.run();
  assert.equal(completed.status, 'completed', completed.reason);
  assert.equal(completed.step.kind, 'review'); assert.notEqual(completed.step.childId, f.reviewId);
  assert.equal(f.store.listAccepted(f.project.id)[0].text, visualNewText);
  assert.notEqual(f.store.listAccepted(f.project.id)[0].candidateId, f.originalCandidate.id);
  const oldTask = f.store.getBookReviewTask(f.project.id, f.reviewId), freshTask = f.store.getBookReviewTask(f.project.id, completed.step.childId);
  assert.equal(oldTask.current, false); assert.equal(freshTask.current, true); assert.notEqual(freshTask.basis.basisHash, oldTask.basis.basisHash);
  const decisions = f.actual.filter(item => item.input.scope?.visualRequirement && item.submission.action === 'assess');
  const oldDecision = decisions.find(item => item.input.scope.taskId === f.reviewId), newDecision = decisions.find(item => item.input.scope.taskId === freshTask.id);
  assert(oldDecision && newDecision); assert.equal(oldDecision.submission.disposition, 'open'); assert.equal(newDecision.submission.disposition, 'resolved');
  assert.equal(oldDecision.submission.visualAssessment.relation, 'conflicts'); assert.equal(newDecision.submission.visualAssessment.relation, 'matches');
  assert(oldDecision.submission.evidence.some(ref => ref.quote.includes('红色衣领')));
  assert(newDecision.submission.evidence.some(ref => ref.quote.includes('蓝色衣领')));
  assert.deepEqual(oldDecision.input.scope.visualRequirement.image, newDecision.input.scope.visualRequirement.image);
  const work = f.actual.filter(item => item.input.scope?.visualRequirement && item.submission.version === 'book-repair-work-v1');
  assert(work.some(item => item.input.scope.stage === 'apply' && item.submission.status === 'changed'));
  assert(work.some(item => item.input.scope.stage === 'verify' && item.submission.visualAssessment?.relation === 'matches'));
  assert(work.every(item => item.imageCount === 1));
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const sourceRegistration = archive.rows.book_review_work_scopes.filter(row => row.purpose === 'source-register').map(row => JSON.parse(row.payload));
  assert(sourceRegistration.some(scope => JSON.stringify(scope).includes('"reviewMode":"visual"')));
  const beforeBrowsing = Object.fromEntries(['book_review_requests', 'book_review_work_scopes', 'book_review_work_results', 'model_requests', 'billing_requests'].map(table => [table, archive.rows[table].length]));
  for (const [task, decision, current] of [[oldTask, oldDecision, false], [freshTask, newDecision, true]]) {
    const run = f.store.getBookReviewSynthesis(f.project.id, task.id), issue = f.store.listBookReviewIssueHeads(f.project.id, run.id, { limit: 100 }).items.find(item => item.issueId === decision.input.scope.issue.issueId);
    assert(issue);
    const evidence = f.store.getBookIssueVisualEvidence(f.project.id, task.id, { issueId: issue.issueId, version: issue.version, hash: issue.hash });
    assert(evidence); assert.equal(evidence.binding.current, current); assert.equal(evidence.reviews.length, 1);
    assert.equal(evidence.reviews[0].assessment.relation, current ? 'matches' : 'conflicts');
    assert(evidence.reviews[0].evidence.some(ref => ref.quote.includes(current ? '蓝色衣领' : '红色衣领')));
    assert.throws(() => f.store.getBookIssueVisualEvidence(f.project.id, task.id, { issueId: issue.issueId, version: issue.version, hash: '0'.repeat(64) }), error => error.code === 'BOOK_REVIEW_CURSOR_CHANGED');
  }
  const afterBrowsing = JSON.parse(f.store.exportProjectBackup(f.project.id));
  for (const [table, count] of Object.entries(beforeBrowsing)) assert.equal(afterBrowsing.rows[table].length, count, `human evidence browsing cannot create ${table}`);
  const freshRun = f.store.getBookReviewSynthesis(f.project.id, freshTask.id);
  assert.equal(f.store.getBookAggregateReviewProgress(f.project.id, freshRun.id).gateAllowed, true);
  const filename = join(f.directory, 'visual-requirement-complete.json'); writeFileSync(filename, JSON.stringify(archive));
  await f.store.inspectProjectBackupFile(filename, f.backupOptions);
  const restored = f.open(); await restored.restoreProjectBackupFile(filename, { mode: 'import' }, f.backupOptions);
  assert.equal(restored.getBookCompletion(f.project.id, completed.id).status, 'paused');
  assert.equal(restored.getBookCompletion(f.project.id, completed.id).reason, 'book-completion-restored');
  assert.equal(restored.getBookAggregateReviewProgress(f.project.id, freshRun.id).gateAllowed, true);
  const roundTrip = JSON.parse(restored.exportProjectBackup(f.project.id));
  for (const table of ['book_review_requests', 'book_review_received_outputs', 'book_review_deliveries', 'book_review_work_results',
    'book_review_issue_versions', 'book_review_ledger_rounds', 'book_repair_work_scopes', 'book_repair_work_results', 'model_requests', 'billing_requests'])
    assert.deepEqual(roundTrip.rows[table], archive.rows[table], `${table} retains every paid/adopted original`);
  t.diagnostic(`${f.actual.length} actual scoped requests; ${decisions.length} independent visual issue decisions; ${work.length} visual repair pages; exact image and old/new prose retained after restore.`);
});

// A failed final test assertion must not trigger hundreds of new requests.
// This explicit mode rechecks the saved genuine execution, without generating
// scopes or substituting a fabricated completed archive.
if (process.env.NOVEL_VISUAL_REQUIREMENT_REPLAY) test('saved visual requirement completion retains its exact paid evidence and passed gate after restore', async t => {
  const filename = process.env.NOVEL_VISUAL_REQUIREMENT_REPLAY, archive = JSON.parse(readFileSync(filename, 'utf8'));
  const directory = mkdtempSync(join(tmpdir(), 'novel-visual-restore-')), store = new NovelStore(':memory:'); t.after(() => store.close());
  const parent = archive.rows.book_completion_tasks[0]; assert.equal(parent.status, 'completed');
  const steps = archive.rows.book_completion_steps.filter(row => row.task_id === parent.id).sort((a, b) => a.ordinal - b.ordinal);
  assert.deepEqual(steps.map(row => row.kind), ['review', 'write', 'review']);
  const fresh = archive.rows.book_review_closure_runs.find(row => row.task_id === steps.at(-1).child_id); assert(fresh);
  await store.inspectProjectBackupFile(filename, { scratchDirectory: directory });
  await store.restoreProjectBackupFile(filename, { mode: 'import' }, { scratchDirectory: directory });
  const restored = store.getBookCompletion(archive.projectId, parent.id);
  assert.equal(restored.status, 'paused'); assert.equal(restored.reason, 'book-completion-restored');
  assert.equal(restored.usage.pendingRequests, 0); assert.equal(restored.usage.unknownRequests, 0);
  assert.equal(store.getBookAggregateReviewProgress(archive.projectId, fresh.id).gateAllowed, true);
  assert.equal(store.listAccepted(archive.projectId)[0].text, visualNewText);
  for (const [step, relation, text] of [[steps[0], 'conflicts', '红色衣领'], [steps.at(-1), 'matches', '蓝色衣领']]) {
    const run = store.getBookReviewSynthesis(archive.projectId, step.child_id);
    const issue = store.listBookReviewIssueHeads(archive.projectId, run.id, { limit: 100 }).items.find(value => value.title === '衣领配色应符合图片要求'); assert(issue);
    const proof = store.getBookIssueVisualEvidence(archive.projectId, step.child_id, { issueId: issue.issueId, version: issue.version, hash: issue.hash }); assert(proof);
    assert.equal(proof.reviews[0].assessment.relation, relation); assert(proof.reviews[0].evidence.some(value => value.quote.includes(text)));
  }
  const roundTrip = JSON.parse(store.exportProjectBackup(archive.projectId));
  for (const table of ['book_review_requests', 'book_review_received_outputs', 'book_review_deliveries', 'book_review_work_results',
    'book_review_issue_versions', 'book_review_ledger_rounds', 'book_repair_work_scopes', 'book_repair_work_results', 'model_requests', 'billing_requests'])
    assert.deepEqual(roundTrip.rows[table], archive.rows[table], `${table}: genuine original, adoption and accounting survive`);
  t.diagnostic(`${restored.usage.totalRequests} parent requests retained; both visual decisions and passed fresh-manuscript gate restored; parent safely paused; no model calls.`);
});
