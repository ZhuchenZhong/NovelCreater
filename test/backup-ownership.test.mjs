import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import filesystem from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, renameSync,
  rmSync, symlinkSync, watch, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { captureOwnedBackupFile, ownedBackupFileProof, receiveOwnedBackupFile } from '../dist/backup/owned-file.js';
import { createBackupSpool, encodeBackupFile, encodeOwnedBackupFile, decodeBackupFile } from '../dist/backup/file-codec.js';

const root = resolve('.test-runs/backup-ownership');
const code = expected => error => error?.code === expected;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const header = { type: 'header', format: 'novelcreater-project-v2', schema: 17, backupId: 'ownership-fixture',
  projectId: 'synthetic', createdAt: 1, archived: false, tables: ['projects'] };
const noise = (() => {
  const bytes = Buffer.alloc(1024 * 1024); let state = 0x478b4ed;
  for (let i = 0; i < bytes.length; i++) { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; bytes[i] = 33 + (state >>> 0) % 90; }
  return bytes.toString('ascii');
})();

function fixture(t) {
  mkdirSync(root, { recursive: true }); const directory = mkdtempSync(join(root, 'case-')), stores = [];
  const openStore = (name = 'novels.sqlite', options = {}) => { const store = new NovelStore(join(directory, name), options); stores.push(store); return store; };
  t.after(() => {
    for (const store of stores) store.close();
    const child = relative(root, directory); assert.ok(child && !child.startsWith('..') && !isAbsolute(child));
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, openStore, options: { scratchDirectory: directory } };
}
function createSpool(path, large = false) {
  const writer = createBackupSpool(path, header); writer.write('projects', { title: '纯生成夹具', ...(large ? { text: noise } : {}) }); return writer;
}
function replace(path, kind = 'regular') {
  const moved = `${path}.moved`; renameSync(path, moved);
  if (kind === 'symlink') symlinkSync(moved, path, 'file');
  else writeFileSync(path, 'successor-owned', { flag: 'wx' });
  return moved;
}
function canSymlink(t, directory) {
  const target = join(directory, 'link-target'), link = join(directory, 'link-probe'); writeFileSync(target, 'probe');
  try { symlinkSync(target, link, 'file'); return true; }
  catch (error) {
    if (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error.code)) { t.skip('Local Windows permission is required to create file symlinks.'); return false; }
    throw error;
  }
}
// This uses the actual filesystem event after output creation. It does not patch
// the codec or inject a fake file identity/result into the production operation.
async function duringOutput(directory, destination, operation, mutate) {
  let changed = false, mutationError;
  const observer = watch(directory, (_event, filename) => {
    if (changed || filename !== basename(destination) || !existsSync(destination)) return;
    changed = true;
    try { mutate(); } catch (error) { mutationError = error; }
  });
  let result, failure;
  try { result = await operation(); } catch (error) { failure = error; } finally { observer.close(); }
  if (mutationError) throw mutationError;
  assert.equal(changed, true, 'The active output must actually have been replaced.');
  return { result, failure };
}
function seedStore(f, large = false, options = {}) {
  const store = f.openStore(undefined, options), project = store.createProject({ title: '文件所有权', brief: '只验证真实文件及恢复状态，不调用模型。', genres: ['悬疑'] });
  if (large) store.saveMaterial(project.id, { filename: 'generated.txt', format: 'txt', encoding: 'utf-8', title: '确定性机制材料', sourceNote: '本机生成，无用户内容。',
    purpose: 'research', selected: false, hidden: false, rawBase64: Buffer.from(noise).toString('base64') });
  return { store, project };
}

test('legacy spool abort and finish preserve a successor which replaced the active owned file', t => {
  const f = fixture(t);
  for (const action of ['abort', 'finish', 'invalid-row']) {
    const path = join(f.directory, action), writer = createSpool(path), moved = replace(path);
    if (action === 'abort') writer.abort();
    else if (action === 'finish') assert.throws(() => writer.finish(), code('BACKUP_IO_ERROR'));
    else assert.throws(() => writer.write('unknown', {}), code('INVALID_BACKUP'));
    writer.abort(); assert.equal(readFileSync(path, 'utf8'), 'successor-owned'); assert.ok(existsSync(moved));
  }
});

test('legacy spool rejects a symlink to its own renamed inode and never deletes that link', t => {
  const f = fixture(t); if (!canSymlink(t, f.directory)) return;
  for (const action of ['abort', 'finish']) {
    const path = join(f.directory, action), writer = createSpool(path), moved = replace(path, 'symlink');
    if (action === 'finish') assert.throws(() => writer.finish(), code('BACKUP_IO_ERROR'));
    writer.abort(); assert.equal(lstatSync(path).isSymbolicLink(), true); assert.ok(existsSync(moved));
  }
});

