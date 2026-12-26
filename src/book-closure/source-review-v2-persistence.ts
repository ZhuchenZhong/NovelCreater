import { type BookReviewRecoveryPermit, assertBookReviewResultOwner } from './execution-persistence.js';
import type { DatabaseSync } from 'node:sqlite';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { createClosureLedger, validateClosureLedger } from './ledger.js';
import { bookReviewSynthesisRunRow, loadBookReviewClosureLedger } from './synthesis-persistence.js';
import { buildBookSourceReviewV2Input } from './source-review-v2-domain.js';
import { compileNextBookSourceRegistrationBatch } from './source-registration-domain.js';
import { assertBookSourceReviewLease, frozenSources, requiresIssue, sourceGraph, sourceReviewAdmitted } from './source-review-persistence.js';
import { nextSourceV2Input, SourceV2CompileCache, sourceV2Need as need, sourceV2Same as same, sourceV2OutputRecords } from './source-review-v2-work.js';
import { sourceV2Parse as parse, sourceV2Bounded as bounded, sourceV2Registration, sourceV2Decision, assertSourceV2Decision, assertSourceV2Batch } from './source-review-v2-registration.js';
import type { SourceV2Row as Row, SourceV2Decision } from './source-review-v2-registration.js';
import type { SourceV2Work, StoredBookSourceReviewV2 } from './source-review-v2-work.js';
import type { BookSourceReviewHost, BookSourceReviewProgress, BookSourceRegistrationProgress } from './source-review-persistence.js';
import type { BookSourceReviewInputV2, BookSourceReviewSubmissionV2 } from './source-review-types.js';
import type { BookSourceRegistrationProof, BookSourceRegistrationAuthority } from './source-registration-types.js';
import type { BookReviewSynthesisRun } from './synthesis-persistence-types.js';
import type { BookReviewLease } from './task-types.js';
import type { ClosureLedger } from './ledger-types.js';
import type { BookReviewRawOutput } from './leaf-types.js';
import type { ClosureInventoryAssessmentAuthorityV3 } from './inventory-assessment-types.js';
import type { ClosureSourceReviewNode, ClosureSourceReviewProof } from './source-review-coverage.js';
export type { StoredBookSourceReviewV2 } from './source-review-v2-work.js';

const SOURCE_SQL = "(stage='synthesis' AND purpose IN ('source-part','source-reduce','source-classify') OR stage='host-import' AND purpose='source-register')";
function resultRow(row: Row): StoredBookSourceReviewV2 {
  return { id: String(row.id), projectId: String(row.project_id), taskId: String(row.task_id), runId: String(row.run_id),
    scopeId: String(row.scope_id), requestId: String(row.request_id), submission: parse(row.payload), hash: String(row.hash), createdAt: Number(row.created_at) };
}
function prefix(ledger: ClosureLedger, ledgerHash: string): ClosureLedger {
  if (ledger.hash === ledgerHash) return ledger;
  const empty = createClosureLedger(ledger.basisHash); if (empty.hash === ledgerHash) return empty;
  const round = ledger.rounds.find(value => value.resultLedgerHash === ledgerHash); need(round, 'CLOSURE_LEDGER_CHANGED');
  const result: ClosureLedger = { ...ledger, revision: round.revision, hash: ledgerHash, rounds: ledger.rounds.slice(0, round.revision),
    issues: ledger.issues.filter(issue => issue.roundRevision <= round.revision) };
  validateClosureLedger(result); return result;
}
/** Replay consumes the global work prefix. It never reads future model results
 * into its DAG. Zero-candidate decisions contain no round, but still require an
 * exact stored seal before another model scope may follow. */
