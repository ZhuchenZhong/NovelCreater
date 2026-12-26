import assert from 'node:assert/strict';
import test from 'node:test';
import { getCurrentTools } from '@earendil-works/pi-ai';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { CopilotLiteraryProvider } from '../dist/agent/copilot-literary-provider.js';
import { canonToolsFor } from '../dist/agent/canon-tools.js';
import { planningContext } from '../dist/agent/literary-planning.js';
import { hashPolicy, hashText } from '../dist/core/domain.js';
import { DEFAULT_POLICY } from '../dist/core/types.js';
import { CANON_READ_LIMITS } from '../dist/canon/types.js';
import { scopeHash } from '../dist/canon/persistence.js';
import { call, calls, results, fixtureModel, scriptedStream } from './helpers/pi-stream.mjs';

// Deterministic replies drive both installed agent runtimes and their real tool
// loops. There is no model inference, real account, or literary-quality score.
// The scope capability is a fixture; SQLite retrieval is tested separately.
const signal = () => new AbortController().signal;
const read = () => ({ name: 'read_context', args: {} });
const search = (args = { nodeIds: ['old-scene'], limit: 1 }) => ({ name: 'search_plan', args });
const submit = args => ({ name: 'submit_plan', args });
const last = view => view.results.at(-1);

