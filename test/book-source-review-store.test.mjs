import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceFixture, sourceSubmission, finishSource, drainSources, registerSourceCandidates } from './helpers/book-source-review-fixture.mjs';
import { issueFixture, assessment, navigation, rawIssue, finishIssue, prepareIssueDecision, issueGrants } from './helpers/book-issue-review-fixture.mjs';
import { code, metadata, seal } from './helpers/book-review-execution-fixture.mjs';
import { hashNarrativeValue } from '../dist/narrative/planning.js';

function propose(input, criterion = 'narrative') {
  const grant = input.scope.grants[0], quote = [...grant.text].slice(0, 10).join('');
  return { ...sourceSubmission(input), candidates: [{ title: '原材料提出的创作检查', question: '原始材料中的安排是否在正文中得到执行？',
    rationale: '仅为机制夹具，不表示语义或文学评价已通过。', criterion,
    evidence: [{ grantId: grant.id, start: grant.start, end: grant.start + [...quote].length, quote }] }] };
}
function seedCandidate(f, criterion = 'narrative') {
  const first = f.prepareSource(); finishSource(f, f.beginSource(first), propose(first, criterion));
  drainSources(f); return f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items[0];
}
function forkPendingIssue(f, input) {
  const fork = { ...f, store: f.open() };
  fork.store.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' });
  const task = fork.store.getBookReviewTask(f.project.id, f.task.id);
  fork.store.configureBookReviewExecution(f.project.id, f.task.id, { connectionId: metadata.connectionId, budget: f.budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  fork.store.resumeBookReviewTask(f.project.id, f.task.id);
  fork.lease = fork.store.claimBookReviewTask(f.project.id, f.task.id);
  assert.deepEqual(fork.store.prepareNextBookIssueReview(fork.lease, f.run.id), input);
  return fork;
}
function rejectPaidIssue(f, input, submission, rejectionCode, retryCode) {
  const ledger = f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash;
  const heads = f.store.listBookReviewIssueHeads(f.project.id, f.run.id);
  const started = f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
  assert.throws(() => finishIssue(f, started, submission), code(rejectionCode));
  assert.equal(f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash, ledger);
  assert.deepEqual(f.store.listBookReviewIssueHeads(f.project.id, f.run.id), heads);
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, rawIssue(submission));
  assert.equal(f.store.getBillingRequest(started.request.id).status, 'succeeded');
  const paid = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage;
  assert.throws(() => f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata }), code(retryCode));
  assert.deepEqual(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage, paid);
  assert.deepEqual(f.store.prepareNextBookIssueReview(f.lease, f.run.id), input);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
}

test('all source parts and classifications run through actual adopted outputs without treating background as mandatory', t => {
  const f = sourceFixture(t), expected = f.store.getBookSourceReviewProgress(f.project.id, f.run.id).sourceCount;
  const head = seedCandidate(f);
  assert.equal(head.origin, 'author-explicit'); assert.equal(head.mandatory, false);
  assert.equal(head.evidence[0].kind, 'author-explicit'); assert.equal(head.version, 1);
  const progress = f.store.getBookSourceReviewProgress(f.project.id, f.run.id);
  assert.equal(progress.classifiedSources, expected); assert.equal(progress.partRequests, expected);
  assert.equal(progress.pendingScopeId, null); assert.equal(progress.unavailableSources, 0);
  assert.equal(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).issueCount, 1);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(archive.rows.book_review_source_decisions.length, expected);
  for (const row of archive.rows.book_review_source_decisions) {
    const decision = JSON.parse(row.payload); assert.equal(decision.version, 'book-source-decision-v2');
    assert.equal(decision.assessment.version, 'closure-inventory-assessment-v3');
    assert.equal(Object.hasOwn(decision.assessment, 'issueIds'), false);
    assert.equal(decision.receipt.submissionHash,
      archive.rows.book_review_work_results.find(value => value.scope_id === row.scope_id).hash);
  }
  const registrations = archive.rows.book_review_work_scopes.filter(row => row.purpose === 'source-register');
  assert(registrations.length > 0);
  for (const scope of registrations) {
    const { root, batch } = JSON.parse(scope.payload);
    assert.equal(scope.stage, 'host-import'); assert.equal(batch.rootHash, root.hash);
    assert.equal(root.mappingCount, root.candidateSet.count);
    assert(archive.rows.book_review_ledger_rounds.some(row => row.scope_id === scope.id));
    assert.equal(archive.rows.book_review_work_results.filter(row => row.scope_id === scope.id).length, 0);
    for (const mapping of batch.mappings) {
      const producer = archive.rows.book_review_work_results.find(row => row.id === mapping.producer.resultId);
      assert(producer); assert.equal(producer.hash, mapping.producer.resultHash); assert.equal(producer.request_id, mapping.producer.requestId);
      assert.equal(JSON.parse(producer.payload).candidates[mapping.producer.candidateIndex].title, head.title);
    }
  }
  const target = f.open(); target.restoreProjectBackup(JSON.stringify(archive), { mode: 'import' });
  assert.deepEqual(target.listBookReviewIssueHeads(f.project.id, f.run.id).items, [head]);
  assert.deepEqual(target.getBookSourceReviewProgress(f.project.id, f.run.id), progress);
});

