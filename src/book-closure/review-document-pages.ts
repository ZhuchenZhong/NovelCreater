import { array, DomainError, hash, hashText, id, integer, keys, record, string, withinCodePointLimit } from '../core/validation.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import type { BookReviewDocumentCatalog, BookReviewDocumentManifest, BookReviewDocumentOriginal,
  BookReviewDocumentPage, BookReviewDocumentSource, CompiledBookReviewDocument } from './review-document-types.js';

export const BOOK_REVIEW_DOCUMENT_LIMITS = Object.freeze({ pageCodePoints: 12000, pageBytes: 32000, textCodePoints: 8000 });
const INVALID = 'BOOK_REVIEW_DOCUMENT_INVALID';
const LIMIT = 'BOOK_REVIEW_DOCUMENT_INPUT_LIMIT';
const SOURCE_FIELDS = ['projectId', 'taskId', 'runId', 'basisHash', 'kind', 'sourceId', 'sourceHash'];
const MANIFEST_FIELDS = ['version', 'documentId', 'source', 'textHash', 'totalCodePoints', 'totalBytes', 'pageCount', 'pagesHash'];
const PAGE_FIELDS = ['version', 'documentId', 'source', 'index', 'start', 'end', 'text', 'hash'];
const KINDS: readonly string[] = ['leaf-assessment', 'source-assessment', 'issue', 'concern', 'material-application-document', 'book-structure-document'];
const HASH_PLACEHOLDER = '0'.repeat(64);

function need(value: unknown, code = INVALID): asserts value {
  if (!value) throw new DomainError(code, code === LIMIT
    ? 'The complete document page envelope cannot fit its fixed budget; no original text was omitted.'
    : 'Review documents must exactly match the host-owned originals and their complete ordered catalog.');
}

/** Reject hidden fields and accessors before reading any supplied field. JSON
 * serialization must not erase or execute part of an untrusted record. */
function exact(value: unknown, fields: string[]): asserts value is Record<string, unknown> {
  record(value, INVALID, 'Review document');
  const descriptors = Object.getOwnPropertyDescriptors(value);
  need(Reflect.ownKeys(value).every(key => typeof key === 'string'));
  for (const descriptor of Object.values(descriptors)) need(descriptor.enumerable && Object.hasOwn(descriptor, 'value'));
  keys(value, fields, [], INVALID, 'Review document');
}

function list(value: unknown): asserts value is unknown[] {
  array(value, INVALID, 'Review document items');
  need(Object.getPrototypeOf(value) === Array.prototype);
  const descriptors = Object.getOwnPropertyDescriptors(value);
  need(Reflect.ownKeys(value).length === value.length + 1);
  for (let index = 0; index < value.length; index++) {
    const descriptor = descriptors[String(index)];
    need(descriptor && descriptor.enumerable && Object.hasOwn(descriptor, 'value'));
  }
}

function count(value: unknown, minimum = 0): asserts value is number {
  integer(value, minimum, INVALID, 'Review document count/offset');
  need(!Object.is(value, -0));
}

function sourceShape(value: unknown): asserts value is BookReviewDocumentSource {
  exact(value, SOURCE_FIELDS);
  for (const key of ['projectId', 'taskId', 'runId', 'sourceId']) id(value[key], INVALID, key);
  hash(value.basisHash, INVALID, 'Basis hash'); hash(value.sourceHash, INVALID, 'Source hash');
  need(typeof value.kind === 'string' && KINDS.includes(value.kind));
}

function copySource(source: BookReviewDocumentSource): BookReviewDocumentSource {
  return { projectId: source.projectId, taskId: source.taskId, runId: source.runId, basisHash: source.basisHash,
    kind: source.kind, sourceId: source.sourceId, sourceHash: source.sourceHash };
}

function sameSource(a: BookReviewDocumentSource, b: BookReviewDocumentSource): boolean {
  return a.projectId === b.projectId && a.taskId === b.taskId && a.runId === b.runId && a.basisHash === b.basisHash
    && a.kind === b.kind && a.sourceId === b.sourceId && a.sourceHash === b.sourceHash;
}

function documentId(source: BookReviewDocumentSource, textHash: string, totalCodePoints: number, totalBytes: number): string {
  return hashNarrativeValue({ version: 'book-review-document-identity-v1', source, textHash, totalCodePoints, totalBytes });
}

