import type { DatabaseSync } from 'node:sqlite';
import { assertMaterialApplicationChild } from '../creation/material-application-persistence.js';
import { materialImpactReviewContext } from '../creation/material-impact-context.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { applyClosureLedgerRound, createClosureLedger, createClosureLedgerReplay, validateClosureLedger } from './ledger.js';
import { bookReviewBasisCurrent } from './task-source.js';
import { openBookReadingSources } from './reading-source.js';
import { searchBookReviewEvidence } from './evidence-source.js';
import { bookReviewSynthesisRunRow, loadBookReviewClosureLedger } from './synthesis-persistence.js';
import { bookSourceEvidenceResolver, bookSourceIssueReviewPolicy, bookSourceReviewAllowsIssuePhase, createBookSourceReviewReplay } from './source-review-persistence.js';
import { type BookReviewRecoveryPermit, assertBookReviewResultOwner, validateBookReviewExecutionBinding } from './execution-persistence.js';
import { buildBookIssueReviewV2Input, validateBookIssueReviewV2Submission,
  compileBookIssueOriginals, compileBookIssueNavigation } from './issue-review-v2-domain.js';
import { issueV2Need as need, issueV2Same as same, issueV2History, issueV2Coverage, issueV2ResultIdentity, issueV2PassesComplete } from './issue-review-v2-work.js';
import type { IssueV2Work as Work, StoredIssueV2 } from './issue-review-v2-work.js';
import type { BookIssueReviewHost, BookIssueReviewProgress } from './issue-review-persistence.js';
import type { BookIssueReviewInputV2, BookIssueReviewSubmission, BookIssueReviewSubmissionV2, BookIssueOriginalBasis,
  BookIssueReviewScopeV2, BookIssueEvidenceReferenceV2, CompiledBookIssueNavigation, CompiledBookIssueOriginals } from './issue-review-types.js';
import type { BookReviewSynthesisRun } from './synthesis-persistence-types.js';
import type { BookReviewBasis, BookReviewLease, BookReviewUnit } from './task-types.js';
import type { BookReadingManifest, BookReadingResolver } from './reading-types.js';
import type { BookReviewEvidenceRange, BookReviewEvidenceRead, BookReviewEvidenceSearch } from './evidence-types.js';
import type { BookReviewDelivery, BookReviewRequestBinding } from './execution-types.js';
import type { BookReviewRawOutput } from './transport-types.js';
import type { ClosureIssueVersion, ClosureLedger, ClosureLedgerRound, ClosureSourceGrant, ClosureEvidenceReference } from './ledger-types.js';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
function bounded(value: unknown, maximum = 262144): string {
  const text = JSON.stringify(value); need(Buffer.byteLength(text) <= maximum, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); return text;
}
function resultRow(row: Row): StoredIssueV2 {
  return { id: String(row.id), projectId: String(row.project_id), taskId: String(row.task_id), runId: String(row.run_id),
    scopeId: String(row.scope_id), requestId: String(row.request_id), submission: parse(row.payload), hash: String(row.hash), createdAt: Number(row.created_at) };
}
function manifest(db: DatabaseSync, run: BookReviewSynthesisRun): BookReadingManifest {
  const task = db.prepare('SELECT basis FROM book_review_tasks WHERE project_id=? AND id=?').get(run.projectId, run.taskId); need(task);
  const basis = parse<BookReviewBasis>(task.basis); need(basis.basisHash === run.basisHash);
  return { ...basis.reading,
    chapters: db.prepare('SELECT payload FROM book_review_sources WHERE task_id=? ORDER BY ordinal').all(run.taskId).map(row => parse(row.payload)),
    units: db.prepare("SELECT payload FROM book_review_units WHERE task_id=? AND kind='prose' ORDER BY ordinal").all(run.taskId).map(row => parse<BookReviewUnit>(row.payload).prose!) };
}
/** Derived data belongs to exactly one caller-owned snapshot/load. Nothing is
 * retained by the persistence instance, and only fully replayed work enters the
 * indexes. The large text/page caches each retain at most one current entry. */
