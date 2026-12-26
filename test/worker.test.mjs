import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';

const root = resolve('.local/test-worker');
mkdirSync(root, { recursive: true });
function setup(t, options, policy) {
  const dir = mkdtempSync(`${root}/case-`);
  const store = new NovelStore(`${dir}/novel.sqlite`, options);
  const project = store.createProject({ title: '测试小说', brief: '离线控制流测试', genres: ['悬疑'], ...(policy ? { policy } : {}) });
  const job = store.createJob(project.id, 2, { planningMode: 'legacy' });
  const fixture = { store, project, job, dir };
  t.after(() => { fixture.store.close(); rmSync(dir, { recursive: true, force: true }); });
  return fixture;
}
function deferred() {
  let resolve, reject;
  const promise = new Promise((a, b) => { resolve = a; reject = b; });
  return { promise, resolve, reject };
}
function passing() {
  return {
    async draft(context) { return `第${context.chapter}章。雨落在屋檐上。`; },
    async review(_context, _candidate, kind) { return { status: 'pass', issues: [], summary: 'test', ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) }; },
    async revise() { throw Error('Unexpected revision'); },
  };
}
const fast = { leaseMs: 1_000, heartbeatMs: 5, providerTimeoutMs: 2_000 };

test('completed preparation steps renew a live claim when their cumulative work exceeds its lease', async t => {
  let now = 1000, claimedAt, providerCalls = 0, eventLoopServiced = false;
  const { store, project, job } = setup(t, { now: () => now });
  const progressed = [];
  const slowSteps = new Set(['getRunSnapshot', 'getJobCreation', 'getBookRepairWritingContext',
    'getBookWritingContext', 'getRunCreativeDesign', 'getRunPlan', 'beginCanonReadScope']);
  // Advance the real Store's clock after a completed worker-facing transaction.
  // No individual transaction expires the claim, but the old uninterrupted
  // preparation chain would expire before making its first provider call.
  const timed = new Proxy(store, { get(target, key) {
    const method = Reflect.get(target, key);
    if (typeof method !== 'function') return method;
    if (!slowSteps.has(key)) return method.bind(target);
    return (...args) => {
      const result = method.apply(target, args);
      now += 600; progressed.push(key);
      if (key === 'getRunSnapshot') setImmediate(() => { eventLoopServiced = true; });
      return result;
    };
  } });
  const result = await new ChapterWorker(timed, () => {
    claimedAt = now; const provider = passing();
    for (const name of ['draft', 'review']) {
      const original = provider[name];
      provider[name] = async (...args) => {
        providerCalls++;
        assert(now - claimedAt > fast.leaseMs, 'the preparation sequence exceeds one lease');
        assert(eventLoopServiced, 'completed preparation also services pending event-loop work');
        assert(store.getJob(project.id, job.id).leaseUntil > now, 'only a still-live claim reaches the provider');
        return original(...args);
      };
    }
    return provider;
  }).run(project.id, job.id, fast);
  assert.equal(result.status, 'completed');
  assert.equal(providerCalls, 6);
  assert.deepEqual(store.listAccepted(project.id).map(chapter => chapter.chapter), [1, 2]);
  assert([...slowSteps].every(name => progressed.includes(name)), 'snapshot and retrieval preparation both cross real Store boundaries');
});

test('a single preparation step that expires its claim cannot renew or reach a provider', async t => {
  for (const slowStep of ['getRunSnapshot', 'getBookWritingContext']) await t.test(slowStep, async st => {
    let now = 1000, lease, providerCalls = 0;
    const { store, project, job } = setup(st, { now: () => now });
    const timed = new Proxy(store, { get(target, key) {
      const method = Reflect.get(target, key);
      if (typeof method !== 'function') return method;
      if (key !== slowStep) return method.bind(target);
      return (...args) => { const result = method.apply(target, args); now += fast.leaseMs + 1; return result; };
    } });
    const result = await new ChapterWorker(timed, claimed => {
      lease = claimed;
      const unexpected = async () => { providerCalls++; throw Error('Expired preparation reached a provider'); };
      return { draft: unexpected, review: unexpected, revise: unexpected };
    }).run(project.id, job.id, fast);
    assert.equal(result.status, 'paused');
    assert.equal(result.reason, 'worker-lease-expired');
    assert.equal(result.fence, lease.fence + 1);
    assert.equal(result.candidateId, null);
    assert.equal(providerCalls, 0);
    assert.equal(store.listModelRequests(project.id, job.id).length, 0);
    assert.equal(store.listAccepted(project.id).length, 0);
    assert.throws(() => store.heartbeat(lease, fast.leaseMs), { code: 'LEASE_LOST' });
  });
});

