import { type BookReviewRecoveryPermit, assertBookReviewResultOwner } from './execution-persistence.js';
import type { DatabaseSync } from 'node:sqlite';
import { assertMaterialApplicationChild } from '../creation/material-application-persistence.js';
import { DomainError } from '../core/domain.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { applyClosureLedgerRound } from './ledger.js';
import { bookReviewBasisCurrent } from './task-source.js';
import { readBookReviewEvidence, searchBookReviewEvidence } from './evidence-source.js';
import { bookReviewSynthesisRunRow, loadBookReviewClosureLedger } from './synthesis-persistence.js';
import { validateBookIssueReviewInput, validateBookIssueReviewSubmission } from './issue-review-domain.js';
import { bookSourceEvidenceResolver, bookSourceIssueReviewMode, bookSourceReviewAllowsIssuePhase, createBookSourceReviewReplay } from './source-review-persistence.js';
import type { BookIssueReviewInputV1 as BookIssueReviewInput, BookIssueReviewScopeV1 as BookIssueReviewScope, BookIssueReviewSubmissionV1 as BookIssueReviewSubmission,
  BookIssueReviewInput as AnyIssueInput, BookIssueReviewSubmission as AnyIssueSubmission } from './issue-review-types.js';
import { BookIssueReviewV2Persistence, bookIssueReviewV2Finished, replayBookIssueReviewsV2 } from './issue-review-v2-persistence.js';
import type { BookReviewSynthesisRun } from './synthesis-persistence-types.js';
import type { BookReviewBasis, BookReviewLease, BookReviewUnit } from './task-types.js';
import type { BookReadingManifest } from './reading-types.js';
import type { BookReviewDelivery, BookReviewRequestBinding } from './execution-types.js';
import type { BookReviewRawOutput } from './transport-types.js';
import type { ClosureIssueVersion, ClosureLedger, ClosureLedgerRound, ClosureSourceGrant } from './ledger-types.js';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
function need(value: unknown, code = 'BOOK_ISSUE_REVIEW_INVALID'): asserts value {
  if (!value) throw new DomainError(code, 'Issue review must replay from the current complete ledger, exact original sources and an admitted model response.');
}
function bounded(value: unknown, maximum = 262144): string {
  const text = JSON.stringify(value); need(Buffer.byteLength(text) <= maximum, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); return text;
}
export interface StoredBookIssueReview {
  id: string; projectId: string; taskId: string; runId: string; scopeId: string; requestId: string;
  submission: AnyIssueSubmission; hash: string; createdAt: number;
}
type StoredIssueV1 = Omit<StoredBookIssueReview, 'submission'> & { submission: BookIssueReviewSubmission };
export interface BookIssueReviewProgress { runId: string; issueCount: number; assessedIssues: number; navigationRequests: number; pendingScopeId: string | null;
  pageRequests?: number; unavailableIssues?: number; needsEvidencePages?: number; activeIssueId?: string | null }
