import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { BACKUP_TABLES, portableBackupRow } from '../backup/projection.js';
import type { BackupRow, BackupTable } from '../backup/projection.js';
import { BACKUP_BLOCK_FORMAT, BACKUP_BLOCK_PROFILE, measureBackupBlockRecord } from '../backup/block-codec.js';
import { BACKUP_FILE_LIMITS } from '../backup/file-codec.js';
import { createStageCostModel } from './stage-cost.js';
import { reserveBackupEnvelope, frameWorstCaseBytes } from './reservation-cost.js';

/** Local derived state only. These tables and triggers are never portable data. */
export const CAPACITY_METER_SCHEMA = `
CREATE TABLE IF NOT EXISTS capacity_meter_meta (id INTEGER PRIMARY KEY CHECK(id=1), profile TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS capacity_meter_rows (
 table_name TEXT NOT NULL, row_key TEXT NOT NULL, project_id TEXT NOT NULL, hash TEXT NOT NULL,
 frame_bytes INTEGER NOT NULL, logical_bytes INTEGER NOT NULL, stage_pages INTEGER NOT NULL,
 oversized INTEGER NOT NULL CHECK(oversized IN (0,1)), PRIMARY KEY(table_name,row_key)
) STRICT;
CREATE INDEX IF NOT EXISTS capacity_meter_rows_by_project ON capacity_meter_rows(project_id,table_name);
CREATE INDEX IF NOT EXISTS capacity_meter_rows_by_size ON capacity_meter_rows(project_id,logical_bytes);
CREATE TABLE IF NOT EXISTS capacity_meter_totals (
 project_id TEXT NOT NULL, table_name TEXT NOT NULL, rows INTEGER NOT NULL,
 frame_bytes INTEGER NOT NULL, logical_bytes INTEGER NOT NULL, stage_pages INTEGER NOT NULL,
 oversized INTEGER NOT NULL, PRIMARY KEY(project_id,table_name)
) STRICT;
CREATE TABLE IF NOT EXISTS capacity_meter_dirty (table_name TEXT NOT NULL,row_key TEXT NOT NULL,PRIMARY KEY(table_name,row_key)) STRICT;
CREATE TABLE IF NOT EXISTS capacity_meter_extensions (job_id TEXT PRIMARY KEY) STRICT;
`;

type SqlRow = Record<string, string | number | bigint | Uint8Array | null>;
export interface CapacityMeterHost {
  /** The same immutable snapshot used by the actual exporter. No network or credentials. */
  jobExtensions(projectId: string, jobId: string): unknown;
}
export interface ProjectCapacityMeasurement {
  profile: string;
  projectId: string;
  /** Exact sum for valid records. Null when even one record exceeds its encoding limit. */
  rowFrameBytes: number | null;
  rowLogicalBytes: number;
  /** Header/footer use conservative bounds; the per-row frames are actual measurements. */
  archiveFrameUpperBytes: number | null;
  /** Includes conservative frames even for legacy oversized records. */
  archiveFrameCapacityBytes: number;
  archiveLogicalUpperBytes: number;
  rows: number;
  tableRows: Partial<Record<BackupTable, number>>;
  oversizedRecords: number;
  maxRecordBytes: number;
  stageOccupiedPageCredits: number;
  stageBaselinePages: number;
  stageTransientPages: number;
  stagingGuarantee: 'fresh-canonical-insert-only';
}
export interface CapacityFlushResult { projects: string[]; visitedRows: number; encodedRows: number }
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const requireWrite = (db: DatabaseSync) => {
  if (!db.isTransaction) throw new DomainError('CAPACITY_TRANSACTION_REQUIRED', 'Capacity accounting must share the domain transaction.');
};
const indirectJob = new Set<BackupTable>(['model_budgets', 'job_connections', 'narrative_chapter_replans', 'backup_mcp_heads']);
const indirectCandidate = new Set<BackupTable>(['check_heads', 'candidate_contexts']);
function validTable(value: unknown): asserts value is BackupTable {
  if (!BACKUP_TABLES.includes(value as BackupTable)) throw new DomainError('CORRUPT_CAPACITY_CACHE', 'Capacity cache names an unknown portable table.');
}
function canonical(value: SqlRow): BackupRow {
  for (const item of Object.values(value)) if (item !== null && typeof item !== 'string' && !(typeof item === 'number' && Number.isSafeInteger(item)))
    throw new DomainError('CORRUPT_DATA', 'Portable rows require canonical SQLite values.');
  return value as BackupRow;
}

