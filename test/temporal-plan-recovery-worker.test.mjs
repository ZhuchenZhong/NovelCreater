import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { CopilotLiteraryProvider } from '../dist/agent/copilot-literary-provider.js';
import { createLiteraryCanonAccess } from '../dist/agent/canon-tools.js';
import { mergeChapterReplan, temporalPlanningContext, revisionPlanningContext } from '../dist/agent/literary-planning.js';
import { calls, call, results, fixtureModel, scriptedStream } from './helpers/pi-stream.mjs';

const frame = { worldId: 'harbor', axisId: 'observations', coordinateSystem: '明确观察顺序的坐标，不自动换算日历。' };
const text = '林青在第三次查看至第四次查看之间一直保管铜钥匙。';
const target = a => ({ assertionId: a.assertionId, interpretationVersion: a.interpretationVersion, interpretationHash: a.interpretationHash });
const pass = proposedDelta => ({ status: 'pass', summary: '确定性机制夹具', issues: [], ...(proposedDelta ? { proposedDelta: { version: 3, state: proposedDelta, network: { operations: [] } } } : {}) });
function state(c) {
  const evidence = [{ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text }];
  return { version: 2, operations: [{ op: 'assert', key: 'keeper', activate: true, evidence,
    content: { entry: { id: 'keeper', layer: 'fact', subject: '铜钥匙', value: '林青保管铜钥匙。', evidence }, nature: 'state',
      time: { kind: 'ongoing', frame, from: 3, through: 4, expression: c.text, evidence } } }] };
}
function recovered(context, required = []) {
  assert.equal(context.revision, undefined);
  const result = structuredClone(context.replanning.current);
  const legacy = context.recovery.reason === 'temporal-frame-required';
  if (!legacy) assert.equal(context.recovery.reason, 'scene-preparation-required');
  const missing = legacy ? context.recovery.missingSceneIds : context.recovery.missingTimeSceneIds;
  for (const scene of result.scenes) {
    if (missing.includes(scene.id)) Object.assign(scene, { storyTime: 4, timeFrame: frame, requiredMemoryIds: [], requiredAssertions: required });
    if (!legacy) {
      const slots = new Set(context.recovery.identitySlots.find(item => item.sceneId === scene.id)?.actorIds ?? []);
      for (const actor of scene.actors) if (slots.has(actor.id)) actor.identity ??= { kind: 'unbound', reason: 'unresolved' };
    }
  }
  return result;
}
function fixture(t, file = false) {
  mkdirSync(resolve('.test-runs'), { recursive: true });
  const path = file ? join(mkdtempSync(resolve('.test-runs/temporal-recovery-')), 'novel.sqlite') : ':memory:';
  let store = new NovelStore(path); t.after(() => store.close());
  const project = store.createProject({ title: '补全时间规划', brief: '第二章回忆第四次查看。', genres: ['悬疑'] }), job = store.createJob(project.id, 2, { inceptionMode: 'legacy' });
  return { project, job, get store() { return store; }, reopen() { store.close(); store = new NovelStore(path); } };
}
const options = { leaseMs: 5000, heartbeatMs: 50, providerTimeoutMs: 3000 };
function provider(replan) {
  const p = new FixtureProvider();
  p.draft = async () => text;
  p.review = async (_ctx, c, kind) => pass(kind === 'state' ? c.chapter === 1 ? state(c) : { version: 2, operations: [] } : undefined);
  p.replan = replan;
  return p;
}