test('a completed receipt cannot be requested again after the path changes and outer ownership stays exact', t => {
  const f = fixture(t), path = join(f.directory, 'completed'), writer = createSpool(path);
  writer.finish(); replace(path);
  assert.throws(() => writer.finish(), code('BACKUP_IO_ERROR')); writer.abort(); writer.ownedFile.remove();
  assert.equal(readFileSync(path, 'utf8'), 'successor-owned');
  const fd = openSync(path, 'r');
  try { assert.throws(() => writer.ownedFile.assertCurrent(fd), code('BACKUP_IO_ERROR')); } finally { closeSync(fd); }
});

test('legacy gzip abort and completion reject replaced output without deleting the successor', async t => {
  const f = fixture(t), source = join(f.directory, 'source'); createSpool(source, true).finish();
  for (const action of ['cancel', 'finish']) {
    const destination = join(f.directory, action), controller = new AbortController();
    const observed = await duringOutput(f.directory, destination,
      () => encodeBackupFile(source, destination, { signal: controller.signal }),
      () => { replace(destination); if (action === 'cancel') controller.abort(); });
    assert.equal(observed.result, undefined); assert.equal(observed.failure?.code, action === 'cancel' ? 'BACKUP_CANCELLED' : 'BACKUP_IO_ERROR');
    assert.equal(readFileSync(destination, 'utf8'), 'successor-owned'); assert.ok(existsSync(`${destination}.moved`));
  }
});

test('legacy gzip rejects a symlink at publication even if it points to the original fd', async t => {
  const f = fixture(t); if (!canSymlink(t, f.directory)) return;
  const source = join(f.directory, 'source'), destination = join(f.directory, 'output'); createSpool(source, true).finish();
  const observed = await duringOutput(f.directory, destination, () => encodeBackupFile(source, destination), () => replace(destination, 'symlink'));
  assert.equal(observed.failure?.code, 'BACKUP_IO_ERROR'); assert.equal(observed.result, undefined);
  assert.equal(lstatSync(destination).isSymbolicLink(), true); assert.ok(existsSync(`${destination}.moved`));
});

test('host encoder binds the spool identity across async compression and preserves the replaced source', async t => {
  const f = fixture(t), source = join(f.directory, 'source'), destination = join(f.directory, 'output');
  const writer = createSpool(source, true); writer.finish();
  const observed = await duringOutput(f.directory, destination,
    () => encodeOwnedBackupFile(source, destination, { sourceOwnedFile: writer.ownedFile }), () => replace(source));
  assert.equal(observed.failure?.code, 'BACKUP_IO_ERROR'); assert.equal(observed.result, undefined);
  assert.equal(existsSync(destination), false); writer.ownedFile.remove(); assert.equal(readFileSync(source, 'utf8'), 'successor-owned');
});

test('host encoder exposes local cleanup separately from the unchanged portable receipt', async t => {
  const f = fixture(t), source = join(f.directory, 'source'), destination = join(f.directory, 'output');
  const writer = createSpool(source); writer.finish();
  const { receipt, ownedFile } = await encodeOwnedBackupFile(source, destination, { sourceOwnedFile: writer.ownedFile });
  assert.deepEqual(receipt, await decodeBackupFile(destination)); assert.equal(receipt.hash, hash(readFileSync(destination)));
  assert.equal(Object.hasOwn(receipt, 'ownedFile'), false); ownedFile.assertCurrent(); replace(destination); ownedFile.remove();
  assert.equal(readFileSync(destination, 'utf8'), 'successor-owned'); writer.ownedFile.remove(); assert.equal(existsSync(source), false);
});

test('Store export finally cannot delete a replaced spool, including one replaced before async open completes', async t => {
  const f = fixture(t), { store, project } = seedStore(f), destination = join(f.directory, 'output');
  const before = store.getRestoration(project.id).fingerprint, pending = store.exportProjectBackupFile(project.id, destination, f.options);
  const paths = readdirSync(f.directory).filter(name => name.startsWith('novel-backup-') && name.endsWith('.blocks')); assert.equal(paths.length, 1);
  const spool = join(f.directory, paths[0]); replace(spool);
  await assert.rejects(pending, code('BACKUP_IO_ERROR')); assert.equal(readFileSync(spool, 'utf8'), 'successor-owned');
  assert.equal(existsSync(destination), false); assert.equal(store.getRestoration(project.id).fingerprint, before);
});

test('Store export preserves replaced destination on cancellation and on attempted successful publication', async t => {
  const f = fixture(t), { store, project } = seedStore(f, true);
  for (const action of ['cancel', 'finish']) {
    const destination = join(f.directory, action), controller = new AbortController();
    const observed = await duringOutput(f.directory, destination,
      () => store.exportProjectBackupFile(project.id, destination, { ...f.options, signal: controller.signal }),
      () => { replace(destination); if (action === 'cancel') controller.abort(); });
    assert.equal(observed.failure?.code, action === 'cancel' ? 'BACKUP_CANCELLED' : 'BACKUP_IO_ERROR'); assert.equal(observed.result, undefined);
    assert.equal(readFileSync(destination, 'utf8'), 'successor-owned');
    assert.deepEqual(readdirSync(f.directory).filter(name => name.startsWith('novel-backup-')), []);
  }
});