function manifestShape(value: unknown): asserts value is BookReviewDocumentManifest {
  exact(value, MANIFEST_FIELDS); need(value.version === 'book-review-document-v1'); sourceShape(value.source);
  for (const key of ['documentId', 'textHash', 'pagesHash']) hash(value[key], INVALID, key);
  count(value.totalCodePoints); count(value.totalBytes); count(value.pageCount, 1);
  need(value.documentId === documentId(value.source, value.textHash as string, value.totalCodePoints, value.totalBytes));
}

function fits(page: BookReviewDocumentPage): boolean {
  const serialized = JSON.stringify(page);
  return withinCodePointLimit(serialized, BOOK_REVIEW_DOCUMENT_LIMITS.pageCodePoints)
    && Buffer.byteLength(serialized, 'utf8') <= BOOK_REVIEW_DOCUMENT_LIMITS.pageBytes;
}

function pageShape(value: unknown): asserts value is BookReviewDocumentPage {
  exact(value, PAGE_FIELDS); need(value.version === 'book-review-document-page-v1'); sourceShape(value.source);
  hash(value.documentId, INVALID, 'Document ID'); hash(value.hash, INVALID, 'Page hash');
  count(value.index); count(value.start); count(value.end);
  string(value.text, INVALID, 'Original page text', true);
  const length = [...value.text].length;
  need(value.end >= value.start && value.end - value.start === length && length <= BOOK_REVIEW_DOCUMENT_LIMITS.textCodePoints);
  need(fits(value as unknown as BookReviewDocumentPage), LIMIT);
}

function sameManifest(a: BookReviewDocumentManifest, b: BookReviewDocumentManifest): boolean {
  return a.version === b.version && a.documentId === b.documentId && sameSource(a.source, b.source)
    && a.textHash === b.textHash && a.totalCodePoints === b.totalCodePoints && a.totalBytes === b.totalBytes
    && a.pageCount === b.pageCount && a.pagesHash === b.pagesHash;
}

function samePage(a: BookReviewDocumentPage, b: BookReviewDocumentPage): boolean {
  return a.version === b.version && a.documentId === b.documentId && sameSource(a.source, b.source)
    && a.index === b.index && a.start === b.start && a.end === b.end && a.text === b.text && a.hash === b.hash;
}

/** Structure only: a self-consistent manifest is not an authoritative original,
 * a complete page set, or a model delivery/reading receipt. */
export function validateBookReviewDocumentManifestStructure(value: unknown): asserts value is BookReviewDocumentManifest {
  manifestShape(value);
  if (value.totalCodePoints === 0) need(value.totalBytes === 0 && value.pageCount === 1 && value.textHash === hashText(''));
  else need(value.totalBytes >= value.totalCodePoints && value.totalBytes <= value.totalCodePoints * 4
    && value.pageCount <= value.totalCodePoints
    && value.pageCount >= Math.ceil(value.totalCodePoints / BOOK_REVIEW_DOCUMENT_LIMITS.textCodePoints));
}

/** Validate one supplied page's structure and local relationship to a manifest.
 * For a multi-page document this cannot establish membership in pagesHash or
 * authentic text. The host must recompile from the exact retained original. */
export function validateBookReviewDocumentPageStructure(manifest: unknown, page: unknown): asserts page is BookReviewDocumentPage {
  validateBookReviewDocumentManifestStructure(manifest); pageShape(page);
  need(page.documentId === manifest.documentId && sameSource(page.source, manifest.source)
    && page.index < manifest.pageCount && page.end <= manifest.totalCodePoints);
  need(page.index === 0 ? page.start === 0 : page.start > 0);
  need(page.index === manifest.pageCount - 1 ? page.end === manifest.totalCodePoints : page.end < manifest.totalCodePoints);
  need(manifest.totalCodePoints === 0 || page.end > page.start);
  const { hash: _hash, ...body } = page; need(page.hash === hashNarrativeValue(body));
  if (manifest.pageCount === 1) need(manifest.textHash === hashText(page.text)
    && manifest.totalBytes === Buffer.byteLength(page.text, 'utf8') && manifest.pagesHash === hashNarrativeValue([page.hash]));
}

/** Pure compilation of the exact string supplied by the host. In particular,
 * JSON is neither parsed nor normalized. Every page is the longest prefix that
 * fits all three limits, including escaped JSON, provenance and its own hash. */
