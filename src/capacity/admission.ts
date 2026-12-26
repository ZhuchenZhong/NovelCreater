import type { DatabaseSync } from 'node:sqlite';
import { DomainError } from '../core/domain.js';
import { BACKUP_FILE_LIMITS } from '../backup/file-codec.js';
import type { BackupTable } from '../backup/projection.js';
import type { ProjectCapacityMeter } from './meter.js';
import type { CapacityChannels } from './channels.js';
import type { CapacityJobControl } from './job-control.js';
import type { ImageCapacityChannels } from './image-channels.js';
import type { BookReviewCapacityChannels } from './book-review-channels.js';
import type { BookCompletionCapacityControl } from './completion-control.js';
import type { BookIntentCapacityControl } from './intent-control.js';
import type { BookRepairWorkCapacityChannels } from './repair-work-channels.js';
import type { MaterialUpdateCapacityChannels } from './material-update-channels.js';
import type { MaterialApplicationCapacityControl } from './material-application-control.js';
import type { MaterialApplicationPlanCapacityChannels } from './material-application-plan-channels.js';
import type { StructurePlanCapacityChannels } from './structure-plan-channels.js';
import { sumReservationCosts } from './reservation-cost.js';

export interface ProjectCapacityLimits {
  compressedBytes: number; expandedBytes: number; recordBytes: number;
  tableRows: number; totalRows: number; stagePages: number;
}
export const PROJECT_CAPACITY_LIMITS: Readonly<ProjectCapacityLimits> = Object.freeze({
  compressedBytes: BACKUP_FILE_LIMITS.compressedBytes, expandedBytes: BACKUP_FILE_LIMITS.expandedBytes,
  recordBytes: BACKUP_FILE_LIMITS.recordBytes, tableRows: BACKUP_FILE_LIMITS.tableRows,
  totalRows: BACKUP_FILE_LIMITS.totalRows, stagePages: 524288,
});
export interface ProjectCapacityUsage {
  frameBytes: number; logicalBytes: number; rows: number; stagePages: number;
  maxRecordBytes: number; tableRows: Partial<Record<BackupTable, number>>;
}
const SCHEMA = `
CREATE TABLE IF NOT EXISTS capacity_admission_baselines (
 project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, profile TEXT NOT NULL, usage TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS capacity_admission_dirty (project_id TEXT PRIMARY KEY) STRICT;
`;
const CHANNEL_TABLES = ['capacity_model_channels', 'capacity_extension_channels', 'capacity_output_channels', 'capacity_reconciliation_channels', 'capacity_job_controls'];
function fail(dimension: string): never {
  throw new DomainError('PROJECT_CAPACITY_EXCEEDED', `Project capacity exceeded (${dimension}); keep existing results and reduce or split new work.`);
}

/** A transaction-bound gate, not a disk-space promise. Baselines let pre-existing
 * oversized projects remain readable and accept writes that do not worsen any
 * over-limit dimension. New/restored projects must fit all limits. The baseline
 * is local derived state and never imported from an archive. */
