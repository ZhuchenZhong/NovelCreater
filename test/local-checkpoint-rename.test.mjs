import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { NovelStore } from '../dist/core/store.js';
import { acquireDataDirectoryLease } from '../dist/app/data-directory-lease.js';
import { inspectLocalData } from '../dist/app/local-data.js';
import { createMigrationCheckpoint } from '../dist/app/local-checkpoint.js';

const root = resolve('.test-runs'), windows = process.platform === 'win32';
function fixture(t) {
  fs.mkdirSync(root, { recursive: true }); const dataDir = fs.mkdtempSync(join(root, 'checkpoint-rename-'));
  const path = join(dataDir, 'novels.sqlite'), store = new NovelStore(path);
  store.createProject({ title: '检查点目录发布夹具', brief: '不使用凭据或模型。', genres: ['机制'] }); store.close();
  const db = new DatabaseSync(path);
  try { db.exec('DROP TABLE IF EXISTS network_changes; DROP TABLE temporal_bindings; DROP TABLE temporal_interpretations; PRAGMA user_version=10;'); }
  finally { db.close(); }
  const lease = acquireDataDirectoryLease(dataDir), resources = [];
  const f = { dataDir, root: join(dataDir, '.local-checkpoints'),
    resources,
    checkpoint: extra => createMigrationCheckpoint({ dataDir, inspection: inspectLocalData(dataDir), applicationVersion: '0.0.0-test', ...extra }),
    directories: () => fs.readdirSync(f.root).map(name => join(f.root, name)),
    noComplete() { for (const directory of f.directories()) assert.equal(fs.existsSync(join(directory, 'COMPLETE')), false); },
    writable() { const check = new DatabaseSync(path, { timeout: 0 }); try { check.exec('BEGIN IMMEDIATE; ROLLBACK;'); assert.equal(check.prepare('PRAGMA user_version').get().user_version, 10); } finally { check.close(); } },
    fenced() { const check = new DatabaseSync(path, { timeout: 0 }); try { assert.throws(() => check.exec('BEGIN IMMEDIATE'), error => (error.errcode & 0xff) === 5); } finally { check.close(); } },
  };
  t.after(async () => { for (const close of resources.reverse()) await close(); lease.close(); const inside = relative(root, dataDir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); fs.rmSync(dataDir, { recursive: true, force: true }); });
  return f;
}
const sharing = code => Object.assign(new Error('Synthetic rename failure'), { code });
async function withDirectoryRename(intercept, action) {
  const original = fs.renameSync;
  fs.renameSync = (source, destination) => String(source).endsWith('.partial') ? intercept(source, destination, original) : original(source, destination);
  syncBuiltinESMExports();
  try { return await action(); }
  finally { fs.renameSync = original; syncBuiltinESMExports(); }
}

test('Windows checkpoint directory sharing failure retries once while fences and final marker rules remain intact', { skip: !windows }, async t => {
  const f = fixture(t); let attempts = 0;
  const checkpoint = await withDirectoryRename((source, destination, original) => {
    attempts++; f.fenced(); f.noComplete();
    if (attempts === 1) throw sharing('EPERM');
    return original(source, destination);
  }, () => f.checkpoint());
  assert.equal(attempts, 2); assert.ok(fs.existsSync(join(checkpoint.directory, 'COMPLETE')));
  assert.equal(f.directories().length, 1); f.writable();
});

test('Windows persistent directory sharing failure is bounded and leaves no complete checkpoint', { skip: !windows }, async t => {
  const f = fixture(t); let attempts = 0;
  await withDirectoryRename(() => { attempts++; f.fenced(); throw sharing('EBUSY'); }, () => assert.rejects(f.checkpoint(), { code: 'CHECKPOINT_FAILED' }));
  assert.equal(attempts, 6); f.noComplete(); f.writable();
});

test('a destination appearing after a sharing failure is never overwritten or treated as a checkpoint', { skip: !windows }, async t => {
  const f = fixture(t); let attempts = 0, sentinel;
  await withDirectoryRename((_source, destination) => {
    attempts++; fs.mkdirSync(destination); sentinel = join(destination, 'keep.txt'); fs.writeFileSync(sentinel, 'owned by another actor'); throw sharing('EPERM');
  }, () => assert.rejects(f.checkpoint(), { code: 'CHECKPOINT_SOURCE_CHANGED' }));
  assert.equal(attempts, 1); assert.equal(fs.readFileSync(sentinel, 'utf8'), 'owned by another actor'); f.noComplete(); f.writable();
});

test('a replaced partial directory cannot be published by a delayed retry', { skip: !windows }, async t => {
  const f = fixture(t); let attempts = 0;
  await withDirectoryRename((source, _destination, original) => {
    attempts++; original(source, `${source}.original`); fs.mkdirSync(source); throw sharing('EPERM');
  }, () => assert.rejects(f.checkpoint(), { code: 'CHECKPOINT_SOURCE_CHANGED' }));
  assert.equal(attempts, 1); f.noComplete(); f.writable();
});

