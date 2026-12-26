import { type BookReviewRecoveryPermit, assertBookReviewResultOwner } from './execution-persistence.js';
import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { assertWholeBookReviewTask, bookReviewBasisCurrent } from './task-source.js';
import { bookReviewSynthesisRunRow, bookReviewSynthesisLeaves, loadBookReviewClosureLedger } from './synthesis-persistence.js';
import { bookSourceReviewAggregate, bookSourceEvidenceResolver } from './source-review-persistence.js';
import { bookIssueReviewFinished } from './issue-review-persistence.js';
import { closureDispositionsHash, closureReviewNodeHash, evaluateClosureGate } from './ledger.js';
import { closureInventoryAssessmentsHash, validateClosureInventoryAssessments } from './inventory-assessment.js';
import { openBookReadingSources } from './reading-source.js';
import { BOOK_AGGREGATE_REVIEW_LIMITS, validateBookAggregateReviewInput, validateBookAggregateReviewSubmission, collectBookAggregateConcerns,
  collectBookAggregateV3Concerns } from './aggregate-review-domain.js';
import type { BookAggregateReviewInput, BookAggregateReviewScope, BookAggregateReviewSubmission, BookAggregateReviewDependency, BookAggregateIssueHead } from './aggregate-review-types.js';
import type { BookReviewBasis, BookReviewLease, BookReviewUnit } from './task-types.js';
import type { BookReviewSynthesisRun } from './synthesis-persistence-types.js';
import type { BookReviewRequestBinding, BookReviewDelivery } from './execution-types.js';
import type { BookReviewRawOutput } from './transport-types.js';
import type { ClosureGateDecision, ClosureIssueEvidence, ClosureLedger, ClosureReviewNode, ClosureReviewReceiptProof,
  ClosureReviewUnit, ClosureSourceGrant, ClosureVerdict } from './ledger-types.js';
import type { ClosureInventoryAssessmentAuthorityV2, ClosureInventoryAssessmentAuthorityV3 } from './inventory-assessment-types.js';
import { compileBookReviewDocument } from './review-document-pages.js';
import type { CompiledBookReviewDocument } from './review-document-types.js';
import { compileBookRepairTargetCommitment, compileBookRepairTargetUniverse } from './repair-target-domain.js';
import { bookRepairTargetBasis, bookRepairIssueTargets, bookRepairConcernTargets, mergeBookRepairConcerns } from './repair-target-persistence.js';
import type { BookRepairConcernTargetSource, BookRepairIssueTargetSource } from './repair-target-types.js';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
const purposes = "('book-reduce','book-reconcile','book-final')";
function need(value: unknown, code = 'BOOK_AGGREGATE_REVIEW_INVALID'): asserts value {
  if (!value) throw new DomainError(code, 'Whole-book review requires ordered admitted assessments, current complete issue/source reconciliation and an actual final judgement.');
}
function bounded(value: unknown): string {
  const text = JSON.stringify(value); need(Buffer.byteLength(text) <= 262144, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); return text;
}
export interface StoredBookAggregateReview {
  id: string; projectId: string; taskId: string; runId: string; scopeId: string; requestId: string;
  submission: BookAggregateReviewSubmission; hash: string; createdAt: number;
}
export interface BookAggregateReviewProgress {
  runId: string; reduceRequests: number; reconcileRequests: number; finalResultId: string | null;
  finalVerdict: ClosureVerdict | null; gateAllowed: boolean | null; pendingScopeId: string | null;
  current: boolean; gateReasons: string[];
  finalSummary: string | null;
}
interface Work { input: BookAggregateReviewInput; result: StoredBookAggregateReview | null }
interface NodeEntry { node: ClosureReviewNode; dependency: BookAggregateReviewDependency; proof: ClosureReviewReceiptProof;
  original?: CompiledBookReviewDocument; targetConcerns: BookRepairConcernTargetSource[] }
interface Context {
  db: DatabaseSync;
  version: BookAggregateReviewScope['version'];
  run: BookReviewSynthesisRun; ledger: ClosureLedger; source: ClosureInventoryAssessmentAuthorityV2 | ClosureInventoryAssessmentAuthorityV3;
  entries: NodeEntry[]; heads: ClosureLedger['issues']; total: number;
  sourceHash: string; dispositionsHash: string; hostChecks: BookAggregateReviewScope['hostChecks'];
  repairContext?: BookAggregateReviewScope['repairContext'];
  issueTargets: BookRepairIssueTargetSource[];
  issueProjections: Map<string, BookAggregateIssueHead>;
  resolve(evidence: ClosureIssueEvidence): ClosureSourceGrant;
}
/** Freeze the aggregate phase at its first immutable scope. Host-import, source
 * and issue identities keep their original recipes. Reject mixed histories. */
