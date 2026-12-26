import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceMaterialFixture } from './helpers/book-source-review-material-fixture.mjs';
import { sourceSubmission, rawSource, finishSource, registerSourceCandidates } from './helpers/book-source-review-fixture.mjs';
import { metadata, deliver, outcome } from './helpers/book-review-execution-fixture.mjs';
import { compileBookSourceCandidateCommitment, verifyBookSourceCandidateDocument } from '../dist/book-closure/source-candidate-domain.js';
import { collectBookSourceReviewV2FreshCandidates } from '../dist/book-closure/source-review-domain.js';

test('seventeen real author fragments require an actual bounded reduction preserving the sole final-fragment obligation', { timeout: 240000 }, t => {
  const requirement = '作者明确要求：亲手归还旧信。', original = '景'.repeat(17 * 8000 - [...requirement].length) + requirement;
  const f = sourceMaterialFixture(t, { text: original }), inputs = [], fragments = new Set(), reductions = [];
  let proposed = 0, parent;
  for (;;) {
    registerSourceCandidates(f);
    const input = f.store.prepareNextBookSourceReview(f.lease, f.run.id); if (!input) break;
    inputs.push(input); assert.equal(input.scope.version, 'book-source-review-scope-v2'); assert.ok(input.scope.dependencies.length <= 16);
    assert([...JSON.stringify(input)].length <= 60000); assert(Buffer.byteLength(JSON.stringify(input)) <= 120000);
    let output = sourceSubmission(input, { propose: false });
    if (input.scope.source.kind === 'author-text-fragment') fragments.add(input.scope.source.itemId);
    if (input.scope.purpose === 'source-part' && input.scope.source.kind === 'author-text-fragment') {
      for (const grant of input.scope.grants) {
        const quote = '亲手归还旧信', offset = grant.text.indexOf(quote); if (offset < 0) continue;
        const start = grant.start + [...grant.text.slice(0, offset)].length;
        output.candidates.push({ title: '末片的归还要求', question: '沈澄是否亲手归还旧信？', rationale: '明确要求位于原材料的最后一片。', criterion: 'narrative',
          evidence: [{ grantId: grant.id, start, end: start + [...quote].length, quote }] });
        proposed++;
      }
    }
    if (input.scope.purpose === 'source-reduce') reductions.push(input);
    if (input.scope.purpose === 'source-classify' && input.scope.source.kind === 'author-text-source') parent = input;
    const started = f.store.beginBookSourceReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
    if (input.scope.purpose === 'source-reduce' && reductions.length === 1) {
      const ledgerHash = f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash;
      deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, rawSource(output));
      f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
      // Closing paid accounting cannot release the still-authorized result row.
      const reserved = f.store.getProjectCapacityUsage(f.project.id).bookReviewReserved;
      assert.equal(reserved.tableRows.book_review_work_results, 1);
      for (const table of ['book_review_source_decisions', 'book_review_ledger_rounds', 'book_review_issue_versions'])
        assert.equal(reserved.tableRows[table] ?? 0, 0, table);
      f.store.saveBookSourceReview(f.lease, started.request.id, output);
      assert.equal(f.store.getBookReviewSynthesis(f.project.id, f.task.id).ledgerHash, ledgerHash);
      assert.equal(f.store.getProjectCapacityUsage(f.project.id).bookReviewReserved.tableRows.book_review_work_results ?? 0, 0);
    } else finishSource(f, started, output);
  }
  assert.equal(fragments.size, 17); assert.equal(proposed, 1); assert.ok(reductions.length >= 1);
  assert.ok(reductions.some(input => input.scope.dependencies.length === 16), 'the seventeen-fragment parent crosses the actual fan-in boundary');
  assert.ok(parent); assert.ok(parent.scope.dependencies.some(dependency => dependency.purpose === 'source-reduce'));
  assert.equal(parent.scope.candidateSet.count, 1); assert.deepEqual(parent.scope.grants, []);
  const candidatePages = reductions.filter(input => input.scope.source.itemId === parent.scope.source.itemId && input.scope.candidatePage);
  assert(candidatePages.length > 0);
  const { manifest, producer } = candidatePages[0].scope.candidatePage, deliveredPages = candidatePages.map(input => input.scope.candidatePage.page);
  assert(candidatePages.every(input => input.scope.candidatePage.manifest.documentId === manifest.documentId));
  // A producer can legitimately be read again at a later fan-in level. Every
  // traversal must still contain all exact pages, not just a unique-page set.
  assert.equal(deliveredPages.length % manifest.pageCount, 0);
  const pages = deliveredPages.slice(0, manifest.pageCount);
  const document = JSON.parse(pages.map(page => page.text).join(''));
  assert.equal(document.representation, 'canonical-source-candidate-json'); assert.equal(document.candidate.evidence[0].quote, '亲手归还旧信');
  assert.deepEqual(document.producer, producer);
  const record = { producer, candidate: document.candidate };
  for (let offset = 0; offset < deliveredPages.length; offset += manifest.pageCount) {
    const traversal = deliveredPages.slice(offset, offset + manifest.pageCount);
    assert.deepEqual(traversal.map(page => page.index), Array.from({ length: manifest.pageCount }, (_, index) => index));
    verifyBookSourceCandidateDocument(parent.scope.candidateSet.basis, record, manifest, traversal);
  }
  assert.deepEqual(compileBookSourceCandidateCommitment(parent.scope.candidateSet.basis, [record]), parent.scope.candidateSet);
  const heads = f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items;
  assert.equal(heads.length, 1); assert.equal(heads[0].mandatory, true); assert.equal(heads[0].origin, 'author-explicit');
  assert.ok(heads[0].inventoryItemIds.includes(parent.scope.source.itemId));
  const progress = f.store.getBookSourceReviewProgress(f.project.id, f.run.id);
  assert.equal(progress.classifiedSources, progress.sourceCount); assert.equal(progress.reduceRequests, reductions.length); assert.equal(progress.unavailableSources, 0);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const parentDecision = JSON.parse(archive.rows.book_review_source_decisions.find(row => row.scope_id === parent.scopeId).payload);
  assert.equal(parentDecision.version, 'book-source-decision-v2'); assert.equal(parentDecision.registration.mappingCount, 1);
  assert.equal(parentDecision.registration.issueCount, 1); assert.equal(parentDecision.registration.requiredIssueCount, 1);
  assert.deepEqual(parentDecision.registration.candidateSet, parent.scope.candidateSet);
  assert.equal(parentDecision.assessment.registration.rootHash, parentDecision.registration.hash);
  const mappings = archive.rows.book_review_work_scopes.filter(row => row.purpose === 'source-register')
    .map(row => JSON.parse(row.payload)).filter(scope => scope.root.hash === parentDecision.registration.hash).flatMap(scope => scope.batch.mappings);
  assert.equal(mappings.length, 1); assert.equal(mappings[0].issueId, heads[0].issueId); assert.deepEqual(mappings[0].producer, producer);
  const retained = f.store.getReceivedBookReviewOutput(f.project.id, producer.requestId), submission = JSON.parse(retained.raw.toolCalls[0].arguments);
  const actual = collectBookSourceReviewV2FreshCandidates(retained.binding.input, submission);
  assert.deepEqual(actual[producer.candidateIndex], document.candidate);
  const produced = archive.rows.book_review_work_results.find(row => row.id === producer.resultId);
  assert(produced); assert.equal(produced.hash, producer.resultHash); assert.equal(produced.request_id, producer.requestId);
  assert.equal(archive.rows.book_review_work_results.filter(row => inputs.find(input => input.scopeId === row.scope_id)?.scope.purpose === 'source-reduce').length, reductions.length);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(JSON.stringify(archive)));
});
