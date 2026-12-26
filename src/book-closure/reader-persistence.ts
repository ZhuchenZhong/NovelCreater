import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import { validateBookReviewLeafInput } from './leaf-domain.js';
import { readBookReadingUnit } from './reading-source.js';
import { readBookReaderEvidence, searchBookReaderEvidence } from './reader-source.js';
import { buildBookReaderPacket, projectBookReaderCurrent, validateBookReaderInput, validateBookReaderSubmission } from './reader-domain.js';
import type { BookReviewRecoveryPermit } from './execution-persistence.js';
import type { BookReviewRequestBinding, BookReviewDelivery, BookReaderRequestBinding } from './execution-types.js';
import type { BookReviewLeafAssessment, BookReviewLeafInput, BookReviewRawOutput } from './leaf-types.js';
import type { BookReadingManifest } from './reading-types.js';
import type { BookReviewBasis, BookReviewLease, BookReviewRead, BookReviewUnit } from './task-types.js';
import type { BookReaderInput, BookReaderScope, BookReaderSubmission, StoredBookReaderResult } from './reader-types.js';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
type ReaderBinding = BookReaderRequestBinding;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const same = (a: unknown, b: unknown) => hash(a) === hash(b);
const integer = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0;
function need(value: unknown, code = 'BOOK_READER_STORAGE_INVALID'): asserts value {
  if (!value) throw new DomainError(code, 'Reader work must retain its exact ordered source, navigation, request and adopted result.');
}
function bounded(value: unknown, maximum: number): string {
  const text = JSON.stringify(value); need(Buffer.byteLength(text) <= maximum, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); return text;
}
function inputFor(scope: BookReaderScope): BookReaderInput {
  const scopeHash = hash(scope), input = { scopeId: `reader-scope-${scopeHash}`, scopeHash, scope };
  validateBookReaderInput(input); return input;
}
function resultRow(row: Row): StoredBookReaderResult {
  return { id: String(row.id), projectId: String(row.project_id), taskId: String(row.task_id), unitId: String(row.unit_id),
    scopeId: String(row.scope_id), requestId: String(row.request_id), submission: parse(row.payload), hash: String(row.hash), createdAt: Number(row.created_at) };
}
interface Frozen { leaf: BookReviewLeafInput; manifest: BookReadingManifest }
interface Work { input: BookReaderInput; result: StoredBookReaderResult | null }

/** Reopen genuine historical receipt and published ancestry. This supplies source
 * identity, never permission to resume an old execution owner. */
