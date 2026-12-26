import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { synthesisFixture, adoptAll } from './helpers/book-review-synthesis-fixture.mjs';
import { sourceFixture, sourceSubmission, finishSource, drainSources, registerSourceCandidates } from './helpers/book-source-review-fixture.mjs';
import { assessment, finishIssue } from './helpers/book-issue-review-fixture.mjs';
import { aggregateSubmission, finishAggregate } from './helpers/book-aggregate-review-fixture.mjs';
import { metadata, seal } from './helpers/book-review-execution-fixture.mjs';
import { resumeDocumentFixture } from './helpers/book-review-document-fixture.mjs';
import { BookAggregateReviewPersistence } from '../dist/book-closure/aggregate-review-persistence.js';
import { bookRepairIssueTargets } from '../dist/book-closure/repair-target-persistence.js';
import { bookSourceReviewAuthority } from '../dist/book-closure/source-review-persistence.js';
import { loadBookReviewClosureLedger } from '../dist/book-closure/synthesis-persistence.js';
import { validateClosureInventoryAssessments } from '../dist/book-closure/inventory-assessment.js';
import { compileBookRepairTargetCommitment, compileBookRepairTargetDocument,
  verifyBookRepairTargetUniverse, verifyBookRepairTargetDocument } from '../dist/book-closure/repair-target-domain.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { hashText } from '../dist/core/validation.js';

const invalidBackup = error => error?.code === 'INVALID_BACKUP';
const invalidTargets = error => error?.code === 'BOOK_REPAIR_TARGET_INVALID';
const V5 = 'book-aggregate-review-scope-v5';
const aggregateRows = archive => archive.rows.book_review_work_scopes.filter(row => JSON.parse(row.payload).version === V5);
const evidenceTables = ['book_review_work_scopes', 'book_review_work_results', 'book_review_received_outputs',
  'book_review_requests', 'book_review_deliveries', 'billing_requests', 'billing_observations'];
const retained = archive => Object.fromEntries(evidenceTables.map(table => [table, archive.rows[table]]));
const tail = index => `目标尾标记-${String(index).padStart(3, '0')}-𠮷`;

/** Read-only inspection of the same production reconstruction used by the
 * parent. No SQL rows are created, edited or adopted outside the Store. */
