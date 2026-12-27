import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import type { StatementSync } from 'node:sqlite';
import { DomainError } from '../core/validation.js';
import { BACKUP_TABLES } from '../backup/projection.js';
import type { BackupRow, BackupTable } from '../backup/projection.js';
import { STAGE_SCHEMA_STATEMENTS } from './stage-schema.js';

const SQLITE_VERSION = '3.53.4';
const SQLITE_SOURCE_ID = '2026-07-24 19:02:57 bf7c7f30031888f4e796e429ab3978879485813aaca6f641c7b33e4e09459bcc';
const NODE_VERSION = 'v26.10.0';
const COMPILE_OPTIONS_HASH = 'a1d094e45c2ac9c796e1728c92785bd5a6295cf14161e7f315edca0d76fee459';
const SCHEMA_HASH = '0717abeccbbec3a5acefade80b36c200ee2ce267269bed8f6a016b6260a55df1';
const STRUCTURE_HASH = '134c3ce3d7c68796d4e8478df5557399a972f24a961067104a3737f7658cb646';
const INSERT_PATH_HASH = 'e077dafc14f60d67f036fea63f1290aed595693a8eff2f96d8d303affa153eff';
const PAGE_SIZE = 4096;
const MAX_RECORD_BYTES = 1_000_000_000;
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalizedSql = (value: unknown) => typeof value === 'string' ? value.replace(/\s+/gu, ' ').trim() : null;
function fail(code: 'STAGE_PROFILE_UNSUPPORTED' | 'INVALID_STAGE_ROW' = 'STAGE_PROFILE_UNSUPPORTED'): never {
  throw new DomainError(code, code === 'INVALID_STAGE_ROW' ? 'Stage cost requires a canonical portable SQLite row.' : 'This database does not match the supported portable staging profile.');
}
type SqlValue = string | number | bigint | null;
interface Column { name: string; type: 'TEXT' | 'INTEGER'; notnull: number; pk: number; hidden: number; default: string | null }
interface IndexColumn { cid: number; name: string | null; desc: number; coll: string; key: number }
interface IndexShape { name: string; unique: number; origin: string; partial: number; columns: IndexColumn[]; expression: string | null }
interface TableShape { name: string; strict: number; wr: number; columns: Column[]; indexes: IndexShape[] }
interface Runtime { sqliteVersion: string; sqliteSourceId: string; compileOptionsHash: string; nodeVersion: string }

export interface StageCostProfile extends Runtime {
  version: 'sqlite-stage-cost-v1'; id: string; schemaHash: string; structureHash: string;
  insertPathHash: string;
  pageSize: 4096; encoding: 'UTF-8'; autoVacuum: 0; reservedBytes: 0;
  baselinePages: number; tables: number; indexes: number;
  /** Manually source-reviewed bound for a NEW canonical stage's main file.
   * Not a machine proof, live-DB size bound, or legacy migration guarantee. */
  transient: { status: 'source-reviewed'; candidatePages: 102; scope: 'fresh-canonical-insert-only'; evidence: 'stage-highwater-v23' };
}
export interface StageRowCost {
  /** Occupied-page credits only: excludes the once-per-stage baseline and transient bound. */
  stagePages: number; tablePayloadUpper: number; tableOverflowPages: number;
  indexes: { name: string; payloadUpper: number; overflowPages: number; stagePages: number }[];
}
export interface StageCostModel {
  readonly profile: StageCostProfile;
  readonly schemaStatements: readonly string[];
  row(table: BackupTable, row: BackupRow): StageRowCost;
  /** Recheck live structural schema after schema_version changes. Does not scan content. */
  assertCompatibleSchema(): void;
  close(): void;
}

/** Bound a SQLite record AFTER affinity, never an untyped JS submission.
 * Nine bytes cover each serial type and the header-length varint. */