export function compileBookReviewDocument(source: BookReviewDocumentSource, text: string): CompiledBookReviewDocument {
  sourceShape(source); string(text, INVALID, 'Original document text', true);
  const fixed = copySource(source), points = [...text], totalCodePoints = points.length, totalBytes = Buffer.byteLength(text, 'utf8');
  count(totalCodePoints); count(totalBytes);
  const textHash = hashText(text), identity = documentId(fixed, textHash, totalCodePoints, totalBytes);
  const pages: BookReviewDocumentPage[] = [];
  let start = 0;
  do {
    const pageAt = (length: number): BookReviewDocumentPage => ({ version: 'book-review-document-page-v1', documentId: identity,
      source: copySource(fixed), index: pages.length, start, end: start + length,
      text: points.slice(start, start + length).join(''), hash: HASH_PLACEHOLDER });
    // The fixed envelope must fit even when there is no text. Empty originals
    // have one empty page; nonempty originals must make strictly positive progress.
    need(fits(pageAt(0)), LIMIT);
    let low = 0, high = Math.min(BOOK_REVIEW_DOCUMENT_LIMITS.textCodePoints, totalCodePoints - start);
    while (low < high) {
      const middle = low + Math.ceil((high - low) / 2);
      if (fits(pageAt(middle))) low = middle; else high = middle - 1;
    }
    need(low > 0 || totalCodePoints === 0, LIMIT);
    const { hash: _hash, ...body } = pageAt(low);
    const page: BookReviewDocumentPage = { ...body, hash: hashNarrativeValue(body) };
    need(fits(page), LIMIT); pages.push(page); start = page.end;
  } while (start < totalCodePoints);
  count(pages.length, 1);
  const manifest: BookReviewDocumentManifest = { version: 'book-review-document-v1', documentId: identity, source: fixed,
    textHash, totalCodePoints, totalBytes, pageCount: pages.length, pagesHash: hashNarrativeValue(pages.map(page => page.hash)) };
  return { manifest, pages };
}

/** Recompile from host authority, not from candidate hashes or reconstructed
 * candidate text. A completely re-signed replacement is still rejected. */
export function verifyBookReviewDocumentPages(source: BookReviewDocumentSource, text: string, manifest: unknown, pages: unknown): void {
  const expected = compileBookReviewDocument(source, text);
  manifestShape(manifest); list(pages);
  need(sameManifest(manifest, expected.manifest) && pages.length === expected.pages.length);
  for (const [index, page] of pages.entries()) {
    pageShape(page); need(samePage(page, expected.pages[index]!));
  }
}

/** Commit only to a definite ordered manifest array. The caller must establish
 * completeness from its host-owned source universe before using the catalog.
 * An empty catalog is valid only when verification also has no originals. */
export function compileBookReviewDocumentCatalog(manifests: readonly BookReviewDocumentManifest[]): BookReviewDocumentCatalog {
  list(manifests);
  let first: BookReviewDocumentSource | undefined;
  const identities = new Set<string>(), manifestHashes: string[] = [];
  for (const manifest of manifests) {
    manifestShape(manifest); const source = manifest.source;
    first ??= source;
    need(source.projectId === first.projectId && source.taskId === first.taskId && source.runId === first.runId && source.basisHash === first.basisHash);
    // A changed source hash must not allow a second version of the same source
    // identity into one immutable catalog.
    const identity = JSON.stringify([source.kind, source.sourceId]);
    need(!identities.has(identity)); identities.add(identity); manifestHashes.push(hashNarrativeValue(manifest));
  }
  const version = 'book-review-document-catalog-v1' as const, count = manifests.length;
  return { version, count, hash: hashNarrativeValue({ version, count, manifestHashes }) };
}

/** The authority is the complete, already ordered original set, never the
 * supplied manifest array. This commitment proves no model delivery/adoption. */
export function verifyBookReviewDocumentCatalog(documents: readonly BookReviewDocumentOriginal[], manifests: unknown, catalog: unknown): void {
  list(documents); list(manifests); exact(catalog, ['version', 'count', 'hash']);
  need(catalog.version === 'book-review-document-catalog-v1'); count(catalog.count); hash(catalog.hash, INVALID, 'Catalog hash');
  const expected = documents.map(document => {
    exact(document, ['source', 'text']); sourceShape(document.source); string(document.text, INVALID, 'Original document text', true);
    return compileBookReviewDocument(document.source, document.text).manifest;
  });
  const commitment = compileBookReviewDocumentCatalog(expected);
  need(manifests.length === expected.length && catalog.count === commitment.count && catalog.hash === commitment.hash);
  for (const [index, manifest] of manifests.entries()) {
    manifestShape(manifest); need(sameManifest(manifest, expected[index]!));
  }
}
