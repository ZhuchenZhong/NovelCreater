import type { NovelJob } from '../core/types.js';
import type { McpServerVersion } from '../extensions/types.js';
import type { OwnedBackupFile } from './owned-file.js';
import type { BACKUP_BLOCK_FORMAT } from './block-codec.js';

export const BACKUP_FORMAT = 'novelcreater-project-v1' as const;
export const BACKUP_FILE_FORMAT = 'novelcreater-project-v2' as const;
export const MAX_BACKUP_BYTES = 268_435_456;
export interface BackupFileOptions {
  /** Host-owned private directory; all temporary files stay here for crash cleanup. */
  scratchDirectory: string;
  /** Local host lifecycle notification from actual creation descriptors. Never portable data. */
  onOwnedFile?: (file: OwnedBackupFile) => void;
  /** Optional local binding for an already inspected upload/decoded restore point. */
  sourceOwnedFile?: OwnedBackupFile;
  signal?: AbortSignal;
  /** Optional tighter shared budget for isolated document/image replay. At most 300,000 ms.
   * The existing option name is retained for callers of document-only backups. */
  documentValidationTimeoutMs?: number;
}
export interface BackupFileMetadata {
  format: typeof BACKUP_FILE_FORMAT | typeof BACKUP_BLOCK_FORMAT;
  backupId: string; projectId: string; createdAt: number;
  /** Complete compressed file size, expanded JSONL size, and compressed-file SHA256. */
  bytes: number; logicalBytes: number; hash: string;
}
export interface ProjectArchiveState { archived: boolean }
export interface ProjectRestoration {
  /** Covers all project rows, including late model/tool settlement; not just canon. */
  fingerprint: string;
  generation: number;
  restoredAt: number | null;
  backupId: string | null;
}
export interface BackupPreview {
  format: typeof BACKUP_FORMAT | typeof BACKUP_FILE_FORMAT | typeof BACKUP_BLOCK_FORMAT;
  backupId: string;
  createdAt: number;
  project: { id: string; title: string; chapters: number; canonRevision: number };
  counts: { jobs: number; candidates: number; reports: number; plans: number; modelRequests: number; extensionCalls: number };
  bytes: number;
  logicalBytes?: number;
  /** Null means import is possible; otherwise explicit same-ID replacement is required. */
  target: ProjectRestoration | null;
  warnings: string[];
}
export interface RestoreOptions { mode: 'import' | 'replace'; expectedProjectFingerprint?: string }
export interface RestoreResult {
  projectId: string;
  generation: number;
  restorePointId: string | null;
  pausedJobIds: string[];
  pausedImageTaskIds: string[];
  pausedBookReviewTaskIds: string[];
  pausedMaterialUpdateTaskIds: string[];
  restoration: ProjectRestoration;
}
export interface RestorePoint {
  id: string; projectId: string; title: string; createdAt: number; chapters: number; bytes: number; hash: string;
}
export interface JobRecovery {
  projectId: string; jobId: string; expectedFence: number;
  needsConfiguration: boolean;
  originalConnectionId: string | null;
  connectionId: string | null;
  mcp: {
    sourceServerId: string; displayName: string; sourceVersionId: string;
    bindingId: string | null; targetServerId: string | null; targetVersionId: string | null;
  }[];
}
export interface ConfigureRestoredJob {
  expectedFence: number;
  connectionId: string;
  mcpBindings: { sourceServerId: string; targetServerId: string; expectedVersionId: string }[];
}
export interface JobMcpRuntime { bindingId?: string; server: McpServerVersion }
export interface ProjectBackupApi {
  exportProjectBackupFile(projectId: string, destination: string, options: BackupFileOptions): Promise<BackupFileMetadata>;
  inspectProjectBackupFile(path: string, options: BackupFileOptions): Promise<BackupPreview>;
  restoreProjectBackupFile(path: string, restore: RestoreOptions, options: BackupFileOptions): Promise<RestoreResult>;
  restoreProjectPointFile(projectId: string, pointId: string, restore: { expectedProjectFingerprint: string }, options: BackupFileOptions): Promise<RestoreResult>;
  exportProjectBackup(projectId: string): string;
  inspectProjectBackup(text: string): BackupPreview;
  restoreProjectBackup(text: string, options: RestoreOptions): RestoreResult;
  listRestorePoints(projectId: string): RestorePoint[];
  restoreProjectPoint(projectId: string, pointId: string, options: { expectedProjectFingerprint: string }): RestoreResult;
  setProjectArchived(projectId: string, archived: boolean, expectedProjectFingerprint?: string): ProjectArchiveState;
  getProjectArchiveState(projectId: string): ProjectArchiveState;
  getRestoration(projectId: string): ProjectRestoration;
  getRestorationState(projectId: string): Omit<ProjectRestoration, 'fingerprint'>;
  getJobRecovery(projectId: string, jobId: string): JobRecovery | null;
  configureRestoredJob(projectId: string, jobId: string, input: ConfigureRestoredJob): NovelJob;
  resolveJobMcpRuntime(lease: import('../core/types.js').Lease, historicalServerId: string): JobMcpRuntime;
}
