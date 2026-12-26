import test from 'node:test';
import assert from 'node:assert/strict';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { createLiteraryCanonAccess } from '../dist/agent/canon-tools.js';
import { planningContext, mergePlanExpansion } from '../dist/agent/literary-planning.js';
import { call, calls, results, fixtureModel, scriptedStream, deferred } from './helpers/pi-stream.mjs';

function setup(t, count = 1) {
  const store = new NovelStore(':memory:');
  t.after(() => store.close());
  const project = store.createProject({ title: '滚动规划夹具', brief: '林青追查账本，长篇悬疑。', genres: ['悬疑', '现实'] });
  const job = store.createJob(project.id, count, { inceptionMode: 'legacy' });
  return { store, project, job };
}
const options = { leaseMs: 10000, heartbeatMs: 100, providerTimeoutMs: 3000 };
const signal = () => new AbortController().signal;
function step(operation, submit) {
  return [calls(call('read', 'read_context', {})), async transcript => {
    const payload = JSON.parse(results(transcript).at(-1).content[0].text);
    assert.equal(payload.operation, operation);
    return calls(call('submit', operation === 'plan' ? 'submit_plan' : operation === 'review' ? 'submit_review' : 'submit_text', await submit(payload)));
  }];
}

test('a job with inception excluded still requires autonomous planning; a draft-only provider cannot bypass it', async t => {
  const f = setup(t);
  assert.equal(f.job.planningMode, 'required');
  const result = await new ChapterWorker(f.store, { draft() { assert.fail('No plan means no draft'); } }).run(f.project.id, f.job.id, options);
  assert.equal(result.reason, 'planner-unavailable');
  assert.equal(f.store.listAccepted(f.project.id).length, 0);
});

test('real Pi tools plan, draft and review with persisted source context and exact candidate binding', async t => {
  const f = setup(t), fixture = new FixtureProvider();
  const stream = scriptedStream([
    ...step('plan', p => fixture.plan(p.context, signal())),
    ...step('draft', p => {
      assert.ok(p.context.narrative.contextId);
      assert.match(p.context.narrative.text, /fixture-scene-1/);
      assert.ok(f.store.getActivePlan(f.project.id));
      return { text: '林青把账本留在书房，独自走到码头。' };
    }),
    ...step('review', () => ({ status: 'pass', issues: [], summary: '夹具连续性检查' })),
    ...step('review', p => fixture.review(p.context, p.candidate, p.kind, signal())),
  ]);
  const provider = lease => new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn, memory: createLiteraryCanonAccess(f.store, lease) });
  const result = await new ChapterWorker(f.store, provider).run(f.project.id, f.job.id, options);
  stream.verify();
  assert.equal(result.status, 'completed');
  const accepted = f.store.listAccepted(f.project.id)[0];
  const context = f.store.getCandidateContext(f.project.id, accepted.candidateId);
  assert.equal(context.ready, true);
  assert.equal(context.chapter, 1);
  assert.equal(context.planRevision, 1);
  assert.equal(f.store.getActivePlan(f.project.id).nodes.filter(n => n.kind === 'chapter').length, 8);
});

test('nine chapters expand an eight-chapter horizon twice and keep prior nodes immutable', async t => {
  const f = setup(t, 9);
  const plans = [], preparations = [], contexts = [], limits = [];
  const read = f.store.getRunSnapshot.bind(f.store);
  f.store.getRunSnapshot = (...args) => { limits.push(args[2]); return read(...args); };
  class Rolling extends FixtureProvider {
    async plan(context, signal) { plans.push(structuredClone(context)); return super.plan(context, signal); }
    async replan(context, signal) { preparations.push(structuredClone(context)); return super.replan(context, signal); }
    async draft(context, signal) { contexts.push(context); return super.draft(context, signal); }
  }
  const result = await new ChapterWorker(f.store, new Rolling()).run(f.project.id, f.job.id, options);
  assert.equal(result.status, 'completed');
  assert.deepEqual(plans.map(p => p.planning.requiredChapters), [[1,2,3,4,5,6,7,8],[9,10,11,12,13,14,15,16]]);
  assert.ok(limits.every(value => value.acceptedLimit === 2));
  assert.equal(contexts.at(-1).previousChapters.length, 2);
  const plan = f.store.getActivePlan(f.project.id);
  assert.deepEqual(preparations.map(p => p.chapter), [2, 3, 4, 5, 6, 7, 8]);
  assert.ok(preparations.every(p => p.recovery.reason === 'scene-preparation-required' && p.retrieval.recipeVersion === 'canon-read-v5'));
  assert.equal(plan.revision, plans.length + preparations.length);
  assert.equal(plan.nodes.filter(n => n.kind === 'chapter').length, 16);
  assert.equal(plan.nodes.filter(n => n.id.endsWith(':fixture-chapter-1')).length, 1);
  const first = f.store.getAcceptedChapter(f.project.id, 1);
  assert.equal(f.store.getCandidateContext(f.project.id, first.candidateId).planRevision, 1);
});

test('resume reuses frozen planning and candidate without re-running successful drafting', async t => {
  const f = setup(t);
  let planningCalls = 0, draftCalls = 0;
  class Interrupt extends FixtureProvider {
    constructor() { super(true); }
    async plan(...args) { planningCalls++; return super.plan(...args); }
    async draft(...args) { draftCalls++; return super.draft(...args); }
  }
  const provider = new Interrupt(), worker = new ChapterWorker(f.store, provider);
  const blocked = await worker.run(f.project.id, f.job.id, options);
  assert.equal(blocked.status, 'blocked');
  const context = f.store.getCandidateContext(f.project.id, blocked.candidateId);
  f.store.resumeJob(f.project.id, f.job.id);
  assert.equal((await worker.run(f.project.id, f.job.id, options)).status, 'completed');
  assert.equal(planningCalls, 1); assert.equal(draftCalls, 1);
  const accepted = f.store.getAcceptedChapter(f.project.id, 1);
  assert.equal(f.store.getCandidateContext(f.project.id, accepted.candidateId).id, context.id);
});

