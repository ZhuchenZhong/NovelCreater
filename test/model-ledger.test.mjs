import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { NovelStore } from '../dist/core/store.js';

const thisFile = fileURLToPath(import.meta.url);
const projectRoot = resolve(dirname(thisFile), '..');
const tempRoot = join(projectRoot, '.test-runs');
const metadata = { connectionId: 'fixture-connection', modelId: 'fixture-model', protocol: 'openai-responses' };
const allowUnknown = maxRequests => ({ maxRequests, unknownUsagePolicy: 'allow-with-request-cap' });
const known = (inputTokens, outputTokens, cachedInputTokens = null, reasoningTokens = null) => ({
  status: 'succeeded', errorCode: null,
  usage: { status: 'known', inputTokens, outputTokens, cachedInputTokens, reasoningTokens },
});

if (process.argv[2] === '--ledger-race-child') {
  const input = JSON.parse(process.argv[3]);
  const store = new NovelStore(input.databasePath, { now: () => input.now });
  process.once('message', message => {
    if (message?.type !== 'go') throw Error('Expected parent release');
    let outcome;
    try { outcome = { ok: true, request: store.beginModelRequest(input.lease, metadata) }; }
    catch (error) { outcome = { ok: false, code: error.code }; }
    finally { store.close(); }
    process.send({ type: 'result', ...outcome }, () => process.disconnect());
  });
  process.send({ type: 'ready' });
} else {
  registerTests();
}

async function setup(t, budget) {
  await mkdir(tempRoot, { recursive: true });
  const directory = await mkdtemp(join(tempRoot, 'model-ledger-'));
  const databasePath = join(directory, 'novel.sqlite');
  let now = 100_000;
  const children = new Set();
  const fixture = { databasePath, now: () => now, advance: amount => { now += amount; }, children, store: undefined };
  fixture.store = new NovelStore(databasePath, { now: fixture.now });
  fixture.project = fixture.store.createProject({ title: '模型账本测试', brief: '仅离线持久化和计数，不调用模型。', genres: ['科幻'] });
  fixture.job = fixture.store.createJob(fixture.project.id, 2, { planningMode: 'legacy' });
  if (budget) fixture.store.setModelBudget(fixture.project.id, fixture.job.id, budget);
  fixture.lease = fixture.store.claimJob(fixture.project.id, fixture.job.id, 1_000);
  fixture.reopen = () => {
    fixture.store.close();
    fixture.store = new NovelStore(databasePath, { now: fixture.now });
    return fixture.store;
  };
  t.after(async () => {
    for (const child of children) {
      if (child.process.exitCode === null && child.process.signalCode === null) child.process.kill('SIGKILL');
      await child.exited;
    }
    fixture.store.close();
    const inside = relative(tempRoot, resolve(directory));
    assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside));
    await rm(directory, { recursive: true, force: true });
  });
  return fixture;
}

function raceChild(fixture) {
  const process = fork(thisFile, ['--ledger-race-child', JSON.stringify({
    databasePath: fixture.databasePath, now: fixture.now(), lease: fixture.lease,
  })], { cwd: projectRoot, execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true });
  let stderr = '', closed = false;
  const queue = [], listeners = new Set();
  const wake = () => { for (const listener of [...listeners]) listener(); };
  process.stderr.setEncoding('utf8').on('data', data => { stderr += data; });
  process.on('message', message => { queue.push(message); wake(); });
  process.on('error', error => { stderr += error.message; wake(); });
  const exited = new Promise(resolveExit => process.once('close', (code, signal) => {
    closed = true; resolveExit({ code, signal }); wake();
  }));
  const child = { process, exited, wait: type => new Promise((resolveMessage, reject) => {
    const timer = setTimeout(() => finish(Error(`Child timeout for ${type}: ${stderr}`)), 8_000);
    const finish = (error, message) => {
      clearTimeout(timer); listeners.delete(check);
      if (error) reject(error); else resolveMessage(message);
    };
    const check = () => {
      const index = queue.findIndex(message => message.type === type);
      if (index !== -1) finish(null, queue.splice(index, 1)[0]);
      else if (closed) finish(Error(`Child closed before ${type}: ${stderr}`));
    };
    listeners.add(check); check();
  }) };
  fixture.children.add(child);
  return child;
}

