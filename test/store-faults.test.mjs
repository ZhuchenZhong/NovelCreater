import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { NovelStore } from '../dist/core/store.js';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const childModule = join(projectRoot, 'test/helpers/store-process.mjs');
const temporaryRoot = join(projectRoot, '.test-runs');
const clockStart = 10_000;
const leaseDuration = 1_000;
const operationId = 'accept-fixture-chapter-one';

async function fixture(t, { candidate = true, claimed = true } = {}) {
  await mkdir(temporaryRoot, { recursive: true });
  const directory = await mkdtemp(join(temporaryRoot, 'store-fault-'));
  const databasePath = join(directory, 'novel.sqlite');
  const children = new Set();
  t.after(async () => {
    for (const handle of children) {
      if (handle.child.exitCode === null && handle.child.signalCode === null) handle.child.kill('SIGKILL');
      await handle.exited;
    }
    const inside = relative(temporaryRoot, resolve(directory));
    assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside), 'only remove the test-owned child directory');
    await rm(directory, { recursive: true, force: true });
  });
  const store = new NovelStore(databasePath, { now: () => clockStart });
  let project;
  let job;
  let lease;
  let draft;
  try {
    project = store.createProject({
      title: '持久提交故障夹具', brief: '只验证事务与恢复，不代表模型写作。', genres: ['悬疑'],
    });
    job = store.createJob(project.id, 1, { planningMode: 'legacy' });
    lease = claimed ? store.claimJob(project.id, job.id, leaseDuration) : undefined;
    if (candidate) {
      assert.ok(lease);
      draft = store.saveCandidate(lease, {
        text: '林舟把铜钥匙放进铁匣。门外响了三声，他没有开门。',
        baseCanonRevision: project.canonRevision,
        policyHash: project.policyHash,
      });
      for (const kind of ['continuity', 'state']) {
        store.recordCheck(lease, {
          projectId: project.id, candidateId: draft.id, kind, status: 'pass',
          textHash: draft.textHash, baseCanonRevision: draft.baseCanonRevision,
          policyHash: draft.policyHash, issues: [], summary: '确定性故障测试夹具',
          ...(kind === 'state' ? { proposedDelta: {
            upsert: [{
              id: 'fixture:key-location', layer: 'fact', subject: '铜钥匙', value: '在铁匣中',
              evidence: [{ revisionId: draft.id, start: 0, end: Array.from(draft.text).length, quote: draft.text }],
            }],
            remove: [],
          } } : {}),
        });
      }
    }
  } finally {
    store.close();
  }
  return {
    databasePath, children, projectId: project.id, jobId: job.id,
    candidateId: draft?.id, lease, now: clockStart,
  };
}

function startChild(context, mode, extra = {}) {
  const input = {
    projectId: context.projectId, jobId: context.jobId,
    candidateId: context.candidateId, lease: context.lease,
    now: context.now, leaseMs: leaseDuration, operationId, ...extra,
  };
  const child = fork(childModule, [mode, context.databasePath, JSON.stringify(input)], {
    cwd: projectRoot, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
  });
  let stderr = '';
  let remainder = '';
  let closed = false;
  const messages = [];
  const waiters = new Set();
  const errors = [];
  const handle = { child, exited: null, wait: null, go: () => child.send({ type: 'go' }) };
  child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data; });
  child.stdout.setEncoding('utf8').on('data', (data) => {
    remainder += data;
    let newline;
    while ((newline = remainder.indexOf('\n')) !== -1) {
      const line = remainder.slice(0, newline);
      remainder = remainder.slice(newline + 1);
      if (!line.trim()) continue;
      try {
        messages.push(JSON.parse(line));
      } catch {
        errors.push(`Unexpected child stdout: ${line}`);
      }
      for (const wake of [...waiters]) wake();
    }
  });
  handle.exited = new Promise((resolveExit) => {
    child.once('error', (error) => {
      errors.push(error.message);
      for (const wake of [...waiters]) wake();
    });
    // close follows exit and drains stdout, so a final result cannot lose a race with exit.
    child.once('close', (code, signal) => {
      closed = true;
      resolveExit({ code, signal });
      for (const wake of [...waiters]) wake();
    });
  });
  handle.wait = (type) => new Promise((resolveMessage, reject) => {
    const timeout = setTimeout(() => finish(new Error(`Timed out waiting for ${type}. ${stderr}`)), 8_000);
    const finish = (error, message) => {
      clearTimeout(timeout);
      waiters.delete(check);
      if (error) reject(error); else resolveMessage(message);
    };
    const check = () => {
      const index = messages.findIndex((message) => message.type === type);
      if (index !== -1) return finish(null, messages.splice(index, 1)[0]);
      if (errors.length) return finish(new Error(errors.join('\n')));
      if (closed) {
        finish(new Error(`Child exited before ${type}: ${child.exitCode}/${child.signalCode}. ${stderr}`));
      }
    };
    waiters.add(check);
    check();
  });
  context.children.add(handle);
  return handle;
}

async function runChild(context, mode, extra = {}) {
  const handle = startChild(context, mode, extra);
  await handle.wait('ready');
  handle.go();
  const result = await handle.wait('result');
  const exit = await handle.exited;
  assert.equal(exit.code, 0, 'non-killed child must exit normally');
  return result;
}

async function inspect(context, extra = {}) {
  const result = await runChild(context, 'inspect', extra);
  assert.equal(result.ok, true, JSON.stringify(result.error));
  assert.deepEqual(result.integrity, [{ integrity_check: 'ok' }]);
  return result.snapshot;
}