export function sqliteRecordUpper(values: readonly SqlValue[]): number {
  if (!Array.isArray(values) || values.length > 2000) fail('INVALID_STAGE_ROW');
  let bytes = 9 * (values.length + 1);
  for (const value of values) {
    if (value === null) continue;
    if (typeof value === 'string') bytes += Buffer.byteLength(value, 'utf8');
    else if (typeof value === 'number' && Number.isFinite(value)) bytes += 8;
    else if (typeof value === 'bigint' && value >= -(1n << 63n) && value < (1n << 63n)) bytes += 8;
    else fail('INVALID_STAGE_ROW');
  }
  if (!Number.isSafeInteger(bytes) || bytes > MAX_RECORD_BYTES) fail('INVALID_STAGE_ROW');
  return bytes;
}

/** U=4096, no reserved bytes. Local payload is at least 489; overflow pages
 * contain at most 4092 payload bytes. This is an envelope, not exact packing. */
export function sqliteOverflowUpper(payload: number, kind: 'table' | 'index'): number {
  if (!Number.isSafeInteger(payload) || payload < 0 || payload > MAX_RECORD_BYTES || !['table', 'index'].includes(kind)) fail('INVALID_STAGE_ROW');
  return payload <= (kind === 'table' ? 4061 : 1002) ? 0 : Math.ceil((payload - 489) / 4092);
}

function runtime(db: DatabaseSync): Runtime {
  const value = db.prepare('SELECT sqlite_version() version,sqlite_source_id() source').get()!;
  if (value.version !== SQLITE_VERSION || value.source !== SQLITE_SOURCE_ID) fail();
  const options = db.prepare('PRAGMA compile_options').all().map(row => String(row.compile_options)).sort();
  const compileOptionsHash = hash(options);
  if (compileOptionsHash !== COMPILE_OPTIONS_HASH || process.version !== NODE_VERSION) fail();
  return { sqliteVersion: SQLITE_VERSION, sqliteSourceId: SQLITE_SOURCE_ID, compileOptionsHash, nodeVersion: process.version };
}

/** Commit the fixed schema before the caller starts its separate row transaction.
 * The page cap and file lifecycle remain with the caller. */
