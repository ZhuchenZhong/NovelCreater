import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, IncomingMessage, request as httpRequest } from 'node:http';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { BackupManager } from '../dist/app/backup-manager.js';
import { ManuscriptManager } from '../dist/app/manuscript-manager.js';
import { MaterialApplicationRunner } from '../dist/app/material-application-runner.js';
import { MaterialUpdateRunner } from '../dist/app/material-update-runner.js';
import { startWorkbench } from '../dist/app/server.js';
import { startLocalWorkbench } from '../dist/app/local-workbench.js';
import { acquireDataDirectoryLease } from '../dist/app/data-directory-lease.js';
import { SqliteChatGptAuthStorage } from '../dist/auth/chatgpt-storage.js';

const nextTurn = () => new Promise(done => setImmediate(done));
function fixture(t) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const directory = realpathSync.native(mkdtempSync(join(root, 'workbench-close-lifecycle-')));
  const webRoot = join(directory, 'web'); mkdirSync(webRoot); writeFileSync(join(webRoot, 'index.html'), '<!doctype html><title>Lifecycle fixture</title>');
  const dataDir = join(directory, 'data'); mkdirSync(dataDir);
  t.after(() => { const inside = relative(root, resolve(directory)); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(directory, { recursive: true, force: true }); });
  return { dataDir, webRoot };
}
function delayedBackupAndFailedManuscript() {
  const backupClose = BackupManager.prototype.close, manuscriptClose = ManuscriptManager.prototype.close;
  let release, start, backupFinished = false, manuscriptFailed = false;
  const gate = new Promise(done => { release = done; }), started = new Promise(done => { start = done; });
  BackupManager.prototype.close = async function () { start(); await gate; await backupClose.call(this); backupFinished = true; };
  ManuscriptManager.prototype.close = async function () { await manuscriptClose.call(this); manuscriptFailed = true; throw new Error('Fixture manuscript cleanup failure'); };
  return { started, release, get backupFinished() { return backupFinished; }, get manuscriptFailed() { return manuscriptFailed; },
    restore() { BackupManager.prototype.close = backupClose; ManuscriptManager.prototype.close = manuscriptClose; } };
}

test('workbench shutdown waits for backup drain after an earlier manager rejects', async () => {
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:'), fault = delayedBackupAndFailedManuscript();
  let closing;
  try {
    const app = await startWorkbench({ store, connections, port: 0 });
    let settled = false;
    const pending = app.close(); assert.equal(app.close(), pending);
    closing = pending.then(() => { settled = true; return null; }, error => { settled = true; return error; });
    await fault.started; await nextTurn(); await nextTurn();
    assert.equal(fault.manuscriptFailed, true); assert.equal(settled, false); assert.equal(fault.backupFinished, false);
    fault.release(); const error = await closing;
    assert.ok(error instanceof Error); assert.equal(fault.backupFinished, true);
  } finally { fault.release(); await closing; fault.restore(); store.close(); connections.close(); }
});

test('workbench shutdown joins the material workflow before its candidate runner and preserves failure while closing other managers', async () => {
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:');
  const workflowClose = MaterialApplicationRunner.prototype.close, candidateClose = MaterialUpdateRunner.prototype.close;
  const backupClose = BackupManager.prototype.close, manuscriptClose = ManuscriptManager.prototype.close;
  const workflowError = new Error('Fixture material workflow cleanup failure'), candidateError = new Error('Fixture candidate cleanup failure');
  const events = []; let release, entered, app, closing;
  const gate = new Promise(done => { release = done; }), started = new Promise(done => { entered = done; });
  MaterialApplicationRunner.prototype.close = async function () {
    events.push('workflow-started'); entered(); await gate; await workflowClose.call(this);
    events.push('workflow-rejected'); throw workflowError;
  };
  MaterialUpdateRunner.prototype.close = async function () {
    events.push('candidate-started'); await candidateClose.call(this); events.push('candidate-rejected'); throw candidateError;
  };
  BackupManager.prototype.close = async function () { await backupClose.call(this); events.push('backup-finished'); };
  ManuscriptManager.prototype.close = async function () { await manuscriptClose.call(this); events.push('manuscript-finished'); };
  try {
    app = await startWorkbench({ store, connections, port: 0 });
    let settled = false;
    const pending = app.close(); assert.equal(app.close(), pending);
    closing = pending.then(() => { settled = true; return null; }, error => { settled = true; return error; });
    await started; await nextTurn(); await nextTurn();
    assert.equal(settled, false, 'The server must await its material workflow drain');
    assert.ok(events.includes('backup-finished'), 'Independent manager cleanup must continue during the workflow drain');
    assert.equal(events.includes('candidate-started'), false, 'The candidate runner closes only after its workflow owner settles');
    release(); assert.equal(await closing, workflowError, 'A later candidate cleanup failure must not replace the workflow failure');
    assert.deepEqual(events.filter(event => event !== 'backup-finished'), [
      'workflow-started', 'workflow-rejected', 'candidate-started', 'candidate-rejected', 'manuscript-finished',
    ], 'Each material runner closes once in owner-first order, and later cleanup still completes');
  } finally {
    release(); if (closing) await closing; else await app?.close().catch(() => {});
    MaterialApplicationRunner.prototype.close = workflowClose; MaterialUpdateRunner.prototype.close = candidateClose;
    BackupManager.prototype.close = backupClose; ManuscriptManager.prototype.close = manuscriptClose;
    store.close(); connections.close();
  }
});