test('expired same-owner cleanup pauses recoverably instead of returning an orphan running job', async t => {
  let now = 1000, lease;
  const { store, project, job } = setup(t, { now: () => now });
  const worker = new ChapterWorker(store, claimed => {
    lease = claimed; const provider = passing();
    provider.draft = async () => { now += 1001; return '已过期调用的正文不能采用。'; };
    return provider;
  });
  const result = await worker.run(project.id, job.id, fast);
  assert.equal(result.status, 'paused'); assert.equal(result.reason, 'worker-lease-expired');
  assert.equal(result.fence, lease.fence + 1); assert.equal(result.leaseToken, null); assert.equal(result.candidateId, null);
  assert.throws(() => store.heartbeat(lease, 1000), { code: 'LEASE_LOST' });
  assert.equal(store.listAccepted(project.id).length, 0);
});

test('expired-owner cleanup preserves replacement claims, restored state and archived projects', async t => {
  for (const mode of ['replacement', 'restore', 'archive']) await t.test(mode, async st => {
    let now = 1000, oldLease, preserved, before;
    const { store, project, job } = setup(st, { now: () => now });
    const archive = store.exportProjectBackup(project.id);
    const result = await new ChapterWorker(store, claimed => {
      oldLease = claimed;
      assert.deepEqual(store.pauseExpiredOwnedJob(claimed), store.getJob(project.id, job.id), 'a live owner is never paused by expired cleanup');
      const provider = passing(); provider.draft = async () => {
        now += 1001;
        if (mode === 'replacement') store.claimJob(project.id, job.id, 1000);
        else if (mode === 'restore') store.restoreProjectBackup(archive, { mode: 'replace', expectedProjectFingerprint: store.getRestoration(project.id).fingerprint });
        else store.setProjectArchived(project.id, true, store.getRestoration(project.id).fingerprint);
        preserved = store.getJob(project.id, job.id); before = JSON.parse(store.exportProjectBackup(project.id)).rows;
        return '旧执行者不得采用此正文。';
      }; return provider;
    }).run(project.id, job.id, fast);
    assert(preserved); assert.deepEqual(result, preserved);
    now += 1001;
    assert.deepEqual(store.pauseExpiredOwnedJob(oldLease), preserved, 'even an expired replacement must not be paused by the old token');
    assert.deepEqual(JSON.parse(store.exportProjectBackup(project.id)).rows, before);
  });
});

test('real SQLite worker revises and commits two ordered chapters with source-linked canon', async t => {
  const { store, project, job } = setup(t);
  const result = await new ChapterWorker(store, new FixtureProvider()).run(project.id, job.id, fast);
  assert.equal(result.status, 'completed');
  assert.equal(result.completedChapters, 2);
  const accepted = store.listAccepted(project.id);
  assert.deepEqual(accepted.map(c => c.chapter), [1, 2]);
  for (const chapter of accepted) {
    const candidate = store.getCandidate(project.id, chapter.candidateId);
    assert.equal(candidate.attempt, 1);
    assert.ok(candidate.parentId);
    assert.equal(chapter.text.includes('【待修复】'), false);
    assert.equal(store.getChecks(project.id, candidate.id).length, 2);
  }
  const canon = store.getCanon(project.id);
  assert.equal(canon.revision, 2);
  assert.equal(canon.entries[0].evidence[0].revisionId, accepted[1].candidateId);
});

test('unavailable check blocks without skipping; reopen resumes candidate and reuses saved pass', async t => {
  const fixture = setup(t);
  const { store, project, job, dir } = fixture;
  const counts = { continuity: 0, state: 0, draft: 0 };
  const provider = passing();
  const draft = provider.draft, review = provider.review;
  provider.draft = async (...args) => { counts.draft++; return draft(...args); };
  provider.review = async (...args) => {
    counts[args[2]]++;
    if (args[2] === 'state' && counts.state === 1) throw Error('FAKE_SECRET_MUST_NOT_PERSIST');
    return review(...args);
  };
  const blocked = await new ChapterWorker(store, provider).run(project.id, job.id, fast);
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.reason, 'required-check-unavailable');
  assert.equal(store.listAccepted(project.id).length, 0);
  const candidateId = blocked.candidateId;
  assert.ok(candidateId);
  // A separate connection observes committed work and can resume after the first closes.
  store.close();
  const reopened = new NovelStore(`${dir}/novel.sqlite`);
  fixture.store = reopened;
  reopened.resumeJob(project.id, job.id);
  const result = await new ChapterWorker(reopened, provider).run(project.id, job.id, fast);
  assert.equal(result.status, 'completed');
  assert.equal(reopened.listAccepted(project.id)[0].candidateId, candidateId);
  assert.deepEqual(counts, { continuity: 2, state: 3, draft: 2 });
  assert.equal(JSON.stringify(reopened.getEvents(project.id, job.id)).includes('FAKE_SECRET'), false);
});

