import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const outputRoot = join(repositoryRoot, '.local', 'dist');
export const config = JSON.parse(await readFile(join(repositoryRoot, 'distribution', 'portable-config.json'), 'utf8'));
export async function sha256(path) {
  const hash = createHash('sha256'); for await (const bytes of createReadStream(path)) hash.update(bytes); return hash.digest('hex');
}
export async function regular(path) {
  const info = await lstat(path);
  if (info.isSymbolicLink() || !info.isFile()) throw new Error(`Not a regular build input: ${path}`);
  return info;
}
export async function safeDirectory(path) {
  const absolute = resolve(path), inside = relative(repositoryRoot, absolute);
  if (!inside || inside.startsWith('..') || isAbsolute(inside)) throw new Error('Build directory must stay in the repository');
  const parents = []; for (let current = absolute; current !== repositoryRoot; current = dirname(current)) parents.unshift(current);
  for (const current of parents) {
    try { const info = await lstat(current); if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('Linked build directory is not allowed'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; await mkdir(current); }
  }
  return absolute;
}
export function run(executable, args, options = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(executable, args, { windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe'], ...options });
    let stdout = '', stderr = '', size = 0;
    const capture = (kind, bytes) => { size += bytes.length; if (size > 8 * 1024 * 1024) { child.kill(); return; } if (kind === 'stdout') stdout += bytes; else stderr += bytes; };
    child.stdout.on('data', bytes => capture('stdout', bytes)); child.stderr.on('data', bytes => capture('stderr', bytes));
    child.on('error', reject);
    child.on('close', code => code === 0 && size <= 8 * 1024 * 1024 ? resolveRun({ stdout, stderr }) : reject(new Error(`Build command failed (${code}): ${executable}\n${stderr}\n${stdout}`)));
  });
}
export function buildEnvironment(runtimeDirectory, npmCache, emptyConfig) {
  const env = {};
  for (const name of ['SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'COMSPEC', 'PATHEXT']) if (process.env[name]) env[name] = process.env[name];
  const system = process.env.SystemRoot || process.env.WINDIR;
  if (!system) throw new Error('Windows system directory is unavailable');
  env.PATH = [runtimeDirectory, join(system, 'System32'), system, join(system, 'System32', 'WindowsPowerShell', 'v1.0')].join(';');
  env.npm_config_cache = npmCache; env.npm_config_userconfig = emptyConfig; env.npm_config_globalconfig = `${emptyConfig}.global`;
  env.npm_config_audit = 'false'; env.npm_config_fund = 'false'; env.npm_config_update_notifier = 'false';
  return env;
}
async function fetchFile(url, path, maxBytes) {
  try { await regular(path); return; } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(300_000) });
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > maxBytes) throw new Error(`Download rejected: ${url}`);
  const partial = `${path}.${randomUUID()}.partial`; let count = 0;
  await pipeline(Readable.fromWeb(response.body), new Transform({ transform(bytes, _encoding, done) {
    count += bytes.length; done(count > maxBytes ? new Error('Download exceeded bound') : null, bytes);
  } }), createWriteStream(partial, { flags: 'wx', mode: 0o600 }));
  await rename(partial, path);
}
const gpgPath = path => process.platform === 'win32' ? path.replace(/^([A-Za-z]):[\\/]/u, (_, drive) => `/${drive.toLowerCase()}/`).replaceAll('\\', '/') : path;