test('local composition retains its directory lease until every drain has settled, including failures', async t => {
  const options = fixture(t), fault = delayedBackupAndFailedManuscript();
  let app, closing;
  try {
    app = await startLocalWorkbench({ ...options, port: 0 });
    let settled = false;
    closing = app.close().then(() => { settled = true; return null; }, error => { settled = true; return error; });
    await fault.started; await nextTurn(); await nextTurn();
    assert.equal(fault.manuscriptFailed, true); assert.equal(settled, false);
    assert.throws(() => acquireDataDirectoryLease(app.dataDir), { code: 'DATA_DIRECTORY_IN_USE' });
    fault.release(); assert.equal((await closing)?.code, 'LOCAL_CLOSE_FAILED'); assert.equal(fault.backupFinished, true);
    const subsequent = acquireDataDirectoryLease(app.dataDir); subsequent.close();
  } finally { fault.release(); if (closing) await closing; else await app?.close().catch(() => {}); fault.restore(); }
});

test('listen failure surfaces failed cleanup instead of reporting only the occupied port', async t => {
  const options = fixture(t), listener = createServer((_request, response) => response.end());
  await new Promise((done, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', done); });
  const original = ManuscriptManager.prototype.close; let cleanupAttempted = false;
  ManuscriptManager.prototype.close = async function () { await original.call(this); cleanupAttempted = true; throw new Error('Fixture listen cleanup failure'); };
  try {
    const result = await startLocalWorkbench({ ...options, port: listener.address().port }).then(() => null, error => error);
    assert.ok(result instanceof Error); assert.equal(cleanupAttempted, true); assert.notEqual(result.code, 'EADDRINUSE');
    const subsequent = acquireDataDirectoryLease(options.dataDir); subsequent.close();
  } finally {
    ManuscriptManager.prototype.close = original;
    await new Promise((done, reject) => listener.close(error => error ? reject(error) : done()));
  }
});

test('a first account GET cannot finish its credential-state initialization after the directory lease is released', async t => {
  const options = fixture(t), original = SqliteChatGptAuthStorage.prototype.runExclusive;
  let release, start, wroteState = false, closing, request, app;
  const gate = new Promise(done => { release = done; }), started = new Promise(done => { start = done; });
  // Exercise the real OAuth service's initially empty state path, with no DPAPI,
  // account, credential, network provider or real model involved.
  SqliteChatGptAuthStorage.prototype.runExclusive = async function (operation) {
    return operation({ read: async () => undefined, write: async () => { start(); await gate; wroteState = true; } });
  };
  try {
    app = await startLocalWorkbench({ ...options, port: 0 });
    const { token } = await (await fetch(`${app.url}/api/session`)).json();
    request = fetch(`${app.url}/api/chatgpt/accounts`, { headers: { 'x-novel-session': token } }).then(response => response.text(), () => null);
    await started;
    let settled = false;
    closing = app.close().then(() => { settled = true; return null; }, error => { settled = true; return error; });
    // Give listener shutdown enough turns to expose a missing handler drain.
    for (let turn = 0; turn < 100; turn++) await nextTurn();
    assert.equal(settled, false); assert.equal(wroteState, false);
    assert.throws(() => acquireDataDirectoryLease(app.dataDir), { code: 'DATA_DIRECTORY_IN_USE' });
    release(); assert.equal(await closing, null); assert.equal(wroteState, true); await request;
    const subsequent = acquireDataDirectoryLease(app.dataDir); subsequent.close();
  } finally {
    release(); if (closing) await closing; else await app?.close().catch(() => {}); await request;
    SqliteChatGptAuthStorage.prototype.runExclusive = original;
  }
});

test('closing disconnects a partially received JSON POST before waiting for its handler', async () => {
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:');
  const original = IncomingMessage.prototype[Symbol.asyncIterator];
  let entered, request, closing, timer, app;
  const readingBody = new Promise(done => { entered = done; });
  IncomingMessage.prototype[Symbol.asyncIterator] = function () {
    if (this.method === 'POST' && this.url === '/api/projects') entered();
    return original.call(this);
  };
  try {
    app = await startWorkbench({ store, connections, port: 0 });
    const { token } = await (await fetch(`${app.url}/api/session`)).json();
    request = httpRequest(`${app.url}/api/projects`, { method: 'POST', headers: {
      'x-novel-session': token, 'content-type': 'application/json', 'content-length': '1024',
    } });
    request.on('error', () => {}); request.on('response', response => response.resume());
    request.write('{"title":"'); // Intentionally never send the rest or end the request.
    await readingBody;
    closing = app.close();
    await Promise.race([closing, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Shutdown waited for the incomplete request body')), 1500); })]);
    assert.deepEqual(store.listProjects(), []);
  } finally {
    clearTimeout(timer); request?.destroy(); if (closing) await closing.catch(() => {}); else await app?.close().catch(() => {});
    IncomingMessage.prototype[Symbol.asyncIterator] = original; store.close(); connections.close();
  }
});