function fixture(operation = 'plan') {
  const policy = structuredClone(DEFAULT_POLICY);
  const project = { id: 'plan-provider-project', title: '潮声', brief: '离线协议夹具；旧计划不是已发生的事实。', genres: ['悬疑'],
    canonRevision: 99, acceptedChapterCount: 99, policy, policyHash: hashPolicy(policy) };
  const plan = { id: 'long-plan', projectId: project.id, revision: 7, createdAgainstCanonRevision: 1, nodes: [
    { id: 'book', kind: 'book', parentId: null, order: 0, title: '潮声', intent: '追查渡口失踪案' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '回声', intent: '核实铜铃的去向' },
    { id: 'old-chapter', kind: 'chapter', parentId: 'volume', order: 0, chapter: 1, title: '借铃', intent: '留下远期问题', targetCharacters: 2000 },
    { id: 'old-scene', kind: 'scene', parentId: 'old-chapter', order: 0, title: '渡口铜铃', intent: '打算让借铃成为以后选择的原因',
      storyTime: 1, actors: [{ id: '阿弥', desire: '保住渡口' }], viewpoint: '阿弥', intendedChange: '建立尚待核实的联系', requiredMemoryIds: [] },
  ], links: [] };
  // Use the production window builder: the old scene and its chapter are omitted.
  const context = planningContext(project, { revision: 99, entries: [] }, [], 100, plan);
  assert.deepEqual(context.planning.existingOutline.nodes.map(node => node.id), ['book', 'volume']);
  const candidate = { id: 'candidate-current', projectId: project.id, jobId: 'plan-provider-job', chapter: 100,
    parentId: null, attempt: 0, text: '阿弥来到渡口。', textHash: hashText('阿弥来到渡口。'),
    baseCanonRevision: 99, policyHash: project.policyHash, createdAt: 1 };
  const scope = { id: 'plan-provider-scope', projectId: project.id, jobId: candidate.jobId, operation,
    checkKind: operation === 'review' ? 'continuity' : null, chapter: 100, canonRevision: 99,
    policyHash: project.policyHash, planRevision: plan.revision,
    candidateId: operation === 'review' ? candidate.id : null, candidateTextHash: operation === 'review' ? candidate.textHash : null,
    contextId: null, seed: [], providedSources: [], inputHash: hashText(JSON.stringify({ operation, context })),
    audience: { kind: 'author' }, revisionJobId: null, recipeVersion: operation === 'plan' ? 'canon-read-v3' : 'canon-read-v2', createdAt: 1, sealed: false,
    limits: { ...CANON_READ_LIMITS } };
  scope.basisHash = scopeHash(scope);
  context.retrieval = { scopeId: scope.id, basisHash: scope.basisHash, recipeVersion: scope.recipeVersion,
    planRevision: scope.planRevision, totalEntries: 0, seedEntries: 0, omittedEntries: 0, limits: { ...scope.limits } };
  const manifest = { scope, totalEntries: 0, entries: [], windows: [], reads: [], planNodes: [] };
  const executed = [], replies = [];
  const memory = {
    provided(id) { assert.equal(id, scope.id); return structuredClone(manifest); },
    async execute(id, callId, name, args, active) {
      assert.equal(id, scope.id); assert.equal(name, 'search_plan'); active.throwIfAborted();
      executed.push({ id, callId, name, args: structuredClone(args) });
      // Production search returns the complete ancestor path, not a guessed ID.
      manifest.planNodes = structuredClone(plan.nodes);
      const body = { readId: `plan-read-${executed.length}`, scopeId: scope.id, basisHash: scope.basisHash,
        entries: [], plan: { revision: plan.revision, nodes: structuredClone(plan.nodes) },
        skipped: [], incomplete: false, truncated: false, nextCursor: null };
      const text = JSON.stringify({ ...body, resultHash: hashText(JSON.stringify(body)) }); replies.push(text); return { text };
    },
  };
  const proposed = { nodes: context.planning.requiredChapters.flatMap((chapter, index) => [
    { id: `new-chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: index, chapter,
      title: `第${chapter}章的计划`, intent: '核实旧计划中尚未发生的意图', targetCharacters: 2000 },
    { id: `new-scene-${chapter}`, kind: 'scene', parentId: `new-chapter-${chapter}`, order: 0,
      title: '重访渡口', intent: '在新场景中另行查证', storyTime: chapter, actors: [{ id: '阿弥', desire: '找回铜铃' }],
      viewpoint: '阿弥', intendedChange: '取得可核实的新依据', requiredMemoryIds: [] },
  ]), links: [{ from: 'old-scene', to: 'new-scene-100', relation: 'setup-payoff' }] };
  return { context, candidate, plan, scope, manifest, memory, executed, replies, proposed };
}

function adapter(runtime, steps, options = {}) {
  const requests = [], failures = [];
  if (runtime === 'Pi') {
    const stream = scriptedStream(steps.map((step, index) => transcript => {
      const view = { results: results(transcript).map(item => item.content[0].text), tools: getCurrentTools(transcript.messages), transcript };
      requests.push(view); const answer = typeof step === 'function' ? step(view) : step;
      return calls(...(Array.isArray(answer) ? answer : [answer]).map((item, i) => call(`plan-${index}-${i}`, item.name, item.args)));
    }));
    return { provider: new PiLiteraryProvider({ model: fixtureModel, streamFn: stream.streamFn, ...options }),
      requests, drain: async () => {}, verify: () => stream.verify() };
  }
  const modelId = 'gpt-4.1';
  const provider = new CopilotLiteraryProvider({ modelId, accountId: 'plan-synthetic-account', experimental: true, timeoutMs: 15_000,
    authorization: { async useAccessToken(_id, operation, active) { active?.throwIfAborted(); return operation('synthetic-plan-token', active ?? signal()); } },
    hooks: { async beforeRequest() { return `request-${requests.length}`; }, async afterRequest() {} }, ...options,
    testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-fixture' },
      fetch: async (_url, init) => {
        const body = JSON.parse(init.body), index = requests.length;
        const view = { results: body.messages.filter(item => item.role === 'tool').map(item => item.content),
          tools: body.tools.map(item => item.function), transcript: body }; requests.push(view);
        try {
          assert.ok(index < steps.length, 'Unexpected extra native model request');
          const step = steps[index], answer = typeof step === 'function' ? step(view) : step;
          const tool_calls = (Array.isArray(answer) ? answer : [answer]).map((item, i) => ({ id: `plan-${index}-${i}`, type: 'function',
            function: { name: item.name, arguments: JSON.stringify(item.args) } }));
          return Response.json({ id: 'plan-fixture-completion', object: 'chat.completion', created: 1, model: modelId,
            choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls }, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
        } catch (error) { failures.push(error); throw error; }
      } },
  });
  return { provider, requests, drain: () => provider.drain(), verify() {
    if (failures.length) throw failures[0]; assert.equal(requests.length, steps.length);
  } };
}

for (const runtime of ['Pi', 'native Copilot']) {
  test(`${runtime}: only returned old scene plans can support an append, without changing the initial context`, async () => {
    const f = fixture(), original = structuredClone(f.context);
    const a = adapter(runtime, [
      view => { assert.deepEqual(view.tools.map(tool => tool.name).sort(), ['read_context', 'read_canon_source', 'search_canon', 'search_plan', 'submit_plan'].sort()); return read(); },
      view => { const input = JSON.parse(last(view)); assert.equal(input.context.planning.omittedPlanNodeCount, 2); return submit(f.proposed); },
      view => { assert.match(last(view), /INVALID_PLAN_EXPANSION/); return search(); },
      view => { assert.equal(last(view), f.replies[0]); assert.deepEqual(JSON.parse(last(view)).plan.nodes, f.plan.nodes); return submit(f.proposed); },
    ], { memory: f.memory });
    assert.deepEqual(await a.provider.plan(f.context, signal()), f.proposed); await a.drain(); a.verify();
    assert.deepEqual(f.context, original); assert.equal(f.executed.length, 1);
    assert.deepEqual(f.manifest.entries, []); assert.deepEqual(f.manifest.windows, [], 'Plan intent grants no prose evidence');
  });

  test(`${runtime}: context and plan search each require a later model request before submission`, async () => {
    const f = fixture();
    const a = adapter(runtime, [
      [read(), search()],
      () => { assert.equal(f.executed.length, 0); return [search(), submit(f.proposed)]; },
      view => { assert.equal(f.executed.length, 1); assert.match(last(view), /下一模型轮|later model request/); return submit(f.proposed); },
    ], { memory: f.memory });
    assert.deepEqual(await a.provider.plan(f.context, signal()), f.proposed); await a.drain(); a.verify();
  });

  test(`${runtime}: a plan read grants dependency sources, not old edits, old destinations, or canon evidence`, async () => {
    const f = fixture();
    const rewrite = structuredClone(f.proposed); rewrite.nodes.push({ ...f.plan.nodes.at(-1), intent: '私自改写旧场景' });
    const inbound = structuredClone(f.proposed); inbound.links = [{ from: 'new-scene-100', to: 'old-scene', relation: 'causes' }];
    const attach = structuredClone(f.proposed); attach.nodes.find(node => node.id === 'new-scene-100').parentId = 'old-chapter';
    const fakeCanon = structuredClone(f.proposed); fakeCanon.nodes.find(node => node.id === 'new-scene-100').requiredMemoryIds = ['old-scene'];
    const a = adapter(runtime, [read(), search(), submit(rewrite),
      view => { assert.match(last(view), /INVALID_PLAN_EXPANSION/); return submit(inbound); },
      view => { assert.match(last(view), /INVALID_PLAN_EXPANSION/); return submit(attach); },
      view => { assert.match(last(view), /INVALID_PLAN_EXPANSION/); return submit(fakeCanon); },
      view => { assert.match(last(view), /INVALID_PLAN_EXPANSION/); return submit(f.proposed); },
    ], { memory: f.memory });
    assert.deepEqual(await a.provider.plan(f.context, signal()), f.proposed); await a.drain(); a.verify();
  });

  for (const mode of ['skipped', 'budget']) test(`${runtime}: ${mode} plan results do not grant an unreturned scene ID`, async () => {
    const f = fixture();
    const reply = mode === 'budget' ? { text: JSON.stringify({ error: 'CANON_READ_BUDGET', coverage: 'incomplete' }), isError: true }
      : { text: JSON.stringify({ entries: [], plan: { revision: 7, nodes: [] }, skipped: [{ id: 'old-scene', reason: 'entry-too-large' }], incomplete: true, truncated: false, nextCursor: null }) };
    f.memory.execute = async () => reply;
    const noUnsupportedLink = { ...f.proposed, links: [] };
    const a = adapter(runtime, [read(), search(), view => { assert.equal(last(view), reply.text); return submit(f.proposed); },
      view => { assert.match(last(view), /INVALID_PLAN_EXPANSION/); return submit(noUnsupportedLink); },
    ], { memory: f.memory });
    assert.deepEqual(await a.provider.plan(f.context, signal()), noUnsupportedLink); await a.drain(); a.verify();
    assert.deepEqual(f.manifest.planNodes, []);
  });

  test(`${runtime}: model-supplied project, scope and plan authority is rejected before search`, async () => {
    const f = fixture();
    const a = adapter(runtime, [read(), search({ nodeIds: ['old-scene'], projectId: 'another-project', scopeId: 'another-scope', planRevision: 8 })], { memory: f.memory });
    await assert.rejects(a.provider.plan(f.context, signal()), error => ['INVALID_INPUT', 'PROTOCOL_ERROR'].includes(error.code));
    await a.drain(); a.verify(); assert.equal(f.executed.length, 0);
  });

  test(`${runtime}: review receives no plan search capability and cannot invoke it`, async () => {
    const f = fixture('review');
    const a = adapter(runtime, [view => { assert.equal(view.tools.some(tool => tool.name === 'search_plan'), false); return read(); }, search()], { memory: f.memory });
    await assert.rejects(a.provider.review(f.context, f.candidate, 'continuity', signal()), error => ['INVALID_INPUT', 'PROTOCOL_ERROR'].includes(error.code));
    await a.drain(); a.verify(); assert.equal(f.executed.length, 0);
  });

  for (const changed of ['basis', 'descriptor-version', 'planning-version']) test(`${runtime}: changed ${changed} fails before any model request`, async () => {
    const f = fixture();
    if (changed === 'basis') f.context.retrieval.basisHash = hashText('not-the-scope');
    else if (changed === 'descriptor-version') f.context.retrieval.planRevision++;
    else f.context.planning.planRevision++;
    const a = adapter(runtime, [], { memory: f.memory });
    await assert.rejects(a.provider.plan(f.context, signal()), error => ['INVALID_INPUT', 'INVALID_REQUEST'].includes(error.code));
    await a.drain(); a.verify();
  });

  test(`${runtime}: actual plan result text remains subject to the transcript budget`, async () => {
    const f = fixture(); f.memory.execute = async () => ({ text: '规划'.repeat(40_000) });
    const a = adapter(runtime, [read(), search()], { memory: f.memory, maxInputChars: 60_000 });
    await assert.rejects(a.provider.plan(f.context, signal()), error => ['INPUT_LIMIT', 'BUDGET_EXCEEDED'].includes(error.code));
    await a.drain(); a.verify();
  });
}

test('plan lookup is advertised only for append planning', () => {
  for (const operation of ['plan', 'replan', 'draft', 'review', 'revise']) {
    assert.equal(canonToolsFor(operation).some(tool => tool.name === 'search_plan'), operation === 'plan');
    assert.ok(canonToolsFor(operation).some(tool => tool.name === 'search_canon'));
    assert.ok(canonToolsFor(operation).some(tool => tool.name === 'read_canon_source'));
  }
});
