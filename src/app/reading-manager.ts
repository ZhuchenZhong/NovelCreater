import { randomUUID } from 'node:crypto';
import type { NovelStoreApi } from '../core/store-api.js';
import { DomainError } from '../core/domain.js';
import { buildReadingBundle, summarizeReadingReviews, validateReadingBundle, validateReadingReview, type ReadingBundle } from '../evaluation/reading-review.js';
import { renderReadingHtml } from '../evaluation/reading-html.js';
import type { ReadingSnapshot } from '../evaluation/reading-snapshot.js';

export interface ReadingPackageSummary {
  ticketId: string; packageId: string; chapter: number; contextChapters: number;
  createdAt: number; expiresAt: number; identical: boolean; firstAttempt: number; finalAttempt: number;
  sourceKind: 'append' | 'revision' | 'import'; historical: boolean;
}
interface Ticket { projectId: string; summary: ReadingPackageSummary; bundle: ReadingBundle; bytes: number }
const TTL = 30 * 60_000, MAX_BYTES = 128 * 1024 * 1024;
const fail = (code: string): never => { throw new DomainError(code, 'Reading package operation could not be completed.'); };

/** Temporary processing only. Downloaded moderator files are the durable records. */
export class ReadingManager {
  readonly #tickets = new Map<string, Ticket>();
  readonly #retired = new Map<string, number>();
  #cancelBarrierUntil = 0;
  #closed = false;
  readonly #timer: ReturnType<typeof setInterval>;
  constructor(readonly store: NovelStoreApi, readonly now: () => number = Date.now) {
    this.#timer = setInterval(() => this.#expire(), 60_000); this.#timer.unref();
  }
  #expire() {
    for (const [id, ticket] of this.#tickets) if (ticket.summary.expiresAt <= this.now()) this.#tickets.delete(id);
    for (const [id, expires] of this.#retired) if (expires <= this.now()) this.#retired.delete(id);
  }
  #open() { if (this.#closed) fail('APP_CLOSING'); this.#expire(); }
  #id(id: string) { if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u.test(id)) fail('READING_REVIEW_INVALID'); return id; }
  #retain(projectId: string, value: ReadingBundle, id: string): ReadingPackageSummary {
    this.#open();
    this.#id(id);
    if (this.#tickets.has(id) || this.#retired.has(`${projectId}:${id}`)) fail('READING_PACKAGE_EXPIRED');
    if (this.now() < this.#cancelBarrierUntil) fail('READING_PACKAGE_LIMIT');
    const encoded = JSON.stringify(value), bytes = Buffer.byteLength(encoded);
    if (bytes > 64 * 1024 * 1024) fail('READING_REVIEW_TOO_LARGE');
    const used = [...this.#tickets.values()].reduce((n, t) => n + t.bytes, 0);
    if (this.#tickets.size >= 4 || used + bytes > MAX_BYTES) fail('READING_PACKAGE_LIMIT');
    const bundle = JSON.parse(encoded) as ReadingBundle, snapshot = bundle.snapshot as ReadingSnapshot, pair = snapshot.pairs[0]!;
    const now = this.now();
    const summary: ReadingPackageSummary = { ticketId: id, packageId: bundle.packet.packageId, chapter: pair.chapter,
      contextChapters: pair.context.length, createdAt: now, expiresAt: now + TTL, identical: bundle.mappings[0]!.identical,
      firstAttempt: pair.first.attempt, finalAttempt: pair.final.attempt,
      sourceKind: this.store.getJob(projectId, pair.final.jobId).kind,
      historical: this.store.getAcceptedRevision(projectId, pair.final.candidateId)?.chapter !== pair.chapter };
    this.#tickets.set(summary.ticketId, { projectId, summary, bundle, bytes });
    return { ...summary };
  }
  create(projectId: string, chapter: number, contextChapters: number, expectedCandidateId: string, id: string = randomUUID()): ReadingPackageSummary {
    this.#open();
    if (typeof expectedCandidateId !== 'string' || !expectedCandidateId) fail('INVALID_READING_RANGE');
    const snapshot = this.store.captureReadingSnapshot(projectId, { fromChapter: chapter, toChapter: chapter, contextChapters });
    if (snapshot.pairs[0]!.final.candidateId !== expectedCandidateId) fail('READING_SOURCE_CHANGED');
    return this.#retain(projectId, buildReadingBundle(snapshot), id);
  }
  import(projectId: string, value: unknown, id: string = randomUUID()): ReadingPackageSummary {
    this.#open(); validateReadingBundle(value);
    this.store.verifyReadingSnapshot(projectId, value.snapshot);
    return this.#retain(projectId, value, id);
  }
  #ticket(projectId: string, id: string): Ticket {
    this.#open(); this.store.getProject(projectId);
    const ticket = this.#tickets.get(id);
    if (!ticket || ticket.projectId !== projectId) fail('READING_PACKAGE_EXPIRED');
    return ticket!;
  }
  download(projectId: string, id: string, kind: 'reader' | 'moderator') {
    const ticket = this.#ticket(projectId, id);
    const suffix = ticket.bundle.packet.packageId;
    return kind === 'reader'
      ? { text: renderReadingHtml(ticket.bundle.packet), filename: `阅读材料-${suffix}.html`, type: 'text/html; charset=utf-8' }
      : { text: JSON.stringify(ticket.bundle), filename: `主持记录-${suffix}.json`, type: 'application/json; charset=utf-8' };
  }
  sample(projectId: string, id: string, sampleId: unknown, source: unknown) {
    // A blind review only identifies an A/B sample or a context window.
    // Use its frozen packet even if a newer chapter has since been accepted.
    const item = this.#ticket(projectId, id).bundle.packet.samples.find(sample => sample.id === sampleId);
    if (!item) return fail('READING_REVIEW_INVALID');
    const text = source === 'A' || source === 'B' ? item[source] : item.context.find(part => part.id === source)?.text;
    if (text === undefined) return fail('READING_REVIEW_INVALID');
    return { text };
  }
  summarize(projectId: string, id: string, values: unknown[]) {
    const ticket = this.#ticket(projectId, id);
    if (!Array.isArray(values) || values.length < 1 || values.length > 100) fail('READING_REVIEW_INVALID');
    let bytes = 0;
    for (const review of values) {
      const size = Buffer.byteLength(JSON.stringify(review)); bytes += size;
      if (size > 1024 * 1024 || bytes > 8 * 1024 * 1024) fail('READING_REVIEW_TOO_LARGE');
      validateReadingReview(ticket.bundle.packet, review);
    }
    return summarizeReadingReviews(ticket.bundle, values);
  }
  release(projectId: string, id: string) {
    this.#open(); this.store.getProject(projectId); this.#id(id);
    const ticket = this.#tickets.get(id);
    if (ticket && ticket.projectId !== projectId) fail('READING_PACKAGE_EXPIRED');
    this.#tickets.delete(id);
    const key = `${projectId}:${id}`;
    if (this.#retired.size >= 4096 && !this.#retired.has(key)) {
      // A bounded cancellation log must not discard an early cancellation.
      // Suppress all new admission for its lifetime if its identity cannot fit.
      this.#cancelBarrierUntil = this.now() + TTL; return;
    }
    this.#retired.set(key, this.now() + TTL);
  }
  close() { this.#closed = true; clearInterval(this.#timer); this.#tickets.clear(); this.#retired.clear(); this.#cancelBarrierUntil = 0; }
}
