import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';

/** Completion progress is replaceable project history. Immutable anchors retain
 * child ownership and fixed budget attribution even after an older restore. */
export const BOOK_COMPLETION_TABLES = ['book_completion_tasks', 'book_completion_steps', 'book_completion_events', 'book_completion_anchors'] as const;
export const BOOK_COMPLETION_RETAINED_TABLES = ['book_completion_anchors'] as const;

export const BOOK_COMPLETION_SCHEMA = `
CREATE TABLE IF NOT EXISTS book_completion_tasks (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id), request_id TEXT NOT NULL,
 request_hash TEXT NOT NULL, settings TEXT NOT NULL CHECK(json_valid(settings) AND json_type(settings)='object' AND length(CAST(settings AS BLOB))<=16384),
 status TEXT NOT NULL CHECK(status IN ('running','paused','completed','cancelled')), reason TEXT,
 fence INTEGER NOT NULL CHECK(fence>=0), generation INTEGER NOT NULL CHECK(generation>=0),
 created_at INTEGER NOT NULL CHECK(created_at>=0), updated_at INTEGER NOT NULL CHECK(updated_at>=0),
 UNIQUE(id,project_id), UNIQUE(project_id,request_id)
) STRICT;
CREATE INDEX IF NOT EXISTS book_completion_tasks_by_project ON book_completion_tasks(project_id,created_at,id);
CREATE TABLE IF NOT EXISTS book_completion_steps (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
 ordinal INTEGER NOT NULL CHECK(ordinal>=0), kind TEXT NOT NULL CHECK(kind IN ('review','write','publication')), child_id TEXT NOT NULL,
 payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object' AND length(CAST(payload AS BLOB))<=262144), hash TEXT NOT NULL,
 created_at INTEGER NOT NULL CHECK(created_at>=0), UNIQUE(task_id,ordinal), UNIQUE(kind,child_id),
 FOREIGN KEY(task_id,project_id) REFERENCES book_completion_tasks(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS book_completion_events (
 task_id TEXT NOT NULL, project_id TEXT NOT NULL, sequence INTEGER NOT NULL CHECK(sequence>=0), type TEXT NOT NULL,
 data TEXT NOT NULL CHECK(json_valid(data) AND json_type(data)='object' AND length(CAST(data AS BLOB))<=16384),
 created_at INTEGER NOT NULL CHECK(created_at>=0), PRIMARY KEY(task_id,sequence),
 FOREIGN KEY(task_id,project_id) REFERENCES book_completion_tasks(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS book_completion_anchors (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, task_id TEXT NOT NULL,
 ordinal INTEGER NOT NULL CHECK(ordinal>=0), kind TEXT NOT NULL CHECK(kind IN ('review','write','publication')), child_id TEXT NOT NULL,
 payload TEXT NOT NULL CHECK(json_valid(payload) AND json_type(payload)='object' AND length(CAST(payload AS BLOB))<=262144), hash TEXT NOT NULL,
 created_at INTEGER NOT NULL CHECK(created_at>=0), UNIQUE(task_id,ordinal), UNIQUE(kind,child_id)
) STRICT;
`;

const PUBLICATION_TABLES = ['book_completion_steps', 'book_completion_anchors'] as const;
type PublicationTable = typeof PUBLICATION_TABLES[number];
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const body = (sql: string) => sql.slice(sql.indexOf('(')).replace(/;\s*$/u, '').replace(/\s+/gu, ' ').trim();
function migrationFailed(message: string): never { throw new DomainError('BOOK_COMPLETION_PUBLICATION_MIGRATION_FAILED', message); }

/** Expand only the two known kind constraints. Old rows, rowids and payload
 * hashes remain exact; immutable anchors are never reconstructed from steps.
 * Run before Store initialization, outside its transaction. A committed schema
 * migration is safe to repeat if user_version has not yet advanced. */
export function migrateBookCompletionPublications(db: DatabaseSync): { migrated: boolean; tables: PublicationTable[] } {
  if (db.isTransaction) migrationFailed('Completion publication migration must run outside a transaction.');
  const foreignKeys = Number(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys);
  const changes: { name: PublicationTable; ddl: string; temporary: string; columns: string[] }[] = [];
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    // Inspect under the write lock; do not execute arbitrary historical DDL.
    for (const name of PUBLICATION_TABLES) {
      const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(name);
      if (!row) continue;
      const current = BOOK_COMPLETION_SCHEMA.match(new RegExp(`CREATE TABLE IF NOT EXISTS ${name} \\([\\s\\S]*?\\) STRICT;`, 'u'))![0];
      const legacy = current.replace("kind IN ('review','write','publication')", "kind IN ('review','write')");
      if (body(String(row.sql)) === body(current)) continue;
      const columns = db.prepare(`PRAGMA table_xinfo(${quote(name)})`).all();
      if (body(String(row.sql)) !== body(legacy) || columns.some(column => Number(column.hidden) !== 0))
        migrationFailed(`Unrecognized historical ${name} schema.`);
      const temporary = `completion_publication_migration_${name}`;
      if (db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(temporary)) migrationFailed('Migration scratch table already exists.');
      changes.push({ name, temporary, columns: columns.map(column => String(column.name)),
        ddl: current.replace(`CREATE TABLE IF NOT EXISTS ${name}`, `CREATE TABLE ${quote(temporary)}`) });
    }
    if (!changes.length) { db.exec('COMMIT'); return { migrated: false, tables: [] }; }
    const dependents = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND type IN ('trigger','view','index') ORDER BY rowid").all()
      .filter(row => row.type !== 'index' || changes.some(change => change.name === row.tbl_name));
    for (const row of dependents) if (row.type !== 'index') db.exec(`DROP ${String(row.type).toUpperCase()} ${quote(String(row.name))}`);
    for (const change of changes) {
      db.exec(change.ddl);
      const columns = ['rowid', ...change.columns].map(quote).join(',');
      db.exec(`INSERT INTO ${quote(change.temporary)}(${columns}) SELECT ${columns} FROM ${quote(change.name)}`);
      db.exec(`DROP TABLE ${quote(change.name)}`);
      db.exec(`ALTER TABLE ${quote(change.temporary)} RENAME TO ${quote(change.name)}`);
    }
    for (const kind of ['index', 'view', 'trigger']) for (const row of dependents) if (row.type === kind) db.exec(String(row.sql));
    if (db.prepare('PRAGMA foreign_key_check').all().length) migrationFailed('Foreign key validation failed during completion publication migration.');
    const integrity = db.prepare('PRAGMA quick_check').all();
    if (integrity.length !== 1 || integrity[0]!.quick_check !== 'ok') migrationFailed('Integrity validation failed during completion publication migration.');
    db.exec('COMMIT');
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  finally { db.exec(`PRAGMA foreign_keys=${foreignKeys ? 'ON' : 'OFF'}`); }
  return { migrated: true, tables: changes.map(change => change.name) };
}
