import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';

const phases = {
  jobs: ['draft', 'check', 'revise', 'commit', 'done'],
  model_requests: ['draft', 'check', 'revise'],
} as const;
type Target = keyof typeof phases;
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
function fail(message: string): never { throw new DomainError('INTENT_PHASE_MIGRATION_FAILED', message); }

/** Expand the two historical CHECK constraints without renaming their original
 * tables (which would rewrite dependent foreign keys). This is deliberately a
 * separate transaction before Store initialization. A crash after this commit
 * but before user_version advances is safe: the expansion is idempotent. */
export function migrateBookIntentPhases(db: DatabaseSync): { migrated: boolean; tables: Target[] } {
  if (db.isTransaction) fail('Intent phase migration must run outside a transaction.');
  const changes: { name: Target; ddl: string; temporary: string; columns: string[] }[] = [];
  for (const name of Object.keys(phases) as Target[]) {
    const row = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name=?").get(name);
    if (!row) continue;
    const ddl = String(row.sql), checks = [...ddl.matchAll(/CHECK\s*\(\s*phase\s+IN\s*\(([^)]+)\)\s*\)/gi)];
    if (checks.length !== 1) fail(`Unrecognized ${name} phase constraint.`);
    const check = checks[0]!, values = check[1]!.split(',').map(value => value.trim());
    const expected = phases[name].map(value => `'${value}'`);
    if (values.join(',') === [...expected, "'intent'"].join(',')) continue;
    if (values.join(',') !== expected.join(',')) fail(`Unrecognized ${name} phase values.`);
    const temporary = `intent_phase_migration_${name}`;
    if (db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(temporary)) fail('Migration scratch table already exists.');
    const columns = db.prepare(`PRAGMA table_xinfo(${quote(name)})`).all();
    if (columns.some(column => Number(column.hidden) !== 0) || columns.some(column => /^(rowid|_rowid_|oid)$/i.test(String(column.name)))
      || /WITHOUT\s+ROWID/i.test(ddl) || !/\bSTRICT\s*$/i.test(ddl)) fail('Migration requires the historical STRICT rowid tables.');
    const widened = ddl.replace(check[0], `CHECK(phase IN (${[...expected, "'intent'"].join(',')}))`);
    const renamed = widened.replace(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"[^"]+"|`[^`]+`|\[[^\]]+\]|\w+)/i,
      `CREATE TABLE ${quote(temporary)}`);
    if (renamed === widened) fail('Unrecognized table declaration.');
    changes.push({ name, ddl: renamed, temporary, columns: columns.map(column => String(column.name)) });
  }
  if (!changes.length) return { migrated: false, tables: [] };
  const foreignKeys = Number(db.prepare('PRAGMA foreign_keys').get()!.foreign_keys);
  // Triggers elsewhere can reference either table. Views must also be absent
  // while the original names briefly do not exist, or ALTER schema validation
  // can fail. Their exact definitions and all explicit indexes are restored.
  const dependents = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL AND type IN ('trigger','view','index') ORDER BY rowid").all()
    .filter(row => row.type !== 'index' || changes.some(change => change.name === row.tbl_name));
  db.exec('PRAGMA foreign_keys=OFF');
  try {
    db.exec('BEGIN IMMEDIATE');
    for (const row of dependents) if (row.type !== 'index') db.exec(`DROP ${String(row.type).toUpperCase()} ${quote(String(row.name))}`);
    for (const change of changes) {
      db.exec(change.ddl);
      const columns = ['rowid', ...change.columns].map(quote).join(',');
      db.exec(`INSERT INTO ${quote(change.temporary)}(${columns}) SELECT ${columns} FROM ${quote(change.name)}`);
      db.exec(`DROP TABLE ${quote(change.name)}`);
      db.exec(`ALTER TABLE ${quote(change.temporary)} RENAME TO ${quote(change.name)}`);
    }
    for (const kind of ['index', 'view', 'trigger']) for (const row of dependents) if (row.type === kind) db.exec(String(row.sql));
    if (db.prepare('PRAGMA foreign_key_check').all().length) fail('Foreign key validation failed during intent migration.');
    const integrity = db.prepare('PRAGMA quick_check').all();
    if (integrity.length !== 1 || integrity[0]!.quick_check !== 'ok') fail('Integrity validation failed during intent migration.');
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  } finally { db.exec(`PRAGMA foreign_keys=${foreignKeys ? 'ON' : 'OFF'}`); }
  return { migrated: true, tables: changes.map(change => change.name) };
}