test('cancellation during a Windows sharing retry stops publication and releases database fences', { skip: !windows }, async t => {
  const f = fixture(t), controller = new AbortController(); let attempts = 0;
  await withDirectoryRename(() => { attempts++; queueMicrotask(() => controller.abort()); throw sharing('EPERM'); },
    () => assert.rejects(f.checkpoint({ signal: controller.signal }), { code: 'CHECKPOINT_CANCELLED' }));
  assert.equal(attempts, 1); f.noComplete(); f.writable();
});

test('unrelated rename errors are never retried', async t => {
  for (const code of ['EACCES', 'EXDEV']) await t.test(code, async t => {
    const f = fixture(t); let attempts = 0;
    await withDirectoryRename(() => { attempts++; throw sharing(code); }, () => assert.rejects(f.checkpoint(), { code: 'CHECKPOINT_FAILED' }));
    assert.equal(attempts, 1); f.noComplete(); f.writable();
  });
});

test('non-Windows directory sharing failures are not retried', async t => {
  const f = fixture(t), descriptor = Object.getOwnPropertyDescriptor(process, 'platform'); let attempts = 0;
  try {
    // Switch only after real checkpoint permission setup, at the failed rename.
    await withDirectoryRename(() => { attempts++; Object.defineProperty(process, 'platform', { ...descriptor, value: 'linux' }); throw sharing('EPERM'); },
      () => assert.rejects(f.checkpoint(), { code: 'CHECKPOINT_FAILED' }));
  } finally { Object.defineProperty(process, 'platform', descriptor); }
  assert.equal(attempts, 1); f.noComplete(); f.writable();
});

test('a real Windows child sharing handle causes rename denial and the checkpoint publishes after release', { skip: !windows }, async t => {
  const f = fixture(t); fs.mkdirSync(f.root);
  // This child intentionally omits FILE_SHARE_DELETE for one partial directory.
  // It proves sharing denial/recovery, not which process caused an earlier failure.
  const script = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class CheckpointSharingFixture {
 [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
 public static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
 [DllImport("kernel32.dll", SetLastError=true)] public static extern bool CloseHandle(IntPtr handle);
}
'@
$settings = [Console]::In.ReadToEnd() | ConvertFrom-Json
[Console]::Out.WriteLine('ready')
$deadline = [DateTime]::UtcNow.AddSeconds(10)
$handle = [IntPtr](-1)
try {
 while ([DateTime]::UtcNow -lt $deadline) {
  $partial = Get-ChildItem -LiteralPath $settings.root -Directory | Where-Object { $_.Name.EndsWith('.partial') } | Select-Object -First 1
  if ($partial) {
   $handle = [CheckpointSharingFixture]::CreateFileW($partial.FullName, 2147483648, 3, [IntPtr]::Zero, 3, 0x02000000, [IntPtr]::Zero)
   if ($handle -ne [IntPtr](-1)) { break }
  }
  Start-Sleep -Milliseconds 5
 }
 if ($handle -eq [IntPtr](-1)) { exit 2 }
 [Console]::Out.WriteLine('locked')
 while (-not (Test-Path -LiteralPath $settings.release)) {
  if ([DateTime]::UtcNow -gt $deadline) { exit 3 }
  Start-Sleep -Milliseconds 5
 }
} finally { if ($handle -ne [IntPtr](-1)) { [void][CheckpointSharingFixture]::CloseHandle($handle) } }
`;
  const child = spawn(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const messages = new Set(), waiters = new Set(); let output = '', errors = '', locked = false;
  child.stderr.on('data', data => { errors += data.toString(); });
  child.stdout.on('data', data => { output += data.toString(); for (const line of output.split(/\r?\n/u).slice(0, -1)) messages.add(line); locked = messages.has('locked'); for (const wake of waiters) wake(); });
  const exited = new Promise(resolveExit => child.once('exit', (code, signal) => resolveExit({ code, signal })));
  child.stdin.on('error', () => {});
  f.resources.push(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; });
  const release = join(f.dataDir, 'release-sharing-fixture');
  child.stdin.end(JSON.stringify({ root: f.root, release }).replace(/[\u0080-\uffff]/g, value => `\\u${value.charCodeAt(0).toString(16).padStart(4, '0')}`));
  await new Promise((fulfill, reject) => {
    const timeout = setTimeout(() => { waiters.delete(check); reject(Error('Sharing fixture readiness timeout')); }, 10000);
    const check = () => { if (messages.has('ready')) { clearTimeout(timeout); waiters.delete(check); fulfill(); } };
    waiters.add(check); check();
  });
  let attempts = 0; const denied = [];
  try {
    const checkpoint = await withDirectoryRename((source, destination, original) => {
      attempts++; assert.equal(locked, true, 'Child must hold its sharing handle before directory publication');
      try { return original(source, destination); }
      catch (error) { denied.push(error.code); fs.writeFileSync(release, 'release'); throw error; }
    }, () => f.checkpoint());
    assert.ok(attempts >= 2 && attempts <= 6); assert.ok(denied.length >= 1);
    assert.ok(denied.every(code => code === 'EPERM' || code === 'EBUSY'), JSON.stringify(denied));
    t.diagnostic(`Windows child sharing-handle denial: ${denied.join(',')}; publication attempts: ${attempts}`);
    assert.deepEqual(await exited, { code: 0, signal: null }); assert.equal(errors, '');
    assert.ok(fs.existsSync(join(checkpoint.directory, 'COMPLETE'))); f.writable();
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; }
});
