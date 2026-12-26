import { DomainError, hashText } from '../core/domain.js';
import { array, hash, id, integer, keys, record } from '../core/validation.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import type { BookReadingChapter, BookReadingDelivery, BookReadingIdentity, BookReadingLimits,
  BookReadingManifest, BookReadingPayload, BookReadingResolver, BookReadingUnit } from './reading-types.js';

const CODE = 'INVALID_BOOK_READING_MANIFEST';
const ZERO_HASH = '0'.repeat(64);
export const DEFAULT_BOOK_READING_LIMITS: Readonly<BookReadingLimits> = Object.freeze({
  maxTextCodePoints: 12_000, maxPayloadCodePoints: 16_000, maxPayloadBytes: 64_000, maxRanges: 8,
});
function check(value: unknown, message: string, code = CODE): asserts value {
  if (!value) throw new DomainError(code, message);
}
function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  record(value, CODE, 'Reading record'); keys(value, fields, [], CODE, 'Reading record');
}
function limitsCheck(value: BookReadingLimits): void {
  exact(value, ['maxTextCodePoints', 'maxPayloadCodePoints', 'maxPayloadBytes', 'maxRanges']);
  integer(value.maxTextCodePoints, 1, CODE, 'Text limit', 64_000);
  integer(value.maxPayloadCodePoints, 512, CODE, 'Serialized code point limit', 128_000);
  integer(value.maxPayloadBytes, 512, CODE, 'Serialized byte limit', 512_000);
  integer(value.maxRanges, 1, CODE, 'Source range limit', 32);
}
function measure(value: unknown) {
  const encoded = JSON.stringify(value);
  return { payloadCodePoints: [...encoded].length, payloadBytes: Buffer.byteLength(encoded) };
}
function within(value: ReturnType<typeof measure>, limits: BookReadingLimits): boolean {
  return value.payloadCodePoints <= limits.maxPayloadCodePoints && value.payloadBytes <= limits.maxPayloadBytes;
}
function payload(projectId: string, canonRevision: number, manifestHash: string, unitId: string,
  ranges: BookReadingPayload['ranges']): BookReadingPayload {
  return { version: 'book-reading-unit-v1', projectId, canonRevision, manifestHash, unitId, ranges };
}
function identityHash(chapters: BookReadingIdentity[]): string {
  return hashNarrativeValue(chapters.map(({ codePoints: _c, hanCharacters: _h, ...item }) => item));
}
function unitHash(projectId: string, canonRevision: number, unit: Omit<BookReadingUnit, 'hash'>): string {
  return hashNarrativeValue({ projectId, canonRevision, unit });
}
function manifestHash(manifest: Omit<BookReadingManifest, 'hash'>): string { return hashNarrativeValue(manifest); }
function chapterCheck(chapter: BookReadingChapter, projectId: string): void {
  exact(chapter, ['projectId', 'chapter', 'candidateId', 'canonRevision', 'textHash', 'text']);
  check(chapter.projectId === projectId, 'A chapter belongs to a different novel.');
  id(chapter.candidateId, CODE, 'Candidate ID'); integer(chapter.chapter, 1, CODE, 'Chapter');
  integer(chapter.canonRevision, 1, CODE, 'Chapter revision'); hash(chapter.textHash, CODE, 'Text hash');
  check(typeof chapter.text === 'string' && chapter.text.length > 0 && hashText(chapter.text) === chapter.textHash,
    'The exact chapter text is missing or corrupt.', 'BOOK_READING_SOURCE_MISMATCH');
}