function bookIssueReviewFinishedV1(db: DatabaseSync, run: BookReviewSynthesisRun, ledger: ClosureLedger): boolean {
  const prior = work(db, run);
  for (const item of prior) if (item.result) {
    need(item.result.hash === hash(item.result.submission));
    admitted(db, run, item.input, item.result.requestId, item.result.submission);
    validateNavigation(db, run, item.input, item.result);
  }
  return nextScope(db, run, ledger, prior) === null;
}
interface Work { input: BookIssueReviewInput; result: StoredIssueV1 | null }
function resultRow(row: Row): StoredIssueV1 {
  return { id: String(row.id), projectId: String(row.project_id), taskId: String(row.task_id), runId: String(row.run_id),
    scopeId: String(row.scope_id), requestId: String(row.request_id), submission: parse(row.payload), hash: String(row.hash), createdAt: Number(row.created_at) };
}
function inputFor(scope: BookIssueReviewScope): BookIssueReviewInput {
  const scopeHash = hash(scope); const input = { scopeId: `issue-scope-${scopeHash}`, scopeHash, scope };
  validateBookIssueReviewInput(input); return input;
}
function manifest(db: DatabaseSync, run: BookReviewSynthesisRun): BookReadingManifest {
  const task = db.prepare('SELECT basis FROM book_review_tasks WHERE project_id=? AND id=?').get(run.projectId, run.taskId); need(task);
  const basis = parse<BookReviewBasis>(task.basis); need(basis.basisHash === run.basisHash);
  return { ...basis.reading,
    chapters: db.prepare('SELECT payload FROM book_review_sources WHERE task_id=? ORDER BY ordinal').all(run.taskId).map(row => parse(row.payload)),
    units: db.prepare("SELECT payload FROM book_review_units WHERE task_id=? AND kind='prose' ORDER BY ordinal").all(run.taskId).map(row => parse<BookReviewUnit>(row.payload).prose!) };
}
function work(db: DatabaseSync, run: BookReviewSynthesisRun): Work[] {
  return db.prepare("SELECT * FROM book_review_work_scopes WHERE run_id=? AND stage='issue-review' ORDER BY ordinal").all(run.id).map(row => {
    const scope = parse<BookIssueReviewScope>(row.payload), input = inputFor(scope);
    need(row.id === input.scopeId && row.hash === input.scopeHash && row.project_id === run.projectId && row.task_id === run.taskId);
    const result = db.prepare('SELECT * FROM book_review_work_results WHERE scope_id=?').get(row.id!);
    return { input, result: result ? resultRow(result) : null };
  });
}
function nextScope(db: DatabaseSync, run: BookReviewSynthesisRun, ledger: ClosureLedger, prior: Work[]): BookIssueReviewInput | null {
  need(run.importedLeafCount === run.leafCount, 'BOOK_REVIEW_LEAF_INCOMPLETE');
  const pending = prior.filter(item => !item.result); need(pending.length <= 1);
  if (pending.length) {
    need(prior.at(-1) === pending[0] && pending[0]!.input.scope.inputLedgerHash === ledger.hash, 'CLOSURE_LEDGER_CHANGED');
    const rebuilt = nextScope(db, run, ledger, prior.slice(0, -1));
    need(rebuilt && same(rebuilt, pending[0]!.input)); return rebuilt;
  }
  const assessed = new Set(prior.filter(item => item.result?.submission.action === 'assess').map(item => item.input.scope.issue.issueId));
  const heads = new Map<string, ClosureIssueVersion>(); for (const issue of ledger.issues) heads.set(issue.issueId, issue);
  const issue = [...heads.values()].sort((a, b) => a.issueId < b.issueId ? -1 : a.issueId > b.issueId ? 1 : 0).find(item => !assessed.has(item.issueId));
  if (!issue) return null;
  const last = prior.filter(item => item.input.scope.issue.issueId === issue.issueId).at(-1);
  return scopeForIssue(db, run, ledger.hash, issue, last);
}
/** Build the entire next input before accepting navigation. This is a read-only
 * preview: prepare() still owns the next scope's independent capacity admission. */
