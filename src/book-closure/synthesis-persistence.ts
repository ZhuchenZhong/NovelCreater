import type { DatabaseSync } from 'node:sqlite';
import { assertMaterialApplicationChild } from '../creation/material-application-persistence.js';
import { DomainError } from '../core/domain.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { bookReviewBasisCurrent, rebuildBookReviewStorage } from './task-source.js';
import { BookReviewPersistence, validateBookReviewTaskHistory } from './task-persistence.js';
import { validateBookReviewExecutionArchive } from './execution-persistence.js';
import { validateBookReviewLeafAssessment, validateBookReviewRawOutput } from './leaf-domain.js';
import { bookReaderEvidence, projectBookReaderCurrent, validateBookReaderSubmission } from './reader-domain.js';
import { validateBookReaderScopeBinding } from './reader-persistence.js';
import { buildClosureSourceReviewManifest } from './source-review-coverage.js';
import { applyClosureLedgerRound, createClosureLedger, validateClosureLedger, CLOSURE_LEDGER_LIMITS } from './ledger.js';
import type { BookReviewBasis, BookReviewLease, BookReviewUnit } from './task-types.js';
import type { BookReviewRequestBinding, BookReviewDelivery } from './execution-types.js';
import type { BookReviewLeafAssessment, BookReviewRawOutput } from './leaf-types.js';
import type { BookReadingManifest } from './reading-types.js';
import type { ClosureInventoryItem, ClosureInventory, ClosureStoredInventory } from './inventory-types.js';
import type { ClosureLedger, ClosureLedgerRound, ClosureLedgerAuthority, ClosureIssueVersion } from './ledger-types.js';
import type { BookReviewSynthesisRun, BookReviewHostImportScope, BookReviewHostImportProvenance, BookReviewStoredLedgerRound,
  BookReviewSynthesisPageQuery, BookReviewSynthesisPage, BookReviewSynthesisProgress, BookReviewSynthesisImport } from './synthesis-persistence-types.js';
