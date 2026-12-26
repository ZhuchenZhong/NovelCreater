import { DomainError } from '../core/domain.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import type { StoredBookIssueReview } from './issue-review-persistence.js';
import type { BookIssueCoverage, BookIssueOriginalCommitment, BookIssuePendingPage, BookIssueResultProjection,
  BookIssueReviewInputV2, BookIssueReviewSubmissionV2, BookIssueNavigationCommitment, BookIssueReviewResultIdentity } from './issue-review-types.js';

export function issueV2Need(value: unknown, code = 'BOOK_ISSUE_REVIEW_INVALID'): asserts value {
  if (!value) throw new DomainError(code, 'Issue pages require the complete frozen original, exact adopted page evidence and the actual ledger prefix.');
}
export const issueV2Same = (left: unknown, right: unknown) => hash(left) === hash(right);
export type StoredIssueV2 = Omit<StoredBookIssueReview, 'submission'> & { submission: BookIssueReviewSubmissionV2 };
export interface IssueV2Work { input: BookIssueReviewInputV2; result: StoredIssueV2 | null }
/** A page result is not the end of its issue pass. Source registration may
 * change the ledger only after every already-started V2 pass has assessed.
 * Callers must still replay the actual result/request/ledger proofs; this is
 * a phase gate, not adoption authority. */
export function issueV2PassesComplete(prior: readonly {
  input: Pick<BookIssueReviewInputV2, 'scope'>;
  result: Pick<StoredIssueV2, 'submission'> | null;
}[]): boolean {
  const begun = new Set<string>(), completed = new Set<string>();
  for (const work of prior) {
    const scope = work.input.scope;
    issueV2Need(scope.version === 'book-issue-review-scope-v2');
    const pass = hash({ issue: scope.issue, inputLedgerHash: scope.inputLedgerHash, originalsHash: scope.originals.hash });
    begun.add(pass);
    if (work.result?.submission.version === 'book-issue-review-v2' && work.result.submission.action === 'assess') completed.add(pass);
  }
  return begun.size === completed.size;
}
export function issueV2ResultIdentity(work: IssueV2Work): BookIssueReviewResultIdentity {
  issueV2Need(work.result);
  return { scopeId: work.input.scopeId, resultId: work.result.id, resultHash: work.result.hash, requestId: work.result.requestId };
}
export function issueV2Projection(work: IssueV2Work): BookIssueResultProjection {
  issueV2Need(work.result); const output = work.result.submission;
  const summary = output.action === 'page' ? output.summary : output.action === 'assess' ? output.rationale
    : output.action === 'search' ? `已请求字面检索：${output.query.query}`
    : output.action === 'read' ? `已请求回读 ${output.ranges.length} 个原文范围。` : `已请求重读原件第 ${output.originalPageIndex + 1} 页。`;
  return { ...issueV2ResultIdentity(work), summary, pageStatus: output.action === 'page' ? output.status : null };
}
/** A projection of already verified work only. This function deliberately does
 * not resolve a new navigation, compile a future page or reserve capacity. */
export function issueV2History(prior: IssueV2Work[]) {
  const originals = new Map<number, BookIssueResultProjection>(), pending = new Map<number, BookIssuePendingPage>();
  const unavailable = new Set<string>(), navigationResults: BookIssueResultProjection[] = [];
  let originalPages = 0, navigationPages = 0, navigationRound = 0;
  let active: { work: IssueV2Work; index: number; commitment: BookIssueNavigationCommitment | null } | null = null;
  let navigation: BookIssueNavigationCommitment | null = null, terminal: IssueV2Work | null = null;
  for (const work of prior) {
    issueV2Need(work.result && !terminal); const scope = work.input.scope, result = work.result.submission;
    if (result.action === 'page') {
      const projection = issueV2Projection(work);
      if (scope.phase === 'original-page') {
        const page = scope.page; issueV2Need(page && page.kind !== 'navigation');
        if (active) {
          issueV2Need(active.work.result?.submission.action === 'revisit'
            && active.work.result.submission.originalPageIndex === page.index && page.index < originalPages);
          active = null;
        } else { issueV2Need(page.index === originalPages); originalPages++; }
        originals.set(page.index, projection);
        if (result.status === 'ready') pending.delete(page.index);
        else if (result.status === 'needs-evidence' || pending.has(page.index))
          pending.set(page.index, { originalPageIndex: page.index, lastResult: projection });
        if (result.status === 'unavailable') unavailable.add(`original:${page.index}`);
      } else {
        issueV2Need(scope.phase === 'navigation-page' && scope.page?.kind === 'navigation' && scope.navigation && active
          && ['search', 'read'].includes(active.work.result!.submission.action)
          && issueV2Same(scope.navigation.command, issueV2ResultIdentity(active.work)) && scope.page.index === active.index);
        if (!active.commitment) { active.commitment = scope.navigation; navigationPages += scope.navigation.pageCount; }
        else issueV2Need(issueV2Same(active.commitment, scope.navigation));
        navigation = scope.navigation; navigationResults.push(projection);
        if (result.status === 'unavailable') unavailable.add(`navigation:${scope.navigation.hash}:${scope.page.index}`);
        active.index++; if (active.index === scope.navigation.pageCount) active = null;
      }
    } else {
      issueV2Need(scope.phase === 'decision' && !active);
      if (result.action === 'assess') terminal = work;
      else { navigationRound++; active = { work, index: 0, commitment: null }; }
    }
  }
  const pendingPages = [...pending.values()].sort((a, b) => a.originalPageIndex - b.originalPageIndex);
  return { originalPages, originals, pendingPages, unavailable, navigationPages, navigationResults, navigationRound,
    active, navigation, terminal, previousResult: prior.length ? issueV2Projection(prior.at(-1)!) : null };
}
export function issueV2Coverage(originals: BookIssueOriginalCommitment, state: ReturnType<typeof issueV2History>,
  proposedNavigation?: BookIssueNavigationCommitment): BookIssueCoverage {
  const extra = proposedNavigation && !state.active?.commitment ? proposedNavigation.pageCount : 0;
  return { version: 'book-issue-review-coverage-v1', originalsHash: originals.hash, originalPageCount: originals.pageCount,
    adoptedOriginalPages: state.originals.size, originalResultSetHash: hash([...state.originals].sort((a, b) => a[0] - b[0])),
    pendingCount: state.pendingPages.length, pendingHash: hash(state.pendingPages), unavailableCount: state.unavailable.size,
    navigationPageCount: state.navigationPages + extra, adoptedNavigationPages: state.navigationResults.length,
    navigationResultSetHash: hash(state.navigationResults) };
}
