import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { request, saveChecked, UpdateError, type Request } from './github.js';

export interface FileRecord { path: string; bytes: number; sha256: string }
export const externalPackages = ['@img/sharp-win32-x64', '@napi-rs/canvas-win32-x64-msvc', 'proxy-agent-negotiate'];
export interface Component { name: string; files: FileRecord[] }

export async function hashFile(path: string) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}
export async function directory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new UpdateError('storage');
}
export function safePath(path: string) {
  return path.length <= 500 && path.split('/').every(part => part && !/[. ]$/u.test(part) &&
    !/[\x00-\x1f<>:"\\|?*]/u.test(part) && !/^(?:aux|con|prn|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part));
}
async function present(path: string) {
  try { await directory(path); return true; }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; }
}

async function verify(root: string, files: FileRecord[]) {
  const pending = new Map(files.map(f => [f.path, f]));
  async function walk(folder: string) {
    for (const name of await readdir(join(root, folder))) {
      const relative = folder + name, absolute = join(root, relative);
      const info = await lstat(absolute);
      if (info.isSymbolicLink()) throw new UpdateError('integrity');
      if (info.isDirectory()) { await walk(relative + '/'); continue; }
      const entry = pending.get(relative);
      if (!entry || !info.isFile() || info.size !== entry.bytes || await hashFile(absolute) !== entry.sha256) throw new UpdateError('integrity');
      pending.delete(relative);
    }
  }
  await walk('');
  if (pending.size) throw new UpdateError('integrity');
}

async function reuse(previous: string, stage: string, files: FileRecord[]) {
  try { await verify(previous, files); } catch { return false; }
  for (const file of files) {
    const target = join(stage, file.path);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(previous, file.path), target);
  }
  return true;
}

/** The public package omits these native / proxy packages. Fetch only pinned
 * npm archives, verify before extracting, and never run dependency scripts. */
export async function prepareComponents(root: string, signal: AbortSignal, options: {
  previous?: string; send?: Request; notice?: (name: string) => void;
} = {}) {
  const file = join(root, 'components.json');
  let components: Component[];
  try { components = JSON.parse(await readFile(file, 'utf8')); }
  catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' && !options.previous) return;
    throw new UpdateError('dependency');
  }
  if (!Array.isArray(components) || components.length !== externalPackages.length ||
    externalPackages.some(name => !components.some(c => c.name === name))) throw new UpdateError('dependency');
  const { packages } = JSON.parse(await readFile(join(root, 'app/package-lock.json'), 'utf8'));
  const modules = join(root, 'app/node_modules');
  await directory(modules);
  for (const { name, files } of components) {
    signal.throwIfAborted();
    const dest = join(modules, name);
    if (dirname(dest) !== modules && !await present(dirname(dest))) await mkdir(dirname(dest));
    if (!files.length || !files.every(f => safePath(f.path))) throw new UpdateError('dependency');
    if (await present(dest)) { await verify(dest, files); continue; }
    const lock = packages['node_modules/' + name];
    const url = 'https://registry.npmjs.org/' + name + '/-/' + name.split('/').pop() + '-' + lock?.version + '.tgz';
    if (!/^\d+\.\d+\.\d+$/u.test(lock?.version) || lock.resolved !== url ||
        !/^sha512-[a-zA-Z0-9+/]{86}==$/u.test(lock.integrity)) throw new UpdateError('dependency');
    options.notice?.(name);
    const temp = await mkdtemp(join(modules, '.prepare-'));
    try {
      const stage = join(temp, 'payload'), archive = join(temp, 'package.tgz');
      await mkdir(stage);
      if (!options.previous || !await reuse(join(options.previous, 'app/node_modules', name), stage, files)) {
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(180_000)]);
        const response = await (options.send ?? request)(url, deadline);
        await saveChecked(response, archive, { sha512: lock.integrity.slice(7) }, deadline);
        const tar = join(process.env.SystemRoot!, 'System32', 'tar.exe');
        await promisify(execFile)(tar, ['-xzf', archive, '-C', stage, '--strip-components', '1'], {
          signal: deadline, windowsHide: true, env: { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR },
        });
      }
      await verify(stage, files);
      signal.throwIfAborted();
      try { await rename(stage, dest); }
      catch (e) {
        // A simultaneous first launch may have completed the same package.
        if (!await present(dest)) throw e;
        await verify(dest, files);
      }
    } finally { await rm(temp, { recursive: true, force: true, maxRetries: 2 }); }
  }
}
