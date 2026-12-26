import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { bookReviewSynthesisRunRow, loadBookReviewClosureLedger } from './synthesis-persistence.js';
import { bookSourceIssueVisualRequirement } from './source-review-persistence.js';
import { bookIssueReviewVisualHistory } from './issue-review-v2-persistence.js';
import type { BookReviewTask } from './task-types.js';
import type { BookReadingIdentity } from './reading-types.js';
import type { BookIssueReviewDisposition } from './issue-review-types.js';

export interface BookIssueVisualQuery { issueId: string; version: number; hash: string }
export interface BookIssueVisualEvidence {
  binding: { taskId: string; runId: string; basisHash: string; issue: BookIssueVisualQuery; current: boolean; latestIssueVersion: number };
  requirement: NonNullable<ReturnType<typeof bookSourceIssueVisualRequirement>>;
  progress: { phase: 'registered' | 'reading' | 'decision' | 'assessed'; pendingScopeId: string | null };
  reviews: Array<{
    requestId: string; scopeId: string; resultId: string; resultHash: string; disposition: BookIssueReviewDisposition;
    assessment: { requirementHash: string; observation: string; relation: 'matches' | 'conflicts' | 'unclear' };
    evidence: Array<{ candidateId: string; textHash: string; chapter: number; start: number; end: number; quote: string }>;
  }>;
}
function need(condition: unknown, code = 'BOOK_REVIEW_CURSOR_CHANGED'): asserts condition {
  if (!condition) throw new DomainError(code, 'The exact visual issue evidence is unavailable or has changed.');
}

/** Human inspection only. Replay reopens actual admitted work; reading this
 * projection does not create scopes, delivery receipts, ledger rounds or costs. */
export function readBookIssueVisualEvidence(db: DatabaseSync, task: BookReviewTask, query: BookIssueVisualQuery): BookIssueVisualEvidence | null {
  need(db.isTransaction);
  need(query && typeof query === 'object' && !Array.isArray(query) && Object.keys(query).length === 3
    && typeof query.issueId === 'string' && query.issueId.length > 0 && query.issueId.length <= 200
    && Number.isSafeInteger(query.version) && query.version >= 1
    && typeof query.hash === 'string' && /^[a-f0-9]{64}$/u.test(query.hash), 'INVALID_BOOK_REVIEW_QUERY');
  const row = db.prepare('SELECT * FROM book_review_closure_runs WHERE project_id=? AND task_id=?').get(task.projectId, task.id);
  need(row, 'BOOK_REVIEW_NOT_FOUND');
  const run = bookReviewSynthesisRunRow(row), ledger = loadBookReviewClosureLedger(db, run);
  const issue = ledger.issues.find(item => item.issueId === query.issueId && item.version === query.version && item.hash === query.hash);
  need(issue);
  // The ledger replay above has validated the immutable phase contract. Source
  // review may start later at V2, but cannot upgrade an already-started V1 issue
  // phase into independent visual review or send its history to the V2 loader.
  const first = db.prepare("SELECT json_extract(payload,'$.version') version FROM book_review_work_scopes WHERE run_id=? AND stage='issue-review' ORDER BY ordinal LIMIT 1").get(run.id);
  if (first?.version === 'book-issue-review-scope-v1') return null;
  const requirement = bookSourceIssueVisualRequirement(db, run, issue.issueId);
  if (!requirement) return null;
  const work = bookIssueReviewVisualHistory(db, run).filter(item => item.input.scope.issue.issueId === issue.issueId);
  const sources = new Map(db.prepare('SELECT payload FROM book_review_sources WHERE project_id=? AND task_id=?').all(task.projectId, task.id)
    .map(item => { const source = JSON.parse(String(item.payload)) as BookReadingIdentity; return [source.candidateId, source] as const; }));
  const reviews: BookIssueVisualEvidence['reviews'] = [];
  for (const item of work) {
    const output = item.result?.submission;
    if (!item.result || output?.action !== 'assess' || item.input.scope.issue.version >= issue.version) continue;
    need(item.input.scope.visualRequirement?.hash === requirement.hash && output.visualAssessment?.requirementHash === requirement.hash);
    const evidence: BookIssueVisualEvidence['reviews'][number]['evidence'] = [];
    for (const ref of output.evidence) {
      const delivered = work.find(prior => prior.input.scopeId === ref.scopeId && prior.result?.id === ref.resultId && prior.result.hash === ref.resultHash);
      const grant = delivered?.input.scope.grants.find(value => value.id === ref.grantId);
      need(grant);
      if (grant.kind !== 'prose') continue;
      const source = sources.get(grant.sourceId); need(source && source.textHash === grant.textHash);
      evidence.push({ candidateId: source.candidateId, textHash: source.textHash, chapter: source.chapter,
        start: ref.start, end: ref.end, quote: ref.quote });
    }
    reviews.push({ requestId: item.result.requestId, scopeId: item.input.scopeId, resultId: item.result.id,
      resultHash: item.result.hash, disposition: output.disposition, assessment: output.visualAssessment, evidence });
  }
  const selectedWork = work.filter(item => item.input.scope.issue.version <= issue.version), last = selectedWork.at(-1);
  return { binding: { taskId: task.id, runId: run.id, basisHash: run.basisHash, issue: { ...query }, current: task.current,
    latestIssueVersion: Math.max(...ledger.issues.filter(item => item.issueId === issue.issueId).map(item => item.version)) },
    requirement, progress: { phase: reviews.length ? 'assessed' : !last ? 'registered' : last.input.scope.phase === 'decision' ? 'decision' : 'reading',
      pendingScopeId: last && !last.result ? last.input.scopeId : null }, reviews };
}