function replayContext(db: DatabaseSync, run: BookReviewSynthesisRun) {
  const task = db.prepare('SELECT basis FROM book_review_tasks WHERE project_id=? AND id=?').get(run.projectId, run.taskId); need(task);
  const taskBasis = parse<BookReviewBasis>(task.basis); need(taskBasis.basisHash === run.basisHash);
  const materialImpact = materialImpactReviewContext(taskBasis);
  let source: BookReadingManifest | undefined, reading: BookReadingResolver | undefined;
  let sourceEvidence: ReturnType<typeof bookSourceEvidenceResolver> | undefined;
  let pointsId = '', points: string[] = [];
  const prior: Work[] = [], local = new Map<string, Work[]>(), assessed = new Set<string>();
  return {
    prior, local, assessed, materialImpact, pending: null as Work | null,
    originals: null as { key: string; value: CompiledBookIssueOriginals } | null,
    reviewMode: null as { key: string; value: ReturnType<typeof bookSourceIssueReviewPolicy> } | null,
    navigation: null as { key: string; results: Array<BookReviewEvidenceRead | BookReviewEvidenceSearch>;
      compiled: { basisHash: string; value: CompiledBookIssueNavigation } | null } | null,
    source: () => source ??= manifest(db, run),
    points(candidateId: string) {
      reading ??= openBookReadingSources(db, run.projectId, source ??= manifest(db, run));
      if (pointsId !== candidateId) { points = [...reading(candidateId).text]; pointsId = candidateId; }
      return points;
    },
    sourceEvidence: () => sourceEvidence ??= bookSourceEvidenceResolver(db, run),
    accept(work: Work) {
      prior.push(work);
      if (!work.result) { this.pending = work; return; }
      const issueId = work.input.scope.issue.issueId, group = local.get(issueId) ?? [];
      group.push(work); local.set(issueId, group);
      if (work.result.submission.action === 'assess') assessed.add(issueId);
    },
  };
}
type ReplayContext = ReturnType<typeof replayContext>;
/** Validate and resolve one real window without the legacy combined navigation
 * payload budget. The V2 compiler subsequently splits its complete text into
 * independently delivered pages; it never truncates an oversized window. */
