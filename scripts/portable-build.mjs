import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { ZipFile } from 'yazl';
import { buildEnvironment, config, outputRoot, prepareRuntime, regular, repositoryRoot, run, safeDirectory, sha256 } from './portable-runtime.mjs';

const posix = value => value.replaceAll('\\', '/');
async function files(root) {
  const output = [];
  async function walk(current) {
    const info = await lstat(current);
    if (info.isSymbolicLink()) throw new Error(`Linked build resource is not allowed: ${current}`);
    if (info.isDirectory()) for (const child of (await readdir(current)).sort()) await walk(join(current, child));
    else if (info.isFile()) output.push({ absolute: current, path: posix(relative(root, current)), bytes: info.size });
    else throw new Error(`Unsupported build resource: ${current}`);
  }
  await walk(root); return output;
}
async function copyTree(source, destination) {
  const info = await lstat(source);
  if (info.isSymbolicLink()) throw new Error(`Linked input is not allowed: ${source}`);
  if (info.isDirectory()) {
    await mkdir(destination, { recursive: true });
    for (const entry of (await readdir(source)).sort()) await copyTree(join(source, entry), join(destination, entry));
  } else if (info.isFile()) { await mkdir(dirname(destination), { recursive: true }); await copyFile(source, destination); }
  else throw new Error(`Unsupported input: ${source}`);
}
async function sourceManifest(root) {
  const inputs = [];
  for (const name of config.sourceInputs) {
    const source = join(root, name), info = await lstat(source);
    const selected = info.isDirectory() ? await files(source) : [{ absolute: source, path: '', bytes: (await regular(source)).size }];
    for (const file of selected) inputs.push({ path: posix(join(name, file.path)), bytes: file.bytes, sha256: await sha256(file.absolute) });
  }
  return inputs.sort((a, b) => a.path.localeCompare(b.path, 'en'));
}
async function installedPackages(directory, lockfile) {
  const lock = JSON.parse(await readFile(lockfile, 'utf8')), packages = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (!path || entry.dev) continue;
    let bytes;
    try { bytes = await readFile(join(directory, path, 'package.json'), 'utf8'); }
    catch (error) { if (error.code === 'ENOENT' && entry.optional) continue; throw error; }
    const data = JSON.parse(bytes);
    if (data.version !== entry.version) throw new Error(`Installed dependency drift: ${path}`);
    packages.push({ path: posix(path), name: data.name, version: data.version, license: data.license ?? entry.license ?? 'UNDECLARED' });
  }
  return packages;
}
async function licenseInventory(packageRoot, buildRoot, runtimePackages, externalPackages) {
  const inventory = [], missing = [];
  const sources = JSON.parse(await readFile(join(buildRoot, 'distribution/license-sources.json'), 'utf8')), overrides = sources.overrides;
  await writeFile(join(packageRoot, 'licenses', 'sources.json'), `${JSON.stringify(sources, null, 2)}\n`);
  const webPackages = await installedPackages(join(buildRoot, 'web'), join(buildRoot, 'web/package-lock.json'));
  for (const [group, base, packages] of [['backend', join(packageRoot, 'app'), runtimePackages], ['web', join(buildRoot, 'web'), webPackages]]) {
    for (const entry of packages) {
      const dir = join(base, entry.path), notices = (await readdir(dir)).filter(name => /^(?:licen[sc]e|copying|notice|copyright)(?:[._-]|$)/iu.test(name));
      const override = overrides[entry.name], locations = [...(override?.files ?? [])];
      if (override && override.version !== entry.version) throw new Error(`License notice version requires review: ${entry.name}@${entry.version}`);
      for (const file of locations) await regular(join(packageRoot, file));
      for (const name of notices) {
        const path = group === 'backend' ? `app/${entry.path}/${name}` : `licenses/web/${entry.name.replaceAll('/', '__')}/${name}`;
        if (group === 'web') await copyTree(join(dir, name), join(packageRoot, path));
        locations.push(path);
      }
      if (!locations.length) missing.push(`${entry.name}@${entry.version}`);
      const installOnFirstRun = group === 'backend' && externalPackages.some(name => entry.path === 'node_modules/' + name);
      inventory.push({ group, ...entry, notices: locations, ...(installOnFirstRun && { installOnFirstRun }),
        ...(override ? { noticeBasis: override.basis, noticeSource: override.source } : {}) });
    }
  }
  await writeFile(join(packageRoot, 'licenses', 'inventory.json'), `${JSON.stringify({ version: 1, packages: inventory, missing }, null, 2)}\n`);
  if (missing.length) throw new Error(`License notices missing; inventory retained for review: ${missing.join(', ')}`);
  return inventory;
}
async function packageNotices(buildRoot, packageRoot) {
  await copyFile(join(buildRoot, 'LICENSE'), join(packageRoot, 'LICENSE'));
  await copyFile(join(buildRoot, 'web/package-lock.json'), join(packageRoot, 'app/web/package-lock.json'));
  const name = 'THIRD_PARTY_NOTICES.md';
  const text = (await readFile(join(buildRoot, name), 'utf8'))
    .replaceAll('](assets/fonts/', '](app/assets/fonts/')
    .replaceAll('](distribution/licenses/', '](licenses/')
    .replaceAll('](distribution/license-sources.json)', '](licenses/sources.json)')
    .replaceAll('](package-lock.json)', '](app/package-lock.json)')
    .replaceAll('](web/package-lock.json)', '](app/web/package-lock.json)');
  for (const [, target] of text.matchAll(/\]\((?!https?:\/\/)([^)\s]+)\)/gu)) {
    const file = resolve(packageRoot, target);
    if (!file.startsWith(packageRoot + sep)) throw new Error('Notice link outside the package: ' + target);
    await regular(file);
  }
  await writeFile(join(packageRoot, name), text);
}

