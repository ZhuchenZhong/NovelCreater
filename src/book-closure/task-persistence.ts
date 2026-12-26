import type { DatabaseSync } from 'node:sqlite';
import { assertBookCompletionChild } from './completion-persistence.js';
import { assertMaterialApplicationChild } from '../creation/material-application-persistence.js';
import { randomBytes, randomUUID } from 'node:crypto';
import { DomainError } from '../core/domain.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { DEFAULT_BOOK_READING_LIMITS } from './reading-manifest.js';
import { readBookReadingUnit } from './reading-source.js';
import { readBookReviewEvidence, searchBookReviewEvidence } from './evidence-source.js';
import { readBookReaderEvidence, searchBookReaderEvidence } from './reader-source.js';
import type { BookReviewEvidenceRange, BookReviewEvidenceQuery } from './evidence-types.js';
import type { BookReaderEvidenceQuery } from './reader-source-types.js';
import type { BookReadingIdentity, BookReadingManifest } from './reading-types.js';
import type { BookClosureSourceSnapshot } from './source-snapshot.js';
import type { ClosureInventoryIntent, ClosureInventoryItem, ClosureInventoryPage, ClosureInventoryPageRequest } from './inventory-types.js';
import { bookReviewBasisCurrent, compileBookReviewStorage, rebuildBookReviewStorage, reviewInventoryLimits, reviewMeasure, reviewNeed, reviewSame } from './task-source.js';
import { compileMaterialImpactSources } from '../creation/material-impact-source.js';
import type { BookReviewBasis, BookReviewClaimExpectation, BookReviewEvent, BookReviewLease, BookReviewPageQuery, BookReviewRead, BookReviewRetrieval,
  BookReviewStatus, BookReviewTask, BookReviewUnit, CreateBookReviewTask, CreateMaterialImpactReview } from './task-types.js';