test('a source-derived issue reopens exact author text and requires actual prose for resolution', t => {
  const f = sourceFixture(t); seedCandidate(f);
  let input = prepareIssueDecision(f);
  assert.equal(issueGrants(input)[0].kind, 'author-explicit');
  rejectPaidIssue(forkPendingIssue(f, input), input, assessment(input, { disposition: 'resolved' }),
    'CLOSURE_PROSE_EVIDENCE_REQUIRED', 'BOOK_REVIEW_ADOPTION_REQUIRED');
  assert.deepEqual(prepareIssueDecision(f), input);
  finishIssue(f, f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata }), navigation(input, 'search', { query: { query: '登上' } }));
  input = prepareIssueDecision(f);
  const prose = issueGrants(input).find(value => value.kind === 'prose'); assert.ok(prose);
  finishIssue(f, f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata }), assessment(input, { disposition: 'resolved',
    evidence: [{ grantId: prose.id, start: prose.start, end: prose.start + 2, quote: [...prose.text].slice(0, 2).join('') }] }));
  const head = f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items[0]; assert.equal(head.disposition, 'resolved');
  assert.equal(f.store.listBookReviewIssueHistory(f.project.id, f.run.id, head.issueId).total, 2);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('unsupported source criteria cannot be relabeled as prose-resolved by issue review', t => {
  const f = sourceFixture(t), head = seedCandidate(f, 'global-negative'); assert.equal(head.disposition, 'unavailable');
  const input = prepareIssueDecision(f); assert.equal(input.scope.reviewMode, 'unsupported');
  rejectPaidIssue(forkPendingIssue(f, input), input, assessment(input),
    'CLOSURE_REVIEW_PROOF_UNSUPPORTED', 'BOOK_REVIEW_RECOVERY_UNAVAILABLE');
  assert.deepEqual(prepareIssueDecision(f), input);
  finishIssue(f, f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata }), assessment(input, { disposition: 'unavailable' }));
  assert.equal(f.store.prepareNextBookIssueReview(f.lease, f.run.id), null);
  const current = f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items[0];
  assert.equal(current.issueId, head.issueId); assert.equal(current.version, 2); assert.equal(current.disposition, 'unavailable');
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('V2 issue pages and decision drain before new source review; mixed chronology replays with global ordinals', t => {
  const f = issueFixture(t), first = f.prepare();
  assert.throws(() => f.store.prepareNextBookSourceReview(f.lease, f.run.id), error => error.code === 'BOOK_REVIEW_PENDING_WORK');
  finishIssue(f, f.beginIssue(first), assessment(first));
  registerSourceCandidates(f);
  const source = f.store.prepareNextBookSourceReview(f.lease, f.run.id);
  assert.throws(() => f.prepare(), error => error.code === 'BOOK_REVIEW_PENDING_WORK');
  finishSource(f, f.store.beginBookSourceReviewRequest(f.lease, { scopeId: source.scopeId, metadata }), propose(source));
  drainSources(f);
  const added = f.prepare(); assert.ok(added.scope.issue.issueId.startsWith('source-issue-'));
  finishIssue(f, f.beginIssue(added), assessment(added));
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const scopes = archive.rows.book_review_work_scopes.filter(row => row.stage !== 'host-import').sort((a, b) => a.ordinal - b.ordinal);
  const firstSource = scopes.findIndex(scope => scope.stage === 'synthesis');
  assert.equal(firstSource, 3); assert(scopes.slice(0, firstSource).every(scope => scope.stage === 'issue-review'));
  assert.equal(JSON.parse(scopes[firstSource - 1].payload).phase, 'decision');
  assert.equal(scopes.at(-1).stage, 'issue-review');
  const target = f.open(); target.restoreProjectBackup(JSON.stringify(archive), { mode: 'import' });
  assert.deepEqual(target.listBookReviewIssueHeads(f.project.id, f.run.id), f.store.listBookReviewIssueHeads(f.project.id, f.run.id));
});

