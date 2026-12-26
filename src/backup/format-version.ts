/** Domain schema of a newly exported project, independent of its file encoding. */
export const PROJECT_BACKUP_SCHEMA_VERSION = 57 as const;

// The JSON format also accepts 7 and 8. Neither file codec can read those layouts.
const fileSchemas = [
  9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25,
  26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42,
  43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, PROJECT_BACKUP_SCHEMA_VERSION,
] as const;
export type BackupFileSchema = typeof fileSchemas[number];

export function isBackupFileSchema(value: unknown): value is BackupFileSchema {
  return typeof value === 'number' && fileSchemas.some(version => version === value);
}