test('new revision reruns every required check and critical issues override a pass label', async t => {
  const { store, project, job } = setup(t);
  const provider = passing();
  const seen = [];
  provider.review = async (_context, candidate, kind) => {
    seen.push([candidate.id, kind]);
    return {
      status: 'pass', summary: 'test',
      issues: kind === 'continuity' && candidate.attempt === 0 ? [{ code: 'CONTRADICTION', severity: 'critical', message: 'test', evidence: [{ revisionId: candidate.id, start: 0, end: 1, quote: '第' }] }] : [],
      ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}),
    };
  };
  provider.revise = async (_context, candidate) => `${candidate.text}她停下脚步。`;
  assert.equal((await new ChapterWorker(store, provider).run(project.id, job.id, fast)).status, 'completed');
  assert.equal(seen.length, 8);
  assert.equal(new Set(seen.map(([id]) => id)).size, 4);
});

test('revision budget stops the failed first chapter without writing a later one', async t => {
  const { store, project, job } = setup(t, undefined, { version: 'v1', requiredChecks: ['continuity', 'state'], blockingSeverities: ['critical'], maxRevisions: 1 });
  const provider = passing();
  let drafts = 0, revisions = 0;
  provider.draft = async () => { drafts++; return '仍然有矛盾的正文。'; };
  provider.review = async (_ctx, _candidate, kind) => ({ status: kind === 'continuity' ? 'fail' : 'pass', summary: 'test', issues: [], ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) });
  provider.revise = async (_ctx, candidate) => { revisions++; return `${candidate.text}没有解决。`; };
  const result = await new ChapterWorker(store, provider).run(project.id, job.id, fast);
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'revision-limit-reached');
  assert.equal(drafts, 1); assert.equal(revisions, 1);
  assert.equal(result.completedChapters, 0);
  assert.equal(store.getCandidate(project.id, result.candidateId).attempt, 1);
});

test('external pause rejects late draft even when provider ignores AbortSignal', async t => {
  const { store, project, job } = setup(t);
  const started = deferred(), late = deferred();
  const provider = passing();
  let receivedSignal;
  provider.draft = async (_context, signal) => { receivedSignal = signal; started.resolve(); return late.promise; };
  const running = new ChapterWorker(store, provider).run(project.id, job.id, fast);
  await started.promise;
  store.pauseJob(project.id, job.id, 'test-pause');
  assert.equal((await running).status, 'paused');
  assert.equal(receivedSignal.aborted, true);
  late.resolve('晚到的正文不能保存。');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.getJob(project.id, job.id).candidateId, null);
  assert.equal(store.listAccepted(project.id).length, 0);
});

test('cancel during revise retains original candidate and drops late rejected promise safely', async t => {
  const { store, project, job } = setup(t);
  const provider = new FixtureProvider();
  const started = deferred(), late = deferred();
  provider.revise = async () => { started.resolve(); return late.promise; };
  const running = new ChapterWorker(store, provider).run(project.id, job.id, fast);
  await started.promise;
  const originalId = store.getJob(project.id, job.id).candidateId;
  store.cancelJob(project.id, job.id);
  assert.equal((await running).status, 'cancelled');
  late.reject(Error('late-provider-rejection'));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(store.getJob(project.id, job.id).candidateId, originalId);
  assert.equal(store.getCandidate(project.id, originalId).attempt, 0);
  assert.equal(store.listAccepted(project.id).length, 0);
});

