import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { DomainError, hashText } from '../core/domain.js';
import { assertSelection, type SelectionEdit } from '../core/selection.js';
import { validateModelBudget, type ModelBudget } from '../core/model-usage.js';
import { exportPersonal, importPersonal } from './desk-transfer.js';
import { AUTHOR_DESK_FORMAT } from './local-data.js';
import type { NovelStoreApi } from '../core/store-api.js';

const fail = (code = 'INVALID_INPUT'): never => { throw new DomainError(code, 'Cannot apply this manuscript operation.'); };
function check(ok: unknown, code?: string): asserts ok { if (!ok) fail(code); }
function text(value: unknown, limit: number, empty = false): asserts value is string {
  check(typeof value === 'string' && value.length <= limit && (empty || value.trim()) && !/[\u0000\ud800-\udfff]/u.test(value));
}
function number(value: unknown, min = 0): asserts value is number {
  check(Number.isSafeInteger(value) && Number(value) >= min);
}
function exact(body: unknown, names: string): asserts body is Record<string, unknown> {
  const keys = names.split(' ');
  check(body && typeof body === 'object' && !Array.isArray(body) && keys.length === Object.keys(body).length
    && keys.every(key => Object.hasOwn(body, key)));
}

export interface WritingPreferences {
  connectionId: string; planningId: string; reviewId: string;
  pauseAfterChapter: boolean; pauseAfterDesign: boolean; targetChapters: number; budget: ModelBudget;
}

function preferences(value: unknown): WritingPreferences {
  exact(value, 'connectionId planningId reviewId pauseAfterChapter pauseAfterDesign targetChapters budget');
  for (const key of ['connectionId', 'planningId', 'reviewId']) text(value[key], 200);
  number(value.targetChapters, 1);
  check(value.targetChapters <= 10_000 && typeof value.pauseAfterChapter === 'boolean' && typeof value.pauseAfterDesign === 'boolean');
  validateModelBudget(value.budget);
  return value as unknown as WritingPreferences;
}

type Work = { projectId: string; generation: number };
function shelf(store: NovelStoreApi, projectId: string, generation?: unknown): Work {
  store.getProject(projectId);
  const state = store.getRestorationState(projectId);
  if (generation !== undefined) {
    number(generation);
    check(state.generation === generation, 'DESK_CHANGED');
    check(!store.getProjectArchiveState(projectId).archived, 'PROJECT_ARCHIVED');
  }
  return { projectId, generation: state.generation };
}

/** Personal working copies belong to this library. They never enter the
 * official manuscript, a model call, or an exported book on autosave. */