test('started V2 source work blocks every issue entry until all classifications and explicit zero-candidate seals complete', t => {
  const f = issueFixture(t), first = f.prepare(), issueRequest = f.beginIssue(first), reviewed = assessment(first);
  const adopted = finishIssue(f, issueRequest, reviewed);
  let classification;
  for (let count = 0; count < 100; count++) {
    registerSourceCandidates(f);
    const input = f.store.prepareNextBookSourceReview(f.lease, f.run.id); assert(input);
    finishSource(f, f.store.beginBookSourceReviewRequest(f.lease, { scopeId: input.scopeId, metadata }), sourceSubmission(input, { propose: false }));
    if (input.scope.purpose === 'source-classify') { classification = input; break; }
  }
  assert(classification); assert.equal(classification.scope.version, 'book-source-review-scope-v2'); assert.equal(classification.scope.candidateSet.count, 0);
  const unregistered = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(unregistered.rows.book_review_source_decisions.length, 0);
  assert.equal(unregistered.rows.book_review_work_scopes.filter(row => row.purpose === 'source-register').length, 0);
  const blocked = error => error?.code === 'BOOK_REVIEW_PENDING_WORK';
  assert.throws(() => f.store.prepareNextBookIssueReview(f.lease, f.run.id), blocked);
  assert.throws(() => f.store.beginBookIssueReviewRequest(f.lease, { scopeId: first.scopeId, metadata }), blocked);
  assert.throws(() => f.store.saveBookIssueReview(f.lease, issueRequest.request.id, reviewed), blocked);
  registerSourceCandidates(f);
  const sealed = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(sealed.rows.book_review_source_decisions.length, 1);
  const decision = JSON.parse(sealed.rows.book_review_source_decisions[0].payload);
  assert.equal(decision.registration.mappingCount, 0); assert.equal(decision.assessment.registration.lastBatchHash, null);
  assert.throws(() => f.store.prepareNextBookIssueReview(f.lease, f.run.id), blocked, 'the other sources are still unclassified');
  drainSources(f, { propose: false });
  assert.deepEqual(f.store.saveBookIssueReview(f.lease, issueRequest.request.id, reviewed), adopted);
  assert.equal(f.store.prepareNextBookIssueReview(f.lease, f.run.id), null);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('source decisions and dependency projections cannot be replaced even with recomputed archive hashes', t => {
  const f = sourceFixture(t); seedCandidate(f); const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  for (const [label, mutate] of [['completed nonempty registration seal', value => {
    const registered = value.rows.book_review_source_decisions.find(row => JSON.parse(row.payload).registration.mappingCount > 0); assert(registered);
    // A final zero-candidate decision may be absent in a legal paid partial
    // archive. A completed host registration batch requires its exact seal.
    value.rows.book_review_source_decisions = value.rows.book_review_source_decisions.filter(row => row.id !== registered.id);
  }], ['replacement disposition', value => {
    const row = value.rows.book_review_source_decisions.find(row => JSON.parse(row.payload).registration.mappingCount > 0); assert(row);
    const payload = JSON.parse(row.payload); assert.equal(payload.assessment.disposition, 'issues-linked'); payload.assessment.disposition = 'context-only';
    const { hash: _oldHash, ...body } = payload.assessment; payload.assessment.hash = hashNarrativeValue(body);
    payload.receipt.assessmentHashes = [payload.assessment.hash]; row.payload = JSON.stringify(payload); row.hash = hashNarrativeValue(payload);
  }], ['dependency projection', value => {
    const row = value.rows.book_review_work_scopes.find(row => row.stage === 'synthesis' && row.purpose === 'source-classify');
    const payload = JSON.parse(row.payload); payload.dependencies[0].summary = '替换材料解释'; row.payload = JSON.stringify(payload); row.hash = hashNarrativeValue(payload);
  }], ['missing zero-candidate seal before an actual successor', value => {
    const row = value.rows.book_review_source_decisions.find(row => JSON.parse(row.payload).registration.mappingCount === 0
      && value.rows.book_review_work_scopes.some(scope => scope.ordinal > value.rows.book_review_work_scopes.find(scope => scope.id === row.scope_id).ordinal));
    assert(row);
    value.rows.book_review_source_decisions = value.rows.book_review_source_decisions.filter(value => value.id !== row.id);
  }], ['nonempty seal outside its final host transaction', value => {
    const row = value.rows.book_review_source_decisions.find(row => JSON.parse(row.payload).registration.mappingCount > 0); assert(row);
    const rootHash = JSON.parse(row.payload).registration.hash;
    const lastBatch = value.rows.book_review_work_scopes.filter(scope => scope.purpose === 'source-register' && JSON.parse(scope.payload).root.hash === rootHash)
      .sort((a, b) => a.ordinal - b.ordinal).at(-1);
    assert(lastBatch); row.created_at = lastBatch.created_at + 1;
  }], ['actual raw producer', value => { value.rows.book_review_received_outputs = value.rows.book_review_received_outputs.filter(row =>
    JSON.parse(row.binding).stage !== 'synthesis'); }]]) {
    const changed = structuredClone(archive); mutate(changed);
    assert.throws(() => f.store.inspectProjectBackup(seal(changed)), error => error.code === 'INVALID_BACKUP', label);
  }
});

test('source adoption and independent zero or nonempty registration survive wall-clock rollback and restoration', t => {
  const f = sourceFixture(t), first = f.prepareSource(), firstRequest = f.beginSource(first);
  f.now = 9900;
  const firstResult = finishSource(f, firstRequest, sourceSubmission(first, { propose: false }));
  assert.equal(firstResult.createdAt, 9900);
  const emptyClassification = f.prepareSource(); assert.equal(emptyClassification.scope.purpose, 'source-classify');
  const emptyRequest = f.beginSource(emptyClassification);
  f.now = 9800; finishSource(f, emptyRequest, sourceSubmission(emptyClassification));
  f.now = 9700; assert.equal(registerSourceCandidates(f).registeredCandidates, 0);

  f.now = 9600;
  const next = f.prepareSource(); assert.equal(next.scope.purpose, 'source-part');
  const nextRequest = f.beginSource(next);
  f.now = 9500; finishSource(f, nextRequest, propose(next));
  let nonemptyClassification;
  for (let index = 0; index < 20; index++) {
    const input = f.prepareSource(); assert(input);
    if (input.scope.purpose === 'source-classify') { nonemptyClassification = input; break; }
    finishSource(f, f.beginSource(input), sourceSubmission(input));
  }
  assert(nonemptyClassification); assert.equal(nonemptyClassification.scope.candidateSet.count, 1);
  const nonemptyRequest = f.beginSource(nonemptyClassification);
  f.now = 9400; finishSource(f, nonemptyRequest, sourceSubmission(nonemptyClassification));
  f.now = 9300; assert.equal(registerSourceCandidates(f).registeredCandidates, 1);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const emptySeal = archive.rows.book_review_source_decisions.find(row => row.scope_id === emptyClassification.scopeId);
  const nonemptySeal = archive.rows.book_review_source_decisions.find(row => row.scope_id === nonemptyClassification.scopeId);
  const batch = archive.rows.book_review_work_scopes.find(row => row.purpose === 'source-register');
  assert.equal(archive.rows.book_review_work_scopes.find(row => row.id === first.scopeId).created_at, 10000);
  assert.equal(emptySeal.created_at, 9700); assert.equal(nonemptySeal.created_at, 9300); assert.equal(batch.created_at, 9300);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(JSON.stringify(archive)));

  f.now = 9200;
  const target = f.open(); target.restoreProjectBackup(JSON.stringify(archive), { mode: 'import' });
  const task = target.getBookReviewTask(f.project.id, f.task.id), runtime = target.getBookReviewRuntime(f.project.id, f.task.id);
  target.configureBookReviewExecution(f.project.id, f.task.id, { connectionId: metadata.connectionId, budget: runtime.policy.budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  target.resumeBookReviewTask(f.project.id, f.task.id);
  const lease = target.claimBookReviewTask(f.project.id, f.task.id), restored = { ...f, store: target, lease };
  drainSources(restored, { propose: false });
  const issue = prepareIssueDecision(restored); assert(issue);
  const started = target.beginBookIssueReviewRequest(lease, { scopeId: issue.scopeId, metadata });
  finishIssue(restored, started, assessment(issue, { disposition: 'unavailable' }));
  const after = target.exportProjectBackup(f.project.id);
  assert.doesNotThrow(() => target.inspectProjectBackup(after));
  const again = f.open(); again.restoreProjectBackup(after, { mode: 'import' });
  assert.equal(again.listBookReviewIssueHeads(f.project.id, f.run.id).items[0].disposition, 'unavailable');
});