function frozen(db: DatabaseSync, projectId: string, taskId: string, readId: string): Frozen {
  need(db.isTransaction, 'BOOK_REVIEW_TRANSACTION_REQUIRED');
  const task = db.prepare('SELECT basis,basis_hash FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, taskId);
  const row = db.prepare('SELECT * FROM book_review_reads WHERE project_id=? AND task_id=? AND id=?').get(projectId, taskId, readId);
  need(task && row, 'BOOK_REVIEW_READ_NOT_FOUND');
  const basis = parse<BookReviewBasis>(task.basis), read = parse<BookReviewRead>(row.payload);
  const storedUnit = db.prepare('SELECT payload,hash FROM book_review_units WHERE project_id=? AND task_id=? AND unit_id=?').get(projectId, taskId, read.unitId);
  need(storedUnit); const unit = parse<BookReviewUnit>(storedUnit.payload), { hash: unitHash, ...unitBody } = unit;
  need(unit.kind === 'prose' && unit.view === 'reader-sequential' && unit.readerPrefix && unit.hash === storedUnit.hash && unit.hash === hash(unitBody));
  const manifest: BookReadingManifest = { ...basis.reading,
    chapters: db.prepare('SELECT payload FROM book_review_sources WHERE project_id=? AND task_id=? ORDER BY ordinal').all(projectId, taskId).map(source => parse(source.payload)),
    units: db.prepare("SELECT payload FROM book_review_units WHERE project_id=? AND task_id=? AND kind='prose' ORDER BY ordinal").all(projectId, taskId).map(source => parse<BookReviewUnit>(source.payload).prose!) };
  const delivered = readBookReadingUnit(db, projectId, manifest, unit.id);
  need(task.basis_hash === basis.basisHash && read.id === readId && read.projectId === projectId && read.taskId === taskId
    && row.unit_id === unit.id && row.call_id === read.callId && row.created_at === read.createdAt
    && read.basisHash === basis.basisHash && read.unitHash === unit.hash && read.kind === 'host-retrieval'
    && read.payloadHash === delivered.payloadHash && read.payloadBytes === delivered.payloadBytes && read.payloadCodePoints === delivered.payloadCodePoints);
  const previous = db.prepare("SELECT unit_id FROM book_review_units WHERE task_id=? AND kind='prose' AND ordinal<? ORDER BY ordinal DESC LIMIT 1").get(taskId, unit.ordinal);
  let previousReaderNote: BookReviewLeafInput['previousReaderNote'];
  if (previous) {
    const assessed = db.prepare('SELECT * FROM book_review_assessments WHERE project_id=? AND task_id=? AND unit_id=?').all(projectId, taskId, previous.unit_id!);
    need(assessed.length === 1); const prior = assessed[0]!, assessment = parse<BookReviewLeafAssessment>(prior.payload);
    need(assessment.view === 'reader-sequential' && assessment.status === 'assessed' && prior.hash === hash(assessment));
    previousReaderNote = { assessmentId: String(prior.id), hash: String(prior.hash), summary: assessment.summary };
  }
  const leaf: BookReviewLeafInput = { taskId, basisHash: basis.basisHash, unit, read, payload: delivered.payload,
    ...(previousReaderNote ? { previousReaderNote } : {}) };
  validateBookReviewLeafInput(leaf); return { leaf, manifest };
}
function navigation(db: DatabaseSync, origin: Frozen, command: BookReaderSubmission) {
  const { leaf, manifest } = origin;
  if (command.action === 'search') return searchBookReaderEvidence(db, leaf.read.projectId, leaf.taskId, leaf.basisHash, manifest, leaf.unit, command.query);
  if (command.action === 'read') return readBookReaderEvidence(db, leaf.read.projectId, leaf.taskId, leaf.basisHash, manifest, leaf.unit, command.ranges);
  return null;
}
function nextInput(db: DatabaseSync, origin: Frozen, prior: Work[]): BookReaderInput | null {
  const last = prior.at(-1);
  if (last && !last.result) return last.input;
  if (last?.result?.submission.action === 'assess') return null;
  const { leaf } = origin; need(leaf.payload.version === 'book-reading-unit-v1' && leaf.unit.readerPrefix);
  return inputFor({ version: 'book-reader-scope-v1', projectId: leaf.read.projectId, taskId: leaf.taskId, basisHash: leaf.basisHash,
    unitId: leaf.unit.id, unitHash: leaf.unit.hash, readId: leaf.read.id, round: prior.length, prefix: leaf.unit.readerPrefix, current: projectBookReaderCurrent(leaf.payload),
    previousReaderNote: leaf.previousReaderNote ?? null,
    previousStep: last?.result ? { resultId: last.result.id, hash: last.result.hash, summary: last.result.submission.summary } : null,
    recall: last?.result ? navigation(db, origin, last.result.submission) : null });
}

/** Execution's archive verifier separately validates all request/billing schema.
 * Here each adopted action must also equal its genuine response and exact input. */
function resultProof(db: DatabaseSync, input: BookReaderInput, result: StoredBookReaderResult): void {
  const { scope } = input;
  const request = db.prepare('SELECT * FROM book_review_requests WHERE project_id=? AND task_id=? AND id=?').get(scope.projectId, scope.taskId, result.requestId);
  need(request && request.outcome !== null && parse<{ status: string }>(request.outcome).status === 'succeeded');
  const binding = parse<BookReviewRequestBinding>(request.binding);
  need(binding.version === 'book-review-request-v5' && binding.scopeId === input.scopeId && binding.scopeHash === input.scopeHash
    && binding.unitId === scope.unitId && binding.unitHash === scope.unitHash && binding.readId === scope.readId
    && same(binding.input, input) && same(binding.packet, buildBookReaderPacket(input)));
  const raw = db.prepare('SELECT * FROM book_review_received_outputs WHERE project_id=? AND request_id=?').get(scope.projectId, result.requestId);
  const delivery = db.prepare('SELECT * FROM book_review_deliveries WHERE project_id=? AND task_id=? AND request_id=?').get(scope.projectId, scope.taskId, result.requestId);
  need(raw && delivery); const output = parse<BookReviewRawOutput>(raw.payload), proof = parse<BookReviewDelivery>(delivery.payload);
  need(same(parse(raw.binding), binding) && raw.payload_hash === hash(output) && delivery.hash === hash(proof)
    && proof.bindingHash === hash(binding) && proof.packetHash === binding.inputHash && proof.requestId === result.requestId
    && proof.projectId === scope.projectId && proof.taskId === scope.taskId && proof.role === 'user' && proof.occurrences === 1
    && output.toolCalls.length === 1 && output.toolCalls[0]!.name === 'submit_book_reader'
    && same(parse(output.toolCalls[0]!.arguments), result.submission));
}
function replay(db: DatabaseSync, projectId: string, taskId: string, unitId: string): { origin: Frozen; work: Work[] } | null {
  const rows = db.prepare('SELECT * FROM book_reader_scopes WHERE project_id=? AND task_id=? AND unit_id=? ORDER BY ordinal').all(projectId, taskId, unitId);
  if (!rows.length) return null;
  const initial = parse<BookReaderScope>(rows[0]!.payload), origin = frozen(db, projectId, taskId, initial.readId), work: Work[] = [];
  need(origin.leaf.unit.id === unitId);
  for (const [ordinal, row] of rows.entries()) {
    const input = inputFor(parse(row.payload)), expected = nextInput(db, origin, work);
    bounded(input.scope, 262144);
    need(expected && same(expected, input) && row.id === input.scopeId && row.hash === input.scopeHash && row.ordinal === ordinal
      && row.project_id === input.scope.projectId && row.task_id === input.scope.taskId && row.unit_id === input.scope.unitId && integer(row.created_at));
    const stored = db.prepare('SELECT * FROM book_reader_results WHERE scope_id=?').get(input.scopeId);
    const result = stored ? resultRow(stored) : null;
    if (result) {
      bounded(result.submission, 200000);
      need(result.id === `reader-result-${hash({ scopeId: input.scopeId, requestId: result.requestId })}` && result.projectId === projectId && result.taskId === taskId
        && result.unitId === unitId && result.scopeId === input.scopeId && result.hash === hash(result.submission) && integer(result.createdAt));
      validateBookReaderSubmission(result.submission, input); resultProof(db, input, result);
      if (result.submission.action === 'assess') {
        const projections = db.prepare('SELECT * FROM book_review_assessments WHERE project_id=? AND task_id=? AND unit_id=?').all(projectId, taskId, unitId);
        need(projections.length === 1); const projection = projections[0]!;
        need(projection.request_id === result.requestId && projection.unit_hash === input.scope.unitHash
          && projection.hash === hash(result.submission.assessment) && same(parse(projection.payload), result.submission.assessment));
      } else {
        navigation(db, origin, result.submission);
        need(!db.prepare('SELECT 1 FROM book_review_assessments WHERE request_id=?').get(result.requestId));
      }
    } else need(ordinal === rows.length - 1);
    work.push({ input, result });
  }
  if (work.at(-1)?.result?.submission.action !== 'assess')
    need(!db.prepare('SELECT 1 FROM book_review_assessments WHERE project_id=? AND task_id=? AND unit_id=?').get(projectId, taskId, unitId));
  return { origin, work };
}

export interface BookReaderHost {
  now(): number;
  leaf(lease: BookReviewLease, readId: string, historical?: boolean): BookReviewLeafInput;
  adoptionBinding(lease: BookReviewLease, requestId: string, kind: 'reader', submission: BookReaderSubmission, permit?: BookReviewRecoveryPermit): ReaderBinding;
  saveAssessment(lease: BookReviewLease, requestId: string, assessment: BookReviewLeafAssessment): void;
  adopted(requestId: string): void;
}
export class BookReaderPersistence {
  constructor(readonly db: DatabaseSync, readonly host: BookReaderHost) {}
  private pending(lease: BookReviewLease, unitId: string): void {
    need(this.db.isTransaction, 'BOOK_REVIEW_TRANSACTION_REQUIRED');
    const row = this.db.prepare(`SELECT u.unit_id FROM book_review_units u WHERE u.project_id=? AND u.task_id=? AND u.kind='prose'
      AND NOT EXISTS(SELECT 1 FROM book_review_assessments a WHERE a.task_id=u.task_id AND a.unit_id=u.unit_id AND json_extract(a.payload,'$.status')='assessed')
      ORDER BY u.ordinal LIMIT 1`).get(lease.projectId, lease.taskId);
    need(row?.unit_id === unitId, 'BOOK_REVIEW_READER_ORDER');
  }
  prepare(lease: BookReviewLease, readId: string): BookReaderInput {
    const current = this.host.leaf(lease, readId);
    need(!this.db.prepare('SELECT 1 FROM book_review_assessments WHERE project_id=? AND task_id=? AND unit_id=?')
      .get(lease.projectId, lease.taskId, current.unit.id), 'BOOK_REVIEW_ALREADY_ASSESSED');
    this.pending(lease, current.unit.id);
    const state = replay(this.db, lease.projectId, lease.taskId, current.unit.id);
    if (state) need(same({ ...state.origin.leaf, read: null }, { ...current, read: null }), 'BOOK_REVIEW_SOURCE_CHANGED');
    const next = nextInput(this.db, state?.origin ?? frozen(this.db, lease.projectId, lease.taskId, readId), state?.work ?? []);
    need(next, 'BOOK_REVIEW_ALREADY_ASSESSED');
    if (!this.db.prepare('SELECT 1 FROM book_reader_scopes WHERE id=?').get(next.scopeId))
      this.db.prepare('INSERT INTO book_reader_scopes VALUES(?,?,?,?,?,?,?,?)').run(next.scopeId, lease.projectId, lease.taskId, current.unit.id,
        next.scope.round, bounded(next.scope, 262144), next.scopeHash, this.host.now());
    return next;
  }
  input(lease: BookReviewLease, scopeId: string): BookReaderInput {
    const row = this.db.prepare('SELECT * FROM book_reader_scopes WHERE project_id=? AND task_id=? AND id=?').get(lease.projectId, lease.taskId, scopeId);
    need(row, 'BOOK_READER_SCOPE_REQUIRED'); const stored = inputFor(parse(row.payload));
    this.host.leaf(lease, stored.scope.readId, true); this.pending(lease, stored.scope.unitId);
    const state = replay(this.db, lease.projectId, lease.taskId, stored.scope.unitId); need(state);
    const next = nextInput(this.db, state.origin, state.work);
    need(next?.scopeId === scopeId && !state.work.at(-1)?.result, 'BOOK_READER_ALREADY_REVIEWED'); return next;
  }
  adopt(lease: BookReviewLease, requestId: string, submission: BookReaderSubmission, permit?: BookReviewRecoveryPermit): StoredBookReaderResult {
    need(this.db.isTransaction, 'BOOK_REVIEW_TRANSACTION_REQUIRED');
    const binding = this.host.adoptionBinding(lease, requestId, 'reader', submission, permit);
    const old = this.db.prepare('SELECT * FROM book_reader_results WHERE project_id=? AND task_id=? AND request_id=?').get(lease.projectId, lease.taskId, requestId);
    if (old) {
      const result = resultRow(old), state = replay(this.db, lease.projectId, lease.taskId, result.unitId); need(state);
      need(same(result.submission, submission) && result.scopeId === binding.scopeId, 'BOOK_REVIEW_ASSESSMENT_CONFLICT'); return result;
    }
    const input = this.input(lease, binding.scopeId); need(same(binding.input, input), 'BOOK_REVIEW_SOURCE_CHANGED');
    validateBookReaderSubmission(submission, input);
    const source = frozen(this.db, lease.projectId, lease.taskId, input.scope.readId);
    if (submission.action !== 'assess') navigation(this.db, source, submission);
    const result: StoredBookReaderResult = { id: `reader-result-${hash({ scopeId: input.scopeId, requestId })}`, projectId: lease.projectId,
      taskId: lease.taskId, unitId: input.scope.unitId, scopeId: input.scopeId, requestId, submission, hash: hash(submission), createdAt: this.host.now() };
    this.db.prepare('INSERT INTO book_reader_results VALUES(?,?,?,?,?,?,?,?,?)').run(result.id, result.projectId, result.taskId, result.unitId,
      result.scopeId, result.requestId, bounded(submission, 200000), result.hash, result.createdAt);
    if (submission.action === 'assess') this.host.saveAssessment(lease, requestId, submission.assessment);
    this.host.adopted(requestId); return structuredClone(result);
  }
}

/** Pure archive/execution reference check; never validates execution authority or invokes its verifier recursively. */
export function validateBookReaderScopeBinding(db: DatabaseSync, binding: ReaderBinding): void {
  const state = replay(db, binding.projectId, binding.taskId, binding.unitId); need(state);
  const work = state.work.find(item => item.input.scopeId === binding.scopeId);
  need(work && binding.scopeHash === work.input.scopeHash && same(binding.input, work.input)
    && binding.unitHash === work.input.scope.unitHash && binding.readId === work.input.scope.readId && binding.basisHash === work.input.scope.basisHash);
}
export function validateBookReaderStorage(db: DatabaseSync, projectId: string, taskId?: string): void {
  try {
    const params = taskId === undefined ? [projectId] : [projectId, taskId], extra = taskId === undefined ? '' : ' AND task_id=?';
    for (const row of db.prepare(`SELECT DISTINCT task_id,unit_id FROM book_reader_scopes WHERE project_id=?${extra}`).iterate(...params))
      replay(db, projectId, String(row.task_id), String(row.unit_id));
    for (const row of db.prepare(`SELECT * FROM book_reader_results WHERE project_id=?${extra}`).iterate(...params)) {
      const scope = db.prepare('SELECT project_id,task_id,unit_id FROM book_reader_scopes WHERE id=?').get(row.scope_id!);
      need(scope && scope.project_id === row.project_id && scope.task_id === row.task_id && scope.unit_id === row.unit_id);
    }
  } catch { throw new DomainError('INVALID_BACKUP', 'Reader navigation and final assessments do not match their frozen source and adopted request history.'); }
}