export class ProjectCapacityAdmission {
  readonly limits: Readonly<ProjectCapacityLimits>;
  private schemaVersion = -1;
  constructor(private readonly db: DatabaseSync, private readonly meter: ProjectCapacityMeter,
    private readonly channels: CapacityChannels, private readonly jobControl: CapacityJobControl, limits: Partial<ProjectCapacityLimits> = {},
    private readonly images?: ImageCapacityChannels, private readonly bookReviews?: BookReviewCapacityChannels,
    private readonly completions?: BookCompletionCapacityControl, private readonly intents?: BookIntentCapacityControl,
    private readonly repairWorks?: BookRepairWorkCapacityChannels, private readonly materialUpdates?: MaterialUpdateCapacityChannels,
    private readonly materialApplications?: MaterialApplicationCapacityControl,
    private readonly materialApplicationPlans?: MaterialApplicationPlanCapacityChannels,
    private readonly structurePlans?: StructurePlanCapacityChannels) {
    const checked = { ...PROJECT_CAPACITY_LIMITS };
    for (const [key, value] of Object.entries(limits)) {
      if (!Object.hasOwn(checked, key) || !Number.isSafeInteger(value) || value <= 0 || value > checked[key as keyof ProjectCapacityLimits])
        throw new DomainError('INVALID_CAPACITY_LIMIT', 'Host capacity limits may only tighten portable limits.');
      checked[key as keyof ProjectCapacityLimits] = value;
    }
    this.limits = Object.freeze(checked);
  }
  private write(): void {
    if (!this.db.isTransaction) throw new DomainError('CAPACITY_TRANSACTION_REQUIRED', 'Capacity admission shares the authoritative transaction.');
  }
  private triggers(): Map<string, string> {
    const definitions = new Map<string, string>();
    for (const table of [...CHANNEL_TABLES, ...(this.images ? ['capacity_image_channels', 'capacity_image_controls'] : []),
      ...(this.bookReviews ? ['capacity_book_review_channels', 'capacity_book_review_controls'] : []),
      ...(this.completions ? ['capacity_book_completion_controls'] : []), ...(this.intents ? ['capacity_book_intent_controls'] : []),
      ...(this.repairWorks ? ['capacity_book_repair_work_channels'] : []),
      ...(this.materialUpdates ? ['capacity_material_update_channels', 'capacity_material_update_controls'] : []),
      ...(this.materialApplications ? ['capacity_material_application_controls'] : []),
      ...(this.materialApplicationPlans ? ['capacity_material_application_plan_channels'] : []),
      ...(this.structurePlans ? ['capacity_structure_plan_channels', 'capacity_structure_plan_controls'] : [])]) for (const [suffix, operation, sides] of [
      ['i', 'INSERT', ['NEW']], ['u', 'UPDATE', ['OLD', 'NEW']], ['d', 'DELETE', ['OLD']],
    ] as const) {
      const name = `capacity_admission_${table}_${suffix}`;
      const sql = `CREATE TRIGGER ${name} AFTER ${operation} ON ${table} BEGIN ${sides.map(side =>
        `INSERT INTO capacity_admission_dirty VALUES(${side}.project_id) ON CONFLICT DO NOTHING;`).join(' ')} END`;
      definitions.set(name, sql);
    }
    return definitions;
  }
  initialize(): void {
    this.write(); this.db.exec(SCHEMA);
    for (const [name, sql] of this.triggers()) {
      if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql) {
        this.db.exec(`DROP TRIGGER IF EXISTS ${name}`); this.db.exec(sql);
      }
    }
    // Startup/migration does not reject old data or invent closure of old work.
    // Refresh once under BEGIN IMMEDIATE; subsequent commits update only touched projects.
    for (const row of this.db.prepare('SELECT id FROM projects').all()) this.save(String(row.id), this.measure(String(row.id)).usage);
    this.db.exec('DELETE FROM capacity_admission_dirty;');
    this.schemaVersion = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
  }
  measure(projectId: string, actualOnly = false) {
    this.write();
    const actual = this.meter.measure(projectId), reserved = actualOnly ? sumReservationCosts() : this.channels.measure(projectId).cost;
    const controlReserved = actualOnly ? sumReservationCosts() : this.jobControl.measure(projectId);
    const imageReserved = !actualOnly && this.images ? this.images.measure(projectId) : sumReservationCosts();
    const bookReviewReserved = !actualOnly && this.bookReviews ? this.bookReviews.measure(projectId) : sumReservationCosts();
    const completionReserved = !actualOnly && this.completions ? this.completions.measure(projectId) : sumReservationCosts();
    const intentReserved = !actualOnly && this.intents ? this.intents.measure(projectId) : sumReservationCosts();
    const repairWorkReserved = !actualOnly && this.repairWorks ? this.repairWorks.measure(projectId) : sumReservationCosts();
    const materialUpdateReserved = !actualOnly && this.materialUpdates ? this.materialUpdates.measure(projectId) : sumReservationCosts();
    const materialApplicationReserved = !actualOnly && this.materialApplications ? this.materialApplications.measure(projectId) : sumReservationCosts();
    const materialApplicationPlanReserved = !actualOnly && this.materialApplicationPlans ? this.materialApplicationPlans.measure(projectId) : sumReservationCosts();
    const structurePlanReserved = !actualOnly && this.structurePlans ? this.structurePlans.measure(projectId) : sumReservationCosts();
    const remaining = sumReservationCosts(reserved, controlReserved, imageReserved, bookReviewReserved, completionReserved, intentReserved, repairWorkReserved, materialUpdateReserved, materialApplicationReserved, materialApplicationPlanReserved, structurePlanReserved);
    if (actual.stagingGuarantee !== 'fresh-canonical-insert-only' || remaining.stagePages === null)
      throw new DomainError('CAPACITY_PROFILE_UNSUPPORTED', 'The portable stage cost profile has not been reviewed.');
    const tableRows = { ...actual.tableRows };
    for (const [table, count] of Object.entries(remaining.tableRows)) {
      const t = table as BackupTable; tableRows[t] = (tableRows[t] ?? 0) + count;
    }
    const usage: ProjectCapacityUsage = {
      frameBytes: actual.archiveFrameCapacityBytes + remaining.frameBytes,
      logicalBytes: actual.archiveLogicalUpperBytes + remaining.logicalBytes,
      rows: actual.rows + remaining.rows, tableRows,
      stagePages: actual.stageBaselinePages + actual.stageOccupiedPageCredits + actual.stageTransientPages + remaining.stagePages,
      maxRecordBytes: Math.max(actual.maxRecordBytes, remaining.maxRecordBytes),
    };
    for (const value of [...Object.values(usage).filter(x => typeof x === 'number'), ...Object.values(tableRows)])
      if (!Number.isSafeInteger(value) || value < 0) throw new DomainError('CORRUPT_CAPACITY_CACHE', 'Capacity totals are not safe integers.');
    return { actual, reserved, controlReserved, imageReserved, bookReviewReserved, completionReserved, intentReserved, repairWorkReserved, materialUpdateReserved, materialApplicationReserved, materialApplicationPlanReserved, structurePlanReserved, usage, limits: this.limits, admissionEnforced: true as const };
  }
  private assert(usage: ProjectCapacityUsage, baseline?: ProjectCapacityUsage): void {
    for (const [key, limit] of [
      ['frameBytes', this.limits.compressedBytes], ['logicalBytes', this.limits.expandedBytes],
      ['rows', this.limits.totalRows], ['stagePages', this.limits.stagePages], ['maxRecordBytes', this.limits.recordBytes],
    ] as const) if (usage[key] > limit && (!baseline || usage[key] > baseline[key])) fail(key);
    for (const [table, rows] of Object.entries(usage.tableRows))
      if (rows > this.limits.tableRows && (!baseline || rows > (baseline.tableRows[table as BackupTable] ?? 0))) fail(`tableRows:${table}`);
  }
  private save(projectId: string, usage: ProjectCapacityUsage): void {
    this.db.prepare('INSERT INTO capacity_admission_baselines VALUES(?,?,?) ON CONFLICT(project_id) DO UPDATE SET profile=excluded.profile,usage=excluded.usage')
      .run(projectId, this.meter.profile, JSON.stringify(usage));
  }
  check(projects: string[], strict = false): void {
    this.write();
    const version = Number(this.db.prepare('PRAGMA schema_version').get()!.schema_version);
    if (version !== this.schemaVersion) {
      for (const [name, sql] of this.triggers()) if (this.db.prepare("SELECT sql FROM sqlite_schema WHERE type='trigger' AND name=?").get(name)?.sql !== sql)
        throw new DomainError('CAPACITY_PROFILE_CHANGED', 'Capacity admission triggers changed; reopen to rebuild the local accounting state.');
      this.schemaVersion = version;
    }
    const changed = new Set([...projects, ...this.db.prepare('SELECT project_id FROM capacity_admission_dirty').all().map(row => String(row.project_id))]);
    for (const id of changed) {
      if (!this.db.prepare('SELECT 1 FROM projects WHERE id=?').get(id)) continue;
      if (this.db.prepare(`SELECT 1 FROM capacity_reconciliation_channels c WHERE c.project_id=? AND c.closed_at IS NULL
        AND (SELECT COUNT(*) FROM billing_observations o WHERE o.request_id=c.request_id)>=128 LIMIT 1`).get(id))
        throw new DomainError('BILLING_OBSERVATION_LIMIT', 'A pending billing read retains one ledger observation slot.');
      const snapshot = this.measure(id), old = this.db.prepare('SELECT profile,usage FROM capacity_admission_baselines WHERE project_id=?').get(id);
      if (old && old.profile !== this.meter.profile) throw new DomainError('CAPACITY_PROFILE_CHANGED', 'Reopen capacity accounting after a profile change.');
      this.assert(snapshot.usage, !strict && old ? JSON.parse(String(old.usage)) as ProjectCapacityUsage : undefined);
      this.save(id, snapshot.usage);
    }
    this.db.exec('DELETE FROM capacity_admission_dirty;');
  }
  /** Recovery-point source is a fresh archive, so it must fit by itself. */
  assertRecoveryPoint(projectId: string): void { this.assert(this.measure(projectId, true).usage); }
}