test('a late planner ignoring cancellation cannot save a plan or manuscript', async t => {
  const f = setup(t), entered = deferred(), held = deferred(), controller = new AbortController();
  const fixture = new FixtureProvider();
  const worker = new ChapterWorker(f.store, {
    async plan(context) { entered.resolve(); await held.promise; return fixture.plan(context, signal()); },
    draft() { assert.fail('Cancelled plan cannot draft'); },
  });
  const running = worker.run(f.project.id, f.job.id, { ...options, signal: controller.signal });
  await entered.promise; controller.abort();
  assert.equal((await running).status, 'paused');
  held.resolve(); await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.store.getActivePlan(f.project.id), null);
  assert.equal(f.store.listAccepted(f.project.id).length, 0);
});

test('planning cannot overwrite an existing node or omit requested chapters', async t => {
  const f = setup(t), fixture = new FixtureProvider();
  const input = planningContext(f.project, f.store.getCanon(f.project.id), [], 1, null);
  const first = await fixture.plan(input, signal());
  const merged = mergePlanExpansion(input, first, null);
  assert.throws(() => mergePlanExpansion(input, { ...first, nodes: first.nodes.filter(n => n.id !== 'fixture-chapter-8') }, null));
  const plan = { id: 'plan', projectId: f.project.id, revision: 1, createdAgainstCanonRevision: 0, ...merged };
  const next = planningContext(f.project, f.store.getCanon(f.project.id), [], 9, plan);
  const expansion = await fixture.plan(next, signal());
  expansion.nodes.push(merged.nodes.find(node => node.kind === 'book'));
  assert.throws(() => mergePlanExpansion(next, expansion, plan), { code: 'INVALID_PLAN_EXPANSION' });
});

test('selected distant evidence reaches Pi review without loading old complete chapters', async t => {
  const f = setup(t, 4), observed = [];
  class Distant extends FixtureProvider {
    async review(context, candidate, kind, signal) {
      if (kind === 'state' && candidate.chapter > 1) return { status: 'pass', issues: [], summary: '无新增状态', proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } };
      return super.review(context, candidate, kind, signal);
    }
    async draft(context, signal) { observed.push(structuredClone(context)); return super.draft(context, signal); }
  }
  assert.equal((await new ChapterWorker(f.store, new Distant()).run(f.project.id, f.job.id, options)).status, 'completed');
  // This standalone observation has no live worker capability. Its accepted, sealed
  // draft scope cannot be reused as a new review operation.
  const { retrieval: _closedScope, ...context } = observed[3], old = f.store.getAcceptedChapter(f.project.id, 1);
  assert.ok(context.previousChapters.every(ch => ch.chapter !== 1));
  const evidence = context.narrative.evidence.find(span => span.revisionId === old.candidateId);
  assert.ok(evidence);
  // Review an immutable candidate saved against this context revision, not accepted chapter 4's advanced canon.
  const candidate = f.store.getCandidate(f.project.id, f.store.getAcceptedChapter(f.project.id, 4).candidateId);
  const stream = scriptedStream(step('review', () => ({ status: 'fail', issues: [{ code: 'DISTANT_EVIDENCE', severity: 'major', message: '夹具远章证据', evidence: [evidence] }], summary: '只验证出处' })));
  const report = await new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn }).review(context, candidate, 'continuity', signal());
  stream.verify(); assert.equal(report.status, 'fail');
});

test('host assigns IDs and sibling positions without exposing hidden historic node occupancy', async t => {
  const f = setup(t), fixture = new FixtureProvider();
  const input = planningContext(f.project, f.store.getCanon(f.project.id), [], 1, null);
  const first = mergePlanExpansion(input, await fixture.plan(input, signal()), null);
  const plan = { id: 'plan', projectId: f.project.id, revision: 1, createdAgainstCanonRevision: 0, ...first };
  plan.nodes.find(node => node.kind === 'chapter' && node.chapter === 1).order = 99;
  const input2 = planningContext(f.project, f.store.getCanon(f.project.id), [], 9, plan);
  assert.ok(!input2.planning.existingOutline.nodes.some(node => node.kind === 'chapter' && node.chapter === 1));
  const expansion = await fixture.plan(input2, signal());
  const preview = mergePlanExpansion(input2, expansion, null);
  const merged = mergePlanExpansion(input2, expansion, plan);
  assert.equal(merged.nodes.find(node => node.kind === 'chapter' && node.chapter === 9).order, 100);
  assert.equal(merged.nodes.find(node => node.kind === 'chapter' && node.chapter === 9).id, preview.nodes.find(node => node.kind === 'chapter' && node.chapter === 9).id);
  const ids = new Set(merged.nodes.map(node => node.id));
  assert.equal(ids.size, merged.nodes.length);
  expansion.links.push({ from: expansion.nodes.find(node => node.kind === 'scene').id,
    to: input2.planning.existingOutline.nodes.find(node => node.kind === 'scene').id, relation: 'enables' });
  assert.throws(() => mergePlanExpansion(input2, expansion, null), { code: 'INVALID_PLAN_EXPANSION' });
});
