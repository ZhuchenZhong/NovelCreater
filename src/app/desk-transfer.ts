import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { DomainError, hashText } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import { validSelectionText } from '../core/selection.js';

const format = 'novelcreater-personal-v1';
export const personalFileLimit = 32 * 1024 * 1024;
type Address = { chapter: number; source: string };
type Copy = Address & { body: string; modified: number };
type Note = Address & { start: number; end: number; quote: string; note: string; created: number; draftHash: string | null };
export type PersonalPreview = { drafts: number; marks: number; existing: number; conflicts: number; missing: number; approval: string };
type Publication = (id: string) => { chapter: number; text: string };

function requireCopy(ok: unknown, code = 'DESK_FORMAT'): asserts ok {
  if (!ok) throw new DomainError(code, 'Cannot read personal archive.');
}
function shape(input: unknown, fields: string): asserts input is Record<string, unknown> {
  const keys = fields.split(' ');
  requireCopy(input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).length === keys.length && keys.every(k => Object.hasOwn(input, k)));
}
const integer = (value: unknown, min = 0): value is number => Number.isSafeInteger(value) && Number(value) >= min;
function address(input: Record<string, unknown>): Address {
  requireCopy(integer(input.chapter, 1) && validSelectionText(input.source, 200));
  return { chapter: input.chapter, source: input.source };
}
function noteKey(item: Note) {
  return hashText(JSON.stringify([item.source, item.chapter, item.draftHash, item.start, item.end, item.quote, item.note, item.created]));
}

// Only author-chosen material is transferable. Never serialise a whole
// database row, connection, job route, deleted copy or model preference.
const entries = 'chapter,source,start,end,quote,note,created,draftHash';
export function exportPersonal(db: DatabaseSync, project: string, generation: number) {
  const drafts = [], marks = [];
  let size = 0;
  const measure = (entry: unknown) => {
    size += Buffer.byteLength(JSON.stringify(entry)) + 1;
    requireCopy(size < personalFileLimit, 'DESK_TOO_LARGE');
    return entry;
  };
  for (const row of db.prepare('SELECT chapter,source,body,modified FROM drafts WHERE project=? AND generation=? AND body IS NOT NULL ORDER BY chapter,modified').iterate(project, generation))
    drafts.push(measure(row));
  for (const row of db.prepare('SELECT ' + entries + ' FROM marks WHERE project=? AND generation=? ORDER BY chapter,start,created').iterate(project, generation))
    marks.push(measure(row));
  const file = { format, projectId: project, drafts, marks };
  requireCopy(Buffer.byteLength(JSON.stringify(file)) <= personalFileLimit && drafts.length <= 10000, 'DESK_TOO_LARGE');
  return file;
}

export function importPersonal(db: DatabaseSync, store: NovelStoreApi, project: string, generation: number, file: unknown, approval: unknown, published: Publication): PersonalPreview {
  shape(file, 'format projectId drafts marks');
  requireCopy(file.format === format && Array.isArray(file.drafts) && Array.isArray(file.marks));
  requireCopy(file.projectId === project, 'DESK_WRONG_BOOK');
  requireCopy(file.drafts.length <= 10000 && file.marks.length <= 2000, 'DESK_TOO_LARGE');
  requireCopy(approval === null || typeof approval === 'string');
  const drafts: Copy[] = [], marks: Note[] = [];
  const stored = db.prepare('SELECT version,body FROM drafts WHERE project=? AND generation=? AND source=?');
  const seen = new Set<string>(), originals = new Map<string, { chapter: number; text: string } | null>();
  let existing = 0, conflicts = 0, missing = 0;
  const editions = (item: Address) => {
    if (!originals.has(item.source)) {
      // Keep only a small window of published text when moving a long book.
      if (originals.size >= 8) originals.clear();
      try {
        const { chapter, text } = published(item.source);
        originals.set(item.source, { chapter, text });
      } catch (error) {
        if (!(error instanceof DomainError) || !['CHAPTER_NOT_FOUND', 'CANDIDATE_NOT_FOUND'].includes(error.code)) throw error;
        originals.set(item.source, null);
      }
    }
    const edition = originals.get(item.source);
    if (!edition || edition.chapter !== item.chapter) { missing++; return null; }
    return edition;
  };
  const versions: number[] = [];
  for (const data of file.drafts) {
    shape(data, 'chapter source body modified');
    const item = address(data);
    requireCopy(!seen.has(item.source) && validSelectionText(data.body, 100000, true) && integer(data.modified) && data.modified <= 8.64e15);
    seen.add(item.source);
    if (!editions(item)) continue;
    const current = stored.get(project, generation, item.source);
    if (current?.body != null) {
      if (current.body === data.body) existing++; else conflicts++;
      continue;
    }
    versions.push(Number(current?.version ?? 0));
    drafts.push({ ...item, body: data.body, modified: data.modified });
  }
  const local = db.prepare('SELECT ' + entries + ' FROM marks WHERE project=? AND generation=?').all(project, generation);
  const keys = new Set(local.map(row => noteKey(row as unknown as Note)));
  for (const data of file.marks) {
    shape(data, 'chapter source start end quote note created draftHash');
    const item = address(data);
    const { start, end, quote, note, created, draftHash } = data;
    requireCopy(integer(start) && integer(end, start + 1) && validSelectionText(quote, 3000) && [...quote].length === end - start
      && integer(created) && created <= 8.64e15 && validSelectionText(note, 1000, true)
      && (draftHash === null || (typeof draftHash === 'string' && /^[0-9a-f]{64}$/u.test(draftHash))));
    const edition = editions(item);
    if (!edition) continue;
    // A changed draft may no longer exist. Keep its original quote and hash.
    // SourceReader verifies both again before it highlights anything.
    if (!draftHash) requireCopy([...edition.text].slice(start, end).join('') === quote);
    const mark = { ...item, start, end, quote, note, created, draftHash }, key = noteKey(mark);
    if (keys.has(key)) { existing++; continue; }
    keys.add(key); marks.push(mark);
  }
  requireCopy(local.length + marks.length <= 2000, 'DESK_MARK_LIMIT');
  const plan = { drafts: drafts.length, marks: marks.length, existing, conflicts, missing,
    approval: hashText(JSON.stringify([project, generation, drafts, versions, marks, existing, conflicts, missing])) };
  if (approval === null) return plan;
  requireCopy(approval === plan.approval && store.getRestorationState(project).generation === generation
    && !store.getProjectArchiveState(project).archived, 'DESK_PREVIEW_CHANGED');
  const insert = db.prepare('INSERT INTO drafts VALUES(?,?,?,?,1,?,?) ON CONFLICT(project,generation,source) DO UPDATE SET body=excluded.body,modified=excluded.modified,version=version+1 WHERE drafts.body IS NULL');
  for (const item of drafts)
    requireCopy(insert.run(project, generation, item.chapter, item.source, item.body, item.modified).changes === 1, 'DESK_PREVIEW_CHANGED');
  const add = db.prepare('INSERT INTO marks VALUES(?,?,?,?,?,?,?,?,?,?,?)');
  for (const item of marks)
    add.run(randomUUID(), project, generation, item.chapter, item.source, item.start, item.end, item.quote, item.note, item.created, item.draftHash);
  return plan;
}
