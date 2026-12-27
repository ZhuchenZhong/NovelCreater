import { DatabaseSync } from 'node:sqlite';
import { createHash, randomUUID } from 'node:crypto';
import { openSync, closeSync, readSync, writeSync, fsyncSync, statSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { isBackupFileSchema, PROJECT_BACKUP_SCHEMA_VERSION, type BackupFileSchema } from './format-version.js';
import { DomainError, hashText, hashPolicy, validateCandidateText, validatePolicy, validateDelta, validateDeltaTargets, validateReport, evaluateGate } from '../core/domain.js';
import type { Candidate, CanonEntry, CheckReport, Lease, NovelJob, SourceSpan } from '../core/types.js';
import { normalizeModelOutcome, validateModelBudget, validateModelMetadata } from '../core/model-usage.js';
import { parseSkillPackage } from '../extensions/skills.js';
import { validateMcpTransport, validateMcpToolDefinition } from '../extensions/persistence.js';
import type { JobExtensions, McpServerVersion } from '../extensions/types.js';
import { validateNarrativePlan } from '../narrative/planning.js';
import { validateNarrativeArchive } from './validate-narrative.js';
import { validateManuscriptArchive } from './validate-manuscript.js';
import { validateCanonArchive } from './validate-canon.js';
import { validateNetworkRevisionArchive } from '../network/revision.js';
import { validatePlanningCoverageArchive } from './validate-planning-coverage.js';
import { validateCreationArchive } from './validate-creation.js';
import { validateMaterialArchiveSchema, validateMaterialsArchive } from './validate-materials.js';
import { backupValidationDeadline, requireMaterialFileApi, verifyArchivedMaterials } from './document-validation.js';
import { requireImageTaskFileApi, verifyArchivedImageOutputs } from './validate-images.js';
import { validateImageTaskArchive } from '../images/persistence.js';
import { validateCoverArchive, COVER_PORTABLE_TABLES } from '../images/cover-persistence.js';
import { validateBookReviewArchive } from '../book-closure/task-persistence.js';
import { BOOK_REVIEW_EXECUTION_TABLES } from '../book-closure/execution-schema.js';
import { validateBookReviewExecutionArchive } from '../book-closure/execution-persistence.js';
import { BOOK_READER_TABLES } from '../book-closure/reader-schema.js';
import { validateBookReviewSynthesisArchive } from '../book-closure/synthesis-persistence.js';
import { BOOK_REVIEW_SYNTHESIS_TABLES } from '../book-closure/synthesis-schema.js';
import { BOOK_COMPLETION_TABLES, BOOK_COMPLETION_RETAINED_TABLES } from '../book-closure/completion-schema.js';
import { BOOK_INTENT_TABLES } from '../book-closure/intent-schema.js';
import { validateBookIntentArchive } from '../book-closure/intent-persistence.js';
import { BOOK_REPAIR_WORK_TABLES } from '../book-closure/repair-work-schema.js';
import { BOOK_REPAIR_WORK_EXECUTION_TABLES, BOOK_REPAIR_WORK_RETAINED_TABLES } from '../book-closure/repair-work-execution-schema.js';
import { validateBookRepairWorkArchive } from '../book-closure/repair-work-history.js';
import { validateBookCompletionArchive, restoreBookCompletions, pauseBookCompletionsForArchive } from '../book-closure/completion-persistence.js';
import { BOOK_REVIEW_TABLES } from '../book-closure/task-schema.js';
import { requireCoverFileApi, verifyArchivedCovers } from './validate-covers.js';
import { migrateLegacyCreationJobs } from '../creation/persistence.js';
import { withHistoryReplay } from '../core/history-replay.js';
import { MATERIAL_UPDATE_PORTABLE_TABLES, MATERIAL_UPDATE_RETAINED_TABLES } from '../creation/material-update-task-schema.js';
import { MATERIAL_APPLICATION_TABLES, MATERIAL_APPLICATION_RETAINED_TABLES } from '../creation/material-application-schema.js';
import { MATERIAL_APPLICATION_PLAN_PORTABLE_TABLES, MATERIAL_APPLICATION_PLAN_RETAINED_TABLES } from '../creation/material-application-plan-schema.js';
import { validateMaterialApplicationArchive, restoreMaterialApplications, pauseMaterialApplicationsForArchive } from '../creation/material-application-persistence.js';
import { replayMaterialImpactEvidence, type MaterialImpactEvidence } from '../creation/material-impact-evidence.js';
import { validateMaterialUpdateTaskArchive } from '../creation/material-update-task-persistence.js';
import { createMaterialUpdateReadHost } from '../creation/material-update-store-host.js';
import { validateMaterialApplicationPlanArchive } from '../creation/material-application-plan-persistence.js';
import { createMaterialApplicationPlanReadHost } from '../creation/material-application-plan-store-host.js';
import { MATERIAL_APPLICATION_ADOPTION_TABLES } from '../creation/material-application-adoption-schema.js';
import { validateMaterialApplicationAdoptions } from '../creation/material-application-adoption.js';
import { STRUCTURE_REVISION_TABLES } from '../narrative/structure-revision-schema.js';
import { STRUCTURE_WRITING_TABLES } from '../narrative/structure-writing-schema.js';
import { STRUCTURE_PLAN_PORTABLE_TABLES, STRUCTURE_PLAN_RETAINED_TABLES } from '../narrative/structure-plan-schema.js';
import { validateStructurePlanArchive, restoreStructurePlans, pauseStructurePlansForArchive } from '../narrative/structure-plan-persistence.js';
import { createStructurePlanReadHost } from '../narrative/structure-plan-store-host.js';
import { loadStructureRevisionWriter, validateStructureRevisionArchive } from '../narrative/structure-revision-persistence.js';
import { validateStructureWritingArchive } from '../narrative/structure-writing-persistence.js';
import { createStructureWritingArchiveHost } from './validate-structure-writing.js';
import { loadCreativeDesign } from '../creation/design-storage.js';
import { BillingPersistence } from '../billing/persistence.js';
import { billingHash } from '../billing/domain.js';
import type { BillingSnapshot, BillingObservation } from '../billing/types.js';
import { TemporalPersistence } from '../temporal/persistence.js';
import { applyTemporalDelta, applyTemporalEffect, isTemporalDelta } from '../temporal/domain.js';
import type { StateDelta, TemporalEffect } from '../temporal/types.js';
import { NetworkPersistence } from '../network/persistence.js';
import { applyNetworkDelta, applyNetworkEffect, isStoryStateDelta, normalizeStoryState } from '../network/domain.js';
import type { NetworkEffect, NetworkState } from '../network/types.js';
import { BACKUP_FORMAT, BACKUP_FILE_FORMAT, MAX_BACKUP_BYTES } from './types.js';
import { BACKUP_TABLES as TABLES, backupSelector as selector, portableBackupRow, type BackupTable as Table } from './projection.js';
import type { BackupFileMetadata, BackupFileOptions, BackupPreview, ConfigureRestoredJob, JobMcpRuntime, JobRecovery, ProjectRestoration, RestoreOptions, RestorePoint, RestoreResult } from './types.js';
import { StageLookup, stageRows } from './stage-rows.js';
import { decodeBackupFile } from './file-codec.js';
import type { BackupFileHeader, BackupFileReceipt } from './file-codec.js';
import { BACKUP_BLOCK_FORMAT, BACKUP_BLOCK_MAGIC, createBackupBlockWriter, decodeBackupBlockFile, publishBackupBlockFile } from './block-codec.js';
import type { BackupBlockHeader, BackupBlockReceipt } from './block-codec.js';
import { captureOwnedBackupFile, type OwnedBackupFile } from './owned-file.js';
import { initializeCanonicalStageSchema } from '../capacity/stage-cost.js';
import { validateReceivedSubmissionArchive } from '../submissions/persistence.js';

export const BACKUP_SCHEMA = `
CREATE TABLE IF NOT EXISTS policy_versions (
 project_id TEXT NOT NULL REFERENCES projects(id), hash TEXT NOT NULL, payload TEXT NOT NULL,
 PRIMARY KEY(project_id,hash)
) STRICT;
CREATE TABLE IF NOT EXISTS backup_project_state (
 project_id TEXT PRIMARY KEY REFERENCES projects(id), archived INTEGER NOT NULL CHECK(archived IN (0,1)),
 generation INTEGER NOT NULL, restored_at INTEGER, backup_id TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS backup_job_extensions (
 job_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, payload TEXT NOT NULL,
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS backup_job_recovery (
 job_id TEXT PRIMARY KEY, project_id TEXT NOT NULL, original_connection_id TEXT, configured INTEGER NOT NULL CHECK(configured IN (0,1)),
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS backup_mcp_bindings (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, job_id TEXT NOT NULL, source_server_id TEXT NOT NULL,
 payload TEXT NOT NULL, created_at INTEGER NOT NULL,
 FOREIGN KEY(job_id,project_id) REFERENCES jobs(id,project_id)
) STRICT;
CREATE TABLE IF NOT EXISTS backup_mcp_heads (
 job_id TEXT NOT NULL REFERENCES jobs(id), source_server_id TEXT NOT NULL, binding_id TEXT NOT NULL REFERENCES backup_mcp_bindings(id),
 PRIMARY KEY(job_id,source_server_id)
) STRICT;
CREATE TABLE IF NOT EXISTS backup_restore_points (
 id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, created_at INTEGER NOT NULL,
 chapters INTEGER NOT NULL, hash TEXT NOT NULL, payload TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS backup_restore_point_files (
 point_id TEXT PRIMARY KEY REFERENCES backup_restore_points(id), bytes INTEGER NOT NULL,
 logical_bytes INTEGER NOT NULL, chunks INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS backup_restore_point_chunks (
 point_id TEXT NOT NULL REFERENCES backup_restore_point_files(point_id), sequence INTEGER NOT NULL,
 data BLOB NOT NULL, PRIMARY KEY(point_id,sequence)
) STRICT;
INSERT OR IGNORE INTO policy_versions SELECT id,policy_hash,policy FROM projects;
`;

type Value = string | number | null;
type Row = Record<string, Value>;
const MANUSCRIPT_TABLES = new Set<string>(['manuscript_sources', 'manuscript_sections', 'manuscript_import_jobs', 'manuscript_candidates']);
const CANON_TABLES = new Set<string>(['canon_read_scopes', 'canon_reads', 'canon_candidate_reads', 'canon_report_reads', 'canon_plan_reads']);
const TEMPORAL_TABLES = new Set<string>(['temporal_interpretations', 'temporal_bindings']);
const CREATION_TABLES = new Set<string>(['creation_projects', 'creation_versions', 'creation_jobs']);
const BILLING_TABLES = new Set<string>(['billing_requests', 'billing_observations']);
const IMAGE_TABLES = new Set<string>(['image_tasks', 'image_attempts', 'image_briefs', 'image_reviews', 'image_deliveries',
  'image_received_outputs', 'image_asset_bytes', 'image_bindings']);
const RETAINED_IMAGE_TABLES = new Set<string>(['image_received_outputs', 'image_asset_bytes']);
const RETAINED_BOOK_TABLES = new Set<string>(['book_review_received_outputs', ...BOOK_REPAIR_WORK_RETAINED_TABLES]);
const APPLICATION_TABLES = new Set<string>(MATERIAL_APPLICATION_TABLES);
const RETAINED_APPLICATION_TABLES = new Set<string>(MATERIAL_APPLICATION_RETAINED_TABLES);
const MATERIAL_APPLICATION_PLAN_TABLES = new Set<string>(MATERIAL_APPLICATION_PLAN_PORTABLE_TABLES);
const RETAINED_MATERIAL_APPLICATION_PLAN_TABLES = new Set<string>(MATERIAL_APPLICATION_PLAN_RETAINED_TABLES);
const MATERIAL_APPLICATION_ADOPTION_SET = new Set<string>(MATERIAL_APPLICATION_ADOPTION_TABLES);
const RETAINED_STRUCTURE_PLAN_TABLES = new Set<string>(STRUCTURE_PLAN_RETAINED_TABLES);
const MATERIAL_UPDATE_TABLES = new Set<string>(MATERIAL_UPDATE_PORTABLE_TABLES);
const RETAINED_MATERIAL_UPDATE_TABLES = new Set<string>(MATERIAL_UPDATE_RETAINED_TABLES);
const REPAIR_WORK_TABLES = new Set<string>([...BOOK_REPAIR_WORK_EXECUTION_TABLES, ...BOOK_REPAIR_WORK_TABLES]);
const RETAINED_COMPLETION_TABLES = new Set<string>(BOOK_COMPLETION_RETAINED_TABLES);
const MATERIAL_TABLES = new Set<string>(['material_blobs', 'material_versions', 'material_read_scopes', 'material_reads']);
type ArchiveSchema = 7 | 8 | BackupFileSchema;
/** Validate historical columns before adapting to current staging. Defaults do
 * not rewrite any original V1 payload, hash, request, raw output or bill. */
const archiveColumns = (table: Table, schema: ArchiveSchema, columns: string[]): string[] =>
  table === 'material_reads' && schema < 17 ? columns.filter(column => column !== 'request_anchor')
    : table === 'book_repair_work_passes' && schema < 36 ? columns.filter(column => column !== 'attempt')
    : table === 'revision_jobs' && schema < 37 ? columns.filter(column => column !== 'network_source_hash')
    : table === 'material_applications' && schema < 44 ? columns.filter(column => !['lease_token', 'lease_until'].includes(column))
    : table === 'creation_jobs' && schema < 45 ? columns.filter(column => column !== 'design_ref') : columns;
function adaptArchiveRow(table: Table, schema: ArchiveSchema, row: Row): Row {
  return table === 'material_reads' && schema < 17 ? { ...row, request_anchor: null }
    : table === 'book_repair_work_passes' && schema < 36 ? { ...row, attempt: 0 }
    : table === 'revision_jobs' && schema < 37 ? { ...row, network_source_hash: null }
    : table === 'material_applications' && schema < 44 ? { ...row, lease_token: null, lease_until: null }
    : table === 'creation_jobs' && schema < 45 ? { ...row, design_ref: null } : row;
}
const schemaTables = (schema: ArchiveSchema): Table[] => TABLES.filter(table => (schema !== 7 || !MANUSCRIPT_TABLES.has(table))
  && (schema >= 9 || !CANON_TABLES.has(table)) && (schema >= 10 || !TEMPORAL_TABLES.has(table)) && (schema >= 11 || table !== 'network_changes')
  && (schema >= 12 || !CREATION_TABLES.has(table)) && (schema >= 13 || !BILLING_TABLES.has(table))
  && (schema >= 14 || !MATERIAL_TABLES.has(table)) && (schema >= 15 || table !== 'material_extractions')
  && (schema >= 16 || !['material_image_views', 'material_images'].includes(table))
  && (schema >= 17 || table !== 'material_image_deliveries') && (schema >= 18 || table !== 'received_model_submissions')
  && (schema >= 19 || !IMAGE_TABLES.has(table)) && (schema >= 20 || !(COVER_PORTABLE_TABLES as readonly string[]).includes(table))
  && (schema >= 21 || table !== 'planning_coverage_receipts')
  && (schema >= 23 || !(BOOK_REVIEW_TABLES as readonly string[]).includes(table))
  && (schema >= 24 || !(BOOK_REVIEW_EXECUTION_TABLES as readonly string[]).includes(table))
  && (schema >= 25 || !(BOOK_REVIEW_SYNTHESIS_TABLES as readonly string[]).includes(table))
  && (schema >= 29 || !(BOOK_COMPLETION_TABLES as readonly string[]).includes(table))
  && (schema >= 30 || !(BOOK_INTENT_TABLES as readonly string[]).includes(table))
  && (schema >= 33 || !REPAIR_WORK_TABLES.has(table))
  && (schema >= 41 || !MATERIAL_UPDATE_TABLES.has(table))
  && (schema >= 42 || !APPLICATION_TABLES.has(table))
  && (schema >= 43 || table !== 'material_application_evidence')
  && (schema >= 44 || !MATERIAL_APPLICATION_PLAN_TABLES.has(table))
  && (schema >= 45 || !MATERIAL_APPLICATION_ADOPTION_SET.has(table))
  && (schema >= 49 || !(BOOK_READER_TABLES as readonly string[]).includes(table))
  && (schema >= 50 || !(STRUCTURE_REVISION_TABLES as readonly string[]).includes(table))
  && (schema >= 51 || (table !== 'structure_revision_writers' && !(STRUCTURE_WRITING_TABLES as readonly string[]).includes(table)))
  && (schema >= 52 || !(STRUCTURE_PLAN_PORTABLE_TABLES as readonly string[]).includes(table)));
interface Archive {
  format: typeof BACKUP_FORMAT; schema: ArchiveSchema; backupId: string; createdAt: number; projectId: string;
  archived: boolean; rows: Record<Table, Row[]>; hash: string;
}
interface ScratchFile { path: string; ownedFile?: OwnedBackupFile }
interface FileStage { db: DatabaseSync; file: ScratchFile; archive: Archive; receipt: BackupFileReceipt | BackupBlockReceipt | null; bytes: number }
interface PreparedPoint { file: ScratchFile; fingerprint: string; metadata: BackupFileMetadata; title: string; chapters: number }
interface Host {
  now(): number;
  transaction<T>(operation: () => T, read?: boolean, requireCapacityFit?: boolean): T;
  /** Automatic recovery points must themselves fit the portable restore limits. */
  assertRecoveryPointCapacity(projectId: string): void;
  getJob(projectId: string, jobId: string): NovelJob;
  getJobExtensions(projectId: string, jobId: string): JobExtensions;
  getMcpServer(id: string): { enabled: boolean; currentVersionId: string; version: McpServerVersion };
  assertLease(lease: Lease): NovelJob;
  event(projectId: string, jobId: string, type: string, data: Record<string, unknown>): void;
  onRestoreStage(stage: 'before-commit' | 'after-commit'): void;
}
function fail(code = 'INVALID_BACKUP', message = 'The project backup failed validation.'): never { throw new DomainError(code, message); }
function sqliteFull(error: unknown): boolean {
  const value = error as { code?: string; errcode?: number };
  return value?.code === 'ERR_SQLITE_ERROR' && typeof value.errcode === 'number' && (value.errcode & 0xff) === 13;
}
function assert(condition: unknown): asserts condition { if (!condition) fail(); }
const parse = <T = Record<string, unknown>>(text: Value): T => JSON.parse(String(text)) as T;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
function exact(value: unknown, keys: readonly string[]): asserts value is Record<string, unknown> {
  assert(object(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}
const text = (value: unknown, max = 200): value is string => typeof value === 'string' && !!value.trim() && value.length <= max && !/[\u0000\ud800-\udfff]/u.test(value);
const integer = (value: unknown, min = 0): value is number => Number.isSafeInteger(value) && Number(value) >= min;
const resourceId = (value: unknown): value is string => text(value) && !/[\s/\\\u0000-\u001f\u007f]/u.test(value);
const incrementable = (value: unknown): value is number => integer(value) && value < Number.MAX_SAFE_INTEGER;
const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value);
/** Stable hashing includes original text bytes; never normalize prose or line endings. */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  if (object(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stable(value[key])}`).join(',')}}`;
  return JSON.stringify(value);
}
function toolShape(tool: McpServerVersion['tools'][number]) {
  return { name: tool.name, description: tool.description ?? '', inputSchema: tool.inputSchema,
    ...(tool.outputSchema !== undefined ? { outputSchema: tool.outputSchema } : {}), ...(tool.annotations ? { annotations: tool.annotations } : {}) };
}
function compatible(source: McpServerVersion, target: McpServerVersion): boolean {
  return source.tools.every(tool => target.tools.some(current => current.name === tool.name && stable(toolShape(current)) === stable(toolShape(tool))));
}

/** Portable rows only. The archive contains no SQL, external files or executable import hooks. */
export class BackupPersistence {
  constructor(private readonly db: DatabaseSync, private readonly host: Host) {}

  getProjectArchiveState(projectId: string) {
    this.requireProject(projectId);
    return { archived: !!this.db.prepare('SELECT archived FROM backup_project_state WHERE project_id=?').get(projectId)?.archived };
  }
  assertAvailable(projectId: string): void { if (this.getProjectArchiveState(projectId).archived) fail('PROJECT_ARCHIVED', 'Restore the archived project before writing.'); }
  private bookReviewEvent(projectId: string, taskId: string, type: string, data: Record<string, unknown>): void {
    const sequence = Number(this.db.prepare('SELECT COALESCE(MAX(sequence),0)+1 AS n FROM book_review_events WHERE task_id=?').get(taskId)!.n);
    assert(integer(sequence, 1));
    this.db.prepare('INSERT INTO book_review_events VALUES(?,?,?,?,?,?)').run(projectId, taskId, sequence, type, stable(data), this.host.now());
  }
  private requireProject(projectId: string): Row {
    const row = this.db.prepare('SELECT * FROM projects WHERE id=?').get(projectId);
    if (!row) fail('PROJECT_NOT_FOUND', 'The project does not exist.');
    return row as Row;
  }
  getRestorationState(projectId: string): Omit<ProjectRestoration, 'fingerprint'> {
    this.requireProject(projectId);
    const row = this.db.prepare('SELECT * FROM backup_project_state WHERE project_id=?').get(projectId);
    return { generation: Number(row?.generation ?? 0), restoredAt: row?.restored_at == null ? null : Number(row.restored_at), backupId: row?.backup_id == null ? null : String(row.backup_id) };
  }
  getRestoration(projectId: string): ProjectRestoration {
    return this.host.transaction(() => ({ ...this.getRestorationState(projectId), fingerprint: this.fingerprint(projectId) }), true);
  }
  /** Caller already owns the write transaction. */
  assertProjectFingerprint(projectId: string, expected: string): void {
    if (!hash(expected) || this.fingerprint(projectId) !== expected) fail('BACKUP_CONFLICT', 'The project changed after preview.');
  }
  private rows(projectId: string): Record<Table, Row[]> {
    let bytes = 0;
    const output = Object.fromEntries(TABLES.map(table => [table, []])) as unknown as Record<Table, Row[]>;
    for (const table of TABLES) for (const row of this.db.prepare(`SELECT * FROM ${table} WHERE ${selector(table)} ORDER BY rowid`).iterate(projectId)) {
      bytes += Buffer.byteLength(JSON.stringify(row));
      if (bytes > MAX_BACKUP_BYTES) fail('BACKUP_TOO_LARGE');
      output[table].push(row as Row);
    }
    return output;
  }
  private fingerprint(projectId: string): string {
    this.requireProject(projectId);
    const digest = createHash('sha256');
    for (const table of TABLES) {
      digest.update(`${table}\n`);
      for (const row of this.db.prepare(`SELECT * FROM ${table} WHERE ${selector(table)} ORDER BY rowid`).iterate(projectId)) digest.update(stable(row) + '\n');
    }
    digest.update(stable(this.db.prepare('SELECT * FROM backup_project_state WHERE project_id=?').get(projectId) ?? null));
    return digest.digest('hex');
  }
  private archive(projectId: string): Archive {
    this.requireProject(projectId);
    const rows = this.rows(projectId);
    // Live leases/settlement capabilities are not portable data.
    for (const table of TABLES) rows[table] = rows[table].map(row => portableBackupRow(table, row));
    let bytes = TABLES.filter(table => table !== 'backup_job_extensions').reduce((total, table) => total + rows[table].reduce((sum, row) => sum + Buffer.byteLength(JSON.stringify(row)), 0), 0);
    rows.backup_job_extensions = [];
    for (const job of rows.jobs) {
      const row = { job_id: job.id!, project_id: projectId, payload: JSON.stringify(this.host.getJobExtensions(projectId, String(job.id))) };
      bytes += Buffer.byteLength(JSON.stringify(row)); if (bytes > MAX_BACKUP_BYTES) fail('BACKUP_TOO_LARGE'); rows.backup_job_extensions.push(row);
    }
    const data = { format: BACKUP_FORMAT, schema: PROJECT_BACKUP_SCHEMA_VERSION, backupId: randomUUID(), createdAt: this.host.now(), projectId,
      archived: this.getProjectArchiveState(projectId).archived, rows };
    return { ...data, hash: hashText(stable(data)) };
  }
  private encode(archive: Archive): string {
    const encoded = JSON.stringify(archive);
    if (Buffer.byteLength(encoded) > MAX_BACKUP_BYTES) fail('BACKUP_TOO_LARGE', 'The project exceeds the portable backup size limit.');
    return encoded;
  }
  exportProjectBackup(projectId: string): string { return this.host.transaction(() => this.encode(this.archive(projectId)), true); }

  private checkSignal(options: BackupFileOptions): void {
    if (options.signal?.aborted) fail('BACKUP_CANCELLED', 'The backup operation was cancelled before commit.');
  }
  private scratch(options: BackupFileOptions, suffix: string): ScratchFile {
    assert(object(options) && typeof options.scratchDirectory === 'string');
    const directory = resolve(options.scratchDirectory);
    if (!statSync(directory).isDirectory()) fail('BACKUP_IO_ERROR');
    return { path: join(directory, `novel-backup-${randomUUID()}${suffix}`) };
  }
  private removeFile(file: ScratchFile): void { file.ownedFile?.remove(); }
  /** No await occurs in this read transaction. All records are compressed under
   * the metered profile before publication starts or the snapshot can change. */
  private spoolProject(projectId: string, spool: ScratchFile, options: BackupFileOptions, withFingerprint = false) {
    return this.host.transaction(() => {
      this.checkSignal(options); const project = this.requireProject(projectId);
      if (withFingerprint) this.host.assertRecoveryPointCapacity(projectId);
      const header: BackupBlockHeader = { type: 'header', format: BACKUP_BLOCK_FORMAT, schema: PROJECT_BACKUP_SCHEMA_VERSION,
        backupId: randomUUID(), createdAt: this.host.now(), projectId,
        archived: this.getProjectArchiveState(projectId).archived, tables: [...TABLES] };
      const writer = createBackupBlockWriter(spool.path, header, { signal: options.signal, onOwnedFile: options.onOwnedFile }); spool.ownedFile = writer.ownedFile;
      try {
        for (const table of TABLES) {
          if (table === 'backup_job_extensions') {
            for (const job of this.db.prepare('SELECT id FROM jobs WHERE project_id=? ORDER BY rowid').iterate(projectId)) {
              this.checkSignal(options);
              writer.write(table, { job_id: String(job.id), project_id: projectId, payload: JSON.stringify(this.host.getJobExtensions(projectId, String(job.id))) });
            }
          } else for (const source of this.db.prepare(`SELECT * FROM ${table} WHERE ${selector(table)} ORDER BY rowid`).iterate(projectId)) {
            this.checkSignal(options);
            writer.write(table, portableBackupRow(table, source as Row));
          }
        }
        const receipt = writer.finish();
        return { header, receipt, title: String(project.title), chapters: Number(project.chapter_count), fingerprint: withFingerprint ? this.fingerprint(projectId) : null };
      } catch (error) { try { writer.abort(); } catch { /* Preserve the original export failure. */ } throw error; }
    }, true);
  }
  async exportProjectBackupFile(projectId: string, destination: string, options: BackupFileOptions): Promise<BackupFileMetadata> {
    const spool = this.scratch(options, '.blocks');
    try {
      const { header, receipt } = this.spoolProject(projectId, spool, options);
      await publishBackupBlockFile(spool.path, destination, receipt, { signal: options.signal, sourceOwnedFile: spool.ownedFile!, onOwnedFile: options.onOwnedFile });
      return { format: BACKUP_BLOCK_FORMAT, backupId: header.backupId, projectId, createdAt: header.createdAt,
        bytes: receipt.bytes, logicalBytes: receipt.logicalBytes, hash: receipt.hash };
    } finally { this.removeFile(spool); }
  }
  private validateFileHeader(header: BackupFileHeader | BackupBlockHeader): void {
    exact(header, ['type', 'format', 'schema', 'backupId', 'createdAt', 'projectId', 'archived', 'tables']);
    assert(header.type === 'header' && [BACKUP_FILE_FORMAT, BACKUP_BLOCK_FORMAT].includes(header.format) && isBackupFileSchema(header.schema)
      && resourceId(header.backupId) && resourceId(header.projectId) && integer(header.createdAt) && typeof header.archived === 'boolean'
      && stable(header.tables) === stable(schemaTables(header.schema)));
  }
  private validateFileRow(table: Table, row: Row, projectId: string, columns: string[]): void {
    exact(row, columns);
    assert(Object.values(row).every(value => value === null || typeof value === 'string' || integer(value)));
    if (Object.hasOwn(row, 'project_id')) assert(row.project_id === projectId);
    if (table === 'projects') assert(row.id === projectId);
    if (['jobs', 'candidates', 'narrative_contexts', 'model_requests', 'extension_calls', 'manuscript_sources', 'canon_read_scopes', 'canon_reads'].includes(table)) assert(resourceId(row.id));
    if (table === 'extension_calls' && row.artifact_id !== null) assert(resourceId(row.artifact_id));
    if (table === 'jobs' || table === 'image_tasks' || table === 'book_review_tasks' || table === 'material_update_tasks' || table === 'structure_plan_tasks') assert(row.lease_token === null && row.lease_until === null);
    if (table === 'material_applications' && columns.includes('lease_token')) assert(row.lease_token === null && row.lease_until === null);
    if (['model_requests', 'extension_calls', 'canon_read_scopes', 'creation_versions', 'material_read_scopes', 'structure_writing_scopes'].includes(table)) assert(row.owner_token === 'backup-owner-removed' && row.owner_fence === 0);
  }
  private createFileStage(file: ScratchFile, options: BackupFileOptions): DatabaseSync {
    // Exclusive ownership is established before SQLite opens the path.
    const fd = openSync(file.path, 'wx', 0o600);
    try { file.ownedFile = captureOwnedBackupFile(file.path, fd, options.onOwnedFile); file.ownedFile.assertCurrent(fd); } finally { closeSync(fd); }
    file.ownedFile.assertCurrent();
    const stage = new DatabaseSync(file.path);
    try {
      file.ownedFile.assertCurrent();
      this.initializeStage(stage);
      file.ownedFile.assertCurrent(); return stage;
    } catch (error) { stage.close(); throw error; }
  }
  private initializeStage(stage: DatabaseSync): void {
    // This fixed portable-only inventory also defines capacity accounting. Never
    // copy live cache tables, triggers, or caller-installed DDL into an archive stage.
    initializeCanonicalStageSchema(stage);
    stage.exec('PRAGMA journal_mode=DELETE; PRAGMA cache_size=-8192; PRAGMA temp_store=FILE; PRAGMA foreign_keys=ON;');
    assert(Number(stage.prepare('PRAGMA max_page_count=524288').get()!.max_page_count) === 524288);
    stage.exec('BEGIN; PRAGMA defer_foreign_keys=ON;');
  }
  private async stageFile(path: string, options: BackupFileOptions): Promise<FileStage> {
    this.checkSignal(options);
    options.sourceOwnedFile?.assertCurrent();
    const stagePath = this.scratch(options, '.sqlite'); let stage: DatabaseSync | undefined, input: FileHandle | undefined;
    try {
      input = await open(path, 'r'); options.sourceOwnedFile?.assertCurrent(input.fd);
      const sourceStat = await input.stat(), bytes = sourceStat.size; assert(sourceStat.isFile());
      if (bytes > MAX_BACKUP_BYTES) fail('BACKUP_TOO_LARGE');
      stage = this.createFileStage(stagePath, options);
      const magic = Buffer.alloc(Buffer.byteLength(BACKUP_BLOCK_MAGIC, 'ascii'));
      for (let offset = 0; offset < magic.length;) {
        this.checkSignal(options); const part = await input.read(magic, offset, magic.length - offset, offset);
        if (!part.bytesRead) break; offset += part.bytesRead;
      }
      options.sourceOwnedFile?.assertCurrent(input.fd);
      let archive: Archive, receipt: BackupFileReceipt | BackupBlockReceipt | null = null;
      if (magic.equals(Buffer.from(BACKUP_BLOCK_MAGIC, 'ascii')) || (magic[0] === 0x1f && magic[1] === 0x8b)) {
        let header: BackupFileHeader | BackupBlockHeader | undefined;
        const columns = new Map(TABLES.map(table => [table, stage!.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name))]));
        const inserts = new Map(TABLES.map(table => { const keys = columns.get(table)!; return [table, stage!.prepare(`INSERT INTO ${table}(${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`)]; }));
        const callbacks = { signal: options.signal, sourceOwnedFile: options.sourceOwnedFile,
          onHeader: (value: BackupFileHeader | BackupBlockHeader) => { this.validateFileHeader(value); header = value; },
          onRow: (name: string, row: Row) => {
            this.checkSignal(options); assert(header && TABLES.includes(name as Table)); const table = name as Table, keys = columns.get(table)!;
            this.validateFileRow(table, row, header.projectId, archiveColumns(table, header.schema, keys));
            const adapted = adaptArchiveRow(table, header.schema, row);
            try { inserts.get(table)!.run(...keys.map(key => adapted[key]!)); }
            catch (error) {
              // A correctly decoded row can still violate this schema (for
              // example duplicate primary keys). It is invalid archive data,
              // not a failure to read the compressed file. Preserve real I/O
              // errors for the codec's separate failure classification.
              const sqlite = error as { code?: string; errcode?: number };
              if (sqliteFull(error)) fail('BACKUP_TOO_LARGE', 'Backup exceeds the temporary database capacity.');
              if (sqlite.code === 'ERR_SQLITE_ERROR' && typeof sqlite.errcode === 'number' && (sqlite.errcode & 0xff) === 19) fail();
              throw error;
            }
          },
        };
        receipt = magic.equals(Buffer.from(BACKUP_BLOCK_MAGIC, 'ascii')) ? await decodeBackupBlockFile(input, callbacks) : await decodeBackupFile(input, callbacks);
        assert(header);
        if (header.schema < 12) migrateLegacyCreationJobs(stage);
        archive = { format: BACKUP_FORMAT, schema: header.schema, backupId: header.backupId, createdAt: header.createdAt, projectId: header.projectId, archived: header.archived,
          rows: stageRows(stage, TABLES) as Record<Table, Row[]>, hash: receipt.contentHash };
      } else {
        // Legacy whole-JSON input keeps its original bounded compatibility path.
        const text = new TextDecoder('utf-8', { fatal: true }).decode(await input.readFile()); options.sourceOwnedFile?.assertCurrent(input.fd);
        const legacy = this.decode(text); this.insertRows(stage, legacy.rows);
        archive = { ...legacy, rows: stageRows(stage, TABLES) as Record<Table, Row[]> };
      }
      this.checkSignal(options);
      assert(archive.rows.projects.length === 1);
      if (Number(stage.prepare('PRAGMA page_count').get()!.page_count) * Number(stage.prepare('PRAGMA page_size').get()!.page_size) > 2_147_483_648) fail('BACKUP_TOO_LARGE');
      assert(stage.prepare('PRAGMA foreign_key_check').all().length === 0);
      validateMaterialArchiveSchema(stage, archive.projectId, archive.schema);
      const deadline = backupValidationDeadline(options);
      const materials = await verifyArchivedMaterials(stage, archive.projectId, options, deadline);
      const images = await verifyArchivedImageOutputs(stage, archive.projectId, options, deadline);
      const covers = await verifyArchivedCovers(stage, archive.projectId, options, deadline);
      const validationDb = stage;
      withHistoryReplay(validationDb, () => {
        this.validateContent(validationDb, archive, materials, images, covers);
        validateCanonArchive(validationDb, archive.projectId); validatePlanningCoverageArchive(validationDb, archive.projectId, archive.schema);
      });
      this.checkSignal(options);
      options.sourceOwnedFile?.assertCurrent(input.fd);
      stagePath.ownedFile!.assertCurrent(); stage.exec('COMMIT'); stagePath.ownedFile!.assertCurrent();
      return { db: stage, file: stagePath, archive, receipt, bytes };
    } catch (error) {
      // SQLITE_FULL may already have rolled back the whole transaction.
      try { if (stage?.isTransaction) stage.exec('ROLLBACK'); } catch { /* Preserve the initiating error. */ }
      try { stage?.close(); } catch { /* Preserve the validation failure. */ }
      try { this.removeFile(stagePath); } catch { /* Preserve the validation failure. */ }
      if (sqliteFull(error)) fail('BACKUP_TOO_LARGE', 'Backup exceeds the temporary database capacity.');
      if (error instanceof DomainError) throw error;
      return fail();
    } finally { await input?.close().catch(() => undefined); }
  }
  private closeFileStage(stage: FileStage): void { try { stage.db.close(); } finally { this.removeFile(stage.file); } }
  async inspectProjectBackupFile(path: string, options: BackupFileOptions): Promise<BackupPreview> {
    const stage = await this.stageFile(path, options);
    try {
      const { archive } = stage, r = archive.rows, p = r.projects[0]!;
      return { format: stage.receipt ? stage.receipt.header.format : BACKUP_FORMAT, backupId: archive.backupId, createdAt: archive.createdAt,
        project: { id: archive.projectId, title: String(p.title), chapters: Number(p.chapter_count), canonRevision: Number(p.canon_revision) },
        counts: { jobs: r.jobs.length, candidates: r.candidates.length, reports: r.reports.length, plans: r.narrative_plans.length, modelRequests: r.model_requests.length, extensionCalls: r.extension_calls.length },
        bytes: stage.bytes, ...(stage.receipt ? { logicalBytes: stage.receipt.logicalBytes } : {}),
        target: this.db.prepare('SELECT id FROM projects WHERE id=?').get(archive.projectId) ? this.getRestoration(archive.projectId) : null,
        warnings: this.warnings(archive) };
    } finally { this.closeFileStage(stage); }
  }
  private async preparePoint(projectId: string, restore: RestoreOptions, options: BackupFileOptions): Promise<PreparedPoint | null> {
    if (!this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(projectId)) return null;
    if (restore.mode !== 'replace') fail('BACKUP_PROJECT_CONFLICT');
    if (!hash(restore.expectedProjectFingerprint)) fail('BACKUP_CONFLICT');
    const spool = this.scratch(options, '.point.blocks'), path = this.scratch(options, '.point.novelbackup');
    try {
      const source = this.spoolProject(projectId, spool, options, true);
      if (source.fingerprint !== restore.expectedProjectFingerprint) fail('BACKUP_CONFLICT');
      const { receipt } = source;
      path.ownedFile = await publishBackupBlockFile(spool.path, path.path, receipt, { signal: options.signal, sourceOwnedFile: spool.ownedFile!, onOwnedFile: options.onOwnedFile });
      return { file: path, fingerprint: source.fingerprint!, title: source.title, chapters: source.chapters,
        metadata: { format: BACKUP_BLOCK_FORMAT, backupId: source.header.backupId, projectId, createdAt: source.header.createdAt,
          bytes: receipt.bytes, logicalBytes: receipt.logicalBytes, hash: receipt.hash } };
    } catch (error) { try { this.removeFile(path); } catch { /* Preserve the preparation failure. */ } throw error; }
    finally { this.removeFile(spool); }
  }
  async restoreProjectBackupFile(path: string, restore: RestoreOptions, options: BackupFileOptions): Promise<RestoreResult> {
    assert(object(restore) && ['import', 'replace'].includes(restore.mode) && Object.keys(restore).every(key => ['mode', 'expectedProjectFingerprint'].includes(key)));
    const stage = await this.stageFile(path, options); let point: PreparedPoint | null = null;
    let committed = false, failed = false, failure: unknown, result: RestoreResult | undefined;
    try {
      point = await this.preparePoint(stage.archive.projectId, restore, options); this.checkSignal(options);
      // There is no await from this final cancellation guard through COMMIT.
      // Once committed, a late cancellation must not masquerade as a rollback.
      result = this.host.transaction(() => {
        this.checkSignal(options); const restored = this.restore(stage.archive, restore, point ?? undefined,
          stage.db.prepare('SELECT * FROM events ORDER BY sequence').iterate() as Iterable<Row>);
        this.host.onRestoreStage('before-commit'); return restored;
      }, false, true);
      committed = true; this.host.onRestoreStage('after-commit');
    } catch (error) { failed = true; failure = error; }
    // Attempt each owned cleanup independently, without hiding the original
    // validation/transaction failure. A post-COMMIT error is never a rollback.
    for (const cleanup of [() => this.closeFileStage(stage), () => { if (point) this.removeFile(point.file); }]) {
      try { cleanup(); } catch (error) { if (!failed) { failed = true; failure = error; } }
    }
    if (failed) {
      if (committed) fail('BACKUP_OUTCOME_UNKNOWN', 'Restore committed, but its final processing did not complete. Inspect the project before retrying.');
      throw failure;
    }
    return result!;
  }
  private insertPoint(pointId: string, point: PreparedPoint): void {
    const meta = point.metadata, chunks = Math.ceil(meta.bytes / 1_048_576);
    this.db.prepare('INSERT INTO backup_restore_points VALUES (?,?,?,?,?,?,?)').run(pointId, meta.projectId, point.title, this.host.now(), point.chapters, meta.hash, '');
    this.db.prepare('INSERT INTO backup_restore_point_files VALUES (?,?,?,?)').run(pointId, meta.bytes, meta.logicalBytes, chunks);
    point.file.ownedFile!.assertCurrent();
    const fd = openSync(point.file.path, 'r'), digest = createHash('sha256'), buffer = Buffer.alloc(1_048_576);
    try {
      point.file.ownedFile!.assertCurrent(fd);
      let bytes = 0, sequence = 0;
      while (true) {
        const count = readSync(fd, buffer, 0, buffer.length, null); if (count === 0) break;
        bytes += count; if (bytes > meta.bytes) fail(); const chunk = buffer.subarray(0, count); digest.update(chunk);
        this.db.prepare('INSERT INTO backup_restore_point_chunks VALUES (?,?,?)').run(pointId, sequence++, chunk);
      }
      assert(bytes === meta.bytes && sequence === chunks && digest.digest('hex') === meta.hash);
      point.file.ownedFile!.assertCurrent(fd);
    } finally { closeSync(fd); }
  }
  async restoreProjectPointFile(projectId: string, pointId: string, restore: { expectedProjectFingerprint: string }, options: BackupFileOptions): Promise<RestoreResult> {
    const path = this.scratch(options, '.restore-point');
    let restored = false, failed = false, failure: unknown, result: RestoreResult | undefined;
    try {
      this.host.transaction(() => {
        const row = this.db.prepare('SELECT * FROM backup_restore_points WHERE id=? AND project_id=?').get(pointId, projectId);
        if (!row) fail('RESTORE_POINT_NOT_FOUND');
        const file = this.db.prepare('SELECT * FROM backup_restore_point_files WHERE point_id=?').get(pointId);
        const fd = openSync(path.path, 'wx', 0o600), digest = createHash('sha256'); let bytes = 0, chunks = 0;
        try {
          path.ownedFile = captureOwnedBackupFile(path.path, fd, options.onOwnedFile); path.ownedFile.assertCurrent(fd);
          const write = (buffer: Uint8Array) => {
            this.checkSignal(options); bytes += buffer.byteLength; if (bytes > MAX_BACKUP_BYTES) fail('BACKUP_TOO_LARGE');
            digest.update(buffer); let offset = 0; while (offset < buffer.length) offset += writeSync(fd, buffer, offset, buffer.length - offset);
          };
          if (file) for (const chunk of this.db.prepare('SELECT sequence,data FROM backup_restore_point_chunks WHERE point_id=? ORDER BY sequence').iterate(pointId)) {
            assert(chunk.sequence === chunks++ && chunk.data instanceof Uint8Array && chunk.data.byteLength <= 1_048_576); write(chunk.data);
          } else write(Buffer.from(String(row.payload)));
          assert(digest.digest('hex') === row.hash && (!file || bytes === file.bytes && chunks === file.chunks)); fsyncSync(fd); path.ownedFile.assertCurrent(fd);
        } finally { closeSync(fd); }
        path.ownedFile!.assertCurrent();
      }, true);
      result = await this.restoreProjectBackupFile(path.path, { mode: 'replace', expectedProjectFingerprint: restore.expectedProjectFingerprint }, { ...options, sourceOwnedFile: path.ownedFile });
      restored = true;
    } catch (error) { failed = true; failure = error; }
    try { this.removeFile(path); } catch (error) { if (!failed) { failed = true; failure = error; } }
    if (failed) {
      if (restored) fail('BACKUP_OUTCOME_UNKNOWN', 'Restore committed, but its final processing did not complete. Inspect the project before retrying.');
      throw failure;
    }
    return result!;
  }

  private decode(serialized: string): Archive {
    if (typeof serialized !== 'string' || Buffer.byteLength(serialized) > MAX_BACKUP_BYTES) fail('BACKUP_TOO_LARGE');
    let value: unknown;
    try { value = JSON.parse(serialized); } catch { fail(); }
    exact(value, ['format', 'schema', 'backupId', 'createdAt', 'projectId', 'archived', 'rows', 'hash']);
    assert(value.format === BACKUP_FORMAT && (value.schema === 7 || value.schema === 8 || isBackupFileSchema(value.schema))
      && resourceId(value.backupId) && integer(value.createdAt) && resourceId(value.projectId) && typeof value.archived === 'boolean' && hash(value.hash));
    exact(value.rows, schemaTables(value.schema));
    const archive = value as unknown as Archive;
    const { hash: expected, ...content } = archive;
    assert(hashText(stable(content)) === expected);
    // Authenticate the original bytes/shape before adapting missing historical tables.
    const originalTables = new Set(schemaTables(archive.schema));
    for (const table of TABLES) if (!originalTables.has(table)) archive.rows[table] = [];
    if (archive.schema < 12) archive.rows.creation_jobs = archive.rows.jobs.map(job => ({ job_id: job.id!, project_id: archive.projectId,
      mode: 'legacy', design_revision: null, design_hash: null }));
    for (const table of TABLES) {
      const columns = this.db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name));
      const rows = archive.rows[table]; assert(Array.isArray(rows) && rows.length <= 1_000_000);
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index]!;
        exact(row, archiveColumns(table, archive.schema, columns));
        assert(Object.values(row).every(value => value === null || typeof value === 'string' || integer(value)));
        if (Object.hasOwn(row, 'project_id')) assert(row.project_id === archive.projectId);
        if (['jobs', 'candidates', 'narrative_contexts', 'model_requests', 'extension_calls', 'manuscript_sources', 'canon_read_scopes', 'canon_reads'].includes(table)) assert(resourceId(row.id));
        if (table === 'extension_calls' && row.artifact_id !== null) assert(resourceId(row.artifact_id));
        rows[index] = adaptArchiveRow(table, archive.schema, row);
      }
    }
    assert(archive.rows.projects.length === 1 && archive.rows.projects[0]!.id === archive.projectId);
    assert([...archive.rows.jobs, ...archive.rows.image_tasks, ...archive.rows.book_review_tasks, ...archive.rows.material_update_tasks, ...archive.rows.material_applications, ...archive.rows.structure_plan_tasks].every(row => row.lease_token === null && row.lease_until === null));
    assert([...archive.rows.model_requests, ...archive.rows.extension_calls, ...archive.rows.canon_read_scopes, ...archive.rows.creation_versions, ...archive.rows.material_read_scopes, ...archive.rows.structure_writing_scopes].every(row => row.owner_token === 'backup-owner-removed' && row.owner_fence === 0));
    return archive;
  }
  private insertRows(db: DatabaseSync, rows: Record<Table, Row[]>, eventsRenumbered = false): void {
    for (const table of TABLES) for (const row of rows[table]) {
      const columns = Object.keys(row).filter(key => !eventsRenumbered || table !== 'events' || key !== 'sequence');
      db.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...columns.map(column => row[column]!));
    }
  }
  private stage(archive: Archive): void {
    // The same fixed portable schema as the file path; no live derived tables.
    const stage = new DatabaseSync(':memory:');
    try {
      this.initializeStage(stage);
      this.insertRows(stage, archive.rows);
      assert(stage.prepare('PRAGMA foreign_key_check').all().length === 0);
      validateMaterialArchiveSchema(stage, archive.projectId, archive.schema);
      requireMaterialFileApi(stage, archive.projectId);
      requireImageTaskFileApi(stage, archive.projectId); requireCoverFileApi(stage, archive.projectId);
      withHistoryReplay(stage, () => {
        this.validateContent(stage, archive);
        validateCanonArchive(stage, archive.projectId);
        validatePlanningCoverageArchive(stage, archive.projectId, archive.schema);
      });
      stage.exec('COMMIT');
    } catch (error) {
      try { if (stage.isTransaction) stage.exec('ROLLBACK'); } catch { /* Preserve the initiating error. */ }
      if (sqliteFull(error)) fail('BACKUP_TOO_LARGE', 'Backup exceeds the temporary database capacity.');
      if (error instanceof DomainError && ['INVALID_BACKUP', 'BACKUP_FILE_REQUIRED'].includes(error.code)) throw error;
      fail();
    } finally { stage.close(); }
  }
  private validateContent(db: DatabaseSync, archive: Archive, materials?: Parameters<typeof validateMaterialsArchive>[3],
    images?: Parameters<typeof validateImageTaskArchive>[2], covers?: Parameters<typeof validateCoverArchive>[2]): void {
    const r = archive.rows, project = r.projects[0]!, pid = archive.projectId;
    assert(text(project.title, 200) && text(project.brief, 100_000));
    const genres = parse<unknown>(project.genres!); assert(Array.isArray(genres) && genres.length > 0 && genres.every(g => text(g, 100)) && new Set(genres).size === genres.length);
    const policy = parse<import('../core/types.js').QualityPolicy>(project.policy!); validatePolicy(policy); assert(hashPolicy(policy) === project.policy_hash);
    const policies = new Map(r.policy_versions.map(row => { const p = parse<import('../core/types.js').QualityPolicy>(row.payload!); validatePolicy(p); assert(hashPolicy(p) === row.hash); return [row.hash, p]; }));
    assert(policies.has(project.policy_hash!));
    const jobs = new Map(r.jobs.map(row => [row.id!, row]));
    assert(r.jobs.filter(j => !['completed', 'cancelled'].includes(String(j.status))).length <= 1);
    const snapshotCount = r.snapshots.length;
    const snapshots = new StageLookup<number, CanonEntry[]>(revision => {
      const row = db.prepare('SELECT entries FROM snapshots WHERE project_id=? AND revision=?').get(pid, revision);
      return row ? parse<CanonEntry[]>(row.entries as Value) : undefined;
    }, 2);
    assert(snapshots.has(0) && snapshots.get(0)!.length === 0 && snapshots.has(Number(project.canon_revision)));
    const candidates = new StageLookup<string, Candidate>(id => {
      const row = db.prepare('SELECT payload FROM candidates WHERE project_id=? AND id=?').get(pid, id);
      return row ? parse<Candidate>(row.payload as Value) : undefined;
    }, 8);
    for (const row of r.candidates) {
      const c = parse<Candidate>(row.payload!);
      exact(c, ['id', 'projectId', 'jobId', 'chapter', 'parentId', 'attempt', 'text', 'textHash', 'baseCanonRevision', 'policyHash', 'createdAt']);
      assert(c.id === row.id && c.projectId === pid && c.jobId === row.job_id && jobs.has(c.jobId) && integer(c.chapter, 1) && integer(c.attempt) && integer(c.createdAt) && hash(c.policyHash));
      validateCandidateText(c.text); assert(hashText(c.text) === c.textHash && snapshots.has(c.baseCanonRevision));
    }
    for (const row of r.candidates) {
      const c = candidates.get(String(row.id))!;
      if (c.parentId === null) assert(c.attempt === 0);
      else { const parent = candidates.get(c.parentId); assert(parent && parent.jobId === c.jobId && parent.chapter === c.chapter && parent.attempt + 1 === c.attempt); }
    }
    const points = new StageLookup<string, string[]>(id => { const c = candidates.get(id); return c ? [...c.text] : undefined; }, 8);
    const source = (span: SourceSpan): boolean => {
      const candidate = candidates.get(span.revisionId); if (!candidate || !integer(span.start) || !integer(span.end, span.start + 1)) return false;
      const chars = points.get(candidate.id)!;
      return span.end <= chars.length && chars.slice(span.start, span.end).join('') === span.quote;
    };
    // Each immutable snapshot belongs to one accepted chapter version. Its sources
    // are the exact ancestry of that branch, never all historical accepted texts.
    const ancestors = new Map<number, Set<string>>([[0, new Set()]]);
    const versionByRevision = new Map(r.chapter_versions.map(row => [Number(row.canon_revision), row]));
    assert(versionByRevision.size === r.chapter_versions.length && snapshotCount === versionByRevision.size + 1);
    for (const [revision, row] of [...versionByRevision].sort(([a], [b]) => a - b)) {
      const c = candidates.get(String(row.candidate_id)); assert(c && revision > c.baseCanonRevision && snapshots.has(revision));
      const before = ancestors.get(c.baseCanonRevision); assert(before);
      const previous = versionByRevision.get(c.baseCanonRevision);
      assert(c.chapter === (previous ? Number(previous.chapter) + 1 : 1));
      ancestors.set(revision, new Set([...before, c.id]));
    }
    const validSource = (candidate: Candidate, span: SourceSpan) => (span.revisionId === candidate.id || ancestors.get(candidate.baseCanonRevision)?.has(span.revisionId) === true) && source(span);
    for (const row of r.snapshots) {
      const revision = Number(row.revision), entries = parse<CanonEntry[]>(row.entries!);
      assert(integer(revision) && Array.isArray(entries));
      validateDelta({ upsert: entries, remove: [] }, span => ancestors.get(revision)?.has(span.revisionId) === true && source(span));
      assert(new Set(entries.map(entry => entry.id)).size === entries.length);
    }
    const reports = new StageLookup<string, CheckReport>(id => {
      const row = db.prepare('SELECT payload FROM reports WHERE project_id=? AND id=?').get(pid, id);
      return row ? parse<CheckReport>(row.payload as Value) : undefined;
    }, 8);
    for (const row of r.reports) {
      const report = parse<CheckReport>(row.payload!), candidate = candidates.get(String(row.candidate_id));
      assert(candidate && report.id === row.id && report.projectId === pid && report.candidateId === candidate.id && report.kind === row.kind && ['pass', 'fail', 'unavailable'].includes(report.status));
      assert(report.textHash === candidate.textHash && report.baseCanonRevision === candidate.baseCanonRevision && report.policyHash === candidate.policyHash && Array.isArray(report.issues) && typeof report.summary === 'string' && integer(report.createdAt));
      // recordCheck intentionally retains invalid observations for diagnosis.
      // Only winning reports are authoritative and require full source validation.
    }
    for (const row of r.check_heads) assert(reports.get(String(row.report_id))?.kind === row.kind);
    const temporal = new TemporalPersistence(db);
    const hasTemporal = r.temporal_interpretations.length > 0 || r.temporal_bindings.length > 0;
    const temporalRows = db.prepare('SELECT assertion_id,interpretation_version,payload FROM temporal_interpretations WHERE project_id=? AND canon_revision=? ORDER BY assertion_id');
    const bindingRows = db.prepare('SELECT entry_id,assertion_id FROM temporal_bindings WHERE project_id=? AND canon_revision=? ORDER BY entry_id');
    const network = new NetworkPersistence(db), hasNetwork = r.network_changes.length > 0;
    const networkRows = db.prepare('SELECT object_id,object_version,payload FROM network_changes WHERE project_id=? AND canon_revision=? ORDER BY object_id');
    // A normal linear archive reuses its last derived state. Forks load only their
    // exact parent; never retain one full graph snapshot for every past chapter.
    let networkHead: { revision: number; state: NetworkState } | undefined;
    for (const row of r.chapter_versions) {
      const c = candidates.get(String(row.candidate_id)); assert(c && row.chapter === c.chapter && snapshots.has(Number(row.canon_revision)));
      if (row.report_ids !== null) { const ids = parse<string[]>(row.report_ids!); assert(Array.isArray(ids) && new Set(ids).size === ids.length && ids.every(id => reports.get(id)?.candidateId === c.id)); for (const id of ids) validateReport(reports.get(id)!, span => validSource(c, span)); }
      if (policies.has(c.policyHash) && row.report_ids !== null) {
        const winning = parse<string[]>(row.report_ids!).map(id => reports.get(id)!);
        assert(evaluateGate(c, winning, policies.get(c.policyHash)!, c.baseCanonRevision, c.policyHash,
          span => validSource(c, span)).allowed);
      }
      const revision = Number(row.canon_revision);
      // Legacy projects do not pay for replaying an entirely absent time index.
      const temporalBefore = hasTemporal ? temporal.load(pid, c.baseCanonRevision) : { assertions: [], bindings: [], axes: [] };
      let expectedInterpretations: TemporalEffect['interpretations'] = [], expectedBindings: TemporalEffect['bindingChanges'] = [];
      let expectedNetwork: NetworkEffect = { records: [] };
      if (row.delta !== null) {
        const delta = parse<StateDelta>(row.delta!);
        validateDelta(delta, span => validSource(c, span));
        const before = snapshots.get(c.baseCanonRevision)!;
        const networkBefore = isStoryStateDelta(delta)
          ? networkHead?.revision === c.baseCanonRevision ? networkHead.state : hasNetwork ? network.load(pid, c.baseCanonRevision) : { records: [] }
          : undefined;
        if (isStoryStateDelta(delta)) assert(archive.schema >= 11);
        const stateDelta = isStoryStateDelta(delta) ? normalizeStoryState(delta, c.id, networkBefore!) : delta;
        let temporalEffect: TemporalEffect | undefined;
        let projection: import('../core/types.js').CanonDelta;
        if (isTemporalDelta(stateDelta)) {
          assert(archive.schema >= 10);
          const effect = applyTemporalDelta(temporalBefore, stateDelta, c.id, { revision: c.baseCanonRevision, entries: before });
          temporalEffect = effect;
          projection = effect.projection; expectedInterpretations = effect.interpretations; expectedBindings = effect.bindingChanges;
        } else {
          projection = stateDelta;
          const changed = new Set([...stateDelta.upsert.map(entry => entry.id), ...stateDelta.remove.map(entry => entry.id)]);
          expectedBindings = temporalBefore.bindings.filter(binding => changed.has(binding.entryId)).map(binding => ({ entryId: binding.entryId, assertionId: null }));
        }
        if (isStoryStateDelta(delta)) {
          const changed = new Set(expectedBindings.map(binding => binding.entryId));
          const temporalAfter = temporalEffect ? applyTemporalEffect(temporalBefore, temporalEffect)
            : { ...temporalBefore, bindings: temporalBefore.bindings.filter(binding => !changed.has(binding.entryId)) };
          expectedNetwork = applyNetworkDelta(networkBefore!, delta.network, c.id, c.chapter,
            { before: temporalBefore, after: temporalAfter, delta: stateDelta, ...(temporalEffect ? { effect: temporalEffect } : {}) });
          networkHead = { revision, state: applyNetworkEffect(networkBefore!, expectedNetwork) };
        } else if (networkHead?.revision === c.baseCanonRevision) networkHead = { revision, state: networkHead.state };
        validateDeltaTargets({ revision: c.baseCanonRevision, entries: before }, projection);
        const after = new Map(before.map(entry => [entry.id, entry])); for (const removal of projection.remove) after.delete(removal.id); for (const entry of projection.upsert) after.set(entry.id, entry);
        assert(stable([...after.values()]) === stable(snapshots.get(Number(row.canon_revision))));
        const ids = row.report_ids === null ? [] : parse<string[]>(row.report_ids!);
        const state = ids.map(id => reports.get(id)!).find(report => report.kind === 'state' && report.status === 'pass');
        assert(state && stable(state.proposedDelta) === stable(delta));
      } else {
        // Only pre-temporal legacy acceptance can lack its original extraction.
        // Do not let a missing authority delta hide a time-index mutation.
        assert(temporalBefore.assertions.length === 0 && temporalBefore.bindings.length === 0);
        const ids = row.report_ids === null ? [] : parse<string[]>(row.report_ids!);
        assert(!ids.map(id => reports.get(id)!).some(report => report.kind === 'state' && (isTemporalDelta(report.proposedDelta) || isStoryStateDelta(report.proposedDelta))));
      }
      const actualInterpretations = temporalRows.all(pid, revision);
      assert(actualInterpretations.length === expectedInterpretations.length);
      const expectedById = new Map(expectedInterpretations.map(item => [item.assertionId, item]));
      for (const actual of actualInterpretations) {
        const expected = expectedById.get(String(actual.assertion_id));
        assert(expected && actual.interpretation_version === expected.interpretationVersion && stable(parse(actual.payload as Value)) === stable(expected));
      }
      const actualBindings = bindingRows.all(pid, revision);
      const expectedByEntry = new Map(expectedBindings.map(binding => [binding.entryId, binding.assertionId]));
      assert(actualBindings.length === expectedByEntry.size);
      for (const actual of actualBindings) assert(expectedByEntry.has(String(actual.entry_id)) && expectedByEntry.get(String(actual.entry_id)) === actual.assertion_id);
      const actualNetwork = hasNetwork ? networkRows.all(pid, revision) : [];
      const expectedByObject = new Map(expectedNetwork.records.map(record => [record.id, record]));
      assert(actualNetwork.length === expectedByObject.size);
      for (const actual of actualNetwork) {
        const expected = expectedByObject.get(String(actual.object_id));
        assert(expected && actual.object_version === expected.version && stable(parse(actual.payload as Value)) === stable(expected));
      }
    }
    const versions = new Map(r.chapter_versions.map(row => [String(row.candidate_id), row]));
    for (const table of ['accepted', 'revision_originals', 'revision_staged'] as const) for (const row of r[table]) {
      const version = versions.get(String(row.candidate_id)); assert(version && ['chapter', 'canon_revision', 'committed_at'].every(key => version[key] === row[key]));
      if (table !== 'revision_staged') assert(version.published === 1);
    }
    const accepted = [...r.accepted].sort((a, b) => Number(a.chapter) - Number(b.chapter));
    assert(accepted.length === project.chapter_count && accepted.every((row, i) => row.chapter === i + 1));
    assert(accepted.every((row, i) => candidates.get(String(row.candidate_id))!.baseCanonRevision === (accepted[i - 1]?.canon_revision ?? 0)));
    assert((accepted.at(-1)?.canon_revision ?? 0) === project.canon_revision);
    for (const row of r.receipts) {
      const receipt = parse<Record<string, unknown>>(row.result!), c = candidates.get(String(row.candidate_id)), version = versions.get(String(row.candidate_id));
      assert(c && version && receipt.projectId === pid && receipt.candidateId === c.id && receipt.text === c.text && receipt.textHash === c.textHash && receipt.chapter === c.chapter && receipt.canonRevision === version.canon_revision && receipt.committedAt === version.committed_at);
    }
    for (const row of r.jobs) {
      assert(incrementable(row.fence) && integer(row.start_chapter, 1) && integer(row.target_chapters, 1) && integer(row.completed_chapters) && Number(row.completed_chapters) <= Number(row.target_chapters));
      if (row.status === 'completed') assert(row.completed_chapters === row.target_chapters && row.phase === 'done' && row.candidate_id === null);
      if (row.candidate_id !== null) { const c = candidates.get(String(row.candidate_id)); assert(c && c.jobId === row.id && c.chapter === Number(row.start_chapter) + Number(row.completed_chapters)); }
      assert(r.model_budgets.some(b => b.job_id === row.id) && r.narrative_jobs.some(b => b.job_id === row.id) && r.job_extensions.some(b => b.job_id === row.id) && r.backup_job_extensions.some(b => b.job_id === row.id));
    }
    for (const row of r.model_budgets) validateModelBudget(parse(row.payload!));
    for (const row of r.model_requests) {
      validateModelMetadata(parse(row.metadata!)); if (row.outcome !== null) normalizeModelOutcome(parse(row.outcome!));
      assert((row.outcome === null) === (row.finished_at === null) && integer(row.chapter, 1));
      if (row.candidate_id !== null) assert(candidates.get(String(row.candidate_id))?.jobId === row.job_id);
      const metadata = parse<import('../core/model-usage.js').ModelRequestMetadata>(row.metadata!);
      if (archive.schema < 13) assert(metadata.billing === undefined);
      else {
        const billing = db.prepare('SELECT snapshot FROM billing_requests WHERE request_id=? AND project_id=?').get(row.id!, pid); assert(billing);
        const snapshot = parse<BillingSnapshot>(billing.snapshot as string);
        assert((snapshot.version === 'billing-request-v1' || archive.schema >= 33 && snapshot.version === 'billing-request-v7'
          || archive.schema >= 36 && snapshot.version === 'billing-request-v8') && snapshot.id === row.id && snapshot.jobId === row.job_id && snapshot.connectionId === metadata.connectionId && snapshot.modelId === metadata.modelId
          && snapshot.protocol === metadata.protocol && snapshot.chapter === row.chapter && snapshot.candidateId === row.candidate_id && snapshot.phase === row.phase && snapshot.createdAt === row.created_at);
        if (metadata.billing !== undefined) assert(billingHash(snapshot.billing) === billingHash(metadata.billing));
        else assert(snapshot.billing.source === 'legacy');
      }
    }
    if (archive.schema < 19) for (const row of db.prepare('SELECT snapshot FROM billing_requests WHERE project_id=?').iterate(pid))
      assert(parse<BillingSnapshot>(row.snapshot as string).version === 'billing-request-v1');
    if (archive.schema < 24) {
      for (const row of db.prepare('SELECT snapshot FROM billing_requests WHERE project_id=?').iterate(pid))
        assert(parse<BillingSnapshot>(row.snapshot as string).version !== 'billing-request-v3');
      for (const row of db.prepare('SELECT basis FROM book_review_tasks WHERE project_id=?').iterate(pid))
        assert(parse<{version:string}>(row.basis as string).version === 'book-review-basis-v1');
    }
    if (archive.schema < 26) {
      for (const row of db.prepare('SELECT snapshot FROM billing_requests WHERE project_id=?').iterate(pid))
        assert(parse<{version:string}>(row.snapshot as string).version !== 'billing-request-v4');
      for (const table of ['book_review_requests', 'book_review_received_outputs'])
        for (const row of db.prepare(`SELECT binding FROM ${table} WHERE project_id=?`).iterate(pid))
          assert(parse<{version:string}>(row.binding as string).version === 'book-review-request-v1');
      assert(!db.prepare("SELECT 1 FROM book_review_work_scopes WHERE project_id=? AND stage<>'host-import' LIMIT 1").get(pid));
      assert(!db.prepare('SELECT 1 FROM book_review_work_results WHERE project_id=? LIMIT 1').get(pid));
    }
    if (archive.schema < 27) {
      for (const row of db.prepare('SELECT snapshot FROM billing_requests WHERE project_id=?').iterate(pid)) {
        const snapshot = parse<{ version: string; subject?: { stage?: string } }>(row.snapshot as string);
        assert(snapshot.version !== 'billing-request-v4' || snapshot.subject?.stage !== 'synthesis');
      }
      // Retained raw/accounting may outlive their portable source scopes. Gate
      // these independent bindings too, so deleting a scope cannot downgrade it.
      for (const table of ['book_review_requests', 'book_review_received_outputs'])
        for (const row of db.prepare(`SELECT binding FROM ${table} WHERE project_id=?`).iterate(pid)) {
          const binding = parse<{ version: string; stage?: string }>(row.binding as string);
          assert(binding.version !== 'book-review-request-v2' || binding.stage !== 'synthesis');
        }
      assert(!db.prepare("SELECT 1 FROM book_review_work_scopes WHERE project_id=? AND stage='synthesis' LIMIT 1").get(pid));
      assert(!db.prepare('SELECT 1 FROM book_review_source_decisions WHERE project_id=? LIMIT 1').get(pid));
    }
    if (archive.schema < 28) {
      // Aggregate accounting can survive independently after restoring an older
      // project snapshot. Its version remains authoritative even without raw or scope rows.
      for (const row of db.prepare('SELECT snapshot FROM billing_requests WHERE project_id=?').iterate(pid))
        assert(parse<{ version: string }>(row.snapshot as string).version !== 'billing-request-v5');
      for (const table of ['book_review_requests', 'book_review_received_outputs'])
        for (const row of db.prepare(`SELECT binding FROM ${table} WHERE project_id=?`).iterate(pid))
          assert(parse<{ version: string }>(row.binding as string).version !== 'book-review-request-v3');
      // A pending aggregate scope also requires the new archive contract, before
      // a request, charge, or result exists. Never infer authority from ID prefixes.
      assert(!db.prepare(`SELECT 1 FROM book_review_work_scopes WHERE project_id=?
        AND (stage='final-review' OR purpose IN ('book-reduce','book-reconcile','book-final')) LIMIT 1`).get(pid));
    }
    if (archive.schema < 29) {
      // Repair authority is an explicit new contract even for a standalone
      // review without a completion parent, or a paid orphan output.
      for (const [table, column] of [['book_review_work_scopes', 'payload'], ['book_review_work_results', 'payload'],
        ['book_review_requests', 'binding'], ['book_review_received_outputs', 'binding']])
        assert(!db.prepare(`SELECT 1 FROM ${table} r,json_tree(r.${column}) j
          WHERE r.project_id=? AND j.key IN ('repairContext','repairPlan') LIMIT 1`).get(pid));
      for (const row of db.prepare('SELECT payload FROM book_review_received_outputs WHERE project_id=?').iterate(pid)) {
        const raw = parse<{ toolCalls?: { arguments?: string }[] }>(String(row.payload));
        for (const call of raw.toolCalls ?? []) {
          let value: unknown; try { value = JSON.parse(call.arguments ?? ''); } catch { continue; }
          if (object(value) && value.version === 'book-aggregate-review-v1') assert(!Object.hasOwn(value, 'repairPlan'));
        }
      }
    }
    if (archive.schema < 30) {
      // Versioned author intent is new even when only an orphan paid request or
      // retained completion anchor survives. Old headers cannot disguise it.
      for (const row of db.prepare('SELECT snapshot FROM billing_requests WHERE project_id=?').iterate(pid)) {
        const snapshot = parse<{ phase?: string; billing?: { activity?: { operation?: string } } }>(String(row.snapshot));
        assert(snapshot.phase !== 'intent' && snapshot.billing?.activity?.operation !== 'book-intent');
      }
      for (const row of db.prepare('SELECT settings FROM book_completion_tasks WHERE project_id=?').iterate(pid))
        assert(parse<{ version?: string }>(String(row.settings)).version !== 'book-completion-settings-v2');
      for (const table of ['book_completion_steps', 'book_completion_anchors'])
        for (const row of db.prepare(`SELECT payload FROM ${table} WHERE project_id=?`).iterate(pid)) {
          const payload = parse<{ version?: string; settings?: { version?: string } }>(String(row.payload));
          assert(payload.version !== 'book-completion-step-v2' && payload.settings?.version !== 'book-completion-settings-v2');
        }
      assert(!db.prepare("SELECT 1 FROM jobs WHERE project_id=? AND phase='intent' LIMIT 1").get(pid));
      assert(!db.prepare("SELECT 1 FROM model_requests WHERE project_id=? AND phase='intent' LIMIT 1").get(pid));
      for (const row of db.prepare('SELECT binding,payload FROM received_model_submissions WHERE project_id=?').iterate(pid)) {
        const binding = parse<{ operation?: string; intentScopeId?: string }>(String(row.binding));
        assert(binding.operation !== 'book-intent' && !Object.hasOwn(binding, 'intentScopeId'));
        const calls = parse<{ toolName?: string }[]>(String(row.payload));
        assert(calls.every(call => call.toolName !== 'submit_book_intent'));
      }
    }
    if (archive.schema < 31) {
      // Paging changes the nested aggregate contract, not request-v3,
      // submission-v1 or billing-v5. A pending scope or retained paid raw may
      // independently carry it after the original scope/request was restored away.
      const documentContract = `j.key='documentPage' OR (j.key='version'
        AND j.value IN ('book-aggregate-review-scope-v2','book-review-document-projection-v1'))`;
      for (const [table, column] of [['book_review_work_scopes', 'payload'], ['book_review_work_results', 'payload'],
        ['book_review_requests', 'binding'], ['book_review_received_outputs', 'binding'],
        ['book_completion_steps', 'payload'], ['book_completion_anchors', 'payload']])
        assert(!db.prepare(`SELECT 1 FROM ${table} r,json_tree(r.${column}) j
          WHERE r.project_id=? AND (${documentContract}) LIMIT 1`).get(pid));
      // Raw model arguments may be invalid even when they parse as JSON. Only
      // their trusted retained binding establishes the contract version; model
      // field names cannot upgrade a historical V1 request or its archive.
    }
    if (archive.schema < 32) {
      // Only trusted persisted contracts establish the new semantics. Failed
      // raw model text cannot upgrade a historical scope by naming a version.
      const repairContract = `j.key='version' AND j.value IN ('book-aggregate-review-scope-v3',
        'book-aggregate-review-v2','book-repair-plan-v2','book-repair-context-v2',
        'book-aggregate-projection-v1','book-repair-target-universe-v1',
        'book-repair-planning-scope-v1','book-repair-planning-v1',
        'book-completion-repair-v2','book-review-request-v4','billing-request-v6')`;
      for (const [table, column] of [['book_review_work_scopes', 'payload'], ['book_review_work_results', 'payload'],
        ['book_review_requests', 'binding'], ['book_review_received_outputs', 'binding'],
        ['book_completion_steps', 'payload'], ['book_completion_anchors', 'payload'], ['billing_requests', 'snapshot']])
        assert(!db.prepare(`SELECT 1 FROM ${table} r,json_tree(r.${column}) j
          WHERE r.project_id=? AND (${repairContract}) LIMIT 1`).get(pid));
    }
    if (archive.schema < 33) {
      // A retained paid response or independent bill can outlive its portable
      // work rows. Trusted bindings still establish the new contract; arbitrary
      // model output text cannot upgrade an old request by naming this version.
      const workContract = `j.key='version' AND j.value IN ('book-repair-work-request-v1',
        'book-repair-work-scope-v1','book-repair-work-pass-v1','book-repair-work-v1',
        'book-repair-work-materialization-v1','book-repair-work-wire-v1','billing-request-v7')`;
      for (const [table, column] of [['book_review_requests', 'binding'], ['book_review_received_outputs', 'binding'],
        ['received_model_submissions', 'binding'], ['book_completion_steps', 'payload'], ['book_completion_anchors', 'payload'],
        ['billing_requests', 'snapshot']])
        assert(!db.prepare(`SELECT 1 FROM ${table} r,json_tree(r.${column}) j
          WHERE r.project_id=? AND (${workContract}) LIMIT 1`).get(pid));
      for (const table of REPAIR_WORK_TABLES) assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? LIMIT 1`).get(pid));
    }
    if (archive.schema < 34) {
      // Source V2 changes the trusted input, coverage and host registration
      // contracts. Pending scopes and retained paid bindings need the same
      // version guard even after their original request/scope was restored away.
      // Raw model text is not authority and must never select archive versions.
      const sourceContract = `j.key='version' AND j.value IN ('book-source-review-scope-v2',
        'book-source-review-v2','book-source-review-projection-v1','book-source-candidate-set-v1',
        'book-source-candidate-document-v1','book-source-decision-v2',
        'book-source-registration-root-v1','book-source-registration-batch-v1',
        'book-source-registration-scope-v1','book-source-registration-provenance-v1',
        'closure-inventory-assessment-v3','closure-inventory-assessment-authority-v3',
        'closure-source-review-graph-v3')`;
      for (const [table, column] of [['book_review_work_scopes', 'payload'], ['book_review_work_results', 'payload'],
        ['book_review_ledger_rounds', 'provenance'], ['book_review_source_decisions', 'payload'],
        ['book_review_requests', 'binding'], ['book_review_received_outputs', 'binding'],
        ['book_completion_steps', 'payload'], ['book_completion_anchors', 'payload']])
        assert(!db.prepare(`SELECT 1 FROM ${table} r,json_tree(r.${column}) j
          WHERE r.project_id=? AND (${sourceContract}) LIMIT 1`).get(pid));
      assert(!db.prepare("SELECT 1 FROM book_review_work_scopes WHERE project_id=? AND purpose='source-register' LIMIT 1").get(pid));
      assert(!db.prepare('SELECT 1 FROM book_review_source_decisions WHERE project_id=? AND version>=2 LIMIT 1').get(pid));
      // Billing-v4 has unchanged accounting semantics and contains no source
      // input-version discriminator. A bill alone remains portable to its old
      // archive version; it cannot restore a scope or grant adoption authority.
    }
    if (archive.schema < 35) {
      // Issue paging and its aggregate reconciliation change trusted nested
      // contracts, not request-v2/wire-v2/billing-v4. Pending work and retained
      // paid bindings establish this version even after their scope was removed.
      // Failed model arguments remain untrusted text and cannot upgrade V1.
      const issueContract = `j.key='version' AND j.value IN ('book-issue-review-scope-v2',
        'book-issue-review-v2','book-issue-review-provenance-v2',
        'book-issue-review-originals-v1','book-issue-navigation-v1','book-issue-review-coverage-v1',
        'book-aggregate-review-scope-v4')`;
      for (const [table, column] of [['book_review_work_scopes', 'payload'], ['book_review_work_results', 'payload'],
        ['book_review_ledger_rounds', 'provenance'], ['book_review_requests', 'binding'],
        ['book_review_received_outputs', 'binding'], ['book_completion_steps', 'payload'], ['book_completion_anchors', 'payload']])
        assert(!db.prepare(`SELECT 1 FROM ${table} r,json_tree(r.${column}) j
          WHERE r.project_id=? AND (${issueContract}) LIMIT 1`).get(pid));
      // An independent V4 bill contains no issue-input version. It remains
      // portable under its original accounting contract and grants no adoption.
    }
    if (archive.schema < 36) {
      // Explicit verify retries change trusted inputs and independent billing.
      // A retained request/raw binding or orphan V8 bill cannot be downgraded,
      // even after the pass/scope was removed. Failed arguments are not authority.
      const retryContract = `j.key='version' AND j.value IN ('book-repair-work-start-v2',
        'book-repair-work-scope-v2','billing-request-v8')`;
      for (const [table, column] of [['book_repair_work_passes', 'payload'], ['book_repair_work_scopes', 'payload'],
        ['book_repair_work_requests', 'binding'], ['book_repair_work_received_outputs', 'binding'], ['billing_requests', 'snapshot']])
        assert(!db.prepare(`SELECT 1 FROM ${table} r,json_tree(r.${column}) j
          WHERE r.project_id=? AND (${retryContract}) LIMIT 1`).get(pid));
      assert(!db.prepare('SELECT 1 FROM book_repair_work_passes WHERE project_id=? AND attempt<>0 LIMIT 1').get(pid));
    }
    if (archive.schema < 37) {
      // Only durable host receipts and source anchors are authoritative. Do not
      // reject an old archive for arbitrary text in a failed model submission.
      assert(!db.prepare('SELECT 1 FROM revision_jobs WHERE project_id=? AND network_source_hash IS NOT NULL LIMIT 1').get(pid));
      assert(!db.prepare("SELECT 1 FROM events WHERE project_id=? AND type='network.revision-requested' LIMIT 1").get(pid));
      assert(!db.prepare(`SELECT 1 FROM canon_reads WHERE project_id=? AND (
        (json_extract(query,'$.view')='network' AND json_extract(query,'$.part')='record-source')
        OR json_extract(result,'$.network.version')=2
        OR json_extract(result,'$.network.fragment.representation')='canonical-network-item-json-v1') LIMIT 1`).get(pid));
    }
    if (archive.schema < 38) {
      // Image-aware scopes and their actual delivery/coverage are trusted
      // contracts. Retained request/output bindings also prevent downgrade;
      // untrusted provider raw text never chooses an archive version.
      const visualContract = `j.key='version' AND j.value IN ('book-source-image-v1',
        'book-source-image-delivery-v1','book-source-image-proof-v1','closure-source-review-graph-v4')`;
      for (const [table, column] of [['book_review_work_scopes', 'payload'], ['book_review_requests', 'binding'],
        ['book_review_received_outputs', 'binding'], ['book_review_deliveries', 'payload'],
        ['book_review_source_decisions', 'payload'], ['book_completion_steps', 'payload'], ['book_completion_anchors', 'payload']])
        assert(!db.prepare(`SELECT 1 FROM ${table} r,json_tree(r.${column}) j
          WHERE r.project_id=? AND (${visualContract}) LIMIT 1`).get(pid));
    }
    if (archive.schema < 39) {
      // Repair authorization is an explicit task policy and request contract.
      // Its director delivery also has different meaning from a final review.
      // Independent V2 bills and retained generated originals are unchanged;
      // neither provider text nor an orphan original grants repair authority.
      assert(!db.prepare("SELECT 1 FROM image_tasks WHERE project_id=? AND json_type(policy,'$.maxRevisions') IS NOT NULL LIMIT 1").get(pid));
      assert(!db.prepare("SELECT 1 FROM image_attempts WHERE project_id=? AND json_extract(snapshot,'$.version')='image-request-binding-v2' LIMIT 1").get(pid));
      assert(!db.prepare(`SELECT 1 FROM image_deliveries d JOIN image_attempts a
        ON a.request_id=d.request_id AND a.project_id=d.project_id
        WHERE d.project_id=? AND a.stage<>'review' LIMIT 1`).get(pid));
    }
    if (archive.schema < 40) {
      // The author-image contract changes issue and repair authority. Check
      // retained bindings too; removing an adopted scope cannot downgrade it.
      // Provider response text is deliberately not a version authority.
      for (const [table, column] of [['book_review_work_scopes', 'payload'], ['book_review_requests', 'binding'],
        ['book_review_received_outputs', 'binding'], ['book_review_source_decisions', 'payload'],
        ['book_review_ledger_rounds', 'provenance'], ['book_repair_work_scopes', 'payload'],
        ['book_repair_work_requests', 'binding'], ['book_repair_work_received_outputs', 'binding'],
        ['book_repair_work_passes', 'payload'], ['book_completion_steps', 'payload'], ['book_completion_anchors', 'payload'],
        ['billing_requests', 'snapshot']])
        assert(!db.prepare(`SELECT 1 FROM ${table} r,json_tree(r.${column}) j
          WHERE r.project_id=? AND j.key='version' AND j.value='book-visual-requirement-v1' LIMIT 1`).get(pid));
    }
    if (archive.schema < 41) {
      // A standalone bill survives rollback independently of its task/scope.
      // It still carries this versioned owner contract and cannot be downgraded.
      assert(!db.prepare("SELECT 1 FROM billing_requests WHERE project_id=? AND json_extract(snapshot,'$.version')='billing-request-v9' LIMIT 1").get(pid));
      for (const table of MATERIAL_UPDATE_PORTABLE_TABLES)
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? LIMIT 1`).get(pid));
    }
    if (archive.schema < 42) {
      for (const table of MATERIAL_APPLICATION_TABLES)
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? LIMIT 1`).get(pid));
      assert(!db.prepare(`SELECT 1 FROM book_review_tasks WHERE project_id=?
        AND json_extract(basis,'$.version')='book-review-basis-v3' LIMIT 1`).get(pid));
      // Paid orphan bindings/ledgers retain the application owner independently
      // of replaceable task rows. Never interpret failed model arguments here.
      for (const [table, column] of [
        ['book_review_requests', 'binding'], ['book_review_received_outputs', 'binding'],
        ['book_review_work_scopes', 'payload'], ['billing_requests', 'snapshot'],
      ]) assert(!db.prepare(`SELECT 1 FROM ${table} r,json_tree(r.${column}) j
        WHERE r.project_id=? AND j.key='version' AND j.value IN
          ('material-application-billing-v1','material-impact-source-v1','material-impact-context-v1') LIMIT 1`).get(pid));
    }
    if (archive.schema < 43) {
      // A checkpoint is replaceable derived history, not an execution grant.
      // The new empty-book owner path also requires this version even when its
      // checkpoint has not been sealed, or has been removed from the archive.
      assert(!db.prepare('SELECT 1 FROM material_application_evidence WHERE project_id=? LIMIT 1').get(pid));
      assert(!db.prepare("SELECT 1 FROM material_applications WHERE project_id=? AND json_extract(source,'$.chapterCount')=0 LIMIT 1").get(pid));
    }
    if (archive.schema < 44) {
      for (const table of MATERIAL_APPLICATION_PLAN_PORTABLE_TABLES)
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? LIMIT 1`).get(pid));
      // Standalone retained accounting identifies the new planner even when a
      // rollback removed every replaceable execution row.
      assert(!db.prepare("SELECT 1 FROM billing_requests WHERE project_id=? AND json_extract(snapshot,'$.version')='billing-request-v10' LIMIT 1").get(pid));
    }
    if (archive.schema < 45) {
      for (const table of MATERIAL_APPLICATION_ADOPTION_TABLES)
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? LIMIT 1`).get(pid));
      assert(!db.prepare("SELECT 1 FROM material_applications WHERE project_id=? AND status='applied' LIMIT 1").get(pid));
      assert(!db.prepare('SELECT 1 FROM creation_jobs WHERE project_id=? AND design_ref IS NOT NULL LIMIT 1').get(pid));
      assert(!db.prepare("SELECT 1 FROM narrative_plans WHERE project_id=? AND json_extract(payload,'$.creationRef.version')='creation-updated-design-ref-v1' LIMIT 1").get(pid));
      assert(!db.prepare("SELECT 1 FROM narrative_contexts WHERE project_id=? AND json_extract(payload,'$.manifest.creationRef.version')='creation-updated-design-ref-v1' LIMIT 1").get(pid));
    }
    if (archive.schema < 46) {
      // Only the host-owned receipt binding establishes this capability. Raw
      // model arguments mentioning a design reference confer no authority.
      assert(!db.prepare("SELECT 1 FROM received_model_submissions WHERE project_id=? AND json_type(binding,'$.creationRef') IS NOT NULL LIMIT 1").get(pid));
    }
    if (archive.schema < 49) {
      for (const table of BOOK_READER_TABLES)
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? LIMIT 1`).get(pid));
      // Retained originals can outlive their replaceable reader scopes. Only
      // the host request binding establishes the new reader capability.
      for (const table of ['book_review_requests', 'book_review_received_outputs'])
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? AND json_extract(binding,'$.version')='book-review-request-v5' LIMIT 1`).get(pid));
    }
    if (archive.schema < 50) {
      for (const table of STRUCTURE_REVISION_TABLES)
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? LIMIT 1`).get(pid));
      // The immutable initial plan retains its host origin. Removing its
      // preparation and publication cannot disguise it as legacy history.
      assert(!db.prepare("SELECT 1 FROM narrative_plans WHERE project_id=? AND json_type(payload,'$.structureRevision') IS NOT NULL LIMIT 1").get(pid));
    }
    if (archive.schema < 51) {
      assert(!db.prepare('SELECT 1 FROM structure_revision_writers WHERE project_id=? LIMIT 1').get(pid));
      for (const table of STRUCTURE_WRITING_TABLES)
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? LIMIT 1`).get(pid));
      assert(!db.prepare("SELECT 1 FROM structure_revision_preparations WHERE project_id=? AND json_extract(payload,'$.version')='structure-revision-preparation-v2' LIMIT 1").get(pid));
      assert(!db.prepare("SELECT 1 FROM structure_revision_publications WHERE project_id=? AND json_extract(payload,'$.version')='structure-revision-publication-v2' LIMIT 1").get(pid));
      assert(!db.prepare("SELECT 1 FROM narrative_contexts WHERE project_id=? AND json_type(payload,'$.manifest.revisionScope.structure') IS NOT NULL LIMIT 1").get(pid));
      assert(!db.prepare("SELECT 1 FROM received_model_submissions WHERE project_id=? AND json_type(binding,'$.structureScopeId') IS NOT NULL LIMIT 1").get(pid));
    }
    if (archive.schema < 52) {
      for (const table of STRUCTURE_PLAN_PORTABLE_TABLES)
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? LIMIT 1`).get(pid));
      assert(!db.prepare("SELECT 1 FROM billing_requests WHERE project_id=? AND json_extract(snapshot,'$.version')='billing-request-v11' LIMIT 1").get(pid));
      assert(!db.prepare("SELECT 1 FROM structure_revision_preparations WHERE project_id=? AND (json_extract(payload,'$.version')='structure-revision-preparation-v3' OR json_type(payload,'$.planningOrigin') IS NOT NULL) LIMIT 1").get(pid));
    }
    if (archive.schema < 53) {
      // The task projection can disappear after replacement. A retained raw
      // request or adoption still identifies the workflow that authored it.
      assert(!db.prepare("SELECT 1 FROM structure_plan_tasks WHERE project_id=? AND json_extract(input,'$.version')='structure-plan-input-v2' LIMIT 1").get(pid));
      assert(!db.prepare("SELECT 1 FROM structure_plan_work WHERE project_id=? AND json_extract(payload,'$.input.version')='structure-plan-work-input-v2' LIMIT 1").get(pid));
      for (const table of ['structure_plan_requests', 'structure_plan_received_outputs'])
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? AND json_extract(json_extract(binding,'$.packet.text'),'$.scope.input.version')='structure-plan-work-input-v2' LIMIT 1`).get(pid));
      assert(!db.prepare("SELECT 1 FROM structure_plan_adoptions WHERE project_id=? AND json_extract(payload,'$.input.version')='structure-plan-input-v2' LIMIT 1").get(pid));
    }
    if (archive.schema < 54) {
      assert(!db.prepare("SELECT 1 FROM material_applications WHERE project_id=? AND (json_extract(header,'$.version')='material-application-header-v2' OR json_extract(source,'$.version')='material-application-source-v2') LIMIT 1").get(pid));
      for (const table of ['material_application_steps', 'material_application_anchors'])
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? AND json_extract(payload,'$.header.version')='material-application-header-v2' LIMIT 1`).get(pid));
      assert(!db.prepare("SELECT 1 FROM material_application_plan_work WHERE project_id=? AND json_extract(payload,'$.input.version')='material-application-plan-input-v2' LIMIT 1").get(pid));
      for (const table of ['material_application_plan_requests', 'material_application_plan_received_outputs'])
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? AND (json_extract(binding,'$.header.version')='material-application-header-v2'
          OR json_extract(json_extract(binding,'$.packet.text'),'$.scope.input.version')='material-application-plan-input-v2') LIMIT 1`).get(pid));
      assert(!db.prepare("SELECT 1 FROM material_application_adoptions WHERE project_id=? AND json_extract(payload,'$.version')='material-application-adoption-v2' LIMIT 1").get(pid));
      assert(!db.prepare("SELECT 1 FROM material_application_publications WHERE project_id=? AND json_extract(payload,'$.version')='material-application-publication-v2' LIMIT 1").get(pid));
      assert(!db.prepare("SELECT 1 FROM structure_revision_preparations WHERE project_id=? AND (json_extract(payload,'$.version')='structure-revision-preparation-v4' OR json_type(payload,'$.materialOrigin') IS NOT NULL) LIMIT 1").get(pid));
      assert(!db.prepare("SELECT 1 FROM book_repair_work_passes WHERE project_id=? AND (json_extract(payload,'$.version')='book-repair-work-start-v3' OR json_extract(payload,'$.parent.version')='material-application-repair-v2') LIMIT 1").get(pid));
      for (const table of ['book_repair_work_requests', 'book_repair_work_received_outputs'])
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? AND json_extract(binding,'$.input.scope.parent.version')='material-application-repair-v2' LIMIT 1`).get(pid));
    }
    if (archive.schema < 55) {
      // The optional immutable recipe selects batched pages without changing
      // the header-v2/source-v2 semantics. Displaced originals retain it too.
      assert(!db.prepare("SELECT 1 FROM material_applications WHERE project_id=? AND json_type(header,'$.plannerInputVersion') IS NOT NULL LIMIT 1").get(pid));
      for (const table of ['material_application_steps', 'material_application_anchors'])
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? AND json_type(payload,'$.header.plannerInputVersion') IS NOT NULL LIMIT 1`).get(pid));
      assert(!db.prepare("SELECT 1 FROM material_application_plan_work WHERE project_id=? AND json_extract(payload,'$.input.version')='material-application-plan-input-v3' LIMIT 1").get(pid));
      for (const table of ['material_application_plan_requests', 'material_application_plan_received_outputs'])
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? AND (json_type(binding,'$.header.plannerInputVersion') IS NOT NULL
          OR json_extract(json_extract(binding,'$.packet.text'),'$.scope.input.version')='material-application-plan-input-v3') LIMIT 1`).get(pid));
    }
    if (archive.schema < 56) {
      // A structural completion can survive as a retained publication anchor
      // or paid request after its replaceable task/work rows have disappeared.
      // Gate trusted bindings and adopted contracts, never arbitrary raw text.
      const completionStructureContract = `j.key='version' AND j.value IN ('book-aggregate-review-scope-v5',
        'book-aggregate-review-v3','book-repair-plan-v3','book-repair-planning-scope-v2',
        'book-repair-planning-v2','book-structure-repair-checkpoint-v1','book-repair-planning-completion-v2',
        'book-completion-step-v3','book-completion-repair-v3','book-completion-structure-work-v1',
        'book-structure-work-plan-v1','structure-revision-preparation-v5')`;
      for (const [table, column] of [['book_review_work_scopes', 'payload'], ['book_review_work_results', 'payload'],
        ['book_review_requests', 'binding'], ['book_review_received_outputs', 'binding'],
        ['book_completion_steps', 'payload'], ['book_completion_anchors', 'payload'],
        ['book_repair_work_passes', 'payload'], ['book_repair_work_scopes', 'payload'],
        ['book_repair_work_requests', 'binding'], ['book_repair_work_received_outputs', 'binding'],
        ['received_model_submissions', 'binding'], ['structure_writing_scopes', 'payload'],
        ['structure_revision_preparations', 'payload']])
        assert(!db.prepare(`SELECT 1 FROM ${table} r,json_tree(r.${column}) j
          WHERE r.project_id=? AND (${completionStructureContract}) LIMIT 1`).get(pid));
      for (const table of ['book_completion_steps', 'book_completion_anchors'])
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=? AND kind='publication' LIMIT 1`).get(pid));
      assert(!db.prepare("SELECT 1 FROM structure_revision_preparations WHERE project_id=? AND json_type(payload,'$.completionOrigin') IS NOT NULL LIMIT 1").get(pid));
    }
    if (archive.schema < 57) {
      // A restored older project can retain an anchor or a paid binding even
      // after the corresponding writer disappeared. Inspect only host fields.
      const recipeLocations = [
        ['book_completion_steps', 'payload', '$.repair'], ['book_completion_anchors', 'payload', '$.repair'],
        ['book_repair_work_passes', 'payload', '$.parent.repair'], ['book_repair_work_scopes', 'payload', '$.parent.repair'],
        ['book_repair_work_requests', 'binding', '$.input.scope.parent.repair'],
        ['book_repair_work_received_outputs', 'binding', '$.input.scope.parent.repair'],
        ['structure_writing_scopes', 'payload', '$.input.context.bookRepair'],
      ];
      for (const [table, column, path] of recipeLocations)
        assert(!db.prepare(`SELECT 1 FROM ${table} WHERE project_id=?
          AND json_type(${column},'${path}.structure.targetDocumentVersion') IS NOT NULL LIMIT 1`).get(pid));
    }
    try { new BillingPersistence(db).validateArchive(pid); } catch { fail(); }
    try { validateReceivedSubmissionArchive(db,pid); } catch { fail(); }
    for (const row of r.narrative_plans) { const plan = parse<import('../narrative/types.js').NarrativePlan>(row.payload!); validateNarrativePlan(plan, pid); assert(plan.id === row.plan_id && plan.revision === row.revision && snapshots.has(plan.createdAgainstCanonRevision)); }
    for (const row of r.narrative_contexts) {
      const context = parse<import('../narrative/persistence-types.js').ChapterNarrativeContext>(row.payload!);
      assert(context.id === row.id && context.projectId === pid && context.jobId === row.job_id && context.chapter === row.chapter && context.planRevision === row.plan_revision && snapshots.has(context.canonRevision));
      assert(context.text === null ? context.manifest.textHash === null : hashText(context.text) === context.manifest.textHash);
      assert(context.ready === (context.text !== null && context.manifest.blockers.length === 0));
    }
    for (const row of r.candidate_contexts) {
      const c = candidates.get(String(row.candidate_id)), context = r.narrative_contexts.find(item => item.id === row.context_id);
      assert(c && context && c.jobId === context.job_id && c.chapter === context.chapter);
    }
    for (const row of r.revision_jobs) {
      const job = jobs.get(row.job_id!); assert(job && row.target_chapter === job.start_chapter);
      let structure: ReturnType<typeof loadStructureRevisionWriter>;
      try { structure = loadStructureRevisionWriter(db, pid, String(row.job_id)); } catch { fail(); }
      if (structure) {
        assert(archive.schema >= 51 && structure.preparation.startChapter === row.target_chapter
          && structure.preparation.basis.chapterCount === row.original_chapter_count
          && structure.preparation.basis.canonRevision === row.expected_canon_revision
          && structure.preparation.basis.planRef.revision === row.expected_plan_revision
          && structure.manifest.outputs.length === job.target_chapters);
      } else assert(Number(row.original_chapter_count) - Number(row.target_chapter) + 1 === job.target_chapters);
      const originals = r.revision_originals.filter(item => item.job_id === row.job_id).sort((a, b) => Number(a.chapter) - Number(b.chapter));
      const staged = r.revision_staged.filter(item => item.job_id === row.job_id).sort((a, b) => Number(a.chapter) - Number(b.chapter));
      assert(originals.length === row.original_chapter_count && originals.every((item, i) => item.chapter === i + 1));
      assert(originals.every((item, i) => candidates.get(String(item.candidate_id))!.baseCanonRevision === (originals[i - 1]?.canon_revision ?? 0)));
      assert(staged.length === job.completed_chapters && staged.every((item, i) => item.chapter === Number(row.target_chapter) + i));
      assert(staged.every((item, i) => candidates.get(String(item.candidate_id))!.baseCanonRevision === (staged[i - 1]?.canon_revision ?? originals.find(original => original.chapter === Number(row.target_chapter) - 1)?.canon_revision ?? 0)));
      assert((staged.at(-1)?.canon_revision ?? originals.find(item => item.chapter === Number(row.target_chapter) - 1)?.canon_revision ?? 0) === row.working_canon_revision);
      if (row.status === 'published') assert(job.status === 'completed');
      if (row.status === 'discarded') assert(job.status === 'cancelled');
    }
    try { validateNetworkRevisionArchive(db, archive.projectId); } catch { fail(); }
    validateMaterialsArchive(db, archive.projectId, archive.schema, materials);
    try { validateImageTaskArchive(db, archive.projectId, images); validateCoverArchive(db, archive.projectId, covers);
      validateBookReviewArchive(db, archive.projectId); validateBookReviewExecutionArchive(db, archive.projectId);
      validateBookReviewSynthesisArchive(db, archive.projectId); validateBookIntentArchive(db, archive.projectId);
      validateBookCompletionArchive(db, archive.projectId); validateBookRepairWorkArchive(db, archive.projectId); } catch { fail(); }
    try { validateMaterialUpdateTaskArchive(db, archive.projectId, createMaterialUpdateReadHost(db, { historical: true,
        resolveDesign: (project, ref) => loadCreativeDesign(db, project, ref) }));
      validateMaterialApplicationArchive(db, archive.projectId);
      for (const row of r.material_application_evidence) {
        const evidence = parse<MaterialImpactEvidence>(row.payload!);
        assert(evidence.projectId === archive.projectId && row.project_id === evidence.projectId
          && row.application_id === evidence.applicationId && row.hash === evidence.hash && integer(row.created_at));
        // Reopen the historical candidate, sources and actual adopted review
        // records. A compact self-hash never substitutes for these originals.
        replayMaterialImpactEvidence(db, evidence);
      }
      validateMaterialApplicationPlanArchive(db, archive.projectId, createMaterialApplicationPlanReadHost(db));
      validateMaterialApplicationAdoptions(db);
    } catch { fail(); }
    validateCreationArchive(db, archive.projectId, archive.schema);
    try { validateStructurePlanArchive(db, archive.projectId, createStructurePlanReadHost(db)); } catch { fail(); }
    try { validateStructureRevisionArchive(db, archive.projectId); } catch { fail(); }
    try { validateStructureWritingArchive(db, archive.projectId, createStructureWritingArchiveHost(db, archive.projectId)); } catch { fail(); }
    validateNarrativeArchive(r, archive.projectId, db);
    validateManuscriptArchive(r, db);
    this.validateExtensions(archive, db);
    // Check JSON trace records without interpreting embedded text as executable instructions.
    for (const row of r.events) assert(object(parse(row.data!)) && text(row.type));
    assert(db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok');
  }

  private validateExtensions(archive: Archive, db: DatabaseSync): void {
    const snapshots = new StageLookup<string, JobExtensions>(jobId => {
      const row = db.prepare('SELECT payload FROM backup_job_extensions WHERE job_id=?').get(jobId);
      return row ? parse<JobExtensions>(row.payload as Value) : undefined;
    }, 2);
    for (const row of archive.rows.backup_job_extensions) {
      const pin = parse<JobExtensions>(row.payload!); exact(pin, ['id', 'projectId', 'jobId', 'hash', 'createdAt', 'skills', 'servers', 'limits']); assert(pin.projectId === archive.projectId && pin.jobId === row.job_id && text(pin.id) && hash(pin.hash) && integer(pin.createdAt));
      const reference = archive.rows.job_extensions.find(item => item.job_id === row.job_id); assert(reference && reference.id === pin.id && reference.hash === pin.hash);
      const refs = parse<{ skillVersionIds: string[]; serverVersionIds: string[]; limits: JobExtensions['limits'] }>(reference.payload!);
      assert(hashText(stable(refs)) === pin.hash && stable(refs.skillVersionIds) === stable(pin.skills.map(item => item.id).sort()) && stable(refs.serverVersionIds) === stable(pin.servers.map(item => item.id).sort()) && stable(refs.limits) === stable(pin.limits));
      assert(integer(pin.limits.maxCalls, 1) && pin.limits.maxCalls <= 100000 && integer(pin.limits.maxResultBytes, 1) && pin.limits.maxResultBytes <= 65536 && integer(pin.limits.maxTotalResultBytes, pin.limits.maxResultBytes) && pin.limits.maxTotalResultBytes <= 268435456);
      assert(pin.skills.length <= 32 && pin.servers.length <= 16 && new Set(pin.skills.map(s => s.skillId)).size === pin.skills.length && new Set(pin.servers.map(s => s.serverId)).size === pin.servers.length);
      for (const skill of pin.skills) { exact(skill, ['id', 'skillId', 'name', 'description', 'files', 'hash', 'createdAt']); const parsed = parseSkillPackage(skill.files); assert(parsed.hash === skill.hash && parsed.name === skill.name && parsed.description === skill.description && text(skill.id) && text(skill.skillId) && integer(skill.createdAt)); }
      for (const server of pin.servers) this.validateServer(server);
    }
    const bindings = new Map(archive.rows.backup_mcp_bindings.map(row => {
      const server = parse<McpServerVersion>(row.payload!), source = snapshots.get(String(row.job_id))?.servers.find(item => item.serverId === row.source_server_id);
      this.validateServer(server); assert(source && compatible(source, server));
      return [String(row.id), { job_id: row.job_id, source_server_id: row.source_server_id }];
    }));
    for (const head of archive.rows.backup_mcp_heads) { const binding = bindings.get(String(head.binding_id)); assert(binding && binding.job_id === head.job_id && binding.source_server_id === head.source_server_id); }
    for (const row of archive.rows.extension_calls) {
      const call = parse<import('../extensions/types.js').ExtensionCall>(row.payload!), pin = snapshots.get(String(row.job_id));
      assert(pin && call.id === row.id && call.projectId === archive.projectId && call.jobId === row.job_id && call.operationId === row.operation_id && call.snapshotId === pin.id && call.snapshotHash === pin.hash && hash(call.contextHash));
      assert(call.kind === 'skill' ? pin.skills.some(skill => skill.skillId === call.extensionId && skill.id === call.versionId && Object.hasOwn(skill.files, call.toolName)) : call.kind === 'mcp' && pin.servers.some(server => server.serverId === call.extensionId && server.id === call.versionId && server.tools.some(tool => tool.name === call.toolName)));
      if (call.runtimeBindingId !== undefined) { const binding = bindings.get(call.runtimeBindingId); assert(call.kind === 'mcp' && binding && binding.job_id === call.jobId && binding.source_server_id === call.extensionId); }
      if (row.outcome !== null) {
        const outcome = parse<import('../extensions/types.js').ExtensionCallOutcome>(row.outcome!);
        assert(['succeeded', 'failed', 'cancelled'].includes(outcome.status) && typeof outcome.text === 'string' && Buffer.byteLength(outcome.text) === row.result_bytes && Number(row.result_bytes) <= pin.limits.maxResultBytes);
        assert(outcome.status === 'succeeded' ? outcome.errorCode === null && text(row.artifact_id) : row.artifact_id === null && typeof outcome.errorCode === 'string');
      } else assert(row.artifact_id === null && row.finished_at === null && row.result_bytes === 0);
    }
  }
  private validateServer(server: McpServerVersion): void {
    exact(server, ['id', 'serverId', 'displayName', 'transport', 'tools', 'hash', 'createdAt', ...(server.credentialRef === undefined ? [] : ['credentialRef'])]);
    assert(text(server.id) && text(server.serverId) && text(server.displayName) && hash(server.hash) && integer(server.createdAt) && (server.credentialRef === undefined || text(server.credentialRef)) && Array.isArray(server.tools) && server.tools.length <= 64);
    validateMcpTransport(server.transport); server.tools.forEach(validateMcpToolDefinition);
    const content = { displayName: server.displayName, transport: server.transport, ...(server.credentialRef === undefined ? {} : { credentialRef: server.credentialRef }), tools: [...server.tools].sort((a, b) => a.name.localeCompare(b.name)) };
    assert(hashText(stable(content)) === server.hash);
  }
  private warnings(archive: Archive): string[] {
    const result = ['恢复后不会自动运行任务；模型连接和 MCP 执行权限须在本机重新选择。', '未来新任务的扩展选择设为空；历史任务保留原固定版本。'];
    if (archive.rows.model_requests.some(row => row.outcome === null)) result.push('未结算模型请求将记为用量未知，仍计入原请求上限。');
    if (archive.rows.material_update_tasks.length) result.push('材料更新任务恢复后须明确继续；候选设计不会自动采用，旧请求原件和费用会保留。');
    if (archive.rows.material_application_plan_requests.length) result.push('材料应用规划恢复后须明确继续；原规划请求和费用会保留，恢复不会自动采用旧请求或重新购买。');
    if (archive.rows.structure_plan_tasks.length || archive.rows.structure_plan_adoptions.length)
      result.push('结构改稿恢复后不会自动继续；规划与写作的原费用共用既定预算，缺少原执行记录时不能重新购买。');
    if (archive.rows.material_update_requests.some(row => row.outcome === null)) result.push('未完成的材料更新请求保留原状态；已付费或晚到结果不会自动获得采用权限，也不会自动重复购买。');
    const policies = new Set(archive.rows.policy_versions.map(row => row.hash));
    if (archive.rows.candidates.some(row => !policies.has(parse<Candidate>(row.payload!).policyHash))) result.push('旧版本仅保留政策 hash，早期未保存的政策正文无法补造。');
    const winningIds = new Set(archive.rows.chapter_versions.flatMap(row => row.report_ids === null ? [] : parse<string[]>(row.report_ids!)));
    if (archive.rows.reports.some(row => !winningIds.has(String(row.id)))) result.push('未获胜审稿保留原始观察，可能包含错误来源或提案；恢复不会把它们视为已通过门禁。');
    return result;
  }
  inspectProjectBackup(serialized: string): BackupPreview {
    const archive = this.decode(serialized); this.stage(archive); const r = archive.rows, p = r.projects[0]!;
    return { format: BACKUP_FORMAT, backupId: archive.backupId, createdAt: archive.createdAt, project: { id: archive.projectId, title: String(p.title), chapters: Number(p.chapter_count), canonRevision: Number(p.canon_revision) },
      counts: { jobs: r.jobs.length, candidates: r.candidates.length, reports: r.reports.length, plans: r.narrative_plans.length, modelRequests: r.model_requests.length, extensionCalls: r.extension_calls.length },
      bytes: Buffer.byteLength(serialized), target: this.db.prepare('SELECT id FROM projects WHERE id=?').get(archive.projectId) ? this.getRestoration(archive.projectId) : null, warnings: this.warnings(archive) };
  }
  restoreProjectBackup(serialized: string, options: RestoreOptions): RestoreResult {
    const archive = this.decode(serialized); this.stage(archive);
    assert(object(options) && ['import', 'replace'].includes(options.mode) && Object.keys(options).every(key => ['mode', 'expectedProjectFingerprint'].includes(key)));
    const result = this.host.transaction(() => {
      const restored = this.restore(archive, options); this.host.onRestoreStage('before-commit'); return restored;
    }, false, true);
    this.host.onRestoreStage('after-commit'); return result;
  }
  private restore(archive: Archive, options: RestoreOptions, point?: PreparedPoint,
    orderedEvents: Iterable<Row> = archive.rows.events.toSorted((a, b) => Number(a.sequence) - Number(b.sequence))): RestoreResult {
    const pid = archive.projectId, previous = this.db.prepare('SELECT * FROM projects WHERE id=?').get(pid), previousFences = new Map<string, number>();
    const previousImageFences = new Map<string, number>();
    const previousBookReviewFences = new Map<string, number>();
    const previousMaterialUpdateFences = new Map<string, number>();
    if (options.mode === 'import' ? !!previous : !previous) fail('BACKUP_PROJECT_CONFLICT', 'Choose import or explicit replacement of this exact project.');
    let restorePointId: string | null = null, generation = 1;
    if (previous) {
      if (!hash(options.expectedProjectFingerprint) || options.expectedProjectFingerprint !== this.fingerprint(pid)) fail('BACKUP_CONFLICT', 'The project changed after the restore preview.');
      // The workbench runner knows only its own transports. Check durable leases
      // in this same write transaction so a second process cannot still own the
      // project when its accepted history and request owners are replaced.
      if (this.db.prepare("SELECT 1 FROM jobs WHERE project_id=? AND status='running' AND lease_until>? LIMIT 1").get(pid, this.host.now()))
        fail('JOB_BUSY', 'Pause active writing or wait for its lease to expire before restoring.');
      if (this.db.prepare("SELECT 1 FROM image_tasks WHERE project_id=? AND status='running' AND lease_until>? LIMIT 1").get(pid, this.host.now()))
        fail('IMAGE_TASK_BUSY', 'Pause active image tasks and wait for their requests to finish before restoring.');
      if (this.db.prepare("SELECT 1 FROM book_review_tasks WHERE project_id=? AND status='running' AND lease_until>? LIMIT 1").get(pid, this.host.now()))
        fail('BOOK_REVIEW_BUSY', 'Pause active whole-book reading before restoring.');
      if (this.db.prepare("SELECT 1 FROM material_update_tasks WHERE project_id=? AND status='running' AND lease_until>? LIMIT 1").get(pid, this.host.now()))
        fail('MATERIAL_UPDATE_BUSY', 'Pause active material updates or wait for their lease to expire before restoring.');
      if (this.db.prepare("SELECT 1 FROM material_applications WHERE project_id=? AND lease_token IS NOT NULL AND lease_until>? LIMIT 1").get(pid, this.host.now()))
        fail('MATERIAL_APPLICATION_PLAN_BUSY', 'Pause active material application planning or wait for its lease to expire before restoring.');
      if (this.db.prepare("SELECT 1 FROM structure_plan_tasks WHERE project_id=? AND lease_token IS NOT NULL AND lease_until>? LIMIT 1").get(pid, this.host.now()))
        fail('STRUCTURE_PLAN_BUSY', 'Pause active structure planning or wait for its lease to expire before restoring.');
      const previousGeneration = this.getRestorationState(pid).generation; assert(incrementable(previousGeneration)); generation = previousGeneration + 1;
      for (const row of this.db.prepare('SELECT id,fence FROM jobs WHERE project_id=?').all(pid)) previousFences.set(String(row.id), Number(row.fence));
      for (const row of this.db.prepare('SELECT id,fence FROM image_tasks WHERE project_id=?').all(pid)) previousImageFences.set(String(row.id), Number(row.fence));
      for (const row of this.db.prepare('SELECT id,fence FROM book_review_tasks WHERE project_id=?').all(pid)) previousBookReviewFences.set(String(row.id), Number(row.fence));
      for (const row of this.db.prepare('SELECT id,fence FROM material_update_tasks WHERE project_id=?').all(pid)) previousMaterialUpdateFences.set(String(row.id), Number(row.fence));
      restorePointId = randomUUID();
      if (point) {
        assert(point.fingerprint === options.expectedProjectFingerprint && point.metadata.projectId === pid);
        this.insertPoint(restorePointId, point);
      } else {
        this.host.assertRecoveryPointCapacity(pid);
        const before = this.encode(this.archive(pid));
        this.db.prepare('INSERT INTO backup_restore_points VALUES (?,?,?,?,?,?,?)').run(restorePointId, pid, String(previous.title), this.host.now(), Number(previous.chapter_count), hashText(before), before);
      }
    }
    // An imported source may already have the same numerical generation as this
    // destination. Advance beyond every new-task binding so no portable ticket
    // can become current merely by that collision. Old archives keep their rule.
    const includeGeneration = (value: unknown) => { assert(incrementable(value)); generation = Math.max(generation, Number(value) + 1); };
    for (const row of archive.rows.material_update_tasks) includeGeneration(row.generation);
    for (const row of archive.rows.material_applications) includeGeneration(row.generation);
    for (const row of archive.rows.structure_revision_preparations) includeGeneration(row.generation);
    for (const row of archive.rows.structure_writing_scopes) includeGeneration(row.generation);
    for (const row of archive.rows.structure_plan_tasks) includeGeneration(row.generation);
    for (const table of ['material_update_requests', 'material_update_received_outputs', 'material_application_plan_requests', 'material_application_plan_received_outputs', 'structure_plan_requests', 'structure_plan_received_outputs'] as const)
      for (const row of archive.rows[table]) includeGeneration(parse<{ restorationGeneration: number }>(row.binding!).restorationGeneration);
    // Foreign-key cycles (jobs <-> candidates) are checked at COMMIT, never disabled.
    this.db.exec('PRAGMA defer_foreign_keys=ON');
    if (previous) {
      for (const table of [...TABLES].reverse().filter(table => !['jobs', 'candidates', 'projects'].includes(table)
        && !BILLING_TABLES.has(table) && !RETAINED_IMAGE_TABLES.has(table) && !RETAINED_BOOK_TABLES.has(table)
        && !RETAINED_STRUCTURE_PLAN_TABLES.has(table) && !RETAINED_MATERIAL_APPLICATION_PLAN_TABLES.has(table) && !RETAINED_MATERIAL_UPDATE_TABLES.has(table) && !RETAINED_COMPLETION_TABLES.has(table) && !RETAINED_APPLICATION_TABLES.has(table))) {
        // Preserve structural handoffs independently of replaceable execution
        // history. An old snapshot cannot grant a second paid writer.
        const retained = table === 'material_application_adoptions'
          ? " AND json_extract(payload,'$.version')<>'material-application-adoption-v2'" : '';
        this.db.prepare(`DELETE FROM ${table} WHERE ${selector(table)}${retained}`).run(pid);
      }
      this.db.prepare('DELETE FROM backup_project_state WHERE project_id=?').run(pid);
      this.db.prepare('UPDATE jobs SET candidate_id=NULL WHERE project_id=?').run(pid);
      this.db.prepare('DELETE FROM candidates WHERE project_id=?').run(pid); this.db.prepare('DELETE FROM jobs WHERE project_id=?').run(pid); this.db.prepare('DELETE FROM projects WHERE id=?').run(pid);
    }
    const rows = archive.rows;
    const originalConnections = new Map(rows.job_connections.map(row => [String(row.job_id), String(row.connection_id)]));
    const recoveries = rows.jobs.map(job => ({ job_id: job.id!, project_id: pid, original_connection_id: originalConnections.get(String(job.id)) ?? archive.rows.backup_job_recovery.find(r => r.job_id === job.id)?.original_connection_id ?? null, configured: 0 }));
    const pausedJobIds: string[] = [];
    const pausedImageTaskIds: string[] = [];
    const pausedBookReviewTaskIds: string[] = [];
    const pausedMaterialUpdateTaskIds: string[] = [];
    const transform = (table: Table, original: Row): Row => {
      const row = { ...original };
      if (table === 'jobs') {
      // Source lease epochs are not portable authority. Only this environment's
      // displaced job epoch matters; an import starts with a fresh local epoch.
      const previousFence = previousFences.get(String(row.id)) ?? 0; assert(incrementable(previousFence));
      row.fence = previousFence + 1; row.lease_token = null; row.lease_until = null;
      if (!['completed', 'cancelled'].includes(String(row.status))) { row.status = 'paused'; row.reason = 'backup-restored'; pausedJobIds.push(String(row.id)); }
      }
      if (table === 'image_tasks') {
        const previousFence = previousImageFences.get(String(row.id)) ?? 0; assert(incrementable(previousFence));
        row.fence = previousFence + 1; row.generation = generation; row.lease_token = null; row.lease_until = null;
        row.updated_at = this.host.now();
        if (!['completed', 'cancelled'].includes(String(row.status))) {
          row.status = 'paused'; row.reason = 'backup-restored'; pausedImageTaskIds.push(String(row.id));
        }
      }
      if (table === 'book_review_tasks') {
        const previousFence = previousBookReviewFences.get(String(row.id)) ?? 0; assert(incrementable(previousFence));
        row.fence = previousFence + 1; row.generation = generation; row.lease_token = null; row.lease_until = null;
        row.updated_at = this.host.now();
        if (!['stale', 'cancelled'].includes(String(row.status))) {
          row.status = 'paused'; row.reason = 'backup-restored'; pausedBookReviewTaskIds.push(String(row.id));
        }
      }
      if (table === 'material_update_tasks') {
        const previousFence = previousMaterialUpdateFences.get(String(row.id)) ?? 0; assert(incrementable(previousFence));
        row.fence = previousFence + 1; row.generation = generation; row.lease_token = null; row.lease_until = null;
        row.updated_at = this.host.now();
        if (!['activated', 'cancelled', 'stale'].includes(String(row.status))) {
          row.status = 'paused'; row.reason = 'backup-restored'; pausedMaterialUpdateTaskIds.push(String(row.id));
        }
      }
      if (['model_requests', 'extension_calls', 'canon_read_scopes', 'creation_versions', 'material_read_scopes', 'structure_writing_scopes'].includes(table)) { row.owner_token = randomUUID(); row.owner_fence = 0; }
      if (table === 'model_requests' && row.outcome === null) {
      row.outcome = JSON.stringify({ status: 'failed', usage: { status: 'unknown' }, errorCode: 'PROVIDER_ERROR' }); row.finished_at = this.host.now();
      }
      if (table === 'extension_calls' && row.outcome === null) {
      row.outcome = stable({ status: 'failed', text: '', errorCode: 'UNAVAILABLE' }); row.finished_at = this.host.now();
      }
      if (table === 'image_attempts' && row.outcome === null) {
        // Execution is interrupted, but the independent billing/output authority
        // remains open for the original request's eventual paid result.
        row.outcome = JSON.stringify({ status: 'failed', usage: { status: 'unknown' }, errorCode: 'PROVIDER_ERROR' }); row.finished_at = this.host.now();
      }
      if (table === 'book_review_requests' && row.outcome === null) {
        row.outcome = JSON.stringify({ status: 'failed', usage: { status: 'unknown' }, errorCode: 'PROVIDER_ERROR' }); row.finished_at = this.host.now();
      }
      // Material update and application planner requests retain their exact outcome, including
      // null. The separate billing ledger may already be settled or settle late;
      // the new task generation prevents either case from reviving adoption.
      if (table === 'book_review_runtime') row.connection_id = null;
      return row;
    };
    try {
      for (const table of TABLES) {
        if (table === 'job_connections' || table === 'backup_mcp_heads' || table === 'material_application_adoptions' || BILLING_TABLES.has(table) || RETAINED_IMAGE_TABLES.has(table)
          || RETAINED_BOOK_TABLES.has(table) || RETAINED_STRUCTURE_PLAN_TABLES.has(table) || RETAINED_MATERIAL_APPLICATION_PLAN_TABLES.has(table) || RETAINED_MATERIAL_UPDATE_TABLES.has(table) || RETAINED_COMPLETION_TABLES.has(table) || RETAINED_APPLICATION_TABLES.has(table)) continue;
        // Validation interprets execution history by its original sequence. Keep
        // that order while allocating fresh local numbers; portable array order
        // is not authority. File restores pass a bounded ordered SQL iterator.
        const items = table === 'events' ? orderedEvents : table === 'backup_job_recovery' ? recoveries : table === 'project_extensions' ? [{ project_id: pid, payload: JSON.stringify({ skillIds: [], serverIds: [] }) }] : rows[table];
        const columns = this.db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name)).filter(key => table !== 'events' || key !== 'sequence');
        const insert = this.db.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
        for (const original of items) { const row = transform(table, original); insert.run(...columns.map(column => row[column]!)); }
      }
      const billing = new BillingPersistence(this.db);
      for (const row of rows.billing_requests) billing.reserve(parse<BillingSnapshot>(row.snapshot!), row.outcome === null ? null : parse(row.outcome!), row.finished_at === null ? null : Number(row.finished_at));
      for (const row of rows.billing_observations) billing.mergeObservation(parse<BillingObservation>(row.payload!));
      billing.migrateLegacy(pid);
      // Paid originals and previews survive project replacement exactly like
      // the independent ledger. Same identity/different bytes is a transaction
      // conflict, never an overwrite or a reason to call the provider again.
      for (const table of ['image_received_outputs', 'image_asset_bytes'] as const) {
        const columns = this.db.prepare(`PRAGMA table_info(${table})`).all().map(row => String(row.name));
        const find = this.db.prepare(table === 'image_received_outputs' ? 'SELECT * FROM image_received_outputs WHERE id=?'
          : 'SELECT * FROM image_asset_bytes WHERE output_id=? AND role=?');
        const insert = this.db.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`);
        for (const row of rows[table]) {
          const previous = table === 'image_received_outputs' ? find.get(row.id!) : find.get(row.output_id!, row.role!);
          if (previous) { if (stable(previous) !== stable(row)) fail('BACKUP_ID_CONFLICT'); }
          else insert.run(...columns.map(column => row[column]!));
        }
      }
      for (const table of ['book_review_received_outputs', ...BOOK_REPAIR_WORK_RETAINED_TABLES, ...MATERIAL_UPDATE_RETAINED_TABLES, ...MATERIAL_APPLICATION_PLAN_RETAINED_TABLES, 'structure_plan_received_outputs'] as const) {
        const columns = this.db.prepare(`PRAGMA table_info(${table})`).all().map(column => String(column.name));
        for (const row of rows[table]) {
          const previous = this.db.prepare(`SELECT * FROM ${table} WHERE id=? OR request_id=?`).all(row.id!, row.request_id!);
          if (previous.length) { if (previous.some(value => stable(value) !== stable(row))) fail('BACKUP_ID_CONFLICT'); }
          else this.db.prepare(`INSERT INTO ${table}(${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
              .run(...columns.map(column => row[column]!));
        }
      }
      // Child ownership is independent history: an older restore cannot remove
      // already-created children or give a fixed parent budget a fresh counter.
      for (const row of rows.book_completion_anchors) {
        const collisions = this.db.prepare(`SELECT * FROM book_completion_anchors
          WHERE id=? OR (task_id=? AND ordinal=?) OR (kind=? AND child_id=?)`)
          .all(row.id!, row.task_id!, row.ordinal!, row.kind!, row.child_id!);
        if (collisions.length) { if (collisions.some(previous => stable(previous) !== stable(row))) fail('BACKUP_ID_CONFLICT'); }
        else {
          const columns = this.db.prepare('PRAGMA table_info(book_completion_anchors)').all().map(column => String(column.name));
          this.db.prepare(`INSERT INTO book_completion_anchors(${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
            .run(...columns.map(column => row[column]!));
        }
      }
      for (const row of rows.material_application_anchors) {
        const collisions = this.db.prepare(`SELECT * FROM material_application_anchors
          WHERE id=? OR (application_id=? AND ordinal=?) OR (kind=? AND child_id=?)`)
          .all(row.id!, row.application_id!, row.ordinal!, row.kind!, row.child_id!);
        if (collisions.length) { if (collisions.some(previous => stable(previous) !== stable(row))) fail('BACKUP_ID_CONFLICT'); }
        else {
          const columns = this.db.prepare('PRAGMA table_info(material_application_anchors)').all().map(column => String(column.name));
          this.db.prepare(`INSERT INTO material_application_anchors(${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
            .run(...columns.map(column => row[column]!));
        }
      }
      for (const row of rows.structure_plan_adoptions) {
        const collisions = this.db.prepare(`SELECT * FROM structure_plan_adoptions
          WHERE task_id=? OR preparation_id=? OR writer_job_id=?`).all(row.task_id!, row.preparation_id!, row.writer_job_id!);
        if (collisions.length) { if (collisions.some(previous => stable(previous) !== stable(row))) fail('BACKUP_ID_CONFLICT'); }
        else {
          const columns = this.db.prepare('PRAGMA table_info(structure_plan_adoptions)').all().map(column => String(column.name));
          this.db.prepare(`INSERT INTO structure_plan_adoptions(${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`)
            .run(...columns.map(column => row[column]!));
        }
      }
      for (const row of rows.material_application_adoptions) {
        const previous = this.db.prepare('SELECT * FROM material_application_adoptions WHERE application_id=?').get(row.application_id!);
        if (previous) { if (stable(previous) !== stable(row)) fail('BACKUP_ID_CONFLICT'); }
        else this.db.prepare('INSERT INTO material_application_adoptions(application_id,project_id,payload,hash,created_at) VALUES(?,?,?,?,?)')
          .run(row.application_id!, row.project_id!, row.payload!, row.hash!, row.created_at!);
      }
      restoreStructurePlans(this.db, pid, generation, this.host.now());
      restoreBookCompletions(this.db, pid, generation, this.host.now());
      restoreMaterialApplications(this.db, pid, generation, this.host.now());
    }
    catch (error) {
      if (sqliteFull(error)) fail('BACKUP_TOO_LARGE', 'The database has reached its capacity.');
      // Ledger identities share the restore conflict contract with novel rows.
      // Only capacity failures retain their distinct recovery guidance.
      if (error instanceof DomainError && ['BACKUP_TOO_LARGE', 'PROJECT_CAPACITY_EXCEEDED', 'CAPACITY_PROFILE_UNSUPPORTED', 'BILLING_OBSERVATION_LIMIT'].includes(error.code)) throw error;
      fail('BACKUP_ID_CONFLICT', 'An imported identity belongs to another project. No project was changed.');
    }
    this.db.prepare('INSERT INTO backup_project_state VALUES (?,?,?,?,?)').run(pid, Number(archive.archived), generation, this.host.now(), archive.backupId);
    for (const job of rows.jobs) this.host.event(pid, String(job.id), 'job.restored', { backupId: archive.backupId, pendingUsage: 'unknown', generation });
    for (const task of this.db.prepare('SELECT id,fence FROM book_review_tasks WHERE project_id=?').all(pid))
      this.bookReviewEvent(pid, String(task.id), 'book-review.restored', { fence: Number(task.fence), generation });
    assert(this.db.prepare('PRAGMA foreign_key_check').all().length === 0);
    return { projectId: pid, generation, restorePointId, pausedJobIds, pausedImageTaskIds, pausedBookReviewTaskIds, pausedMaterialUpdateTaskIds,
      restoration: { ...this.getRestorationState(pid), fingerprint: this.fingerprint(pid) } };
  }
  listRestorePoints(projectId: string): RestorePoint[] {
    this.requireProject(projectId);
    return this.db.prepare('SELECT p.id,p.project_id,p.title,p.created_at,p.chapters,p.hash,COALESCE(f.bytes,length(CAST(p.payload AS BLOB))) AS bytes FROM backup_restore_points p LEFT JOIN backup_restore_point_files f ON f.point_id=p.id WHERE p.project_id=? ORDER BY p.created_at DESC,p.rowid DESC').all(projectId)
      .map(row => ({ id: String(row.id), projectId, title: String(row.title), createdAt: Number(row.created_at), chapters: Number(row.chapters), bytes: Number(row.bytes), hash: String(row.hash) }));
  }
  restoreProjectPoint(projectId: string, pointId: string, options: { expectedProjectFingerprint: string }): RestoreResult {
    const row = this.db.prepare('SELECT payload,hash FROM backup_restore_points WHERE id=? AND project_id=?').get(pointId, projectId);
    if (!row) fail('RESTORE_POINT_NOT_FOUND', 'The recovery point does not belong to the project.');
    if (this.db.prepare('SELECT 1 FROM backup_restore_point_files WHERE point_id=?').get(pointId)) fail('BACKUP_FILE_REQUIRED', 'Use the file API for this recovery point.');
    assert(hashText(String(row.payload)) === row.hash);
    return this.restoreProjectBackup(String(row.payload), { mode: 'replace', expectedProjectFingerprint: options.expectedProjectFingerprint });
  }
  setProjectArchived(projectId: string, archived: boolean, expectedProjectFingerprint?: string) {
    assert(typeof archived === 'boolean');
    return this.host.transaction(() => {
      this.requireProject(projectId);
      if (expectedProjectFingerprint !== undefined && expectedProjectFingerprint !== this.fingerprint(projectId)) fail('BACKUP_CONFLICT');
      this.db.prepare('INSERT INTO backup_project_state VALUES (?,?,0,NULL,NULL) ON CONFLICT(project_id) DO UPDATE SET archived=excluded.archived').run(projectId, Number(archived));
      if (archived) for (const job of this.db.prepare("SELECT id FROM jobs WHERE project_id=? AND status NOT IN ('completed','cancelled')").all(projectId)) {
        this.db.prepare("UPDATE jobs SET status='paused',reason='project-archived',lease_token=NULL,lease_until=NULL,fence=fence+1 WHERE id=?").run(job.id!);
        this.host.event(projectId, String(job.id), 'job.archived', {});
      }
      // Revoke image execution in the same transaction as the archive flag.
      // Original request tickets retain accounting/output rights while transports
      // join, but may no longer advance or adopt into the archived project.
      if (archived) {
        pauseBookCompletionsForArchive(this.db, projectId, this.host.now());
        pauseMaterialApplicationsForArchive(this.db, projectId, this.host.now());
        pauseStructurePlansForArchive(this.db, projectId, this.host.now());
        if (this.db.prepare("SELECT 1 FROM book_review_tasks WHERE project_id=? AND status NOT IN ('stale','cancelled') AND fence>=? LIMIT 1").get(projectId, Number.MAX_SAFE_INTEGER))
          fail('BOOK_REVIEW_FENCE_LIMIT', 'This whole-book task cannot acquire another execution generation.');
        const reviewTasks = this.db.prepare("SELECT id,fence FROM book_review_tasks WHERE project_id=? AND status NOT IN ('stale','cancelled')").all(projectId);
        this.db.prepare("UPDATE book_review_tasks SET status='paused',reason='project-archived',lease_token=NULL,lease_until=NULL,fence=fence+1,updated_at=? WHERE project_id=? AND status NOT IN ('stale','cancelled')")
          .run(this.host.now(), projectId);
        for (const task of reviewTasks) this.bookReviewEvent(projectId, String(task.id), 'book-review.paused', { reason: 'project-archived', fence: Number(task.fence) + 1 });
        if (this.db.prepare("SELECT 1 FROM image_tasks WHERE project_id=? AND status NOT IN ('completed','cancelled') AND fence>=? LIMIT 1").get(projectId, Number.MAX_SAFE_INTEGER))
          fail('IMAGE_TASK_FENCE_LIMIT', 'This image task cannot acquire another execution generation.');
        this.db.prepare("UPDATE image_tasks SET status='paused',reason='project-archived',lease_token=NULL,lease_until=NULL,fence=fence+1,updated_at=? WHERE project_id=? AND status NOT IN ('completed','cancelled')")
          .run(this.host.now(), projectId);
      }
      return { archived };
    });
  }
  getJobRecovery(projectId: string, jobId: string): JobRecovery | null {
    const job = this.host.getJob(projectId, jobId), record = this.db.prepare('SELECT * FROM backup_job_recovery WHERE project_id=? AND job_id=?').get(projectId, jobId);
    if (!record) return null;
    const pin = this.host.getJobExtensions(projectId, jobId), connection = this.db.prepare('SELECT connection_id FROM job_connections WHERE job_id=?').get(jobId);
    const mcp = pin.servers.map(source => {
      const binding = this.db.prepare('SELECT b.id,b.payload FROM backup_mcp_heads h JOIN backup_mcp_bindings b ON b.id=h.binding_id WHERE h.job_id=? AND h.source_server_id=?').get(jobId, source.serverId);
      const target = binding ? parse<McpServerVersion>(binding.payload as Value) : null;
      return { sourceServerId: source.serverId, displayName: source.displayName, sourceVersionId: source.id, bindingId: binding ? String(binding.id) : null, targetServerId: target?.serverId ?? null, targetVersionId: target?.id ?? null };
    });
    return { projectId, jobId, expectedFence: job.fence, needsConfiguration: !record.configured || !connection || mcp.some(item => item.bindingId === null), originalConnectionId: record.original_connection_id == null ? null : String(record.original_connection_id), connectionId: connection ? String(connection.connection_id) : null, mcp };
  }
  assertRecovered(projectId: string, jobId: string): void { if (this.getJobRecovery(projectId, jobId)?.needsConfiguration) fail('RESTORATION_REQUIRED', 'Reconnect the model and approve restored MCP tools before resuming.'); }
  configureRestoredJob(projectId: string, jobId: string, input: ConfigureRestoredJob): NovelJob {
    exact(input, ['expectedFence', 'connectionId', 'mcpBindings']); assert(integer(input.expectedFence) && text(input.connectionId) && Array.isArray(input.mcpBindings));
    return this.host.transaction(() => {
      const recovery = this.getJobRecovery(projectId, jobId), job = this.host.getJob(projectId, jobId); this.assertAvailable(projectId);
      if (!recovery) fail('RESTORATION_NOT_REQUIRED');
      if (!['paused', 'blocked'].includes(job.status) || job.fence !== input.expectedFence) fail('BACKUP_CONFLICT');
      const pin = this.host.getJobExtensions(projectId, jobId);
      assert(input.mcpBindings.length === pin.servers.length && new Set(input.mcpBindings.map(binding => binding.sourceServerId)).size === pin.servers.length);
      const bindings = input.mcpBindings.map(binding => {
        exact(binding, ['sourceServerId', 'targetServerId', 'expectedVersionId']);
        const source = pin.servers.find(server => server.serverId === binding.sourceServerId); assert(source && text(binding.targetServerId) && text(binding.expectedVersionId));
        const local = this.host.getMcpServer(binding.targetServerId);
        if (!local.enabled) fail('EXTENSION_NOT_ALLOWED', 'Enable the local installation before approving it for recovery.');
        if (local.currentVersionId !== binding.expectedVersionId) fail('EXTENSION_VERSION_CONFLICT');
        if (!compatible(source, local.version)) fail('RESTORATION_MCP_MISMATCH', 'The local approved tools do not match the historical schemas.');
        return { source, target: local.version, id: randomUUID() };
      });
      this.db.prepare('INSERT INTO job_connections VALUES (?,?) ON CONFLICT(job_id) DO UPDATE SET connection_id=excluded.connection_id').run(jobId, input.connectionId);
      for (const binding of bindings) {
        this.db.prepare('INSERT INTO backup_mcp_bindings VALUES (?,?,?,?,?,?)').run(binding.id, projectId, jobId, binding.source.serverId, JSON.stringify(binding.target), this.host.now());
        this.db.prepare('INSERT INTO backup_mcp_heads VALUES (?,?,?) ON CONFLICT(job_id,source_server_id) DO UPDATE SET binding_id=excluded.binding_id').run(jobId, binding.source.serverId, binding.id);
      }
      this.db.prepare('UPDATE backup_job_recovery SET configured=1 WHERE job_id=?').run(jobId);
      this.db.prepare('UPDATE jobs SET fence=fence+1 WHERE id=?').run(jobId);
      this.host.event(projectId, jobId, 'job.restoration-configured', { connectionId: input.connectionId, bindings: bindings.map(binding => ({ bindingId: binding.id, sourceServerId: binding.source.serverId, targetServerId: binding.target.serverId, targetVersionId: binding.target.id })) });
      return this.host.getJob(projectId, jobId);
    });
  }
  resolveJobMcpRuntime(lease: Lease, historicalServerId: string): JobMcpRuntime {
    this.host.assertLease(lease);
    const source = this.host.getJobExtensions(lease.projectId, lease.jobId).servers.find(server => server.serverId === historicalServerId);
    if (!source) fail('EXTENSION_NOT_ALLOWED');
    if (!this.db.prepare('SELECT 1 FROM backup_job_recovery WHERE job_id=?').get(lease.jobId)) return { server: source };
    this.assertRecovered(lease.projectId, lease.jobId);
    const row = this.db.prepare('SELECT b.id,b.payload FROM backup_mcp_heads h JOIN backup_mcp_bindings b ON b.id=h.binding_id WHERE h.job_id=? AND h.source_server_id=?').get(lease.jobId, historicalServerId);
    if (!row) fail('RESTORATION_REQUIRED');
    return { bindingId: String(row.id), server: parse<McpServerVersion>(row.payload as Value) };
  }
}