/** Incremental derived measurement, deliberately separate from reservation and
 * admission policy. Call initialize/flush INSIDE the caller's write transaction.
 * It cannot by itself promise successful settlement or a complete restore. */
export class ProjectCapacityMeter {
  readonly #stage;
  readonly profile: string;
  readonly #select = new Map<BackupTable, StatementSync>();
  #initialized = false;
  #schemaVersion = -1;
  constructor(private readonly db: DatabaseSync, private readonly host: CapacityMeterHost) {
    this.#stage = createStageCostModel(db);
    this.profile = hash(JSON.stringify({ meter: 'portable-row-meter-v2', codec: BACKUP_BLOCK_PROFILE, stage: this.#stage.profile }));
    for (const table of BACKUP_TABLES) if (table !== 'backup_job_extensions')
      this.#select.set(table, db.prepare(`SELECT * FROM ${table} WHERE rowid=?`));
  }
  initialize(): CapacityFlushResult {
    requireWrite(this.db);
    // REPLACE deletes must invalidate their old rowid as well as the new row.
    // Every supported writing connection initializes this meter before use.
    this.db.exec('PRAGMA recursive_triggers=ON;'); this.db.exec(CAPACITY_METER_SCHEMA);
    const existing = this.db.prepare('SELECT profile FROM capacity_meter_meta WHERE id=1').get();
    const changedTriggers = this.installTriggers();
    this.#initialized = true;
    this.#schemaVersion = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    // Missing triggers could have missed writes; never silently reuse that cache.
    if (existing?.profile !== this.profile || changedTriggers) return this.rebuild();
    return this.flush();
  }
  private triggerDefinitions(): Map<string, string> {
    const definitions = new Map<string, string>();
    const add = (name: string, clause: string) => definitions.set(name, `CREATE TRIGGER ${name} ${clause}`);
    for (const table of BACKUP_TABLES) {
      if (table === 'backup_job_extensions') continue;
      const dirty = (side: 'NEW' | 'OLD') => `INSERT INTO capacity_meter_dirty VALUES ('${table}',CAST(${side}.rowid AS TEXT)) ON CONFLICT DO NOTHING;`;
      add(`capacity_${table}_i`, `AFTER INSERT ON ${table} BEGIN ${dirty('NEW')} END`);
      add(`capacity_${table}_u`, `AFTER UPDATE ON ${table} BEGIN ${dirty('OLD')} ${dirty('NEW')} END`);
      add(`capacity_${table}_d`, `AFTER DELETE ON ${table} BEGIN ${dirty('OLD')} END`);
    }
    for (const table of ['jobs', 'job_extensions', 'backup_job_extensions']) {
      const column = table === 'jobs' ? 'id' : 'job_id';
      const pin = (side: 'NEW' | 'OLD') => `INSERT INTO capacity_meter_extensions VALUES (${side}.${column}) ON CONFLICT DO NOTHING;`;
      const condition = table === 'jobs' ? 'WHEN OLD.id IS NOT NEW.id OR OLD.project_id IS NOT NEW.project_id' : '';
      add(`capacity_pin_${table}_i`, `AFTER INSERT ON ${table} BEGIN ${pin('NEW')} END`);
      add(`capacity_pin_${table}_u`, `AFTER UPDATE ON ${table} ${condition} BEGIN ${pin('OLD')} ${pin('NEW')} END`);
      add(`capacity_pin_${table}_d`, `AFTER DELETE ON ${table} BEGIN ${pin('OLD')} END`);
    }
    // Installed versions are immutable through public APIs. Still invalidate
    // pinned projections if repair/migration updates or deletes one in SQLite.
    for (const table of ['extension_skill_versions', 'extension_server_versions']) for (const [suffix, operation] of [['u', 'UPDATE'], ['d', 'DELETE']])
      add(`capacity_pin_${table}_${suffix}`, `AFTER ${operation} ON ${table}
        BEGIN INSERT INTO capacity_meter_extensions SELECT job_id FROM job_extensions WHERE true ON CONFLICT DO NOTHING; END`);
    // Indirectly owned rows have no project_id of their own. A valid migration
    // can move their parent while leaving their stored bytes unchanged.
    for (const [parent, column, children] of [['jobs', 'job_id', indirectJob], ['candidates', 'candidate_id', indirectCandidate]] as const) {
      const invalidate = (ids: string) => [...children].map(table => `INSERT INTO capacity_meter_dirty SELECT '${table}',CAST(rowid AS TEXT) FROM ${table} WHERE ${column} IN (${ids}) ON CONFLICT DO NOTHING;`).join(' ');
      add(`capacity_owner_${parent}`, `AFTER UPDATE ON ${parent} WHEN OLD.project_id IS NOT NEW.project_id OR OLD.id IS NOT NEW.id BEGIN ${invalidate('OLD.id,NEW.id')} END`);
      add(`capacity_owner_${parent}_i`, `AFTER INSERT ON ${parent} BEGIN ${invalidate('NEW.id')} END`);
      add(`capacity_owner_${parent}_d`, `AFTER DELETE ON ${parent} BEGIN ${invalidate('OLD.id')} END`);
    }
    return definitions;
  }
  private installTriggers(): boolean {
    let changed = false;
    for (const [name, sql] of this.triggerDefinitions()) {
      const old = this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql;
      if (old === sql) continue;
      this.db.exec(`DROP TRIGGER IF EXISTS ${name}`); this.db.exec(sql); changed = true;
    }
    return changed;
  }
  private assertProfile(): void {
    requireWrite(this.db);
    if (!this.#initialized || this.db.prepare('SELECT profile FROM capacity_meter_meta WHERE id=1').get()?.profile !== this.profile)
      throw new DomainError('CAPACITY_PROFILE_CHANGED', 'Reopen and rebuild capacity accounting for this runtime.');
    if (Number(this.db.prepare('PRAGMA recursive_triggers').get()!.recursive_triggers) !== 1)
      throw new DomainError('CAPACITY_PROFILE_CHANGED', 'Capacity accounting requires recursive trigger delivery.');
    this.#stage.assertCompatibleSchema();
    const schemaVersion = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    if (schemaVersion !== this.#schemaVersion) {
      for (const [name, sql] of this.triggerDefinitions()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql)
        throw new DomainError('CAPACITY_PROFILE_CHANGED', 'Capacity triggers changed; reopen to rebuild the cache.');
      this.#schemaVersion = schemaVersion;
    }
  }
  rebuild(): CapacityFlushResult {
    requireWrite(this.db);
    if (!this.#initialized) throw new DomainError('CAPACITY_TRANSACTION_REQUIRED', 'Initialize capacity accounting before rebuilding it.');
    this.db.exec('DELETE FROM capacity_meter_rows; DELETE FROM capacity_meter_totals; DELETE FROM capacity_meter_dirty; DELETE FROM capacity_meter_extensions;');
    this.db.prepare('INSERT INTO capacity_meter_meta VALUES(1,?) ON CONFLICT(id) DO UPDATE SET profile=excluded.profile').run(this.profile);
    for (const table of BACKUP_TABLES) if (table !== 'backup_job_extensions')
      this.db.exec(`INSERT INTO capacity_meter_dirty SELECT '${table}',CAST(rowid AS TEXT) FROM ${table};`);
    this.db.exec('INSERT INTO capacity_meter_extensions SELECT id FROM jobs;');
    return this.flush();
  }
  private owner(table: BackupTable, row: BackupRow): string {
    let id: unknown = table === 'projects' ? row.id : row.project_id;
    if (indirectJob.has(table)) id = this.db.prepare('SELECT project_id FROM jobs WHERE id=?').get(row.job_id!)?.project_id;
    if (indirectCandidate.has(table)) id = this.db.prepare('SELECT project_id FROM candidates WHERE id=?').get(row.candidate_id!)?.project_id;
    if (typeof id !== 'string' || !id) throw new DomainError('CORRUPT_DATA', 'A portable row has no project owner.');
    return id;
  }
  private adjust(table: BackupTable, projectId: string, value: { frame: number; logical: number; stage: number; oversized: number }, sign: number): void {
    this.db.prepare(`INSERT INTO capacity_meter_totals VALUES(?,?,?,?,?,?,?) ON CONFLICT(project_id,table_name) DO UPDATE SET
      rows=rows+excluded.rows,frame_bytes=frame_bytes+excluded.frame_bytes,logical_bytes=logical_bytes+excluded.logical_bytes,
      stage_pages=stage_pages+excluded.stage_pages,oversized=oversized+excluded.oversized`)
      .run(projectId, table, sign, sign * value.frame, sign * value.logical, sign * value.stage, sign * value.oversized);
  }
  private update(table: BackupTable, key: string, source: BackupRow | undefined, affected: Set<string>): boolean {
    const old = this.db.prepare('SELECT * FROM capacity_meter_rows WHERE table_name=? AND row_key=?').get(table, key);
    const projected = source ? portableBackupRow(table, source) : undefined;
    const line = projected ? JSON.stringify({ type: 'row', table, row: projected }) + '\n' : undefined;
    const rowHash = line === undefined ? undefined : hash(line), projectId = projected ? this.owner(table, projected) : undefined;
    if (old?.hash === rowHash && old?.project_id === projectId) return false;
    if (old) {
      const previousProject = String(old.project_id); affected.add(previousProject);
      this.adjust(table, previousProject, { frame: Number(old.frame_bytes), logical: Number(old.logical_bytes), stage: Number(old.stage_pages), oversized: Number(old.oversized) }, -1);
      this.db.prepare('DELETE FROM capacity_meter_rows WHERE table_name=? AND row_key=?').run(table, key);
    }
    if (projected && line !== undefined && projectId !== undefined && rowHash !== undefined) {
      const logical = Buffer.byteLength(line), oversized = Number(logical > BACKUP_FILE_LIMITS.recordBytes);
      // Keep legacy over-limit projects measurable/readable. The zero is never
      // presented as a valid compressed size: snapshot returns null in this case.
      const frame = oversized ? 0 : measureBackupBlockRecord({ type: 'row', table, row: projected }).frameBytes;
      const stage = this.#stage.row(table, projected).stagePages;
      this.db.prepare('INSERT INTO capacity_meter_rows VALUES(?,?,?,?,?,?,?,?)').run(table, key, projectId, rowHash, frame, logical, stage, oversized);
      this.adjust(table, projectId, { frame, logical, stage, oversized }, 1); affected.add(projectId);
    }
    return !!projected;
  }
  flush(): CapacityFlushResult {
    this.assertProfile(); const affected = new Set<string>(); let visitedRows = 0, encodedRows = 0;
    for (const dirty of this.db.prepare('SELECT * FROM capacity_meter_dirty ORDER BY table_name,row_key').all()) {
      validTable(dirty.table_name); const table = dirty.table_name, key = String(dirty.row_key);
      if (table === 'backup_job_extensions') throw new DomainError('CORRUPT_CAPACITY_CACHE', 'Pinned exports require their synthetic projection.');
      const source = this.#select.get(table)!.get(BigInt(key)); visitedRows++;
      if (this.update(table, key, source ? canonical(source) : undefined, affected)) encodedRows++;
    }
    for (const dirty of this.db.prepare('SELECT job_id FROM capacity_meter_extensions ORDER BY job_id').all()) {
      const jobId = String(dirty.job_id), job = this.db.prepare('SELECT project_id FROM jobs WHERE id=?').get(jobId);
      const source = job ? { job_id: jobId, project_id: String(job.project_id), payload: JSON.stringify(this.host.jobExtensions(String(job.project_id), jobId)) } : undefined;
      visitedRows++;
      if (this.update('backup_job_extensions', jobId, source, affected)) encodedRows++;
    }
    if (this.db.prepare(`SELECT 1 FROM capacity_meter_totals WHERE rows<0 OR frame_bytes<0 OR logical_bytes<0 OR stage_pages<0 OR oversized<0 OR oversized>rows
      OR (rows=0 AND (frame_bytes!=0 OR logical_bytes!=0 OR stage_pages!=0 OR oversized!=0)) LIMIT 1`).get())
      throw new DomainError('CORRUPT_CAPACITY_CACHE', 'Capacity totals are inconsistent.');
    this.db.exec('DELETE FROM capacity_meter_dirty; DELETE FROM capacity_meter_extensions; DELETE FROM capacity_meter_totals WHERE rows=0;');
    return { projects: [...affected].sort(), visitedRows, encodedRows };
  }
  /** Read inside the same consistent transaction as the project. Flush pending
   * writes first; this method never hides stale totals behind a successful read. */
  measure(projectId: string): ProjectCapacityMeasurement {
    this.assertProfile();
    if (this.db.prepare('SELECT 1 FROM capacity_meter_dirty LIMIT 1').get() || this.db.prepare('SELECT 1 FROM capacity_meter_extensions LIMIT 1').get())
      throw new DomainError('CAPACITY_CACHE_DIRTY', 'Flush changed rows before measuring project capacity.');
    if (!this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) throw new DomainError('PROJECT_NOT_FOUND', 'The project does not exist.');
    let frame = 0, logical = 0, rows = 0, pages = 0, oversized = 0;
    const tableRows: Partial<Record<BackupTable, number>> = {};
    for (const item of this.db.prepare('SELECT * FROM capacity_meter_totals WHERE project_id=?').all(projectId)) {
      validTable(item.table_name); tableRows[item.table_name] = Number(item.rows);
      frame += Number(item.frame_bytes); logical += Number(item.logical_bytes); rows += Number(item.rows); pages += Number(item.stage_pages); oversized += Number(item.oversized);
    }
    const envelope = reserveBackupEnvelope({ header: { type: 'header', format: BACKUP_BLOCK_FORMAT, schema: 24, backupId: '00000000-0000-0000-0000-000000000000',
      createdAt: Number.MAX_SAFE_INTEGER, projectId, archived: false, tables: [...BACKUP_TABLES] } });
    let oversizedFrameBound = 0;
    if (oversized) for (const row of this.db.prepare('SELECT logical_bytes FROM capacity_meter_rows WHERE project_id=? AND oversized=1').iterate(projectId))
      oversizedFrameBound += frameWorstCaseBytes(Number(row.logical_bytes));
    const largest = Number(this.db.prepare('SELECT COALESCE(MAX(logical_bytes),0) AS n FROM capacity_meter_rows WHERE project_id=?').get(projectId)!.n);
    return { profile: this.profile, projectId, rowFrameBytes: oversized ? null : frame, rowLogicalBytes: logical,
      archiveFrameUpperBytes: oversized ? null : frame + envelope.frameBytes, archiveLogicalUpperBytes: logical + envelope.logicalBytes,
      archiveFrameCapacityBytes: frame + envelope.frameBytes + oversizedFrameBound,
      rows, tableRows, oversizedRecords: oversized, maxRecordBytes: Math.max(largest,envelope.maxRecordBytes),
      stageOccupiedPageCredits: pages, stageBaselinePages: this.#stage.profile.baselinePages,
      stageTransientPages: this.#stage.profile.transient.candidatePages, stagingGuarantee: 'fresh-canonical-insert-only' };
  }
  /** Host-only future-row costing, using exactly the portable staging profile. */
  measureStageRow(table: BackupTable, row: BackupRow): number { return this.#stage.row(table, row).stagePages; }
  close(): void { this.#stage.close(); }
}
