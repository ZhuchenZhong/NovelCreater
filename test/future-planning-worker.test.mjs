import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, prepare, save, accept } from './helpers/planning-fixtures.mjs';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { DomainError } from '../dist/core/domain.js';
import { deferred } from './helpers/pi-stream.mjs';

const options = { leaseMs: 10000, heartbeatMs: 100, providerTimeoutMs: 3000 };
function ready(t, protectedPlan = false) {
  const f = fixture(t), first = prepare(f);
  if (protectedPlan) { first.input.plan.nodes.find(n => n.id === 'scene-3').storyTime = 0; first.input.plan.links.push({ from: 'scene-3', to: 'scene-1', relation: 'causes' }); }
  save(f, first); if (protectedPlan) accept(f, '她听见了将来的信。');
  save(f, prepare(f, 'needs-replan'));
  f.source = f.store.getActivePlan(f.project.id);
  f.store.cancelJob(f.project.id, f.job.id); f.job = f.store.createJob(f.project.id, 1);
  return f;
}
function proposal(f, lease, context) {
  const request = context.planning.request, scopeId = context.retrieval.scopeId;
  assert.equal(context.retrieval.recipeVersion, 'canon-read-v7');
  assert.equal(context.planning.mode, 'future-amend-v1');
  assert.equal(context.creative.author !== undefined, true);
  for (const part of ['nodes', 'links']) { let cursor; do {
    const page = f.store.readCanon(lease, scopeId, { callId: `${part}:${cursor ?? 'start'}`, view: 'plan-edit', part, limit: 16, ...(cursor ? { cursor } : {}) }); cursor = page.nextCursor;
  } while (cursor); }
  const node = f.source.nodes.find(n => n.id === 'scene-3');
  return { status: 'applied', rationale: '机制夹具：将未来等待改为行动。',
    patch: { upsertNodes: [{ node: { ...node, intent: '收到回信后离开渡口。' }, expectedHash: hashNarrativeValue(node) }], removeNodes: [], addLinks: [], removeLinks: [] },
    observationRetractions: [], coverage: { action: 'keep', stopReason: 'coverage-ready', rationale: '局部调整后可以执行当前章。',
      phases: request.coverage.requirements.phaseKeys.map(phaseKey => ({ phaseKey, coverage: 'partial', sceneIds: [`scene-${context.chapter}`], reason: '安排当前阶段。' })),
      setups: request.coverage.requirements.setupKeys.map(setupKey => ({ setupKey, disposition: 'pending', sceneIds: [], reason: '等待正文。' })),
      observations: request.inheritedObservations, pending: [], review: { afterAcceptedCodePoints: 10000, minRemainingPlannedCodePoints: 1000, conditions: [] } } };
}
test('a persisted unresolved assessment automatically amends and binds accepted prose to the exact result plan', async t => {
  const f = ready(t); let calls = 0, draftRevision;
  const result = await new ChapterWorker(f.store, lease => new class extends FixtureProvider {
    async plan() { assert.fail('The saved unresolved assessment must go directly to amendment.'); }
    async futureReplan(context) { calls++; return proposal(f, lease, context); }
    async draft(context, signal) { draftRevision = context.narrative.planRevision; return super.draft(context, signal); }
  }()).run(f.project.id, f.job.id, options);
  assert.equal(result.status, 'completed', result.reason); assert.equal(calls, 1);
  const receipt = f.store.getPlanningCoverageView(f.project.id).latest;
  assert.equal(receipt.version, 2); assert.equal(receipt.amendment.status, 'applied'); assert.equal(receipt.resultPlanRevision, f.source.revision + 1);
  assert.equal(draftRevision, receipt.resultPlanRevision);
  const chapter = f.store.listAccepted(f.project.id)[0];
  assert.equal(f.store.getCandidateContext(f.project.id, chapter.candidateId).planRevision, draftRevision);
});
test('an unavailable response persists its reason, and restart cannot reset the two-attempt budget', async t => {
  const f = ready(t); let calls = 0;
  const provider = new class extends FixtureProvider {
    async plan() { assert.fail('Do not hide an unresolved assessment with another assessment.'); }
    async futureReplan(context, signal) { calls++; assert.equal(context.planning.request.attempt, calls); return super.futureReplan(context, signal); }
    async draft() { assert.fail('Unavailable amendment cannot write prose.'); }
  }();
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) f.store.resumeJob(f.project.id, f.job.id);
    const result = await new ChapterWorker(f.store, provider).run(f.project.id, f.job.id, options);
    assert.equal(result.reason, attempt <= 2 ? 'planning-amendment-unavailable' : 'planning-amendment-attempt-limit');
  }
  assert.equal(calls, 2); assert.equal(f.store.listPlanningAmendments(f.project.id).items.length, 2);
  assert.equal(f.store.getActivePlan(f.project.id).revision, f.source.revision); assert.equal(f.store.listAccepted(f.project.id).length, 0);
});
test('pausing an in-flight amendment rejects its late result and resumes at the next durable attempt', async t => {
  const f = ready(t), entered = deferred(), late = deferred(), stop = new AbortController();
  const running = new ChapterWorker(f.store, lease => new class extends FixtureProvider {
    async futureReplan(context) { const result = proposal(f, lease, context); entered.resolve(); await late.promise; return result; }
  }()).run(f.project.id, f.job.id, { ...options, signal: stop.signal });
  await entered.promise; stop.abort(); assert.equal((await running).status, 'paused'); late.resolve(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.store.listPlanningAmendments(f.project.id).items.length, 0); assert.equal(f.store.getActivePlan(f.project.id).revision, f.source.revision);
  f.store.resumeJob(f.project.id, f.job.id);
  const result = await new ChapterWorker(f.store, lease => new class extends FixtureProvider {
    async futureReplan(context) { assert.equal(context.planning.request.attempt, 2); return proposal(f, lease, context); }
  }()).run(f.project.id, f.job.id, options);
  assert.equal(result.status, 'completed', result.reason); assert.equal(f.store.listPlanningAmendments(f.project.id).items[0].attempt, 2);
});
test('a saved amendment is consumed after restart without another model amendment', async t => {
  const f = ready(t), entered = deferred(), late = deferred(), stop = new AbortController();
  const running = new ChapterWorker(f.store, lease => new class extends FixtureProvider {
    async futureReplan(context) { return proposal(f, lease, context); }
    async draft(context, signal) { entered.resolve(); await late.promise; return super.draft(context, signal); }
  }()).run(f.project.id, f.job.id, { ...options, signal: stop.signal });
  await entered.promise; const id = f.store.getPlanningCoverageView(f.project.id).latest.id; stop.abort(); assert.equal((await running).status, 'paused');
  late.resolve(); await new Promise(resolve => setImmediate(resolve)); f.store.resumeJob(f.project.id, f.job.id);
  const result = await new ChapterWorker(f.store, new class extends FixtureProvider {
    async futureReplan() { assert.fail('The durable applied receipt must be consumed.'); }
    async plan() { assert.fail('The same accepted prefix must not need another assessment.'); }
  }()).run(f.project.id, f.job.id, options);
  assert.equal(result.status, 'completed', result.reason); assert.equal(f.store.getPlanningCoverageView(f.project.id).latest.id, id);
});
test('changing a protected future prerequisite stops before prose and preserves the accepted prefix', async t => {
  const f = ready(t, true), before = f.store.listAccepted(f.project.id);
  const result = await new ChapterWorker(f.store, lease => new class extends FixtureProvider {
    async futureReplan(context) { return proposal(f, lease, context); }
    async draft() { assert.fail('Protected change cannot reach a draft.'); }
  }()).run(f.project.id, f.job.id, options);
  assert.equal(result.reason, 'planning-amendment-protected'); assert.deepEqual(f.store.listAccepted(f.project.id), before);
  assert.equal(f.store.getActivePlan(f.project.id).revision, f.source.revision); assert.equal(f.store.listPlanningAmendments(f.project.id).items.length, 0);
});
test('amendment respects provider capability and model budget failures without dispatching another assessment', async t => {
  for (const expected of ['future-replanner-unavailable', 'model-usage-unknown']) {
    const f = ready(t), provider = new FixtureProvider();
    provider.plan = () => assert.fail('The original assessment must remain pending.');
    provider.futureReplan = expected === 'future-replanner-unavailable' ? undefined : () => { throw new DomainError('MODEL_USAGE_UNKNOWN', 'No retry while accounting is unknown.'); };
    const result = await new ChapterWorker(f.store, provider).run(f.project.id, f.job.id, options);
    assert.equal(result.reason, expected); assert.equal(f.store.listPlanningAmendments(f.project.id).items.length, 0);
  }
});
test('a fresh needs assessment enters amendment in the same run before drafting', async t => {
  const f = fixture(t), first = prepare(f); first.input.decision.review.minRemainingPlannedCodePoints = 20000;
  save(f, first); accept(f, '第一封信留下了疑问。'); f.source = f.store.getActivePlan(f.project.id);
  f.store.cancelJob(f.project.id, f.job.id); f.job = f.store.createJob(f.project.id, 1); const order = [];
  const result = await new ChapterWorker(f.store, lease => new class extends FixtureProvider {
    async plan(context) {
      order.push('assess'); const request = context.planning.coverage;
      return { nodes: [], links: [], coverage: { action: 'needs-replan', stopReason: 'needs-replan', rationale: '第二章需要调整。', phases: [], setups: [], observations: [],
        pending: [...new Set([...request.requirements.phaseKeys, ...request.requirements.setupKeys])].map(key => ({ key, reason: '调整后再起稿。', reviewWhen: '未来安排修订后。' })),
        review: { afterAcceptedCodePoints: 10000, minRemainingPlannedCodePoints: 1000, conditions: [] } } };
    }
    async futureReplan(context) { order.push('amend'); return proposal(f, lease, context); }
    async draft(context, signal) { order.push('draft'); return super.draft(context, signal); }
  }()).run(f.project.id, f.job.id, options);
  assert.equal(result.status, 'completed', result.reason); assert.deepEqual(order, ['assess', 'amend', 'draft']);
});
test('amendment does not substitute for current-scene unbound identity preparation', async t => {
  const f = ready(t); let preparation = 0, writtenPlan;
  const result = await new ChapterWorker(f.store, lease => new class extends FixtureProvider {
    async futureReplan(context) {
      const result = proposal(f, lease, context), old = f.source.nodes.find(n => n.id === 'scene-1');
      result.patch.upsertNodes.push({ expectedHash: null, node: { ...old, id: 'current-added', order: 1,
        actors: [{ id: 'visitor', desire: '等待', identity: { kind: 'unbound', reason: 'new' } }], viewpoint: 'visitor' } });
      return result;
    }
    async replan(context, signal) { preparation++; assert.equal(context.retrieval.recipeVersion, 'canon-read-v5'); return super.replan(context, signal); }
    async draft(context, signal) { writtenPlan = context.narrative.planRevision; return super.draft(context, signal); }
  }()).run(f.project.id, f.job.id, options);
  assert.equal(result.status, 'completed', result.reason); assert.equal(preparation, 1);
  assert.equal(writtenPlan, f.store.listPlanningAmendments(f.project.id).items[0].resultPlanRevision + 1);
});
