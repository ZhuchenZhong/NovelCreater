import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { array, hash, id, integer, keys, record, string } from '../core/validation.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { openBookReadingSources } from './reading-source.js';
import type { BookReadingManifest } from './reading-types.js';
import type { BookReviewEvidenceRange, BookReviewEvidenceRead, BookReviewEvidenceWindow,
  BookReviewEvidenceQuery, BookReviewEvidenceSearch, BookReviewEvidenceCursor, BookReviewEvidenceMatch } from './evidence-types.js';

const CODE = 'BOOK_REVIEW_EVIDENCE_INVALID';
export const BOOK_REVIEW_EVIDENCE_LIMITS = Object.freeze({ windows: 8, windowCodePoints: 8000,
  payloadCodePoints: 16000, payloadBytes: 64000, queryCodePoints: 256, contextCodePoints: 300,
  matches: 8, scannedSources: 32 });
function need(value: unknown, code = CODE): asserts value {
  if (!value) throw new DomainError(code, 'Evidence must refer to bounded exact windows of this frozen published manuscript.');
}
function exact(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  record(value, CODE, 'Evidence input'); keys(value, required, optional, CODE, 'Evidence input');
}
function within(value: unknown): boolean {
  const text = JSON.stringify(value);
  return Buffer.byteLength(text) <= BOOK_REVIEW_EVIDENCE_LIMITS.payloadBytes && [...text].length <= BOOK_REVIEW_EVIDENCE_LIMITS.payloadCodePoints;
}
function window(basisHash: string, candidateId: string, textHash: string, chapter: number, canonRevision: number,
  points: string[], start: number, end: number): BookReviewEvidenceWindow {
  const identity = { basisHash, sourceId: candidateId, textHash, start, end };
  return { chapter, canonRevision, grant: { id: `reread-${hashNarrativeValue(identity)}`, ...identity, kind: 'prose', text: points.slice(start, end).join('') } };
}
function common(taskId: string, basisHash: string): void { id(taskId, CODE, 'Task'); hash(basisHash, CODE, 'Basis'); }

export function readBookReviewEvidence(db: DatabaseSync, projectId: string, taskId: string, basisHash: string,
  manifest: BookReadingManifest, ranges: BookReviewEvidenceRange[]): BookReviewEvidenceRead {
  common(taskId, basisHash); array(ranges, CODE, 'Evidence ranges');
  need(ranges.length > 0 && ranges.length <= BOOK_REVIEW_EVIDENCE_LIMITS.windows);
  const identities = new Map(manifest.chapters.map(source => [source.candidateId, source]));
  for (const [index, range] of ranges.entries()) {
    exact(range, ['candidateId', 'textHash', 'start', 'end']); id(range.candidateId, CODE, 'Candidate'); hash(range.textHash, CODE, 'Text');
    integer(range.start, 0, CODE, 'Start'); integer(range.end, range.start + 1, CODE, 'End', range.start + BOOK_REVIEW_EVIDENCE_LIMITS.windowCodePoints);
    const source = identities.get(range.candidateId);
    need(source && source.textHash === range.textHash && range.end <= source.codePoints, 'BOOK_READING_SOURCE_MISMATCH');
    need(!ranges.slice(0, index).some(prior => prior.candidateId === range.candidateId && prior.start < range.end && range.start < prior.end));
  }
  const resolve = openBookReadingSources(db, projectId, manifest), windows: BookReviewEvidenceWindow[] = [];
  // The last-source cache is bounded by one chapter, even for widely separated evidence.
  let cachedId = '', points: string[] = [];
  for (const range of ranges) {
    const source = identities.get(range.candidateId)!;
    if (cachedId !== range.candidateId) { points = [...resolve(range.candidateId).text]; cachedId = range.candidateId; }
    windows.push(window(basisHash, source.candidateId, source.textHash, source.chapter, source.canonRevision, points, range.start, range.end));
  }
  const body = { version: 'book-review-evidence-read-v1' as const, taskId, basisHash, manifestHash: manifest.hash, windows };
  const result = { ...body, hash: hashNarrativeValue(body) }; need(within(result), 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); return result;
}

