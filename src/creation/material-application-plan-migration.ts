import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';

const legacy = ['id', 'project_id', 'parent_task_id', 'request_id', 'request_hash', 'header', 'source',
  'status', 'reason', 'fence', 'generation', 'created_at', 'updated_at'];
const leases = ['lease_token', 'lease_until'];
function fail(): never { throw new DomainError('MATERIAL_APPLICATION_PLAN_MIGRATION_FAILED', 'Unrecognized material application lease schema; original history was not changed.'); }

/** Lock before inspecting DDL, so another process cannot make this migration
 * reapply a stale schema decision. Old applications gain no live lease. */
export function migrateMaterialApplicationPlanLease(db: DatabaseSync): boolean {
  if (db.isTransaction) fail();
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='material_applications'").get()) {
      db.exec('COMMIT'); return false;
    }
    const columns = db.prepare('PRAGMA table_xinfo(material_applications)').all();
    const names = columns.map(column => String(column.name));
    const current = names.join(',') === [...legacy, ...leases].join(',');
    if ((!current && names.join(',') !== legacy.join(',')) || columns.some(column => column.hidden !== 0)) fail();
    if (current) {
      for (const [index, type] of ['TEXT', 'INTEGER'].entries()) {
        const column = columns[legacy.length + index]!;
        if (column.type !== type || column.notnull !== 0 || column.pk !== 0 || column.dflt_value !== null) fail();
      }
      db.exec('COMMIT'); return false;
    }
    db.exec('ALTER TABLE material_applications ADD COLUMN lease_token TEXT');
    db.exec('ALTER TABLE material_applications ADD COLUMN lease_until INTEGER');
    db.exec('COMMIT'); return true;
  } catch (error) { if (db.isTransaction) db.exec('ROLLBACK'); throw error; }
}
