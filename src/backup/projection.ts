import { BOOK_REVIEW_SYNTHESIS_TABLES } from '../book-closure/synthesis-schema.js';
import { BOOK_READER_TABLES } from '../book-closure/reader-schema.js';
import { STRUCTURE_REVISION_TABLES } from '../narrative/structure-revision-schema.js';
import { STRUCTURE_WRITING_TABLES } from '../narrative/structure-writing-schema.js';
import { STRUCTURE_PLAN_PORTABLE_TABLES } from '../narrative/structure-plan-schema.js';
import { BOOK_COMPLETION_TABLES } from '../book-closure/completion-schema.js';
import { BOOK_INTENT_TABLES } from '../book-closure/intent-schema.js';
import { BOOK_REPAIR_WORK_TABLES } from '../book-closure/repair-work-schema.js';
import { BOOK_REPAIR_WORK_EXECUTION_TABLES } from '../book-closure/repair-work-execution-schema.js';
import { MATERIAL_UPDATE_PORTABLE_TABLES } from '../creation/material-update-task-schema.js';
import { MATERIAL_APPLICATION_TABLES } from '../creation/material-application-schema.js';
import { MATERIAL_APPLICATION_PLAN_PORTABLE_TABLES } from '../creation/material-application-plan-schema.js';
import { MATERIAL_APPLICATION_ADOPTION_TABLES } from '../creation/material-application-adoption-schema.js';

/** The complete portable row inventory. Derived capacity caches and credentials
 * never belong here. Both export and capacity accounting must use this list. */
export const BACKUP_TABLES = [
  'projects', 'jobs', 'candidates', 'reports', 'check_heads', 'accepted', 'snapshots', 'receipts', 'events',
  'model_budgets', 'model_requests', 'job_connections', 'revision_jobs', 'revision_originals', 'revision_staged', 'chapter_versions',
  'narrative_plans', 'narrative_heads', 'narrative_jobs', 'narrative_chapter_replans', 'narrative_contexts', 'candidate_contexts',
  'narrative_memory', 'narrative_dependency_nodes', 'narrative_dependency_edges', 'project_extensions', 'job_extensions', 'extension_calls',
  'policy_versions', 'backup_job_extensions', 'backup_job_recovery', 'backup_mcp_bindings', 'backup_mcp_heads',
  'manuscript_sources', 'manuscript_sections', 'manuscript_import_jobs', 'manuscript_candidates',
  'canon_read_scopes', 'canon_reads', 'canon_candidate_reads', 'canon_report_reads', 'canon_plan_reads',
  'temporal_interpretations', 'temporal_bindings', 'network_changes',
  'creation_projects', 'creation_versions', 'creation_jobs', 'billing_requests', 'billing_observations',
  'material_blobs', 'material_versions', 'material_read_scopes', 'material_reads', 'material_extractions',
  'material_image_views', 'material_images', 'material_image_deliveries',
  'received_model_submissions',
  'image_tasks', 'image_attempts', 'image_briefs', 'image_reviews', 'image_deliveries',
  'image_received_outputs', 'image_asset_bytes', 'image_bindings',
  'cover_compositions', 'cover_asset_bytes', 'cover_bindings',
  'planning_coverage_receipts',
  'book_review_tasks', 'book_review_sources', 'book_review_inventory', 'book_review_units', 'book_review_reads', 'book_review_events',
  'book_review_runtime', 'book_review_requests', 'book_review_deliveries', 'book_review_received_outputs', 'book_review_assessments',
  ...BOOK_REVIEW_SYNTHESIS_TABLES,
  ...BOOK_COMPLETION_TABLES,
  ...BOOK_INTENT_TABLES,
  ...BOOK_REPAIR_WORK_EXECUTION_TABLES,
  ...BOOK_REPAIR_WORK_TABLES,
  ...MATERIAL_UPDATE_PORTABLE_TABLES,
  ...MATERIAL_APPLICATION_TABLES,
  ...MATERIAL_APPLICATION_PLAN_PORTABLE_TABLES,
  ...MATERIAL_APPLICATION_ADOPTION_TABLES,
  ...BOOK_READER_TABLES,
  ...STRUCTURE_REVISION_TABLES,
  ...STRUCTURE_WRITING_TABLES,
  ...STRUCTURE_PLAN_PORTABLE_TABLES,
] as const;

export type BackupTable = typeof BACKUP_TABLES[number];
export type BackupRow = Record<string, string | number | null>;

export function backupSelector(table: BackupTable): string {
  if (table === 'projects') return 'id=?';
  if (table === 'check_heads' || table === 'candidate_contexts') return 'candidate_id IN (SELECT id FROM candidates WHERE project_id=?)';
  if (['model_budgets', 'job_connections', 'narrative_chapter_replans', 'backup_mcp_heads'].includes(table)) return 'job_id IN (SELECT id FROM jobs WHERE project_id=?)';
  return 'project_id=?';
}

/** Project the stored row without retaining live execution authority. The
 * synthetic backup_job_extensions row is provided by the caller separately. */
export function portableBackupRow(table: BackupTable, source: BackupRow): BackupRow {
  const row = { ...source };
  if (table === 'jobs' || table === 'image_tasks' || table === 'book_review_tasks' || table === 'material_update_tasks' || table === 'material_applications' || table === 'structure_plan_tasks') { row.lease_token = null; row.lease_until = null; }
  if (['model_requests', 'extension_calls', 'canon_read_scopes', 'creation_versions', 'material_read_scopes', 'structure_writing_scopes'].includes(table)) {
    row.owner_token = 'backup-owner-removed'; row.owner_fence = 0;
  }
  return row;
}
