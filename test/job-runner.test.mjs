import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { NovelStore } from '../dist/core/store.js';
import { JobRunner } from '../dist/app/job-runner.js';

const thisFile = fileURLToPath(import.meta.url);
const root = resolve(dirname(thisFile), '..');
const tempRoot = join(root, '.test-runs');
const budget = { maxRequests: 10, unknownUsagePolicy: 'stop' };
const profile = { id: 'fixture-connection', protocol: 'openai-responses', baseUrl: 'https://unused.invalid/v1', modelId: 'fixture' };

if (process.argv[2] === '--runner-child') {
  const input = JSON.parse(process.argv[3]);
  const store = new NovelStore(input.database, { now: () => input.now });
  try {
    if (input.action === 'takeover') {
      store.pauseJob(input.projectId, input.jobId, 'independent-process-pause');
      store.resumeJob(input.projectId, input.jobId);
    }
    const lease = store.claimJob(input.projectId, input.jobId);
    if (input.action === 'requeue') {
      store.pauseJob(input.projectId, input.jobId, 'independent-process-pause');
      store.resumeJob(input.projectId, input.jobId);
    }
    process.stdout.write(JSON.stringify({ lease, job: store.getJob(input.projectId, input.jobId) }));
  } finally { store.close(); }
} else registerTests();

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
async function setup(t) {
  await mkdir(tempRoot, { recursive: true });
  const directory = await mkdtemp(join(tempRoot, 'job-runner-'));
  const database = join(directory, 'novels.sqlite');
  let now = 100_000;
  const store = new NovelStore(database, { now: () => now });
  const project = store.createProject({ title: '调度故障测试', brief: '仅本地确定性并发与请求记账验证。', genres: ['科幻'] });
  const cleanups = [];
  t.after(async () => {
    try { for (const cleanup of cleanups) await cleanup(); }
    finally {
      store.close();
      const inside = relative(tempRoot, resolve(directory));
      assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
      await rm(directory, { recursive: true, force: true });
    }
  });
  return { store, project, cleanups, advance: amount => { now += amount; },
    independent(jobId, action = 'claim') {
      const result = spawnSync(process.execPath, [thisFile, '--runner-child', JSON.stringify({
        database, now, projectId: project.id, jobId, action,
      })], { cwd: root, windowsHide: true, encoding: 'utf8', timeout: 8_000 });
      assert.equal(result.status, 0, result.stderr);
      return JSON.parse(result.stdout);
    },
  };
}
async function inactive(runner, jobId) {
  for (let i = 0; i < 200; i++) {
    if (!runner.isActive(jobId)) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Runner did not finish bounded local work');
}

function registerTests() {
  test('recovery rechecks lease and budget atomically after another process claims the expired job', async t => {
    const f = await setup(t);
    const job = f.store.createJob(f.project.id, 1, { inceptionMode: 'legacy', connectionId: profile.id, budget });
    f.store.claimJob(f.project.id, job.id, 100);
    f.advance(101);
    let replacement;
    const runner = new JobRunner(f.store, {
      get() { replacement = f.independent(job.id); return {}; },
      async getResolved() { assert.fail('A rejected recovery must not resolve credentials'); },
    });
    f.cleanups.push(() => runner.close());
    assert.throws(() => runner.resume(f.project.id, job.id, { ...budget, maxRequests: 99 }), { code: 'JOB_BUSY' });
    assert.deepEqual(f.store.getJob(f.project.id, job.id), replacement.job);
    assert.deepEqual(f.store.getModelBudget(f.project.id, job.id), budget);
    assert.equal(runner.isActive(job.id), false);
    f.advance(30_001);
    const before = f.store.getJob(f.project.id, job.id);
    assert.throws(() => f.store.prepareJobResume(f.project.id, job.id, { ...budget, maxRequests: 0 }), { code: 'INVALID_MODEL_BUDGET' });
    assert.deepEqual(f.store.getJob(f.project.id, job.id), before);
    const ready = f.store.prepareJobResume(f.project.id, job.id, { ...budget, maxRequests: 99 });
    assert.equal(ready.status, 'queued');
    assert.equal(ready.leaseToken, null);
    assert.equal(ready.fence, before.fence + 1);
    assert.equal(f.store.getModelBudget(f.project.id, job.id).maxRequests, 99);
  });

  test('closing while credentials decrypt cannot pause a different process that already claimed the job', async t => {
    const f = await setup(t), entered = deferred(), resolution = deferred();
    const runner = new JobRunner(f.store, {
      get() { return {}; },
      async getResolved() { entered.resolve(); return resolution.promise; },
    });
    f.cleanups.push(() => runner.close());
    const job = runner.start(f.project.id, profile.id, 1, budget);
    await entered.promise;
    const replacement = f.independent(job.id);
    const closing = runner.close();
    resolution.resolve({ profile, apiKey: 'synthetic-unused-key' });
    await closing;
    assert.equal(runner.isActive(job.id), false);
    assert.deepEqual(f.store.getJob(f.project.id, job.id), replacement.job);
    assert.equal(f.store.getModelUsage(f.project.id, job.id).totalRequests, 0);
  });

  test('late preflight failure cannot pause a newer queued generation after another process resumes it', async t => {
    const f = await setup(t), entered = deferred(), resolution = deferred();
    const runner = new JobRunner(f.store, {
      get() { return {}; },
      async getResolved() { entered.resolve(); return resolution.promise; },
    });
    f.cleanups.push(() => runner.close());
    const job = runner.start(f.project.id, profile.id, 1, budget);
    await entered.promise;
    const replacement = f.independent(job.id, 'requeue');
    resolution.reject(new Error('Synthetic credential service failure'));
    await inactive(runner, job.id);
    assert.equal(replacement.job.status, 'queued');
    assert.ok(replacement.job.fence > job.fence);
    assert.deepEqual(f.store.getJob(f.project.id, job.id), replacement.job);
  });

  test('late accounting failure stays observable without pausing a replacement writer in another process', async t => {
    const f = await setup(t);
    let requests = 0;
    const server = createServer(async (request, response) => {
      for await (const _ of request) { /* consume deterministic local request */ }
      requests++;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ type: 'response.created', response: { id: 'fixture-response', status: 'in_progress', output: [] } })}\n\n`);
      response.end(`data: ${JSON.stringify({ type: 'response.completed', response: {
        id: 'fixture-response', status: 'completed', output: [], usage: { input_tokens: 1, output_tokens: 0, total_tokens: 1 },
      } })}\n\n`);
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const localProfile = { ...profile, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
    let replacement, settlements = 0;
    f.store.finishModelRequest = (_lease, _request, _outcome) => {
      settlements++;
      replacement = f.independent(_lease.jobId, 'takeover');
      throw new Error('Synthetic local accounting failure');
    };
    const runner = new JobRunner(f.store, { get() { return {}; }, async getResolved() {
      return { profile: localProfile, apiKey: 'synthetic-loopback-key', connection: { displayName: '本机故障夹具', revision: 1 } };
    } });
    f.cleanups.push(async () => {
      try { await assert.rejects(runner.close(), { code: 'SESSION_DRAIN_FAILED' }); }
      finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    });
    const job = runner.start(f.project.id, profile.id, 1, budget);
    await assert.rejects(runner.wait(job.id), { code: 'SESSION_DRAIN_FAILED' });
    assert.equal(runner.isActive(job.id), true);
    assert.equal(runner.connectionInUse(profile.id), true);
    assert.throws(() => runner.assertProjectIdle(f.project.id), { code: 'JOB_BUSY' });
    assert.throws(() => runner.resume(f.project.id, job.id), { code: 'JOB_BUSY' });
    for (const stop of [() => runner.wait(job.id), () => runner.stopProjectRuns(f.project.id), () => runner.close(), () => runner.close()]) {
      await assert.rejects(stop(), { code: 'SESSION_DRAIN_FAILED' });
      assert.deepEqual(f.store.getJob(f.project.id, job.id), replacement.job);
    }
    assert.equal(requests, 1);
    assert.equal(settlements, 1);
    assert.deepEqual(f.store.getJob(f.project.id, job.id), replacement.job);
    assert.equal(f.store.getModelUsage(f.project.id, job.id).pendingRequests, 1);
    assert.deepEqual(f.store.listAccepted(f.project.id), []);
  });

  test('wait includes final settlement and a completed writer with failed cleanup cannot be reused, restored or logged out', async t => {
    const f = await setup(t), entered = deferred(), settlement = deferred(); let drains = 0;
    const connectionId = `chatgpt-${randomUUID()}`;
    const runner = new JobRunner(f.store, { get() { assert.fail('Explicit subscription session only.'); } }, false, {
      get() { return {}; }, async createSession() { return {
        worker: { async run(projectId, jobId) {
          // Reuse the actual writing worker; the factory is only a deterministic
          // transport-lifecycle fault seam, not a replacement job state machine.
          const { ChapterWorker } = await import('../dist/agent/chapter-worker.js');
          const { FixtureProvider } = await import('../dist/agent/fixture-provider.js');
          return new ChapterWorker(f.store, new FixtureProvider()).run(projectId, jobId);
        } },
        async drain() { drains++; entered.resolve(); await settlement.promise; throw new Error('SENSITIVE cleanup details'); },
      }; },
    });
    const job = runner.start(f.project.id, connectionId, 1, budget);
    await entered.promise; assert.equal(f.store.getJob(f.project.id, job.id).status, 'completed');
    let waited = false; const waiting = runner.wait(job.id).finally(() => { waited = true; });
    void waiting.catch(() => {});
    await new Promise(resolve => setImmediate(resolve)); assert.equal(waited, false);
    assert.equal(runner.isActive(job.id), true);
    settlement.resolve();
    await assert.rejects(waiting, error => error.code === 'SESSION_DRAIN_FAILED' && !error.message.includes('SENSITIVE'));
    const completed = f.store.getJob(f.project.id, job.id);
    assert.throws(() => runner.start(f.project.id, connectionId, 1, budget), { code: 'JOB_BUSY' });
    assert.equal(f.store.listJobs(f.project.id).length, 1, 'A completed row cannot hide an unconfirmed session join and admit another writer.');
    for (const stop of [() => runner.wait(job.id), () => runner.pauseConnections([connectionId]), () => runner.stopProjectRuns(f.project.id), () => runner.close(), () => runner.close()]) {
      await assert.rejects(stop(), { code: 'SESSION_DRAIN_FAILED' });
      assert.deepEqual(f.store.getJob(f.project.id, job.id), completed);
    }
    assert.throws(() => runner.assertProjectIdle(f.project.id), { code: 'JOB_BUSY' });
    assert.equal(runner.connectionInUse(connectionId), true); assert.equal(drains, 1);
  });

  test('shutdown joins every writer even when one settlement fails immediately', async t => {
    const f = await setup(t), gate = deferred(), entered = deferred(); let started = 0, slowDone = false;
    const other = f.store.createProject({ title: '另一本', brief: '验证完整清理等待。', genres: ['悬疑'] });
    const failingId = `chatgpt-${randomUUID()}`, slowId = `chatgpt-${randomUUID()}`;
    const runner = new JobRunner(f.store, {}, false, {
      get() { return {}; }, async createSession(id) { return {
        worker: { async run() { if (++started === 2) entered.resolve(); } },
        async drain() { if (id === failingId) throw Error('synthetic'); await gate.promise; slowDone = true; },
      }; },
    });
    runner.start(f.project.id, failingId, 1, budget); runner.start(other.id, slowId, 1, budget);
    await entered.promise; let settled = false;
    const closing = runner.close().finally(() => { settled = true; }); void closing.catch(() => {});
    await new Promise(resolve => setImmediate(resolve)); assert.equal(settled, false); assert.equal(slowDone, false);
    gate.resolve(); await assert.rejects(closing, { code: 'SESSION_DRAIN_FAILED' }); assert.equal(slowDone, true);
  });
}
