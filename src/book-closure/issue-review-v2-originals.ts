import { DomainError, array, hash, hashText, integer, keys, record, string, withinCodePointLimit } from '../core/validation.js';
import { hashNarrativeValue as valueHash } from '../narrative/planning.js';
import { compileBookReviewDocument, BOOK_REVIEW_DOCUMENT_LIMITS } from './review-document-pages.js';
import { validateBookIssueReviewOriginalGrant, validateBookIssueReviewOriginalIssue } from './issue-review-v1-domain.js';
import type { ClosureIssueVersion, ClosureSourceGrant } from './ledger-types.js';
import type { BookReviewEvidenceCursor, BookReviewEvidenceRange, BookReviewEvidenceRead, BookReviewEvidenceSearch, BookReviewEvidenceWindow } from './evidence-types.js';
import type { BookIssueOriginalBasis, BookIssueOriginalCommitment, BookIssueReviewIdentity, BookIssueReviewResultIdentity,
  BookIssueNavigationPage, CompiledBookIssueNavigation, CompiledBookIssueOriginals } from './issue-review-types.js';

const CODE = 'BOOK_ISSUE_REVIEW_INVALID';
export function issueV2Need(value: unknown, code = CODE): asserts value {
  if (!value) throw new DomainError(code, code === 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'
    ? 'The complete issue-review envelope cannot fit its unchanged capacity; no source text was omitted.'
    : 'Issue review must retain its complete originals, actual page coverage and exact source identities.');
}
export function issueV2Exact(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  record(value, CODE, 'Issue review'); keys(value, required, optional, CODE, 'Issue review');
}
export function issueV2Text(value: unknown, maximum: number, allowEmpty = false): asserts value is string {
  string(value, CODE, 'Issue-review text', allowEmpty); issueV2Need(withinCodePointLimit(value, maximum));
}
export function issueV2Id(value: unknown, wire = false): asserts value is string {
  issueV2Text(value, wire ? 200 : 256); if (wire) issueV2Need(!/[\u0000-\u001f\u007f]/u.test(value));
}
export function issueV2Hash(value: unknown): asserts value is string { hash(value, CODE, 'Issue-review hash'); }
export function issueV2Count(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): asserts value is number {
  integer(value, min, CODE, 'Issue-review count', max); issueV2Need(!Object.is(value, -0));
}
export function issueV2List(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): asserts value is unknown[] {
  array(value, CODE, 'Issue-review items'); issueV2Need(value.length >= min && value.length <= max);
}
/** Check before hashing, cloning or accessing discriminants. No source is normalized. */
export function issueV2Json(value: unknown, active = new Set<object>(), depth = 0): void {
  issueV2Need(depth <= 32);
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'string') { string(value, CODE, 'JSON string', true); return; }
  if (typeof value === 'number') { issueV2Need(Number.isFinite(value) && !Object.is(value, -0)); return; }
  issueV2Need(typeof value === 'object' && !active.has(value)); active.add(value);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  issueV2Need(Reflect.ownKeys(value).every(key => typeof key === 'string'));
  if (Array.isArray(value)) {
    issueV2Need(Object.getPrototypeOf(value) === Array.prototype && Object.keys(descriptors).length === value.length + 1);
    for (let index = 0; index < value.length; index++) {
      const item = descriptors[String(index)]; issueV2Need(item && item.enumerable && Object.hasOwn(item, 'value'));
      issueV2Json(item.value, active, depth + 1);
    }
  } else {
    record(value, CODE, 'JSON object');
    for (const item of Object.values(descriptors)) {
      issueV2Need(item.enumerable && Object.hasOwn(item, 'value')); issueV2Json(item.value, active, depth + 1);
    }
  }
  active.delete(value);
}
export function issueV2Bounded(value: unknown, points: number, bytes: number): void {
  issueV2Json(value); const json = JSON.stringify(value);
  issueV2Need(withinCodePointLimit(json, points) && Buffer.byteLength(json, 'utf8') <= bytes, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE');
}
export function issueV2Basis(value: unknown): asserts value is BookIssueOriginalBasis {
  issueV2Exact(value, ['projectId', 'taskId', 'runId', 'basisHash', 'inputLedgerHash']);
  for (const name of ['projectId', 'taskId', 'runId']) issueV2Id(value[name], true);
  issueV2Hash(value.basisHash); issueV2Hash(value.inputLedgerHash);
}
export function issueV2Result(value: unknown): asserts value is BookIssueReviewResultIdentity {
  issueV2Exact(value, ['scopeId', 'resultId', 'resultHash', 'requestId']);
  for (const name of ['scopeId', 'resultId', 'requestId']) issueV2Id(value[name], true);
  issueV2Hash(value.resultHash);
}
export function issueV2Cursor(value: unknown, basisHash: string, queryHash?: string): asserts value is BookReviewEvidenceCursor {
  issueV2Exact(value, ['basisHash', 'queryHash', 'sourceOrdinal', 'offset']); issueV2Hash(value.basisHash); issueV2Hash(value.queryHash);
  issueV2Need(value.basisHash === basisHash && (queryHash === undefined || value.queryHash === queryHash));
  issueV2Count(value.sourceOrdinal); issueV2Count(value.offset);
}
export function issueV2Range(value: unknown): asserts value is BookReviewEvidenceRange {
  issueV2Exact(value, ['candidateId', 'textHash', 'start', 'end']); issueV2Id(value.candidateId); issueV2Hash(value.textHash);
  issueV2Count(value.start); issueV2Count(value.end, value.start + 1, value.start + 8000);
}
export function issueV2Identity(issue: ClosureIssueVersion): BookIssueReviewIdentity {
  return { issueId: issue.issueId, version: issue.version, hash: issue.hash, origin: issue.origin, mandatory: issue.mandatory };
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)]));
  return value;
}
export function issueV2PageFits(value: unknown): boolean {
  const json = JSON.stringify(value);
  return withinCodePointLimit(json, BOOK_REVIEW_DOCUMENT_LIMITS.pageCodePoints) && Buffer.byteLength(json, 'utf8') <= BOOK_REVIEW_DOCUMENT_LIMITS.pageBytes;
}
const PLACEHOLDER = '0'.repeat(64);
type LocatedGrant = { grant: ClosureSourceGrant; chapter: number; canonRevision: number };
// Reserve the larger navigation envelope when splitting, so even an escaped or
// astral 8000-code-point read can be delivered without increasing any budget.
function splitGrant(item: LocatedGrant): LocatedGrant[] {
  const { grant: original, chapter, canonRevision } = item;
  const fits = (grant: ClosureSourceGrant) => issueV2PageFits({ page: { kind: 'navigation', index: Number.MAX_SAFE_INTEGER,
    navigationHash: PLACEHOLDER, grantsHash: PLACEHOLDER, locations: [{ grantId: grant.id, chapter, canonRevision }] }, grants: [grant] });
  if (fits(original)) return [structuredClone(item)];
  const points = [...original.text], result: LocatedGrant[] = [];
  let offset = 0;
  while (offset < points.length) {
    const piece = (length: number): ClosureSourceGrant => {
      const start = original.start + offset, end = start + length, text = points.slice(offset, offset + length).join('');
      const id = `issue-grant-${valueHash({ originalId: original.id, basisHash: original.basisHash, kind: original.kind,
        sourceId: original.sourceId, textHash: original.textHash, start, end, textHashOfWindow: hashText(text) })}`;
      return { ...original, id, start, end, text };
    };
    issueV2Need(fits(piece(0)), 'BOOK_REVIEW_PAYLOAD_TOO_LARGE');
    let low = 0, high = points.length - offset;
    while (low < high) { const middle = low + Math.ceil((high - low) / 2); if (fits(piece(middle))) low = middle; else high = middle - 1; }
    issueV2Need(low > 0, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); result.push({ grant: piece(low), chapter, canonRevision }); offset += low;
  }
  return result;
}
function pack<T>(items: LocatedGrant[], make: (items: LocatedGrant[], index: number, start: number) => T): T[] {
  const pages: T[] = []; let start = 0;
  do {
    let end = start;
    while (end < items.length && end - start < 64 && issueV2PageFits(make(items.slice(start, end + 1), pages.length, start))) end++;
    issueV2Need(end > start || items.length === 0, 'BOOK_REVIEW_PAYLOAD_TOO_LARGE');
    const page = make(items.slice(start, end), pages.length, start); issueV2Need(issueV2PageFits(page), 'BOOK_REVIEW_PAYLOAD_TOO_LARGE'); pages.push(page); start = end;
  } while (start < items.length);
  return pages;
}

