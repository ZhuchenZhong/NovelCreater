import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fixture, metadata, outcome, leaf, rawFor, finish, deliver, seal, code } from './helpers/book-review-execution-fixture.mjs';
import { validateBookReaderInput, validateBookReaderSubmission } from '../dist/book-closure/reader-domain.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';

function readerFixture(t, maxRequests = 30) {
  const f = fixture(t, { maxRequests, unknownUsagePolicy: 'allow-with-request-cap' });
  const prose = f.units.filter(unit => unit.kind === 'prose');
  finish(f, f.begin(prose[0]));
  f.unit = prose[1]; f.readId = f.read(f.unit).receipt.id;
  f.prepare = () => f.store.prepareBookReader(f.lease, f.readId);
  f.beginReader = input => f.store.beginBookReaderRequest(f.lease, { scopeId: input.scopeId, metadata });
  return f;
}
const action = (input, detail) => ({ version: 'book-reader-action-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, ...detail });
const readerRaw = submission => ({ protocol: 'openai-completions', terminal: 'tool_calls', text: '',
  toolCalls: [{ id: 'reader-command', name: 'submit_book_reader', arguments: JSON.stringify(submission) }] });
function receive(f, started, submission) {
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, readerRaw(submission));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
}
function adopt(f, input, submission) {
  const started = f.beginReader(input); receive(f, started, submission);
  return { started, result: f.store.saveBookReaderResult(f.lease, started.request.id, submission) };
}
function assess(input, evidence = []) {
  return action(input, { action: 'assess', assessment: { version: 'book-review-leaf-v1', unitId: input.scope.unitId, unitHash: input.scope.unitHash,
    view: 'reader-sequential', status: 'assessed', summary: '已经核对前文原句；只是当前阅读单元的机制夹具。',
    findings: evidence.length ? [{ kind: 'continuity', severity: 'note', statement: '旧信在此前正文中确实出现。', evidence }] : [], sourceAssessments: [] } });
}
function resume(f, store = f.store) {
  const task = store.getBookReviewTask(f.project.id, f.task.id);
  store.configureBookReviewExecution(f.project.id, f.task.id, { ...f.config, expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  store.resumeBookReviewTask(f.project.id, f.task.id);
  const lease = store.claimBookReviewTask(f.project.id, f.task.id);
  const read = store.retrieveBookReviewUnit(lease, { callId: `fresh-reader-${lease.fence}-${lease.restorationGeneration}`, unitId: f.unit.id });
  return { lease, readId: read.receipt.id };
}

test('real reader commands persist ordered source recall and only a delivered final action creates the leaf projection', t => {
  const f = readerFixture(t), initial = f.prepare();
  assert.equal(initial.scope.round, 0); assert.equal(initial.scope.recall, null);
  assert.equal(initial.scope.current.version, 'book-reader-current-v1');
  assert.equal(Object.hasOwn(initial.scope.current, 'canonRevision'), false);
  assert.equal(Object.hasOwn(initial.scope.current, 'manifestHash'), false);
  for (const futureMetadata of [{ canonRevision: 999 }, { manifestHash: 'a'.repeat(64) }]) {
    const extended = structuredClone(initial); Object.assign(extended.scope.current, futureMetadata);
    extended.scopeHash = hashNarrativeValue(extended.scope); extended.scopeId = `reader-scope-${extended.scopeHash}`;
    assert.throws(() => validateBookReaderInput(extended), code('BOOK_READER_INPUT_INVALID'));
  }
  assert.ok(initial.scope.previousReaderNote); assert.deepEqual(f.prepare(), initial);
  const first = f.store.listBookReviewSources(f.project.id, f.task.id).items[0];
  const evidence = { sourceId: first.candidateId, sourceHash: first.textHash, start: 0, end: 2, quote: '𠮷她' };
  assert.ok(initial.scope.current.ranges.every(range => range.start >= 80));
  assert.throws(() => validateBookReaderSubmission(assess(initial, [evidence]), initial), code('BOOK_READER_EVIDENCE_INVALID'));
  const before = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id);
  const searched = adopt(f, initial, action(initial, { action: 'search', summary: '查找先前登船的原句。', query: { query: '𠮷她' } }));
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).assessedUnits, before.assessedUnits);
  const second = f.prepare(); assert.equal(second.scope.round, 1);
  assert.equal(second.scope.previousStep.resultId, searched.result.id); assert.equal(second.scope.previousStep.hash, searched.result.hash);
  assert.equal(second.scope.recall.version, 'book-reader-evidence-search-v1');
  assert.deepEqual(second.scope.current, initial.scope.current);
  const read = adopt(f, second, action(second, { action: 'read', summary: '精确回读此前两个码点。',
    ranges: [{ candidateId: first.candidateId, textHash: first.textHash, start: 0, end: 2 }] }));
  const third = f.prepare(); assert.equal(third.scope.round, 2);
  assert.equal(third.scope.previousStep.resultId, read.result.id);
  assert.equal(third.scope.recall.windows[0].grant.text, '𠮷她');
  const final = adopt(f, third, assess(third, [evidence]));
  const progress = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id);
  assert.equal(progress.assessedUnits, before.assessedUnits + 1); assert.equal(progress.usage.totalRequests, before.usage.totalRequests + 3);
  const projection = f.store.listBookReviewAssessments(f.project.id, f.task.id).items.find(item => item.unitId === f.unit.id);
  assert.equal(projection.requestId, final.started.request.id); assert.deepEqual(projection.assessment, final.result.submission.assessment);
  assert.deepEqual(f.store.saveBookReaderResult(f.lease, final.started.request.id, final.result.submission), final.result);
  f.store.pauseBookReviewLease(f.lease, 'reader-finished-unit');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(archive.rows.book_reader_scopes.length, 3); assert.equal(archive.rows.book_reader_results.length, 3);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(archive)));
  const restored = f.open(); restored.restoreProjectBackup(seal(archive), { mode: 'import' });
  assert.deepEqual(restored.listBookReviewAssessments(f.project.id, f.task.id).items.find(item => item.unitId === f.unit.id), projection);
  for (const change of [
    a => { a.rows.book_reader_results.splice(0, 1); },
    a => { a.rows.book_reader_scopes[1].ordinal = 7; },
    a => { a.rows.book_review_received_outputs = a.rows.book_review_received_outputs.filter(row => row.request_id !== searched.started.request.id); },
    a => { a.rows.book_review_deliveries = a.rows.book_review_deliveries.filter(row => row.request_id !== read.started.request.id); },
    a => { a.rows.book_review_assessments = a.rows.book_review_assessments.filter(row => row.request_id !== final.started.request.id); },
  ]) {
    const forged = structuredClone(archive); change(forged);
    assert.throws(() => f.store.inspectProjectBackup(seal(forged)), code('INVALID_BACKUP'));
  }
  Object.assign(f, resume(f));
  for (const unit of f.units.filter(unit => unit.ordinal > f.unit.ordinal)) {
    if (unit.kind === 'prose') {
      const input = f.store.prepareBookReader(f.lease, f.read(unit).receipt.id);
      adopt(f, input, assess(input));
    } else finish(f, f.begin(unit));
  }
  const adopted = f.store.listBookReviewAssessments(f.project.id, f.task.id).items;
  assert.equal(adopted.length, f.units.length);
  const requestsBeforeImport = f.store.listBillingRequests().summary.totalRequests;
  const run = f.store.beginBookReviewSynthesis(f.lease);
  while (!f.store.importNextBookReviewLeaf(f.lease, run.id).done) {}
  const synthesis = f.store.getBookReviewSynthesisProgress(f.project.id, run.id);
  const findings = adopted.flatMap(item => item.assessment.findings);
  assert.equal(synthesis.hostImportFinished, true); assert.equal(synthesis.issueCount, findings.length);
  const issues = f.store.listBookReviewIssueHeads(f.project.id, run.id, { limit: 100 }).items;
  assert.deepEqual(issues.map(issue => issue.question).sort(), findings.map(finding => finding.statement).sort());
  assert.equal(issues.length, 1);
  assert.equal(issues[0].origin, 'inferred-from-prose');
  assert.deepEqual(issues[0].evidence.map(item => ({ sourceId: item.sourceId, sourceHash: item.textHash,
    start: item.start, end: item.end, quote: item.quote })), [evidence]);
  assert.equal(f.store.listBillingRequests().summary.totalRequests, requestsBeforeImport);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('closed paid navigation recovers once under a successor while restored history cannot repurchase it or reset the task budget', t => {
  const f = readerFixture(t, 2), input = f.prepare(), started = f.beginReader(input);
  const submission = action(input, { action: 'search', summary: '返回前文核对旧信。', query: { query: '信' } });
  receive(f, started, submission);
  const oldLease = f.lease, bill = f.store.getBillingRequest(started.request.id), raw = f.store.getReceivedBookReviewOutput(f.project.id, started.request.id);
  f.store.pauseBookReviewLease(f.lease, 'closed-navigation-before-adoption');
  const archive = f.store.exportProjectBackup(f.project.id), imported = f.open(); imported.restoreProjectBackup(archive, { mode: 'import' });
  const importedOwner = resume(f, imported), importedInput = imported.prepareBookReader(importedOwner.lease, importedOwner.readId);
  assert.deepEqual(importedInput, input);
  assert.throws(() => imported.getBookReviewRecoverableResult(importedOwner.lease, { readerScopeId: input.scopeId }), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.throws(() => imported.beginBookReaderRequest(importedOwner.lease, { scopeId: input.scopeId, metadata }), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  Object.assign(f, resume(f)); assert.deepEqual(f.prepare(), input, 'The pending scope keeps its original receipt identity after a fresh retrieval.');
  assert.throws(() => f.store.saveBookReaderResult(oldLease, started.request.id, submission), code('BOOK_REVIEW_LEASE_LOST'));
  assert.throws(() => f.store.saveBookReaderResult(f.lease, started.request.id, submission), code('BOOK_REVIEW_LEASE_LOST'));
  const target = { readerScopeId: input.scopeId };
  assert.equal(f.store.getBookReviewRecoverableResult(f.lease, target).kind, 'reader');
  const recovered = f.store.adoptRecoveredBookReviewResult(f.lease, target); assert.deepEqual(recovered.submission, submission);
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).assessedUnits, 1);
  const next = f.prepare(); assert.equal(next.scope.round, 1); assert.equal(next.scope.readId, input.scope.readId);
  assert.throws(() => f.beginReader(next), code('MODEL_BUDGET_EXCEEDED'));
  assert.equal(f.store.listBookReviewRequests(f.project.id, f.task.id).total, 2);
  assert.deepEqual(f.store.getBillingRequest(started.request.id), bill); assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id), raw);
  f.store.pauseBookReviewLease(f.lease, 'navigation-budget-reached');
  const completedArchive = f.store.exportProjectBackup(f.project.id), restored = f.open(); restored.restoreProjectBackup(completedArchive, { mode: 'import' });
  const restoredOwner = resume(f, restored);
  assert.deepEqual(restored.prepareBookReader(restoredOwner.lease, restoredOwner.readId), next);
  assert.throws(() => restored.beginBookReaderRequest(restoredOwner.lease, { scopeId: next.scopeId, metadata }), code('MODEL_BUDGET_EXCEEDED'));
  assert.equal(restored.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, 2);

  const displaced = readerFixture(t, 4), beforeScope = displaced.store.exportProjectBackup(displaced.project.id);
  const displacedInput = displaced.prepare(), paid = displaced.beginReader(displacedInput);
  receive(displaced, paid, action(displacedInput, { action: 'search', summary: '先前已支付的原文检索。', query: { query: '信' } }));
  const retainedBill = displaced.store.getBillingRequest(paid.request.id);
  const retainedRaw = displaced.store.getReceivedBookReviewOutput(displaced.project.id, paid.request.id);
  displaced.store.pauseBookReviewLease(displaced.lease, 'restore-before-reader-scope');
  displaced.store.restoreProjectBackup(beforeScope, { mode: 'replace',
    expectedProjectFingerprint: displaced.store.getRestoration(displaced.project.id).fingerprint });
  Object.assign(displaced, resume(displaced));
  const requestsBeforeRefusal = displaced.store.listBillingRequests().summary.totalRequests;
  assert.throws(() => displaced.prepare(), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.throws(() => displaced.store.getBookReviewRecoverableResult(displaced.lease, { unitId: displaced.unit.id }), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.throws(() => displaced.store.adoptRecoveredBookReviewResult(displaced.lease, { unitId: displaced.unit.id }), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
  assert.equal(displaced.store.listBillingRequests().summary.totalRequests, requestsBeforeRefusal);
  assert.deepEqual(displaced.store.getBillingRequest(paid.request.id), retainedBill);
  assert.deepEqual(displaced.store.getReceivedBookReviewOutput(displaced.project.id, paid.request.id), retainedRaw);
  const replaced = JSON.parse(displaced.store.exportProjectBackup(displaced.project.id));
  assert.deepEqual(replaced.rows.book_reader_scopes, []); assert.deepEqual(replaced.rows.book_reader_results, []);
  assert.equal(displaced.store.getBookReviewExecutionProgress(displaced.project.id, displaced.task.id).usage.totalRequests, 2);
  assert.doesNotThrow(() => displaced.store.inspectProjectBackup(seal(replaced)));
});

test('genuine earlier V1 leaf history retains its original bindings and assessments after reader schema migration', t => {
  const f = fixture(t), provenance = JSON.parse(readFileSync(new URL('./helpers/book-issue-review-v1-golden-provenance.json', import.meta.url), 'utf8'));
  const entry = provenance.archives.find(item => item.state === 'completed');
  const original = readFileSync(new URL(`./helpers/${entry.file.split('/').at(-1)}`, import.meta.url), 'utf8');
  assert.equal(createHash('sha256').update(original).digest('hex'), entry.archiveFileSha256);
  const saved = JSON.parse(original), restored = f.open(); restored.restoreProjectBackup(original, { mode: 'import' });
  const after = JSON.parse(restored.exportProjectBackup(provenance.projectId));
  const v1 = rows => rows.filter(row => JSON.parse(row.binding).version === 'book-review-request-v1');
  assert.equal(v1(saved.rows.book_review_requests).length, 4);
  assert.deepEqual(v1(after.rows.book_review_requests), v1(saved.rows.book_review_requests));
  assert.deepEqual(after.rows.book_review_assessments, saved.rows.book_review_assessments);
  assert.deepEqual(after.rows.book_reader_scopes, []); assert.deepEqual(after.rows.book_reader_results, []);

  const legacy = readerFixture(t), pending = legacy.begin(legacy.unit), assessment = leaf(pending.request);
  deliver(legacy, pending); legacy.store.recordReceivedBookReviewOutput(pending.ticket, rawFor(assessment));
  legacy.store.settleBookReviewRequest(pending.ticket, outcome); legacy.store.closeBookReviewRequest(pending.ticket);
  assert.throws(() => legacy.prepare(), code('BOOK_REVIEW_ADOPTION_REQUIRED'));
  assert.deepEqual(JSON.parse(legacy.store.exportProjectBackup(legacy.project.id)).rows.book_reader_scopes, []);
  const recovered = legacy.store.adoptRecoveredBookReviewResult(legacy.lease, { unitId: legacy.unit.id });
  assert.deepEqual(recovered.submission, assessment);
  assert.equal(legacy.store.listBillingRequests().summary.totalRequests, 2);

  const unavailable = readerFixture(t), rejected = unavailable.begin(unavailable.unit);
  finish(unavailable, rejected, leaf(rejected.request, { status: 'unavailable' }));
  assert.throws(() => unavailable.prepare(), code('BOOK_REVIEW_ALREADY_ASSESSED'));
  const unchanged = unavailable.store.exportProjectBackup(unavailable.project.id);
  assert.deepEqual(JSON.parse(unchanged).rows.book_reader_scopes, []);
  assert.doesNotThrow(() => unavailable.store.inspectProjectBackup(unchanged));
});
