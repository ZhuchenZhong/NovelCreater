import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { DomainError, validateDelta } from '../core/domain.js';
import type { CanonDelta, CanonEntry } from '../core/types.js';
import { validateTemporalInterpretation } from './domain.js';
import type { TemporalEffect, TemporalInterpretation, TemporalState, TimeFrame } from './types.js';

/** Derived indexes only. The winning chapter-version delta remains authoritative. */
export const TEMPORAL_SCHEMA = `
CREATE TABLE IF NOT EXISTS temporal_interpretations (
 project_id TEXT NOT NULL, canon_revision INTEGER NOT NULL CHECK(canon_revision>0),
 assertion_id TEXT NOT NULL, interpretation_version INTEGER NOT NULL CHECK(interpretation_version>0), payload TEXT NOT NULL,
 PRIMARY KEY(project_id,canon_revision,assertion_id),
 FOREIGN KEY(project_id,canon_revision) REFERENCES snapshots(project_id,revision)
) STRICT;
CREATE TABLE IF NOT EXISTS temporal_bindings (
 project_id TEXT NOT NULL, canon_revision INTEGER NOT NULL CHECK(canon_revision>0),
 entry_id TEXT NOT NULL, assertion_id TEXT,
 PRIMARY KEY(project_id,canon_revision,entry_id),
 FOREIGN KEY(project_id,canon_revision) REFERENCES snapshots(project_id,revision)
) STRICT;
`;

const safe = (value: unknown, minimum = 0): value is number => Number.isSafeInteger(value) && Number(value) >= minimum;
const nonempty = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const compare = (a: string, b: string): number => a < b ? -1 : a > b ? 1 : 0;
function corrupt(condition: unknown): asserts condition {
  if (!condition) throw new DomainError('CORRUPT_DATA', 'The temporal index does not match its accepted ancestry.');
}
function scope(projectId: string, revision: number): void {
  if (!nonempty(projectId) || !safe(revision)) throw new DomainError('INVALID_TEMPORAL_SCOPE', 'Choose a project and an existing canonical revision.');
}
interface Version { revision: number; parent: number; chapter: number; candidateId: string }

/** No private or official global head: every read is fenced by an explicit ancestry. */
export class TemporalPersistence {
  constructor(private readonly db: DatabaseSync) {}

