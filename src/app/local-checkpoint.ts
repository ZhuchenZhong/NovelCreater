import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { backup, DatabaseSync } from 'node:sqlite';
import { inspectLocalData, LOCAL_DATA_CONTRACTS, prepareDataDirectory, type LocalDataInspection } from './local-data.js';

export type LocalCheckpointErrorCode = 'CHECKPOINT_INVALID_INPUT' | 'CHECKPOINT_SOURCE_CHANGED' | 'CHECKPOINT_BUSY' |
  'CHECKPOINT_PERMISSIONS' | 'CHECKPOINT_CANCELLED' | 'CHECKPOINT_INTEGRITY' | 'CHECKPOINT_FAILED';
export class LocalCheckpointError extends Error {
  constructor(readonly code: LocalCheckpointErrorCode) { super(code); this.name = 'LocalCheckpointError'; }
}
export interface LocalCheckpointProgress { filename: string; remainingPages: number; totalPages: number }
export interface LocalCheckpointOptions {
  /** Caller already holds the whole data-directory lease, before any application Store constructor. */
  dataDir: string;
  inspection: readonly LocalDataInspection[];
  applicationVersion: string;
  signal?: AbortSignal;
  /** Local observer only, never an HTTP-supplied callback. Throwing aborts publication. */
  onProgress?: (progress: LocalCheckpointProgress) => void;
}
type RestorePolicy = 'manual-data-review' | 'credential-archive-only' | 'coordination-archive-only';
export interface LocalCheckpointFile {
  filename: string; present: boolean; expectedVersion: number;
  sourceVersion?: number; initialized?: boolean; sourceMainBytes?: number; sourceJournalMode?: string;
  backupPath?: string; bytes?: number; sha256?: string; restorePolicy: RestorePolicy;
}
export interface LocalCheckpointManifest {
  format: 'novelcreater-local-checkpoint-v1'; id: string; createdAt: string;
  sourceDataDir: string; applicationVersion: string; nodeVersion: string;
  reasons: { filename: string; fromVersion: number; toVersion: number }[];
  files: LocalCheckpointFile[];
  consistency: 'existing-managed-databases-write-fenced';
  automaticRestore: false;
  credentialReplay: 'not-authorized';
}
export interface LocalCheckpointResult { id: string; directory: string; manifestPath: string }

const ROOT = '.local-checkpoints';
const samePath = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const fail = (code: LocalCheckpointErrorCode): never => { throw new LocalCheckpointError(code); };
const busy = (error: unknown) => error && typeof error === 'object' && 'errcode' in error && typeof error.errcode === 'number' && [5, 6].includes(error.errcode & 0xff);
function stat(path: string) {
  try { return lstatSync(path); }
  catch (error) { if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined; throw error; }
}
function directory(path: string): void {
  const entry = stat(path);
  if (entry && (!entry.isDirectory() || entry.isSymbolicLink() || !samePath(resolve(path), realpathSync.native(path)))) fail('CHECKPOINT_INVALID_INPUT');
  if (!entry) mkdirSync(path, { mode: 0o700 });
}
function fileIdentity(path: string) {
  const entry = stat(path);
  if (!entry) return null;
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || !samePath(resolve(path), realpathSync.native(path))) fail('CHECKPOINT_SOURCE_CHANGED');
  return { device: entry.dev, inode: entry.ino };
}
function inventory(dataDir: string) {
  return LOCAL_DATA_CONTRACTS.map(contract => ({ filename: contract.filename, identity: fileIdentity(join(dataDir, contract.filename)) }));
}
function sameInspection(a: readonly LocalDataInspection[], b: readonly LocalDataInspection[]): boolean {
  const normalize = (rows: readonly LocalDataInspection[]) => rows.map(r => [r.filename, r.version, r.expectedVersion, r.initialized]).sort((x, y) => String(x[0]).localeCompare(String(y[0])));
  return JSON.stringify(normalize(a)) === JSON.stringify(normalize(b));
}
function restorePolicy(filename: string): RestorePolicy {
  if (filename.endsWith('.lock.sqlite')) return 'coordination-archive-only';
  if (['connections.sqlite', 'image-connections.sqlite', 'extension-secrets.sqlite', 'chatgpt-auth.sqlite', 'copilot-auth.sqlite'].includes(filename)) return 'credential-archive-only';
  return 'manual-data-review';
}