async function killAtCommitBarrier(context, stage) {
  const handle = startChild(context, 'commit', { barrier: stage });
  await handle.wait('ready');
  handle.go();
  const barrier = await handle.wait('barrier');
  assert.equal(barrier.stage, stage);
  assert.equal(handle.child.kill('SIGKILL'), true, 'parent must terminate the live barrier child');
  const exit = await handle.exited;
  assert.ok(exit.signal === 'SIGKILL' || exit.code !== 0,
    `child must have been killed, not cleanly closed: ${JSON.stringify(exit)}`);
}

test('two independent processes claiming the same job produce exactly one lease', async (t) => {
  const context = await fixture(t, { candidate: false, claimed: false });
  const first = startChild(context, 'claim');
  const second = startChild(context, 'claim');
  await Promise.all([first.wait('ready'), second.wait('ready')]);
  first.go();
  second.go();
  const results = await Promise.all([first.wait('result'), second.wait('result')]);
  await Promise.all([first.exited, second.exited]);
  assert.equal(results.filter((result) => result.ok).length, 1, JSON.stringify(results));
  const winner = results.find((result) => result.ok).lease;
  const persisted = await inspect(context);
  assert.equal(persisted.job.leaseToken, winner.token);
  assert.equal(persisted.job.fence, winner.fence);
  assert.equal(persisted.job.status, 'running');
  assert.equal(persisted.project.acceptedChapterCount, 0);
  assert.equal(persisted.canon.revision, 0);
});

test('expired worker cannot commit after another process takes over its job', async (t) => {
  const context = await fixture(t);
  const takeoverTime = clockStart + leaseDuration + 1;
  const takeover = await runChild(context, 'claim', { now: takeoverTime });
  assert.equal(takeover.ok, true, JSON.stringify(takeover.error));
  assert.ok(takeover.lease.fence > context.lease.fence);
  assert.notEqual(takeover.lease.token, context.lease.token);
  const before = await inspect(context, { now: takeoverTime });
  const staleCommit = await runChild(context, 'commit', { now: takeoverTime });
  assert.equal(staleCommit.ok, false, 'old worker must not accept its delayed result');
  const after = await inspect(context, { now: takeoverTime });
  assert.deepEqual(after, before, 'rejected stale worker must not change any persisted fixture state');
  const currentCommit = await runChild(context, 'commit', { now: takeoverTime, lease: takeover.lease });
  assert.equal(currentCommit.ok, true, JSON.stringify(currentCommit.error));
  const accepted = await inspect(context, { now: takeoverTime });
  assert.equal(accepted.accepted.length, 1, 'takeover may resume the valid saved candidate');
  assert.equal(accepted.job.completedChapters, 1);
});

test('killing a process before COMMIT rolls back every acceptance change and keeps the saved candidate', async (t) => {
  const context = await fixture(t);
  const before = await inspect(context);
  assert.equal(before.checks.length, 2);
  await killAtCommitBarrier(context, 'before-commit');
  const after = await inspect(context);
  assert.deepEqual(after, before, 'head, canon, progress, events and saved evidence remain at the prior commit');
  assert.equal(after.candidate.id, context.candidateId);
  assert.equal(after.accepted.length, 0);
});

test('killing after COMMIT preserves the full accepted state and an uncertain retry replays once', async (t) => {
  const context = await fixture(t);
  await killAtCommitBarrier(context, 'after-commit');
  const committed = await inspect(context);
  assert.equal(committed.accepted.length, 1);
  assert.equal(committed.accepted[0].candidateId, context.candidateId);
  assert.equal(committed.project.acceptedChapterCount, 1);
  assert.equal(committed.project.canonRevision, 1);
  assert.equal(committed.canon.revision, 1);
  assert.equal(committed.canon.entries.length, 1);
  assert.equal(committed.canon.entries[0].id, 'fixture:key-location');
  assert.equal(committed.canon.entries[0].value, '在铁匣中');
  assert.equal(committed.job.completedChapters, 1);
  assert.equal(committed.job.status, 'completed');
  const retry = await runChild(context, 'commit', { now: clockStart + leaseDuration + 1 });
  assert.equal(retry.ok, true, JSON.stringify(retry.error));
  assert.equal(retry.result.replayed, true, 'receipt is recoverable despite an expired/cleared lease');
  assert.equal(retry.result.chapter.candidateId, context.candidateId);
  assert.deepEqual(await inspect(context), committed, 'receipt replay creates no second chapter, canon, progress or event');
});

test('one read snapshot stays coherent when another process commits between its reads', async (t) => {
  const context = await fixture(t);
  const writer = new NovelStore(context.databasePath, { now: () => context.now });
  try {
    const before = writer.getRunSnapshot(context.projectId, context.jobId);
    const readRelease = join(dirname(context.databasePath), 'release-reader');
    const reader = startChild(context, 'snapshot', { readRelease });
    await reader.wait('ready');
    reader.go();
    assert.equal((await reader.wait('barrier')).stage, 'after-first-read');
    const result = writer.commitCandidate(context.lease, { candidateId: context.candidateId, operationId });
    assert.equal(result.replayed, false, 'WAL writer may commit while the reader holds its snapshot');
    await writeFile(readRelease, 'continue', { flag: 'wx' });
    const read = await reader.wait('result');
    assert.equal((await reader.exited).code, 0);
    assert.equal(read.ok, true, JSON.stringify(read.error));
    assert.deepEqual(read.snapshot, before, 'all reads remain at the first SELECT snapshot, with no mixed head');
    const after = await runChild(context, 'snapshot');
    assert.equal(after.ok, true, JSON.stringify(after.error));
    assert.equal(after.snapshot.project.canonRevision, 1);
    assert.equal(after.snapshot.canon.revision, 1);
    assert.equal(after.snapshot.accepted.length, 1);
    assert.equal(after.snapshot.job.completedChapters, 1);
    assert.equal(after.snapshot.job.status, 'completed');
  } finally { writer.close(); }
});
