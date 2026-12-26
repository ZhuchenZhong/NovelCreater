import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { openPromise } from 'yauzl';
import { compareVersions, asset, packageName, request, saveChecked, stable, UpdateError, type Release, type Request } from './github.js';
import { directory, hashFile, prepareComponents, safePath, type FileRecord } from './dependencies.js';

interface Manifest {
  version: number; application: { name: string; version: string; channel: string; released: boolean };
  target: { platform: string; arch: string }; source: { commit: string; dirty: boolean }; files: FileRecord[];
}
const startup = ['Start.cmd', 'runtime/node.exe', 'app/package.json', 'app/package-lock.json',
  'app/dist/cli/portable.js', 'app/dist/cli/serve.js', 'app/web/dist/index.html', 'components.json'];

async function manifest(folder: string, release: Release): Promise<Manifest> {
  const file = join(folder, 'release-manifest.json'), stat = await lstat(file);
  if (!stat.isFile() || stat.size > 12 * 1024 * 1024 || await hashFile(file) !== release.manifestSha256) throw new UpdateError('integrity');
  const data: Manifest = JSON.parse(await readFile(file, 'utf8'));
  if (data.version !== 1 || data.application?.name !== 'NovelCreater' || data.application.version !== release.version ||
    data.application.channel !== 'stable' || data.application.released !== true || data.source?.dirty !== false ||
    data.source.commit !== release.commit || data.target?.platform !== 'win32' || data.target.arch !== 'x64' ||
    !Array.isArray(data.files)) throw new UpdateError('integrity');
  return data;
}

/** Only the packaged executable can install. Source mode never touches the checkout. */
export function packageLocation() {
  const app = fileURLToPath(new URL('../../', import.meta.url)), current = resolve(app, '..');
  if (process.platform !== 'win32' || process.arch !== 'x64' || basename(app) !== 'app' ||
      resolve(process.execPath).toLowerCase() !== join(current, 'runtime/node.exe').toLowerCase()) return;
  const parent = dirname(current);
  const base = basename(parent) === '.updates' && basename(current).startsWith('v') && stable.test(basename(current).slice(1))
    ? dirname(parent) : current;
  return { base, current };
}
async function versionDirectory(base: string, create: boolean) {
  const updates = join(base, '.updates');
  if (create) await mkdir(updates, { recursive: true });
  await directory(updates);
  return updates;
}

// A version directory only exists after the whole update, including its
// platform packages, has been verified. Interrupted staging names are ignored.
export async function selectedProgram(base: string, version: string) {
  let updates;
  try { updates = await versionDirectory(base, false); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return base; throw e; }
  const [latest] = (await readdir(updates)).filter(n => n.startsWith('v') && stable.test(n.slice(1)))
    .map(n => n.slice(1)).filter(v => compareVersions(v, version) > 0).sort((a,b) => compareVersions(b,a));
  if (!latest) return base;
  const folder = join(updates, 'v' + latest);
  await directory(folder);
  const receipt: Release = JSON.parse(await readFile(join(folder, '.installed.json'), 'utf8'));
  if (receipt.version !== latest) throw new UpdateError('integrity');
  const data = await manifest(folder, receipt);
  for (const file of startup) {
    const path = join(folder, file);
    if (!(await lstat(path)).isFile() || await hashFile(path) !== data.files.find(f => f.path === file)?.sha256) throw new UpdateError('integrity');
  }
  return folder;
}

export async function unpack(archive: string, folder: string, release: Release, signal: AbortSignal) {
  const zip = await openPromise(archive, { lazyEntries: true, strictFileNames: true, validateEntrySizes: true });
  const prefix = packageName(release.version) + '/', seen = new Set<string>();
  const actual = new Map<string, FileRecord>(), dirs = new Set<string>();
  let total = 0;
  try {
    if (zip.entryCount > 40_000) throw new UpdateError('invalid');
    for await (const entry of zip.eachEntry()) {
      signal.throwIfAborted();
      const name = entry.fileName.slice(prefix.length), mode = (entry.externalFileAttributes >>> 16) & 0xf000;
      if (!entry.fileName.startsWith(prefix) || !safePath(name) || seen.has(name.toLowerCase()) ||
        entry.isEncrypted() || (mode && mode !== 0x8000) || ![0, 8].includes(entry.compressionMethod) ||
        !Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize > 256 * 1024 ** 2 ||
        (total += entry.uncompressedSize) > 1024 ** 3) throw new UpdateError('invalid');
      seen.add(name.toLowerCase());
      const file = join(folder, name), parent = dirname(file);
      if (!dirs.has(parent)) { await mkdir(parent, { recursive: true }); dirs.add(parent); }
      const hash = createHash('sha256');
      let bytes = 0;
      const stream = await zip.openReadStreamPromise(entry);
      await pipeline(stream, async function* (chunks) {
        for await (const chunk of chunks) {
          bytes += chunk.length;
          if (bytes > entry.uncompressedSize) throw new UpdateError('integrity');
          hash.update(chunk); yield chunk;
        }
      }, createWriteStream(file, { flags: 'wx' }), { signal });
      if (bytes !== entry.uncompressedSize) throw new UpdateError('integrity');
      actual.set(name, { path: name, bytes, sha256: hash.digest('hex') });
    }
  } finally { zip.close(); }
  if (!actual.delete('release-manifest.json') || !startup.every(file => actual.has(file))) throw new UpdateError('invalid');
  const data = await manifest(folder, release);
  for (const file of data.files) {
    const copy = actual.get(file.path);
    if (!copy || copy.bytes !== file.bytes || copy.sha256 !== file.sha256) throw new UpdateError('integrity');
    actual.delete(file.path);
  }
  if (actual.size || JSON.parse(await readFile(join(folder, 'app/package.json'), 'utf8')).version !== release.version) throw new UpdateError('integrity');
}

export type Progress = (phase: 'downloading' | 'verifying' | 'preparing', received: number) => void;
export async function installRelease(location: { base: string; current: string }, release: Release,
  signal: AbortSignal, progress: Progress, send: Request = request) {
  const updates = await versionDirectory(location.base, true);
  const temp = await mkdtemp(join(updates, '.tmp-'));
  try {
    const file = join(temp, 'package.zip'), stage = join(temp, 'app');
    const response = await asset(release.version, release.file, signal, send);
    await saveChecked(response, file, release, signal, received => progress('downloading', received));
    progress('verifying', release.bytes);
    await mkdir(stage);
    await unpack(file, stage, release, signal);
    progress('preparing', release.bytes);
    try { await prepareComponents(stage, signal, { previous: location.current, send }); }
    catch { throw new UpdateError('dependency'); }
    await writeFile(join(stage, '.installed.json'), JSON.stringify(release), { flag: 'wx', flush: true });
    signal.throwIfAborted();
    await rename(stage, join(updates, 'v' + release.version));
  } finally {
    // Only the generated scratch directory belongs to this transfer.
    await rm(temp, { recursive: true, force: true, maxRetries: 3 }).catch(() => {
      console.warn('更新临时目录被占用，已保留在 .updates 中。');
    });
  }
}