// No user-controlled command interpolation. ACLs are applied before any database bytes
// enter a snapshot directory; Windows mode bits alone do not establish privacy.
const PRIVATE_DIRECTORY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
try {
  $inputValue = [Console]::In.ReadToEnd() | ConvertFrom-Json
  $item = Get-Item -LiteralPath $inputValue.path -Force
  if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'invalid' }
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
  $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
  $expected = @(@($sid.Value, $system.Value) | Select-Object -Unique)
  function Test-Private($value) {
    if (-not $value.AreAccessRulesProtected -or $value.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { return $false }
    $rules = @($value.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if ($rules.Count -ne $expected.Count) { return $false }
    $seen = @{}
    foreach ($rule in $rules) {
      if ($rule.IsInherited -or $rule.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or
          $rule.FileSystemRights -ne [Security.AccessControl.FileSystemRights]::FullControl -or
          $rule.InheritanceFlags -ne $inherit -or $rule.PropagationFlags -ne [Security.AccessControl.PropagationFlags]::None -or
          $expected -notcontains $rule.IdentityReference.Value -or $seen.ContainsKey($rule.IdentityReference.Value)) { return $false }
      $seen[$rule.IdentityReference.Value] = $true
    }
    return $true
  }
  # Reapplying Set-Acl to an already protected directory can require an unrelated
  # SACL privilege in Windows PowerShell. A fully verified private ACL needs no write.
  $actual = Get-Acl -LiteralPath $inputValue.path
  if (-not (Test-Private $actual)) {
    $acl = [Security.AccessControl.DirectorySecurity]::new()
    $acl.SetOwner($sid)
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($principal in @($sid, $system)) {
      $rule = [Security.AccessControl.FileSystemAccessRule]::new($principal, [Security.AccessControl.FileSystemRights]::FullControl, $inherit, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow)
      $acl.AddAccessRule($rule)
    }
    Set-Acl -LiteralPath $inputValue.path -AclObject $acl
    $actual = Get-Acl -LiteralPath $inputValue.path
  }
  if (-not (Test-Private $actual)) { throw 'invalid' }
  [Console]::Out.Write('private')
} catch { exit 1 }
`;
async function makePrivate(path: string, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) fail('CHECKPOINT_CANCELLED');
  if (process.platform !== 'win32') { chmodSync(path, 0o700); return; }
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const environment: NodeJS.ProcessEnv = { SystemRoot: systemRoot, WINDIR: process.env.WINDIR ?? systemRoot };
  for (const key of ['TEMP', 'TMP']) if (process.env[key]) environment[key] = process.env[key];
  await new Promise<void>((fulfill, reject) => {
    let output = '', failed = false;
    const child = spawn(join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      ['-NoProfile', '-NonInteractive', '-Command', PRIVATE_DIRECTORY_SCRIPT],
      { env: environment, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const stop = () => { failed = true; child.kill(); };
    const timeout = setTimeout(stop, 10_000);
    signal?.addEventListener('abort', stop, { once: true });
    child.on('error', () => { failed = true; });
    child.stdin.on('error', () => { failed = true; });
    child.stdout.on('data', (data: Buffer) => { output += data.toString('utf8'); if (output.length > 128) stop(); });
    child.once('close', code => {
      clearTimeout(timeout); signal?.removeEventListener('abort', stop);
      if (signal?.aborted) reject(new LocalCheckpointError('CHECKPOINT_CANCELLED'));
      else if (failed || code !== 0 || output !== 'private') reject(new LocalCheckpointError('CHECKPOINT_PERMISSIONS'));
      else fulfill();
    });
    if (signal?.aborted) stop();
    // Windows PowerShell may decode stdin using the console code page. Keep this
    // protocol ASCII; JSON's UTF-16 escapes preserve Chinese and supplementary paths.
    child.stdin.end(JSON.stringify({ path }).replace(/[\u0080-\uffff]/g, value => `\\u${value.charCodeAt(0).toString(16).padStart(4, '0')}`));
  });
}
function durableFile(path: string, text: string): void {
  const fd = openSync(path, 'wx', 0o600);
  try { writeFileSync(fd, text, 'utf8'); fsyncSync(fd); } finally { closeSync(fd); }
}
function digestFile(path: string): { bytes: number; sha256: string } {
  const fd = openSync(path, 'r'), buffer = Buffer.allocUnsafe(128 * 1024), hash = createHash('sha256');
  let bytes = 0;
  try { for (;;) { const read = readSync(fd, buffer); if (!read) break; bytes += read; hash.update(buffer.subarray(0, read)); } }
  finally { buffer.fill(0); closeSync(fd); }
  return { bytes, sha256: hash.digest('hex') };
}
function sealDatabase(path: string, expectedVersion: number): void {
  const database = new DatabaseSync(path, { timeout: 0, allowExtension: false, defensive: true });
  try {
    database.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL;');
    if (database.prepare('PRAGMA journal_mode=DELETE').get()?.journal_mode !== 'delete') fail('CHECKPOINT_INTEGRITY');
    const result = database.prepare('PRAGMA quick_check(1)').all();
    if (result.length !== 1 || result[0]?.quick_check !== 'ok' || database.prepare('PRAGMA user_version').get()?.user_version !== expectedVersion) fail('CHECKPOINT_INTEGRITY');
  } finally { database.close(); }
  const fd = openSync(path, 'r+'); try { fsyncSync(fd); } finally { closeSync(fd); }
}

/** Windows may temporarily deny renaming a directory with open sharing handles.
 * Retry only this unpublished, exclusively owned directory; never overwrite a
 * destination or relax source/permission checks. The caller retains every fence.
 */
async function publishDirectory(source: string, destination: string, signal?: AbortSignal): Promise<void> {
  const original = lstatSync(source), waits = [25, 50, 100, 200, 400];
  for (let attempt = 0; ; attempt++) {
    if (signal?.aborted) fail('CHECKPOINT_CANCELLED');
    const current = stat(source);
    if (!original.isDirectory() || original.isSymbolicLink() || !current?.isDirectory() || current.isSymbolicLink()
      || current.dev !== original.dev || current.ino !== original.ino || !samePath(resolve(source), realpathSync.native(source))
      || stat(destination)) fail('CHECKPOINT_SOURCE_CHANGED');
    try { renameSync(source, destination); return; }
    catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
      if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EBUSY') || attempt >= waits.length) throw error;
      await delay(waits[attempt], undefined, { signal });
    }
  }
}

/**
 * Archive all existing managed databases before an initialized schema upgrade.
 * The caller owns the directory lease throughout this operation and subsequent
 * initialization. Dedicated BEGIN IMMEDIATE connections fence existing SQLite
 * writers; they perform no schema initialization or credential decryption.
 * Older tools must still be stopped: this does not fence their later writes or
 * manufacture cross-database rollback/authorization replay safety.
 */
export async function createMigrationCheckpoint(options: LocalCheckpointOptions): Promise<LocalCheckpointResult | null> {
  const guards: DatabaseSync[] = [];
  let activeDirectory: string | undefined, publishedMarker: string | undefined;
  const stop = () => { if (options.signal?.aborted) fail('CHECKPOINT_CANCELLED'); };
  try {
    if (!options || !Array.isArray(options.inspection) || typeof options.applicationVersion !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9.+_-]{0,79}$/u.test(options.applicationVersion) || !stat(options.dataDir)?.isDirectory()) fail('CHECKPOINT_INVALID_INPUT');
    stop();
    const dataDir = prepareDataDirectory(options.dataDir);
    const inspection = options.inspection.map(row => ({ ...row }));
    if (!sameInspection(inspection, inspectLocalData(dataDir))) fail('CHECKPOINT_SOURCE_CHANGED');
    const reasons = inspection.filter(row => row.initialized && row.version < row.expectedVersion)
      .map(row => ({ filename: row.filename, fromVersion: row.version, toVersion: row.expectedVersion }));
    if (!reasons.length) return null;
    const before = inventory(dataDir);
    for (const item of before) if (item.identity) {
      stop();
      // mode=rw prevents SQLite's normal OPEN_CREATE behavior if the source vanishes.
      const guard = new DatabaseSync(`${pathToFileURL(join(dataDir, item.filename)).href}?mode=rw`, { timeout: 0, allowExtension: false, defensive: true });
      guards.push(guard); guard.exec('PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE;');
    }
    const assertSource = () => {
      if (JSON.stringify(inventory(dataDir)) !== JSON.stringify(before) || !sameInspection(inspection, inspectLocalData(dataDir))) fail('CHECKPOINT_SOURCE_CHANGED');
    };
    assertSource(); stop();
    const checkpointRoot = join(dataDir, ROOT); directory(checkpointRoot); await makePrivate(checkpointRoot, options.signal);
    const id = randomUUID(), partial = join(checkpointRoot, `${id}.partial`), destination = join(checkpointRoot, id);
    mkdirSync(partial, { mode: 0o700 }); activeDirectory = partial;
    await makePrivate(partial, options.signal);
    const databaseDirectory = join(partial, 'databases'); mkdirSync(databaseDirectory, { mode: 0o700 });
    const files: LocalCheckpointFile[] = [], started = Date.now();
    for (const contract of LOCAL_DATA_CONTRACTS) {
      stop();
      const info = inspection.find(row => row.filename === contract.filename);
      if (!info) { files.push({ filename: contract.filename, present: false, expectedVersion: contract.version, restorePolicy: restorePolicy(contract.filename) }); continue; }
      const sourcePath = join(dataDir, contract.filename), outputPath = join(databaseDirectory, contract.filename);
      const sourceMainBytes = lstatSync(sourcePath).size;
      const source = new DatabaseSync(sourcePath, { readOnly: true, timeout: 0, allowExtension: false, defensive: true });
      let sourceJournalMode: string;
      try {
        source.exec('PRAGMA trusted_schema=OFF;');
        sourceJournalMode = String(source.prepare('PRAGMA journal_mode').get()?.journal_mode);
        closeSync(openSync(outputPath, 'wx', 0o600));
        await backup(source, outputPath, { rate: 64, progress: progress => {
          stop();
          // Node 26.10 finalizes and rejects backup if its progress callback throws.
          if (Date.now() - started > 300_000) fail('CHECKPOINT_FAILED');
          options.onProgress?.({ filename: contract.filename, ...progress }); stop();
        } });
      } finally { source.close(); }
      stop(); sealDatabase(outputPath, info.version);
      const digest = digestFile(outputPath);
      if (digest.bytes < 512) fail('CHECKPOINT_INTEGRITY');
      files.push({ filename: contract.filename, present: true, expectedVersion: contract.version,
        sourceVersion: info.version, initialized: info.initialized, sourceMainBytes, sourceJournalMode,
        backupPath: `databases/${contract.filename}`, ...digest, restorePolicy: restorePolicy(contract.filename) });
    }
    assertSource(); stop();
    const manifest: LocalCheckpointManifest = { format: 'novelcreater-local-checkpoint-v1', id, createdAt: new Date().toISOString(),
      sourceDataDir: dataDir, applicationVersion: options.applicationVersion, nodeVersion: process.versions.node,
      reasons, files, consistency: 'existing-managed-databases-write-fenced', automaticRestore: false, credentialReplay: 'not-authorized' };
    const manifestText = JSON.stringify(manifest, null, 2) + '\n';
    durableFile(join(partial, 'manifest.json'), manifestText);
    // Validate the bytes actually stored, not merely the in-memory input hashes.
    for (const entry of files) if (entry.present) {
      const actual = digestFile(join(databaseDirectory, entry.filename));
      if (actual.bytes !== entry.bytes || actual.sha256 !== entry.sha256) fail('CHECKPOINT_INTEGRITY');
    }
    const manifestSha256 = digestFile(join(partial, 'manifest.json')).sha256;
    if (manifestSha256 !== createHash('sha256').update(manifestText).digest('hex')) fail('CHECKPOINT_INTEGRITY');
    assertSource(); stop();
    await publishDirectory(partial, destination, options.signal); activeDirectory = destination;
    assertSource(); stop();
    durableFile(join(destination, 'COMPLETE.pending'), JSON.stringify({ format: 'novelcreater-local-checkpoint-complete-v1', id, manifestSha256 }) + '\n');
    renameSync(join(destination, 'COMPLETE.pending'), join(destination, 'COMPLETE')); publishedMarker = join(destination, 'COMPLETE');
    // No await between final cancellation check, marker publication and fence release.
    for (const guard of guards.reverse()) { guard.exec('ROLLBACK'); guard.close(); }
    guards.length = 0;
    return { id, directory: destination, manifestPath: join(destination, 'manifest.json') };
  } catch (error) {
    // A failed invocation never leaves a newly published completion marker. Old
    // snapshots and this attempt's unmarked diagnostic remnants are retained.
    if (publishedMarker) { try { unlinkSync(publishedMarker); } catch { /* Never remove any other path. */ } }
    if (error instanceof LocalCheckpointError) throw error;
    if (busy(error)) fail('CHECKPOINT_BUSY');
    if (options?.signal?.aborted) fail('CHECKPOINT_CANCELLED');
    return fail('CHECKPOINT_FAILED');
  } finally {
    let failed = false;
    for (const guard of guards.reverse()) {
      try { if (guard.isOpen && guard.isTransaction) guard.exec('ROLLBACK'); } catch { failed = true; }
      try { if (guard.isOpen) guard.close(); } catch { failed = true; }
    }
    if (failed) {
      if (publishedMarker && activeDirectory) { try { unlinkSync(publishedMarker); } catch { /* A valid completed copy may remain; never restore it automatically. */ } }
      fail('CHECKPOINT_FAILED');
    }
  }
}