export class AuthorDesk {
  readonly #db: DatabaseSync;
  constructor(file = ':memory:') {
    const db = this.#db = new DatabaseSync(file, { timeout: 5000 });
    try {
      const id = db.prepare('PRAGMA application_id').get()!.application_id;
      const version = db.prepare('PRAGMA user_version').get()!.user_version;
      if (id === AUTHOR_DESK_FORMAT.applicationId && version === AUTHOR_DESK_FORMAT.version) return;
      if (id === AUTHOR_DESK_FORMAT.applicationId && version === 1) {
        db.exec('BEGIN IMMEDIATE; ALTER TABLE marks ADD COLUMN draftHash TEXT; PRAGMA user_version=2; COMMIT');
        return;
      }
      check(id === 0 && version === 0 && !db.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get(), 'INVALID_DATA_PATH');
      db.exec([
        'BEGIN',
        'CREATE TABLE drafts (project TEXT, generation INTEGER, chapter INTEGER NOT NULL, source TEXT, version INTEGER NOT NULL, body TEXT, modified INTEGER NOT NULL, PRIMARY KEY(project,generation,source)) STRICT',
        'CREATE TABLE marks (id TEXT PRIMARY KEY, project TEXT NOT NULL, generation INTEGER NOT NULL, chapter INTEGER NOT NULL, source TEXT NOT NULL, start INTEGER NOT NULL, end INTEGER NOT NULL, quote TEXT NOT NULL, note TEXT NOT NULL, created INTEGER NOT NULL, draftHash TEXT) STRICT',
        'CREATE INDEX marks_shelf ON marks(project,generation,chapter,start)',
        'CREATE TABLE writing_profiles (project TEXT, generation INTEGER, settings TEXT NOT NULL, PRIMARY KEY(project,generation)) STRICT',
        'CREATE TABLE writing_routes (project TEXT, generation INTEGER, job TEXT, settings TEXT NOT NULL, PRIMARY KEY(project,generation,job)) STRICT',
        `PRAGMA application_id=${AUTHOR_DESK_FORMAT.applicationId}`, `PRAGMA user_version=${AUTHOR_DESK_FORMAT.version}`, 'COMMIT',
      ].join(';'));
    } catch (error) { db.close(); throw error; }
  }
  close() { if (this.#db.isOpen) this.#db.close(); }

  // An immutable route belongs to the specific job. Only the next run
  // inherits the last form values. Credentials never enter either table.
  remember(store: NovelStoreApi, projectId: string, job: string, settings: WritingPreferences) {
    const { generation } = shelf(store, projectId);
    const payload = JSON.stringify(preferences(settings));
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      this.#db.prepare('INSERT INTO writing_routes VALUES(?,?,?,?)').run(projectId, generation, job, payload);
      this.#db.prepare('INSERT INTO writing_profiles VALUES(?,?,?) ON CONFLICT(project,generation) DO UPDATE SET settings=excluded.settings').run(projectId, generation, payload);
      this.#db.exec('COMMIT');
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }

  writing(store: NovelStoreApi, projectId: string, job?: string): WritingPreferences | undefined {
    const { generation } = shelf(store, projectId);
    const row = job === undefined
      ? this.#db.prepare('SELECT settings FROM writing_profiles WHERE project=? AND generation=?').get(projectId, generation)
      : this.#db.prepare('SELECT settings FROM writing_routes WHERE project=? AND generation=? AND job=?').get(projectId, generation, job);
    if (!row) return undefined;
    return preferences(JSON.parse(String(row.settings)));
  }

  collections(store: NovelStoreApi, projectId: string) {
    const { generation } = shelf(store, projectId);
    const copies = this.#db.prepare(`SELECT generation,sum(drafts) AS drafts,sum(marks) AS marks,max(stamp) AS modified FROM (
      SELECT generation,count(*) drafts,0 marks,max(modified) stamp FROM drafts WHERE project=? AND body IS NOT NULL GROUP BY generation
      UNION ALL SELECT generation,0,count(*),max(created) FROM marks WHERE project=? GROUP BY generation
    ) WHERE generation<=? GROUP BY generation ORDER BY generation DESC`).all(projectId, projectId, generation);
    return { generation, copies };
  }
  download(store: NovelStoreApi, projectId: string, input: unknown) {
    exact(input, 'generation');
    const { generation } = shelf(store, projectId);
    number(input.generation);
    check(input.generation <= generation, 'DESK_CHANGED');
    return exportPersonal(this.#db, projectId, input.generation);
  }
  import(store: NovelStoreApi, projectId: string, input: unknown) {
    exact(input, 'generation file approval');
    const { generation } = shelf(store, projectId, input.generation);
    this.#db.exec('BEGIN IMMEDIATE');
    try {
      const summary = importPersonal(this.#db, store, projectId, generation, input.file, input.approval,
        id => publishedSource(store, projectId, id).chapter);
      this.#db.exec('COMMIT');
      return summary;
    } catch (error) { this.#db.exec('ROLLBACK'); throw error; }
  }

  index(store: NovelStoreApi, projectId: string) {
    const { generation } = shelf(store, projectId);
    const drafts = this.#db.prepare('SELECT chapter,source,version,modified,length(body) AS characters FROM drafts WHERE project=? AND generation=? AND body IS NOT NULL ORDER BY modified DESC').all(projectId, generation);
    const marks = this.#db.prepare('SELECT id,chapter,source,start,end,quote,note,created,draftHash FROM marks WHERE project=? AND generation=? ORDER BY chapter,start,created').all(projectId, generation);
    return { generation, drafts, marks };
  }
  draft(store: NovelStoreApi, projectId: string, source: string) {
    const { generation } = shelf(store, projectId);
    text(source, 200);
    const row = this.#db.prepare('SELECT chapter,version,body,modified FROM drafts WHERE project=? AND generation=? AND source=?').get(projectId, generation, source);
    return { generation, source, version: 0, body: null, ...row };
  }
  save(store: NovelStoreApi, projectId: string, input: unknown) {
    exact(input, 'generation source chapter version body');
    const { generation } = shelf(store, projectId, input.generation);
    const { source, chapter, version, body } = input;
    text(source, 200); number(chapter, 1); number(version);
    if (body !== null) {
      text(body, 100000, true);
      check(store.getAcceptedChapter(projectId, chapter).candidateId === source, 'DESK_CHANGED');
    }
    // Tombstones keep a stale tab from recreating a discarded working copy.
    const now = Date.now();
    const saved = version === 0 && body !== null
      ? this.#db.prepare('INSERT INTO drafts VALUES(?,?,?,?,1,?,?) ON CONFLICT DO NOTHING').run(projectId, generation, chapter, source, body, now)
      : this.#db.prepare('UPDATE drafts SET version=version+1,body=?,modified=? WHERE project=? AND generation=? AND source=? AND chapter=? AND version=?')
        .run(body, now, projectId, generation, source, chapter, version);
    check(saved.changes === 1, 'DESK_CONFLICT');
    return { version: version + 1, modified: now };
  }
  selection(store: NovelStoreApi, projectId: string, input: unknown): SelectionEdit {
    exact(input, 'generation chapter source start end quote mode instruction bodyHash');
    const { source, chapter, start, end, quote, bodyHash, instruction, mode } = input;
    shelf(store, projectId, input.generation);
    text(source, 200); number(chapter, 1); number(start); number(end, start + 1);
    text(quote, 3000); text(instruction, 1200, true); text(bodyHash, 64);
    const original = store.getAcceptedChapter(projectId, chapter);
    check(source === original.candidateId, 'DESK_CHANGED');
    const saved = this.draft(store, projectId, source);
    const manuscript = saved.body ?? original.text;
    check(typeof manuscript === 'string' && hashText(manuscript) === bodyHash, 'DESK_CONFLICT');
    const chars = [...manuscript];
    check(chars.slice(start, end).join('') === quote, 'DESK_CHANGED');
    const selection = { chapter, source, start, end, quote, bodyHash, instruction, mode: mode as SelectionEdit['mode'],
      before: chars.slice(Math.max(0, start - 400), start).join(''), after: chars.slice(end, end + 400).join('') };
    assertSelection(selection);
    return selection;
  }
  mark(store: NovelStoreApi, projectId: string, input: unknown) {
    const fromDraft = !!input && typeof input === 'object' && Object.hasOwn(input, 'draftHash');
    exact(input, 'generation chapter source start end quote note' + (fromDraft ? ' draftHash' : ''));
    const { generation } = shelf(store, projectId, input.generation);
    const { source, chapter, start, end, quote, note } = input;
    text(source, 200); number(chapter, 1); number(start); number(end, start + 1); text(quote, 3000); text(note, 1000, true);
    const original = store.getAcceptedChapter(projectId, chapter);
    check(source === original.candidateId, 'DESK_CHANGED');
    let body = original.text;
    if (fromDraft) {
      const copy = this.draft(store, projectId, source);
      check(typeof copy.body === 'string' && input.draftHash === hashText(copy.body), 'DESK_CONFLICT');
      body = copy.body;
    }
    check([...body].slice(start, end).join('') === quote && [...quote].length === end - start, 'DESK_CHANGED');
    const count = this.#db.prepare('SELECT count(*) n FROM marks WHERE project=? AND generation=?').get(projectId, generation);
    check(Number(count?.n) < 2000, 'DESK_MARK_LIMIT');
    const id = randomUUID();
    this.#db.prepare('INSERT INTO marks VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(id, projectId, generation, chapter, source, start, end, quote, note.trim(), Date.now(), fromDraft ? hashText(body) : null);
    return { id };
  }
  removeMark(store: NovelStoreApi, projectId: string, input: unknown) {
    exact(input, 'generation id');
    const { generation } = shelf(store, projectId, input.generation);
    text(input.id, 200);
    const result = this.#db.prepare('DELETE FROM marks WHERE project=? AND generation=? AND id=?').run(projectId, generation, input.id);
    return { deleted: result.changes === 1 };
  }
}

// Restrict lookups to actual published revisions, including removed chapter
// slots. A draft or a discarded candidate cannot become a citation by ID.
export function publishedSource(store: NovelStoreApi, projectId: string, id: string) {
  text(id, 200);
  const current = store.getAcceptedRevision(projectId, id);
  if (current) return { chapter: current, current: true };
  const candidate = store.getCandidate(projectId, id);
  const old = store.listChapterVersions(projectId, candidate.chapter).find(item => item.candidateId === id);
  check(old, 'CHAPTER_NOT_FOUND');
  return { chapter: old, current: false };
}

/** Only published text. Bound each page by both characters and hits, so
 * a common character or a rare name cannot monopolize the app process. */
export function findPassages(store: NovelStoreApi, projectId: string, input: unknown) {
  exact(input, 'generation query chapter offset');
  const { query, generation } = input;
  text(query, 200); number(input.chapter, 1); number(input.offset); number(generation);
  check(store.getRestorationState(projectId).generation === generation, 'DESK_CHANGED');
  const last = store.getProject(projectId).acceptedChapterCount;
  let chapter = input.chapter, offset = input.offset, scanned = 0;
  const matches = [];
  const width = [...query].length;
  for (; chapter <= last && scanned < 600_000 && chapter - input.chapter < 128; chapter++, offset = 0) {
    const { candidateId, text: body } = store.getAcceptedChapter(projectId, chapter);
    scanned += body.length;
    let index = body.indexOf(query, offset);
    if (index < 0) continue;
    const points = [...body];
    let start = [...body.slice(0, index)].length;
    while (index >= 0) {
      matches.push({ chapter, source: candidateId, start, end: start + width, quote: query,
        before: points.slice(Math.max(0, start - 22), start).join(''), after: points.slice(start + width, start + width + 28).join('') });
      offset = index + query.length;
      if (matches.length === 40) return { matches, next: { chapter, offset } };
      index = body.indexOf(query, offset);
      if (index >= 0) start += width + [...body.slice(offset, index)].length;
    }
  }
  return { matches, next: chapter > last ? null : { chapter, offset } };
}
