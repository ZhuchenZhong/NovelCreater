import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { BOOK_REPAIR_WORK_SCHEMA } from './repair-work-schema.js';

const TABLE = 'book_repair_work_passes', TEMPORARY = 'repair_work_attempt_migration_passes';
const COLUMNS = ['id', 'project_id', 'job_id', 'chapter', 'revision_pass', 'stage', 'payload', 'hash', 'created_at'];
const INDEX = 'book_repair_work_passes_by_job';
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const normalize = (value: string) => value.replace(/\s+/gu, ' ').trim();
const body = (value: string) => normalize(value.slice(value.indexOf('(')).replace(/;\s*$/u, ''));
function fail(message: string): never { throw new DomainError('REPAIR_WORK_ATTEMPT_MIGRATION_FAILED', message); }

/** Preserve original V1 payloads, hashes, rowids and dependent proof records.
 * This runs before Store initialization, outside its transaction. A committed
 * migration followed by a crash before user_version advances is idempotent. */
export function migrateBookRepairWorkAttempts(db: DatabaseSync): { migrated: boolean } {
  if (db.isTransaction) fail('Repair attempt migration must run outside a transaction.');
  const foreignKeys = Number(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys);
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    // Decide from the schema protected by this write lock, never a pre-lock snapshot.
    const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(TABLE);
    if (!row) { db.exec('COMMIT'); return { migrated: false }; }
    const ddl = String(row.sql), current = BOOK_REPAIR_WORK_SCHEMA.match(/CREATE TABLE IF NOT EXISTS book_repair_work_passes \([\s\S]*?\) STRICT;/u)![0];
    const legacy = current.replace(/\n attempt INTEGER[^\n]+\n/u, '\n').replace('UNIQUE(job_id,chapter,revision_pass,stage,attempt)', 'UNIQUE(job_id,chapter,revision_pass,stage)');
    const columns = db.prepare(`PRAGMA table_xinfo(${quote(TABLE)})`).all();
    const names = columns.map(column => String(column.name));
    if (names.join(',') === [...COLUMNS, 'attempt'].join(',')) {
      if (body(ddl) !== body(current)) fail('Unrecognized current repair pass constraints.');
      db.exec('COMMIT'); return { migrated: false };
    }
    if (names.join(',') !== COLUMNS.join(',') || columns.some(column => Number(column.hidden) !== 0) || body(ddl) !== body(legacy))
      fail('Unrecognized historical repair pass schema.');
    if (db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(TEMPORARY)) fail('Migration scratch table already exists.');
    const dependents = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND type IN ('trigger','view','index') ORDER BY rowid").all()
      .filter(item => item.type !== 'index' || item.tbl_name === TABLE);
    const byJob = dependents.find(item => item.type === 'index' && item.name === INDEX);
    if (byJob && !/\(\s*project_id\s*,\s*job_id\s*,\s*chapter\s*,\s*revision_pass\s*,\s*stage\s*\)\s*$/u.test(String(byJob.sql)))
      fail('Unrecognized historical repair pass index.');

    for (const item of dependents) if (item.type !== 'index') db.exec(`DROP ${String(item.type).toUpperCase()} ${quote(String(item.name))}`);
    db.exec(current.replace(`CREATE TABLE IF NOT EXISTS ${TABLE}`, `CREATE TABLE ${quote(TEMPORARY)}`));
    const preserved = ['rowid', ...COLUMNS].map(quote).join(',');
    db.exec(`INSERT INTO ${quote(TEMPORARY)}(${preserved},attempt) SELECT ${preserved},0 FROM ${quote(TABLE)}`);
    db.exec(`DROP TABLE ${quote(TABLE)}`);
    db.exec(`ALTER TABLE ${quote(TEMPORARY)} RENAME TO ${quote(TABLE)}`);
    for (const kind of ['index', 'view', 'trigger']) for (const item of dependents) if (item.type === kind) {
      const sql = item.name === INDEX ? String(item.sql).replace(/stage\s*\)\s*$/u, 'stage,attempt)') : String(item.sql);
      db.exec(sql);
    }
    if (db.prepare('PRAGMA foreign_key_check').all().length) fail('Foreign key validation failed during repair attempt migration.');
    const integrity = db.prepare('PRAGMA quick_check').all();
    if (integrity.length !== 1 || integrity[0]!.quick_check !== 'ok') fail('Integrity validation failed during repair attempt migration.');
    db.exec('COMMIT');
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  finally { db.exec(`PRAGMA foreign_keys=${foreignKeys ? 'ON' : 'OFF'}`); }
  return { migrated: true };
}