function readOne(run: BookReviewSynthesisRun, context: ReplayContext, range: BookReviewEvidenceRange): BookReviewEvidenceRead {
  const source = context.source();
  const original = source.chapters.find(item => item.candidateId === range.candidateId);
  need(original && original.textHash === range.textHash && Number.isSafeInteger(range.start) && Number.isSafeInteger(range.end)
    && range.start >= 0 && range.end > range.start && range.end <= original.codePoints && range.end - range.start <= 8000, 'BOOK_READING_SOURCE_MISMATCH');
  const points = context.points(range.candidateId);
  const identity = { basisHash: run.basisHash, sourceId: range.candidateId, textHash: range.textHash, start: range.start, end: range.end };
  const grant: ClosureSourceGrant = { id: `reread-${hash(identity)}`, ...identity, kind: 'prose', text: points.slice(range.start, range.end).join('') };
  const body = { version: 'book-review-evidence-read-v1' as const, taskId: run.taskId, basisHash: run.basisHash, manifestHash: source.hash,
    windows: [{ chapter: original.chapter, canonRevision: original.canonRevision, grant }] };
  return { ...body, hash: hash(body) };
}
function originalGrants(run: BookReviewSynthesisRun, context: ReplayContext, issue: ClosureIssueVersion): ClosureSourceGrant[] {
  // Preserve the manifest identity check even when every quote is a source record.
  context.source(); const grants = new Map<string, ClosureSourceGrant>();
  const resolve = issue.evidence.some(item => item.kind !== 'prose') ? context.sourceEvidence() : null;
  for (const evidence of issue.evidence) {
    const grant = evidence.kind === 'prose'
      ? readOne(run, context, { candidateId: evidence.sourceId, textHash: evidence.textHash, start: evidence.start, end: evidence.end }).windows[0]!.grant
      : resolve!(evidence);
    need(grant.kind === evidence.kind && grant.text === evidence.quote, 'BOOK_REVIEW_SOURCE_CHANGED');
    const old = grants.get(grant.id); need(!old || same(old, grant)); grants.set(grant.id, grant);
  }
  return [...grants.values()];
}
function basis(run: BookReviewSynthesisRun, ledgerHash: string): BookIssueOriginalBasis {
  return { projectId: run.projectId, taskId: run.taskId, runId: run.id, basisHash: run.basisHash, inputLedgerHash: ledgerHash };
}
function navigationResults(db: DatabaseSync, run: BookReviewSynthesisRun, context: ReplayContext, work: Work): Array<BookReviewEvidenceRead | BookReviewEvidenceSearch> {
  need(work.result); const command = work.result.submission, source = context.source();
  const key = hash({ input: work.input, result: work.result });
  if (context.navigation?.key === key) return context.navigation.results;
  need(command.action === 'search' || command.action === 'read');
  const results = command.action === 'search'
    ? [searchBookReviewEvidence(db, run.projectId, run.taskId, run.basisHash, source, command.query)]
    : command.ranges.map(range => readOne(run, context, range));
  context.navigation = { key, results, compiled: null }; return results;
}
function nextScope(db: DatabaseSync, run: BookReviewSynthesisRun, ledger: ClosureLedger, context: ReplayContext): BookIssueReviewInputV2 | null {
  need(run.importedLeafCount === run.leafCount, 'BOOK_REVIEW_LEAF_INCOMPLETE');
  if (context.pending) {
    need(context.prior.at(-1) === context.pending && context.pending.input.scope.inputLedgerHash === ledger.hash, 'CLOSURE_LEDGER_CHANGED');
    // This exact input was rebuilt and compared to the stored scope earlier in
    // this same replay. Reusing it neither reads a future page nor trusts a row.
    return context.pending.input;
  }
  const heads = new Map<string, ClosureIssueVersion>(); for (const issue of ledger.issues) heads.set(issue.issueId, issue);
  const issue = [...heads.values()].sort((a, b) => a.issueId < b.issueId ? -1 : a.issueId > b.issueId ? 1 : 0).find(item => !context.assessed.has(item.issueId));
  if (!issue) return null;
  const local = context.local.get(issue.issueId) ?? [], state = issueV2History(local);
  const originalBasis = basis(run, ledger.hash), originalKey = hash({ basis: originalBasis, issue });
  if (context.originals?.key !== originalKey)
    context.originals = { key: originalKey, value: compileBookIssueOriginals(originalBasis, issue, originalGrants(run, context, issue)) };
  const originals = context.originals.value;
  for (const work of local) need(same(work.input.scope.originals, originals.commitment), 'CLOSURE_LEDGER_CHANGED');
  let phase: BookIssueReviewScopeV2['phase'] = 'decision', page: BookIssueReviewScopeV2['page'] = null, grants: ClosureSourceGrant[] = [];
  let navigation = state.navigation, compiledNavigation: CompiledBookIssueNavigation | undefined;
  if (state.originalPages < originals.pages.length) {
    need(!state.active); phase = 'original-page'; ({ page, grants } = originals.pages[state.originalPages]!);
  } else if (state.active) {
    const command = state.active.work.result!.submission;
    if (command.action === 'revisit') {
      need(command.originalPageIndex < originals.pages.length); phase = 'original-page'; ({ page, grants } = originals.pages[command.originalPageIndex]!);
    } else {
      need(command.action === 'search' || command.action === 'read');
      const results = navigationResults(db, run, context, state.active.work), key = hash(originalBasis);
      if (context.navigation!.compiled?.basisHash !== key) context.navigation!.compiled = { basisHash: key,
        value: compileBookIssueNavigation(originalBasis, issueV2ResultIdentity(state.active.work), command.action, results) };
      compiledNavigation = context.navigation!.compiled!.value;
      if (state.active.commitment) need(same(state.active.commitment, compiledNavigation.commitment));
      const next = compiledNavigation.pages[state.active.index]; need(next);
      phase = 'navigation-page'; ({ page, grants } = next); navigation = compiledNavigation.commitment;
    }
  }
  let evidenceResult: BookIssueReviewScopeV2['evidenceResult'] = null;
  if (phase === 'decision') {
    const last = local.findLast(work => work.result?.submission.action === 'page'
      && work.input.scope.grants.some(grant => /\S/u.test(grant.text)));
    need(last?.result?.submission.action === 'page');
    // Each provider invocation is a fresh session. The decision receives the
    // latest actually adopted page's bounded quotes and exact result handle;
    // older evidence can be brought back with a real revisit/read request.
    grants = last.input.scope.grants;
    evidenceResult = issueV2ResultIdentity(last);
  }
  // Source work is still replayed in ordinal order below. This is only the
  // same issue's already-verified immutable criterion projection.
  if (context.reviewMode?.key !== originalKey)
    context.reviewMode = { key: originalKey, value: bookSourceIssueReviewPolicy(db, run, issue.issueId) };
  return buildBookIssueReviewV2Input({ version: 'book-issue-review-scope-v2', ...originalBasis,
    ...(context.materialImpact ? { materialImpact: context.materialImpact } : {}),
    issue: originals.commitment.issue, originals: originals.commitment, phase, page, grants,
    previousResult: state.previousResult, evidenceResult, coverage: issueV2Coverage(originals.commitment, state, compiledNavigation?.commitment),
    focus: state.pendingPages[0] ?? null, navigation, navigationRound: state.navigationRound,
    ...(context.reviewMode.value?.reviewMode === 'unsupported' ? { reviewMode: 'unsupported' as const } : {}),
    ...(context.reviewMode.value?.visualRequirement ? { visualRequirement: context.reviewMode.value.visualRequirement } : {}) });
}
function admitted(db: DatabaseSync, run: BookReviewSynthesisRun, input: BookIssueReviewInputV2, requestId: string, submission: BookIssueReviewSubmission) {
  validateBookIssueReviewV2Submission(submission, input);
  const row = db.prepare('SELECT * FROM book_review_requests WHERE id=? AND project_id=? AND task_id=?').get(requestId, run.projectId, run.taskId); need(row);
  const binding = parse<BookReviewRequestBinding>(row.binding);
  need(binding.version === 'book-review-request-v2' && binding.stage === 'issue-review' && binding.scopeId === input.scopeId
    && binding.scopeHash === input.scopeHash && binding.runId === run.id && same(binding.input, input));
  validateBookReviewExecutionBinding(db, run.projectId, requestId, binding);
  need(row.outcome !== null && parse<{ status: string }>(row.outcome).status === 'succeeded', 'BOOK_REVIEW_REQUEST_UNSETTLED');
  const raw = db.prepare('SELECT * FROM book_review_received_outputs WHERE project_id=? AND request_id=?').get(run.projectId, requestId);
  const delivery = db.prepare('SELECT * FROM book_review_deliveries WHERE project_id=? AND request_id=? AND task_id=?').get(run.projectId, requestId, run.taskId);
  need(raw && delivery, 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  const output = parse<BookReviewRawOutput>(raw.payload), proof = parse<BookReviewDelivery>(delivery.payload);
  const image = input.scope.visualRequirement?.image;
  need(image ? same(proof.visual, { version: 'book-source-image-delivery-v1', image })
    : !Object.hasOwn(proof, 'visual'), 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  need(same(parse(raw.binding), binding) && raw.payload_hash === hash(output) && delivery.hash === hash(proof)
    && proof.bindingHash === hash(binding) && proof.packetHash === binding.inputHash && proof.requestId === requestId
    && proof.projectId === run.projectId && proof.taskId === run.taskId && proof.role === 'user' && proof.occurrences === 1
    && output.toolCalls.length === 1 && output.toolCalls[0]!.name === 'submit_book_issue_review'
    && same(parse(output.toolCalls[0]!.arguments), submission), 'BOOK_REVIEW_ASSESSMENT_REQUIRED'); return binding;
}
/** Resolve citations only from this issue's actually adopted pages. Every work
 * entry has already passed exact scope, request, raw, delivery and billing
 * replay; identities in a model response alone confer no grant authority. */
function evidenceGrants(input: BookIssueReviewInputV2, references: BookIssueEvidenceReferenceV2[], prior: Work[]): ClosureSourceGrant[] {
  const grants = new Map<string, ClosureSourceGrant>(), seen = new Set<string>();
  for (const ref of references) {
    const work = prior.find(item => item.input.scopeId === ref.scopeId);
    need(work?.result && work.result.id === ref.resultId && work.result.hash === ref.resultHash && work.result.submission.action === 'page'
      && same(work.input.scope.issue, input.scope.issue) && same(work.input.scope.originals, input.scope.originals), 'BOOK_ISSUE_REVIEW_EVIDENCE');
    const grant = work.input.scope.grants.find(item => item.id === ref.grantId);
    need(grant && ref.start >= grant.start && ref.end <= grant.end && [...grant.text].slice(ref.start - grant.start, ref.end - grant.start).join('') === ref.quote,
      'BOOK_ISSUE_REVIEW_EVIDENCE');
    const citation = { grantId: ref.grantId, start: ref.start, end: ref.end, quote: ref.quote }, key = hash(citation);
    need(!seen.has(key), 'BOOK_ISSUE_REVIEW_EVIDENCE'); seen.add(key);
    const old = grants.get(grant.id); need(!old || same(old, grant)); grants.set(grant.id, grant);
  }
  return [...grants.values()];
}
function currentCommand(db: DatabaseSync, run: BookReviewSynthesisRun, context: ReplayContext, current: Work, prior: Work[]): void {
  need(current.result); const command = current.result.submission;
  if (command.action === 'search' || command.action === 'read') navigationResults(db, run, context, current);
  if (command.action === 'assess') {
    const grants = evidenceGrants(current.input, command.evidence, prior);
    if (current.input.scope.visualRequirement && command.visualAssessment?.relation !== 'unclear')
      need(grants.some(grant => grant.kind === 'prose' && /\S/u.test(grant.text)), 'BOOK_ISSUE_REVIEW_EVIDENCE');
  }
  // No future input is constructed here. Advancing the history projection is
  // cheap and checks only the result that has actually been received.
  issueV2History([...(context.local.get(current.input.scope.issue.issueId) ?? []), current]);
}
function issueRound(input: BookIssueReviewInputV2, result: StoredIssueV2, prior: Work[]) {
  const submission = result.submission; need(submission.action === 'assess');
  const evidence: ClosureEvidenceReference[] = submission.evidence.map(({ grantId, start, end, quote }) => ({ grantId, start, end, quote }));
  const round: ClosureLedgerRound = { roundId: `issue-round-${hash({ scopeId: input.scopeId, resultId: result.id })}`,
    basisHash: input.scope.basisHash, expectedLedgerHash: input.scope.inputLedgerHash, operations: [{ kind: 'update',
      issueId: input.scope.issue.issueId, expectedVersion: input.scope.issue.version, expectedHash: input.scope.issue.hash,
      disposition: submission.disposition, rationale: submission.rationale, evidence, supersededBy: null }] };
  const authority = { basisHash: input.scope.basisHash, allocations: [], grants: evidenceGrants(input, submission.evidence, prior) };
  const provenance = { version: 'book-issue-review-provenance-v2', scopeId: input.scopeId, scopeHash: input.scopeHash,
    resultId: result.id, resultHash: result.hash, requestId: result.requestId, originalsHash: input.scope.originals.hash,
    coverage: input.scope.coverage, evidenceReceiptsHash: hash(submission.evidence),
    ...(input.scope.visualRequirement ? { visualRequirementHash: input.scope.visualRequirement.hash,
      visualAssessmentHash: hash(submission.visualAssessment) } : {}) };
  return { round, authority, provenance };
}
function initialLedger(ledger: ClosureLedger, count: number): ClosureLedger {
  if (!count) return createClosureLedger(ledger.basisHash);
  const round = ledger.rounds[count - 1]; need(round && round.revision === count);
  const initial = { ...ledger, revision: count, hash: round.resultLedgerHash, rounds: ledger.rounds.slice(0, count),
    issues: ledger.issues.filter(issue => issue.roundRevision <= count) };
  validateClosureLedger(initial); return initial;
}
function replay(db: DatabaseSync, run: BookReviewSynthesisRun, initial: ClosureLedger) {
  const rows = db.prepare("SELECT * FROM book_review_work_scopes WHERE run_id=? AND (stage='issue-review' OR purpose IN ('source-part','source-reduce','source-classify','source-register')) ORDER BY ordinal").all(run.id);
  if (rows.length) need(run.importedLeafCount === run.leafCount);
  let state = initial, assessedCount = 0, resultCount = 0, pending = false, sourceStarted = false;
  let applyIssue: ReturnType<typeof createClosureLedgerReplay> | undefined;
  const context = replayContext(db, run), prior = context.prior;
  const sourceReplay = rows.some(row => row.stage === 'synthesis' || row.purpose === 'source-register') ? createBookSourceReviewReplay(db, run) : null;
  rows.forEach((row, index) => {
    need(!pending && row.ordinal === run.leafCount + index);
    const registration = row.stage === 'host-import' && row.purpose === 'source-register';
    const hasResult = registration ? !!db.prepare('SELECT 1 FROM book_review_ledger_rounds WHERE scope_id=?').get(row.id!)
      : !!db.prepare('SELECT 1 FROM book_review_work_results WHERE scope_id=?').get(row.id!);
    pending = !hasResult;
    if (row.stage === 'synthesis' || registration) {
      need(issueV2PassesComplete(prior), 'BOOK_REVIEW_PENDING_WORK');
      applyIssue = undefined;
      state = sourceReplay!.step(row, state); sourceStarted = true; if (hasResult && !registration) resultCount++; return;
    }
    need(!sourceStarted || sourceReplay!.phaseComplete(Number(row.created_at)), 'BOOK_REVIEW_PENDING_WORK');
    need(!context.pending); const expected = nextScope(db, run, state, context); need(expected);
    need(row.id === expected.scopeId && row.hash === expected.scopeHash && same(parse(row.payload), expected.scope)
      && row.project_id === run.projectId && row.task_id === run.taskId && row.run_id === run.id && row.stage === 'issue-review'
      && row.purpose === 'review-registered-issue' && Number.isSafeInteger(row.created_at) && Number(row.created_at) >= 0);
    const saved = db.prepare('SELECT * FROM book_review_work_results WHERE scope_id=?').get(row.id!);
    if (!saved) { context.accept({ input: expected, result: null }); return; }
    const result = resultRow(saved); resultCount++;
    need(result.projectId === run.projectId && result.taskId === run.taskId && result.runId === run.id && result.scopeId === expected.scopeId
      && result.hash === hash(result.submission) && result.id === `issue-result-${hash({ scopeId: expected.scopeId, requestId: result.requestId })}`
      && Number.isSafeInteger(result.createdAt) && result.createdAt >= 0);
    admitted(db, run, expected, result.requestId, result.submission); currentCommand(db, run, context, { input: expected, result }, prior);
    if (result.submission.action === 'assess') {
      const { round, authority, provenance } = issueRound(expected, result, prior);
      applyIssue ??= createClosureLedgerReplay(state);
      const applied = applyIssue(round, authority);
      const actual = db.prepare('SELECT * FROM book_review_ledger_rounds WHERE run_id=? AND scope_id=?').get(run.id, expected.scopeId); need(actual);
      need(actual.id === round.roundId && actual.request_id === result.requestId && actual.kind === 'model' && actual.project_id === run.projectId
        && actual.task_id === run.taskId && actual.revision === applied.receipt.revision && actual.input_ledger_hash === state.hash
        && actual.output_ledger_hash === applied.state.hash && same(parse(actual.payload), round) && same(parse(actual.receipt), applied.receipt)
        && same(parse(actual.provenance), provenance) && actual.created_at === result.createdAt);
      const added = applied.state.issues.slice(state.issues.length), versions = db.prepare('SELECT * FROM book_review_issue_versions WHERE round_id=?').all(round.roundId);
      need(versions.length === added.length);
      for (const issue of added) {
        const stored = versions.find(value => value.issue_id === issue.issueId && value.version === issue.version);
        need(stored && stored.project_id === run.projectId && stored.task_id === run.taskId && stored.run_id === run.id
          && stored.round_revision === issue.roundRevision && stored.hash === issue.hash && stored.created_at === result.createdAt && same(parse(stored.payload), issue));
      }
      state = applied.state; assessedCount++;
    } else need(!db.prepare('SELECT 1 FROM book_review_ledger_rounds WHERE scope_id=?').get(expected.scopeId));
    context.accept({ input: expected, result });
  });
  const sourceRounds = sourceReplay?.finish() ?? { modelRounds: 0, hostRounds: 0 };
  need(Number(db.prepare("SELECT COUNT(*) n FROM book_review_ledger_rounds WHERE run_id=? AND kind='model'").get(run.id)!.n) === assessedCount + sourceRounds.modelRounds);
  need(Number(db.prepare("SELECT COUNT(*) n FROM book_review_ledger_rounds WHERE run_id=? AND kind='host-import'").get(run.id)!.n) === run.importedLeafCount + sourceRounds.hostRounds);
  need(Number(db.prepare(`SELECT COUNT(*) n FROM book_review_work_results r JOIN book_review_work_scopes s ON s.id=r.scope_id
    WHERE r.run_id=? AND (s.stage='issue-review' OR s.purpose IN ('source-part','source-reduce','source-classify'))`).get(run.id)!.n) === resultCount);
  // Crucially, the last adopted navigation/page is not followed by nextScope:
  // a later independently admitted page may be too large or exceed capacity.
  return { state, prior, context };
}
function load(db: DatabaseSync, run: BookReviewSynthesisRun, ledger = loadBookReviewClosureLedger(db, run)) {
  const result = replay(db, run, initialLedger(ledger, run.importedLeafCount));
  need(same(result.state, ledger), 'CLOSURE_LEDGER_CHANGED'); return result;
}
/** Inspection reuses the same exact admission replay as live work and restore. */
export function bookIssueReviewVisualHistory(db: DatabaseSync, run: BookReviewSynthesisRun): Work[] {
  return load(db, run).prior;
}
export function replayBookIssueReviewsV2(db: DatabaseSync, run: BookReviewSynthesisRun, initial: ClosureLedger): ClosureLedger { return replay(db, run, initial).state; }
export function bookIssueReviewV2Finished(db: DatabaseSync, run: BookReviewSynthesisRun, ledger: ClosureLedger): boolean {
  const { context } = load(db, run, ledger);
  return !context.pending && ledger.issues.every(issue => context.assessed.has(issue.issueId));
}
export class BookIssueReviewV2Persistence {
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
  prepare(lease: BookReviewLease, runId: string): BookIssueReviewInputV2 | null {
    this.lease(lease); const run = this.run(lease.projectId, runId); need(run.taskId === lease.taskId);
    need(bookSourceReviewAllowsIssuePhase(this.db, run), 'BOOK_REVIEW_PENDING_WORK');
    need(!this.db.prepare(`SELECT 1 FROM book_review_work_scopes s WHERE run_id=? AND stage IN ('synthesis','final-review')
      AND NOT EXISTS(SELECT 1 FROM book_review_work_results r WHERE r.scope_id=s.id) LIMIT 1`).get(runId), 'BOOK_REVIEW_PENDING_WORK');
    const current = load(this.db, run), next = nextScope(this.db, run, current.state, current.context); if (!next) return null;
    if (!this.db.prepare('SELECT 1 FROM book_review_work_scopes WHERE id=?').get(next.scopeId))
      this.db.prepare('INSERT INTO book_review_work_scopes VALUES(?,?,?,?,?,?,?,?,?,?)').run(next.scopeId, run.projectId, run.taskId, run.id,
        Number(this.db.prepare('SELECT COALESCE(MAX(ordinal),-1)+1 n FROM book_review_work_scopes WHERE run_id=?').get(runId)!.n),
        'issue-review', 'review-registered-issue', bounded(next.scope), next.scopeHash, this.host.now());
    return next;
  }
  private selection(lease: BookReviewLease, scopeId: string) {
    this.lease(lease); const row = this.db.prepare("SELECT * FROM book_review_work_scopes WHERE project_id=? AND task_id=? AND id=? AND stage='issue-review'").get(lease.projectId, lease.taskId, scopeId);
    need(row, 'BOOK_ISSUE_SCOPE_REQUIRED'); const run = this.run(lease.projectId, String(row.run_id));
    need(bookSourceReviewAllowsIssuePhase(this.db, run), 'BOOK_REVIEW_PENDING_WORK');
    const current = load(this.db, run), input = nextScope(this.db, run, current.state, current.context);
    need(input && input.scopeId === scopeId && !current.prior.find(work => work.input.scopeId === scopeId)?.result, 'BOOK_ISSUE_ALREADY_REVIEWED');
    return { run, current, input };
  }
  input(lease: BookReviewLease, scopeId: string): BookIssueReviewInputV2 { return this.selection(lease, scopeId).input; }
  adopt(lease: BookReviewLease, requestId: string, submission: BookIssueReviewSubmission, permit?: BookReviewRecoveryPermit): StoredIssueV2 {
    this.lease(lease); need(submission && typeof submission === 'object');
    const old = this.db.prepare('SELECT * FROM book_review_work_results WHERE request_id=? AND project_id=? AND task_id=?').get(requestId, lease.projectId, lease.taskId);
    if (old) {
      const result = resultRow(old), run = this.run(lease.projectId, result.runId); need(bookSourceReviewAllowsIssuePhase(this.db, run), 'BOOK_REVIEW_PENDING_WORK');
      const row = this.db.prepare('SELECT payload FROM book_review_work_scopes WHERE id=?').get(result.scopeId); need(row);
      const input = buildBookIssueReviewV2Input(parse(row.payload)), binding = admitted(this.db, run, input, requestId, submission);
      assertBookReviewResultOwner(this.db, lease, binding, permit);
      need(same(result.submission, submission), 'BOOK_REVIEW_ASSESSMENT_CONFLICT'); load(this.db, run); return result;
    }
    const { run, current, input } = this.selection(lease, submission.scopeId), binding = admitted(this.db, run, input, requestId, submission);
    assertBookReviewResultOwner(this.db, lease, binding, permit);
    const now = this.host.now(), result: StoredIssueV2 = { id: `issue-result-${hash({ scopeId: input.scopeId, requestId })}`,
      projectId: run.projectId, taskId: run.taskId, runId: run.id, scopeId: input.scopeId, requestId,
      submission: submission as BookIssueReviewSubmissionV2, hash: hash(submission), createdAt: now };
    const prior = current.prior.filter(work => work.result); currentCommand(this.db, run, current.context, { input, result }, prior);
    this.db.prepare('INSERT INTO book_review_work_results VALUES(?,?,?,?,?,?,?,?,?)').run(result.id, run.projectId, run.taskId, run.id,
      input.scopeId, requestId, bounded(submission), result.hash, now);
    if (result.submission.action === 'assess') {
      const { round, authority, provenance } = issueRound(input, result, prior), applied = applyClosureLedgerRound(current.state, round, authority);
      this.db.prepare('INSERT INTO book_review_ledger_rounds VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(round.roundId, run.projectId, run.taskId, run.id,
        applied.receipt.revision, 'model', input.scopeId, requestId, current.state.hash, applied.state.hash,
        bounded(round), bounded(applied.receipt, 64000), bounded(provenance, 16000), now);
      for (const issue of applied.state.issues.slice(current.state.issues.length)) this.db.prepare('INSERT INTO book_review_issue_versions VALUES(?,?,?,?,?,?,?,?,?,?)')
        .run(run.projectId, run.taskId, run.id, issue.issueId, issue.version, round.roundId, issue.roundRevision, bounded(issue), issue.hash, now);
      const changed = this.db.prepare('UPDATE book_review_closure_runs SET ledger_revision=?,ledger_hash=? WHERE id=? AND ledger_revision=? AND ledger_hash=?')
        .run(applied.state.revision, applied.state.hash, run.id, current.state.revision, current.state.hash);
      need(Number(changed.changes) === 1, 'CLOSURE_LEDGER_CHANGED');
    }
    this.host.adopted(requestId); return result;
  }
  progress(projectId: string, runId: string): BookIssueReviewProgress {
    const run = this.run(projectId, runId), rows = this.db.prepare("SELECT s.payload scope,r.* FROM book_review_work_scopes s LEFT JOIN book_review_work_results r ON r.scope_id=s.id WHERE s.run_id=? AND s.stage='issue-review' ORDER BY s.ordinal").all(run.id);
    const work: Work[] = rows.map(row => ({ input: buildBookIssueReviewV2Input(parse(row.scope)), result: row.id === null ? null : resultRow(row) }));
    const groups = new Map<string, Work[]>(); for (const entry of work) if (entry.result) {
      const group = groups.get(entry.input.scope.issue.issueId) ?? []; group.push(entry); groups.set(entry.input.scope.issue.issueId, group);
    }
    const groupEntries = [...groups.entries()], states = groupEntries.map(([, group]) => issueV2History(group));
    return { runId, issueCount: Number(this.db.prepare('SELECT COUNT(DISTINCT issue_id) n FROM book_review_issue_versions WHERE run_id=?').get(run.id)!.n),
      assessedIssues: work.filter(entry => entry.result?.submission.action === 'assess').length,
      navigationRequests: work.filter(entry => entry.result && ['search', 'read', 'revisit'].includes(entry.result.submission.action)).length,
      pendingScopeId: work.find(entry => !entry.result)?.input.scopeId ?? null, pageRequests: work.filter(entry => entry.result?.submission.action === 'page').length,
      activeIssueId: groupEntries.find((_, index) => !states[index]!.terminal)?.[0] ?? null,
      unavailableIssues: states.filter(state => state.unavailable.size > 0).length, needsEvidencePages: states.reduce((sum, state) => sum + state.pendingPages.length, 0) };
  }
}