/** Public upstream artifacts only. Never consult the user's GPG home or npm credentials. */
export async function prepareRuntime({ gpg = process.env.NOVEL_GPG || config.gpgDefault } = {}) {
  if (process.platform !== config.platform || process.arch !== config.arch) throw new Error('This builder currently requires Windows x64');
  if (gpg === 'gpg.exe') {
    const matches = await run(join(process.env.SystemRoot, 'System32', 'where.exe'), ['$PATH:gpg.exe']);
    gpg = matches.stdout.trim().split(/\r?\n/u)[0];
  }
  if (!isAbsolute(gpg)) throw new Error('NOVEL_GPG must be an absolute executable path.');
  await safeDirectory(outputRoot);
  const cache = await safeDirectory(join(outputRoot, 'cache', `node-v${config.nodeVersion}`));
  const filename = `node-v${config.nodeVersion}-win-x64.zip`, base = `https://nodejs.org/download/release/v${config.nodeVersion}/`;
  const sums = join(cache, 'SHASUMS256.txt'), signature = `${sums}.sig`, archive = join(cache, filename);
  await fetchFile(`${base}SHASUMS256.txt`, sums, 1024 * 1024);
  await fetchFile(`${base}SHASUMS256.txt.sig`, signature, 64 * 1024);
  const key = join(repositoryRoot, 'distribution', 'node-release-key.asc');
  await regular(key); if (await sha256(key) !== config.nodeKeySha256) throw new Error('Pinned Node release key bytes changed');
  const home = await mkdtemp(join(outputRoot, 'gnupg-'));
  const isGitGpg = /[\\/]Git[\\/]usr[\\/]bin[\\/]gpg\.exe$/iu.test(gpg);
  const gp = value => isGitGpg ? gpgPath(value) : value;
  const env = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, TEMP: process.env.TEMP, TMP: process.env.TMP, GNUPGHOME: gp(home) };
  const args = ['--no-options', '--homedir', gp(home), '--batch', '--no-tty', '--no-auto-key-retrieve', '--no-autostart'];
  const shown = await run(gpg, [...args, '--with-colons', '--show-keys', gp(key)], { env });
  const fingerprints = shown.stdout.split(/\r?\n/u).filter(line => line.startsWith('fpr:')).map(line => line.split(':')[9]);
  if (fingerprints[0] !== config.nodeSignerFingerprint) throw new Error('Node release primary fingerprint mismatch');
  // Import can start an agent even for public keys. Git for Windows has a short agent socket path limit.
  const keyring = gp(join(home, 'signer.gpg'));
  await run(gpg, [...args, '--dearmor', '--output', keyring, gp(key)], { env });
  const verified = await run(gpg, [...args, '--no-default-keyring', '--keyring', keyring,
    '--status-fd', '1', '--verify', gp(signature), gp(sums)], { env });
  const statuses = verified.stdout.split(/\r?\n/u), valid = statuses.filter(line => line.startsWith('[GNUPG:] VALIDSIG '));
  if (valid.length !== 1 || valid[0].split(' ')[2] !== config.nodeSignerFingerprint || statuses.some(line => /\b(?:BADSIG|ERRSIG|EXPSIG|EXPKEYSIG|REVKEYSIG)\b/u.test(line))) throw new Error('Node release signature does not match the pinned signer');
  const entries = (await readFile(sums, 'utf8')).trim().split(/\r?\n/u).map(line => /^(?<hash>[a-f0-9]{64})\s+\*?(?<path>.+)$/u.exec(line)?.groups);
  const expected = entries.filter(entry => entry?.path === filename);
  if (expected.length !== 1 || expected[0].hash !== config.nodeArchiveSha256) throw new Error('Signed Node archive hash differs from the reviewed pin');
  await fetchFile(`${base}${filename}`, archive, 256 * 1024 * 1024);
  if (await sha256(archive) !== expected[0].hash) throw new Error('Downloaded Node archive hash mismatch');
  const extracted = await mkdtemp(join(outputRoot, 'runtime-'));
  const powershell = join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', 'Expand-Archive -LiteralPath $env:NOVEL_BUILD_ARCHIVE -DestinationPath $env:NOVEL_BUILD_EXTRACT'], {
    env: { ...env, NOVEL_BUILD_ARCHIVE: archive, NOVEL_BUILD_EXTRACT: extracted },
  });
  const directory = join(extracted, `node-v${config.nodeVersion}-win-x64`), executable = join(directory, 'node.exe');
  const exeEntry = entries.find(entry => entry?.path === 'win-x64/node.exe');
  if (!exeEntry || await sha256(executable) !== exeEntry.hash) throw new Error('Extracted Node executable differs from signed checksum');
  const version = (await run(executable, ['-p', 'process.versions.node'], { env })).stdout.trim();
  if (version !== config.nodeVersion) throw new Error('Extracted Node runtime version mismatch');
  const proof = { node: version, archive: filename, archiveSha256: expected[0].hash, nodeExeSha256: exeEntry.hash,
    signature: { verified: true, signerFingerprint: config.nodeSignerFingerprint, releaseKeysCommit: config.nodeReleaseKeysCommit,
      trust: 'fingerprint pinned from official nodejs/release-keys; isolated keyring', sumsSha256: await sha256(sums), signatureSha256: await sha256(signature), status: valid[0] },
    sources: { archive: base + filename, signature: base + 'SHASUMS256.txt.sig', key: `https://raw.githubusercontent.com/nodejs/release-keys/${config.nodeReleaseKeysCommit}/keys/${config.nodeSignerFingerprint}.asc` } };
  await writeFile(join(extracted, 'runtime-verification.json'), `${JSON.stringify(proof, null, 2)}\n`);
  await copyFile(sums, join(extracted, 'SHASUMS256.txt')); await copyFile(signature, join(extracted, 'SHASUMS256.txt.sig'));
  return { directory, executable, npmCli: join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js'), proof, extracted };
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { const result = await prepareRuntime(); console.log(JSON.stringify(result, null, 2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