/** Canonical issue JSON is explicitly a host document, never substituted for a
 * provider's retained raw output. Its entire text and every historical quote
 * are delivered; the commitment alone proves neither delivery nor understanding. */
export function compileBookIssueOriginals(basis: BookIssueOriginalBasis, issue: ClosureIssueVersion,
  grants: readonly ClosureSourceGrant[]): CompiledBookIssueOriginals {
  issueV2Json({ basis, issue, grants }); issueV2Basis(basis); validateBookIssueReviewOriginalIssue(issue); issueV2List(grants, 1, 32);
  const matches = (g: ClosureSourceGrant, e: ClosureIssueVersion['evidence'][number]) => g.kind === e.kind && g.sourceId === e.sourceId
    && g.textHash === e.textHash && g.start === e.start && g.end === e.end && g.text === e.quote;
  const ids = new Set<string>();
  for (const g of grants) { validateBookIssueReviewOriginalGrant(g, basis.basisHash); issueV2Need(!ids.has(g.id) && issue.evidence.some(e => matches(g, e))); ids.add(g.id); }
  issueV2Need(issue.evidence.every(e => grants.some(g => matches(g, e))));
  const identity = issueV2Identity(issue), document = compileBookReviewDocument({ projectId: basis.projectId, taskId: basis.taskId,
    runId: basis.runId, basisHash: basis.basisHash, kind: 'issue', sourceId: `issue-original-${valueHash(identity)}`, sourceHash: issue.hash }, JSON.stringify(canonical(issue)));
  const split = grants.flatMap(grant => splitGrant({ grant, chapter: 1, canonRevision: 1 }));
  const grantPages = pack(split, (batch, index, start) => ({ page: { kind: 'original-grants' as const, index: document.pages.length + index,
    start, end: start + batch.length, grantsHash: valueHash(batch.map(item => item.grant)) }, grants: batch.map(item => item.grant) }));
  const pages: CompiledBookIssueOriginals['pages'] = [
    ...document.pages.map(page => ({ page: { kind: 'issue-document' as const, index: page.index, manifest: document.manifest, page }, grants: [] })), ...grantPages];
  const body = { version: 'book-issue-review-originals-v1' as const, basis: structuredClone(basis), issue: identity, document: document.manifest,
    grantCount: split.length, grantsHash: valueHash(split.map(item => item.grant)), grantPageCount: grantPages.length, pageCount: pages.length };
  return { commitment: { ...body, hash: valueHash(body) }, pages };
}
export function verifyBookIssueOriginals(basis: BookIssueOriginalBasis, issue: ClosureIssueVersion, grants: readonly ClosureSourceGrant[],
  commitment: BookIssueOriginalCommitment, pages: CompiledBookIssueOriginals['pages']): void {
  issueV2Json({ commitment, pages }); const expected = compileBookIssueOriginals(basis, issue, grants);
  issueV2Need(valueHash(commitment) === valueHash(expected.commitment) && valueHash(pages) === valueHash(expected.pages));
}
function windowShape(value: unknown, basis: BookIssueOriginalBasis): asserts value is BookReviewEvidenceWindow {
  issueV2Exact(value, ['chapter', 'canonRevision', 'grant']); issueV2Count(value.chapter, 1); issueV2Count(value.canonRevision, 1);
  validateBookIssueReviewOriginalGrant(value.grant, basis.basisHash, true); issueV2Need(value.grant.kind === 'prose');
}
function navigationWindows(basis: BookIssueOriginalBasis, kind: 'read' | 'search', result: BookReviewEvidenceRead | BookReviewEvidenceSearch): LocatedGrant[] {
  issueV2Need(result.taskId === basis.taskId && result.basisHash === basis.basisHash); issueV2Hash(result.manifestHash); issueV2Hash(result.hash);
  const windows: LocatedGrant[] = [];
  if (kind === 'read') {
    issueV2Exact(result, ['version', 'taskId', 'basisHash', 'manifestHash', 'windows', 'hash']); issueV2Need(result.version === 'book-review-evidence-read-v1');
    issueV2List(result.windows, 1, 1); for (const item of result.windows) { windowShape(item, basis); windows.push(item); }
  } else {
    issueV2Exact(result, ['version', 'taskId', 'basisHash', 'manifestHash', 'query', 'queryHash', 'start', 'matches', 'next', 'scannedSources', 'hash']);
    issueV2Need(result.version === 'book-review-evidence-search-v1'); issueV2Text(result.query, 256); issueV2Hash(result.queryHash);
    issueV2Cursor(result.start, basis.basisHash, result.queryHash); if (result.next !== null) issueV2Cursor(result.next, basis.basisHash, result.queryHash);
    issueV2Count(result.scannedSources, 0, 32); issueV2List(result.matches, 0, 8); const seen = new Set<string>();
    for (const item of result.matches) {
      issueV2Exact(item, ['range', 'chapter', 'quote', 'context']); issueV2Range(item.range); issueV2Count(item.chapter, 1); issueV2Text(item.quote, 256); windowShape(item.context, basis);
      const g = item.context.grant;
      issueV2Need(item.quote === result.query && item.chapter === item.context.chapter && item.range.candidateId === g.sourceId && item.range.textHash === g.textHash
        && item.range.start >= g.start && item.range.end <= g.end && item.range.end - item.range.start === [...item.quote].length
        && [...g.text].slice(item.range.start - g.start, item.range.end - g.start).join('') === item.quote);
      const key = valueHash(item.range); issueV2Need(!seen.has(key)); seen.add(key); windows.push(item.context);
    }
  }
  const { hash: _hash, ...body } = result; issueV2Need(valueHash(body) === result.hash); return windows;
}
/** Local navigation may contain more than one deliverable page. It is resolved
 * once against the frozen original, then each bounded page needs its own real
 * request/adoption. Compiling it is not a model receipt or an absence proof. */