import { BOOK_REVIEW_HOST_IMPORT_RECIPE as recipe, BOOK_REVIEW_SYNTHESIS_PAGE_MAX_BYTES } from './synthesis-persistence-types.js';
import { BOOK_REVIEW_SYNTHESIS_TABLES } from './synthesis-schema.js';
import { replayBookIssueReviews } from './issue-review-persistence.js';
import { BookAggregateReviewPersistence, replayBookAggregateReviews } from './aggregate-review-persistence.js';
import { replayBookRepairPlanning } from './repair-planning-persistence.js';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const json = JSON.stringify;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
function need(value: unknown, code = 'BOOK_REVIEW_SYNTHESIS_INVALID'): asserts value {
  if (!value) throw new DomainError(code, 'Synthesis requires the complete frozen adopted leaves and exact source-bound issue history.');
}
function id(value: unknown): asserts value is string {
  need(typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000\uD800-\uDFFF]/u.test(value), 'INVALID_INPUT');
}
const integer = (value: unknown, minimum = 0): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum;
function bounded(value: unknown, maximum = 262144): string {
  const text = json(value); need(Buffer.byteLength(text) <= maximum, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); return text;
}
function query(input: BookReviewSynthesisPageQuery = {}) {
  need(input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).every(key => ['offset', 'limit'].includes(key)), 'INVALID_INPUT');
  const offset = input.offset ?? 0, limit = input.limit ?? 20;
  need(integer(offset) && integer(limit, 1) && limit <= 100, 'INVALID_INPUT'); return { offset, limit };
}
function page<T>(rows: Iterable<T>, total: number, offset: number): BookReviewSynthesisPage<T> {
  const items: T[] = [];
  for (const item of rows) {
    const proposed = { items: [...items, item], total, nextOffset: offset + items.length + 1 < total ? offset + items.length + 1 : null };
    if (Buffer.byteLength(json(proposed)) > BOOK_REVIEW_SYNTHESIS_PAGE_MAX_BYTES) { need(items.length, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); break; }
    items.push(item);
  }
  return { items, total, nextOffset: offset + items.length < total ? offset + items.length : null };
}
function runRow(row: Row): BookReviewSynthesisRun {
  return { id: String(row.id), projectId: String(row.project_id), taskId: String(row.task_id), basisHash: String(row.basis_hash), recipe: row.recipe as typeof recipe,
    leafSetHash: String(row.leaf_set_hash), leafCount: Number(row.leaf_count), findingCount: Number(row.finding_count),
    physicalInventoryHash: String(row.physical_inventory_hash), logicalInventoryHash: String(row.logical_inventory_hash), sourceManifestHash: String(row.source_manifest_hash),
    ledgerRevision: Number(row.ledger_revision), ledgerHash: String(row.ledger_hash), importedLeafCount: Number(row.imported_leaf_count), createdAt: Number(row.created_at) };
}
function roundRow(row: Row): BookReviewStoredLedgerRound {
  return { id: String(row.id), projectId: String(row.project_id), taskId: String(row.task_id), runId: String(row.run_id), revision: Number(row.revision),
    kind: row.kind as 'host-import' | 'model', scopeId: String(row.scope_id), requestId: row.request_id === null ? null : String(row.request_id),
    inputLedgerHash: String(row.input_ledger_hash), outputLedgerHash: String(row.output_ledger_hash), round: parse(row.payload), receipt: parse(row.receipt),
    provenance: parse(row.provenance), createdAt: Number(row.created_at) };
}
function readSource(db: DatabaseSync) {
  return new BookReviewPersistence(db, { now: () => 0, generation: () => 0, assertAvailable: () => {},
    capture: () => { throw new Error('Frozen synthesis never captures a replacement source.'); } });
}
function taskRow(db: DatabaseSync, projectId: string, taskId: string): Row {
  id(projectId); id(taskId); const row = db.prepare('SELECT * FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, taskId);
  need(row, 'BOOK_REVIEW_NOT_FOUND'); return row;
}

// Several review stages read the same historical sources in one synchronous
// transaction. Keep only the last fully checked set, never the live ledger.
interface ReviewBaseline {
  changes: number;
  task: Row;
  sources: ReturnType<typeof rebuildBaseline>;
}
const replayScopes = new WeakMap<DatabaseSync, { last?: ReviewBaseline }>();
export function withBookReviewReplay<T>(db: DatabaseSync, operation: () => T): T {
  if (!db.isTransaction || replayScopes.has(db)) return operation();
  replayScopes.set(db, {});
  try { return operation(); }
  finally { replayScopes.delete(db); }
}

function baseline(db: DatabaseSync, task: Row) {
  const scope = replayScopes.get(db);
  if (!scope) return rebuildBaseline(db, task);
  const changes = () => Number(db.prepare('SELECT total_changes() AS n').get()!.n);
  const revision = changes(), last = scope.last;
  if (last && last.changes === revision && last.task.id === task.id && last.task.project_id === task.project_id
    && last.task.basis === task.basis && last.task.basis_hash === task.basis_hash) return structuredClone(last.sources);
  const sources = rebuildBaseline(db, task);
  if (db.isTransaction && changes() === revision) scope.last = { changes: revision, task, sources: structuredClone(sources) };
  return sources;
}

/** Rebuilds the complete fixed source universe from historical authority, not a model's selection. */
function rebuildBaseline(db: DatabaseSync, task: Row) {
  const basis = parse<BookReviewBasis>(task.basis), projectId = String(task.project_id), taskId = String(task.id);
  need(basis.projectId === projectId && basis.basisHash === task.basis_hash);
  const sourceRows = db.prepare('SELECT * FROM book_review_sources WHERE task_id=? ORDER BY ordinal').all(taskId);
  const unitRows = db.prepare('SELECT * FROM book_review_units WHERE task_id=? ORDER BY ordinal').all(taskId);
  const itemRows = db.prepare('SELECT * FROM book_review_inventory WHERE task_id=? ORDER BY ordinal').all(taskId);
  const units = unitRows.map(row => parse<BookReviewUnit>(row.payload));
  const items = itemRows.map(row => parse<ClosureInventoryItem>(row.payload));
  const reading: BookReadingManifest = { ...basis.reading, chapters: sourceRows.map(row => parse(row.payload)), units: units.filter(unit => unit.kind === 'prose').map(unit => unit.prose!) };
  const compiled = rebuildBookReviewStorage(db, basis, reading, items);
  need(same(compiled.basis, basis) && units.length <= CLOSURE_LEDGER_LIMITS.maxUnits);
  for (const [rows, values, identityColumn, identity] of [
    [sourceRows, compiled.sources, 'candidate_id', (value: any) => value.candidateId],
    [unitRows, compiled.units, 'unit_id', (value: any) => value.id],
    [itemRows, compiled.inventory, 'item_id', (value: any) => value.id],
  ] as const) {
    need(rows.length === values.length);
    rows.forEach((row, ordinal) => { const value = values[ordinal]; need(value && row.project_id === projectId && row.ordinal === ordinal
      && row[identityColumn] === identity(value) && same(parse(row.payload), value)
      && row.hash === (identityColumn === 'unit_id' ? (value as BookReviewUnit).hash : hash(value))); });
  }
  const manifest = buildClosureSourceReviewManifest({ ...basis.inventory, items } as ClosureInventory | ClosureStoredInventory);
  const scopes = units.map(unit => {
    const rows = db.prepare('SELECT * FROM book_review_assessments WHERE task_id=? AND unit_id=?').all(taskId, unit.id);
    need(rows.length === 1, 'BOOK_REVIEW_LEAF_INCOMPLETE'); const assessment = rows[0]!;
    const value = parse<BookReviewLeafAssessment>(assessment.payload);
    need(assessment.project_id === projectId && assessment.unit_hash === unit.hash && assessment.hash === hash(value)
      && value.status === 'assessed' && value.unitId === unit.id && value.unitHash === unit.hash, 'BOOK_REVIEW_LEAF_INCOMPLETE');
    const request = db.prepare('SELECT * FROM book_review_requests WHERE id=? AND project_id=? AND task_id=?').get(assessment.request_id!, projectId, taskId);
    need(request); const binding = parse<BookReviewRequestBinding>(request.binding);
    need((binding.version === 'book-review-request-v1' || binding.version === 'book-review-request-v5')
      && binding.basisHash === basis.basisHash && binding.unitId === unit.id && binding.unitHash === unit.hash);
    const scope: BookReviewHostImportScope = { version: 'book-review-host-import-scope-v1', recipe, taskId, basisHash: basis.basisHash,
      unitId: unit.id, unitHash: unit.hash, unitOrdinal: unit.ordinal, unitKind: unit.kind,
      assessmentId: String(assessment.id), assessmentHash: String(assessment.hash), requestId: String(request.id), bindingHash: hash(binding), findingCount: value.findings.length };
    bounded(scope); return scope;
  });
  need(Number(db.prepare('SELECT COUNT(*) n FROM book_review_assessments WHERE task_id=?').get(taskId)!.n) === scopes.length, 'BOOK_REVIEW_LEAF_INCOMPLETE');
  const findingCount = scopes.reduce((sum, scope) => sum + scope.findingCount, 0);
  need(findingCount <= CLOSURE_LEDGER_LIMITS.maxIssues);
  return { basis, scopes, leafSetHash: hash(scopes), findingCount, manifest, inventory: { ...basis.inventory, items } as ClosureInventory | ClosureStoredInventory };
}
/** Rebuild from historical authoritative material/design/prose, never stored scopes alone. */
export function bookReviewSynthesisSources(db: DatabaseSync, run: BookReviewSynthesisRun) {
  const frozen = baseline(db, taskRow(db, run.projectId, run.taskId));
  need(frozen.manifest.hash === run.sourceManifestHash && frozen.manifest.inventoryHash === run.logicalInventoryHash
    && frozen.manifest.physicalInventoryHash === run.physicalInventoryHash && frozen.basis.basisHash === run.basisHash);
  return frozen;
}
const runIdFor = (taskId: string, basisHash: string) => `closure-run-${hash({ recipe, taskId, basisHash })}`;
const scopeIdFor = (scope: BookReviewHostImportScope) => `closure-import-${hash(scope)}`;

/** Reopens real adopted source/raw/delivery rows. Stored JSON never grants new authority. */
function importInput(db: DatabaseSync, run: BookReviewSynthesisRun, scope: BookReviewHostImportScope) {
  const row = db.prepare('SELECT * FROM book_review_assessments WHERE id=? AND project_id=? AND task_id=?').get(scope.assessmentId, run.projectId, run.taskId);
  need(row && row.request_id === scope.requestId && row.unit_id === scope.unitId && row.unit_hash === scope.unitHash);
  const assessment = parse<BookReviewLeafAssessment>(row.payload);
  need(row.hash === scope.assessmentHash && hash(assessment) === scope.assessmentHash && assessment.findings.length === scope.findingCount && assessment.status === 'assessed');
  const request = db.prepare('SELECT * FROM book_review_requests WHERE id=? AND project_id=? AND task_id=?').get(scope.requestId, run.projectId, run.taskId);
  need(request && request.outcome !== null && parse<{ status: string }>(request.outcome).status === 'succeeded');
  const binding = parse<BookReviewRequestBinding>(request.binding);
  need(hash(binding) === scope.bindingHash && (binding.version === 'book-review-request-v1' || binding.version === 'book-review-request-v5') && binding.basisHash === run.basisHash
    && binding.taskId === run.taskId && binding.unitId === scope.unitId && binding.unitHash === scope.unitHash);
  const source = readSource(db).read(run.projectId, run.taskId, binding.readId);
  if (binding.version === 'book-review-request-v1') {
    need(same(source.payload, binding.input.payload) && same(source.receipt, binding.input.read));
    validateBookReviewLeafAssessment(assessment, { ...binding.input, payload: source.payload });
  } else {
    validateBookReaderScopeBinding(db, binding);
    need(source.payload.version === 'book-reading-unit-v1' && same(projectBookReaderCurrent(source.payload), binding.input.scope.current));
  }
  const raw = db.prepare('SELECT * FROM book_review_received_outputs WHERE project_id=? AND request_id=?').get(run.projectId, scope.requestId);
  const delivery = db.prepare('SELECT * FROM book_review_deliveries WHERE project_id=? AND task_id=? AND request_id=?').get(run.projectId, run.taskId, scope.requestId);
  need(raw && delivery, 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  const output = parse<BookReviewRawOutput>(raw.payload), proof = parse<BookReviewDelivery>(delivery.payload);
  validateBookReviewRawOutput(output);
  need(raw.payload_hash === hash(output) && same(parse(raw.binding), binding) && hash(proof) === delivery.hash
    && proof.bindingHash === scope.bindingHash && proof.packetHash === binding.inputHash && proof.requestId === scope.requestId
    && proof.projectId === run.projectId && proof.taskId === run.taskId && proof.role === 'user' && proof.occurrences === 1
    && output.toolCalls.length === 1, 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  if (binding.version === 'book-review-request-v1') {
    need(output.toolCalls[0]!.name === 'submit_book_assessment' && same(parse(output.toolCalls[0]!.arguments), assessment), 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  } else {
    need(output.toolCalls[0]!.name === 'submit_book_reader', 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
    const action = validateBookReaderSubmission(parse(output.toolCalls[0]!.arguments), binding.input);
    need(action.action === 'assess' && same(action.assessment, assessment), 'BOOK_REVIEW_ASSESSMENT_REQUIRED');
  }
  const evidenceRanges = binding.version === 'book-review-request-v5' ? bookReaderEvidence(binding.input).map(({ grant: g }) => ({
    candidateId: g.sourceId, textHash: g.textHash, start: g.start, end: g.end, text: g.text }))
    : source.payload.version === 'book-reading-unit-v1' ? source.payload.ranges : [];
  // Preserve the exact retained arguments, including whitespace and key order.
  // The parsed assessment and its hash are a different identity from this text.
  return { assessment, source, evidenceRanges, rawText: output.toolCalls[0]!.arguments };
}

/** Reopen actual adopted prose assessments in the frozen reading order. The
 * host-import receipt only allocates issue identities; it adds no model verdict. */
export function bookReviewSynthesisLeaves(db: DatabaseSync, run: BookReviewSynthesisRun) {
  const frozen = bookReviewSynthesisSources(db, run);
  need(run.importedLeafCount === run.leafCount, 'BOOK_REVIEW_LEAF_INCOMPLETE');
  return frozen.scopes.filter(scope => scope.unitKind === 'prose').map(scope => {
    const input = importInput(db, run, scope);
    const stored = db.prepare("SELECT * FROM book_review_ledger_rounds WHERE run_id=? AND scope_id=? AND kind='host-import'").get(run.id, scopeIdFor(scope));
    need(stored); const round = roundRow(stored);
    need(round.provenance && same(round.provenance, registration(db, run, scope, round.inputLedgerHash).provenance));
    return { scope, ...input, round };
  });
}

function registration(db: DatabaseSync, run: BookReviewSynthesisRun, scope: BookReviewHostImportScope, ledgerHash: string) {
  need(scope.taskId === run.taskId && scope.basisHash === run.basisHash && scope.recipe === recipe && scope.version === 'book-review-host-import-scope-v1');
  const { assessment, source, evidenceRanges } = importInput(db, run, scope), scopeId = scopeIdFor(scope);
  const authority: ClosureLedgerAuthority = { basisHash: run.basisHash, allocations: [], grants: [] };
  const round: ClosureLedgerRound = { roundId: `closure-round-${hash({ recipe, scopeId })}`, basisHash: run.basisHash, expectedLedgerHash: ledgerHash, operations: [] };
  assessment.findings.forEach((finding, index) => {
    need(scope.unitKind === 'prose' && source.payload.version === 'book-reading-unit-v1');
    const key = hash({ recipe, taskId: run.taskId, basisHash: run.basisHash, assessmentId: scope.assessmentId, assessmentHash: scope.assessmentHash, index, finding });
    const localKey = `finding-${key}`, issueId = `closure-issue-${key}`;
    const evidence: { grantId: string; start: number; end: number; quote: string }[] = [], sourceGrantIds: string[] = [];
    finding.evidence.forEach((reference, evidenceIndex) => {
      need(source.payload.version === 'book-reading-unit-v1');
      const range = evidenceRanges.find(range => range.candidateId === reference.sourceId && range.textHash === reference.sourceHash
        && range.start <= reference.start && range.end >= reference.end);
      need(range); const exactText = [...range.text].slice(reference.start - range.start, reference.end - range.start).join('');
      need(exactText === reference.quote);
      // Leaf-v1 strings are bounded by graphemes, so a legal quote can exceed
      // both the ledger's evidence and grant code-point limits. Partition into
      // independent exact windows; retain whitespace-only pieces in the original
      // immutable leaf (the domain requires nonblank evidence/grants).
      const points = [...exactText];
      for (let start = 0; start < points.length; start += 2000) {
        const quote = points.slice(start, start + 2000).join(''); if (!quote.trim()) continue;
        const from = reference.start + start, end = from + [...quote].length;
        const grantId = `leaf-grant-${hash({ key, evidenceIndex, referenceHash: hash(reference), start: from, end })}`;
        authority.grants.push({ id: grantId, basisHash: run.basisHash, kind: 'prose', sourceId: range.candidateId,
          textHash: range.textHash, start: from, end, text: quote }); sourceGrantIds.push(grantId);
        evidence.push({ grantId, start: from, end, quote });
      }
    });
    authority.allocations.push({ localKey, issueId, origin: 'inferred-from-prose', mandatory: false, inventoryItemIds: [], sourceGrantIds });
    round.operations.push({ kind: 'add', localKey, title: [...finding.statement.trim()].slice(0, 300).join(''), question: finding.statement,
      disposition: 'open', rationale: 'Registered verbatim from an adopted local prose finding; no resolution or whole-book verdict has been inferred.', evidence, supersededBy: null });
  });
  const provenance: BookReviewHostImportProvenance = { version: 'book-review-host-import-provenance-v1', recipe, scopeHash: hash(scope),
    assessmentId: scope.assessmentId, assessmentHash: scope.assessmentHash, leafRequestId: scope.requestId, findingCount: scope.findingCount, modelVerdict: null };
  bounded(round); bounded(provenance, 16000); return { round, authority, provenance };
}

function loadLedger(db: DatabaseSync, run: BookReviewSynthesisRun): ClosureLedger {
  const rounds = db.prepare('SELECT * FROM book_review_ledger_rounds WHERE run_id=? ORDER BY revision').all(run.id).map(row => roundRow(row));
  const issues: ClosureIssueVersion[] = [];
  for (const round of rounds) {
    need(round.projectId === run.projectId && round.taskId === run.taskId && round.receipt.roundId === round.id
      && round.receipt.revision === round.revision && round.inputLedgerHash === round.receipt.beforeLedgerHash && round.outputLedgerHash === round.receipt.resultLedgerHash
      && round.round.roundId === round.id && hash(round.round) === round.receipt.requestHash);
    for (const changed of round.receipt.changed) {
      const row = db.prepare('SELECT * FROM book_review_issue_versions WHERE run_id=? AND issue_id=? AND version=?').get(run.id, changed.issueId, changed.version);
      need(row && row.project_id === run.projectId && row.task_id === run.taskId && row.round_id === round.id && row.round_revision === round.revision && row.hash === changed.hash);
      const value = parse<ClosureIssueVersion>(row.payload); need(value.hash === changed.hash); issues.push(value);
    }
  }
  need(Number(db.prepare('SELECT COUNT(*) n FROM book_review_issue_versions WHERE run_id=?').get(run.id)!.n) === issues.length);
  const state: ClosureLedger = { version: 1, basisHash: run.basisHash, revision: run.ledgerRevision, hash: run.ledgerHash, issues, rounds: rounds.map(round => round.receipt) };
  validateClosureLedger(state); return state;
}
export { runRow as bookReviewSynthesisRunRow, loadLedger as loadBookReviewClosureLedger };
export interface BookReviewSynthesisHost { now(): number; generation(projectId: string): number; assertAvailable(projectId: string): void }

export class BookReviewSynthesisPersistence {
  constructor(readonly db: DatabaseSync, readonly host: BookReviewSynthesisHost) {}
  private lease(lease: BookReviewLease): Row {
    need(this.db.isTransaction, 'BOOK_REVIEW_TRANSACTION_REQUIRED'); need(lease && typeof lease === 'object', 'BOOK_REVIEW_LEASE_LOST');
    const row = taskRow(this.db, lease.projectId, lease.taskId), now = this.host.now(); need(integer(now));
    need(row.status === 'running' && row.lease_token === lease.token && row.fence === lease.fence && row.generation === lease.restorationGeneration
      && this.host.generation(lease.projectId) === lease.restorationGeneration && Number(row.lease_until) > now, 'BOOK_REVIEW_LEASE_LOST');
    assertMaterialApplicationChild(this.db, lease.projectId, 'review', lease.taskId);
    this.host.assertAvailable(lease.projectId); need(bookReviewBasisCurrent(this.db, parse<BookReviewBasis>(row.basis)), 'BOOK_REVIEW_SOURCE_CHANGED'); return row;
  }
  private run(projectId: string, runId: string): BookReviewSynthesisRun {
    id(projectId); id(runId); const row = this.db.prepare('SELECT * FROM book_review_closure_runs WHERE project_id=? AND id=?').get(projectId, runId);
    need(row, 'BOOK_REVIEW_SYNTHESIS_NOT_FOUND'); return runRow(row);
  }
  get(projectId: string, taskId: string): BookReviewSynthesisRun | null {
    taskRow(this.db, projectId, taskId); const row = this.db.prepare('SELECT * FROM book_review_closure_runs WHERE project_id=? AND task_id=?').get(projectId, taskId);
    return row ? runRow(row) : null;
  }
  begin(lease: BookReviewLease): BookReviewSynthesisRun {
    const task = this.lease(lease), frozen = baseline(this.db, task);
    validateBookReviewExecutionArchive(this.db, lease.projectId);
    const initial = createClosureLedger(frozen.basis.basisHash), old = this.get(lease.projectId, lease.taskId);
    const identity = { id: runIdFor(lease.taskId, frozen.basis.basisHash), projectId: lease.projectId, taskId: lease.taskId, basisHash: frozen.basis.basisHash,
      recipe, leafSetHash: frozen.leafSetHash, leafCount: frozen.scopes.length, findingCount: frozen.findingCount,
      physicalInventoryHash: frozen.manifest.physicalInventoryHash, logicalInventoryHash: frozen.manifest.inventoryHash, sourceManifestHash: frozen.manifest.hash };
    if (old) {
      const { ledgerHash: _hash, ledgerRevision: _revision, importedLeafCount: _count, createdAt: _created, ...stored } = old; need(same(stored, identity));
      validateScopes(this.db, old, frozen.scopes); loadLedger(this.db, old); return old;
    }
    const now = this.host.now(); need(integer(now));
    this.db.prepare('INSERT INTO book_review_closure_runs VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(identity.id, lease.projectId, lease.taskId,
      identity.basisHash, recipe, identity.leafSetHash, identity.leafCount, identity.findingCount, identity.physicalInventoryHash,
      identity.logicalInventoryHash, identity.sourceManifestHash, 0, initial.hash, 0, now);
    const insert = this.db.prepare('INSERT INTO book_review_work_scopes VALUES(?,?,?,?,?,?,?,?,?,?)');
    frozen.scopes.forEach((scope, ordinal) => insert.run(scopeIdFor(scope), lease.projectId, lease.taskId, identity.id, ordinal,
      'host-import', 'register-adopted-leaf-findings', bounded(scope), hash(scope), now));
    return this.run(lease.projectId, identity.id);
  }
  importNext(lease: BookReviewLease, runId: string): BookReviewSynthesisImport {
    const task = this.lease(lease), run = this.run(lease.projectId, runId);
    need(run.taskId === lease.taskId && run.basisHash === task.basis_hash && run.recipe === recipe);
    if (run.importedLeafCount === run.leafCount) return { run, importedScopeId: null, issueIds: [], done: true };
    const row = this.db.prepare("SELECT * FROM book_review_work_scopes WHERE run_id=? AND ordinal=? AND stage='host-import'").get(run.id, run.importedLeafCount);
    need(row); const scope = parse<BookReviewHostImportScope>(row.payload);
    need(row.id === scopeIdFor(scope) && row.hash === hash(scope) && scope.unitOrdinal === run.importedLeafCount);
    const previous = loadLedger(this.db, run), registrationInput = registration(this.db, run, scope, previous.hash);
    const { round, authority, provenance } = registrationInput, result = applyClosureLedgerRound(previous, round, authority), now = this.host.now();
    need(integer(now));
    this.db.prepare('INSERT INTO book_review_ledger_rounds VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(round.roundId, run.projectId, run.taskId, run.id,
      result.receipt.revision, 'host-import', String(row.id), null, previous.hash, result.state.hash, bounded(round), bounded(result.receipt, 64000), bounded(provenance, 16000), now);
    const insert = this.db.prepare('INSERT INTO book_review_issue_versions VALUES(?,?,?,?,?,?,?,?,?,?)');
    for (const issue of result.state.issues.slice(previous.issues.length)) insert.run(run.projectId, run.taskId, run.id, issue.issueId, issue.version,
      round.roundId, issue.roundRevision, bounded(issue), issue.hash, now);
    const changed = this.db.prepare('UPDATE book_review_closure_runs SET ledger_revision=?,ledger_hash=?,imported_leaf_count=imported_leaf_count+1 WHERE id=? AND ledger_revision=? AND ledger_hash=? AND imported_leaf_count=?')
      .run(result.state.revision, result.state.hash, run.id, run.ledgerRevision, run.ledgerHash, run.importedLeafCount);
    need(Number(changed.changes) === 1, 'CLOSURE_LEDGER_CHANGED');
    const updated = this.run(run.projectId, run.id);
    return { run: updated, importedScopeId: String(row.id), issueIds: result.receipt.changed.map(issue => issue.issueId), done: updated.importedLeafCount === updated.leafCount };
  }
  heads(projectId: string, runId: string, input: BookReviewSynthesisPageQuery = {}): BookReviewSynthesisPage<ClosureIssueVersion> {
    this.run(projectId, runId); const { offset, limit } = query(input);
    const where = 'i.run_id=? AND NOT EXISTS(SELECT 1 FROM book_review_issue_versions newer WHERE newer.run_id=i.run_id AND newer.issue_id=i.issue_id AND newer.version>i.version)';
    const total = Number(this.db.prepare(`SELECT COUNT(*) n FROM book_review_issue_versions i WHERE ${where}`).get(runId)!.n);
    const rows = this.db.prepare(`SELECT i.payload FROM book_review_issue_versions i WHERE ${where} ORDER BY i.issue_id LIMIT ? OFFSET ?`).iterate(runId, limit, offset);
    return page((function* () { for (const row of rows) yield parse<ClosureIssueVersion>(row.payload); })(), total, offset);
  }
  history(projectId: string, runId: string, issueId: string, input: BookReviewSynthesisPageQuery = {}): BookReviewSynthesisPage<ClosureIssueVersion> {
    this.run(projectId, runId); id(issueId); const { offset, limit } = query(input);
    const total = Number(this.db.prepare('SELECT COUNT(*) n FROM book_review_issue_versions WHERE run_id=? AND issue_id=?').get(runId, issueId)!.n);
    const rows = this.db.prepare('SELECT payload FROM book_review_issue_versions WHERE run_id=? AND issue_id=? ORDER BY version LIMIT ? OFFSET ?').iterate(runId, issueId, limit, offset);
    return page((function* () { for (const row of rows) yield parse<ClosureIssueVersion>(row.payload); })(), total, offset);
  }
  rounds(projectId: string, runId: string, input: BookReviewSynthesisPageQuery = {}): BookReviewSynthesisPage<BookReviewStoredLedgerRound> {
    this.run(projectId, runId); const { offset, limit } = query(input);
    const total = Number(this.db.prepare('SELECT COUNT(*) n FROM book_review_ledger_rounds WHERE run_id=?').get(runId)!.n);
    const rows = this.db.prepare('SELECT * FROM book_review_ledger_rounds WHERE run_id=? ORDER BY revision LIMIT ? OFFSET ?').iterate(runId, limit, offset);
    return page((function* () { for (const row of rows) yield roundRow(row); })(), total, offset);
  }
  progress(projectId: string, runId: string): BookReviewSynthesisProgress {
    const run = this.run(projectId, runId), dispositions: BookReviewSynthesisProgress['dispositions'] = { open: 0, resolved: 0, 'deliberately-open': 0, 'not-an-obligation': 0, superseded: 0, unavailable: 0 };
    const rows = this.db.prepare(`SELECT json_extract(i.payload,'$.disposition') disposition,COUNT(*) n FROM book_review_issue_versions i
      WHERE i.run_id=? AND NOT EXISTS(SELECT 1 FROM book_review_issue_versions newer WHERE newer.run_id=i.run_id AND newer.issue_id=i.issue_id AND newer.version>i.version)
      GROUP BY disposition`).all(runId);
    for (const row of rows) { need(typeof row.disposition === 'string' && Object.hasOwn(dispositions, row.disposition)); dispositions[row.disposition as keyof typeof dispositions] = Number(row.n); }
    return { runId, leafCount: run.leafCount, importedLeafCount: run.importedLeafCount, findingCount: run.findingCount, ledgerRevision: run.ledgerRevision,
      ledgerHash: run.ledgerHash, issueCount: Object.values(dispositions).reduce((sum, count) => sum + count, 0),
      versionCount: Number(this.db.prepare('SELECT COUNT(*) n FROM book_review_issue_versions WHERE run_id=?').get(runId)!.n), dispositions, hostImportFinished: run.importedLeafCount === run.leafCount };
  }
}

function validateScopes(db: DatabaseSync, run: BookReviewSynthesisRun, scopes: BookReviewHostImportScope[]) {
  const rows = db.prepare("SELECT * FROM book_review_work_scopes WHERE run_id=? AND stage='host-import' AND purpose='register-adopted-leaf-findings' ORDER BY ordinal").all(run.id);
  need(rows.length === scopes.length);
  rows.forEach((row, ordinal) => { const scope = scopes[ordinal]!; need(row.project_id === run.projectId && row.task_id === run.taskId
    && row.ordinal === ordinal && row.id === scopeIdFor(scope) && row.hash === hash(scope) && same(parse(row.payload), scope)
    && row.purpose === 'register-adopted-leaf-findings' && row.created_at === run.createdAt); });
}

/** One deterministic run replay. Archive validation shares this exact body;
 * it does not synthesize future work or infer authorization from progress. */
function replaySynthesisRun(db: DatabaseSync, projectId: string, row: Row): { run: BookReviewSynthesisRun; ledger: ClosureLedger } {
  const run = runRow(row), task = taskRow(db, projectId, run.taskId), frozen = baseline(db, task);
  need(run.id === runIdFor(run.taskId, frozen.basis.basisHash) && run.recipe === recipe && run.basisHash === frozen.basis.basisHash
    && run.leafSetHash === frozen.leafSetHash && run.leafCount === frozen.scopes.length && run.findingCount === frozen.findingCount
    && run.physicalInventoryHash === frozen.manifest.physicalInventoryHash && run.logicalInventoryHash === frozen.manifest.inventoryHash
    && run.sourceManifestHash === frozen.manifest.hash && integer(run.createdAt) && integer(run.importedLeafCount) && run.importedLeafCount <= run.leafCount);
  validateScopes(db, run, frozen.scopes);
  const ordered = db.prepare('SELECT * FROM book_review_work_scopes WHERE run_id=? ORDER BY ordinal').all(run.id);
  let aggregateStarted = false, planningStarted = false, pending = false;
  ordered.forEach((scope, ordinal) => {
    need(scope.ordinal === ordinal && !pending);
    const aggregate = ['book-reduce','book-reconcile','book-final'].includes(String(scope.purpose));
    const planning = scope.purpose === 'book-repair-plan';
    if (planning) { need(aggregateStarted); planningStarted = true; }
    else if (aggregate) { need(!planningStarted); aggregateStarted = true; }
    else need(!aggregateStarted);
    need(scope.stage === 'host-import' && ['register-adopted-leaf-findings', 'source-register'].includes(String(scope.purpose))
      || scope.stage === 'issue-review' && scope.purpose === 'review-registered-issue'
      || scope.stage === 'synthesis' && ['source-part','source-reduce','source-classify','book-reduce','book-reconcile','book-repair-plan'].includes(String(scope.purpose))
      || scope.stage === 'final-review' && scope.purpose === 'book-final');
    // Source registration is a deterministic host projection of an adopted
    // classification. Its ledger receipt, never a fictitious paid result,
    // closes this work item. Preallocated prose imports keep their V1 rule.
    if (scope.stage === 'host-import' && scope.purpose === 'source-register')
      pending = !db.prepare('SELECT 1 FROM book_review_ledger_rounds WHERE scope_id=?').get(scope.id!);
    else if (scope.stage !== 'host-import') pending = !db.prepare('SELECT 1 FROM book_review_work_results WHERE scope_id=?').get(scope.id!);
  });
  if (!db.prepare("SELECT 1 FROM book_review_work_scopes WHERE run_id=? AND purpose IN ('source-part','source-reduce','source-classify')").get(run.id))
    need(!db.prepare('SELECT 1 FROM book_review_source_decisions WHERE run_id=? LIMIT 1').get(run.id));
  let state = createClosureLedger(run.basisHash);
  const rounds = db.prepare(`SELECT r.* FROM book_review_ledger_rounds r JOIN book_review_work_scopes s ON s.id=r.scope_id
    WHERE r.run_id=? AND r.kind='host-import' AND s.stage='host-import' AND s.purpose='register-adopted-leaf-findings' ORDER BY r.revision`).all(run.id);
  need(rounds.length === run.importedLeafCount);
  rounds.forEach((stored, ordinal) => {
    const scope = frozen.scopes[ordinal]!, expected = registration(db, run, scope, state.hash), round = roundRow(stored);
    const result = applyClosureLedgerRound(state, expected.round, expected.authority);
    need(round.kind === 'host-import' && round.requestId === null && round.id === expected.round.roundId && round.scopeId === scopeIdFor(scope)
      && round.projectId === projectId && round.taskId === run.taskId && same(round.round, expected.round)
      && same(round.receipt, result.receipt) && same(round.provenance, expected.provenance) && integer(round.createdAt));
    for (const issue of result.state.issues.slice(state.issues.length)) {
      const actual = db.prepare('SELECT payload,created_at FROM book_review_issue_versions WHERE run_id=? AND issue_id=? AND version=?').get(run.id, issue.issueId, issue.version);
      need(actual && same(parse(actual.payload), issue) && actual.created_at === round.createdAt);
    }
    state = result.state;
  });
  state = replayBookIssueReviews(db, run, state);
  need(state.hash === run.ledgerHash && state.revision === run.ledgerRevision && same(loadLedger(db, run), state));
  replayBookAggregateReviews(db, run, state);
  if (planningStarted) {
    const aggregate = new BookAggregateReviewPersistence(db, { now: () => 0, generation: () => 0, assertAvailable() {}, adopted() {} });
    replayBookRepairPlanning(db, run, aggregate.repairSource(projectId, run.id));
  }
  need(!db.prepare(`SELECT 1 FROM book_review_work_results r LEFT JOIN book_review_work_scopes s ON s.id=r.scope_id
    WHERE r.run_id=? AND (s.id IS NULL OR s.stage='host-import') LIMIT 1`).get(run.id));
  return { run, ledger: state };
}

/** Read-only proof for one actual run and its owning child's entire execution
 * history. The caller provides one snapshot; no cross-transaction cache is used. */
export function replayBookReviewSynthesisRun(db: DatabaseSync, projectId: string, runId: string): { run: BookReviewSynthesisRun; ledger: ClosureLedger } {
  need(db.isTransaction, 'BOOK_REVIEW_TRANSACTION_REQUIRED'); id(projectId); id(runId);
  const row = db.prepare('SELECT * FROM book_review_closure_runs WHERE project_id=? AND id=?').get(projectId, runId);
  need(row, 'BOOK_REVIEW_SYNTHESIS_NOT_FOUND');
  validateBookReviewTaskHistory(db, projectId, String(row.task_id));
  validateBookReviewExecutionArchive(db, projectId, String(row.task_id));
  return replaySynthesisRun(db, projectId, row);
}

/** Replays host registration, then exact admitted issue-review work. */
export function validateBookReviewSynthesisArchive(db: DatabaseSync, projectId: string): void {
  const ownTransaction = !db.isTransaction; if (ownTransaction) db.exec('BEGIN');
  try {
    const runs = db.prepare('SELECT * FROM book_review_closure_runs WHERE project_id=? ORDER BY id').all(projectId);
    if (runs.length) validateBookReviewExecutionArchive(db, projectId);
    for (const row of runs) replaySynthesisRun(db, projectId, row);
    for (const table of BOOK_REVIEW_SYNTHESIS_TABLES.slice(1)) need(!db.prepare(`SELECT 1 FROM ${table} child LEFT JOIN book_review_closure_runs parent
      ON parent.id=child.run_id AND parent.project_id=child.project_id AND parent.task_id=child.task_id WHERE child.project_id=? AND parent.id IS NULL LIMIT 1`).get(projectId));
  } catch (error) {
    if (error instanceof DomainError && error.code === 'INVALID_BACKUP') throw error;
    throw new DomainError('INVALID_BACKUP', 'The synthesis ledger does not replay from every frozen adopted finding and its exact original evidence.');
  } finally { if (ownTransaction) db.exec('ROLLBACK'); }
}
