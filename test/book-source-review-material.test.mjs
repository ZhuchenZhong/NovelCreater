import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/validation.js';
import { metadata, seal } from './helpers/book-review-execution-fixture.mjs';
import { sourceMaterialFixture as materialFixture } from './helpers/book-source-review-material-fixture.mjs';
import { sourceSubmission, finishSource, registerSourceCandidates } from './helpers/book-source-review-fixture.mjs';
import { resumeDocumentFixture } from './helpers/book-review-document-fixture.mjs';
import { assessment, navigation, finishIssue, issueGrants } from './helpers/book-issue-review-fixture.mjs';
import { compileBookSourceCandidateCommitment, verifyBookSourceCandidateDocument } from '../dist/book-closure/source-candidate-domain.js';
import { collectBookSourceReviewV2FreshCandidates } from '../dist/book-closure/source-review-domain.js';
import { bookSourceReviewAuthority } from '../dist/book-closure/source-review-persistence.js';
import { loadBookReviewClosureLedger } from '../dist/book-closure/synthesis-persistence.js';
import { validateClosureInventoryAssessments } from '../dist/book-closure/inventory-assessment.js';

const left = '作者明确要求：沈澄最终须亲手交还', right = '旧信，并且当面对弟弟说明迟到原因。';
const authorText = '景'.repeat(8000 - [...left].length) + left + right;
const chapterThree = '到岸以后，沈澄亲手把旧信交还弟弟，当面说明迟到原因是救助船上的伤者。';


function quote(input, text) {
  for (const grant of input.scope.grants) {
    const units = [...grant.text], sought = [...text];
    for (let index = 0; index + sought.length <= units.length; index++) if (units.slice(index, index + sought.length).join('') === text)
      return { grantId: grant.id, start: grant.start + index, end: grant.start + index + sought.length, quote: text };
  }
  return null;
}