export function compileBookIssueNavigation(basis: BookIssueOriginalBasis, command: BookIssueReviewResultIdentity, kind: 'search' | 'read',
  results: readonly (BookReviewEvidenceRead | BookReviewEvidenceSearch)[]): CompiledBookIssueNavigation {
  issueV2Json({ basis, command, kind, results }); issueV2Basis(basis); issueV2Result(command); issueV2Need(kind === 'search' || kind === 'read');
  issueV2List(results, 1, kind === 'search' ? 1 : 8);
  const originalWindows = results.flatMap(result => navigationWindows(basis, kind, result));
  const seen = new Map<string, LocatedGrant>(), windows: LocatedGrant[] = [];
  for (const window of originalWindows) {
    const previous = seen.get(window.grant.id);
    // Search contexts may repeat verbatim; conflicting reuse of a grant ID is invalid.
    if (previous) issueV2Need(valueHash(previous) === valueHash(window));
    else { seen.set(window.grant.id, window); windows.push(window); }
  }
  const split = windows.flatMap(splitGrant);
  const pageAt = (batch: LocatedGrant[], index: number, navigationHash: string) => ({ page: { kind: 'navigation' as const, index, navigationHash,
    grantsHash: valueHash(batch.map(item => item.grant)), locations: batch.map(item => ({ grantId: item.grant.id, chapter: item.chapter, canonRevision: item.canonRevision })) },
    grants: batch.map(item => item.grant) });
  const pages = pack(split, (batch, index) => pageAt(batch, index, PLACEHOLDER));
  const search = kind === 'search' ? results[0] as BookReviewEvidenceSearch : null;
  const body = { version: 'book-issue-navigation-v1' as const, basis: structuredClone(basis), command: structuredClone(command), kind,
    resultHash: valueHash(results), pageCount: pages.length, query: search?.query ?? null, next: structuredClone(search?.next ?? null) };
  const commitment = { ...body, hash: valueHash(body) };
  return { commitment, pages: pages.map(item => ({ page: { ...item.page, navigationHash: commitment.hash } as BookIssueNavigationPage, grants: item.grants })) };
}