/** Consume one chapter at a time. The result contains ranges and hashes, never copied book text. */
export function makeBookReadingManifest(projectId: string, canonRevision: number, sources: Iterable<BookReadingChapter>,
  limits: BookReadingLimits = { ...DEFAULT_BOOK_READING_LIMITS }): BookReadingManifest {
  id(projectId, CODE, 'Project'); integer(canonRevision, 1, CODE, 'Published revision'); limitsCheck(limits);
  const chapters: BookReadingIdentity[] = [], units: BookReadingUnit[] = [], ids = new Set<string>();
  let pending: BookReadingPayload['ranges'] = [], pendingPoints = 0;
  const nextId = () => `prose-${units.length + 1}`;
  const flush = () => {
    if (!pending.length) return;
    const body = payload(projectId, canonRevision, ZERO_HASH, nextId(), pending);
    const description: Omit<BookReadingUnit, 'hash'> = { id: nextId(), ordinal: units.length,
      ranges: pending.map(({ text: _text, ...range }) => range), codePoints: pendingPoints, ...measure(body) };
    check(within(description, limits), 'A reading unit exceeds its serialized budget.');
    units.push({ ...description, hash: unitHash(projectId, canonRevision, description) }); pending = []; pendingPoints = 0;
  };
  for (const chapter of sources) {
    chapterCheck(chapter, projectId);
    check(chapter.chapter === chapters.length + 1 && !ids.has(chapter.candidateId)
      && chapter.canonRevision > (chapters.at(-1)?.canonRevision ?? 0) && chapter.canonRevision <= canonRevision,
    'The manuscript must be one ordered, continuous published ancestry.');
    ids.add(chapter.candidateId);
    const points = [...chapter.text];
    chapters.push({ chapter: chapter.chapter, candidateId: chapter.candidateId, textHash: chapter.textHash,
      canonRevision: chapter.canonRevision, codePoints: points.length,
      hanCharacters: points.reduce((count, point) => count + Number(/\p{Script=Han}/u.test(point)), 0) });
    let start = 0;
    while (start < points.length) {
      if (pending.length === limits.maxRanges || pendingPoints === limits.maxTextCodePoints) flush();
      const available = Math.min(points.length - start, limits.maxTextCodePoints - pendingPoints);
      const segment = (size: number): BookReadingPayload['ranges'][number] => {
        const text = points.slice(start, start + size).join('');
        return { chapter: chapter.chapter, candidateId: chapter.candidateId, canonRevision: chapter.canonRevision,
          textHash: chapter.textHash, start, end: start + size, rangeHash: hashText(text), text };
      };
      let low = 0, high = available;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        const size = measure(payload(projectId, canonRevision, ZERO_HASH, nextId(), [...pending, segment(mid)]));
        if (within(size, limits)) low = mid; else high = mid - 1;
      }
      if (low === 0) {
        check(pending.length > 0, 'The budget cannot fit even one source character.', 'BOOK_READING_BUDGET_TOO_SMALL');
        flush(); continue;
      }
      // Prefer a nearby paragraph boundary, without turning a paragraph into an unbounded unit.
      if (start + low < points.length) {
        for (let end = start + low - 1; end >= start + Math.ceil(low * 0.75); end--) {
          if (points[end] === '\n') { low = end - start + 1; break; }
        }
      }
      pending.push(segment(low)); pendingPoints += low; start += low;
      if (start < points.length) flush();
    }
  }
  flush();
  check(chapters.length > 0 && chapters.at(-1)!.canonRevision === canonRevision,
    'A nonempty complete manuscript ancestry is required.', 'BOOK_READING_EMPTY');
  const description: Omit<BookReadingManifest, 'hash'> = { version: 'book-reading-manifest-v1', projectId, canonRevision,
    chapterCount: chapters.length, codePoints: chapters.reduce((n, item) => n + item.codePoints, 0),
    hanCharacters: chapters.reduce((n, item) => n + item.hanCharacters, 0), identityHash: identityHash(chapters),
    limits: { ...limits }, chapters, units };
  const result = { ...description, hash: manifestHash(description) }; validateBookReadingManifest(result); return result;
}