test('Store restore point outer cleanup keeps a successor and leaves the committed restoration usable', async t => {
  const f = fixture(t); let armed = false, successor;
  const { store, project } = seedStore(f, false, { onRestoreStage(stage) {
    if (!armed || stage !== 'after-commit') return;
    const paths = readdirSync(f.directory).filter(name => name.startsWith('novel-backup-') && name.endsWith('.point.novelbackup')); assert.equal(paths.length, 1);
    successor = join(f.directory, paths[0]); replace(successor);
  } });
  const archive = join(f.directory, 'original.gz'); await store.exportProjectBackupFile(project.id, archive, f.options);
  store.updatePolicy(project.id, { ...project.policy, maxRevisions: 8 }); const before = store.getRestoration(project.id); armed = true;
  const result = await store.restoreProjectBackupFile(archive, { mode: 'replace', expectedProjectFingerprint: before.fingerprint }, f.options);
  armed = false; assert.ok(result.restorePointId); assert.equal(readFileSync(successor, 'utf8'), 'successor-owned');
  assert.equal(store.getRestoration(project.id).generation, before.generation + 1); assert.equal(store.getProject(project.id).policyHash, project.policyHash);
  await store.restoreProjectPointFile(project.id, result.restorePointId, { expectedProjectFingerprint: store.getRestoration(project.id).fingerprint }, f.options);
  assert.equal(store.getProject(project.id).policy.maxRevisions, 8);
});

test('cleanup authority binds the original descriptor and rejects unrelated read handles', t => {
  const f = fixture(t), path = join(f.directory, 'own'), unrelated = join(f.directory, 'other');
  const fd = openSync(path, 'wx', 0o600), owner = captureOwnedBackupFile(path, fd); writeFileSync(unrelated, 'other');
  const other = openSync(unrelated, 'r');
  try { owner.assertCurrent(fd); assert.throws(() => owner.assertCurrent(other), code('BACKUP_IO_ERROR')); }
  finally { closeSync(fd); closeSync(other); }
  owner.remove(); writeFileSync(path, 'new owner', { flag: 'wx' }); owner.remove();
  assert.equal(readFileSync(path, 'utf8'), 'new owner'); assert.equal(readFileSync(unrelated, 'utf8'), 'other');
});

test('worker proof includes the creation fd birth time and rejects malformed or old proof shapes', t => {
  const f = fixture(t), path = join(f.directory, 'proof'), fd = openSync(path, 'wx', 0o600);
  try {
    const owned = captureOwnedBackupFile(path, fd), proof = ownedBackupFileProof(owned), actual = filesystem.fstatSync(fd, { bigint: true });
    assert.equal(proof.birthtimeNs, actual.birthtimeNs.toString()); assert.ok(actual.birthtimeNs > 0n, 'This runtime/filesystem exposes creation time.');
    receiveOwnedBackupFile(proof).assertCurrent(fd);
    for (const value of [{ path, dev: proof.dev, ino: proof.ino }, { ...proof, birthtimeNs: 1 }, { ...proof, birthtimeNs: 'invalid' }, { ...proof, extra: true }])
      assert.throws(() => receiveOwnedBackupFile(value), code('BACKUP_IO_ERROR'));
  } finally { closeSync(fd); }
});

test('a copied worker cap preserves a later-created successor when the filesystem reuses dev and inode', async t => {
  const f = fixture(t), path = join(f.directory, 'reused'), fd = openSync(path, 'wx', 0o600);
  const worker = captureOwnedBackupFile(path, fd), proof = ownedBackupFileProof(worker), parent = receiveOwnedBackupFile(proof); closeSync(fd);
  worker.remove();
  // Create at a different name before rename so Windows filename tunneling does
  // not copy the deleted file creation time. Only dev/ino reuse is simulated.
  await delay(20); const next = join(f.directory, 'next'); writeFileSync(next, 'successor-owned', { flag: 'wx' }); renameSync(next, path);
  assert.notEqual(lstatSync(path, { bigint: true }).birthtimeNs.toString(), proof.birthtimeNs);
  const original = filesystem.lstatSync;
  filesystem.lstatSync = (value, options) => {
    const stat = original(value, options);
    if (value === path && options?.bigint) { stat.dev = BigInt(proof.dev); stat.ino = BigInt(proof.ino); }
    return stat;
  };
  syncBuiltinESMExports();
  try { assert.throws(() => parent.assertCurrent(), code('BACKUP_IO_ERROR')); parent.remove(); }
  finally { filesystem.lstatSync = original; syncBuiltinESMExports(); }
  assert.equal(readFileSync(path, 'utf8'), 'successor-owned');
});
