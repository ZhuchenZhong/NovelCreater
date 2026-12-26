import { sourceFixture, drainSources } from './book-source-review-fixture.mjs';
import { assessment, finishIssue } from './book-issue-review-fixture.mjs';
import { metadata, outcome, deliver } from './book-review-execution-fixture.mjs';

export const isAggregate = input => ['book-aggregate-review-scope-v1', 'book-aggregate-review-scope-v2', 'book-aggregate-review-scope-v3', 'book-aggregate-review-scope-v4', 'book-aggregate-review-scope-v5'].includes(input.scope?.version);
export const aggregateTool = input => input.scope.purpose === 'book-final' ? 'submit_book_final_review' : 'submit_book_synthesis';
/** These controlled model responses establish execution mechanics only. */
export function aggregateSubmission(input, extra = {}) {
  const heads = input.scope.issueHeads.filter(head => ['open', 'unavailable'].includes(head.disposition))
    .map(head => ({ issueId: head.issueId, version: head.version, hash: head.hash }));
  const references = input.scope.version === 'book-aggregate-review-scope-v2' ? input.scope.dependencies
    .flatMap(dependency => dependency.findings).filter(finding => finding.ledgerHash === input.scope.inputLedgerHash)
    .map(({ issueId, version, hash }) => ({ issueId, version, hash })) : [];
  const v3 = ['book-aggregate-review-scope-v3', 'book-aggregate-review-scope-v4', 'book-aggregate-review-scope-v5'].includes(input.scope.version);
  // V3 preserves the host's complete exact target set without requiring the
  // model to serialize every issue reference again, even on reconciliation.
  const existingFindings = v3 ? [] : [...new Map([...heads, ...references].map(value => [value.issueId, value])).values()];
  const inherited = input.scope.dependencies.flatMap(dependency => dependency.concerns);
  const unavailable = !input.scope.hostChecks.sourceCoverageValid || input.scope.hostChecks.reasons.some(reason => reason !== 'CLOSURE_ISSUES_OPEN')
    || input.scope.issueHeads.some(head => head.disposition === 'unavailable') || input.scope.dependencies.some(dependency => dependency.verdict === 'unavailable');
  const writing = inherited.some(concern => concern.repair === 'write') || input.scope.dependencies.some(dependency => dependency.verdict === 'needs-writing');
  const verdict = unavailable ? 'unavailable' : writing ? 'needs-writing'
    : inherited.length || existingFindings.length || v3 && input.scope.targets.count > 0
      || input.scope.dependencies.some(dependency => dependency.verdict === 'needs-revision') ? 'needs-revision' : 'complete';
  return { version: input.scope.version === 'book-aggregate-review-scope-v5' ? 'book-aggregate-review-v3' : v3 ? 'book-aggregate-review-v2' : 'book-aggregate-review-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, purpose: input.scope.purpose,
    verdict, summary: '受控整书评审夹具：仅验证执行及证据机制，不代表真实文学质量结论。', existingFindings, concerns: [], ...extra };
}
export function aggregateFixture(t, options = {}) {
  const f = sourceFixture(t, options); drainSources(f);
  for (;;) {
    const input = f.store.prepareNextBookIssueReview(f.lease, f.run.id); if (!input) break;
    finishIssue(f, f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata }), assessment(input));
  }
  f.prepareAggregate = () => f.store.prepareNextBookAggregateReview(f.lease, f.run.id);
  f.beginAggregate = input => f.store.beginBookAggregateReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
  return f;
}
export const rawAggregate = submission => ({ protocol: 'openai-completions', terminal: 'tool_calls', text: '',
  toolCalls: [{ id: 'aggregate-call', name: submission.purpose === 'book-final' ? 'submit_book_final_review' : 'submit_book_synthesis', arguments: JSON.stringify(submission) }] });
export function finishAggregate(f, started, submission) {
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, rawAggregate(submission));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  return f.store.saveBookAggregateReview(f.lease, started.request.id, submission);
}