/** Structural coverage proof. Source authenticity is separately checked by the store and exact text loader. */
export function validateBookReadingManifest(value: BookReadingManifest): void {
  exact(value, ['version', 'projectId', 'canonRevision', 'chapterCount', 'codePoints', 'hanCharacters', 'identityHash', 'limits', 'chapters', 'units', 'hash']);
  check(value.version === 'book-reading-manifest-v1', 'Unsupported reading recipe.');
  id(value.projectId, CODE, 'Project'); integer(value.canonRevision, 1, CODE, 'Published revision');
  integer(value.chapterCount, 1, CODE, 'Chapter count'); integer(value.codePoints, 1, CODE, 'Book code points');
  integer(value.hanCharacters, 0, CODE, 'Book Han characters'); hash(value.identityHash, CODE, 'Identity hash'); hash(value.hash, CODE, 'Manifest hash');
  limitsCheck(value.limits); array(value.chapters, CODE, 'Chapter identities'); array(value.units, CODE, 'Reading units');
  check(value.chapterCount === value.chapters.length && value.units.length > 0, 'The complete book scope is required.');
  let totalPoints = 0, totalHan = 0, lastRevision = 0;
  const ids = new Set<string>();
  for (const [index, chapter] of value.chapters.entries()) {
    exact(chapter, ['chapter', 'candidateId', 'canonRevision', 'textHash', 'codePoints', 'hanCharacters']);
    integer(chapter.chapter, 1, CODE, 'Chapter'); id(chapter.candidateId, CODE, 'Candidate ID'); hash(chapter.textHash, CODE, 'Text hash');
    integer(chapter.canonRevision, 1, CODE, 'Chapter revision'); integer(chapter.codePoints, 1, CODE, 'Chapter code points');
    integer(chapter.hanCharacters, 0, CODE, 'Han characters', chapter.codePoints);
    check(chapter.chapter === index + 1 && !ids.has(chapter.candidateId) && chapter.canonRevision > lastRevision,
      'Duplicate, unordered or missing chapter identity.');
    ids.add(chapter.candidateId); lastRevision = chapter.canonRevision; totalPoints += chapter.codePoints; totalHan += chapter.hanCharacters;
  }
  check(totalPoints === value.codePoints && totalHan === value.hanCharacters && lastRevision === value.canonRevision
    && identityHash(value.chapters) === value.identityHash, 'Book totals or ancestry identities do not match.');
  let chapterIndex = 0, nextPoint = 0;
  for (const [index, unit] of value.units.entries()) {
    exact(unit, ['id', 'ordinal', 'ranges', 'codePoints', 'payloadCodePoints', 'payloadBytes', 'hash']);
    check(unit.id === `prose-${index + 1}` && unit.ordinal === index, 'A reading unit is missing, duplicated or reordered.');
    array(unit.ranges, CODE, 'Ranges'); hash(unit.hash, CODE, 'Unit hash');
    integer(unit.codePoints, 1, CODE, 'Unit code points', value.limits.maxTextCodePoints);
    integer(unit.payloadCodePoints, 1, CODE, 'Payload code points', value.limits.maxPayloadCodePoints);
    integer(unit.payloadBytes, unit.payloadCodePoints, CODE, 'Payload bytes', value.limits.maxPayloadBytes);
    check(unit.ranges.length > 0 && unit.ranges.length <= value.limits.maxRanges, 'A unit has an invalid source count.');
    let unitPoints = 0;
    for (const range of unit.ranges) {
      exact(range, ['chapter', 'candidateId', 'canonRevision', 'textHash', 'start', 'end', 'rangeHash']);
      hash(range.rangeHash, CODE, 'Range hash'); integer(range.start, 0, CODE, 'Range start'); integer(range.end, range.start + 1, CODE, 'Range end');
      const chapter = value.chapters[chapterIndex];
      check(chapter && range.chapter === chapter.chapter && range.candidateId === chapter.candidateId && range.canonRevision === chapter.canonRevision
        && range.textHash === chapter.textHash && range.start === nextPoint && range.end <= chapter.codePoints,
      'Reading coverage has a gap, overlap or foreign source.');
      unitPoints += range.end - range.start; nextPoint = range.end;
      if (nextPoint === chapter.codePoints) { chapterIndex++; nextPoint = 0; }
    }
    check(unitPoints === unit.codePoints, 'Reading unit totals do not match its ranges.');
    const { hash: _hash, ...description } = unit;
    check(unitHash(value.projectId, value.canonRevision, description) === unit.hash, 'Reading unit hash mismatch.');
  }
  check(chapterIndex === value.chapterCount && nextPoint === 0, 'The reading plan does not cover the end of the book.');
  const { hash: _hash, ...description } = value;
  check(manifestHash(description) === value.hash, 'Reading manifest hash mismatch.');
}

/** Validate once for a session; each call retains only the current unit and its chapter sources. */
export class BookReadingPlan {
  readonly #manifest: BookReadingManifest;
  readonly #units: Map<string, BookReadingUnit>;
  constructor(manifest: BookReadingManifest) {
    validateBookReadingManifest(manifest); this.#manifest = structuredClone(manifest);
    this.#units = new Map(this.#manifest.units.map(unit => [unit.id, unit]));
  }
  read(unitId: string, resolve: BookReadingResolver): BookReadingDelivery {
    const unit = this.#units.get(unitId); check(unit, 'The reading unit is outside this manifest.', 'BOOK_READING_UNIT_NOT_FOUND');
    const ranges: BookReadingPayload['ranges'] = [], sourceCache = new Map<string, string[]>();
    for (const range of unit.ranges) {
      let points = sourceCache.get(range.candidateId);
      if (!points) {
        const chapter = resolve(range.candidateId); chapterCheck(chapter, this.#manifest.projectId);
        check(chapter.candidateId === range.candidateId && chapter.chapter === range.chapter && chapter.canonRevision === range.canonRevision
          && chapter.textHash === range.textHash, 'The source is not this exact chapter version.', 'BOOK_READING_SOURCE_MISMATCH');
        points = [...chapter.text]; const expected = this.#manifest.chapters[range.chapter - 1]!;
        check(points.length === expected.codePoints && points.reduce((n, point) => n + Number(/\p{Script=Han}/u.test(point)), 0) === expected.hanCharacters,
          'Source lengths do not match the frozen chapter.', 'BOOK_READING_SOURCE_MISMATCH');
        sourceCache.set(range.candidateId, points);
      }
      const text = points.slice(range.start, range.end).join('');
      check(hashText(text) === range.rangeHash, 'The source window hash does not match.', 'BOOK_READING_SOURCE_MISMATCH');
      ranges.push({ ...range, text });
    }
    const body = payload(this.#manifest.projectId, this.#manifest.canonRevision, this.#manifest.hash, unit.id, ranges), size = measure(body);
    check(size.payloadCodePoints === unit.payloadCodePoints && size.payloadBytes === unit.payloadBytes && within(size, this.#manifest.limits),
      'The actual source payload does not match the planned budget.', 'BOOK_READING_SOURCE_MISMATCH');
    return { payload: body, payloadHash: hashNarrativeValue(body), ...size };
  }
}
