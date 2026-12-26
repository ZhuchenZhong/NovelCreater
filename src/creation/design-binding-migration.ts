import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';

/** Only add the portable full reference. Historical legacy bindings retain
 * their original revision/hash and do not gain an updated-design authority. */
export function migrateCreationDesignBindings(db: DatabaseSync): boolean {
  const fail = (): never => { throw new DomainError('CREATION_BINDING_MIGRATION_FAILED', 'Unrecognized creation job binding schema.'); };
  if (db.isTransaction) fail();
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='creation_jobs'").get()) { db.exec('COMMIT'); return false; }
    const columns = db.prepare('PRAGMA table_xinfo(creation_jobs)').all(), legacy = ['job_id', 'project_id', 'mode', 'design_revision', 'design_hash'];
    const names = columns.map(column => String(column.name)), current = names.join(',') === [...legacy, 'design_ref'].join(',');
    if ((!current && names.join(',') !== legacy.join(',')) || columns.some(column => column.hidden !== 0)) fail();
    if (current) {
      const column = columns.at(-1)!;
      if (column.type !== 'TEXT' || column.notnull !== 0 || column.pk !== 0 || column.dflt_value !== null) fail();
      db.exec('COMMIT'); return false;
    }
    db.exec('ALTER TABLE creation_jobs ADD COLUMN design_ref TEXT');
    db.exec('COMMIT'); return true;
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
}

/** Widen only the application's terminal-state CHECK. Copy the exact old DDL,
 * rows/rowids and dependents so foreign-key names and history stay unchanged. */
export function migrateMaterialApplicationAdoptionState(db: DatabaseSync): boolean {
  const fail = (): never => { throw new DomainError('MATERIAL_APPLICATION_ADOPTION_MIGRATION_FAILED', 'Unrecognized material application state schema.'); };
  const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
  if (db.isTransaction) fail();
  const foreignKeys = Number(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys);
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    const table = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='material_applications'").get();
    if (!table) { db.exec('COMMIT'); return false; }
    const ddl = String(table.sql), checks = [...ddl.matchAll(/CHECK\s*\(\s*status\s+IN\s*\(([^)]+)\)\s*\)/gi)];
    if (checks.length !== 1) fail();
    const check = checks[0]!, values = check[1]!.split(',').map(value => value.trim()).join(',');
    if (values === "'running','paused','blocked','cancelled','applied'") { db.exec('COMMIT'); return false; }
    if (values !== "'running','paused','blocked','cancelled'" || /WITHOUT\s+ROWID/i.test(ddl) || !/\bSTRICT\s*$/i.test(ddl)) fail();
    const temporary = 'material_application_adoption_migration';
    if (db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(temporary)) fail();
    const columns = db.prepare('PRAGMA table_xinfo(material_applications)').all();
    if (columns.some(column => Number(column.hidden) !== 0 || /^(rowid|_rowid_|oid)$/i.test(String(column.name)))) fail();
    const dependents = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND type IN ('trigger','view','index') ORDER BY rowid").all()
      .filter(row => row.type !== 'index' || row.tbl_name === 'material_applications');
    for (const row of dependents) if (row.type !== 'index') db.exec(`DROP ${String(row.type).toUpperCase()} ${quote(String(row.name))}`);
    const widened = ddl.replace(check[0], "CHECK(status IN ('running','paused','blocked','cancelled','applied'))");
    const renamed = widened.replace(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|\w+)/i, `CREATE TABLE ${quote(temporary)}`);
    if (renamed === widened) fail();
    db.exec(renamed);
    const selection = ['rowid', ...columns.map(column => String(column.name))].map(quote).join(',');
    db.exec(`INSERT INTO ${quote(temporary)}(${selection}) SELECT ${selection} FROM material_applications`);
    db.exec('DROP TABLE material_applications');
    db.exec(`ALTER TABLE ${quote(temporary)} RENAME TO material_applications`);
    for (const kind of ['index', 'view', 'trigger']) for (const row of dependents) if (row.type === kind) db.exec(String(row.sql));
    if (db.prepare('PRAGMA foreign_key_check').all().length) fail();
    const integrity = db.prepare('PRAGMA quick_check').all();
    if (integrity.length !== 1 || integrity[0]!.quick_check !== 'ok') fail();
    db.exec('COMMIT'); return true;
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
  finally { db.exec(`PRAGMA foreign_keys=${foreignKeys ? 'ON' : 'OFF'}`); }
}
