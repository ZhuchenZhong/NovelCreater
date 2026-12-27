import { lstatSync, mkdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class LocalDataError extends Error {
  constructor(readonly code: 'INVALID_DATA_PATH' | 'DATA_FORMAT_TOO_NEW' | 'DATA_FORMAT_INVALID' | 'DATA_INSPECTION_FAILED') {
    super(code); this.name = 'LocalDataError';
  }
}
function info(path: string) {
  try { return lstatSync(path); }
  catch (error) { if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined; throw error; }
}
/** Validate existing ancestors before creating anything; aliases cannot split the runtime lease. */
export function prepareDataDirectory(input: string): string {
  if (typeof input !== 'string' || !input || !isAbsolute(input) || /^[\\/]{2}/u.test(input)
    || process.platform === 'win32' && !/^[a-z]:[\\/]/iu.test(input)
    || /[\u0000-\u001f\u007f\ud800-\udfff]/u.test(input)) throw new LocalDataError('INVALID_DATA_PATH');
  const directory = resolve(input), root = parse(directory).root;
  if (directory === root) throw new LocalDataError('INVALID_DATA_PATH');
  try {
    const ancestors: string[] = []; let current = directory;
    while (current !== root) { ancestors.unshift(current); current = dirname(current); }
    for (const path of ancestors) {
      const stat = info(path); if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new LocalDataError('INVALID_DATA_PATH');
    }
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    return realpathSync.native(directory);
  } catch { throw new LocalDataError('INVALID_DATA_PATH'); }
}
export const AUTHOR_DESK_FORMAT = { filename: 'author-desk.sqlite', version: 2, applicationId: 0x4e434144,
  requiredTables: ['drafts', 'marks', 'writing_profiles', 'writing_routes'], exact: true } as const;
interface DataContract { filename: string; version: number; applicationId: number; requiredTables: readonly string[]; exact?: boolean; deleteJournal?: boolean }
/** Header-only preflight: never decrypt or return credential contents. Include disabled providers. */
export const LOCAL_DATA_CONTRACTS: readonly DataContract[] = [
  AUTHOR_DESK_FORMAT,
  { filename: 'novels.sqlite', version: 50, applicationId: 0, requiredTables: ['projects', 'jobs', 'candidates', 'reports', 'accepted', 'snapshots', 'events'] },
  { filename: 'local-models.sqlite', version: 1, applicationId: 0x4e434c4d, requiredTables: ['local_models'], exact: true },
  { filename: 'connections.sqlite', version: 1, applicationId: 0, requiredTables: ['connections'], exact: true },
  { filename: 'image-connections.sqlite', version: 1, applicationId: 0x4e43494d, requiredTables: ['image_connections'], exact: true },
  { filename: 'chatgpt-connections.sqlite', version: 2, applicationId: 0, requiredTables: ['chatgpt_connections', 'chatgpt_welcome'], exact: true },
  { filename: 'extension-secrets.sqlite', version: 1, applicationId: 0, requiredTables: ['extension_secrets'], exact: true },
  { filename: 'copilot-connections.sqlite', version: 1, applicationId: 0x4e434350, requiredTables: ['copilot_connections', 'copilot_consent'], exact: true },
  { filename: 'chatgpt-auth.sqlite', version: 1, applicationId: 0x4e434153, requiredTables: ['credential_state'], exact: true, deleteJournal: true },
  { filename: 'chatgpt-auth.sqlite.lock.sqlite', version: 1, applicationId: 0x4e43414c, requiredTables: [], exact: true, deleteJournal: true },
  { filename: 'copilot-auth.sqlite', version: 1, applicationId: 0x4e434353, requiredTables: ['credential_state'], exact: true, deleteJournal: true },
  { filename: 'copilot-auth.sqlite.lock.sqlite', version: 1, applicationId: 0x4e43434c, requiredTables: [], exact: true, deleteJournal: true },
];
export interface LocalDataInspection { filename: string; version: number; expectedVersion: number; initialized: boolean }
export function inspectLocalData(directory: string): LocalDataInspection[] {
  const result: LocalDataInspection[] = [];
  for (const contract of LOCAL_DATA_CONTRACTS) {
    const path = join(directory, contract.filename);
    let db: DatabaseSync | undefined;
    try {
      for (const file of [path, `${path}-wal`, `${path}-shm`, `${path}-journal`]) {
        const stat = info(file);
        if (stat && (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1)) throw new LocalDataError('INVALID_DATA_PATH');
      }
      if (!info(path)) {
        if ([`${path}-wal`, `${path}-shm`, `${path}-journal`].some(file => info(file))) throw new LocalDataError('DATA_FORMAT_INVALID');
        continue;
      }
      db = new DatabaseSync(path, { readOnly: true, timeout: 0, allowExtension: false, defensive: true });
      const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
      if (version > contract.version) throw new LocalDataError('DATA_FORMAT_TOO_NEW');
      const applicationId = Number(db.prepare('PRAGMA application_id').get()?.application_id);
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => String(row.name));
      const initialized = version !== 0 || applicationId !== 0 || tables.length > 0;
      if (initialized && (version < 1 || applicationId !== contract.applicationId || contract.requiredTables.some(table => !tables.includes(table))
        || contract.exact && tables.length !== contract.requiredTables.length)) throw new LocalDataError('DATA_FORMAT_INVALID');
      if (contract.deleteJournal && String(db.prepare('PRAGMA journal_mode').get()?.journal_mode) !== 'delete') throw new LocalDataError('DATA_FORMAT_INVALID');
      result.push({ filename: contract.filename, version, expectedVersion: contract.version, initialized });
    } catch (error) {
      if (error instanceof LocalDataError) throw error;
      throw new LocalDataError('DATA_INSPECTION_FAILED');
    } finally { db?.close(); }
  }
  return result;
}