export function searchBookReviewEvidence(db: DatabaseSync, projectId: string, taskId: string, basisHash: string,
  manifest: BookReadingManifest, input: BookReviewEvidenceQuery): BookReviewEvidenceSearch {
  common(taskId, basisHash); exact(input, ['query'], ['cursor']); string(input.query, CODE, 'Literal query');
  need([...input.query].length <= BOOK_REVIEW_EVIDENCE_LIMITS.queryCodePoints);
  const queryHash = hashNarrativeValue({ version: 'book-review-evidence-query-v1', projectId, taskId, basisHash, manifestHash: manifest.hash, query: input.query,
    limits: BOOK_REVIEW_EVIDENCE_LIMITS });
  if (input.cursor !== undefined) {
    exact(input.cursor, ['basisHash', 'queryHash', 'sourceOrdinal', 'offset']);
    need(input.cursor.basisHash === basisHash && input.cursor.queryHash === queryHash);
    integer(input.cursor.sourceOrdinal, 0, CODE, 'Source ordinal', manifest.chapters.length - 1);
    integer(input.cursor.offset, 0, CODE, 'Search offset', manifest.chapters[input.cursor.sourceOrdinal]!.codePoints);
  }
  const start: BookReviewEvidenceCursor = input.cursor ? { ...input.cursor } : { basisHash, queryHash, sourceOrdinal: 0, offset: 0 };
  const resolve = openBookReadingSources(db, projectId, manifest), matches: BookReviewEvidenceMatch[] = [];
  const queryPoints = [...input.query].length; let sourceOrdinal = start.sourceOrdinal, offset = start.offset, scannedSources = 0;
  let lastValidPage: BookReviewEvidenceSearch | null = null;
  const make = (next: BookReviewEvidenceCursor | null): BookReviewEvidenceSearch => {
    const body = { version: 'book-review-evidence-search-v1' as const, taskId, basisHash, manifestHash: manifest.hash, query: input.query, queryHash, start, matches: [...matches], next, scannedSources };
    return { ...body, hash: hashNarrativeValue(body) };
  };
  const nextCursor = () => sourceOrdinal < manifest.chapters.length ? { basisHash, queryHash, sourceOrdinal, offset } : null;
  while (sourceOrdinal < manifest.chapters.length && scannedSources < BOOK_REVIEW_EVIDENCE_LIMITS.scannedSources) {
    const identity = manifest.chapters[sourceOrdinal]!, text = resolve(identity.candidateId).text, points = [...text]; scannedSources++;
    let utf16Offset = points.slice(0, offset).join('').length;
    while (offset < points.length) {
      const found = text.indexOf(input.query, utf16Offset);
      if (found < 0) break;
      // Advance by one Unicode point, retaining overlapping literal matches.
      const matchStart = offset + [...text.slice(utf16Offset, found)].length, end = matchStart + queryPoints;
      const match: BookReviewEvidenceMatch = { range: { candidateId: identity.candidateId, textHash: identity.textHash, start: matchStart, end },
        chapter: identity.chapter, quote: input.query, context: window(basisHash, identity.candidateId, identity.textHash, identity.chapter, identity.canonRevision,
          points, Math.max(0, matchStart - BOOK_REVIEW_EVIDENCE_LIMITS.contextCodePoints), Math.min(points.length, end + BOOK_REVIEW_EVIDENCE_LIMITS.contextCodePoints)) };
      matches.push(match);
      const oldOffset = offset; offset = matchStart + 1;
      const page = make(nextCursor());
      // Changing the next cursor also changes serialized size. Return the
      // complete last measured page, including its cursor, rather than a new
      // cursor at this later match. The next call safely re-scans the gap.
      if (!within(page)) { need(lastValidPage, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); return lastValidPage; }
      lastValidPage = page;
      need(offset > oldOffset); utf16Offset = found + points[matchStart]!.length;
      if (matches.length === BOOK_REVIEW_EVIDENCE_LIMITS.matches) return page;
    }
    sourceOrdinal++; offset = 0;
  }
  const result = make(nextCursor()); if (within(result)) return result;
  need(lastValidPage, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); return lastValidPage;
}
