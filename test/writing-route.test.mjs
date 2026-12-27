import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { NovelStore } from '../dist/core/store.js';
import { AuthorDesk } from '../dist/app/author-desk.js';
import { totalStageUsage } from '../dist/core/model-usage.js';
import { JobRunner } from '../dist/app/job-runner.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';

const id = () => 'chatgpt-' + randomUUID();
const budget = { maxRequests: 60, unknownUsagePolicy: 'stop' };
const known = { status: 'known', inputTokens: 13, outputTokens: 5, cachedInputTokens: 3, reasoningTokens: 2 };

function setup(t) {
  const store = new NovelStore(':memory:'), desk = new AuthorDesk();
  const { id: project } = store.createProject({ title: '渡口', brief: '摆渡人收到一封迟来的信。', genres: ['历史'] });
  const writing = id(), planningId = id(), reviewId = id(), options = { planningId, reviewId, pauseAfterDesign: true };
  const opened = [], drained = [], taken = [], overrides = {}, removed = new Set();
  const connections = {
    get(id) { if (removed.has(id)) throw new Error('removed'); },
    async createSession(id) {
      opened.push(id);
      if (id === overrides.unavailable) throw new Error('No login');
      return { async drain() { drained.push(id); if (overrides.badDrain === id) throw new Error('unsettled'); },
        worker: new ChapterWorker(store, lease => {
          const fixture = new FixtureProvider();
          for (const operation of ['design', 'plan', 'review', 'draft', 'revise']) {
            const original = fixture[operation].bind(fixture);
            fixture[operation] = async (...args) => {
              const request = store.beginModelRequest(lease, { connectionId: id, protocol: 'openai-responses', modelId: 'offline',
                billing: { source: 'chatgpt', mode: 'subscription', displayName: '测试', revision: 1, activity: { operation } } });
              taken.push({ id, operation, active: store.activeModel(project, lease.jobId) });
              store.finishModelRequest(lease, request.id, { status: 'succeeded', errorCode: null, usage: overrides.unknown === operation ? { status: 'unknown' } : known });
              return original(...args);
            };
          }
          return fixture;
        }) };
    },
  };
  const make = (db = desk) => new JobRunner(store, {}, false, connections, undefined, undefined, undefined, db);
  const runner = make();
  t.after(() => { desk.close(); store.close(); });
  return { runner, make, project, writing, options, opened, drained, taken, removed, overrides, store, desk };
}

test('stage choices survive checkpoints, each provider is opened lazily, and all requests share the original job ledger', async t => {
  const f = setup(t), { store, runner, project, writing, options, desk } = f;
  const job = runner.start(project, writing, 2, budget, true, options);
  for (const id of [writing, options.reviewId, options.planningId]) assert.ok(runner.connectionInUse(id));
  await runner.wait(job.id);
  const checkpoint = store.getJob(project, job.id);
  assert.equal(checkpoint.reason, 'design-checkpoint');
  assert.ok(store.getJobCreation(project, job.id).design);
  assert.equal(checkpoint.completedChapters, 0);
  assert.deepEqual(f.opened, [options.planningId]);
  assert.deepEqual(f.drained, f.opened);
  assert.ok(f.taken.every(r => r.operation === 'design'));
  assert.deepEqual(desk.writing(store, project), { ...options, connectionId: writing, targetChapters: 2, pauseAfterChapter: true, budget });
  const next = f.make();
  next.resume(project, job.id, undefined, true);
  await next.wait(job.id);
  assert.equal(store.getJob(project, job.id).reason, 'chapter-checkpoint');
  next.resume(project, job.id);
  await next.wait(job.id);
  assert.equal(store.getJob(project, job.id).status, 'completed');
  assert.deepEqual(f.drained.toSorted(), f.opened.toSorted());
  const byStage = store.getStageUsage(project, job.id);
  assert.deepEqual(Object.keys(byStage).sort(), ['creation', 'planning', 'review', 'writing']);
  for (const r of f.taken) assert.equal(r.id, r.operation === 'review' ? options.reviewId : ['draft', 'revise'].includes(r.operation) ? writing : options.planningId);
  for (const [stage, ops] of Object.entries({ creation: ['design'], planning: ['plan'], review: ['review'], writing: ['draft', 'revise'] })) {
    const count = f.taken.filter(r => ops.includes(r.operation)).length;
    assert.deepEqual(byStage[stage], { totalRequests: count, unknownRequests: 0, pendingRequests: 0, knownInputTokens: 13 * count, knownOutputTokens: 5 * count });
  }
  assert.equal(store.getModelUsage(project, job.id).totalRequests, f.taken.length);
  assert.deepEqual(totalStageUsage(byStage), store.getModelUsage(project, job.id));
  assert.equal(store.activeModel(project, job.id), null);
  assert.ok(f.taken.every(({ operation, active }) => active?.modelId === 'offline' && active.stage === ({
    plan: 'planning', design: 'creation', review: 'review', draft: 'writing', revise: 'writing',
  })[operation]));
  const events = store.getEvents(project, job.id);
  const failed = events.find(row => row.type === 'check.recorded' && row.data.status === 'fail');
  const first = store.getWritingEntry(project, job.id, failed.sequence);
  assert.equal(first.candidate.id, failed.data.candidateId);
  assert.equal(first.candidate.chapter, 1); assert.equal(first.current, false);
  assert.equal(first.report.id, failed.data.reportId);
  assert.equal(first.report.textHash, first.candidate.textHash);
  const committed = events.findLast(row => row.type === 'chapter.committed');
  const last = store.getWritingEntry(project, job.id, committed.sequence);
  assert.equal(last.candidate.chapter, 2); assert.equal(last.current, true); assert.equal(last.report, null);
  for (const args of [[project, id(), failed.sequence], [id(), job.id, failed.sequence], [project, job.id, events[0].sequence], [project, job.id, Infinity]])
    assert.throws(() => store.getWritingEntry(...args), { code: 'NOT_FOUND' });
  assert.ok(!store.exportProjectBackup(project).includes('"planningId"'));
});

