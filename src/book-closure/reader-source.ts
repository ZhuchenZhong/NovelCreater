import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { array, hash, id, integer, keys, record, string } from '../core/validation.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { BOOK_REVIEW_EVIDENCE_LIMITS } from './evidence-source.js';
import type { BookReviewEvidenceMatch, BookReviewEvidenceRange, BookReviewEvidenceWindow } from './evidence-types.js';
import { openBookReadingSources } from './reading-source.js';
import type { BookReadingManifest } from './reading-types.js';
import type { BookReviewUnit } from './task-types.js';
import type { BookReaderEvidenceCursor, BookReaderEvidenceQuery, BookReaderEvidenceRead,
  BookReaderEvidenceSearch, BookReaderPrefix } from './reader-source-types.js';

const CODE = 'BOOK_READER_EVIDENCE_INVALID';
export const BOOK_READER_EVIDENCE_LIMITS = Object.freeze({ ...BOOK_REVIEW_EVIDENCE_LIMITS });
function need(value: unknown, code = CODE): asserts value {
  if (!value) throw new DomainError(code, 'Reader navigation requires exact source windows within the assigned published prefix.');
}
function exact(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  record(value, CODE, 'Reader navigation'); keys(value, required, optional, CODE, 'Reader navigation');
}
function within(value: unknown): boolean {
  const text = JSON.stringify(value);
  return Buffer.byteLength(text) <= BOOK_READER_EVIDENCE_LIMITS.payloadBytes
    && [...text].length <= BOOK_READER_EVIDENCE_LIMITS.payloadCodePoints;
}
function scope(db: DatabaseSync, projectId: string, taskId: string, basisHash: string,
  manifest: BookReadingManifest, unit: BookReviewUnit) {
  id(taskId, CODE, 'Task'); hash(basisHash, CODE, 'Basis');
  // The complete manifest still verifies the real published ancestry. Never
  // manufacture a shortened manifest whose hashes no longer name that book.
  const resolve = openBookReadingSources(db, projectId, manifest);
  exact(unit, ['id', 'ordinal', 'kind', 'hash', 'view', 'readerPrefix', 'prose', 'inventory']);
  need(unit.kind === 'prose' && unit.view === 'reader-sequential' && unit.inventory === null && unit.prose !== null, 'BOOK_READER_PREFIX');
  const original = manifest.units.find(item => item.id === unit.id);
  need(original && original.ordinal === unit.ordinal && hashNarrativeValue(original) === hashNarrativeValue(unit.prose), 'BOOK_READER_PREFIX');
  const last = original.ranges.at(-1)!;
  const prefix: BookReaderPrefix = { chapter: last.chapter, candidateId: last.candidateId, end: last.end };
  need(hashNarrativeValue(prefix) === hashNarrativeValue(unit.readerPrefix), 'BOOK_READER_PREFIX');
  const { hash: unitHash, ...body } = unit;
  need(unitHash === hashNarrativeValue(body), 'BOOK_READER_PREFIX');
  const visible = manifest.chapters.slice(0, prefix.chapter);
  const scopeHash = hashNarrativeValue({ version: 'book-reader-evidence-scope-v1', projectId, taskId, basisHash,
    manifestHash: manifest.hash, unitId: unit.id, unitHash, prefix, limits: BOOK_READER_EVIDENCE_LIMITS });
  const common = { kind: 'host-navigation' as const, taskId, basisHash, unitId: unit.id, unitHash, prefix };
  const endOf = (ordinal: number) => ordinal === prefix.chapter - 1 ? prefix.end : visible[ordinal]!.codePoints;
  return { resolve, visible, scopeHash, common, endOf };
}
type Scope = ReturnType<typeof scope>;
function window(bound: Scope, ordinal: number, points: string[], start: number, end: number): BookReviewEvidenceWindow {
  const source = bound.visible[ordinal]!;
  const identity = { basisHash: bound.common.basisHash, sourceId: source.candidateId, textHash: source.textHash, start, end };
  return { chapter: source.chapter, canonRevision: source.canonRevision,
    grant: { id: `reader-reread-${hashNarrativeValue({ scopeHash: bound.scopeHash, ...identity })}`,
      ...identity, kind: 'prose', text: points.slice(start, end).join('') } };
}

/** Caller holds the task's snapshot transaction and supplies its host-selected
 * unit. No receipt is created and no model-reading authority is granted. */