test('lease loss fences old worker without changing new owner', async t => {
  let now = 1_000;
  const { store, project, job } = setup(t, { now: () => now });
  const started = deferred(), late = deferred();
  const provider = passing();
  provider.draft = async () => { started.resolve(); return late.promise; };
  const running = new ChapterWorker(store, provider).run(project.id, job.id, fast);
  await started.promise;
  now += 1_001;
  const newLease = store.claimJob(project.id, job.id, 1_000);
  assert.equal((await running).status, 'running');
  late.resolve('旧持有者的正文。');
  await new Promise(resolve => setImmediate(resolve));
  const current = store.getJob(project.id, job.id);
  assert.equal(current.fence, newLease.fence);
  assert.equal(current.leaseToken, newLease.token);
  assert.equal(current.candidateId, null);
});

test('caller abort pauses its own job and an ignored provider cannot keep worker waiting', async t => {
  const { store, project, job } = setup(t);
  const started = deferred();
  const provider = passing();
  provider.draft = async () => { started.resolve(); return new Promise(() => {}); };
  const controller = new AbortController();
  const running = new ChapterWorker(store, provider).run(project.id, job.id, { ...fast, signal: controller.signal });
  await started.promise;
  controller.abort();
  assert.equal((await running).status, 'paused');
  assert.equal(store.getJob(project.id, job.id).candidateId, null);
});

test('review timeout becomes unavailable rather than accepted or silently rewritten', async t => {
  const { store, project, job } = setup(t);
  const provider = passing();
  provider.review = async () => new Promise(() => {});
  const result = await new ChapterWorker(store, provider).run(project.id, job.id, { ...fast, providerTimeoutMs: 15 });
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'required-check-unavailable');
  assert.deepEqual(store.getChecks(project.id, result.candidateId).map(r => r.status), ['unavailable', 'unavailable']);
  assert.equal(store.listAccepted(project.id).length, 0);
});

test('policy change does not silently reuse stale candidate or old pass reports', async t => {
  const { store, project, job } = setup(t);
  const first = await new ChapterWorker(store, new FixtureProvider(true)).run(project.id, job.id, fast);
  assert.equal(first.status, 'blocked');
  store.updatePolicy(project.id, { ...project.policy, version: 'new-policy' });
  store.resumeJob(project.id, job.id);
  const second = await new ChapterWorker(store, passing()).run(project.id, job.id, fast);
  assert.equal(second.status, 'blocked');
  assert.equal(second.reason, 'candidate-context-changed');
  assert.equal(second.candidateId, first.candidateId);
});

test('provider context contains only its project; mutations cannot edit authoritative candidate', async t => {
  const { store, project, job } = setup(t);
  store.createProject({ title: '其他项目的金丝雀', brief: 'SECRET_CANARY_OTHER_PROJECT', genres: ['奇幻'] });
  const provider = passing();
  provider.review = async (context, candidate, kind) => {
    assert.equal(JSON.stringify(context).includes('SECRET_CANARY_OTHER_PROJECT'), false);
    candidate.text = 'attempted mutation';
    context.project.title = 'attempted mutation';
    return { status: 'pass', summary: 'test', issues: [], ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) };
  };
  assert.equal((await new ChapterWorker(store, provider).run(project.id, job.id, fast)).status, 'completed');
  assert.equal(store.getProject(project.id).title, '测试小说');
  assert.equal(store.listAccepted(project.id).some(c => c.text === 'attempted mutation'), false);
});