test('a missing local route, deleted connection and unavailable subscription never cause fallback to the writing model', async t => {
  const f = setup(t), { store, runner, project, writing, options } = f;
  const job = runner.start(project, writing, 1, budget, false, options);
  await runner.wait(job.id);
  const fresh = new AuthorDesk();
  t.after(() => fresh.close());
  assert.throws(() => f.make(fresh).resume(project, job.id), { code: 'STAGES_UNAVAILABLE' });
  f.removed.add(options.reviewId);
  assert.throws(() => runner.resume(project, job.id), /removed/);
  assert.equal(store.getJob(project, job.id).status, 'paused');
  f.removed.clear(); f.overrides.unavailable = options.reviewId;
  runner.resume(project, job.id);
  await runner.wait(job.id);
  assert.equal(store.getJob(project, job.id).reason, 'connection-unavailable');
  assert.ok(!f.taken.some(r => r.operation === 'review'));
  assert.equal(store.getProject(project).acceptedChapterCount, 0);
});

test('the design budget is not reset on resume, and a stage cannot hide unknown usage', async t => {
  const f = setup(t), { store, runner, project, writing, options } = f;
  const job = runner.start(project, writing, 1, budget, false, options);
  await runner.wait(job.id);
  const count = f.taken.length;
  runner.resume(project, job.id, { ...budget, maxRequests: count });
  await runner.wait(job.id);
  assert.equal(store.getJob(project, job.id).reason, 'model-request-limit');
  assert.equal(f.taken.length, count);
  f.overrides.unknown = 'plan';
  runner.resume(project, job.id, budget);
  await runner.wait(job.id);
  assert.equal(store.getJob(project, job.id).reason, 'model-usage-unknown');
  assert.equal(store.getStageUsage(project, job.id).planning.unknownRequests, 1);
  assert.equal(f.taken.length, count + 1);
});

test('a failed drain keeps all route connections busy and logout stops the whole writer', async t => {
  const f = setup(t), { runner, project, writing, options } = f;
  f.overrides.badDrain = options.planningId;
  const job = runner.start(project, writing, 1, budget, false, options);
  await assert.rejects(runner.wait(job.id), { code: 'SESSION_DRAIN_FAILED' });
  await assert.rejects(runner.pauseConnections([options.reviewId]), { code: 'SESSION_DRAIN_FAILED' });
  for (const id of [writing, options.reviewId, options.planningId]) assert.ok(runner.connectionInUse(id));
});