test('real material-backed design recovers two-fragment author requirement despite old context, then checks chapter three and replays', { timeout: 120000 }, t => {
  const f = materialFixture(t), inputs = [], partials = [], parentResults = []; let rejectedOmission = false, combinedProducer = null;
  for (;;) {
    registerSourceCandidates(f);
    const input = f.store.prepareNextBookSourceReview(f.lease, f.run.id); if (!input) break;
    inputs.push(input); assert.equal(input.scope.version, 'book-source-review-scope-v2');
    let output = sourceSubmission(input, { propose: false });
    if (input.scope.purpose === 'source-part' && input.scope.source.kind === 'author-text-fragment') {
      const fragment = quote(input, '沈澄最终须亲手交还') ?? quote(input, '当面对弟弟说明迟到原因');
      if (fragment) {
        output.candidates.push({ title: fragment.quote.includes('交还') ? '亲手归还' : '当面说明', question: `正文是否回应原句“${fragment.quote}”？`,
          rationale: '此要求来自当前完整原件的精确窗口，旧摘要曾遗漏。', criterion: 'narrative', evidence: [fragment] });
        partials.push({ input, evidence: fragment });
      }
    }
    if (!combinedProducer && input.scope.purpose === 'source-reduce' && input.scope.candidatePage && input.scope.source.kind === 'author-text-source') {
      // A new cross-fragment proposal is allowed only in a real page request
      // that carries both exact author grants. The compact classification cannot
      // manufacture this evidence from summaries or remembered prior pages.
      const first = quote(input, '沈澄最终须亲手交还'), second = quote(input, '当面对弟弟说明迟到原因');
      assert.ok(first); assert.ok(second);
      output.candidates.push({ title: '跨片段的完整归还要求', question: '沈澄是否亲手交还旧信，并当面对弟弟说明迟到原因？',
        rationale: '联合两个实际原片段，保留各自引文及已有候选。', criterion: 'narrative', evidence: [first, second] });
    }
    if (input.scope.purpose === 'source-classify' && input.scope.source.kind === 'author-text-source') {
      assert.equal(input.scope.source.requiresIssue, true); assert.equal(input.scope.candidateSet.count, 3);
      assert.deepEqual(input.scope.grants, []); assert.equal(input.scope.candidatePage, null); assert.deepEqual(output.candidates, []);
      const wrong = { ...output, status: 'assessed', classification: 'context-only',
        candidateSet: compileBookSourceCandidateCommitment(input.scope.candidateSet.basis, []) };
      // Branch before purchase: an invalid paid classification still owns its scope.
      const branch = { ...f, store: f.open(), budget: f.store.getBookReviewRuntime(f.project.id, f.task.id).policy.budget };
      branch.store.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' });
      resumeDocumentFixture(branch);
      assert.deepEqual(branch.store.prepareNextBookSourceReview(branch.lease, f.run.id), input);
      const begin = () => branch.store.beginBookSourceReviewRequest(branch.lease, { scopeId: input.scopeId, metadata });
      const failed = begin();
      assert.throws(() => finishSource(branch, failed, wrong), error => error.code === 'BOOK_SOURCE_REVIEW_CANDIDATE_LOST');
      registerSourceCandidates(branch);
      assert.equal(branch.store.prepareNextBookSourceReview(branch.lease, f.run.id).scopeId, input.scopeId);
      assert.throws(begin, error => error.code === 'BOOK_REVIEW_RECOVERY_UNAVAILABLE');
      assert.equal(branch.store.getReceivedBookReviewOutput(f.project.id, failed.request.id).raw.toolCalls[0].arguments, JSON.stringify(wrong));
      assert.equal(branch.store.getBillingRequest(failed.request.id).status, 'succeeded');
      rejectedOmission = true;
    }
    const started = f.store.beginBookSourceReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
    const result = finishSource(f, started, output);
    if (output.candidates.some(candidate => candidate.title === '跨片段的完整归还要求')) combinedProducer = { input, result, requestId: started.request.id };
    if (input.scope.purpose === 'source-classify' && input.scope.source.kind === 'author-text-source') parentResults.push({ input, result });
  }
  assert.equal(partials.length, 2); assert.notEqual(partials[0].input.scope.source.itemId, partials[1].input.scope.source.itemId);
  assert.equal(rejectedOmission, true); assert.equal(parentResults.length, 1); assert(combinedProducer);
  const heads = f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items;
  assert.equal(heads.length, 3); assert.ok(heads.every(head => head.origin === 'author-explicit' && head.mandatory && head.disposition === 'open'));
  const combined = heads.find(head => head.title === '跨片段的完整归还要求'); assert.ok(combined); assert.equal(combined.evidence.length, 2);
  assert.equal(new Set(combined.evidence.map(item => item.sourceId)).size, 2);
  assert.ok(heads.every(head => head.inventoryItemIds.includes(parentResults[0].input.scope.source.itemId)));
  const parentInput = parentResults[0].input, pagesByDocument = new Map();
  for (const input of inputs.filter(input => input.scope.source.itemId === parentInput.scope.source.itemId && input.scope.candidatePage)) {
    const page = input.scope.candidatePage, values = pagesByDocument.get(page.manifest.documentId) ?? [];
    values.push(page); pagesByDocument.set(page.manifest.documentId, values);
  }
  assert.equal(pagesByDocument.size, 2, 'both inherited fragment candidates are read completely before classifying the parent');
  for (const values of pagesByDocument.values()) {
    const { manifest, producer } = values[0], pages = values.map(value => value.page);
    assert.equal(pages.length, manifest.pageCount);
    const document = JSON.parse(pages.map(page => page.text).join(''));
    assert.equal(document.representation, 'canonical-source-candidate-json'); assert.deepEqual(document.producer, producer);
    verifyBookSourceCandidateDocument(parentInput.scope.candidateSet.basis, { producer, candidate: document.candidate }, manifest, pages);
    assert(partials.some(partial => partial.input.scopeId === producer.scopeId));
    const retained = f.store.getReceivedBookReviewOutput(f.project.id, producer.requestId);
    assert.deepEqual(collectBookSourceReviewV2FreshCandidates(retained.binding.input, JSON.parse(retained.raw.toolCalls[0].arguments))[producer.candidateIndex], document.candidate);
  }
  const progress = f.store.getBookSourceReviewProgress(f.project.id, f.run.id); assert.equal(progress.classifiedSources, progress.sourceCount);
  assert.equal(progress.unavailableSources, 0);

  let lastNavigationPage;
  const prepareDecision = () => {
    for (;;) {
      const input = f.store.prepareNextBookIssueReview(f.lease, f.run.id);
      if (!input || input.scope.version === 'book-issue-review-scope-v1' || input.scope.phase === 'decision') return input;
      if (input.scope.phase === 'navigation-page') lastNavigationPage = input;
      finishIssue(f, f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata }), assessment(input));
    }
  };
  for (;;) {
    let input = prepareDecision(); if (!input) break;
    assert.ok(issueGrants(input).every(grant => grant.kind === 'author-explicit'));
    const started = f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
    finishIssue(f, started, navigation(input, 'search', { query: { query: '亲手把旧信交还弟弟' } }));
    input = prepareDecision(); assert.equal(lastNavigationPage.scope.page.locations[0].chapter, 3);
    const grant = issueGrants(input)[0]; assert.equal(grant.text, chapterThree);
    finishIssue(f, f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata }), assessment(input, { disposition: 'resolved',
      rationale: '第三章实际原文同时写明亲手归还和当面说明原因。', evidence: [{ grantId: grant.id, start: grant.start, end: grant.end, quote: grant.text }] }));
  }
  assert.ok(f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items.every(head => head.version === 2 && head.mandatory && head.disposition === 'resolved'));
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), restored = f.open();
  restored.restoreProjectBackup(JSON.stringify(archive), { mode: 'import' });
  assert.deepEqual(restored.listBookReviewIssueHeads(f.project.id, f.run.id), f.store.listBookReviewIssueHeads(f.project.id, f.run.id));
  assert.deepEqual(restored.getBookSourceReviewProgress(f.project.id, f.run.id), progress);
  const decision = JSON.parse(archive.rows.book_review_source_decisions.find(row => row.scope_id === parentResults[0].input.scopeId).payload);
  assert.equal(decision.version, 'book-source-decision-v2'); assert.equal(decision.assessment.disposition, 'issues-linked');
  assert.equal(decision.registration.mappingCount, 3); assert.equal(decision.registration.issueCount, 3); assert.equal(decision.registration.requiredIssueCount, 3);
  assert.deepEqual(decision.registration.candidateSet, parentInput.scope.candidateSet); assert.equal(decision.assessment.registration.rootHash, decision.registration.hash);
  const mappings = archive.rows.book_review_work_scopes.filter(row => row.purpose === 'source-register').map(row => JSON.parse(row.payload))
    .filter(scope => scope.root.hash === decision.registration.hash).flatMap(scope => scope.batch.mappings);
  assert.equal(mappings.length, 3); assert.deepEqual(new Set(mappings.map(mapping => mapping.issueId)), new Set(heads.map(head => head.issueId)));
  const combinedMapping = mappings.find(mapping => mapping.issueId === combined.issueId); assert(combinedMapping);
  assert.equal(combinedMapping.producer.requestId, combinedProducer.requestId); assert.equal(combinedMapping.producer.resultId, combinedProducer.result.id);
  assert.equal(combinedMapping.producer.resultHash, combinedProducer.result.hash);
  assert.equal(decision.receipt.submissionHash, parentResults[0].result.hash);
  // Removing a whole real source result is also rejected even if the archive's
  // outer digest is recomputed; no database row is ever fabricated by this test.
  const omitted = structuredClone(archive); omitted.rows.book_review_work_results = omitted.rows.book_review_work_results.filter(row => row.scope_id !== partials[0].input.scopeId);
  assert.throws(() => f.store.inspectProjectBackup(seal(omitted)), error => error.code === 'INVALID_BACKUP');
  assert.equal(hashText(authorText), f.material.extraction.textHash);
  assert.ok(inputs.some(input => input.scope.purpose === 'source-part' && input.scope.source.kind === 'material-intake-disposition'));

  // Reopen a Store-restored database read-only so the authority is reconstructed
  // by production replay, not assembled from compact roots in the test.
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'source-material-authority-')), filename = join(directory, 'novel.sqlite');
  t.after(() => { const child = relative(root, directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  const saved = new NovelStore(filename, { now: () => 10000 });
  let source;
  try {
    saved.restoreProjectBackup(JSON.stringify(archive), { mode: 'import' });
    const run = saved.getBookReviewSynthesis(f.project.id, f.task.id), db = new DatabaseSync(filename, { readOnly: true });
    try {
      db.exec('BEGIN'); const ledger = loadBookReviewClosureLedger(db, run);
      source = bookSourceReviewAuthority(db, run, ledger);
      assert.equal(source.version, 'closure-inventory-assessment-authority-v3');
      assert.equal(source.sourceReview.graph.version, 'closure-source-review-graph-v3');
      const currentHeads = new Map(ledger.issues.map(issue => [issue.issueId, issue]));
      assert.doesNotThrow(() => validateClosureInventoryAssessments(source, run.basisHash, currentHeads));
    } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
  } finally { saved.close(); }
  for (const partial of partials) {
    const child = source.assessments.find(item => item.itemId === partial.input.scope.source.itemId); assert(child);
    const registration = source.registrations.find(item => item.root.hash === child.registration.rootHash); assert(registration);
    assert.equal(registration.root.issueCount, 1, 'the earlier child seal stays valid after the parent adds a joint requirement');
    assert.equal(registration.batches.flatMap(batch => batch.batch.mappings).some(mapping => mapping.issueId === combined.issueId), false);
  }
  const aggregate = f.store.prepareNextBookAggregateReview(f.lease, f.run.id); assert(aggregate);
  assert.equal(aggregate.scope.version, 'book-aggregate-review-scope-v5');
  assert.equal(aggregate.scope.hostChecks.sourceCoverageValid, true); assert.deepEqual(aggregate.scope.hostChecks.reasons, []);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});