test('ordinary eight-chapter plan automatically repairs only its unwritten chapter and survives backup', async t => {
  const f = fixture(t); let repairs = 0, oldPlan, oldAccepted;
  const p = provider(async context => {
    repairs++; oldPlan = f.store.getActivePlan(f.project.id); oldAccepted = f.store.listAccepted(f.project.id)[0];
    return recovered(context);
  });
  const result = await new ChapterWorker(f.store, p).run(f.project.id, f.job.id, options);
  assert.equal(result.status, 'completed'); assert.equal(result.completedChapters, 2); assert.equal(repairs, 1);
  assert.equal(f.store.countTemporalPlanRecoveryAttempts(f.project.id, f.job.id, 2), 1);
  const next = f.store.getActivePlan(f.project.id), chapter2 = next.nodes.find(n => n.kind === 'chapter' && n.chapter === 2);
  for (const old of oldPlan.nodes) if (old.parentId !== chapter2.id) assert.deepEqual(next.nodes.find(n => n.id === old.id), old);
  assert.deepEqual(f.store.listAccepted(f.project.id)[0], oldAccepted);
  assert.equal(f.store.getCandidateContext(f.project.id, oldAccepted.candidateId).staleReason, null);
  const scope = f.store.listCanonReadScopes(f.project.id, f.job.id).find(x => x.operation === 'replan'); assert.equal(scope.sealed, true);
  const archive = f.store.exportProjectBackup(f.project.id); f.store.inspectProjectBackup(archive);
  const restored = new NovelStore(':memory:'); t.after(() => restored.close()); restored.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(restored.getActivePlan(f.project.id), next);
  assert.equal(restored.countTemporalPlanRecoveryAttempts(f.project.id, f.job.id, 2), 1);
});

test('two failed recovery admissions persist across resume, reopen and backup; a third model call never starts', async t => {
  const f = fixture(t, true); let repairs = 0;
  const p = provider(async () => { repairs++; throw new Error('Offline interrupted recovery'); });
  for (let attempt = 1; attempt <= 2; attempt++) {
    if (attempt > 1) { f.reopen(); f.store.prepareJobResume(f.project.id, f.job.id); }
    const result = await new ChapterWorker(f.store, p).run(f.project.id, f.job.id, options);
    assert.equal(result.status, 'blocked'); assert.equal(result.completedChapters, 1);
    assert.equal(f.store.countTemporalPlanRecoveryAttempts(f.project.id, f.job.id, 2), attempt);
  }
  const archive = f.store.exportProjectBackup(f.project.id), restored = new NovelStore(':memory:'); t.after(() => restored.close());
  restored.restoreProjectBackup(archive, { mode: 'import' });
  restored.configureRestoredJob(f.project.id, f.job.id, { expectedFence: restored.getJob(f.project.id, f.job.id).fence, connectionId: 'offline-fixture', mcpBindings: [] });
  restored.prepareJobResume(f.project.id, f.job.id);
  const result = await new ChapterWorker(restored, p).run(f.project.id, f.job.id, options);
  assert.equal(result.reason, 'temporal-plan-recovery-limit'); assert.equal(repairs, 2);
  assert.equal(restored.getActivePlan(f.project.id).revision, 1);
});

test('pause during recovery discards late plan output and keeps the formal chapter unchanged', async t => {
  const f = fixture(t);
  const result = await new ChapterWorker(f.store, provider(async context => {
    f.store.pauseJob(f.project.id, f.job.id); return recovered(context);
  })).run(f.project.id, f.job.id, options);
  assert.equal(result.status, 'paused'); assert.equal(result.completedChapters, 1);
  assert.equal(f.store.getActivePlan(f.project.id).revision, 1); assert.equal(f.store.listAccepted(f.project.id).length, 1);
});

test('missing-frame recovery can replace unavailable old memory dependencies without weakening revision inputs', async t => {
  const f = fixture(t);
  await new ChapterWorker(f.store, provider(async () => { throw new Error('Freeze after first acceptance'); })).run(f.project.id, f.job.id, options);
  const project = f.store.getProject(f.project.id), plan = structuredClone(f.store.getActivePlan(project.id));
  const chapter = plan.nodes.find(n => n.kind === 'chapter' && n.chapter === 2);
  plan.nodes.find(n => n.kind === 'scene' && n.parentId === chapter.id).requiredMemoryIds = ['retired-active-entry'];
  const canon = f.store.getCanon(project.id), accepted = f.store.listAccepted(project.id);
  const input = temporalPlanningContext(project, canon, accepted, 2, plan);
  assert.deepEqual(input.replanning.current.scenes[0].requiredMemoryIds, ['retired-active-entry']);
  assert.ok(!input.canon.entries.some(entry => entry.id === 'retired-active-entry'));
  const merged = mergeChapterReplan(input, recovered(input), plan);
  assert.deepEqual(merged.nodes.find(n => n.kind === 'scene' && n.parentId === chapter.id).requiredMemoryIds, []);
  assert.throws(() => revisionPlanningContext(project, canon, accepted, 2, plan, {}), e => e.code === 'REPLANNING_CONTEXT_OVER_BUDGET');
});