function registerTests() {
  test('schema 1 migration preserves an existing draft and initializes the default model budget', async t => {
    const fixture = await setup(t, allowUnknown(8));
    const { store, project, job, lease, databasePath } = fixture;
    const candidate = store.saveCandidate(lease, {
      text: '雨停以后，她在旧站台捡到一张没有日期的车票。',
      baseCanonRevision: project.canonRevision, policyHash: project.policyHash,
    });
    const before = store.getRunSnapshot(project.id, job.id);
    const events = store.getEvents(project.id, job.id);
    store.close();
    const oldDatabase = new DatabaseSync(databasePath);
    try {
      // Drop newer additions; the complete populated schema-1
      // tables remain intact, including the job/candidate foreign-key cycle.
      oldDatabase.exec('DROP TABLE material_image_deliveries; ALTER TABLE material_reads DROP COLUMN request_anchor; DROP TABLE job_connections; DROP TABLE model_requests; DROP TABLE model_budgets; PRAGMA user_version=1;');
    } finally { oldDatabase.close(); }
    const migrated = fixture.reopen();
    assert.deepEqual(migrated.getRunSnapshot(project.id, job.id), before);
    assert.deepEqual(migrated.getCandidate(project.id, candidate.id), candidate);
    assert.deepEqual(migrated.getEvents(project.id, job.id), events);
    assert.deepEqual(migrated.getModelBudget(project.id, job.id), { maxRequests: 1000, unknownUsagePolicy: 'stop' });
    assert.deepEqual(migrated.listModelRequests(project.id, job.id), []);
    const request = migrated.beginModelRequest(lease, metadata);
    assert.equal(request.candidateId, candidate.id);
    assert.equal(request.phase, 'check');
    assert.equal(request.chapter, candidate.chapter);
    const inspected = new DatabaseSync(databasePath);
    try {
      assert.equal(inspected.prepare('PRAGMA user_version').get().user_version, 50);
      assert.equal(inspected.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      assert.deepEqual(inspected.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { inspected.close(); }
  });

  test('pending and unknown requests survive reopen, block by default, and still consume the explicit request cap', async t => {
    const fixture = await setup(t);
    const { project, job, lease } = fixture;
    const request = fixture.store.beginModelRequest(lease, metadata);
    assert.equal(request.status, 'pending');
    assert.equal(request.outcome, null);
    const store = fixture.reopen();
    assert.deepEqual(store.listModelRequests(project.id, job.id), [request]);
    const pending = store.getModelUsage(project.id, job.id);
    assert.equal(pending.totalRequests, 1);
    assert.equal(pending.pendingRequests, 1);
    assert.throws(() => store.beginModelRequest(lease, metadata), { code: 'MODEL_USAGE_UNKNOWN' });
    store.finishModelRequest(lease, request.id, { status: 'failed', usage: { status: 'unknown' }, errorCode: 'NETWORK' });
    const uncertain = store.getModelUsage(project.id, job.id);
    assert.equal(uncertain.pendingRequests, 0);
    assert.equal(uncertain.unknownRequests, 1);
    assert.equal(uncertain.knownInputTokens, 0);
    assert.equal(uncertain.knownOutputTokens, 0);
    assert.throws(() => store.beginModelRequest(lease, metadata), { code: 'MODEL_USAGE_UNKNOWN' });
    store.pauseJob(project.id, job.id);
    store.setModelBudget(project.id, job.id, allowUnknown(2));
    store.resumeJob(project.id, job.id);
    const resumedLease = store.claimJob(project.id, job.id, 1_000);
    store.beginModelRequest(resumedLease, metadata);
    assert.throws(() => store.beginModelRequest(resumedLease, metadata), { code: 'MODEL_REQUEST_LIMIT' });
    assert.equal(store.getModelUsage(project.id, job.id).totalRequests, 2);
  });

  test('late settlement authenticates the original request owner and cannot alter a replacement worker or manuscript', async t => {
    const fixture = await setup(t, allowUnknown(4));
    const { store, project, job, lease } = fixture;
    const request = store.beginModelRequest(lease, metadata);
    store.pauseJob(project.id, job.id);
    store.resumeJob(project.id, job.id);
    const replacement = store.claimJob(project.id, job.id, 1_000);
    const before = store.getRunSnapshot(project.id, job.id);
    assert.throws(() => store.beginModelRequest(lease, metadata), { code: 'LEASE_LOST' });
    assert.throws(() => store.finishModelRequest(replacement, request.id, known(20, 5)), { code: 'MODEL_REQUEST_OWNER' });
    assert.equal(store.listModelRequests(project.id, job.id)[0].status, 'pending');
    fixture.advance(2_000); // Neither active ownership nor lease freshness is required to settle the old request.
    const completed = store.finishModelRequest(lease, request.id, known(20, 5));
    assert.equal(completed.status, 'settled');
    assert.deepEqual(store.getRunSnapshot(project.id, job.id), before);
    assert.deepEqual(store.getModelUsage(project.id, job.id), {
      totalRequests: 1, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 20, knownOutputTokens: 5,
    });
  });

  test('settlement replay is idempotent and conflicting outcomes cannot overwrite known usage', async t => {
    const fixture = await setup(t, allowUnknown(4));
    const { store, project, job, lease } = fixture;
    const request = store.beginModelRequest(lease, metadata);
    const outcome = known(80, 20, 30, 7);
    const settled = store.finishModelRequest(lease, request.id, outcome);
    fixture.advance(20);
    assert.deepEqual(store.finishModelRequest(lease, request.id, structuredClone(outcome)), settled);
    assert.throws(() => store.finishModelRequest(lease, request.id, known(81, 20, 30, 7)), { code: 'MODEL_REQUEST_CONFLICT' });
    assert.throws(() => store.finishModelRequest(lease, request.id, {
      status: 'cancelled', usage: { status: 'unknown' }, errorCode: 'CANCELLED',
    }), { code: 'MODEL_REQUEST_CONFLICT' });
    assert.deepEqual(store.getModelUsage(project.id, job.id), {
      totalRequests: 1, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 80, knownOutputTokens: 20,
    });
    assert.deepEqual(fixture.reopen().listModelRequests(project.id, job.id), [settled]);
  });

  test('token threshold is observed after one request and prevents the next without double counting cached or reasoning subsets', async t => {
    const { store, project, job, lease } = await setup(t, { ...allowUnknown(5), maxTotalTokens: 10 });
    const request = store.beginModelRequest(lease, metadata);
    store.finishModelRequest(lease, request.id, known(8, 7, 3, 2));
    const usage = store.getModelUsage(project.id, job.id);
    assert.equal(usage.knownInputTokens + usage.knownOutputTokens, 15, 'one admitted request may overshoot the soft token threshold');
    assert.throws(() => store.beginModelRequest(lease, metadata), { code: 'MODEL_TOKEN_LIMIT' });
    assert.equal(store.listModelRequests(project.id, job.id).length, 1, 'denied admission must not create a new request');
  });

  test('malformed usage cannot settle a request; genuine known zero remains distinct from unknown', async t => {
    const { store, project, job, lease } = await setup(t);
    const request = store.beginModelRequest(lease, metadata);
    const invalid = [
      known(-1, 2), known(1, 0.5), known(Number.NaN, 2), known(1, Number.POSITIVE_INFINITY),
      known(2, 2, 3), known(2, 2, null, 3),
    ];
    for (const outcome of invalid) {
      assert.throws(() => store.finishModelRequest(lease, request.id, outcome));
      assert.equal(store.listModelRequests(project.id, job.id)[0].status, 'pending');
    }
    store.finishModelRequest(lease, request.id, known(0, 0));
    assert.deepEqual(store.getModelUsage(project.id, job.id), {
      totalRequests: 1, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 0, knownOutputTokens: 0,
    });
    assert.doesNotThrow(() => store.beginModelRequest(lease, metadata));
  });

  test('request listing and summaries enforce project/job scope', async t => {
    const { store, project, job, lease } = await setup(t, allowUnknown(4));
    const request = store.beginModelRequest(lease, metadata);
    const otherProject = store.createProject({ title: '隔离项目', brief: '不能读取或结算另一本小说的请求', genres: ['悬疑'] });
    const otherJob = store.createJob(otherProject.id, 1, { planningMode: 'legacy' });
    const otherLease = store.claimJob(otherProject.id, otherJob.id);
    assert.throws(() => store.listModelRequests(otherProject.id, job.id));
    assert.throws(() => store.getModelUsage(project.id, otherJob.id));
    assert.throws(() => store.finishModelRequest(otherLease, request.id, known(9, 1)));
    assert.deepEqual(store.listModelRequests(otherProject.id, otherJob.id), []);
    assert.equal(store.getModelUsage(otherProject.id, otherJob.id).totalRequests, 0);
    assert.equal(store.listModelRequests(project.id, job.id)[0].status, 'pending');
  });

  test('JSON arrays cannot impersonate enum strings and bypass usage guards', async t => {
    const { store, project, job } = await setup(t);
    store.pauseJob(project.id, job.id);
    const originalBudget = store.getModelBudget(project.id, job.id);
    assert.throws(() => store.setModelBudget(project.id, job.id, {
      maxRequests: 5, unknownUsagePolicy: ['stop'],
    }), { code: 'INVALID_MODEL_BUDGET' });
    assert.deepEqual(store.getModelBudget(project.id, job.id), originalBudget);
    store.resumeJob(project.id, job.id);
    const lease = store.claimJob(project.id, job.id, 1_000);
    assert.throws(() => store.beginModelRequest(lease, {
      ...metadata, protocol: ['openai-responses'],
    }), { code: 'INVALID_MODEL_METADATA' });
    assert.equal(store.getModelUsage(project.id, job.id).totalRequests, 0);
    const request = store.beginModelRequest(lease, metadata);
    assert.throws(() => store.finishModelRequest(lease, request.id, {
      status: ['failed'], errorCode: 'NETWORK', usage: { status: 'unknown' },
    }), { code: 'INVALID_MODEL_OUTCOME' });
    assert.equal(store.listModelRequests(project.id, job.id)[0].status, 'pending');
    assert.throws(() => store.beginModelRequest(lease, metadata), { code: 'MODEL_USAGE_UNKNOWN' });
  });

  test('two real processes cannot both reserve the final request slot', async t => {
    const fixture = await setup(t, allowUnknown(1));
    const first = raceChild(fixture), second = raceChild(fixture);
    await Promise.all([first.wait('ready'), second.wait('ready')]);
    first.process.send({ type: 'go' }); second.process.send({ type: 'go' });
    const outcomes = await Promise.all([first.wait('result'), second.wait('result')]);
    const exits = await Promise.all([first.exited, second.exited]);
    assert.ok(exits.every(exit => exit.code === 0), JSON.stringify(exits));
    assert.equal(outcomes.filter(outcome => outcome.ok).length, 1, JSON.stringify(outcomes));
    assert.equal(outcomes.find(outcome => !outcome.ok).code, 'MODEL_REQUEST_LIMIT');
    const requests = fixture.store.listModelRequests(fixture.project.id, fixture.job.id);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].id, outcomes.find(outcome => outcome.ok).request.id);
    assert.equal(fixture.store.getModelUsage(fixture.project.id, fixture.job.id).pendingRequests, 1);
  });
}
