import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';

export const NETWORK_REVISION_SOURCE_COLUMN = "network_source_hash TEXT CHECK(network_source_hash IS NULL OR (length(network_source_hash)=64 AND network_source_hash NOT GLOB '*[^0-9a-f]*'))";
const legacyNames = ['job_id', 'project_id', 'target_chapter', 'original_chapter_count', 'expected_canon_revision',
  'expected_policy_hash', 'expected_plan_revision', 'working_canon_revision', 'instruction', 'replacement_text', 'status'];
const fail = (): never => { throw new DomainError('NETWORK_REVISION_MIGRATION_FAILED', 'Unrecognized revision source column; the original data was not changed.'); };

/** ALTER preserves old rows, triggers, indexes and exact revision instructions. */
export function migrateNetworkRevisionSource(db: DatabaseSync): boolean {
  if (db.isTransaction) fail();
  db.exec('BEGIN IMMEDIATE');
  try {
    const table = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='revision_jobs'").get();
    if (!table) { db.exec('COMMIT'); return false; }
    const columns = db.prepare('PRAGMA table_xinfo(revision_jobs)').all(), names = columns.map(c => String(c.name));
    const current = names.join(',') === [...legacyNames, 'network_source_hash'].join(',');
    if ((!current && names.join(',') !== legacyNames.join(',')) || columns.some(c => c.hidden !== 0)) fail();
    if (current) {
      const column = columns.at(-1)!;
      if (column.type !== 'TEXT' || column.notnull !== 0 || column.pk !== 0 || column.dflt_value !== null
        || !String(table.sql).replace(/\s+/gu, ' ').includes(NETWORK_REVISION_SOURCE_COLUMN)) fail();
      db.exec('COMMIT'); return false;
    }
    db.exec(`ALTER TABLE revision_jobs ADD COLUMN ${NETWORK_REVISION_SOURCE_COLUMN}`);
    db.exec('COMMIT'); return true;
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
}
