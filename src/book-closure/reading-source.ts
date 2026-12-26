import type { DatabaseSync } from 'node:sqlite';
import { DomainError, hashText } from '../core/domain.js';
import type { Candidate, Project } from '../core/types.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { BookReadingPlan, makeBookReadingManifest, validateBookReadingManifest } from './reading-manifest.js';
import type { BookReadingChapter, BookReadingLimits, BookReadingManifest, BookReadingResolver } from './reading-types.js';

interface PublishedIdentity { chapter: number; candidateId: string; canonRevision: number; textHash: string }
function check(value: unknown): asserts value {
  if (!value) throw new DomainError('BOOK_READING_SOURCE_MISMATCH', 'The manuscript does not match this exact published ancestry.');
}
function requireTransaction(db: DatabaseSync): void {
  if (!db.isTransaction) throw new DomainError('BOOK_READING_TRANSACTION_REQUIRED', 'Book source reads require one caller-owned snapshot transaction.');
}

/** Read small metadata while walking the branch, never all chapter bodies into one result array. */
function ancestry(db: DatabaseSync, projectId: string, revision: number): PublishedIdentity[] {
  check(Number.isSafeInteger(revision) && revision > 0);
  const rows = db.prepare(`SELECT v.candidate_id,v.chapter,v.canon_revision,v.published,
    c.id,json_extract(c.payload,'$.id') AS payload_id,json_extract(c.payload,'$.projectId') AS project_id,
    json_extract(c.payload,'$.chapter') AS payload_chapter,json_extract(c.payload,'$.baseCanonRevision') AS parent_revision,
    json_extract(c.payload,'$.textHash') AS text_hash
    FROM chapter_versions v LEFT JOIN candidates c ON c.id=v.candidate_id AND c.project_id=v.project_id
    WHERE v.project_id=? AND v.canon_revision<=?`).all(projectId, revision);
  const byRevision = new Map<number, typeof rows>();
  for (const row of rows) {
    const key = Number(row.canon_revision), group = byRevision.get(key) ?? [];
    group.push(row); byRevision.set(key, group);
  }
  const result: PublishedIdentity[] = [], ids = new Set<string>();
  while (revision !== 0) {
    const group = byRevision.get(revision); check(group?.length === 1);
    const row = group[0]!; check(row.published === 1);
    check(row.project_id === projectId && row.id === row.candidate_id && row.payload_id === row.id && row.chapter === row.payload_chapter
      && typeof row.parent_revision === 'number' && Number.isSafeInteger(row.parent_revision) && row.parent_revision >= 0 && row.parent_revision < revision);
    const candidateId = String(row.id); check(!ids.has(candidateId)); ids.add(candidateId);
    result.push({ chapter: Number(row.chapter), candidateId, canonRevision: revision, textHash: String(row.text_hash) });
    revision = row.parent_revision;
  }
  result.reverse(); check(result.every((item, index) => item.chapter === index + 1)); return result;
}
function source(db: DatabaseSync, projectId: string, identity: PublishedIdentity): BookReadingChapter {
  const row = db.prepare('SELECT payload FROM candidates WHERE project_id=? AND id=?').get(projectId, identity.candidateId); check(row);
  const candidate = JSON.parse(String(row.payload)) as Candidate;
  check(candidate.projectId === projectId && candidate.id === identity.candidateId && candidate.chapter === identity.chapter
    && candidate.textHash === identity.textHash && hashText(candidate.text) === candidate.textHash);
  return { ...identity, projectId, text: candidate.text };
}
function* sources(db: DatabaseSync, projectId: string, identities: PublishedIdentity[]): Generator<BookReadingChapter> {
  for (const identity of identities) yield source(db, projectId, identity);
}
function sameIdentities(manifest: BookReadingManifest, identities: PublishedIdentity[]): void {
  check(identities.length === manifest.chapterCount && identities.every((item, index) => {
    const claimed = manifest.chapters[index]; return claimed && item.chapter === claimed.chapter && item.candidateId === claimed.candidateId
      && item.canonRevision === claimed.canonRevision && item.textHash === claimed.textHash;
  }));
}

/** One snapshot-scoped resolver for exact published candidates. Callers must not
 * retain it past their transaction. It loads only the requested chapter body. */
export function openBookReadingSources(db: DatabaseSync, projectId: string, manifest: BookReadingManifest): BookReadingResolver {
  requireTransaction(db); validateBookReadingManifest(manifest); check(projectId === manifest.projectId);
  const identities = ancestry(db, projectId, manifest.canonRevision); sameIdentities(manifest, identities);
  const byId = new Map(identities.map(item => [item.candidateId, item]));
  return candidateId => {
    requireTransaction(db);
    const identity = byId.get(candidateId); check(identity);
    const value = source(db, projectId, identity), frozen = manifest.chapters[identity.chapter - 1]!;
    const points = [...value.text];
    check(points.length === frozen.codePoints && points.reduce((n, point) => n + Number(/\p{Script=Han}/u.test(point)), 0) === frozen.hanCharacters);
    return value;
  };
}

/** Caller holds one read transaction, including the Project read. Empty projects are not books to certify. */
export function captureBookReadingManifest(db: DatabaseSync, project: Project, limits?: BookReadingLimits): BookReadingManifest {
  requireTransaction(db);
  if (project.acceptedChapterCount === 0) throw new DomainError('BOOK_READING_EMPTY', 'There is no published manuscript to review yet.');
  const identities = ancestry(db, project.id, project.canonRevision);
  check(identities.length === project.acceptedChapterCount);
  const accepted = db.prepare('SELECT chapter,candidate_id,canon_revision FROM accepted WHERE project_id=? ORDER BY chapter').all(project.id);
  check(accepted.length === identities.length && accepted.every((row, index) => row.chapter === identities[index]!.chapter
    && row.candidate_id === identities[index]!.candidateId && row.canon_revision === identities[index]!.canonRevision));
  return makeBookReadingManifest(project.id, project.canonRevision, sources(db, project.id, identities), limits);
}

/** Exact old published versions stay readable after a later edit; private revision branches never qualify. */
export function readBookReadingUnit(db: DatabaseSync, projectId: string, manifest: BookReadingManifest, unitId: string) {
  requireTransaction(db);
  const plan = new BookReadingPlan(manifest); check(projectId === manifest.projectId);
  const identities = ancestry(db, projectId, manifest.canonRevision); sameIdentities(manifest, identities);
  const byId = new Map(identities.map(item => [item.candidateId, item]));
  return plan.read(unitId, id => { const identity = byId.get(id); check(identity); return source(db, projectId, identity); });
}

/** Full revalidation, required before adopting any future whole-book verdict. Reading one unit is insufficient. */
export function verifyBookReadingManifest(db: DatabaseSync, project: Project, manifest: BookReadingManifest, current = false): void {
  requireTransaction(db);
  validateBookReadingManifest(manifest); check(project.id === manifest.projectId);
  if (current && (project.canonRevision !== manifest.canonRevision || project.acceptedChapterCount !== manifest.chapterCount)) {
    throw new DomainError('BOOK_READING_BASIS_CHANGED', 'The current published manuscript has changed since this review began.');
  }
  const identities = ancestry(db, project.id, manifest.canonRevision); sameIdentities(manifest, identities);
  const rebuilt = current ? captureBookReadingManifest(db, project, manifest.limits)
    : makeBookReadingManifest(project.id, manifest.canonRevision, sources(db, project.id, identities), manifest.limits);
  check(hashNarrativeValue(rebuilt) === hashNarrativeValue(manifest));
}