export function readBookReaderEvidence(db: DatabaseSync, projectId: string, taskId: string, basisHash: string,
  manifest: BookReadingManifest, unit: BookReviewUnit, ranges: BookReviewEvidenceRange[]): BookReaderEvidenceRead {
  const bound = scope(db, projectId, taskId, basisHash, manifest, unit);
  array(ranges, CODE, 'Reader evidence ranges'); need(ranges.length > 0 && ranges.length <= BOOK_READER_EVIDENCE_LIMITS.windows);
  const byId = new Map(bound.visible.map((source, ordinal) => [source.candidateId, ordinal]));
  for (const [index, range] of ranges.entries()) {
    exact(range, ['candidateId', 'textHash', 'start', 'end']);
    id(range.candidateId, CODE, 'Candidate'); hash(range.textHash, CODE, 'Text');
    integer(range.start, 0, CODE, 'Start'); integer(range.end, range.start + 1, CODE, 'End', range.start + BOOK_READER_EVIDENCE_LIMITS.windowCodePoints);
    const ordinal = byId.get(range.candidateId);
    // Unknown and future identities are equally outside this reader's scope.
    need(ordinal !== undefined && range.end <= bound.endOf(ordinal), 'BOOK_READER_PREFIX');
    need(bound.visible[ordinal]!.textHash === range.textHash, 'BOOK_READING_SOURCE_MISMATCH');
    need(!ranges.slice(0, index).some(prior => prior.candidateId === range.candidateId && prior.start < range.end && range.start < prior.end));
  }
  const windows: BookReviewEvidenceWindow[] = []; let cachedId = '', points: string[] = [];
  for (const range of ranges) {
    const ordinal = byId.get(range.candidateId)!;
    if (cachedId !== range.candidateId) {
      points = [...bound.resolve(range.candidateId).text].slice(0, bound.endOf(ordinal)); cachedId = range.candidateId;
    }
    windows.push(window(bound, ordinal, points, range.start, range.end));
  }
  const body = { version: 'book-reader-evidence-read-v1' as const, ...bound.common, windows };
  const result = { ...body, hash: hashNarrativeValue(body) };
  need(within(result), 'BOOK_READER_PAYLOAD_TOO_LARGE'); return result;
}

/** Literal prefix search is navigation, not proof of semantic coverage. The
 * last visible chapter is cut before matching and before expanding snippets. */
export function searchBookReaderEvidence(db: DatabaseSync, projectId: string, taskId: string, basisHash: string,
  manifest: BookReadingManifest, unit: BookReviewUnit, input: BookReaderEvidenceQuery): BookReaderEvidenceSearch {
  const bound = scope(db, projectId, taskId, basisHash, manifest, unit);
  exact(input, ['query'], ['cursor']); string(input.query, CODE, 'Literal query');
  need([...input.query].length <= BOOK_READER_EVIDENCE_LIMITS.queryCodePoints && !/[\uD800-\uDFFF]/u.test(input.query));
  const queryHash = hashNarrativeValue({ version: 'book-reader-evidence-query-v1', scopeHash: bound.scopeHash, query: input.query });
  if (input.cursor !== undefined) {
    exact(input.cursor, ['scopeHash', 'queryHash', 'sourceOrdinal', 'offset']);
    need(input.cursor.scopeHash === bound.scopeHash && input.cursor.queryHash === queryHash, 'BOOK_READER_CURSOR_CHANGED');
    integer(input.cursor.sourceOrdinal, 0, CODE, 'Source ordinal', bound.visible.length - 1);
    integer(input.cursor.offset, 0, CODE, 'Search offset', bound.endOf(input.cursor.sourceOrdinal));
  }
  const start: BookReaderEvidenceCursor = input.cursor ? { ...input.cursor }
    : { scopeHash: bound.scopeHash, queryHash, sourceOrdinal: 0, offset: 0 };
  const matches: BookReviewEvidenceMatch[] = [];
  let sourceOrdinal = start.sourceOrdinal, offset = start.offset, scannedSources = 0;
  let lastValidPage: BookReaderEvidenceSearch | null = null;
  const make = (next: BookReaderEvidenceCursor | null): BookReaderEvidenceSearch => {
    const body = { version: 'book-reader-evidence-search-v1' as const, ...bound.common,
      query: input.query, queryHash, start, matches: [...matches], next, scannedSources };
    return { ...body, hash: hashNarrativeValue(body) };
  };
  const nextCursor = (): BookReaderEvidenceCursor | null => sourceOrdinal < bound.visible.length
    ? { scopeHash: bound.scopeHash, queryHash, sourceOrdinal, offset } : null;
  const queryPoints = [...input.query].length;
  while (sourceOrdinal < bound.visible.length && scannedSources < BOOK_READER_EVIDENCE_LIMITS.scannedSources) {
    const source = bound.visible[sourceOrdinal]!;
    const points = [...bound.resolve(source.candidateId).text].slice(0, bound.endOf(sourceOrdinal)), text = points.join('');
    scannedSources++;
    let utf16Offset = points.slice(0, offset).join('').length;
    while (offset < points.length) {
      const found = text.indexOf(input.query, utf16Offset); if (found < 0) break;
      const matchStart = offset + [...text.slice(utf16Offset, found)].length, end = matchStart + queryPoints;
      matches.push({ range: { candidateId: source.candidateId, textHash: source.textHash, start: matchStart, end },
        chapter: source.chapter, quote: input.query,
        context: window(bound, sourceOrdinal, points, Math.max(0, matchStart - BOOK_READER_EVIDENCE_LIMITS.contextCodePoints),
          Math.min(points.length, end + BOOK_READER_EVIDENCE_LIMITS.contextCodePoints)) });
      const oldOffset = offset; offset = matchStart + 1;
      const page = make(nextCursor());
      if (!within(page)) { need(lastValidPage, 'BOOK_READER_PAYLOAD_TOO_LARGE'); return lastValidPage; }
      lastValidPage = page; need(offset > oldOffset); utf16Offset = found + points[matchStart]!.length;
      if (matches.length === BOOK_READER_EVIDENCE_LIMITS.matches) return page;
    }
    sourceOrdinal++; offset = 0;
  }
  const result = make(nextCursor()); if (within(result)) return result;
  need(lastValidPage, 'BOOK_READER_PAYLOAD_TOO_LARGE'); return lastValidPage;
}