type Row = Record<string, string | number | bigint | Uint8Array | null>;
const parse = <T>(value: unknown): T => JSON.parse(String(value)) as T;
const json = JSON.stringify;
const integer = (value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;
function id(value: unknown): asserts value is string { reviewNeed(typeof value === 'string' && value.length > 0 && value.length <= 256 && !/[\u0000\uD800-\uDFFF]/u.test(value), 'INVALID_INPUT'); }
function keys(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  reviewNeed(value && typeof value === 'object' && !Array.isArray(value) && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
    && required.every(key => Object.hasOwn(value, key)) && Object.keys(value).every(key => required.includes(key) || optional.includes(key)), 'INVALID_INPUT');
}
function bounded(value: unknown, bytes = 64000) { reviewNeed(reviewMeasure(value).payloadBytes <= bytes, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); }
function query(value: BookReviewPageQuery = {}) { keys(value, [], ['offset', 'limit']); const offset = value.offset ?? 0, limit = value.limit ?? 20;
  reviewNeed(integer(offset) && integer(limit, 1, 100), 'INVALID_INPUT'); return { offset, limit }; }
function page<T>(rows: T[], total: number, offset: number) {
  const items: T[] = [];
  for (const row of rows) { const proposed = [...items, row], nextOffset = offset + proposed.length < total ? offset + proposed.length : null;
    const size = reviewMeasure({ items: proposed, total, nextOffset });
    if (size.payloadBytes > 64000 || size.payloadCodePoints > 16000) { reviewNeed(items.length > 0, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); break; } items.push(row); }
  return { items, total, nextOffset: offset + items.length < total ? offset + items.length : null };
}
export interface BookReviewPersistenceHost {
  now(): number; generation(projectId: string): number; assertAvailable(projectId: string): void;
  capture(projectId: string, limits: import('./reading-types.js').BookReadingLimits): { snapshot: BookClosureSourceSnapshot; intent: ClosureInventoryIntent };
}
export class BookReviewPersistence {
  constructor(readonly db: DatabaseSync, readonly host: BookReviewPersistenceHost) {}
  private write() { reviewNeed(this.db.isTransaction, 'BOOK_REVIEW_TRANSACTION_REQUIRED'); }
  private now() { const value = this.host.now(); reviewNeed(integer(value)); return value; }
  private row(projectId: string, taskId: string): Row { id(projectId); id(taskId);
    const row = this.db.prepare('SELECT * FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, taskId);
    reviewNeed(row, 'BOOK_REVIEW_NOT_FOUND'); return row as Row; }
  private event(projectId: string, taskId: string, type: string, data: Record<string, unknown>, createdAt = this.now()) {
    bounded(data, 4096); const sequence = Number(this.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM book_review_events WHERE task_id=?').get(taskId)!.n);
    reviewNeed(integer(sequence, 1) && integer(createdAt)); this.db.prepare('INSERT INTO book_review_events VALUES(?,?,?,?,?,?)').run(projectId, taskId, sequence, type, json(data), createdAt);
  }
  private task(row: Row): BookReviewTask {
    const basis = parse<BookReviewBasis>(row.basis);
    const completion = this.db.prepare("SELECT task_id FROM book_completion_anchors WHERE project_id=? AND kind='review' AND child_id=?").get(row.project_id!, row.id!);
    return { id: String(row.id), projectId: String(row.project_id), requestId: String(row.request_id), status: row.status as BookReviewStatus,
      ...(completion ? { bookCompletionTaskId: String(completion.task_id) } : {}),
      reason: row.reason === null ? null : String(row.reason), basis, current: bookReviewBasisCurrent(this.db, basis), fence: Number(row.fence),
      restorationGeneration: Number(row.generation), createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
      retrievalCount: Number(this.db.prepare('SELECT COUNT(*) AS n FROM book_review_reads WHERE task_id=?').get(row.id!)!.n) };
  }
  get(projectId: string, taskId: string) { return this.task(this.row(projectId, taskId)); }
  list(projectId: string, input: BookReviewPageQuery = {}) {
    id(projectId); const { offset, limit } = query(input), total = Number(this.db.prepare('SELECT COUNT(*) AS n FROM book_review_tasks WHERE project_id=?').get(projectId)!.n);
    return page(this.db.prepare('SELECT * FROM book_review_tasks WHERE project_id=? ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?').all(projectId, limit, offset).map(row => this.task(row as Row)), total, offset);
  }
  assertWritingAvailable(projectId: string) {
    if (this.db.prepare("SELECT 1 FROM book_review_tasks WHERE project_id=? AND status='running' AND lease_until>? LIMIT 1").get(projectId, this.now()))
      throw new DomainError('BOOK_REVIEW_BUSY', 'Pause active whole-book source review before claiming a writing job.');
  }
  private noWriter(projectId: string) {
    reviewNeed(!this.db.prepare("SELECT 1 FROM jobs WHERE project_id=? AND status='running' AND lease_until>? LIMIT 1").get(projectId, this.now()), 'JOB_BUSY');
  }
  create(projectId: string, input: CreateBookReviewTask): BookReviewTask {
    this.write(); this.host.assertAvailable(projectId); keys(input, ['requestId'], ['readingLimits', 'inventoryLimits']); id(input.requestId);
    const readingLimits = input.readingLimits ?? { ...DEFAULT_BOOK_READING_LIMITS }, inventoryLimits = reviewInventoryLimits(input.inventoryLimits);
    const requestHash = hashNarrativeValue({ readingLimits, inventoryLimits });
    const old = this.db.prepare('SELECT * FROM book_review_tasks WHERE project_id=? AND request_id=?').get(projectId, input.requestId);
    if (old) { reviewNeed(old.request_hash === requestHash, 'BOOK_REVIEW_REQUEST_CONFLICT'); return this.task(old as Row); }
    this.noWriter(projectId); const { snapshot, intent } = this.host.capture(projectId, readingLimits);
    const compiled = compileBookReviewStorage(snapshot, intent, inventoryLimits);
    return this.insert(projectId, input.requestId, requestHash, compiled);
  }
  /** This is a host-only child creation entry. The caller has reopened the
   * application and controls its owner/anchor in this same write transaction. */
  createMaterialImpact(projectId: string, input: CreateMaterialImpactReview): BookReviewTask {
    this.write(); this.host.assertAvailable(projectId); keys(input, ['requestId', 'applicationId', 'application']); id(input.requestId); id(input.applicationId);
    const application = input.application;
    reviewNeed(application.projectId === projectId && application.reading, 'MATERIAL_IMPACT_REQUIRES_MANUSCRIPT');
    const inventoryLimits = reviewInventoryLimits(), readingLimits = application.reading.limits;
    const requestHash = hashNarrativeValue({ version: 'material-impact-request-v1', applicationId: input.applicationId,
      applicationHash: application.hash, readingLimits, inventoryLimits });
    const old = this.db.prepare('SELECT * FROM book_review_tasks WHERE project_id=? AND request_id=?').get(projectId, input.requestId);
    if (old) { reviewNeed(old.request_hash === requestHash, 'BOOK_REVIEW_REQUEST_CONFLICT'); return this.task(old as Row); }
    this.noWriter(projectId);
    const source = compileMaterialImpactSources(this.db, input.applicationId, application);
    const compiled = compileBookReviewStorage(source.snapshot, source.intent, inventoryLimits, 'book-review-basis-v3', source.materialImpact);
    reviewNeed(bookReviewBasisCurrent(this.db, compiled.basis), 'BOOK_REVIEW_SOURCE_CHANGED');
    return this.insert(projectId, input.requestId, requestHash, compiled);
  }
  private insert(projectId: string, requestId: string, requestHash: string, compiled: ReturnType<typeof compileBookReviewStorage>): BookReviewTask {
    const taskId = randomUUID(), now = this.now(), generation = this.host.generation(projectId);
    reviewNeed(integer(generation));
    this.db.prepare("INSERT INTO book_review_tasks VALUES(?,?,?,?,?,?,'queued',NULL,NULL,NULL,0,?,?,?)")
      .run(taskId, projectId, requestId, requestHash, json(compiled.basis), compiled.basis.basisHash, generation, now, now);
    const insertSource = this.db.prepare('INSERT INTO book_review_sources VALUES(?,?,?,?,?,?)');
    for (const [ordinal, source] of compiled.sources.entries()) { bounded(source); insertSource.run(projectId, taskId, ordinal, source.candidateId, json(source), hashNarrativeValue(source)); }
    const insertItem = this.db.prepare('INSERT INTO book_review_inventory VALUES(?,?,?,?,?,?)');
    for (const [ordinal, item] of compiled.inventory.entries()) { bounded(item, 262144); insertItem.run(projectId, taskId, ordinal, item.id, json(item), hashNarrativeValue(item)); }
    const insertUnit = this.db.prepare('INSERT INTO book_review_units VALUES(?,?,?,?,?,?,?)');
    for (const unit of compiled.units) { bounded(unit); insertUnit.run(projectId, taskId, unit.ordinal, unit.id, unit.kind, json(unit), unit.hash); }
    this.event(projectId, taskId, 'book-review.created', { basisHash: compiled.basis.basisHash, sources: compiled.sources.length, items: compiled.inventory.length,
      units: compiled.units.length, fence: 0, generation }, now);
    return this.get(projectId, taskId);
  }
  /** False is returned, not thrown: the caller must commit the stale marker and
   * only then surface BOOK_REVIEW_SOURCE_CHANGED outside that transaction. */
  private current(row: Row): boolean {
    if (bookReviewBasisCurrent(this.db, parse(row.basis))) return true;
    if (!['stale', 'cancelled'].includes(String(row.status))) this.stop(String(row.project_id), String(row.id), 'stale', 'source-changed');
    return false;
  }
  claim(projectId: string, taskId: string, leaseMs = 30000, expected?: BookReviewClaimExpectation): BookReviewLease | null {
    this.write(); const row = this.row(projectId, taskId);
    assertBookCompletionChild(this.db, projectId, 'review', taskId);
    assertMaterialApplicationChild(this.db, projectId, 'review', taskId);
    reviewNeed(integer(leaseMs, 1, 300000), 'INVALID_INPUT');
    if (expected !== undefined) {
      keys(expected, ['fence', 'restorationGeneration']);
      reviewNeed(integer(expected.fence) && integer(expected.restorationGeneration), 'INVALID_INPUT');
      // Check inside the same write transaction and before current() can mark
      // sources stale. An old connection preflight has no authority to mutate
      // the replacement task, even when its ID and manuscript are unchanged.
      reviewNeed(Number(row.fence) === expected.fence && Number(row.generation) === expected.restorationGeneration
        && this.host.generation(projectId) === expected.restorationGeneration, 'BOOK_REVIEW_LEASE_LOST');
    }
    this.host.assertAvailable(projectId); this.noWriter(projectId);
    if (!this.current(row)) return null;
    reviewNeed(row.status === 'queued' || row.status === 'running' && Number(row.lease_until) <= this.now(), 'BOOK_REVIEW_NOT_CLAIMABLE');
    reviewNeed(Number(row.generation) === this.host.generation(projectId), 'BOOK_REVIEW_RESTORED');
    reviewNeed(!this.db.prepare("SELECT 1 FROM book_review_tasks WHERE project_id=? AND id<>? AND status='running' AND lease_until>? LIMIT 1").get(projectId, taskId, this.now()), 'BOOK_REVIEW_BUSY');
    const fence = Number(row.fence) + 1, now = this.now(), token = randomBytes(32).toString('hex'); reviewNeed(integer(fence, 1) && integer(now + leaseMs));
    this.db.prepare("UPDATE book_review_tasks SET status='running',reason=NULL,lease_token=?,lease_until=?,fence=?,updated_at=? WHERE id=?")
      .run(token, now + leaseMs, fence, now, taskId);
    this.event(projectId, taskId, 'book-review.claimed', { fence, generation: Number(row.generation) });
    return { projectId, taskId, token, fence, restorationGeneration: Number(row.generation) };
  }
  private lease(lease: BookReviewLease): Row {
    keys(lease, ['projectId', 'taskId', 'token', 'fence', 'restorationGeneration']); id(lease.token);
    reviewNeed(integer(lease.fence, 1) && integer(lease.restorationGeneration), 'INVALID_INPUT');
    const row = this.row(lease.projectId, lease.taskId);
    reviewNeed(row.status === 'running' && row.lease_token === lease.token && row.fence === lease.fence && Number(row.lease_until) > this.now()
      && row.generation === lease.restorationGeneration && this.host.generation(lease.projectId) === lease.restorationGeneration, 'BOOK_REVIEW_LEASE_LOST');
    assertMaterialApplicationChild(this.db, lease.projectId, 'review', lease.taskId);
    this.host.assertAvailable(lease.projectId); return row;
  }
  heartbeat(lease: BookReviewLease, leaseMs = 30000): boolean {
    this.write(); const row = this.lease(lease); reviewNeed(integer(leaseMs, 1, 300000), 'INVALID_INPUT'); if (!this.current(row)) return false;
    const now = this.now(); reviewNeed(integer(now + leaseMs));
    this.db.prepare('UPDATE book_review_tasks SET lease_until=?,updated_at=? WHERE id=?').run(now + leaseMs, now, lease.taskId); return true;
  }
  stop(projectId: string, taskId: string, status: 'paused' | 'blocked' | 'stale' | 'cancelled', reason: string): BookReviewTask {
    this.write(); reviewNeed(typeof reason === 'string' && reason.trim().length > 0 && [...reason].length <= 2000, 'INVALID_INPUT');
    const row = this.row(projectId, taskId); if (row.status === status && row.reason === reason) return this.task(row);
    reviewNeed(row.status !== 'cancelled' && (row.status !== 'stale' || status === 'cancelled'), 'BOOK_REVIEW_TERMINAL'); const fence = Number(row.fence) + 1; reviewNeed(integer(fence, 1));
    this.db.prepare('UPDATE book_review_tasks SET status=?,reason=?,lease_token=NULL,lease_until=NULL,fence=?,updated_at=? WHERE id=?')
      .run(status, reason, fence, this.now(), taskId);
    this.event(projectId, taskId, `book-review.${status}`, { reason, fence }); return this.get(projectId, taskId);
  }
  resume(projectId: string, taskId: string): BookReviewTask {
    this.write(); this.host.assertAvailable(projectId); const row = this.row(projectId, taskId);
    assertMaterialApplicationChild(this.db, projectId, 'review', taskId);
    reviewNeed(['paused', 'blocked'].includes(String(row.status)), 'BOOK_REVIEW_NOT_RESUMABLE'); if (!this.current(row)) return this.get(projectId, taskId);
    const fence = Number(row.fence) + 1, generation = this.host.generation(projectId); reviewNeed(integer(fence, 1) && integer(generation));
    this.db.prepare("UPDATE book_review_tasks SET status='queued',reason=NULL,lease_token=NULL,lease_until=NULL,fence=?,generation=?,updated_at=? WHERE id=?")
      .run(fence, generation, this.now(), taskId); this.event(projectId, taskId, 'book-review.resumed', { fence, generation }); return this.get(projectId, taskId);
  }
  sources(projectId: string, taskId: string, input: BookReviewPageQuery = {}) {
    const row = this.row(projectId, taskId), basis = parse<BookReviewBasis>(row.basis), { offset, limit } = query(input);
    return page(this.db.prepare('SELECT payload FROM book_review_sources WHERE task_id=? ORDER BY ordinal LIMIT ? OFFSET ?').all(taskId, limit, offset)
      .map(row => parse<BookReadingIdentity>(row.payload)), basis.sourceCount, offset);
  }
  units(projectId: string, taskId: string, input: BookReviewPageQuery = {}) {
    const row = this.row(projectId, taskId), basis = parse<BookReviewBasis>(row.basis), { offset, limit } = query(input);
    return page(this.db.prepare('SELECT payload FROM book_review_units WHERE task_id=? ORDER BY ordinal LIMIT ? OFFSET ?').all(taskId, limit, offset)
      .map(row => parse<BookReviewUnit>(row.payload)), basis.unitCount, offset);
  }
  inventory(projectId: string, taskId: string, input: ClosureInventoryPageRequest): ClosureInventoryPage {
    const row = this.row(projectId, taskId), basis = parse<BookReviewBasis>(row.basis); keys(input, ['maxItems', 'maxCodePoints', 'maxBytes'], ['cursor']);
    const limits = reviewInventoryLimits({ maxItems: input.maxItems, maxCodePoints: input.maxCodePoints, maxBytes: input.maxBytes });
    if (input.cursor !== undefined) { keys(input.cursor, ['inventoryHash', 'offset']); reviewNeed(input.cursor.inventoryHash === basis.inventory.hash, 'BOOK_REVIEW_CURSOR_CHANGED'); }
    const offset = input.cursor?.offset ?? 0; reviewNeed(integer(offset, 0, basis.inventoryCount), 'INVALID_INPUT');
    const items: ClosureInventoryItem[] = [], make = (): ClosureInventoryPage => ({ version: basis.version === 'book-review-basis-v1' ? 'closure-inventory-page-v1' : 'closure-inventory-page-v2',
      ...(basis.version !== 'book-review-basis-v1' ? { sourceInventoryHash: basis.inventory.sourceInventoryHash } : {}), inventoryHash: basis.inventory.hash,
      total: basis.inventoryCount, offset, items, next: offset + items.length < basis.inventoryCount ? { inventoryHash: basis.inventory.hash, offset: offset + items.length } : null });
    for (const stored of this.db.prepare('SELECT payload,hash FROM book_review_inventory WHERE task_id=? AND ordinal>=? ORDER BY ordinal LIMIT ?').iterate(taskId, offset, limits.maxItems)) {
      const item = parse<ClosureInventoryItem>(stored.payload); reviewNeed(hashNarrativeValue(item) === stored.hash); items.push(item);
      const size = reviewMeasure(make()); if (size.payloadBytes > limits.maxBytes || size.payloadCodePoints > limits.maxCodePoints) {
        items.pop(); reviewNeed(items.length > 0, 'CLOSURE_INVENTORY_ITEM_TOO_LARGE'); break;
      }
    }
    reviewNeed(items.length > 0 || offset === basis.inventoryCount); return make();
  }
  private manifest(taskId: string, basis: BookReviewBasis): BookReadingManifest {
    const chapters = this.db.prepare('SELECT payload FROM book_review_sources WHERE task_id=? ORDER BY ordinal').all(taskId).map(row => parse<BookReadingIdentity>(row.payload));
    const units = this.db.prepare("SELECT payload FROM book_review_units WHERE task_id=? AND kind='prose' ORDER BY ordinal").all(taskId).map(row => parse<BookReviewUnit>(row.payload).prose!);
    return { ...basis.reading, chapters, units };
  }
  /** Cross-chapter navigation has a separate host API from sequential-reader
   * retrieval. It creates no read, assessment, or model-delivery receipt. */
  evidence(lease: BookReviewLease, ranges: BookReviewEvidenceRange[]) {
    this.write(); const row = this.lease(lease), basis = parse<BookReviewBasis>(row.basis);
    reviewNeed(bookReviewBasisCurrent(this.db, basis), 'BOOK_REVIEW_SOURCE_CHANGED');
    return readBookReviewEvidence(this.db, lease.projectId, lease.taskId, basis.basisHash, this.manifest(lease.taskId, basis), ranges);
  }
  searchEvidence(lease: BookReviewLease, input: BookReviewEvidenceQuery) {
    this.write(); const row = this.lease(lease), basis = parse<BookReviewBasis>(row.basis);
    reviewNeed(bookReviewBasisCurrent(this.db, basis), 'BOOK_REVIEW_SOURCE_CHANGED');
    return searchBookReviewEvidence(this.db, lease.projectId, lease.taskId, basis.basisHash, this.manifest(lease.taskId, basis), input);
  }
  private readerScope(lease: BookReviewLease, readId: string) {
    this.write(); const row = this.lease(lease), basis = parse<BookReviewBasis>(row.basis);
    assertBookCompletionChild(this.db, lease.projectId, 'review', lease.taskId);
    reviewNeed(bookReviewBasisCurrent(this.db, basis), 'BOOK_REVIEW_SOURCE_CHANGED');
    id(readId);
    const storedRead = this.db.prepare('SELECT payload FROM book_review_reads WHERE project_id=? AND task_id=? AND id=?').get(lease.projectId, lease.taskId, readId);
    reviewNeed(storedRead, 'BOOK_REVIEW_READ_NOT_FOUND');
    const receipt = parse<BookReviewRead>(storedRead.payload);
    reviewNeed(receipt.ownerFence === lease.fence && receipt.restorationGeneration === lease.restorationGeneration, 'BOOK_REVIEW_LEASE_LOST');
    // A real retrieval of a later unit cannot grant an unread future prefix.
    // Unavailable assessments also leave the sequential reading frontier here.
    const pending = this.db.prepare(`SELECT u.payload FROM book_review_units u
      WHERE u.task_id=? AND u.kind='prose' AND NOT EXISTS (
        SELECT 1 FROM book_review_assessments a WHERE a.task_id=u.task_id
          AND a.unit_id=u.unit_id AND json_extract(a.payload,'$.status')='assessed')
      ORDER BY u.ordinal LIMIT 1`).get(lease.taskId);
    reviewNeed(pending, 'BOOK_REVIEW_READER_ORDER');
    const unit = parse<BookReviewUnit>(pending.payload);
    reviewNeed(unit.id === receipt.unitId && unit.hash === receipt.unitHash, 'BOOK_REVIEW_READER_ORDER');
    // Validate the current source and its original retrieval only after order
    // admission; even a host mistake must not fetch a future unit's prose here.
    this.read(lease.projectId, lease.taskId, readId);
    return { basis, unit, manifest: this.manifest(lease.taskId, basis) };
  }
  readerEvidence(lease: BookReviewLease, input: { readId: string; ranges: BookReviewEvidenceRange[] }) {
    keys(input, ['readId', 'ranges']); id(input.readId);
    const { basis, unit, manifest } = this.readerScope(lease, input.readId);
    return readBookReaderEvidence(this.db, lease.projectId, lease.taskId, basis.basisHash, manifest, unit, input.ranges);
  }
  searchReaderEvidence(lease: BookReviewLease, input: { readId: string; query: BookReaderEvidenceQuery }) {
    keys(input, ['readId', 'query']); id(input.readId);
    const { basis, unit, manifest } = this.readerScope(lease, input.readId);
    return searchBookReaderEvidence(this.db, lease.projectId, lease.taskId, basis.basisHash, manifest, unit, input.query);
  }
  private payload(row: Row, unitId: string) {
    const basis = parse<BookReviewBasis>(row.basis), taskId = String(row.id), projectId = String(row.project_id);
    const stored = this.db.prepare('SELECT payload,hash FROM book_review_units WHERE task_id=? AND unit_id=?').get(taskId, unitId); reviewNeed(stored, 'BOOK_REVIEW_UNIT_NOT_FOUND');
    const unit = parse<BookReviewUnit>(stored.payload), { hash, ...body } = unit; reviewNeed(hashNarrativeValue(body) === hash && hash === stored.hash);
    const payload = unit.kind === 'prose' ? readBookReadingUnit(this.db, projectId, this.manifest(taskId, basis), unitId).payload
      : this.inventory(projectId, taskId, { ...basis.inventoryLimits, cursor: { inventoryHash: basis.inventory.hash, offset: unit.inventory!.offset } });
    if (unit.kind === 'inventory') reviewNeed(hashNarrativeValue(payload) === unit.inventory!.payloadHash);
    return { payload, unit, basis };
  }
  retrieve(lease: BookReviewLease, input: { callId: string; unitId: string }): BookReviewRetrieval | null {
    this.write(); keys(input, ['callId', 'unitId']); id(input.callId); id(input.unitId); const row = this.lease(lease);
    if (!this.current(row)) return null;
    const { payload, unit, basis } = this.payload(row, input.unitId);
    const old = this.db.prepare('SELECT payload FROM book_review_reads WHERE task_id=? AND call_id=?').get(lease.taskId, input.callId);
    if (old) { const receipt = parse<BookReviewRead>(old.payload); reviewNeed(receipt.unitId === unit.id && receipt.unitHash === unit.hash
      && receipt.payloadHash === hashNarrativeValue(payload), 'BOOK_REVIEW_READ_CONFLICT'); return { receipt, payload }; }
    const claim = this.db.prepare("SELECT sequence,data FROM book_review_events WHERE task_id=? AND type='book-review.claimed' ORDER BY sequence DESC LIMIT 1").get(lease.taskId);
    reviewNeed(claim && reviewSame(parse(claim.data), { fence: lease.fence, generation: lease.restorationGeneration }));
    const receipt: BookReviewRead = { id: randomUUID(), projectId: lease.projectId, taskId: lease.taskId, callId: input.callId, unitId: unit.id,
      unitHash: unit.hash, basisHash: basis.basisHash, kind: 'host-retrieval', payloadHash: hashNarrativeValue(payload), ...reviewMeasure(payload),
      ownerFence: lease.fence, restorationGeneration: lease.restorationGeneration, claimSequence: Number(claim.sequence), createdAt: this.now() };
    bounded(receipt, 4096); this.db.prepare('INSERT INTO book_review_reads VALUES(?,?,?,?,?,?,?)').run(receipt.id, lease.projectId, lease.taskId, input.callId, unit.id, json(receipt), receipt.createdAt);
    return { receipt, payload };
  }
  read(projectId: string, taskId: string, readId: string): BookReviewRetrieval {
    const row = this.row(projectId, taskId); id(readId);
    const stored = this.db.prepare('SELECT payload FROM book_review_reads WHERE project_id=? AND task_id=? AND id=?').get(projectId, taskId, readId); reviewNeed(stored, 'BOOK_REVIEW_READ_NOT_FOUND');
    const receipt = parse<BookReviewRead>(stored.payload), { payload, unit, basis } = this.payload(row, receipt.unitId);
    reviewNeed(receipt.basisHash === basis.basisHash && receipt.unitHash === unit.hash && receipt.payloadHash === hashNarrativeValue(payload)
      && reviewSame(reviewMeasure(payload), { payloadCodePoints: receipt.payloadCodePoints, payloadBytes: receipt.payloadBytes }));
    return { receipt, payload };
  }
  events(projectId: string, taskId: string, input: BookReviewPageQuery = {}) {
    this.row(projectId, taskId); const { offset, limit } = query(input), total = Number(this.db.prepare('SELECT COUNT(*) AS n FROM book_review_events WHERE task_id=?').get(taskId)!.n);
    return page(this.db.prepare('SELECT * FROM book_review_events WHERE task_id=? ORDER BY sequence LIMIT ? OFFSET ?').all(taskId, limit, offset).map(row => ({
      projectId, taskId, sequence: Number(row.sequence), type: String(row.type), data: parse<Record<string, unknown>>(row.data), createdAt: Number(row.created_at),
    } satisfies BookReviewEvent)), total, offset);
  }
}

/** Event order is authoritative. Wall clocks can go backwards on the same
 * host or when an archive is restored elsewhere. A restored event starts a
 * fresh local execution epoch without erasing previous claims or terminality. */
function replayBookReviewEvents(db: DatabaseSync, row: Row, basis: BookReviewBasis): Map<number, { fence: number; generation: number }> {
  let sequence = 0, status: BookReviewStatus = 'queued', reason: string | null = null, fence = 0, generation = 0;
  const claims = new Map<number, { fence: number; generation: number }>();
  for (const event of db.prepare('SELECT * FROM book_review_events WHERE task_id=? ORDER BY sequence').iterate(row.id!)) {
    reviewNeed(event.project_id === row.project_id && event.sequence === ++sequence && integer(event.created_at));
    const data = parse<Record<string, unknown>>(event.data); bounded(data, 4096);
    if (sequence === 1) {
      keys(data, ['basisHash', 'sources', 'items', 'units', 'fence', 'generation']);
      reviewNeed(event.type === 'book-review.created' && event.created_at === row.created_at && integer(data.generation)
        && reviewSame(data, { basisHash: basis.basisHash, sources: basis.sourceCount, items: basis.inventoryCount,
          units: basis.unitCount, fence: 0, generation: data.generation }));
      generation = data.generation; continue;
    }
    if (event.type === 'book-review.restored') {
      keys(data, ['fence', 'generation']); reviewNeed(integer(data.fence, 1) && integer(data.generation));
      fence = data.fence; generation = data.generation;
      if (status !== 'stale' && status !== 'cancelled') { status = 'paused'; reason = 'backup-restored'; }
      continue;
    }
    reviewNeed(status !== 'cancelled');
    if (event.type === 'book-review.claimed' || event.type === 'book-review.resumed') {
      keys(data, ['fence', 'generation']); reviewNeed(integer(data.fence, 1) && data.fence === fence + 1 && data.generation === generation);
      if (event.type === 'book-review.claimed') {
        reviewNeed(status === 'queued' || status === 'running'); status = 'running';
        claims.set(sequence, { fence: data.fence, generation });
      } else { reviewNeed(status === 'paused' || status === 'blocked'); status = 'queued'; }
      reason = null; fence = data.fence; continue;
    }
    const next = String(event.type).slice('book-review.'.length);
    reviewNeed(event.type === `book-review.${next}` && ['paused', 'blocked', 'stale', 'cancelled'].includes(next));
    keys(data, ['reason', 'fence']); reviewNeed(integer(data.fence, 1) && data.fence === fence + 1
      && typeof data.reason === 'string' && data.reason.trim().length > 0 && [...data.reason].length <= 2000
      && (status !== 'stale' || next === 'cancelled'));
    status = next as BookReviewStatus; reason = data.reason; fence = data.fence;
  }
  reviewNeed(sequence > 0 && row.status === status && row.reason === reason && row.fence === fence && row.generation === generation);
  return claims;
}

function validateTaskHistoryRow(db: DatabaseSync, projectId: string, row: Row): void {
  const basis = parse<BookReviewBasis>(row.basis), taskId = String(row.id); id(taskId); id(row.request_id);
  reviewNeed(basis.projectId === projectId && row.basis_hash === basis.basisHash && integer(row.fence) && integer(row.generation)
    && integer(row.created_at) && integer(row.updated_at));
  reviewNeed(['queued', 'running', 'paused', 'blocked', 'stale', 'cancelled'].includes(String(row.status)));
  const sources = db.prepare('SELECT * FROM book_review_sources WHERE task_id=? ORDER BY ordinal').all(taskId);
  const units = db.prepare('SELECT * FROM book_review_units WHERE task_id=? ORDER BY ordinal').all(taskId);
  const reading: BookReadingManifest = { ...basis.reading, chapters: sources.map(r => parse(r.payload)),
    units: units.filter(r => r.kind === 'prose').map(r => parse<BookReviewUnit>(r.payload).prose!) };
  const inventory = db.prepare('SELECT payload FROM book_review_inventory WHERE task_id=? ORDER BY ordinal').all(taskId).map(r => parse<ClosureInventoryItem>(r.payload));
  const compiled = rebuildBookReviewStorage(db, basis, reading, inventory); reviewNeed(reviewSame(compiled.basis, basis));
  reviewNeed(row.request_hash === hashNarrativeValue({ ...(basis.version === 'book-review-basis-v3'
    ? { version: 'material-impact-request-v1', applicationId: basis.materialImpact.applicationId, applicationHash: basis.materialImpact.applicationHash } : {}),
    readingLimits: basis.reading.limits, inventoryLimits: basis.inventoryLimits }));
  const compare = (table: string, expected: unknown[], identity: (value: any) => string, identityColumn: string) => {
    let ordinal = 0;
    for (const stored of db.prepare(`SELECT * FROM ${table} WHERE task_id=? ORDER BY ordinal`).iterate(taskId)) {
      const value = expected[ordinal]; reviewNeed(value && stored.project_id === projectId && stored.ordinal === ordinal && stored[identityColumn] === identity(value)
        && reviewSame(parse(stored.payload), value) && stored.hash === (table === 'book_review_units' ? (value as BookReviewUnit).hash : hashNarrativeValue(value))
        && (table !== 'book_review_units' || stored.kind === (value as BookReviewUnit).kind)); ordinal++;
    }
    reviewNeed(ordinal === expected.length);
  };
  compare('book_review_sources', compiled.sources, value => value.candidateId, 'candidate_id');
  compare('book_review_inventory', compiled.inventory, value => value.id, 'item_id');
  compare('book_review_units', compiled.units, value => value.id, 'unit_id');
  const claims = replayBookReviewEvents(db, row as Row, basis);
  const host: BookReviewPersistenceHost = { now: () => 0, generation: () => 0, assertAvailable: () => {}, capture: () => { throw new Error('Archive cannot capture current sources.'); } };
  const persistence = new BookReviewPersistence(db, host);
  for (const stored of db.prepare('SELECT * FROM book_review_reads WHERE task_id=?').iterate(taskId)) {
    const receipt = parse<BookReviewRead>(stored.payload); keys(receipt, ['id','projectId','taskId','callId','unitId','unitHash','basisHash','kind','payloadHash','payloadCodePoints','payloadBytes','ownerFence','restorationGeneration','claimSequence','createdAt']);
    reviewNeed(receipt.id === stored.id && receipt.projectId === projectId && stored.project_id === projectId && receipt.taskId === taskId
      && receipt.callId === stored.call_id && receipt.unitId === stored.unit_id && receipt.kind === 'host-retrieval'
      && integer(receipt.ownerFence, 1) && integer(receipt.restorationGeneration) && integer(receipt.claimSequence, 2)
      && receipt.createdAt === stored.created_at && integer(receipt.createdAt));
    const claim = claims.get(receipt.claimSequence);
    reviewNeed(claim && reviewSame(claim, { fence: receipt.ownerFence, generation: receipt.restorationGeneration }));
    id(receipt.callId); persistence.read(projectId, taskId, receipt.id);
  }
}

/** Replays one actual task's frozen sources, ordered claim history and every
 * retrieval receipt. This is read-only proof, not permission to use its lease;
 * archive admission separately requires that no live lease is serialized. */
export function validateBookReviewTaskHistory(db: DatabaseSync, projectId: string, taskId: string): void {
  reviewNeed(db.isTransaction, 'BOOK_REVIEW_TRANSACTION_REQUIRED'); id(projectId); id(taskId);
  const row = db.prepare('SELECT * FROM book_review_tasks WHERE project_id=? AND id=?').get(projectId, taskId);
  reviewNeed(row, 'BOOK_REVIEW_TASK_NOT_FOUND');
  validateTaskHistoryRow(db, projectId, row);
}

/** Full archive admission. It reconstructs the complete source universe and
 * compares every row, so deleting a whole identity and resigning JSON fails. */
export function validateBookReviewArchive(db: DatabaseSync, projectId: string): void {
  const ownTransaction = !db.isTransaction; if (ownTransaction) db.exec('BEGIN');
  try {
    for (const row of db.prepare('SELECT * FROM book_review_tasks WHERE project_id=? ORDER BY created_at,id').iterate(projectId)) {
      reviewNeed(row.lease_token === null && row.lease_until === null);
      validateTaskHistoryRow(db, projectId, row);
    }
    for (const table of ['book_review_sources','book_review_inventory','book_review_units','book_review_reads','book_review_events'])
      reviewNeed(!db.prepare(`SELECT 1 FROM ${table} child LEFT JOIN book_review_tasks parent ON parent.id=child.task_id AND parent.project_id=child.project_id WHERE child.project_id=? AND parent.id IS NULL LIMIT 1`).get(projectId));
  } catch (error) { if (error instanceof DomainError) throw error; throw new DomainError('BOOK_REVIEW_SOURCE_MISMATCH', 'Stored book review sources or retrievals are inconsistent.'); }
  finally { if (ownTransaction) db.exec('ROLLBACK'); }
}
