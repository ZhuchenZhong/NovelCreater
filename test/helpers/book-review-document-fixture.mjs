import assert from 'node:assert/strict';
import { synthesisFixture } from './book-review-synthesis-fixture.mjs';
import { drainSources } from './book-source-review-fixture.mjs';
import { assessment, finishIssue } from './book-issue-review-fixture.mjs';
import { metadata, outcome, deliver, leaf } from './book-review-execution-fixture.mjs';
import { aggregateSubmission, finishAggregate } from './book-aggregate-review-fixture.mjs';

/** A large assessment is adopted through real Store boundaries. No adopted,
 * source, request, or billing rows are manufactured. The model is controlled. */
export function documentFixture(t, { large = true } = {}) {
  const budget = { maxRequests: 500, unknownUsagePolicy: 'allow-with-request-cap' };
  const f = synthesisFixture(t, { adopt: false, executionBudget: budget });
  f.budget = budget; f.originals = new Map(); let largeAdded = false;
  for (const unit of f.units) {
    const started = f.begin(unit), input = started.request.binding.input;
    const first = input.payload.ranges?.[0];
    const findings = large && first && !largeAdded ? Array.from({ length: 22 }, (_, index) => ({
      kind: 'continuity', severity: 'concern', statement: `${String(index).padStart(2, '0')}:${'汉'.repeat(1847)}`,
      evidence: [{ sourceId: first.candidateId, sourceHash: first.textHash, start: first.start,
        end: first.start + 2, quote: [...first.text].slice(0, 2).join('') }],
    })) : [];
    const value = leaf(started.request, { findings });
    const original = `\n${JSON.stringify(Object.fromEntries(Object.entries(value).reverse()))}\n`;
    assert.notEqual(original, JSON.stringify(value)); assert.deepEqual(JSON.parse(original), value);
    const raw = { protocol: 'openai-completions', terminal: 'tool_calls', text: '',
      toolCalls: [{ id: 'document-original', name: 'submit_book_assessment', arguments: original }] };
    assert([...JSON.stringify(raw)].length < 50000);
    deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, raw);
    f.store.settleBookReviewRequest(started.ticket, outcome);
    const saved = f.store.saveBookReviewAssessment(f.lease, started.request.id, value);
    f.store.closeBookReviewRequest(started.ticket);
    if (unit.kind === 'prose') f.originals.set(saved.id, { text: original, hash: saved.hash, requestId: started.request.id });
    if (findings.length) {
      assert(Buffer.byteLength(original) > 120000); largeAdded = true;
      f.largeOriginal = { id: saved.id, text: original, hash: saved.hash, requestId: started.request.id };
    }
  }
  assert.equal(largeAdded, large);
  f.run = f.store.beginBookReviewSynthesis(f.lease);
  while (!f.store.importNextBookReviewLeaf(f.lease, f.run.id).done) {}
  drainSources(f);
  for (;;) {
    const input = f.store.prepareNextBookIssueReview(f.lease, f.run.id); if (!input) break;
    finishIssue(f, f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata }), assessment(input));
  }
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  for (const row of archive.rows.book_review_work_results) {
    const scope = archive.rows.book_review_work_scopes.find(scope => scope.id === row.scope_id);
    if (scope?.purpose !== 'source-classify') continue;
    const raw = f.store.getReceivedBookReviewOutput(f.project.id, row.request_id).raw;
    f.originals.set(row.id, { text: raw.toolCalls[0].arguments, hash: row.hash, requestId: row.request_id });
  }
  f.prepareAggregate = () => f.store.prepareNextBookAggregateReview(f.lease, f.run.id);
  f.beginAggregate = input => f.store.beginBookAggregateReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
  return f;
}

export function documentSubmission(input, extra = {}) {
  const value = aggregateSubmission(input);
  if (input.scope.documentPage) return { ...value,
    verdict: input.scope.targets?.count ? 'needs-revision' : 'complete',
    summary: `原件第 ${input.scope.documentPage.page.index + 1} 页的受控连续阅读笔记。`, ...extra };
  if (input.scope.version === 'book-aggregate-review-scope-v2') {
    // Reconciliation already read complete current issue heads. Later V2
    // reductions preserve its current references without repeating full text.
    const refs = new Map(value.existingFindings.map(item => [item.issueId, item]));
    for (const dep of input.scope.dependencies) for (const item of dep.findings) {
      if (item.ledgerHash !== input.scope.inputLedgerHash) continue;
      const ref = { issueId: item.issueId, version: item.version, hash: item.hash };
      const previous = refs.get(ref.issueId); if (previous) assert.deepEqual(previous, ref);
      refs.set(ref.issueId, ref);
    }
    value.existingFindings = [...refs.values()];
    if (value.verdict === 'complete' && refs.size) value.verdict = 'needs-revision';
  }
  return { ...value, ...extra };
}
export function finishDocument(f, input, extra = {}) {
  const started = f.beginAggregate(input), submission = documentSubmission(input, extra);
  const saved = finishAggregate(f, started, submission); return { input, started, submission, saved };
}
export function resumeDocumentFixture(f) {
  const task = f.store.getBookReviewTask(f.project.id, f.task.id);
  f.store.configureBookReviewExecution(f.project.id, f.task.id, { connectionId: metadata.connectionId, budget: f.budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  f.store.resumeBookReviewTask(f.project.id, f.task.id);
  f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
}