export function createSourceReviewV2Replay(db: DatabaseSync, run: BookReviewSynthesisRun) {
  const frozen = frozenSources(db, run), prior: SourceV2Work[] = [], completed = new Map<string, SourceV2Decision>();
  const registrations = new Map<string, BookSourceRegistrationAuthority>();
  const registrationAt = new Map<string, number>();
  const compileCache = new SourceV2CompileCache();
  let hostRounds = 0, lastState: ClosureLedger | null = null, lastOrdinal = -1;
  const pending = () => prior.find(entry => entry.result && entry.input.scope.purpose === 'source-classify' && !completed.has(entry.input.scopeId));
  function seal(current: SourceV2Work, state: ClosureLedger, required: boolean): void {
    const row = db.prepare('SELECT * FROM book_review_source_decisions WHERE run_id=? AND scope_id=?').get(run.id, current.input.scopeId);
    // A paid classification with no host registration yet remains valid even
    // when constructing its first future batch would exceed capacity.
    if (!row) { need(!required, 'BOOK_SOURCE_REGISTRATION_INCOMPLETE'); return; }
    const { root } = sourceV2Registration(run, frozen, current), batches = registrations.get(current.input.scopeId)?.batches ?? [];
    if ((batches.at(-1)?.batch.end ?? 0) !== root.mappingCount) { need(!required, 'BOOK_SOURCE_REGISTRATION_INCOMPLETE'); return; }
    const decision = sourceV2Decision(run, frozen, current, prior, root, batches, state);
    assertSourceV2Decision(row, decision, run, current);
    const lastBatch = batches.at(-1);
    if (lastBatch) need(registrationAt.get(lastBatch.scopeId) === row.created_at, 'BOOK_SOURCE_REGISTRATION_INVALID');
    completed.set(current.input.scopeId, decision);
    registrations.set(current.input.scopeId, { root, batches });
  }
  const replay = {
    step(row: Row, state: ClosureLedger): ClosureLedger {
      need(prior.every(entry => entry.result)); need(Number.isSafeInteger(row.ordinal) && Number(row.ordinal) > lastOrdinal);
      lastOrdinal = Number(row.ordinal);
      let waiting = pending();
      if (waiting) seal(waiting, state, row.purpose !== 'source-register');
      waiting = pending();
      if (row.purpose === 'source-register') {
        need(waiting && waiting.result, 'BOOK_SOURCE_REGISTRATION_INVALID');
        const { root, entries } = sourceV2Registration(run, frozen, waiting);
        const batches = registrations.get(waiting.input.scopeId)?.batches ?? [];
        const expected = compileNextBookSourceRegistrationBatch(root, entries, state, batches.at(-1) ?? null); need(expected);
        const proof = assertSourceV2Batch(db, run, row, expected, state);
        registrationAt.set(proof.scopeId, Number(row.created_at));
        registrations.set(waiting.input.scopeId, { root, batches: [...batches, proof] }); state = expected.result.state; hostRounds++;
        if (proof.batch.end === root.mappingCount) seal(waiting, state, true);
      } else {
        need(!waiting, 'BOOK_SOURCE_REGISTRATION_INCOMPLETE');
        const input = nextSourceV2Input(run, frozen, state.hash, prior, new Set(completed.keys()), compileCache); need(input);
        need(row.id === input.scopeId && row.hash === input.scopeHash && row.project_id === run.projectId && row.task_id === run.taskId && row.run_id === run.id
          && row.stage === 'synthesis' && row.purpose === input.scope.purpose && same(parse(row.payload), input.scope)
          && Number.isSafeInteger(row.created_at) && Number(row.created_at) >= 0);
        need(!db.prepare('SELECT 1 FROM book_review_ledger_rounds WHERE scope_id=?').get(input.scopeId));
        const saved = db.prepare('SELECT * FROM book_review_work_results WHERE scope_id=?').get(input.scopeId);
        if (!saved) prior.push({ input, result: null, records: [] });
        else {
          const result = resultRow(saved);
          need(result.projectId === run.projectId && result.taskId === run.taskId && result.runId === run.id && result.scopeId === input.scopeId
            && result.id === `source-result-${hash({ scopeId: input.scopeId, requestId: result.requestId })}` && result.hash === hash(result.submission)
            && Number.isSafeInteger(result.createdAt) && result.createdAt >= 0);
          sourceReviewAdmitted(db, run, input, result.requestId, result.submission);
          prior.push({ input, result, records: sourceV2OutputRecords(input, result, prior, compileCache) });
          const current = pending(); if (current) seal(current, state, false);
        }
      }
      lastState = state; return state;
    },
    phaseComplete(_beforeCreatedAt?: number): boolean {
      // Wall clocks may move backwards, including after a cross-machine
      // restore. Only this replay's ordinal/ledger prefix and exact seals grant
      // phase authority. A standalone empty seal has no independent ordinal;
      // its timestamp cannot establish a stronger ordering proof.
      return prior.every(entry => entry.result) && completed.size === frozen.manifest.items.length && !pending();
    },
    finish() {
      if (lastState) { const current = pending(); if (current) seal(current, lastState, false); }
      need(Number(db.prepare('SELECT COUNT(*) n FROM book_review_source_decisions WHERE run_id=?').get(run.id)!.n) === completed.size);
      // A legal paid classification may end an archive before registration, but
      // no later issue/aggregate/planning work may cross that incomplete prefix.
      if (prior.length && !replay.phaseComplete()) need(!db.prepare(`SELECT 1 FROM book_review_work_scopes WHERE run_id=? AND ordinal>? AND NOT ${SOURCE_SQL} LIMIT 1`).get(run.id, lastOrdinal), 'BOOK_SOURCE_REGISTRATION_INCOMPLETE');
      return { modelRounds: 0, hostRounds };
    },
    snapshot() { return { frozen, prior, completed, registrations, pending: pending(), state: lastState, compileCache }; },
  };
  return replay;
}
function load(db: DatabaseSync, run: BookReviewSynthesisRun, ledger = loadBookReviewClosureLedger(db, run)) {
  const rows = db.prepare(`SELECT * FROM book_review_work_scopes WHERE run_id=? AND ${SOURCE_SQL} ORDER BY ordinal`).all(run.id);
  const replay = createSourceReviewV2Replay(db, run);
  let state = rows.length ? prefix(ledger, parse<BookSourceReviewInputV2['scope']>(rows[0]!.payload).inputLedgerHash) : ledger;
  for (const row of rows) state = replay.step(row, state);
  replay.finish(); return { ...replay.snapshot(), state, replay };
}
/** Cheap phase query deliberately uses the same prefix replay as admission;
 * decision rows or counts alone must not grant permission to begin issue work. */