  /** Read only metadata for the project, not every candidate's potentially large prose. */
  private ancestry(projectId: string, revision: number): Version[] {
    const rows = this.db.prepare(`SELECT v.candidate_id,v.canon_revision,v.chapter,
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
    const result: Version[] = [], seen = new Set<number>();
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

  load(projectId: string, canonRevision: number): TemporalState {
    scope(projectId, canonRevision);
    try {
      corrupt(this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId));
      const root = this.db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=0').get(projectId);
      corrupt(root && isDeepStrictEqual(JSON.parse(String(root.entries)), []));
      const head = this.db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=?').get(projectId, canonRevision);
      corrupt(head);
      const entries = JSON.parse(String(head.entries)) as CanonEntry[];
      validateDelta({ upsert: entries, remove: [] }, () => true);
      const canon = new Map(entries.map(entry => [entry.id, entry]));
      const assertions = new Map<string, TemporalInterpretation>(), bindings = new Map<string, string>(), axes = new Map<string, TimeFrame>();
      const readInterpretations = this.db.prepare('SELECT * FROM temporal_interpretations WHERE project_id=? AND canon_revision=? ORDER BY assertion_id');
      const readBindings = this.db.prepare('SELECT * FROM temporal_bindings WHERE project_id=? AND canon_revision=? ORDER BY entry_id');
      for (const version of canonRevision === 0 ? [] : this.ancestry(projectId, canonRevision)) {
        for (const row of readInterpretations.iterate(projectId, version.revision)) {
          const value: unknown = JSON.parse(String(row.payload));
          // Structural/hash validation here; authoritative replay verifies original source spans.
          validateTemporalInterpretation(value, () => true);
          corrupt(value.assertionId === row.assertion_id && value.interpretationVersion === row.interpretation_version
            && value.candidateId === version.candidateId);
          const previous = assertions.get(value.assertionId);
          if (value.previous === null) corrupt(!previous && value.operation === 'assert' && value.interpretationVersion === 1);
          else corrupt(previous && value.previous.assertionId === previous.assertionId
            && value.previous.interpretationVersion === previous.interpretationVersion
            && value.previous.interpretationHash === previous.interpretationHash
            && value.interpretationVersion === previous.interpretationVersion + 1);
          assertions.set(value.assertionId, value);
          for (const extent of [value.content.time, value.content.about]) {
            if (!extent || !('frame' in extent) || !extent.frame) continue;
            const key = JSON.stringify([extent.frame.worldId, extent.frame.axisId]), old = axes.get(key);
            corrupt(!old || isDeepStrictEqual(old, extent.frame));
            axes.set(key, structuredClone(extent.frame));
          }
        }
        for (const row of readBindings.iterate(projectId, version.revision)) {
          corrupt(nonempty(row.entry_id) && (row.assertion_id === null || nonempty(row.assertion_id)));
          if (row.assertion_id === null) bindings.delete(row.entry_id);
          else bindings.set(row.entry_id, row.assertion_id);
        }
      }
      for (const [entryId, assertionId] of bindings) {
        const assertion = assertions.get(assertionId);
        corrupt(assertion && assertion.status === 'asserted' && assertion.content.entry.id === entryId
          && isDeepStrictEqual(assertion.content.entry, canon.get(entryId)));
      }
      return {
        assertions: [...assertions.values()].sort((a, b) => compare(a.assertionId, b.assertionId)),
        bindings: [...bindings].sort(([a], [b]) => compare(a, b)).map(([entryId, assertionId]) => ({ entryId, assertionId })),
        axes: [...axes.values()].sort((a, b) => compare(a.worldId, b.worldId) || compare(a.axisId, b.axisId)),
      };
    } catch (error) {
      if (error instanceof DomainError && error.code === 'CORRUPT_DATA') throw error;
      throw new DomainError('CORRUPT_DATA', 'The temporal index does not match its accepted ancestry.');
    }
  }

  private assertWrite(projectId: string, canonRevision: number): { candidateId: string; parent: number } {
    scope(projectId, canonRevision);
    if (!this.db.isTransaction) throw new DomainError('TEMPORAL_TRANSACTION_REQUIRED', 'Temporal indexing must join the chapter acceptance transaction.');
    corrupt(canonRevision > 0);
    const rows = this.db.prepare(`SELECT v.candidate_id,json_extract(c.payload,'$.baseCanonRevision') AS parent_revision FROM chapter_versions v
      JOIN snapshots s ON s.project_id=v.project_id AND s.revision=v.canon_revision
      JOIN candidates c ON c.id=v.candidate_id AND c.project_id=v.project_id
      WHERE v.project_id=? AND v.canon_revision=?`).all(projectId, canonRevision);
    corrupt(rows.length === 1 && nonempty(rows[0]!.candidate_id) && safe(rows[0]!.parent_revision) && rows[0]!.parent_revision < canonRevision);
    return { candidateId: rows[0]!.candidate_id, parent: rows[0]!.parent_revision };
  }

  /** Caller has already evaluated the authoritative delta and owns the transaction. */
  write(projectId: string, canonRevision: number, effect: TemporalEffect): void {
    const { candidateId } = this.assertWrite(projectId, canonRevision);
    const ids = new Set<string>(), entryIds = new Set<string>();
    // Validate every supplied row before inserting any; source/CAS replay belongs to the host gate.
    for (const value of effect.interpretations) {
      validateTemporalInterpretation(value, () => true);
      corrupt(value.candidateId === candidateId && !ids.has(value.assertionId)); ids.add(value.assertionId);
    }
    for (const binding of effect.bindingChanges) {
      corrupt(nonempty(binding.entryId) && (binding.assertionId === null || nonempty(binding.assertionId)) && !entryIds.has(binding.entryId));
      entryIds.add(binding.entryId);
    }
    const insert = this.db.prepare('INSERT INTO temporal_interpretations VALUES (?,?,?,?,?)');
    for (const value of effect.interpretations) insert.run(projectId, canonRevision, value.assertionId, value.interpretationVersion, JSON.stringify(value));
    const bind = this.db.prepare('INSERT INTO temporal_bindings VALUES (?,?,?,?)');
    for (const value of effect.bindingChanges) bind.run(projectId, canonRevision, value.entryId, value.assertionId);
  }

  /** Legacy active edits retire the binding, never a historical temporal assertion. */
  legacy(projectId: string, canonRevision: number, delta: CanonDelta): void {
    const { parent } = this.assertWrite(projectId, canonRevision);
    validateDelta(delta, () => true);
    const active = new Set(this.load(projectId, parent).bindings.map(binding => binding.entryId));
    const insert = this.db.prepare('INSERT INTO temporal_bindings VALUES (?,?,?,NULL)');
    for (const entry of delta.upsert) if (active.has(entry.id)) insert.run(projectId, canonRevision, entry.id);
    for (const removal of delta.remove) if (active.has(removal.id)) insert.run(projectId, canonRevision, removal.id);
  }
}