function repairSource(f) {
  const db = new DatabaseSync(f.filename, { readOnly: true });
  try {
    // Historical source reconstruction requires one consistent read snapshot.
    // BEGIN on a read-only connection cannot manufacture or edit any rows.
    db.exec('BEGIN');
    return new BookAggregateReviewPersistence(db, { now: () => f.now,
      generation: () => f.lease.restorationGeneration, assertAvailable() {},
      adopted() { throw Error('read-only inspection must never adopt'); } }).repairSource(f.project.id, f.run.id);
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
}
function sourceFor(target) {
  return target.identity.kind === 'issue'
    ? { kind: 'issue', issue: target.value, ledgerHash: target.identity.ledgerHash, raw: target.raw }
    : { kind: 'concern', scopeId: target.identity.scopeId, resultId: target.identity.resultId, requestId: target.identity.requestId,
      index: target.identity.index, concern: target.value, raw: target.raw };
}

test('a real source candidate retains its producer through host registration, issue review and final repair-target reconstruction', { timeout: 60000 }, t => {
  const f = sourceFixture(t), input = f.prepareSource(), proposal = sourceSubmission(input, { propose: true });
  assert.equal(proposal.candidates.length, 1); proposal.candidates[0].question += ' 来源生产尾标记-𠮷';
  const produced = f.beginSource(input), result = finishSource(f, produced, proposal);
  drainSources(f, { propose: false });
  const before = f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items; assert.equal(before.length, 1); assert.equal(before[0].version, 1);
  const run = f.store.getBookReviewSynthesis(f.project.id, f.task.id), db = new DatabaseSync(f.filename, { readOnly: true });
  let originalTargets;
  try {
    db.exec('BEGIN'); const ledger = loadBookReviewClosureLedger(db, run), authority = bookSourceReviewAuthority(db, run, ledger);
    assert.equal(authority.version, 'closure-inventory-assessment-authority-v3');
    validateClosureInventoryAssessments(authority, run.basisHash, new Map(ledger.issues.map(issue => [issue.issueId, issue])));
    originalTargets = bookRepairIssueTargets(db, run, before, authority);
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
  assert.equal(originalTargets.length, 1); assert.deepEqual(originalTargets[0].issue, before[0]);
  assert.equal(originalTargets[0].raw.requestId, produced.request.id);
  const raw = f.store.getReceivedBookReviewOutput(f.project.id, produced.request.id);
  assert.equal(originalTargets[0].raw.outputHash, raw.hash); assert.equal(originalTargets[0].raw.argumentsHash, hashText(JSON.stringify(proposal)));
  const registered = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const batch = registered.rows.book_review_work_scopes.filter(row => row.purpose === 'source-register').map(row => JSON.parse(row.payload))
    .find(scope => scope.batch.mappings.some(mapping => mapping.issueId === before[0].issueId)); assert(batch);
  const mapping = batch.batch.mappings.find(mapping => mapping.issueId === before[0].issueId);
  assert.equal(mapping.producer.resultId, result.id); assert.equal(mapping.producer.resultHash, result.hash);
  assert.equal(mapping.producer.requestId, produced.request.id); assert.notEqual(batch.root.classification.requestId, produced.request.id);
  const classifiedRaw = f.store.getReceivedBookReviewOutput(f.project.id, batch.root.classification.requestId);
  assert.deepEqual(JSON.parse(classifiedRaw.raw.toolCalls[0].arguments).candidates, [], 'the compact classifier is not the candidate producer');

  let issueInput, issueRequest;
  for (;;) {
    const next = f.store.prepareNextBookIssueReview(f.lease, f.run.id); if (!next) break;
    issueInput = next; issueRequest = f.store.beginBookIssueReviewRequest(f.lease, { scopeId: issueInput.scopeId, metadata });
    assert.equal(issueInput.scope.issue.hash, before[0].hash); finishIssue(f, issueRequest, assessment(issueInput));
  }
  assert.equal(issueInput.scope.phase, 'decision');
  for (let count = 0; count < 100; count++) {
    const aggregate = f.store.prepareNextBookAggregateReview(f.lease, f.run.id); if (!aggregate) break;
    const started = f.store.beginBookAggregateReviewRequest(f.lease, { scopeId: aggregate.scopeId, metadata });
    finishAggregate(f, started, aggregateSubmission(aggregate)); assert(count < 99);
  }
  const repair = repairSource(f); assert(repair.targets); assert.equal(repair.targets.commitment.issueCount, 1);
  const target = repair.targets.targets.find(target => target.identity.kind === 'issue'); assert(target);
  assert.equal(target.identity.issueId, before[0].issueId); assert.equal(target.identity.version, 2);
  assert.equal(target.value.question, proposal.candidates[0].question); assert.equal(target.raw.requestId, issueRequest.request.id);
  assert.equal(f.store.getBookReviewRequest(f.project.id, target.raw.requestId).binding.input.scope.issue.hash, originalTargets[0].issue.hash);
  const compiled = compileBookRepairTargetDocument(repair.targets.commitment.basis, sourceFor(target));
  verifyBookRepairTargetDocument(repair.targets.commitment.basis, sourceFor(target), compiled.manifest, compiled.pages);
  const document = JSON.parse(compiled.pages.map(page => page.text).join(''));
  assert.deepEqual(document.value, target.value); assert.deepEqual(document.raw, target.raw);
  assert.equal(f.store.getBillingRequest(produced.request.id).outcome.status, 'succeeded');
  assert.equal(f.store.getBillingRequest(issueRequest.request.id).outcome.status, 'succeeded');
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

function largeTargetFixture(t) {
  // Explicitly allow every real leaf/source/issue/page/aggregate request. This
  // is a finite controlled execution, not a claim of free/unbounded inference.
  const budget = { maxRequests: 2500, maxTotalTokens: 1000000, unknownUsagePolicy: 'allow-with-request-cap' };
  let findings = 0;
  const makeFindings = request => {
      const range = request.binding.input.payload.ranges?.[0];
      if (!range || findings >= 129) return [];
      return Array.from({ length: Math.min(32, 129 - findings) }, () => {
        const index = findings++;
        return { kind: 'reader-promise', severity: 'concern', statement: `旧信中第 ${index} 个问题尚未回应。${tail(index)}`,
          evidence: [{ sourceId: range.candidateId, sourceHash: range.textHash, start: range.start,
            end: range.start + 2, quote: [...range.text].slice(0, 2).join('') }] };
      });
    };
  const f = synthesisFixture(t, { adopt: false, executionBudget: budget,
    sourceText: '她把旧信放进口袋，沿着河岸寻找船夫。'.repeat(320),
    readingLimits: { maxTextCodePoints: 80, maxPayloadCodePoints: 4000, maxPayloadBytes: 16000, maxRanges: 1 } });
  // The listing has a byte bound as well as its requested item count. Follow
  // its actual cursor rather than assuming limit:100 returns every unit.
  f.units = []; let offset = 0;
  for (;;) {
    const page = f.store.listBookReviewUnits(f.project.id, f.task.id, { offset, limit: 100 });
    f.units.push(...page.items); if (page.nextOffset === null) break; offset = page.nextOffset;
  }
  adoptAll(f, makeFindings);
  assert.equal(findings, 129); assert(f.units.filter(unit => unit.kind === 'prose').length >= 65);
  f.budget = budget; f.run = f.store.beginBookReviewSynthesis(f.lease);
  while (!f.store.importNextBookReviewLeaf(f.lease, f.run.id).done) {}
  let sourceMarker = 129;
  for (;;) {
    registerSourceCandidates(f);
    const input = f.store.prepareNextBookSourceReview(f.lease, f.run.id); if (!input) break;
    const submission = sourceSubmission(input);
    for (const candidate of submission.candidates) candidate.question += tail(sourceMarker++);
    finishSource(f, f.store.beginBookSourceReviewRequest(f.lease, { scopeId: input.scopeId, metadata }), submission);
  }
  let issueRequests = 0;
  for (;;) {
    const input = f.store.prepareNextBookIssueReview(f.lease, f.run.id); if (!input) break;
    finishIssue(f, f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata }), assessment(input)); issueRequests++;
  }
  assert(issueRequests >= 129, 'each actual issue crosses the issue-review request and adoption path');
  f.prepareAggregate = () => f.store.prepareNextBookAggregateReview(f.lease, f.run.id);
  f.beginAggregate = input => f.store.beginBookAggregateReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
  return f;
}

test('actual V5 review retains 129 issues and 65 distinct concern producers without echoing their IDs, including final-new and restored tails', { timeout: 600000 }, t => {
  const f = largeTargetFixture(t), seen = []; let producers = 0, reopened = false, restored = false;
  const baseline = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests;
  for (let ordinal = 0; ordinal < 500; ordinal++) {
    let input = f.prepareAggregate(); if (!input) break;
    assert.equal(input.scope.version, V5); assert(input.scope.targets.issueCount >= 129);
    assert(Buffer.byteLength(JSON.stringify(input.scope.targets)) < 1500);
    if (!reopened && producers === 20) {
      const expected = input;
      f.store.pauseBookReviewLease(f.lease, 'target-universe-reopen'); f.store.close(); f.store = f.open({ filename: f.filename });
      resumeDocumentFixture(f); input = f.prepareAggregate(); assert.deepEqual(input, expected); reopened = true;
    }
    if (!restored && producers === 40) {
      const expected = input;
      f.store.pauseBookReviewLease(f.lease, 'target-universe-backup');
      const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
      const filename = join(f.directory, 'restored-targets.sqlite'), target = f.open({ filename });
      target.restoreProjectBackup(seal(archive), { mode: 'import' });
      assert.deepEqual(retained(JSON.parse(target.exportProjectBackup(f.project.id))), retained(archive));
      f.store.close(); f.store = target; f.filename = filename;
      resumeDocumentFixture(f); input = f.prepareAggregate(); assert.deepEqual(input, expected); restored = true;
    }
    const final = input.scope.purpose === 'book-final';
    // The first two distinct paid producers deliberately submit identical text.
    const concerns = producers < 65 || final ? [{ title: final ? '终审最后新增目标' : '逐页保留的整体问题',
      detail: final ? '终审最后新增的目标同样必须进入修复全集。终审尾标记-𠮷'
        : producers < 2 ? '同样的措辞出自两个不同的真实评审结果。共享生产尾标记-𠮷'
          : `这一项不能因后续只提供有界摘要而消失。整体尾标记-${String(producers).padStart(3, '0')}-𠮷`,
      repair: 'revise', evidence: [] }] : [];
    const submission = aggregateSubmission(input, { verdict: 'needs-revision', existingFindings: [], concerns });
    const started = f.beginAggregate(input), saved = finishAggregate(f, started, submission);
    assert.equal(submission.version, 'book-aggregate-review-v3'); assert.equal(submission.existingFindings.length, 0);
    assert(Buffer.byteLength(JSON.stringify(input)) <= 120000); assert([...JSON.stringify(input)].length <= 60000);
    assert(Buffer.byteLength(JSON.stringify(started.request.binding)) <= 262144);
    assert(Buffer.byteLength(JSON.stringify(submission)) <= 64000); assert([...JSON.stringify(submission)].length <= 16000);
    if (concerns.length && !final) producers++;
    seen.push({ input, submission, saved, requestId: started.request.id });
    assert(ordinal < 499, 'fixed review scheduling must reach a final result');
  }
  assert(reopened); assert(restored); assert.equal(producers, 65);
  const final = seen.at(-1); assert.equal(final.input.scope.purpose, 'book-final');
  assert.equal(final.input.scope.targets.concernCount, 65);
  assert(final.input.scope.dependencies.every(dependency => dependency.concerns.length === 0 && dependency.findings.length === 0));
  const source = repairSource(f), universe = source.targets; assert(universe);
  assert.equal(universe.commitment.issueCount, source.issues.length); assert(source.issues.length >= 129);
  assert.equal(universe.commitment.concernCount, 66); assert.equal(source.concerns.length, 66);
  assert.equal(universe.commitment.count, source.issues.length + 66);
  const sources = universe.targets.map(sourceFor);
  verifyBookRepairTargetUniverse(universe.commitment.basis, sources, universe.commitment);
  assert.equal(source.decision.allowed, false);
  assert(source.decision.reasons.includes('CLOSURE_REVIEW_CONCERNS_UNRESOLVED'), JSON.stringify(source.decision));
  const issueTargets = universe.targets.filter(target => target.identity.kind === 'issue');
  for (let index = 0; index < 129; index++) assert(issueTargets.some(target => target.value.question.endsWith(tail(index))));
  assert(issueTargets.every(target => /目标尾标记-\d+-𠮷$/u.test(target.value.question)));
  const concernTargets = universe.targets.filter(target => target.identity.kind === 'concern');
  assert.equal(new Set(concernTargets.map(target => target.identity.resultId)).size, 66);
  const duplicates = concernTargets.filter(target => target.value.detail.endsWith('共享生产尾标记-𠮷'));
  assert.equal(duplicates.length, 2); assert.equal(duplicates[0].identity.hash, duplicates[1].identity.hash);
  assert.notEqual(duplicates[0].identity.scopeId, duplicates[1].identity.scopeId);
  assert.notEqual(duplicates[0].identity.resultId, duplicates[1].identity.resultId);
  assert.notEqual(duplicates[0].identity.requestId, duplicates[1].identity.requestId);
  assert(concernTargets.some(target => target.value.detail.endsWith('整体尾标记-064-𠮷')));
  const finalTarget = concernTargets.find(target => target.identity.resultId === final.saved.id); assert(finalTarget);
  assert(finalTarget.value.detail.endsWith('终审尾标记-𠮷'));
  for (const target of universe.targets) {
    const original = f.store.getReceivedBookReviewOutput(f.project.id, target.raw.requestId);
    assert.equal(original.id, target.raw.outputId); assert.equal(original.hash, target.raw.outputHash);
    const call = original.raw.toolCalls.find(call => call.id === target.raw.toolCallId); assert(call);
    assert.equal(hashText(call.arguments), target.raw.argumentsHash);
    const compiled = compileBookRepairTargetDocument(universe.commitment.basis, sourceFor(target));
    verifyBookRepairTargetDocument(universe.commitment.basis, sourceFor(target), compiled.manifest, compiled.pages);
    const canonical = JSON.parse(compiled.pages.map(page => page.text).join(''));
    assert.equal(canonical.representation, 'canonical-target-json'); assert.deepEqual(canonical.value, target.value);
    assert.deepEqual(canonical.raw, target.raw);
    assert.equal(f.store.getBillingRequest(target.raw.requestId).outcome.status, 'succeeded');
  }
  assert.throws(() => verifyBookRepairTargetUniverse(universe.commitment.basis, sources,
    compileBookRepairTargetCommitment(universe.commitment.basis, sources.slice(0, -1))), invalidTargets);
  const withoutFinal = sources.filter(target => target.kind !== 'concern' || target.resultId !== final.saved.id);
  assert.throws(() => verifyBookRepairTargetUniverse(universe.commitment.basis, sources,
    compileBookRepairTargetCommitment(universe.commitment.basis, withoutFinal)), invalidTargets);

  f.store.pauseBookReviewLease(f.lease, 'target-universe-final-backup');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const scopes = aggregateRows(archive);
  assert.equal(scopes.length, seen.length);
  assert(scopes.every(row => JSON.parse(row.payload).targets));
  const finalRow = archive.rows.book_review_work_results.find(row => row.id === final.saved.id); assert(finalRow);
  // Removing a producer or replacing its self-hashed adopted output still
  // cannot bypass the independent exact raw/binding/delivery proof.
  const removed = structuredClone(archive);
  removed.rows.book_review_work_results = removed.rows.book_review_work_results.filter(row => row.id !== duplicates[1].identity.resultId);
  assert.throws(() => f.store.inspectProjectBackup(seal(removed)), invalidBackup);
  const changed = structuredClone(archive), changedRow = changed.rows.book_review_work_results.find(row => row.id === final.saved.id);
  const changedOutput = JSON.parse(changedRow.payload); changedOutput.concerns[0].detail = '被替换的末项';
  changedRow.payload = JSON.stringify(changedOutput); changedRow.hash = hash(changedOutput);
  assert.throws(() => f.store.inspectProjectBackup(seal(changed)), invalidBackup);
  const filename = join(f.directory, 'restored-final-targets.sqlite'), target = f.open({ filename });
  target.restoreProjectBackup(seal(archive), { mode: 'import' });
  const recovered = repairSource({ ...f, store: target, filename });
  assert.deepEqual(recovered.targets, universe); assert.deepEqual(retained(JSON.parse(target.exportProjectBackup(f.project.id))), retained(archive));
  const progress = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id);
  assert.equal(progress.finalVerdict, 'needs-revision'); assert.equal(progress.gateAllowed, false);
  const usage = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage;
  assert.equal(usage.totalRequests, baseline + seen.length); assert(usage.totalRequests < f.budget.maxRequests);
  assert.deepEqual(target.getBookReviewExecutionProgress(f.project.id, f.task.id).usage, usage);
  t.diagnostic(JSON.stringify({ evidence: 'actual-controlled-v5-adoption-and-replay', issues: source.issues.length,
    concernProducerResults: 66, distinctConcernBodies: new Set(concernTargets.map(target => target.identity.hash)).size,
    aggregateRequests: seen.length, totalRequests: usage.totalRequests, finalPromptBytes: Buffer.byteLength(JSON.stringify(final.input)),
    finalOutputBytes: Buffer.byteLength(JSON.stringify(final.submission)), targetCommitment: universe.commitment.hash,
    limitation: 'aggregate/target execution only; not repair-planning or writer completion' }));
});