async function zipDirectory(directory, output) {
  const zip = new ZipFile(), complete = pipeline(zip.outputStream, createWriteStream(output, { flags: 'wx' }));
  const parent = dirname(directory), fixedTime = new Date('2000-01-01T00:00:00.000Z');
  for (const file of await files(directory)) zip.addFile(file.absolute, posix(relative(parent, file.absolute)), { mtime: fixedTime, mode: 0o100644 });
  zip.end(); await complete;
}
async function main() {
  const args = process.argv.slice(2);
  if (args.some(value => !['--prepare-only', '--release'].includes(value)) || args.length > 1) {
    throw new Error('Usage: node scripts/portable-build.mjs [--prepare-only | --release]');
  }
  const prepareOnly = args.includes('--prepare-only'), release = args.includes('--release');
  await safeDirectory(outputRoot);
  const workspace = await mkdtemp(join(outputRoot, prepareOnly ? 'prepare-' : 'build-'));
  const logs = join(workspace, 'logs'); await mkdir(logs);
  console.log(`Portable build workspace: ${workspace}`);
  const runtime = await prepareRuntime();
  const npmCache = await safeDirectory(join(outputRoot, 'npm-cache')), emptyConfig = join(workspace, 'empty.npmrc');
  await writeFile(emptyConfig, 'registry=https://registry.npmjs.org/\n'); await writeFile(`${emptyConfig}.global`, '');
  const env = buildEnvironment(runtime.directory, npmCache, emptyConfig);
  const npm = async (cwd, label, args) => {
    console.log(label);
    try {
      const result = await run(runtime.executable, [runtime.npmCli, ...args], { cwd, env });
      await writeFile(join(logs, `${label}.log`), `${result.stdout}\n${result.stderr}`);
    } catch (error) { await writeFile(join(logs, `${label}.log`), `${error.message}\n`); throw error; }
  };
  const metadata = JSON.parse(await readFile(join(repositoryRoot, 'package.json'), 'utf8'));
  const packageName = [config.name, metadata.version, ...(release ? [] : [config.channel]), 'win-x64'].join('-');
  const packageRoot = join(workspace, packageName), appRoot = join(packageRoot, 'app'), buildRoot = join(workspace, 'source');
  await mkdir(appRoot, { recursive: true }); await mkdir(buildRoot);
  const inputs = await sourceManifest(repositoryRoot);
  for (const name of config.sourceInputs) {
    await copyTree(join(repositoryRoot, name), join(buildRoot, name));
  }
  if (JSON.stringify(await sourceManifest(buildRoot)) !== JSON.stringify(inputs)) throw new Error('Source changed while creating the build snapshot; retry after source freezes');
  const sourceCommit = (await run('git', ['rev-parse', 'HEAD'], { cwd: repositoryRoot })).stdout.trim();
  const dirty = !!(await run('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: repositoryRoot })).stdout.trim();
  if (release && (dirty || metadata.version === '0.0.0' || !/^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/u.test(metadata.version))) {
    throw new Error('Release builds require a clean checkout and a stable version.');
  }
  if (release) {
    const tracked = new Set((await run('git', ['ls-files', '-z'], { cwd: repositoryRoot })).stdout.split('\0'));
    if (inputs.some(input => !tracked.has(input.path))) throw new Error('Unexpected build input outside the Git index');
  }
  for (const file of ['package.json', 'package-lock.json']) await copyFile(join(buildRoot, file), join(appRoot, file));
  await npm(appRoot, 'production-install', ['ci', '--omit=dev', '--include=optional', '--no-audit', '--no-fund']);
  const dependencies = await installedPackages(appRoot, join(appRoot, 'package-lock.json'));
  const required = { '@github/copilot-sdk': config.copilot.sdk, '@github/copilot-sdk-win32-x64': config.copilot.platformPackage, '@modelcontextprotocol/server': '2.3.1', '@koromix/koffi-win32-x64': '3.2.1',
    mammoth: '1.13.0', yauzl: '3.4.0', 'pdfjs-dist': '6.4.299', '@napi-rs/canvas': '1.0.11', '@napi-rs/canvas-win32-x64-msvc': '1.0.11',
    sharp: '0.35.5', '@img/sharp-win32-x64': '0.35.5' };
  for (const [name, version] of Object.entries(required)) if (!dependencies.some(entry => entry.name === name && entry.version === version)) throw new Error(`Required runtime package missing: ${name}`);
  for (const file of ['cmaps/UniGB-UCS2-H.bcmap', 'cmaps/Adobe-GB1-UCS2.bcmap', 'standard_fonts/FoxitSerif.pfb', 'legacy/build/pdf.mjs', 'legacy/build/pdf.worker.mjs']) {
    await regular(join(appRoot, 'node_modules/pdfjs-dist', file));
  }
  for (const file of ['lib/libvips-42.dll', 'lib/libvips-cpp-8.18.7.dll', 'lib/sharp-win32-x64-0.35.5.node', 'versions.json', 'README.md', 'LICENSE']) {
    await regular(join(appRoot, 'node_modules/@img/sharp-win32-x64', file));
  }
  const sdk = JSON.parse(await readFile(join(appRoot, 'node_modules/@github/copilot-sdk/package.json'), 'utf8'));
  if (sdk.copilotCliVersion !== config.copilot.cli) throw new Error('Copilot CLI version drift');
  await npm(buildRoot, 'backend-install', ['ci', '--include=optional', '--no-audit', '--no-fund']);
  await npm(join(buildRoot, 'web'), 'frontend-install', ['ci', '--include=optional', '--no-audit', '--no-fund']);
  await copyTree(join(buildRoot, 'distribution/licenses'), join(packageRoot, 'licenses'));
  if (!prepareOnly) await npm(buildRoot, 'backend-build', ['run', 'build']);
  const externalPackages = release
    ? (await import(pathToFileURL(join(buildRoot, 'dist/updates/dependencies.js')))).externalPackages : [];
  const licenses = await licenseInventory(packageRoot, buildRoot, dependencies, externalPackages);
  if (prepareOnly) {
    const result = { version: 1, preparationOnly: true, workspace, runtime: runtime.proof, dependencies: dependencies.length, licenses: licenses.length };
    await writeFile(join(workspace, 'preparation-result.json'), `${JSON.stringify(result, null, 2)}\n`); console.log(JSON.stringify(result, null, 2)); return;
  }
  await npm(join(buildRoot, 'web'), 'frontend-build', ['run', 'build']);
  for (const name of ['dist', 'web/dist', 'examples', 'assets/fonts']) await copyTree(join(buildRoot, name), join(appRoot, name));
  await regular(join(appRoot, 'dist/cli/portable.js'));
  await copyTree(join(buildRoot, 'distribution/Start.cmd'), join(packageRoot, 'Start.cmd'));
  await copyTree(join(buildRoot, 'distribution/README.txt'), join(packageRoot, 'README.txt'));
  await packageNotices(buildRoot, packageRoot);
  await mkdir(join(packageRoot, 'runtime'));
  for (const file of ['node.exe', 'LICENSE']) await copyFile(join(runtime.directory, file), join(packageRoot, 'runtime', file));
  await writeFile(join(packageRoot, 'licenses', 'runtime-verification.json'), `${JSON.stringify(runtime.proof, null, 2)}\n`);
  await mkdir(join(packageRoot, 'licenses', 'node-verification'));
  for (const file of ['SHASUMS256.txt', 'SHASUMS256.txt.sig']) await copyFile(join(runtime.extracted, file), join(packageRoot, 'licenses', 'node-verification', file));
  await copyFile(join(buildRoot, 'distribution', 'node-release-key.asc'), join(packageRoot, 'licenses', 'node-verification', 'node-release-key.asc'));
  const selfCheckSource = [
    "import { DatabaseSync } from 'node:sqlite'; import { copilotBundledRuntimePath } from './dist/agent/copilot-runtime-compat.js'; import { extractDocument } from './dist/materials/document-host.js'; import { prepareImage } from './dist/materials/image-host.js'; import { composeCover } from './dist/images/cover-host.js';",
    "import { NovelStore } from './dist/core/store.js'; import { LOCAL_DATA_CONTRACTS } from './dist/app/local-data.js';",
    "const db=new DatabaseSync(':memory:'); db.exec('CREATE TABLE probe(value INTEGER); INSERT INTO probe VALUES(1)'); if(db.prepare('SELECT value FROM probe').get().value!==1) throw new Error('SQLite probe failed'); db.close();",
    // Observe the packaged runtime, not a separately maintained version label.
    // The disposable database is outside the product directory and has no accounts.
    "const novelStore=new NovelStore(process.argv[1]); let backupSchema; try { const project=novelStore.createProject({title:'运行格式检查',genres:['验证'],brief:'仅检查本机格式，不调用模型。'}); const encoded=novelStore.exportProjectBackup(project.id); backupSchema=JSON.parse(encoded).schema; if(novelStore.inspectProjectBackup(encoded).project.id!==project.id) throw new Error('Backup self-inspection failed'); } finally { novelStore.close(); }",
    "const header=new DatabaseSync(process.argv[1],{readOnly:true}); let novelDatabase; try { novelDatabase=Number(header.prepare('PRAGMA user_version').get().user_version); } finally { header.close(); } const schemas={novelDatabase,projectBackupDomain:backupSchema}; if(!Number.isSafeInteger(novelDatabase)||novelDatabase<1||!Number.isSafeInteger(backupSchema)||backupSchema<1||LOCAL_DATA_CONTRACTS.find(c=>c.filename==='novels.sqlite')?.version!==novelDatabase) throw new Error('Packaged schema/preflight disagreement');",
    "const parsers=[]; for(const format of ['docx','pdf']) { const result=await extractDocument(Buffer.from('invalid document probe'),format); if(result.status!=='unreadable') throw new Error('Document runtime probe failed'); parsers.push(result.recipe); }",
    // Original 2x2 RGB fixture; this exercises native decoding in the packaged
    // isolated worker, not merely module loading or an invalid-header reply.
    "const image=await prepareImage(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWOokLtTIXeHAUIBACb2BcnPIdKNAAAAAElFTkSuQmCC','base64'),'png'); if(image.status!=='prepared'||image.view.width!==2||image.view.height!==2) throw new Error('Image runtime probe failed');",
    "const cover=await composeCover(Buffer.from(image.dataBase64,'base64'),'png',{title:'群星与长河',author:'本地排字',layout:'top',ink:'light',width:800,height:1200}); if(!cover.manifestHash||!cover.dataBase64) throw new Error('Cover typography probe failed');",
    "console.log(JSON.stringify({node:process.versions.node,copilotRuntime:copilotBundledRuntimePath(),schemas,documentParsers:parsers,imagePreparation:image.recipe,coverManifestHash:cover.manifestHash}));",
  ].join('\n');
  const selfCheck = await run(join(packageRoot, 'runtime/node.exe'), ['--input-type=module', '-e', selfCheckSource, join(workspace, 'schema-probe.sqlite')], { cwd: appRoot, env: buildEnvironment(join(packageRoot, 'runtime'), npmCache, emptyConfig) });
  await writeFile(join(logs, 'package-self-check.log'), selfCheck.stdout);
  const { schemas } = JSON.parse(selfCheck.stdout.trim());
  // Compute the expected installed contents before omitting packages fetched by the end user.
  if (release) {
    const components = [];
    for (const name of externalPackages) {
      const dependency = join(appRoot, 'node_modules', name), resources = [];
      for (const file of await files(dependency)) {
        resources.push({ path: file.path, bytes: file.bytes, sha256: await sha256(file.absolute) });
      }
      if (!resources.length) throw new Error('Missing component: ' + name);
      components.push({ name, files: resources });
      await rename(dependency, join(workspace, 'external-' + name.replace('/', '-')));
    }
    await writeFile(join(packageRoot, 'components.json'), JSON.stringify(components, null, 2) + '\n');
    const afterSetup = new Set(components.flatMap(({ name, files }) =>
      files.map(file => 'app/node_modules/' + name + '/' + file.path)));
    for (const entry of licenses) {
      for (const file of entry.notices) {
        if (!afterSetup.has(file)) await regular(join(packageRoot, file));
      }
    }
  }
  // Detect concurrent edits before assembling either channel.
  if (JSON.stringify(await sourceManifest(repositoryRoot)) !== JSON.stringify(inputs)) throw new Error('Source changed during build; rebuild from a stable snapshot');
  const manifestFiles = [];
  for (const file of await files(packageRoot)) manifestFiles.push({ path: file.path, bytes: file.bytes, sha256: await sha256(file.absolute) });
  const manifest = { version: 1, application: { name: config.name, version: metadata.version, channel: release ? 'stable' : config.channel, released: release },
    target: { platform: config.platform, arch: config.arch }, source: { commit: sourceCommit, dirty, inputs, snapshotSha256: createHash('sha256').update(JSON.stringify(inputs)).digest('hex') },
    runtime: runtime.proof, schemas, dependencies, files: manifestFiles,
    verificationScope: 'Build checks only; final extracted-artifact acceptance is recorded separately. No real account/model validation. No automatic upgrade rollback.' };
  const manifestPath = join(packageRoot, 'release-manifest.json'); await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const zipPath = join(workspace, `${packageName}.zip`); console.log('Compressing verified package'); await zipDirectory(packageRoot, zipPath);
  const result = { version: 1, development: !release, sourceCommit, sourceDirty: dirty, packagePath: packageRoot, manifestPath, manifestSha256: await sha256(manifestPath),
    zipPath, zipSha256: await sha256(zipPath), zipBytes: (await lstat(zipPath)).size, files: manifestFiles.length, schemas, runtimeVerification: runtime.proof };
  if (release) {
    const descriptor = { format: 1, version: metadata.version, file: packageName + '.zip', bytes: result.zipBytes,
      sha256: result.zipSha256, manifestSha256: result.manifestSha256, commit: sourceCommit };
    await writeFile(join(workspace, 'windows-x64.json'), JSON.stringify(descriptor, null, 2) + '\n');
    await writeFile(join(workspace, 'SHA256SUMS'), result.zipSha256 + '  ' + descriptor.file + '\n');
  }
  const resultPath = join(workspace, 'build-result.json'); await writeFile(resultPath, `${JSON.stringify(result, null, 2)}\n`);
  await writeFile(join(outputRoot, 'latest-build.json'), `${JSON.stringify({ resultPath }, null, 2)}\n`);
  console.log(JSON.stringify(result, null, 2));
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