test('real Pi tool loop can read historical targets, repair the missing frame, then continue writing', async t => {
  const f = fixture(t), fixturePlanner = new FixtureProvider(); let repairContext, required;
  const payload = transcript => JSON.parse(results(transcript).find(r => r.toolName === 'read_context').content[0].text);
  const operation = submit => [calls(call('read', 'read_context', {})), transcript => submit(payload(transcript))];
  const stream = scriptedStream([
    ...operation(async p => calls(call('plan', 'submit_plan', await fixturePlanner.plan(p.context, new AbortController().signal)))),
    ...operation(() => calls(call('draft-one', 'submit_text', { text }))),
    ...operation(() => calls(call('continuity-one', 'submit_review', pass()))),
    ...operation(p => calls(call('state-one', 'submit_review', pass(state(p.candidate))))),
    ...operation(p => { assert.equal(p.operation, 'replan'); repairContext = p.context; return calls(call('history', 'search_canon', { view: 'history', entryIds: ['keeper'], point: { frame, at: 4 } })); }),
    transcript => { const page = JSON.parse(results(transcript).at(-1).content[0].text); required = target(page.history.items[0].interpretation); return calls(call('repair', 'submit_replan', recovered(repairContext, [required]))); },
    ...operation(p => { assert.equal(p.context.chapter, 2); assert.ok(p.context.narrative.text.includes(required.assertionId)); assert.deepEqual(p.context.previousChapters, []); return calls(call('draft-two', 'submit_text', { text })); }),
    ...operation(() => calls(call('continuity-two', 'submit_review', pass()))),
    ...operation(() => calls(call('state-two', 'submit_review', pass({ version: 2, operations: [] })))),
  ]);
  const worker = new ChapterWorker(f.store, lease => new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn, memory: createLiteraryCanonAccess(f.store, lease) }));
  const result = await worker.run(f.project.id, f.job.id, options); stream.verify(); assert.equal(result.status, 'completed');
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('native Copilot accepts recovery without invented revision and rejects changes to creative intent', async t => {
  const f = fixture(t), p = provider(async () => { throw new Error('Prepare frozen blocked fixture'); });
  await new ChapterWorker(f.store, p).run(f.project.id, f.job.id, options);
  const project = f.store.getProject(f.project.id), plan = f.store.getActivePlan(project.id);
  const context = temporalPlanningContext(project, f.store.getCanon(project.id), f.store.listAccepted(project.id), 2, plan), result = recovered(context);
  const bad = structuredClone(result); bad.scenes[0].intent = '擅自更换故事目标';
  assert.throws(() => mergeChapterReplan(context, bad, plan), e => e.code === 'INVALID_CHAPTER_REPLAN');
  let requests = 0; const failures = [];
  const cp = new CopilotLiteraryProvider({ modelId: 'gpt-4.1', accountId: 'offline', experimental: true, timeoutMs: 15000,
    authorization: { async useAccessToken(_id, fn, signal) { return fn('synthetic-token', signal); } },
    hooks: { async beforeRequest() { return `recovery-${requests}`; }, async afterRequest() {} },
    testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'fixture' }, fetch: async (_url, init) => {
      try {
        const body = JSON.parse(init.body); requests++; assert.ok(requests <= 2);
        if (requests === 2) assert.ok(body.messages.some(m => m.role === 'tool' && m.content.includes('temporal-frame-required')));
        return Response.json({ id: 'fixture', object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [{ index: 0, message: { role: 'assistant', content: null,
          tool_calls: [{ id: `call-${requests}`, type: 'function', function: { name: requests === 1 ? 'read_context' : 'submit_replan', arguments: JSON.stringify(requests === 1 ? {} : result) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      } catch (e) { failures.push(e); throw e; }
    } } });
  try { assert.deepEqual(await cp.replan(context, new AbortController().signal), result); } finally { await cp.drain(); }
  if (failures.length) throw failures[0]; assert.equal(requests, 2);
});