export function initializeCanonicalStageSchema(db: DatabaseSync): void {
  runtime(db);
  if (hash(STAGE_SCHEMA_STATEMENTS) !== SCHEMA_HASH || db.isTransaction
    || db.prepare("SELECT 1 FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' LIMIT 1").get()
    || Number(db.prepare('PRAGMA page_count').get()!.page_count) !== 0) fail();
  db.enableLoadExtension(false);
  db.exec("PRAGMA page_size=4096; PRAGMA encoding='UTF-8'; PRAGMA auto_vacuum=NONE;");
  // A file stage otherwise flushes a separate journal for every table and index.
  db.exec('BEGIN');
  try {
    for (const sql of STAGE_SCHEMA_STATEMENTS) db.exec(sql);
    db.exec('COMMIT');
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
  if (Number(db.prepare('PRAGMA page_size').get()!.page_size) !== PAGE_SIZE
    || db.prepare('PRAGMA encoding').get()!.encoding !== 'UTF-8'
    || Number(db.prepare('PRAGMA auto_vacuum').get()!.auto_vacuum) !== 0
    || db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' LIMIT 1").get()) fail();
  // The fixed SQLite build creates in-memory databases with nReserve=0.
  // For real files, also verify the persisted header before any row insertion.
  // The caller still owns exclusive-file creation and identity checks.
  const location = db.location();
  if (location) {
    const fd = openSync(location, 'r'), header = Buffer.alloc(100);
    try {
      if (readSync(fd, header, 0, header.length, 0) !== header.length
        || header.subarray(0, 16).toString('ascii') !== 'SQLite format 3\0'
        || header.readUInt16BE(16) !== PAGE_SIZE || header[20] !== 0) fail();
    } finally { closeSync(fd); }
  }
}

/** Check the exact deferred-FK ordinary INSERT programs used by production.
 * Hashing the complete programs fails closed on new write paths, conflict
 * policies, functions, roots or opcodes; this is not a blacklist heuristic.
 * CHECK-list ephemeral trees are outside the main-file bound. */
function reviewedInsertPaths(db: DatabaseSync): string {
  db.exec('PRAGMA foreign_keys=ON; BEGIN; PRAGMA defer_foreign_keys=ON;');
  try {
    const programs = BACKUP_TABLES.map(table => {
      const columns = db.prepare(`PRAGMA table_xinfo(${quote(table)})`).all();
      const sql = `INSERT INTO ${quote(table)}(${columns.map(column => quote(String(column.name))).join(',')}) VALUES (${columns.map(() => '?').join(',')})`;
      return { table, program: db.prepare(`EXPLAIN ${sql}`).all(...columns.map(() => null)) };
    });
    const fingerprint = hash(programs);
    if (fingerprint !== INSERT_PATH_HASH) fail();
    return fingerprint;
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); }
}

function tableShapes(db: DatabaseSync): TableShape[] {
  const tables = new Map(db.prepare('PRAGMA main.table_list').all().map(row => [row.name, row]));
  return BACKUP_TABLES.map(table => tableShape(db, table, tables.get(table)));
}

function tableShape(db: DatabaseSync, table: BackupTable, found: ReturnType<StatementSync['get']>): TableShape {
  if (!found || found.type !== 'table' || found.strict !== 1 || found.wr !== 0) fail();
  const columns = db.prepare(`PRAGMA table_xinfo(${quote(table)})`).all().map(row => {
    if (!['TEXT', 'INTEGER'].includes(String(row.type)) || Number(row.hidden) !== 0) fail();
    return { name: String(row.name), type: String(row.type) as Column['type'], notnull: Number(row.notnull), pk: Number(row.pk), hidden: Number(row.hidden), default: normalizedSql(row.dflt_value) };
  });
  const indexes = db.prepare(`PRAGMA index_list(${quote(table)})`).all().map(row => {
    const name = String(row.name);
    const parts = db.prepare(`PRAGMA index_xinfo(${quote(name)})`).all().map(part => {
      if (![0, 1].includes(Number(part.key)) || !['BINARY', 'NOCASE', 'RTRIM'].includes(String(part.coll))) fail();
      return { cid: Number(part.cid), name: part.name === null ? null : String(part.name), desc: Number(part.desc), coll: String(part.coll), key: Number(part.key) };
    });
    const sql = db.prepare("SELECT sql FROM sqlite_schema WHERE type='index' AND name=? AND tbl_name=?").get(name, table)?.sql;
    return { name, unique: Number(row.unique), origin: String(row.origin), partial: Number(row.partial), columns: parts,
      expression: parts.some(part => part.cid === -2) ? normalizedSql(sql) : null };
  }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
  // Live triggers may maintain local caches. None are copied into the fixed
  // canonical stage, so they do not change its per-row physical-storage cost.
  // This comparison is not a guarantee about live-database writes or triggers.
  for (const row of db.prepare(`PRAGMA foreign_key_list(${quote(table)})`).all()) if (!BACKUP_TABLES.includes(String(row.table) as BackupTable)) fail();
  return { name: table, strict: Number(found.strict), wr: Number(found.wr), columns, indexes };
}

const EXPRESSIONS: Readonly<Record<string, string>> = Object.freeze({
  billing_observations_by_generation: "json_extract(?,'$.generationId')",
  billing_observations_in_time: "json_extract(?,'$.observedAt')",
});

/** The model retains schema metadata and two prepared JSON projections only;
 * it never caches project rows, payload strings, or whole-index contents. */
export function createStageCostModel(db: DatabaseSync): StageCostModel {
  const environment = runtime(db), canonical = new DatabaseSync(':memory:');
  try {
    initializeCanonicalStageSchema(canonical);
    const expected = tableShapes(canonical);
    const structureHash = hash(expected), shapes = new Map(expected.map(shape => [shape.name, shape]));
    const baselinePages = Number(canonical.prepare('PRAGMA page_count').get()!.page_count);
    const indexes = expected.reduce((sum, shape) => sum + shape.indexes.length, 0);
    if (structureHash !== STRUCTURE_HASH || baselinePages !== 428 || expected.length !== 128 || indexes !== 277) fail();
    const insertPathHash = reviewedInsertPaths(canonical);
    const expressions = new Map<string, StatementSync>();
    for (const shape of expected) for (const index of shape.indexes) if (index.expression) {
      if (shape.name !== 'billing_observations' || !EXPRESSIONS[index.name] || index.columns.filter(part => part.cid === -2).length !== 1) fail();
      const statement = canonical.prepare(`SELECT ${EXPRESSIONS[index.name]} AS value`); statement.setReadBigInts(true); expressions.set(index.name, statement);
    }
    const version = db.prepare('PRAGMA schema_version'); let checkedVersion = -1, closed = false;
    function assertCompatibleSchema(): void {
      if (closed) fail();
      const current = Number(version.get()!.schema_version);
      if (current === checkedVersion) return;
      if (hash(tableShapes(db)) !== structureHash) fail();
      checkedVersion = current;
    }
    assertCompatibleSchema();
    const body = { version: 'sqlite-stage-cost-v1' as const, ...environment,
      schemaHash: SCHEMA_HASH, structureHash, insertPathHash, pageSize: PAGE_SIZE as 4096, encoding: 'UTF-8' as const, autoVacuum: 0 as const, reservedBytes: 0 as const,
      baselinePages, tables: expected.length, indexes,
      transient: { status: 'source-reviewed' as const, candidatePages: 102 as const, scope: 'fresh-canonical-insert-only' as const, evidence: 'stage-highwater-v23' as const } };
    const profile: StageCostProfile = { ...body, id: hash(body) };
    return {
      get profile() { return structuredClone(profile); }, schemaStatements: STAGE_SCHEMA_STATEMENTS,
      assertCompatibleSchema,
      row(table, row) {
        assertCompatibleSchema(); const shape = shapes.get(table); if (!shape) fail();
        if (!row || typeof row !== 'object' || Array.isArray(row) || ![Object.prototype, null].includes(Object.getPrototypeOf(row))
          || Object.keys(row).length !== shape.columns.length || shape.columns.some(column => !Object.hasOwn(row, column.name))) fail('INVALID_STAGE_ROW');
        const values = shape.columns.map(column => {
          const value = row[column.name];
          if (value === null) { if (column.notnull) fail('INVALID_STAGE_ROW'); return null; }
          if (column.type === 'TEXT' ? typeof value !== 'string' : typeof value !== 'number' || !Number.isSafeInteger(value)) fail('INVALID_STAGE_ROW');
          return value!;
        });
        const tablePayloadUpper = sqliteRecordUpper(values), tableOverflowPages = sqliteOverflowUpper(tablePayloadUpper, 'table');
        const indexes = shape.indexes.map(index => {
          const key: SqlValue[] = index.columns.map(column => {
            if (column.cid === -1) return Number.MAX_SAFE_INTEGER;
            if (column.cid === -2) {
              try { return expressions.get(index.name)!.get(row.payload!)!.value as SqlValue; } catch { fail('INVALID_STAGE_ROW'); }
            }
            if (column.cid < 0 || column.name === null || !Object.hasOwn(row, column.name)) fail();
            return row[column.name]!;
          });
          const payloadUpper = sqliteRecordUpper(key), overflowPages = sqliteOverflowUpper(payloadUpper, 'index');
          return { name: index.name, payloadUpper, overflowPages, stagePages: 1 + overflowPages };
        });
        return { stagePages: 2 + tableOverflowPages + indexes.reduce((sum, index) => sum + index.stagePages, 0), tablePayloadUpper, tableOverflowPages, indexes };
      },
      close() { if (!closed) { closed = true; canonical.close(); } },
    };
  } catch (error) { canonical.close(); throw error; }
}