function aggregateVersion(db: DatabaseSync, run: BookReviewSynthesisRun): BookAggregateReviewScope['version'] {
  const rows = db.prepare(`SELECT payload FROM book_review_work_scopes WHERE run_id=? AND purpose IN ${purposes} ORDER BY ordinal`).all(run.id);
  const versions = rows.map(row => parse<{ version: string }>(row.payload).version);
  const version = versions[0] ?? 'book-aggregate-review-scope-v5';
  need(['book-aggregate-review-scope-v1', 'book-aggregate-review-scope-v2', 'book-aggregate-review-scope-v3', 'book-aggregate-review-scope-v4', 'book-aggregate-review-scope-v5'].includes(version)
    && versions.every(value => value === version), 'BOOK_AGGREGATE_REVIEW_VERSION_CHANGED');
  return version as BookAggregateReviewScope['version'];
}
function inputFor(scope: BookAggregateReviewScope): BookAggregateReviewInput {
  const scopeHash = hash(scope), input = { scopeId: `aggregate-scope-${scopeHash}`, scopeHash, scope };
  validateBookAggregateReviewInput(input); return input;
}
function resultRow(row: Row): StoredBookAggregateReview {
  return { id: String(row.id), projectId: String(row.project_id), taskId: String(row.task_id), runId: String(row.run_id),
    scopeId: String(row.scope_id), requestId: String(row.request_id), submission: parse(row.payload), hash: String(row.hash), createdAt: Number(row.created_at) };
}
function work(db: DatabaseSync, run: BookReviewSynthesisRun): Work[] {
  return db.prepare(`SELECT * FROM book_review_work_scopes WHERE run_id=? AND purpose IN ${purposes} ORDER BY ordinal`).all(run.id).map(row => {
    const input = inputFor(parse(row.payload));
    need(row.id === input.scopeId && row.hash === input.scopeHash && row.purpose === input.scope.purpose
      && row.stage === (input.scope.purpose === 'book-final' ? 'final-review' : 'synthesis') && row.project_id === run.projectId && row.task_id === run.taskId);
    const stored = db.prepare('SELECT * FROM book_review_work_results WHERE scope_id=?').get(row.id!);
    const result = stored ? resultRow(stored) : null;
    if (result) {
      need(result.hash === hash(result.submission) && result.projectId === run.projectId && result.taskId === run.taskId && result.runId === run.id
        && result.id === `aggregate-result-${hash({ scopeId: input.scopeId, requestId: result.requestId })}`);
      admitted(db, run, input, result.requestId, result.submission);
    }
    return { input, result };
  });
}
function entry(node: ClosureReviewNode, dependency: Omit<BookAggregateReviewDependency, 'nodeId' | 'nodeHash' | 'unit' | 'verdict' | 'findings'>): NodeEntry {
  const nodeHash = closureReviewNodeHash(node);
  return { node, targetConcerns: [], dependency: { nodeId: node.id, nodeHash, unit: node.unit, verdict: node.verdict, findings: node.findings, ...dependency },
    proof: { id: node.receiptId, basisHash: node.basisHash, kind: 'assessment', status: 'valid', nodeHash } };
}
function context(db: DatabaseSync, run: BookReviewSynthesisRun, knownLedger?: ClosureLedger): Context {
  assertWholeBookReviewTask(db, run.projectId, run.taskId);
  const version = aggregateVersion(db, run);
  const ledger = knownLedger ?? loadBookReviewClosureLedger(db, run);
  need(ledger.hash === run.ledgerHash && bookIssueReviewFinished(db, run, ledger), 'BOOK_ISSUE_REVIEW_INCOMPLETE');
  const { authority: source, originals: sourceRows } = bookSourceReviewAggregate(db, run, ledger);
  const heads = [...new Map(ledger.issues.map(issue => [issue.issueId, issue])).values()].sort((a, b) => a.issueId.localeCompare(b.issueId, 'en'));
  const hostChecks: Context['hostChecks'] = { sourceCoverageValid: true, reasons: [] };
  try { validateClosureInventoryAssessments(source, run.basisHash, new Map(heads.map(issue => [issue.issueId, issue]))); }
  catch (error) { if (!(error instanceof DomainError)) throw error; hostChecks.sourceCoverageValid = false; hostChecks.reasons.push(error.code); }
  if (heads.some(issue => issue.disposition === 'open')) hostChecks.reasons.push('CLOSURE_ISSUES_OPEN');
  if (heads.some(issue => issue.disposition === 'unavailable')) hostChecks.reasons.push('CLOSURE_ISSUES_UNAVAILABLE');
  const leaves = bookReviewSynthesisLeaves(db, run), entries: NodeEntry[] = [];
  leaves.forEach((leaf, ordinal) => {
    const node: ClosureReviewNode = { id: `book-leaf-${leaf.scope.assessmentId}`, kind: 'leaf', basisHash: run.basisHash,
      inputLedgerHash: leaf.round.outputLedgerHash, outputLedgerHash: null, receiptId: `book-leaf-proof-${leaf.scope.assessmentId}`,
      findings: leaf.round.receipt.changed.map(issue => ({ ...issue, ledgerHash: leaf.round.outputLedgerHash })),
      unit: { id: leaf.scope.unitId, kind: 'prose', hash: leaf.scope.unitHash }, dependencies: [], verdict: 'assessed', dispositionsHash: null, sourceAssessmentsHash: null };
    const item = entry(node, { order: { start: ordinal, end: ordinal + 1 }, summary: leaf.assessment.summary, concerns: [], assessment: leaf.assessment });
    if (version !== 'book-aggregate-review-scope-v1') item.original = compileBookReviewDocument({ projectId: run.projectId, taskId: run.taskId,
      runId: run.id, basisHash: run.basisHash, kind: 'leaf-assessment', sourceId: leaf.scope.assessmentId, sourceHash: leaf.scope.assessmentHash }, leaf.rawText);
    entries.push(item);
  });
  for (const row of sourceRows) {
    const output = row.result.submission, scope = row.input.scope;
    const node: ClosureReviewNode = { id: `book-source-${row.result.id}`, kind: 'leaf', basisHash: run.basisHash,
      inputLedgerHash: row.outputLedgerHash, outputLedgerHash: null, receiptId: `book-source-proof-${row.result.id}`, findings: [],
      unit: { id: `book-source-unit-${scope.source.itemId}`, kind: 'inventory', hash: scope.source.contentHash }, dependencies: [],
      verdict: output.status === 'unavailable' ? 'unavailable' : 'assessed', dispositionsHash: null, sourceAssessmentsHash: null };
    const item = entry(node, { order: null, summary: output.summary, concerns: [], assessment: output });
    if (version !== 'book-aggregate-review-scope-v1') item.original = compileBookReviewDocument({ projectId: run.projectId, taskId: run.taskId,
      runId: run.id, basisHash: run.basisHash, kind: 'source-assessment', sourceId: row.result.id, sourceHash: row.result.hash }, row.rawText);
    entries.push(item);
  }
  need(leaves.length > 0 && sourceRows.length === source.items.length, 'BOOK_REVIEW_LEAF_INCOMPLETE');
  const task = db.prepare('SELECT basis FROM book_review_tasks WHERE id=?').get(run.taskId)!;
  const basis = parse<BookReviewBasis>(task.basis);
  const manifest = { ...basis.reading, chapters: db.prepare('SELECT payload FROM book_review_sources WHERE task_id=? ORDER BY ordinal').all(run.taskId).map(row => parse<any>(row.payload)),
    units: db.prepare("SELECT payload FROM book_review_units WHERE task_id=? AND kind='prose' ORDER BY ordinal").all(run.taskId).map(row => parse<BookReviewUnit>(row.payload).prose!) };
  const prose = openBookReadingSources(db, run.projectId, manifest), original = bookSourceEvidenceResolver(db, run);
  const completion = db.prepare("SELECT 1 FROM book_completion_steps WHERE project_id=? AND kind='review' AND child_id=?").get(run.projectId, run.taskId);
  return { db, version, run, ledger, source, entries, heads, total: leaves.length, issueProjections: new Map(),
    issueTargets: (version === 'book-aggregate-review-scope-v3' || (version === 'book-aggregate-review-scope-v4' || version === 'book-aggregate-review-scope-v5')) ? bookRepairIssueTargets(db, run, heads, source) : [],
    sourceHash: closureInventoryAssessmentsHash(source), dispositionsHash: closureDispositionsHash(ledger), hostChecks,
    ...(completion ? { repairContext: (version === 'book-aggregate-review-scope-v3' || (version === 'book-aggregate-review-scope-v4' || version === 'book-aggregate-review-scope-v5'))
      ? { version: 'book-repair-context-v2' as const, chapterCount: basis.reading.chapterCount, maxAppendChapters: 100 }
      : { version: 'book-repair-context-v1' as const, chapterCount: basis.reading.chapterCount,
      issues: heads.filter(head => ['open', 'unavailable'].includes(head.disposition)).map(({ issueId, version, hash }) => ({ issueId, version, hash })), maxAppendChapters: 100 } } : {}),
    resolve(evidence) {
      if (evidence.kind !== 'prose') return original(evidence);
      const text = prose(evidence.sourceId), points = [...text.text];
      need(text.textHash === evidence.textHash && evidence.start >= 0 && evidence.end <= points.length
        && points.slice(evidence.start, evidence.end).join('') === evidence.quote, 'BOOK_REVIEW_SOURCE_CHANGED');
      return { id: `aggregate-grant-${hash({ basisHash: run.basisHash, sourceId: evidence.sourceId, textHash: evidence.textHash, start: evidence.start, end: evidence.end })}`,
        basisHash: run.basisHash, kind: 'prose', sourceId: evidence.sourceId,
        textHash: evidence.textHash, start: evidence.start, end: evidence.end, text: evidence.quote };
    } };
}
function grantsFor(ctx: Context, evidence: ClosureIssueEvidence[]) {
  const grants = new Map<string, ClosureSourceGrant>();
  for (const item of evidence) { const grant = ctx.resolve(item); const old = grants.get(grant.id); need(!old || same(old, grant)); grants.set(grant.id, grant); }
  return [...grants.values()];
}
function make(ctx: Context, purpose: BookAggregateReviewScope['purpose'], dependencies: NodeEntry[], page: BookAggregateReviewScope['page'] = null,
  issueHeads: Context['heads'] = [], sourceAssessments: BookAggregateReviewScope['sourceAssessments'] = []): BookAggregateReviewInput {
  if (purpose !== 'book-reconcile' && ctx.version === 'book-aggregate-review-scope-v1') {
    const mentioned = new Set(dependencies.flatMap(item => item.dependency.findings.map(finding => finding.issueId)));
    issueHeads = ctx.heads.filter(head => mentioned.has(head.issueId));
    need(issueHeads.length <= 128, 'BOOK_REVIEW_INPUT_LIMIT');
  }
  // V2 has already delivered every full issue in its fixed reconciliation
  // page. Subsequent reducers carry exact adopted references on this ledger,
  // rather than expanding them back into all long questions on every level.
  if (ctx.version === 'book-aggregate-review-scope-v2') {
    const concerns = new Set(dependencies.flatMap(item => item.dependency.concerns.map(concern => concern.hash)));
    need(concerns.size <= BOOK_AGGREGATE_REVIEW_LIMITS.concerns, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE');
  }
  const orders = dependencies.flatMap(item => item.dependency.order ? [item.dependency.order] : []);
  const sequence = orders.length ? { start: orders[0]!.start, end: orders.at(-1)!.end, total: ctx.total } : null;
  const evidence = [...((ctx.version === 'book-aggregate-review-scope-v4' || ctx.version === 'book-aggregate-review-scope-v5') ? [] : issueHeads.flatMap(issue => issue.evidence)), ...dependencies.flatMap(item => item.dependency.concerns.flatMap(concern => concern.evidence))];
  const grants = grantsFor(ctx, evidence); need(grants.length <= 64, 'BOOK_REVIEW_INPUT_LIMIT');
  const targets = (ctx.version === 'book-aggregate-review-scope-v3' || (ctx.version === 'book-aggregate-review-scope-v4' || ctx.version === 'book-aggregate-review-scope-v5'))
    ? compileBookRepairTargetCommitment(bookRepairTargetBasis(ctx.run), [...ctx.issueTargets, ...mergeBookRepairConcerns(dependencies.map(item => item.targetConcerns))]) : null;
  return inputFor({ ...((ctx.version === 'book-aggregate-review-scope-v3' || (ctx.version === 'book-aggregate-review-scope-v4' || ctx.version === 'book-aggregate-review-scope-v5')) ? { version: ctx.version, documentPage: null, targets: targets! }
    : ctx.version === 'book-aggregate-review-scope-v2'
    ? { version: ctx.version, documentPage: null } : { version: ctx.version }), taskId: ctx.run.taskId, basisHash: ctx.run.basisHash, runId: ctx.run.id,
    inputLedgerHash: ctx.ledger.hash, purpose, sequence, dependencies: dependencies.map(item => item.dependency), grants,
    issueHeads: (ctx.version === 'book-aggregate-review-scope-v4' || ctx.version === 'book-aggregate-review-scope-v5') ? issueHeads.map(head => {
      const projection = ctx.issueProjections.get(head.issueId); need(projection && projection.hash === head.hash, 'BOOK_AGGREGATE_ISSUE_PAGES_INCOMPLETE'); return projection;
    }) : issueHeads, ...((ctx.version === 'book-aggregate-review-scope-v4' || ctx.version === 'book-aggregate-review-scope-v5') ? { issueDocumentPage: null } : {}), sourceAssessments, page, dispositionsHash: purpose === 'book-reduce' ? null : ctx.dispositionsHash,
    sourceAssessmentsHash: purpose === 'book-reduce' ? null : ctx.sourceHash, hostChecks: ctx.hostChecks,
    ...(purpose === 'book-final' && ctx.repairContext ? { repairContext: ctx.repairContext } : {}) } as BookAggregateReviewScope);
}
function adoptedEntry(ctx: Context, current: Work, entries: NodeEntry[]): NodeEntry {
  need(current.result); const { input, result } = current, scope = input.scope, output = result.submission;
  const v3 = (scope.version === 'book-aggregate-review-scope-v3' || (scope.version === 'book-aggregate-review-scope-v4' || scope.version === 'book-aggregate-review-scope-v5'));
  const concerns = v3 ? collectBookAggregateV3Concerns(input, output) : collectBookAggregateConcerns(input, output);
  const inherited = new Set(scope.dependencies.flatMap(dependency => dependency.concerns.map(concern => concern.hash)));
  const unit: ClosureReviewUnit | null = scope.purpose === 'book-reconcile'
    ? { id: `book-reconcile-unit-${input.scopeHash}`, kind: 'reconcile', hash: input.scopeHash } : null;
  const node: ClosureReviewNode = { id: `book-aggregate-node-${result.id}`, kind: scope.purpose === 'book-final' ? 'final' : unit ? 'leaf' : 'reduce',
    basisHash: ctx.run.basisHash, inputLedgerHash: scope.inputLedgerHash, outputLedgerHash: null, receiptId: `book-aggregate-proof-${result.id}`,
    findings: output.existingFindings.map(issue => ({ ...issue, ledgerHash: scope.inputLedgerHash })),
    ...((scope.version === 'book-aggregate-review-scope-v3' || (scope.version === 'book-aggregate-review-scope-v4' || scope.version === 'book-aggregate-review-scope-v5')) ? { targets: structuredClone(scope.targets) } : {}),
    concernHashes: concerns.filter(concern => !inherited.has(concern.hash)).map(concern => concern.hash), unit, dependencies: scope.dependencies.map(dep => ({ nodeId: dep.nodeId, hash: dep.nodeHash })),
    verdict: output.verdict, dispositionsHash: scope.dispositionsHash, sourceAssessmentsHash: scope.sourceAssessmentsHash };
  const item = entry(node, { order: scope.sequence ? { start: scope.sequence.start, end: scope.sequence.end } : null,
    summary: output.summary, concerns: v3 ? [] : concerns, assessment: v3
      ? { version: 'book-aggregate-projection-v1', resultId: result.id, resultHash: result.hash, requestId: result.requestId,
        summary: output.summary, verdict: output.verdict } : output });
  if (v3) {
    item.dependency.findings = [];
    const inheritedSources = scope.dependencies.map(dependency => {
      const ancestor = entries.find(entry => entry.node.id === dependency.nodeId && entry.dependency.nodeHash === dependency.nodeHash);
      need(ancestor, 'BOOK_REPAIR_TARGETS_CHANGED'); return ancestor.targetConcerns;
    });
    item.targetConcerns = mergeBookRepairConcerns([...inheritedSources, bookRepairConcernTargets(ctx.db, ctx.run, input, result, concerns)]);
  }
  return item;
}
function oversized(error: unknown): boolean {
  return error instanceof DomainError && ['BOOK_REVIEW_INPUT_LIMIT', 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'].includes(error.code);
}
function documentInput(ctx: Context, original: CompiledBookReviewDocument, pageIndex: number, previous: Work | null, inherited: NodeEntry): BookAggregateReviewInput {
  need(ctx.version !== 'book-aggregate-review-scope-v1');
  return inputFor({ version: ctx.version, taskId: ctx.run.taskId, basisHash: ctx.run.basisHash, runId: ctx.run.id,
    inputLedgerHash: ctx.ledger.hash, purpose: 'book-reduce', sequence: null, dependencies: [], grants: [], issueHeads: [],
    sourceAssessments: [], page: null, dispositionsHash: null, sourceAssessmentsHash: null, hostChecks: ctx.hostChecks,
    ...((ctx.version === 'book-aggregate-review-scope-v4' || ctx.version === 'book-aggregate-review-scope-v5') ? { issueDocumentPage: null } : {}),
    documentPage: { manifest: original.manifest, page: original.pages[pageIndex]!, previous: previous?.result
      ? { resultHash: previous.result.hash, summary: previous.result.submission.summary } : null },
    ...((ctx.version === 'book-aggregate-review-scope-v3' || (ctx.version === 'book-aggregate-review-scope-v4' || ctx.version === 'book-aggregate-review-scope-v5')) ? { targets: compileBookRepairTargetCommitment(bookRepairTargetBasis(ctx.run),
      [...ctx.issueTargets, ...inherited.targetConcerns]) } : {}) } as BookAggregateReviewScope);
}
/** Each page is a real reduce node, linked back to the original leaf. Only the
 * last projection enters the aggregate frontier; every page remains in the DAG.
 * Retain earlier unavailable judgements and concerns even if a later page is clean. */
function documentEntry(ctx: Context, origin: NodeEntry, previous: NodeEntry, current: Work, resultSet: unknown[]): NodeEntry {
  need(current.result && origin.original);
  const { input, result } = current, output = result.submission;
  const v3 = (input.scope.version === 'book-aggregate-review-scope-v3' || (input.scope.version === 'book-aggregate-review-scope-v4' || input.scope.version === 'book-aggregate-review-scope-v5'));
  const inherited = new Map(previous.dependency.concerns.map(value => [value.hash, value]));
  const fresh = v3 ? collectBookAggregateV3Concerns(input, output) : collectBookAggregateConcerns(input, output), newHashes: string[] = [];
  for (const concern of fresh) {
    const known = inherited.get(concern.hash); need(!known || same(known, concern), 'BOOK_AGGREGATE_CONCERN_CHANGED');
    if (!known) { inherited.set(concern.hash, concern); newHashes.push(concern.hash); }
  }
  const verdicts = [previous.node.verdict, output.verdict];
  const verdict: ClosureVerdict = verdicts.includes('unavailable') ? 'unavailable' : verdicts.includes('needs-writing') ? 'needs-writing'
    : verdicts.includes('needs-revision') ? 'needs-revision' : 'complete';
  const node: ClosureReviewNode = { id: `book-aggregate-node-${result.id}`, kind: 'reduce', basisHash: ctx.run.basisHash,
    inputLedgerHash: input.scope.inputLedgerHash, outputLedgerHash: null, receiptId: `book-aggregate-proof-${result.id}`,
    findings: [], concernHashes: newHashes, unit: null, dependencies: [{ nodeId: previous.node.id, hash: previous.dependency.nodeHash }],
    ...((input.scope.version === 'book-aggregate-review-scope-v3' || (input.scope.version === 'book-aggregate-review-scope-v4' || input.scope.version === 'book-aggregate-review-scope-v5')) ? { targets: structuredClone(input.scope.targets) } : {}),
    verdict, dispositionsHash: null, sourceAssessmentsHash: null };
  const item = entry(node, { order: origin.dependency.order, summary: output.summary, concerns: v3 ? [] : [...inherited.values()],
    assessment: { version: 'book-review-document-projection-v1', manifest: origin.original.manifest, resultSetHash: hash(resultSet),
      summary: output.summary, verdict } });
  if (v3) item.targetConcerns = mergeBookRepairConcerns([previous.targetConcerns, bookRepairConcernTargets(ctx.db, ctx.run, input, result, fresh)]);
  return item;
}
/** Replay deterministic complete pagination followed by balanced, adjacent
 * reduction levels. Carrying a singleton preserves order without excess depth. */
function schedule(ctx: Context, prior: Work[], replayOnly = false): { next: BookAggregateReviewInput | null; entries: NodeEntry[]; final: NodeEntry | null } {
  const entries = [...ctx.entries], reconciled: NodeEntry[] = []; let index = 0;
  const stop = {};
  let next: BookAggregateReviewInput | null = null, final: NodeEntry | null = null;
  function consume(input: BookAggregateReviewInput): Work {
    const known = prior[index++];
    if (!known) { next = input; throw stop; }
    need(same(known.input, input), 'CLOSURE_RECONCILIATION_STALE');
    if (!known.result) { need(index === prior.length); next = input; throw stop; }
    validateBookAggregateReviewSubmission(known.result.submission, input);
    return known;
  }
  function use(input: BookAggregateReviewInput): NodeEntry {
    const item = adoptedEntry(ctx, consume(input), entries); entries.push(item); return item;
  }
  function checkpoint() {
    // A paid, valid current result is replayable even when the future scope
    // cannot fit. Admission of the next request is a separate operation.
    if (replayOnly && ctx.version !== 'book-aggregate-review-scope-v1' && index === prior.length) throw stop;
  }
  try {
    let originals = ctx.entries;
    if (ctx.version !== 'book-aggregate-review-scope-v1') {
      originals = [];
      for (const origin of ctx.entries) {
        need(origin.original); let previous: Work | null = null, projected = origin;
        const resultSet: unknown[] = [];
        for (let pageIndex = 0; pageIndex < origin.original.pages.length; pageIndex++) {
          const current = consume(documentInput(ctx, origin.original, pageIndex, previous, projected));
          resultSet.push({ scopeHash: current.input.scopeHash, requestId: current.result!.requestId, resultHash: current.result!.hash });
          projected = documentEntry(ctx, origin, projected, current, resultSet); entries.push(projected); previous = current;
          checkpoint();
        }
        originals.push(projected);
      }
    }
    if ((ctx.version === 'book-aggregate-review-scope-v4' || ctx.version === 'book-aggregate-review-scope-v5')) {
      for (const head of ctx.heads) {
        // Re-resolve every stored quote against frozen sources before presenting
        // the canonical ledger document; its offsets are JSON, not prose.
        grantsFor(ctx, head.evidence);
        const original = compileBookReviewDocument({ projectId: ctx.run.projectId, taskId: ctx.run.taskId, runId: ctx.run.id,
          basisHash: ctx.run.basisHash, kind: 'issue', sourceId: head.issueId, sourceHash: head.hash }, JSON.stringify(head));
        const identity = { issueId: head.issueId, version: head.version, hash: head.hash, origin: head.origin, mandatory: head.mandatory, disposition: head.disposition };
        let previous: Work | null = null, verdict: ClosureVerdict = 'complete';
        const resultSet: unknown[] = [];
        for (const page of original.pages) {
          const current = consume(inputFor({ version: ctx.version, taskId: ctx.run.taskId, runId: ctx.run.id, basisHash: ctx.run.basisHash,
            inputLedgerHash: ctx.ledger.hash, purpose: 'book-reconcile', sequence: null, dependencies: [], grants: [], issueHeads: [],
            sourceAssessments: [], page: null, dispositionsHash: ctx.dispositionsHash, sourceAssessmentsHash: ctx.sourceHash,
            hostChecks: ctx.hostChecks, documentPage: null, targets: compileBookRepairTargetCommitment(bookRepairTargetBasis(ctx.run), ctx.issueTargets),
            issueDocumentPage: { issue: identity, manifest: original.manifest, page, previous: previous?.result
              ? { resultHash: previous.result.hash, summary: previous.result.submission.summary } : null } }));
          const item = adoptedEntry(ctx, current, entries); entries.push(item); reconciled.push(item);
          const output = current.result!.submission;
          verdict = verdict === 'unavailable' || output.verdict === 'unavailable' ? 'unavailable'
            : verdict === 'needs-writing' || output.verdict === 'needs-writing' ? 'needs-writing'
            : verdict === 'needs-revision' || output.verdict === 'needs-revision' ? 'needs-revision' : 'complete';
          resultSet.push({ scopeHash: current.input.scopeHash, requestId: current.result!.requestId, resultHash: current.result!.hash });
          previous = current; checkpoint();
        }
        need(previous?.result);
        ctx.issueProjections.set(head.issueId, { ...identity, document: { version: 'book-review-document-projection-v1',
          manifest: original.manifest, resultSetHash: hash(resultSet), summary: previous.result.submission.summary, verdict } });
      }
    }
    const pages: Array<{ issueOffset: number; sourceOffset: number; issues: Context['heads']; sources: BookAggregateReviewScope['sourceAssessments'] }> = [];
    let issueOffset = 0, sourceOffset = 0;
    do {
      const page = { issueOffset, sourceOffset, issues: [] as Context['heads'], sources: [] as BookAggregateReviewScope['sourceAssessments'] };
      const header = () => ({ index: pages.length, total: Math.max(1, ctx.heads.length + ctx.source.assessments.length),
        issueOffset, issueTotal: ctx.heads.length, sourceOffset, sourceTotal: ctx.source.assessments.length });
      for (let count = 0; count < 8 && issueOffset + page.issues.length < ctx.heads.length; count++) {
        const proposed = [...page.issues, ctx.heads[issueOffset + page.issues.length]!];
        try { make(ctx, 'book-reconcile', [], header(), proposed, page.sources); page.issues = proposed; }
        catch (error) { if (!oversized(error) || !page.issues.length) throw error; break; }
      }
      for (let count = 0; count < 8 && sourceOffset + page.sources.length < ctx.source.assessments.length; count++) {
        const proposed = [...page.sources, ctx.source.assessments[sourceOffset + page.sources.length]!];
        try { make(ctx, 'book-reconcile', [], header(), page.issues, proposed); page.sources = proposed; }
        catch (error) { if (!oversized(error) || !(page.issues.length + page.sources.length)) throw error; break; }
      }
      need(page.issues.length + page.sources.length > 0 || !ctx.heads.length && !ctx.source.assessments.length, 'BOOK_REVIEW_INPUT_LIMIT');
      pages.push(page); issueOffset += page.issues.length; sourceOffset += page.sources.length;
    } while (issueOffset < ctx.heads.length || sourceOffset < ctx.source.assessments.length);
    for (const [ordinal, page] of pages.entries()) {
      reconciled.push(use(make(ctx, 'book-reconcile', [], { index: ordinal, total: pages.length,
        issueOffset: page.issueOffset, issueTotal: ctx.heads.length, sourceOffset: page.sourceOffset, sourceTotal: ctx.source.assessments.length }, page.issues, page.sources)));
      checkpoint();
    }
    let frontier = [...originals, ...reconciled];
    for (let depth = 0; depth < 63; depth++) {
      if (frontier.length <= 16) {
        try { final = use(make(ctx, 'book-final', frontier)); need(index === prior.length); return { next: null, entries, final }; }
        catch (error) { if (!oversized(error)) throw error; }
      }
      const reduced: NodeEntry[] = [];
      for (let offset = 0; offset < frontier.length;) {
        if (frontier.length - offset === 1) { reduced.push(frontier[offset++]!); continue; }
        let input: BookAggregateReviewInput | null = null, count = Math.min(16, frontier.length - offset);
        for (; count >= 2; count--) {
          try { input = make(ctx, 'book-reduce', frontier.slice(offset, offset + count)); break; }
          catch (error) { if (!oversized(error)) throw error; }
        }
        need(input, 'BOOK_REVIEW_INPUT_LIMIT'); reduced.push(use(input)); offset += count; checkpoint();
      }
      need(reduced.length < frontier.length, 'BOOK_REVIEW_INPUT_LIMIT'); frontier = reduced;
    }
    need(false, 'CLOSURE_REVIEW_DEPTH');
  } catch (error) { if (error !== stop) throw error; need(index >= prior.length); return { next, entries, final }; }
}
function admitted(db: DatabaseSync, run: BookReviewSynthesisRun, input: BookAggregateReviewInput, requestId: string, submission: BookAggregateReviewSubmission) {
  validateBookAggregateReviewSubmission(submission, input);
  const row = db.prepare('SELECT * FROM book_review_requests WHERE id=? AND project_id=? AND task_id=?').get(requestId, run.projectId, run.taskId); need(row);
  const binding = parse<BookReviewRequestBinding>(row.binding);
  need(binding.version === 'book-review-request-v3' && binding.scopeId === input.scopeId && binding.scopeHash === input.scopeHash
    && binding.runId === run.id && binding.stage === (input.scope.purpose === 'book-final' ? 'final-review' : 'synthesis') && same(binding.input, input));
  need(row.outcome !== null && parse<{ status: string }>(row.outcome).status === 'succeeded', 'BOOK_REVIEW_REQUEST_UNSETTLED');
  const raw = db.prepare('SELECT * FROM book_review_received_outputs WHERE request_id=? AND project_id=?').get(requestId, run.projectId);
  const delivery = db.prepare('SELECT * FROM book_review_deliveries WHERE request_id=? AND project_id=? AND task_id=?').get(requestId, run.projectId, run.taskId);
  need(raw && delivery, 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  const output = parse<BookReviewRawOutput>(raw.payload), proof = parse<BookReviewDelivery>(delivery.payload);
  need(raw.payload_hash === hash(output) && same(parse(raw.binding), binding) && delivery.hash === hash(proof)
    && proof.bindingHash === hash(binding) && proof.packetHash === binding.inputHash && proof.requestId === requestId
    && proof.projectId === run.projectId && proof.taskId === run.taskId && proof.role === 'user' && proof.occurrences === 1
    && output.toolCalls.length === 1 && output.toolCalls[0]!.name === (input.scope.purpose === 'book-final' ? 'submit_book_final_review' : 'submit_book_synthesis')
    && same(parse(output.toolCalls[0]!.arguments), submission), 'BOOK_REVIEW_ASSESSMENT_REQUIRED'); return binding;
}
function gate(ctx: Context, result: ReturnType<typeof schedule>): ClosureGateDecision | null {
  if (!result.final) return null;
  return evaluateClosureGate(ctx.ledger, { basisHash: ctx.run.basisHash, rootId: result.final.node.id, nodes: result.entries.map(item => item.node) },
    { basisHash: ctx.run.basisHash, inventoryItemIds: ctx.source.items.map(item => item.id), sourceAssessments: ctx.source,
      requiredUnits: result.entries.flatMap(item => item.node.unit ? [item.node.unit] : []), receipts: result.entries.map(item => item.proof) });
}
export interface BookAggregateReviewHost { now(): number; generation(projectId: string): number; assertAvailable(projectId: string): void; adopted(requestId: string): void }
export class BookAggregateReviewPersistence {
  constructor(readonly db: DatabaseSync, readonly host: BookAggregateReviewHost) {}
  private lease(lease: BookReviewLease) {
    need(this.db.isTransaction, 'BOOK_REVIEW_TRANSACTION_REQUIRED');
    const row = this.db.prepare('SELECT * FROM book_review_tasks WHERE id=? AND project_id=?').get(lease.taskId, lease.projectId);
    need(row && row.status === 'running' && row.lease_token === lease.token && row.fence === lease.fence && row.generation === lease.restorationGeneration
      && this.host.generation(lease.projectId) === lease.restorationGeneration && Number(row.lease_until) > this.host.now(), 'BOOK_REVIEW_LEASE_LOST');
    this.host.assertAvailable(lease.projectId); need(bookReviewBasisCurrent(this.db, parse(row.basis)), 'BOOK_REVIEW_SOURCE_CHANGED');
    assertWholeBookReviewTask(this.db, lease.projectId, lease.taskId);
  }
  private run(projectId: string, runId: string) {
    const row = this.db.prepare('SELECT * FROM book_review_closure_runs WHERE id=? AND project_id=?').get(runId, projectId);
    need(row, 'BOOK_REVIEW_SYNTHESIS_NOT_FOUND'); return bookReviewSynthesisRunRow(row);
  }
  prepare(lease: BookReviewLease, runId: string): BookAggregateReviewInput | null {
    this.lease(lease); const run = this.run(lease.projectId, runId); need(run.taskId === lease.taskId);
    need(!this.db.prepare(`SELECT 1 FROM book_review_work_scopes s WHERE run_id=? AND stage!='host-import' AND purpose!='book-repair-plan' AND purpose NOT IN ${purposes}
      AND NOT EXISTS(SELECT 1 FROM book_review_work_results r WHERE r.scope_id=s.id) LIMIT 1`).get(run.id), 'BOOK_REVIEW_PENDING_WORK');
    const ctx = context(this.db, run), selected = schedule(ctx, work(this.db, run)), input = selected.next;
    if (input && !this.db.prepare('SELECT 1 FROM book_review_work_scopes WHERE id=?').get(input.scopeId)) {
      const ordinal = Number(this.db.prepare('SELECT COALESCE(MAX(ordinal),-1)+1 n FROM book_review_work_scopes WHERE run_id=?').get(run.id)!.n);
      this.db.prepare('INSERT INTO book_review_work_scopes VALUES(?,?,?,?,?,?,?,?,?,?)').run(input.scopeId, run.projectId, run.taskId, run.id,
        ordinal, input.scope.purpose === 'book-final' ? 'final-review' : 'synthesis', input.scope.purpose, bounded(input.scope), input.scopeHash, this.host.now());
    }
    return input;
  }
  private selection(lease: BookReviewLease, scopeId: string) {
    this.lease(lease); const row = this.db.prepare(`SELECT * FROM book_review_work_scopes WHERE id=? AND project_id=? AND task_id=? AND purpose IN ${purposes}`).get(scopeId, lease.projectId, lease.taskId);
    need(row, 'BOOK_AGGREGATE_SCOPE_REQUIRED'); const run = this.run(lease.projectId, String(row.run_id)), ctx = context(this.db, run), prior = work(this.db, run);
    const input = schedule(ctx, prior).next;
    need(input && input.scopeId === scopeId && !prior.find(item => item.input.scopeId === scopeId)?.result, 'BOOK_AGGREGATE_ALREADY_REVIEWED');
    return { run, ctx, prior, input };
  }
  input(lease: BookReviewLease, scopeId: string) { return this.selection(lease, scopeId).input; }
  adopt(lease: BookReviewLease, requestId: string, submission: BookAggregateReviewSubmission, permit?: BookReviewRecoveryPermit): StoredBookAggregateReview {
    this.lease(lease); need(submission && typeof submission === 'object');
    const old = this.db.prepare('SELECT * FROM book_review_work_results WHERE request_id=? AND project_id=? AND task_id=?').get(requestId, lease.projectId, lease.taskId);
    if (old) {
      const saved = resultRow(old), run = this.run(lease.projectId, saved.runId);
      const scope = this.db.prepare('SELECT payload FROM book_review_work_scopes WHERE id=?').get(saved.scopeId); need(scope);
      const binding = admitted(this.db, run, inputFor(parse(scope.payload)), requestId, submission);
      assertBookReviewResultOwner(this.db, lease, binding, permit);
      need(same(saved.submission, submission), 'BOOK_REVIEW_ASSESSMENT_CONFLICT'); return saved;
    }
    const { run, ctx, prior, input } = this.selection(lease, submission.scopeId), binding = admitted(this.db, run, input, requestId, submission);
    assertBookReviewResultOwner(this.db, lease, binding, permit);
    const result: StoredBookAggregateReview = { id: `aggregate-result-${hash({ scopeId: input.scopeId, requestId })}`,
      projectId: run.projectId, taskId: run.taskId, runId: run.id, scopeId: input.scopeId, requestId, submission, hash: hash(submission), createdAt: this.host.now() };
    // V1 keeps its historical scheduling semantics. V2 validates the current
    // result before adoption without requiring a future scope to fit; only an
    // actual final judgement needs the complete graph/gate at this boundary.
    if (ctx.version === 'book-aggregate-review-scope-v1' || input.scope.purpose === 'book-final') {
      const hypothetical = schedule(ctx, [...prior.filter(item => item.result), { input, result }]); gate(ctx, hypothetical);
    }
    this.db.prepare('INSERT INTO book_review_work_results VALUES(?,?,?,?,?,?,?,?,?)').run(result.id, run.projectId, run.taskId, run.id,
      input.scopeId, requestId, bounded(submission), result.hash, result.createdAt);
    this.host.adopted(requestId); return result;
  }
  progress(projectId: string, runId: string): BookAggregateReviewProgress {
    const run = this.run(projectId, runId), prior = work(this.db, run);
    const task = this.db.prepare('SELECT basis FROM book_review_tasks WHERE id=?').get(run.taskId)!;
    const current = bookReviewBasisCurrent(this.db, parse(task.basis));
    const final = prior.find(item => item.result && item.input.scope.purpose === 'book-final');
    let decision: ClosureGateDecision | null = null;
    if (final) { const ctx = context(this.db, run); decision = gate(ctx, schedule(ctx, prior)); }
    return { runId, reduceRequests: prior.filter(item => item.result && item.input.scope.purpose === 'book-reduce').length,
      reconcileRequests: prior.filter(item => item.result && item.input.scope.purpose === 'book-reconcile').length,
      finalResultId: final?.result?.id ?? null, finalVerdict: final?.result?.submission.verdict ?? null,
      finalSummary: final?.result?.submission.summary ?? null,
      gateAllowed: decision ? current && decision.allowed : null, current,
      gateReasons: [...(decision?.reasons ?? []), ...(!current && final ? ['BOOK_REVIEW_SOURCE_CHANGED'] : [])],
      pendingScopeId: prior.find(item => !item.result)?.input.scopeId ?? null };
  }
  /** Reopen original deliveries and the complete final graph before a host
   * creates a repair child. Summary text alone is never execution authority. */
  repairSource(projectId: string, runId: string) {
    const run = this.run(projectId, runId), prior = work(this.db, run), ctx = context(this.db, run), graph = schedule(ctx, prior);
    const final = prior.find(item => item.result && item.input.scope.purpose === 'book-final');
    need(final?.result && graph.final, 'BOOK_COMPLETION_REVIEW_INCOMPLETE');
    return { run, input: final.input, result: final.result,
      issues: ctx.heads.filter(head => ['open', 'unavailable'].includes(head.disposition)),
      concerns: (ctx.version === 'book-aggregate-review-scope-v3' || (ctx.version === 'book-aggregate-review-scope-v4' || ctx.version === 'book-aggregate-review-scope-v5')) ? graph.final.targetConcerns.map(source => source.concern) : graph.final.dependency.concerns,
      targets: (ctx.version === 'book-aggregate-review-scope-v3' || (ctx.version === 'book-aggregate-review-scope-v4' || ctx.version === 'book-aggregate-review-scope-v5'))
        ? compileBookRepairTargetUniverse(bookRepairTargetBasis(ctx.run), [...ctx.issueTargets, ...graph.final.targetConcerns]) : null,
      decision: gate(ctx, graph)! };
  }
}

/** Called after exact source/issue replay. Aggregate work cannot alter their
 * ledger, and every historical aggregate input must rebuild in the same order. */
export function replayBookAggregateReviews(db: DatabaseSync, run: BookReviewSynthesisRun, ledger: ClosureLedger): number {
  const rows = db.prepare(`SELECT * FROM book_review_work_scopes WHERE run_id=? AND purpose IN ${purposes} ORDER BY ordinal`).all(run.id);
  if (!rows.length) return 0;
  const ctx = context(db, run, ledger), prior: Work[] = []; let count = 0;
  for (const row of rows) {
    // Stored inputs establish only their own identity here. The single schedule
    // below must still rebuild and compare every input from admitted predecessors.
    const input = inputFor(parse(row.payload));
    need(row.id === input.scopeId && row.hash === input.scopeHash
      && row.project_id === run.projectId && row.task_id === run.taskId && row.purpose === input.scope.purpose
      && row.stage === (input.scope.purpose === 'book-final' ? 'final-review' : 'synthesis') && Number.isSafeInteger(row.created_at) && Number(row.created_at) >= 0);
    const saved = db.prepare('SELECT * FROM book_review_work_results WHERE scope_id=?').get(row.id!);
    if (!saved) { prior.push({ input, result: null }); need(row === rows.at(-1)); continue; }
    const result = resultRow(saved);
    need(result.projectId === run.projectId && result.taskId === run.taskId && result.runId === run.id && result.hash === hash(result.submission)
      && result.id === `aggregate-result-${hash({ scopeId: input.scopeId, requestId: result.requestId })}` && Number.isSafeInteger(result.createdAt) && result.createdAt >= 0);
    admitted(db, run, input, result.requestId, result.submission); prior.push({ input, result }); count++;
  }
  gate(ctx, schedule(ctx, prior, true)); return count;
}