test('pause during review stores neither late result nor a spurious unavailable report', async t => {
  const { store, project, job } = setup(t);
  const started = deferred(), late = deferred();
  const provider = passing();
  provider.review = async () => { started.resolve(); return late.promise; };
  const running = new ChapterWorker(store, provider).run(project.id, job.id, fast);
  await started.promise;
  const candidateId = store.getJob(project.id, job.id).candidateId;
  store.pauseJob(project.id, job.id);
  assert.equal((await running).status, 'paused');
  late.resolve({ status: 'pass', summary: 'late', issues: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(store.getChecks(project.id, candidateId), []);
  assert.equal(store.getCanon(project.id).revision, 0);
});

test('malformed state review blocks as unavailable and resumes same text without consuming revision budget', async t => {
  const { store, project, job } = setup(t);
  const provider = passing();
  const validReview = provider.review;
  let malformed = true, revisions = 0;
  provider.review = async (...args) => {
    if (malformed && args[2] === 'state') return { status: 'pass', issues: [], summary: 'No state delta supplied' };
    return validReview(...args);
  };
  provider.revise = async () => { revisions++; return 'Should never run'; };
  const blocked = await new ChapterWorker(store, provider).run(project.id, job.id, fast);
  assert.equal(blocked.reason, 'required-check-unavailable');
  assert.equal(revisions, 0);
  assert.equal(store.getCandidate(project.id, blocked.candidateId).attempt, 0);
  assert.equal(store.getChecks(project.id, blocked.candidateId).find(r => r.kind === 'state').summary, 'review-invalid-report');
  malformed = false;
  store.resumeJob(project.id, job.id);
  assert.equal((await new ChapterWorker(store, provider).run(project.id, job.id, fast)).status, 'completed');
  assert.equal(store.listAccepted(project.id)[0].candidateId, blocked.candidateId);
  assert.equal(revisions, 0);
});

test('pre-aborted duplicate invocation does not pause a job owned by another worker', async t => {
  const { store, project, job } = setup(t);
  const activeLease = store.claimJob(project.id, job.id, 1_000);
  const controller = new AbortController();
  controller.abort();
  const result = await new ChapterWorker(store, passing()).run(project.id, job.id, { ...fast, signal: controller.signal });
  assert.equal(result.status, 'running');
  assert.equal(result.leaseToken, activeLease.token);
  assert.equal(result.fence, activeLease.fence);
});

test('abort cleanup cannot pause a new owner which took over before the stop transaction', async t => {
  const { store, project, job } = setup(t);
  const provider = passing(), started = deferred();
  provider.draft = async () => { started.resolve(); return new Promise(() => {}); };
  const controller = new AbortController();
  const atomicPause = store.pauseOwnedJob.bind(store);
  let newLease;
  store.pauseOwnedJob = (oldLease, reason) => {
    // Represents another connection pausing, resuming and claiming between the old
    // provider response and the old worker's atomic pauseOwnedJob transaction.
    store.pauseJob(project.id, job.id);
    store.resumeJob(project.id, job.id);
    newLease = store.claimJob(project.id, job.id, 1_000);
    return atomicPause(oldLease, reason);
  };
  const running = new ChapterWorker(store, provider).run(project.id, job.id, { ...fast, signal: controller.signal });
  await started.promise;
  controller.abort();
  const result = await running;
  assert.equal(result.status, 'running');
  assert.equal(result.leaseToken, newLease.token);
  assert.equal(result.fence, newLease.fence);
  assert.equal(result.candidateId, null);
});

function source(candidate) {
  return [{ revisionId: candidate.id, start: 0, end: [...candidate.text].length, quote: candidate.text }];
}

function stateTargetCase(kind, candidate) {
  const evidence = source(candidate);
  return kind === 'identity'
    ? { upsert: [{ id: 'key-location', layer: 'fact', subject: '银钥匙', value: '不知所踪', evidence }], remove: [] }
    : { upsert: [], remove: [{ id: 'missing-key-location', reason: '错误引用的状态应被撤销', evidence }] };
}

function recordPass(store, lease, candidate, kind, proposedDelta) {
  return store.recordCheck(lease, {
    projectId: candidate.projectId, candidateId: candidate.id, kind, status: 'pass',
    textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision,
    policyHash: candidate.policyHash, summary: 'target validation fixture', issues: [],
    ...(kind === 'state' ? { proposedDelta } : {}),
  });
}

function seedAcceptedCanon(store, project, job) {
  const lease = store.claimJob(project.id, job.id, fast.leaseMs);
  const candidate = store.saveCandidate(lease, {
    text: '铜钥匙在铁匣中。', baseCanonRevision: 0, policyHash: project.policyHash,
  });
  recordPass(store, lease, candidate, 'continuity');
  recordPass(store, lease, candidate, 'state', {
    upsert: [{ id: 'key-location', layer: 'fact', subject: '铜钥匙', value: '在铁匣中', evidence: source(candidate) }], remove: [],
  });
  store.commitCandidate(lease, { candidateId: candidate.id, operationId: 'seed-canon' });
  return lease;
}

for (const problem of ['identity', 'unknown-removal']) {
  test(`new ${problem} state output becomes unavailable; resume only rechecks state without rewriting`, async t => {
    const fixture = setup(t);
    const { project, job, dir } = fixture;
    let { store } = fixture;
    seedAcceptedCanon(store, project, job);
    store.pauseJob(project.id, job.id);
    store.resumeJob(project.id, job.id);
    const baseline = store.getCanon(project.id);
    const counts = { draft: 0, continuity: 0, state: 0, revise: 0 };
    let invalid = true;
    const provider = {
      async draft() { counts.draft++; return '铜钥匙仍在铁匣，银钥匙不知所踪。'; },
      async review(_context, candidate, kind) {
        counts[kind]++;
        return { status: 'pass', issues: [], summary: 'fixture',
          ...(kind === 'state' ? { proposedDelta: { version: 3, state: invalid ? stateTargetCase(problem, candidate) : { upsert: [], remove: [] }, network: { operations: [] } } } : {}),
        };
      },
      async revise() { counts.revise++; throw Error('Invalid extraction must not rewrite the manuscript'); },
    };
    const blocked = await new ChapterWorker(store, provider).run(project.id, job.id, fast);
    assert.equal(blocked.status, 'blocked');
    assert.equal(blocked.reason, 'required-check-unavailable');
    assert.equal(blocked.completedChapters, 1);
    assert.equal(store.getCandidate(project.id, blocked.candidateId).attempt, 0);
    assert.deepEqual(store.getCanon(project.id), baseline);
    const stateReport = store.getChecks(project.id, blocked.candidateId).find(report => report.kind === 'state');
    assert.equal(stateReport.status, 'unavailable');
    assert.equal(stateReport.summary, 'review-invalid-state-targets');
    assert.deepEqual(counts, { draft: 1, continuity: 1, state: 1, revise: 0 });
    store.close();
    store = fixture.store = new NovelStore(`${dir}/novel.sqlite`);
    invalid = false;
    store.resumeJob(project.id, job.id);
    const result = await new ChapterWorker(store, provider).run(project.id, job.id, fast);
    assert.equal(result.status, 'completed');
    assert.equal(store.listAccepted(project.id)[1].candidateId, blocked.candidateId);
    assert.equal(store.getCandidate(project.id, blocked.candidateId).attempt, 0);
    assert.deepEqual(store.getCanon(project.id).entries, baseline.entries);
    assert.deepEqual(counts, { draft: 1, continuity: 1, state: 2, revise: 0 });
  });

  test(`resume invalidates a cached ${problem} pass instead of repeating the same failed commit`, async t => {
    const fixture = setup(t);
    const { project, job, dir } = fixture;
    let { store } = fixture;
    const lease = seedAcceptedCanon(store, project, job);
    const baseline = store.getCanon(project.id);
    const candidate = store.saveCandidate(lease, {
      text: '铜钥匙仍在铁匣，银钥匙不知所踪。', baseCanonRevision: baseline.revision,
      policyHash: project.policyHash,
    });
    recordPass(store, lease, candidate, 'continuity');
    recordPass(store, lease, candidate, 'state', stateTargetCase(problem, candidate));
    assert.throws(() => store.commitCandidate(lease, { candidateId: candidate.id, operationId: 'cached-pass' }), {
      code: problem === 'identity' ? 'CANON_IDENTITY_CONFLICT' : 'UNKNOWN_CANON_ENTRY',
    });
    store.blockJob(lease, 'worker-validation-failed');
    assert.equal(store.getChecks(project.id, candidate.id).find(report => report.kind === 'state').status, 'pass');
    store.close();
    store = fixture.store = new NovelStore(`${dir}/novel.sqlite`);
    const counts = { draft: 0, continuity: 0, state: 0, revise: 0 };
    const provider = {
      async draft() { counts.draft++; throw Error('Saved candidate must be reused'); },
      async review(_context, _candidate, kind) {
        counts[kind]++;
        return { status: 'pass', issues: [], summary: 'corrected extraction',
          ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}),
        };
      },
      async revise() { counts.revise++; throw Error('Invalid cached extraction must not rewrite'); },
    };
    store.resumeJob(project.id, job.id);
    const result = await new ChapterWorker(store, provider).run(project.id, job.id, fast);
    assert.equal(result.status, 'completed');
    assert.equal(store.listAccepted(project.id)[1].candidateId, candidate.id);
    assert.equal(store.getCandidate(project.id, candidate.id).attempt, 0);
    assert.deepEqual(store.getCanon(project.id).entries, baseline.entries);
    assert.deepEqual(counts, { draft: 0, continuity: 0, state: 1, revise: 0 });
    assert.equal(store.getEvents(project.id, job.id).filter(event => event.type === 'check.recorded'
      && event.data.candidateId === candidate.id && event.data.kind === 'state' && event.data.status === 'unavailable').length, 1);
  });
}