export function sourceReviewV2PhaseComplete(db: DatabaseSync, run: BookReviewSynthesisRun): boolean {
  if (!db.prepare(`SELECT 1 FROM book_review_work_scopes WHERE run_id=? AND ${SOURCE_SQL} LIMIT 1`).get(run.id)) return true;
  return load(db, run).replay.phaseComplete();
}
function writeDecision(db: DatabaseSync, run: BookReviewSynthesisRun, current: SourceV2Work, decision: SourceV2Decision, now: number): void {
  need(current.result); const assessment = decision.assessment;
  db.prepare('INSERT INTO book_review_source_decisions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(assessment.id, run.projectId, run.taskId, run.id,
    assessment.itemId, assessment.contentHash, 2, current.input.scopeId, current.result.requestId, bounded(decision), hash(decision), now);
}
export class BookSourceReviewV2Persistence {
  constructor(readonly db: DatabaseSync, readonly host: BookSourceReviewHost) {}
  private run(projectId: string, runId: string) {
    const row = this.db.prepare('SELECT * FROM book_review_closure_runs WHERE project_id=? AND id=?').get(projectId, runId);
    need(row, 'BOOK_REVIEW_SYNTHESIS_NOT_FOUND'); return bookReviewSynthesisRunRow(row);
  }
  prepare(lease: BookReviewLease, runId: string): BookSourceReviewInputV2 | null {
    assertBookSourceReviewLease(this.db, this.host, lease); const run = this.run(lease.projectId, runId); need(run.taskId === lease.taskId);
    need(!this.db.prepare(`SELECT 1 FROM book_review_work_scopes s WHERE run_id=? AND stage!='host-import' AND purpose NOT IN ('source-part','source-reduce','source-classify')
      AND NOT EXISTS(SELECT 1 FROM book_review_work_results r WHERE r.scope_id=s.id) LIMIT 1`).get(runId), 'BOOK_REVIEW_PENDING_WORK');
    const ledger = loadBookReviewClosureLedger(this.db, run), state = load(this.db, run, ledger); need(!state.pending, 'BOOK_SOURCE_REGISTRATION_INCOMPLETE');
    const input = nextSourceV2Input(run, state.frozen, ledger.hash, state.prior, new Set(state.completed.keys()), state.compileCache);
    if (input && !this.db.prepare('SELECT 1 FROM book_review_work_scopes WHERE id=?').get(input.scopeId)) {
      const ordinal = Number(this.db.prepare('SELECT COALESCE(MAX(ordinal),-1)+1 n FROM book_review_work_scopes WHERE run_id=?').get(runId)!.n);
      this.db.prepare('INSERT INTO book_review_work_scopes VALUES(?,?,?,?,?,?,?,?,?,?)').run(input.scopeId, run.projectId, run.taskId, run.id,
        ordinal, 'synthesis', input.scope.purpose, bounded(input.scope), input.scopeHash, this.host.now());
    }
    return input;
  }
  private selection(lease: BookReviewLease, scopeId: string) {
    assertBookSourceReviewLease(this.db, this.host, lease);
    const row = this.db.prepare("SELECT * FROM book_review_work_scopes WHERE project_id=? AND task_id=? AND id=? AND stage='synthesis'").get(lease.projectId, lease.taskId, scopeId);
    need(row, 'BOOK_SOURCE_SCOPE_REQUIRED'); const run = this.run(lease.projectId, String(row.run_id)), loaded = load(this.db, run);
    need(!loaded.pending, 'BOOK_SOURCE_REGISTRATION_INCOMPLETE');
    const input = nextSourceV2Input(run, loaded.frozen, loadBookReviewClosureLedger(this.db, run).hash, loaded.prior, new Set(loaded.completed.keys()), loaded.compileCache);
    need(input && input.scopeId === scopeId && !loaded.prior.find(entry => entry.input.scopeId === scopeId)?.result, 'BOOK_SOURCE_ALREADY_REVIEWED');
    return { run, loaded, input };
  }
  input(lease: BookReviewLease, scopeId: string): BookSourceReviewInputV2 { return this.selection(lease, scopeId).input; }
  adopt(lease: BookReviewLease, requestId: string, submission: BookSourceReviewSubmissionV2, permit?: BookReviewRecoveryPermit): StoredBookSourceReviewV2 {
    assertBookSourceReviewLease(this.db, this.host, lease);
    const old = this.db.prepare('SELECT * FROM book_review_work_results WHERE request_id=? AND project_id=? AND task_id=?').get(requestId, lease.projectId, lease.taskId);
    if (old) {
      const result = resultRow(old), run = this.run(lease.projectId, result.runId), row = this.db.prepare('SELECT payload FROM book_review_work_scopes WHERE id=?').get(result.scopeId); need(row);
      const binding = sourceReviewAdmitted(this.db, run, buildBookSourceReviewV2Input(parse(row.payload)), requestId, submission);
      assertBookReviewResultOwner(this.db, lease, binding, permit);
      need(same(result.submission, submission), 'BOOK_REVIEW_ASSESSMENT_CONFLICT'); return result;
    }
    const { run, loaded, input } = this.selection(lease, submission.scopeId);
    const binding = sourceReviewAdmitted(this.db, run, input, requestId, submission);
    assertBookReviewResultOwner(this.db, lease, binding, permit);
    const result: StoredBookSourceReviewV2 = { id: `source-result-${hash({ scopeId: input.scopeId, requestId })}`, projectId: run.projectId,
      taskId: run.taskId, runId: run.id, scopeId: input.scopeId, requestId, submission, hash: hash(submission), createdAt: this.host.now() };
    sourceV2OutputRecords(input, result, loaded.prior.filter(entry => entry.result), loaded.compileCache);
    // Current paid adoption is independent of future page/registration capacity.
    this.db.prepare('INSERT INTO book_review_work_results VALUES(?,?,?,?,?,?,?,?,?)').run(result.id, run.projectId, run.taskId, run.id,
      input.scopeId, requestId, bounded(submission), result.hash, result.createdAt);
    this.host.adopted(requestId); return result;
  }
  registerNext(lease: BookReviewLease, runId: string): BookSourceRegistrationProgress {
    assertBookSourceReviewLease(this.db, this.host, lease); const run = this.run(lease.projectId, runId); need(run.taskId === lease.taskId);
    const ledger = loadBookReviewClosureLedger(this.db, run), loaded = load(this.db, run, ledger), current = loaded.pending;
    if (!current) return { done: true, itemId: null, registeredCandidates: 0, totalCandidates: 0 };
    need(ledger.hash === loaded.state.hash, 'CLOSURE_LEDGER_CHANGED');
    const { root, entries } = sourceV2Registration(run, loaded.frozen, current), proofs = loaded.registrations.get(current.input.scopeId)?.batches ?? [];
    const next = compileNextBookSourceRegistrationBatch(root, entries, ledger, proofs.at(-1) ?? null), now = this.host.now();
    if (!next) {
      writeDecision(this.db, run, current, sourceV2Decision(run, loaded.frozen, current, loaded.prior, root, proofs, ledger), now);
      return { done: true, itemId: current.input.scope.source.itemId, registeredCandidates: root.mappingCount, totalCandidates: root.mappingCount };
    }
    const { input, round, provenance, result } = next, ordinal = Number(this.db.prepare('SELECT COALESCE(MAX(ordinal),-1)+1 n FROM book_review_work_scopes WHERE run_id=?').get(run.id)!.n);
    this.db.prepare('INSERT INTO book_review_work_scopes VALUES(?,?,?,?,?,?,?,?,?,?)').run(input.scopeId, run.projectId, run.taskId, run.id,
      ordinal, 'host-import', 'source-register', bounded(input.scope), input.scopeHash, now);
    this.db.prepare('INSERT INTO book_review_ledger_rounds VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(round.roundId, run.projectId, run.taskId, run.id,
      result.receipt.revision, 'host-import', input.scopeId, null, ledger.hash, result.state.hash, bounded(round), bounded(result.receipt, 64000), bounded(provenance, 16000), now);
    for (const issue of result.state.issues.slice(ledger.issues.length)) this.db.prepare('INSERT INTO book_review_issue_versions VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(run.projectId, run.taskId, run.id, issue.issueId, issue.version, round.roundId, issue.roundRevision, bounded(issue), issue.hash, now);
    need(Number(this.db.prepare('UPDATE book_review_closure_runs SET ledger_revision=?,ledger_hash=? WHERE id=? AND ledger_revision=? AND ledger_hash=?')
      .run(result.state.revision, result.state.hash, run.id, ledger.revision, ledger.hash).changes) === 1, 'CLOSURE_LEDGER_CHANGED');
    const proof = { scopeId: input.scopeId, scopeHash: input.scopeHash, batch: input.scope.batch, receipt: result.receipt }, done = input.scope.batch.end === root.mappingCount;
    if (done) writeDecision(this.db, run, current, sourceV2Decision(run, loaded.frozen, current, loaded.prior, root, [...proofs, proof], result.state), now);
    return { done, itemId: current.input.scope.source.itemId, registeredCandidates: input.scope.batch.end, totalCandidates: root.mappingCount };
  }
  progress(projectId: string, runId: string): BookSourceReviewProgress {
    const run = this.run(projectId, runId), total = frozenSources(this.db, run).manifest.items.length;
    const counts = this.db.prepare(`SELECT SUM(s.purpose='source-part' AND r.id IS NOT NULL) parts,SUM(s.purpose='source-reduce' AND r.id IS NOT NULL) reductions
      FROM book_review_work_scopes s LEFT JOIN book_review_work_results r ON r.scope_id=s.id WHERE s.run_id=?`).get(runId)!;
    const decisions = this.db.prepare('SELECT payload FROM book_review_source_decisions WHERE run_id=?').all(runId);
    const pending = this.db.prepare(`SELECT s.id FROM book_review_work_scopes s WHERE s.run_id=? AND s.stage='synthesis' AND s.purpose IN ('source-part','source-reduce','source-classify')
      AND NOT EXISTS(SELECT 1 FROM book_review_work_results r WHERE r.scope_id=s.id) ORDER BY s.ordinal LIMIT 1`).get(runId);
    return { runId, sourceCount: total, classifiedSources: decisions.length, partRequests: Number(counts.parts ?? 0), reduceRequests: Number(counts.reductions ?? 0),
      unavailableSources: decisions.filter(row => parse<SourceV2Decision>(row.payload).assessment.disposition === 'unavailable').length,
      pendingScopeId: pending ? String(pending.id) : null };
  }
}
export function sourceReviewV2Authority(db: DatabaseSync, run: BookReviewSynthesisRun, ledger: ClosureLedger): ClosureInventoryAssessmentAuthorityV3 {
  return authorityFromReplay(run, load(db, run, ledger));
}
function authorityFromReplay(run: BookReviewSynthesisRun, loaded: ReturnType<typeof load>): ClosureInventoryAssessmentAuthorityV3 {
  need(loaded.replay.phaseComplete(), 'BOOK_SOURCE_REVIEW_INCOMPLETE');
  const nodes = new Map<string, ClosureSourceReviewNode>(), proofs = new Map<string, ClosureSourceReviewProof>();
  const roots: Array<{ itemId: string; nodeId: string; hash: string }> = [];
  let graphVersion: ReturnType<typeof sourceGraph>['graph']['version'] = 'closure-source-review-graph-v2';
  for (const current of loaded.prior.filter(entry => entry.input.scope.purpose === 'source-classify')) {
    const graph = sourceGraph(run, loaded.frozen, current, loaded.prior);
    if (graphVersion !== 'closure-source-review-graph-v4') graphVersion = graph.graph.version;
    roots.push(...graph.graph.roots);
    for (const node of graph.graph.nodes) { const old = nodes.get(node.id); need(!old || same(old, node)); nodes.set(node.id, node); }
    for (const proof of graph.proofs) { const old = proofs.get(proof.id); need(!old || same(old, proof)); proofs.set(proof.id, proof); }
  }
  const requiredBySource = new Map([...loaded.registrations.values()].map(value => [value.root.candidateSet.basis.sourceId, value.root.requiredIssueCount]));
  return { version: 'closure-inventory-assessment-authority-v3', basisHash: run.basisHash, inventoryHash: run.logicalInventoryHash,
    physicalInventoryHash: run.physicalInventoryHash, items: [...loaded.frozen.logical.values()].map(item => ({ id: item.id, contentHash: item.contentHash,
      requiresIssue: requiresIssue(item) || (requiredBySource.get(item.id) ?? 0) > 0 })),
    assessments: [...loaded.completed.values()].map(value => value.assessment), receipts: [...loaded.completed.values()].map(value => value.receipt),
    registrations: [...loaded.registrations.values()], sourceReview: { manifest: loaded.frozen.manifest,
      graph: { version: graphVersion, basisHash: run.basisHash, manifestHash: loaded.frozen.manifest.hash, roots, nodes: [...nodes.values()] }, proofs: [...proofs.values()] } };
}
// Aggregate admission needs both projections from the same fully replayed
// source history. Check the persisted ledger even on archive replay, where the
// caller may have independently rebuilt it from the registered rounds.
export function sourceReviewV2Aggregate(db: DatabaseSync, run: BookReviewSynthesisRun, ledger: ClosureLedger) {
  const stored = loadBookReviewClosureLedger(db, run);
  need(same(stored, ledger), 'CLOSURE_LEDGER_CHANGED');
  const loaded = load(db, run, stored);
  const authority = authorityFromReplay(run, loaded);
  const originals = loaded.prior.filter(entry => entry.input.scope.purpose === 'source-classify').map(entry => {
    need(entry.result); const decision = loaded.completed.get(entry.input.scopeId); need(decision);
    const row = db.prepare('SELECT payload FROM book_review_received_outputs WHERE project_id=? AND request_id=?').get(run.projectId, entry.result.requestId); need(row);
    const raw = parse<BookReviewRawOutput>(row.payload);
    return { input: entry.input, result: entry.result, rawText: raw.toolCalls[0]!.arguments, outputLedgerHash: decision.assessment.registration.ledgerHash };
  });
  return { authority, originals };
}
function issueRecord(db: DatabaseSync, run: BookReviewSynthesisRun, issueId: string, version: number) {
  const row = db.prepare(`SELECT s.payload FROM book_review_issue_versions i JOIN book_review_ledger_rounds l ON l.id=i.round_id
    JOIN book_review_work_scopes s ON s.id=l.scope_id WHERE i.run_id=? AND i.issue_id=? AND i.version=? AND s.purpose='source-register'`).get(run.id, issueId, version);
  if (!row) return undefined;
  const payload = parse<{ root: BookSourceRegistrationAuthority['root']; batch: BookSourceRegistrationProof['batch'] }>(row.payload), loaded = load(db, run);
  const registration = loaded.registrations.get(payload.root.classification.scopeId); need(registration && same(registration.root, payload.root));
  const proof = registration.batches.find(item => same(item.batch, payload.batch)); need(proof);
  const mapping = proof.batch.mappings.find(item => item.issueId === issueId); need(mapping);
  const current = loaded.prior.find(entry => entry.result?.id === mapping.producer.resultId); need(current?.result);
  const record = current.records.find(value => same(value.producer, mapping.producer)); need(record); return { record, mapping };
}
export function sourceReviewV2IssueMode(db: DatabaseSync, run: BookReviewSynthesisRun, issueId: string): 'unsupported' | undefined {
  const policy = sourceReviewV2IssuePolicy(db, run, issueId);
  // Legacy issue V1 cannot perform visual review. V2 explicitly supplies the
  // registered image contract before removing this unsupported guard.
  return policy && policy.reviewMode !== 'narrative' ? 'unsupported' : undefined;
}
export function sourceReviewV2IssuePolicy(db: DatabaseSync, run: BookReviewSynthesisRun, issueId: string) {
  const entry = issueRecord(db, run, issueId, 1);
  return entry ? { reviewMode: entry.mapping.reviewMode,
    ...(entry.mapping.visualRequirement ? { visualRequirement: structuredClone(entry.mapping.visualRequirement) } : {}) } : undefined;
}
export function sourceReviewV2IssueVisualRequirement(db: DatabaseSync, run: BookReviewSynthesisRun, issueId: string) {
  const policy = sourceReviewV2IssuePolicy(db, run, issueId);
  return policy?.reviewMode === 'visual' ? policy.visualRequirement : undefined;
}
export function sourceReviewV2IssueProducer(db: DatabaseSync, run: BookReviewSynthesisRun, issueId: string, version = 1): string {
  const entry = issueRecord(db, run, issueId, version); need(entry); return entry.record.producer.requestId;
}