function scopeForIssue(db: DatabaseSync, run: BookReviewSynthesisRun, ledgerHash: string, issue: ClosureIssueVersion, last?: Work): BookIssueReviewInput {
  const source = manifest(db, run), grants = new Map<string, ClosureSourceGrant>();
  const originalSource = issue.evidence.some(evidence => evidence.kind !== 'prose') ? bookSourceEvidenceResolver(db, run) : null;
  // Re-read each stored quote from historical published text. Stored issue JSON
  // is not itself a new grant of source authority.
  for (const evidence of issue.evidence) {
    if (evidence.kind !== 'prose') {
      const original = originalSource!(evidence); grants.set(original.id, original); continue;
    }
    const read = readBookReviewEvidence(db, run.projectId, run.taskId, run.basisHash, source,
      [{ candidateId: evidence.sourceId, textHash: evidence.textHash, start: evidence.start, end: evidence.end }]);
    const grant = read.windows[0]!.grant; need(grant.text === evidence.quote); grants.set(grant.id, grant);
  }
  let navigation: BookIssueReviewScope['navigation'] = null;
  if (last?.result) {
    const command = last.result.submission;
    if (command.action === 'search') navigation = searchBookReviewEvidence(db, run.projectId, run.taskId, run.basisHash, source, command.query);
    else if (command.action === 'read') navigation = readBookReviewEvidence(db, run.projectId, run.taskId, run.basisHash, source, command.ranges);
    else need(false);
    const windows = navigation.version === 'book-review-evidence-read-v1' ? navigation.windows : navigation.matches.map(match => match.context);
    for (const window of windows) if (window.grant.text.trim()) grants.set(window.grant.id, window.grant);
  }
  return inputFor({ version: 'book-issue-review-scope-v1', taskId: run.taskId, basisHash: run.basisHash, runId: run.id,
    inputLedgerHash: ledgerHash, issue, grants: [...grants.values()], navigation,
    previousResult: last?.result ? { id: last.result.id, hash: last.result.hash } : null,
    navigationRound: last ? last.input.scope.navigationRound + 1 : 0,
    ...(bookSourceIssueReviewMode(db, run, issue.issueId) ? { reviewMode: 'unsupported' as const } : {}) });
}
function validateNavigation(db: DatabaseSync, run: BookReviewSynthesisRun, input: BookIssueReviewInput, result: StoredIssueV1): void {
  if (result.submission.action !== 'assess') scopeForIssue(db, run, input.scope.inputLedgerHash, input.scope.issue, { input, result });
}
function issueRound(input: BookIssueReviewInput, result: StoredIssueV1) {
  const submission = result.submission; need(submission.action === 'assess');
  const round: ClosureLedgerRound = { roundId: `issue-round-${hash({ scopeId: input.scopeId, resultId: result.id })}`,
    basisHash: input.scope.basisHash, expectedLedgerHash: input.scope.inputLedgerHash, operations: [{ kind: 'update',
      issueId: input.scope.issue.issueId, expectedVersion: input.scope.issue.version, expectedHash: input.scope.issue.hash,
      disposition: submission.disposition, rationale: submission.rationale, evidence: submission.evidence, supersededBy: null }] };
  const authority = { basisHash: input.scope.basisHash, allocations: [], grants: input.scope.grants };
  const provenance = { version: 'book-issue-review-provenance-v1', scopeId: input.scopeId, scopeHash: input.scopeHash,
    resultId: result.id, resultHash: result.hash, requestId: result.requestId };
  return { round, authority, provenance };
}
function admitted(db: DatabaseSync, run: BookReviewSynthesisRun, input: BookIssueReviewInput, requestId: string, submission: BookIssueReviewSubmission) {
  validateBookIssueReviewSubmission(submission, input);
  const request = db.prepare('SELECT * FROM book_review_requests WHERE id=? AND project_id=? AND task_id=?').get(requestId, run.projectId, run.taskId); need(request);
  const binding = parse<BookReviewRequestBinding>(request.binding);
  need(binding.version === 'book-review-request-v2' && binding.stage === 'issue-review' && binding.scopeId === input.scopeId
    && binding.scopeHash === input.scopeHash && binding.runId === run.id && same(binding.input, input));
  need(request.outcome !== null && parse<{ status: string }>(request.outcome).status === 'succeeded', 'BOOK_REVIEW_REQUEST_UNSETTLED');
  const raw = db.prepare('SELECT * FROM book_review_received_outputs WHERE project_id=? AND request_id=?').get(run.projectId, requestId);
  const delivery = db.prepare('SELECT * FROM book_review_deliveries WHERE project_id=? AND request_id=? AND task_id=?').get(run.projectId, requestId, run.taskId);
  need(raw && delivery, 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  const output = parse<BookReviewRawOutput>(raw.payload), proof = parse<BookReviewDelivery>(delivery.payload);
  need(same(parse(raw.binding), binding) && raw.payload_hash === hash(output) && delivery.hash === hash(proof)
    && proof.bindingHash === hash(binding) && proof.packetHash === binding.inputHash && proof.requestId === requestId
    && proof.projectId === run.projectId && proof.taskId === run.taskId && proof.role === 'user' && proof.occurrences === 1
    && output.toolCalls.length === 1 && output.toolCalls[0]!.name === 'submit_book_issue_review'
    && same(parse(output.toolCalls[0]!.arguments), submission), 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  return binding;
}
export interface BookIssueReviewHost { now(): number; generation(projectId: string): number; assertAvailable(projectId: string): void; adopted(requestId: string): void }
class BookIssueReviewV1Persistence {
  constructor(readonly db: DatabaseSync, readonly host: BookIssueReviewHost) {}
  private lease(lease: BookReviewLease) {
    need(this.db.isTransaction, 'BOOK_REVIEW_TRANSACTION_REQUIRED');
    const row = this.db.prepare('SELECT * FROM book_review_tasks WHERE id=? AND project_id=?').get(lease.taskId, lease.projectId);
    need(row && row.status === 'running' && row.lease_token === lease.token && row.fence === lease.fence && row.generation === lease.restorationGeneration
      && this.host.generation(lease.projectId) === lease.restorationGeneration && Number(row.lease_until) > this.host.now(), 'BOOK_REVIEW_LEASE_LOST');
    assertMaterialApplicationChild(this.db, lease.projectId, 'review', lease.taskId);
    this.host.assertAvailable(lease.projectId); need(bookReviewBasisCurrent(this.db, parse(row.basis)), 'BOOK_REVIEW_SOURCE_CHANGED');
  }
  private run(projectId: string, runId: string) {
    const row = this.db.prepare('SELECT * FROM book_review_closure_runs WHERE project_id=? AND id=?').get(projectId, runId);
    need(row, 'BOOK_REVIEW_SYNTHESIS_NOT_FOUND'); return bookReviewSynthesisRunRow(row);
  }
  prepare(lease: BookReviewLease, runId: string): BookIssueReviewInput | null {
    this.lease(lease); const run = this.run(lease.projectId, runId); need(run.taskId === lease.taskId);
    need(bookSourceReviewAllowsIssuePhase(this.db, run), 'BOOK_REVIEW_PENDING_WORK');
    need(!this.db.prepare(`SELECT 1 FROM book_review_work_scopes s WHERE run_id=? AND stage IN ('synthesis','final-review')
      AND NOT EXISTS(SELECT 1 FROM book_review_work_results r WHERE r.scope_id=s.id) LIMIT 1`).get(runId), 'BOOK_REVIEW_PENDING_WORK');
    const prior = work(this.db, run), next = nextScope(this.db, run, loadBookReviewClosureLedger(this.db, run), prior);
    if (!next) return null;
    if (!this.db.prepare('SELECT 1 FROM book_review_work_scopes WHERE id=?').get(next.scopeId)) {
      this.db.prepare('INSERT INTO book_review_work_scopes VALUES(?,?,?,?,?,?,?,?,?,?)').run(next.scopeId, run.projectId, run.taskId, run.id,
        Number(this.db.prepare('SELECT COALESCE(MAX(ordinal),-1)+1 n FROM book_review_work_scopes WHERE run_id=?').get(runId)!.n),
        'issue-review', 'review-registered-issue', bounded(next.scope), next.scopeHash, this.host.now());
    }
    return next;
  }
  input(lease: BookReviewLease, scopeId: string): BookIssueReviewInput {
    this.lease(lease); const row = this.db.prepare("SELECT * FROM book_review_work_scopes WHERE project_id=? AND task_id=? AND id=? AND stage='issue-review'").get(lease.projectId, lease.taskId, scopeId);
    need(row, 'BOOK_ISSUE_SCOPE_REQUIRED'); const run = this.run(lease.projectId, String(row.run_id)), prior = work(this.db, run);
    need(bookSourceReviewAllowsIssuePhase(this.db, run), 'BOOK_REVIEW_PENDING_WORK');
    const next = nextScope(this.db, run, loadBookReviewClosureLedger(this.db, run), prior);
    need(next && next.scopeId === scopeId && !prior.find(item => item.input.scopeId === scopeId)?.result, 'BOOK_ISSUE_ALREADY_REVIEWED'); return next;
  }
  adopt(lease: BookReviewLease, requestId: string, submission: BookIssueReviewSubmission, permit?: BookReviewRecoveryPermit): StoredIssueV1 {
    this.lease(lease); need(submission && typeof submission === 'object');
    const old = this.db.prepare('SELECT * FROM book_review_work_results WHERE request_id=? AND project_id=? AND task_id=?').get(requestId, lease.projectId, lease.taskId);
    if (old) {
      const stored = resultRow(old), run = this.run(lease.projectId, stored.runId);
      need(bookSourceReviewAllowsIssuePhase(this.db, run), 'BOOK_REVIEW_PENDING_WORK');
      const scopeRow = this.db.prepare('SELECT payload FROM book_review_work_scopes WHERE id=?').get(stored.scopeId); need(scopeRow);
      const binding = admitted(this.db, run, inputFor(parse(scopeRow.payload)), requestId, submission);
      assertBookReviewResultOwner(this.db, lease, binding, permit);
      need(same(stored.submission, submission), 'BOOK_REVIEW_ASSESSMENT_CONFLICT'); return stored;
    }
    const scope = this.input(lease, submission.scopeId), run = this.run(lease.projectId, scope.scope.runId);
    const binding = admitted(this.db, run, scope, requestId, submission);
    assertBookReviewResultOwner(this.db, lease, binding, permit);
    const now = this.host.now(), result: StoredIssueV1 = { id: `issue-result-${hash({ scopeId: scope.scopeId, requestId })}`,
      projectId: run.projectId, taskId: run.taskId, runId: run.id, scopeId: scope.scopeId, requestId, submission, hash: hash(submission), createdAt: now };
    validateNavigation(this.db, run, scope, result);
    this.db.prepare('INSERT INTO book_review_work_results VALUES(?,?,?,?,?,?,?,?,?)').run(result.id, run.projectId, run.taskId, run.id, scope.scopeId,
      requestId, bounded(submission), result.hash, now);
    if (submission.action === 'assess') {
      const previous = loadBookReviewClosureLedger(this.db, run), { round, authority, provenance } = issueRound(scope, result);
      const applied = applyClosureLedgerRound(previous, round, authority);
      this.db.prepare('INSERT INTO book_review_ledger_rounds VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(round.roundId, run.projectId, run.taskId, run.id,
        applied.receipt.revision, 'model', scope.scopeId, requestId, previous.hash, applied.state.hash,
        bounded(round), bounded(applied.receipt, 64000), bounded(provenance, 16000), now);
      for (const issue of applied.state.issues.slice(previous.issues.length)) this.db.prepare('INSERT INTO book_review_issue_versions VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(run.projectId, run.taskId, run.id, issue.issueId, issue.version, round.roundId, issue.roundRevision, bounded(issue), issue.hash, now);
      const changed = this.db.prepare('UPDATE book_review_closure_runs SET ledger_revision=?,ledger_hash=? WHERE id=? AND ledger_revision=? AND ledger_hash=?')
        .run(applied.state.revision, applied.state.hash, run.id, previous.revision, previous.hash);
      need(Number(changed.changes) === 1, 'CLOSURE_LEDGER_CHANGED');
    }
    this.host.adopted(requestId); return result;
  }
  progress(projectId: string, runId: string): BookIssueReviewProgress {
    this.run(projectId, runId);
    const counts = this.db.prepare(`SELECT COUNT(DISTINCT CASE WHEN json_extract(r.payload,'$.action')='assess' THEN json_extract(s.payload,'$.issue.issueId') END) assessed,
      SUM(CASE WHEN json_extract(r.payload,'$.action') IN ('search','read') THEN 1 ELSE 0 END) navigation
      FROM book_review_work_scopes s LEFT JOIN book_review_work_results r ON r.scope_id=s.id WHERE s.run_id=? AND s.stage='issue-review'`).get(runId)!;
    const pending = this.db.prepare(`SELECT s.id FROM book_review_work_scopes s WHERE s.run_id=? AND s.stage='issue-review'
      AND NOT EXISTS(SELECT 1 FROM book_review_work_results r WHERE r.scope_id=s.id) ORDER BY s.ordinal LIMIT 1`).get(runId);
    return { runId, issueCount: Number(this.db.prepare('SELECT COUNT(DISTINCT issue_id) n FROM book_review_issue_versions WHERE run_id=?').get(runId)!.n), assessedIssues: Number(counts.assessed), navigationRequests: Number(counts.navigation ?? 0),
      pendingScopeId: pending ? String(pending.id) : null };
  }
}

/** Each persisted navigation result is recomputed from original historical text.
 * Prior raw/delivery/billing evidence is verified by execution archive replay. */
function replayBookIssueReviewsV1(db: DatabaseSync, run: BookReviewSynthesisRun, initial: ClosureLedger): ClosureLedger {
  const rows = db.prepare("SELECT * FROM book_review_work_scopes WHERE run_id=? AND (stage='issue-review' OR purpose IN ('source-part','source-reduce','source-classify','source-register')) ORDER BY ordinal").all(run.id);
  if (rows.length) need(run.importedLeafCount === run.leafCount);
  let state = initial, assessedCount = 0, resultCount = 0;
  const prior: Work[] = [];
  const sourceReplay = rows.some(row => row.stage === 'synthesis' || row.purpose === 'source-register') ? createBookSourceReviewReplay(db, run) : null;
  let pending = false, sourceStarted = false;
  rows.forEach((row, index) => {
    need(!pending && row.ordinal === run.leafCount + index);
    const registration = row.stage === 'host-import' && row.purpose === 'source-register';
    const hasResult = registration
      ? !!db.prepare('SELECT 1 FROM book_review_ledger_rounds WHERE scope_id=?').get(row.id!)
      : !!db.prepare('SELECT 1 FROM book_review_work_results WHERE scope_id=?').get(row.id!);
    pending = !hasResult;
    if (row.stage === 'synthesis' || registration) {
      state = sourceReplay!.step(row, state); sourceStarted = true; if (hasResult && !registration) resultCount++; return;
    }
    // The eventual full database may contain later completed registrations.
    // Only the source prefix already replayed can authorize this issue row.
    need(!sourceStarted || sourceReplay!.phaseComplete(Number(row.created_at)), 'BOOK_REVIEW_PENDING_WORK');
    need(prior.every(item => item.result));
    const expected = nextScope(db, run, state, prior); need(expected);
    need(row.ordinal === run.leafCount + index && row.id === expected.scopeId && row.hash === expected.scopeHash && same(parse(row.payload), expected.scope)
      && row.project_id === run.projectId && row.task_id === run.taskId && row.purpose === 'review-registered-issue'
      && Number.isSafeInteger(row.created_at) && Number(row.created_at) >= 0);
    const saved = db.prepare('SELECT * FROM book_review_work_results WHERE scope_id=?').get(row.id!);
    if (!saved) { prior.push({ input: expected, result: null }); return; }
    const result = resultRow(saved); resultCount++;
    need(result.projectId === run.projectId && result.taskId === run.taskId && result.runId === run.id && result.hash === hash(result.submission)
      && result.id === `issue-result-${hash({ scopeId: expected.scopeId, requestId: result.requestId })}` && Number.isSafeInteger(result.createdAt) && result.createdAt >= 0);
    admitted(db, run, expected, result.requestId, result.submission);
    validateNavigation(db, run, expected, result);
    if (result.submission.action === 'assess') {
      const { round, authority, provenance } = issueRound(expected, result), applied = applyClosureLedgerRound(state, round, authority);
      const actual = db.prepare('SELECT * FROM book_review_ledger_rounds WHERE run_id=? AND scope_id=?').get(run.id, expected.scopeId); need(actual);
      need(actual.id === round.roundId && actual.request_id === result.requestId && actual.kind === 'model' && actual.project_id === run.projectId
        && actual.task_id === run.taskId && actual.revision === applied.receipt.revision && actual.input_ledger_hash === state.hash
        && actual.output_ledger_hash === applied.state.hash && same(parse(actual.payload), round) && same(parse(actual.receipt), applied.receipt)
        && same(parse(actual.provenance), provenance) && actual.created_at === result.createdAt);
      for (const issue of applied.state.issues.slice(state.issues.length)) {
        const stored = db.prepare('SELECT * FROM book_review_issue_versions WHERE run_id=? AND issue_id=? AND version=?').get(run.id, issue.issueId, issue.version);
        need(stored && stored.created_at === result.createdAt && same(parse(stored.payload), issue));
      }
      state = applied.state; assessedCount++;
    }
    prior.push({ input: expected, result });
  });
  const sourceRounds = sourceReplay?.finish() ?? { modelRounds: 0, hostRounds: 0 };
  need(Number(db.prepare("SELECT COUNT(*) n FROM book_review_ledger_rounds WHERE run_id=? AND kind='model'").get(run.id)!.n) === assessedCount + sourceRounds.modelRounds);
  need(Number(db.prepare("SELECT COUNT(*) n FROM book_review_ledger_rounds WHERE run_id=? AND kind='host-import'").get(run.id)!.n) === run.importedLeafCount + sourceRounds.hostRounds);
  need(Number(db.prepare(`SELECT COUNT(*) n FROM book_review_work_results r JOIN book_review_work_scopes s ON s.id=r.scope_id
    WHERE r.run_id=? AND (s.stage='issue-review' OR s.purpose IN ('source-part','source-reduce','source-classify'))`).get(run.id)!.n) === resultCount);
  return state;
}

/** The first immutable issue scope freezes this whole phase. An old source or
 * host-import recipe is not an issue-review version marker. Invalid/mixed
 * scopes are rejected by the selected exact replay, never rewritten. */
function issuePhaseVersion(db: DatabaseSync, runId: string): 1 | 2 {
  const first = db.prepare("SELECT json_extract(payload,'$.version') version FROM book_review_work_scopes WHERE run_id=? AND stage='issue-review' ORDER BY ordinal LIMIT 1").get(runId);
  return first?.version === 'book-issue-review-scope-v1' ? 1 : 2;
}
export function bookIssueReviewFinished(db: DatabaseSync, run: BookReviewSynthesisRun, ledger: ClosureLedger): boolean {
  return issuePhaseVersion(db, run.id) === 1 ? bookIssueReviewFinishedV1(db, run, ledger) : bookIssueReviewV2Finished(db, run, ledger);
}
export function replayBookIssueReviews(db: DatabaseSync, run: BookReviewSynthesisRun, initial: ClosureLedger): ClosureLedger {
  return issuePhaseVersion(db, run.id) === 1 ? replayBookIssueReviewsV1(db, run, initial) : replayBookIssueReviewsV2(db, run, initial);
}
export class BookIssueReviewPersistence {
  private readonly legacy: BookIssueReviewV1Persistence;
  private readonly current: BookIssueReviewV2Persistence;
  constructor(readonly db: DatabaseSync, readonly host: BookIssueReviewHost) {
    this.legacy = new BookIssueReviewV1Persistence(db, host); this.current = new BookIssueReviewV2Persistence(db, host);
  }
  private selected(runId: string) { return issuePhaseVersion(this.db, runId) === 1 ? this.legacy : this.current; }
  private scopeRun(scopeId: unknown): string {
    if (typeof scopeId !== 'string') return '';
    return String(this.db.prepare('SELECT run_id FROM book_review_work_scopes WHERE id=?').get(scopeId)?.run_id ?? '');
  }
  prepare(lease: BookReviewLease, runId: string): AnyIssueInput | null { return this.selected(runId).prepare(lease, runId); }
  input(lease: BookReviewLease, scopeId: string): AnyIssueInput { return this.selected(this.scopeRun(scopeId)).input(lease, scopeId); }
  adopt(lease: BookReviewLease, requestId: string, submission: AnyIssueSubmission, permit?: BookReviewRecoveryPermit): StoredBookIssueReview {
    const selected = this.selected(this.scopeRun(submission?.scopeId));
    if (selected === this.legacy) return this.legacy.adopt(lease, requestId, submission as BookIssueReviewSubmission, permit);
    return this.current.adopt(lease, requestId, submission, permit);
  }
  progress(projectId: string, runId: string): BookIssueReviewProgress { return this.selected(runId).progress(projectId, runId); }
}
