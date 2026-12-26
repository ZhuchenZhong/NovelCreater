import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { validateNetworkRecord } from './domain.js';
import type { NetworkEffect, NetworkRecord, NetworkState } from './types.js';

/** Derived changes only; each winning chapter delta remains authoritative. */
export const NETWORK_SCHEMA = `
CREATE TABLE IF NOT EXISTS network_changes (
 project_id TEXT NOT NULL, canon_revision INTEGER NOT NULL CHECK(canon_revision>0),
 object_id TEXT NOT NULL, object_version INTEGER NOT NULL CHECK(object_version>0), payload TEXT NOT NULL,
 PRIMARY KEY(project_id,canon_revision,object_id),
 FOREIGN KEY(project_id,canon_revision) REFERENCES snapshots(project_id,revision)
) STRICT;
CREATE INDEX IF NOT EXISTS network_changes_by_object ON network_changes(project_id,object_id,canon_revision);
`;

const safe = (value: unknown, minimum = 0): value is number => Number.isSafeInteger(value) && Number(value) >= minimum;
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
function corrupt(condition: unknown): asserts condition {
  if (!condition) throw new DomainError('CORRUPT_DATA', 'The story network does not match its accepted ancestry.');
}
function scope(projectId: string, revision: number): void {
  if (!nonempty(projectId) || !safe(revision)) throw new DomainError('INVALID_NETWORK_SCOPE', 'Choose a project and an existing canonical revision.');
}
interface NetworkVersion { revision: number; parent: number; chapter: number; candidateId: string }

/** Read metadata without copying candidate prose or using the current global head. */
function ancestry(db: DatabaseSync, projectId: string, revision: number): NetworkVersion[] {
  const rows = db.prepare(`SELECT v.candidate_id,v.canon_revision,v.chapter,
    c.id AS stored_id,c.project_id AS stored_project,
    json_extract(c.payload,'$.id') AS payload_id,
    json_extract(c.payload,'$.projectId') AS payload_project,
    json_extract(c.payload,'$.chapter') AS payload_chapter,
    json_extract(c.payload,'$.baseCanonRevision') AS parent_revision,
    s.revision AS snapshot_revision
    FROM chapter_versions v LEFT JOIN candidates c ON c.id=v.candidate_id
    LEFT JOIN snapshots s ON s.project_id=v.project_id AND s.revision=v.canon_revision
    WHERE v.project_id=?`).iterate(projectId);
  const metadata = new Map<number, Record<string, unknown>>();
  for (const row of rows) {
    corrupt(safe(row.canon_revision, 1) && !metadata.has(row.canon_revision));
    metadata.set(row.canon_revision, row);
  }
  const result: NetworkVersion[] = [], seen = new Set<number>();
  let cursor = revision, childChapter: number | undefined;
  while (cursor !== 0) {
    corrupt(!seen.has(cursor)); seen.add(cursor);
    const row = metadata.get(cursor); corrupt(row);
    corrupt(row.snapshot_revision === cursor && nonempty(row.candidate_id) && row.stored_id === row.candidate_id
      && row.payload_id === row.candidate_id && row.stored_project === projectId && row.payload_project === projectId
      && safe(row.chapter, 1) && row.payload_chapter === row.chapter
      && safe(row.parent_revision) && row.parent_revision < cursor);
    corrupt(childChapter === undefined || childChapter === row.chapter + 1);
    result.push({ revision: cursor, parent: row.parent_revision, chapter: row.chapter, candidateId: row.candidate_id });
    childChapter = row.chapter; cursor = row.parent_revision;
  }
  corrupt(result.length === 0 || result.at(-1)!.chapter === 1);
  return result.reverse();
}

/** Branch-local derived records; no full network snapshot is copied per chapter. */
export class NetworkPersistence {
  constructor(private readonly db: DatabaseSync) {}

  load(projectId: string, canonRevision: number): NetworkState {
    scope(projectId, canonRevision);
    try {
      corrupt(this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId));
      const root = this.db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=0').get(projectId);
      const rootEntries: unknown = root && JSON.parse(String(root.entries));
      corrupt(Array.isArray(rootEntries) && rootEntries.length === 0);
      corrupt(this.db.prepare('SELECT 1 FROM snapshots WHERE project_id=? AND revision=?').get(projectId, canonRevision));
      const records = new Map<string, NetworkRecord>();
      const read = this.db.prepare('SELECT * FROM network_changes WHERE project_id=? AND canon_revision=? ORDER BY object_id');
      for (const version of canonRevision === 0 ? [] : ancestry(this.db, projectId, canonRevision)) {
        for (const row of read.iterate(projectId, version.revision)) {
          const value: unknown = JSON.parse(String(row.payload));
          // Source windows and accepted proposal replay are verified at the gate/backup boundary.
          validateNetworkRecord(value, () => true);
          corrupt(value.id === row.object_id && value.version === row.object_version
            && value.candidateId === version.candidateId && value.recordedChapter === version.chapter);
          const previous = records.get(value.id);
          if (value.previous === null) corrupt(!previous && value.operation === 'create' && value.version === 1);
          else corrupt(previous && value.previous.id === previous.id && value.previous.version === previous.version
            && value.previous.hash === previous.hash && value.version === previous.version + 1
            && value.content.kind === previous.content.kind);
          records.set(value.id, value);
        }
      }
      return { records: [...records.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) };
    } catch (error) {
      if (error instanceof DomainError && error.code === 'CORRUPT_DATA') throw error;
      throw new DomainError('CORRUPT_DATA', 'The story network does not match its accepted ancestry.');
    }
  }

  /** Source rows are read-only; the caller owns the acceptance transaction and replay. */
  write(projectId: string, canonRevision: number, effect: NetworkEffect): void {
    scope(projectId, canonRevision);
    if (!this.db.isTransaction) throw new DomainError('NETWORK_TRANSACTION_REQUIRED', 'Network indexing must join the chapter acceptance transaction.');
    corrupt(canonRevision > 0);
    const rows = this.db.prepare(`SELECT v.candidate_id,v.chapter,
      json_extract(c.payload,'$.baseCanonRevision') AS parent_revision
      FROM chapter_versions v JOIN snapshots s ON s.project_id=v.project_id AND s.revision=v.canon_revision
      JOIN candidates c ON c.id=v.candidate_id AND c.project_id=v.project_id
      WHERE v.project_id=? AND v.canon_revision=?`).all(projectId, canonRevision);
    corrupt(rows.length === 1 && nonempty(rows[0]!.candidate_id) && safe(rows[0]!.chapter, 1)
      && safe(rows[0]!.parent_revision) && rows[0]!.parent_revision < canonRevision);
    corrupt(effect && typeof effect === 'object' && Object.keys(effect).length === 1 && Array.isArray(effect.records));
    const ids = new Set<string>();
    for (const value of effect.records) {
      validateNetworkRecord(value, () => true);
      corrupt(value.candidateId === rows[0]!.candidate_id && value.recordedChapter === rows[0]!.chapter && !ids.has(value.id));
      ids.add(value.id);
    }
    const insert = this.db.prepare('INSERT INTO network_changes VALUES (?,?,?,?,?)');
    for (const value of effect.records) insert.run(projectId, canonRevision, value.id, value.version, JSON.stringify(value));
  }
}
