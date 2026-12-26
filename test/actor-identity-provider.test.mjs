import assert from 'node:assert/strict';
import test from 'node:test';
import { createAssistantMessageEventStream, getCurrentTools } from '@earendil-works/pi-ai';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { CopilotLiteraryProvider } from '../dist/agent/copilot-literary-provider.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { chapterPreparationContext, planningContext, mergeChapterReplan, mergePlanExpansion } from '../dist/agent/literary-planning.js';
import { DEFAULT_POLICY } from '../dist/core/types.js';
import { CANON_READ_LIMITS } from '../dist/canon/types.js';
import { hashPolicy, hashText } from '../dist/core/domain.js';
import { assistant, calls, call, results, fixtureModel } from './helpers/pi-stream.mjs';

// Real installed runtimes; synthetic model messages, no external inference.
const signal = () => new AbortController().signal;
const target = record => ({ id: record.id, version: record.version, hash: record.hash });
const entity = (id, description) => ({ id, version: 1, hash: hashText(description), candidateId: 'old', recordedChapter: 1, operation: 'create', status: 'active',
  content: { kind: 'entity', entityType: 'person', name: '沈澄', aliases: [], description, identity: 'established' }, evidence: [{ revisionId: 'old', start: 0, end: 2, quote: '邮差' }], reason: null, previous: null });
const courier = entity('courier-permanent', '邮差沈澄'), doctor = entity('doctor-permanent', '医生沈澄');
const unbound = { kind: 'unbound', reason: 'unresolved' };
const read = { name: 'read_context', args: {} }, search = { name: 'search_network', args: { objectIds: [courier.id] } };
const submit = (operation, args) => ({ name: operation === 'plan' ? 'submit_plan' : 'submit_replan', args });
const base = { id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '同名者分开' };
const volume = { ...base, id: 'volume', kind: 'volume', parentId: base.id };
const chapter = { ...base, id: 'chapter', kind: 'chapter', parentId: volume.id, chapter: 2, targetCharacters: 2500 };
const scene = { ...base, id: 'scene', kind: 'scene', parentId: chapter.id, storyTime: 2,
  actors: [{ id: 'courier-slot', desire: '送信', identity: unbound }, { id: 'doctor-slot', desire: '救治', identity: { kind: 'entity', target: target(doctor) } }],
  viewpoint: 'courier-slot', intendedChange: '递出信件', requiredMemoryIds: [] };

async function fixture(operation = 'plan', recipeVersion = 'canon-read-v5') {
  const policy = structuredClone(DEFAULT_POLICY), project = { id: 'identity-project', title: '渡口', genres: ['现实'], brief: '机制夹具', policy, policyHash: hashPolicy(policy), canonRevision: 1, acceptedChapterCount: 1 };
  const canon = { revision: 1, entries: [] }, plan = { id: 'fixed-plan', projectId: project.id, revision: 1, createdAgainstCanonRevision: 1, nodes: structuredClone([base, volume, chapter, scene]), links: [] };
  const context = operation === 'plan' ? planningContext(project, canon, [], 2, null) : chapterPreparationContext(project, canon, [], 2, plan,
    { identitySceneIds: [scene.id], missingTimeSceneIds: [], identitySlots: [{ sceneId: scene.id, actorIds: ['courier-slot'] }] });
  const scope = { id: 'scope', projectId: project.id, jobId: 'job', operation, checkKind: null, chapter: 2, canonRevision: 1, policyHash: project.policyHash, planRevision: operation === 'plan' ? null : 1,
    candidateId: null, candidateTextHash: null, contextId: null, seed: [], providedSources: [], inputHash: hashText('input'), audience: { kind: 'author' }, basisHash: hashText('basis'), revisionJobId: null,
    recipeVersion, createdAt: 1, sealed: false, limits: { ...CANON_READ_LIMITS } };
  context.retrieval = { scopeId: scope.id, basisHash: scope.basisHash, recipeVersion, totalEntries: 0, seedEntries: 0, omittedEntries: 0, limits: scope.limits };
  const proposal = operation === 'plan' ? await new FixtureProvider().plan(context, signal()) : structuredClone(context.replanning.current);
  const actor = value => operation === 'plan' ? value.nodes.find(node => node.kind === 'scene').actors[0] : value.scenes[0].actors[0];
  const manifest = { scope, totalEntries: 0, entries: [], assertions: [], networkRecords: [], windows: [], reads: [] }, executed = [];
  const memory = { provided: () => structuredClone(manifest), async execute(_scope, callId, name, args) {
    assert.equal(name, 'search_network'); executed.push(args); manifest.networkRecords = [courier];
    return { text: JSON.stringify({ scopeId: scope.id, basisHash: scope.basisHash, readId: callId, resultHash: hashText(callId), entries: [], skipped: [], incomplete: false, truncated: false, nextCursor: null,
      network: { version: 1, items: [{ record: courier, support: { status: 'not-applicable' } }] } }) };
  } };
  return { context, proposal, actor, memory, manifest, executed, plan };
}

function adapter(runtime, step, memory) {
  const requests = [], failures = [];
  const inspect = (results, tools) => { const view = { index: requests.length, results, tools }; requests.push(view); assert.ok(requests.length < 16); return step(view); };
  if (runtime === 'Pi') {
    const provider = new PiLiteraryProvider({ model: fixtureModel, memory, streamFn: (_model, transcript) => {
      const stream = createAssistantMessageEventStream(); queueMicrotask(() => { try {
        const result = inspect(results(transcript).map(item => ({ name: item.toolName, text: item.content[0].text })), getCurrentTools(transcript.messages));
        const message = calls(...(Array.isArray(result) ? result : [result]).map((item, index) => call(`call-${requests.length}-${index}`, item.name, item.args)));
        stream.push({ type: 'done', reason: 'toolUse', message }); stream.end();
      } catch (error) { failures.push(error); const message = assistant([], 'error', 'fixture failed'); stream.push({ type: 'error', reason: 'error', error: message }); stream.end(); } }); return stream;
    } });
    return { provider, requests, drain: async () => {}, verify: () => { if (failures.length) throw failures[0]; } };
  }
  const provider = new CopilotLiteraryProvider({ modelId: 'gpt-4.1', accountId: 'identity-fixture', experimental: true, timeoutMs: 15000, memory,
    authorization: { async useAccessToken(_id, operation, active = signal()) { return operation('synthetic-token', active, { expiresAt: null }); } },
    hooks: { async beforeRequest() { return `r-${requests.length}`; }, async afterRequest() {} },
    testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic' }, fetch: async (_url, init) => {
      try { const body = JSON.parse(init.body), names = new Map(body.messages.flatMap(item => item.tool_calls ?? []).map(item => [item.id, item.function.name]));
        const result = inspect(body.messages.filter(item => item.role === 'tool').map(item => ({ name: names.get(item.tool_call_id), text: item.content })), body.tools.map(item => item.function));
        return Response.json({ id: 'identity', model: 'gpt-4.1', object: 'chat.completion', created: 1, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
          tool_calls: (Array.isArray(result) ? result : [result]).map((item, index) => ({ id: `call-${requests.length}-${index}`, type: 'function', function: { name: item.name, arguments: JSON.stringify(item.args) } })) } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      } catch (error) { failures.push(error); throw error; }
    } },
  });
  return { provider, requests, drain: () => provider.drain(), verify: () => { if (failures.length) throw failures[0]; } };
}

for (const runtime of ['Pi', 'native Copilot']) for (const operation of ['plan', 'replan']) {
  test(`${runtime} ${operation}: v5 omitted or guessed identity is repairable; exact network result must reach a later turn`, async () => {
    const f = await fixture(operation), missing = structuredClone(f.proposal); delete f.actor(missing).identity;
    const bound = structuredClone(f.proposal); f.actor(bound).identity = { kind: 'entity', target: target(courier) };
    const a = adapter(runtime, view => {
      assert.ok(view.tools.some(tool => tool.name === 'search_network'));
      if (view.index === 0) return read;
      if (view.index === 1) return submit(operation, missing);
      if (view.index === 2) { assert.match(view.results.at(-1).text, /ACTOR_IDENTITY_REQUIRED/); return submit(operation, bound); }
      if (view.index === 3) { assert.match(view.results.at(-1).text, /CANON_IDENTITY_NOT_PROVIDED/); return [search, submit(operation, bound)]; }
      assert.match(view.results.at(-1).text, /下一模型轮|later model request/);
      const actual = JSON.parse(view.results.find(result => result.name === 'search_network').text).network.items[0].record;
      assert.deepEqual(target(actual), f.actor(bound).identity.target); return submit(operation, bound);
    }, f.memory);
    assert.deepEqual(await a.provider[operation](f.context, signal()), bound); await a.drain(); a.verify(); assert.equal(a.requests.length, 5); assert.equal(f.executed.length, 1);
    if (operation === 'replan') assert.deepEqual(bound.scenes[0].actors[1], f.context.replanning.current.scenes[0].actors[1], 'other same-name person stays bound');
  });
  test(`${runtime} ${operation}: older scopes and unscoped plans keep optional identity semantics`, async () => {
    for (const scoped of [false, true]) {
      const f = await fixture(operation, 'canon-read-v4');
      const scenes = operation === 'plan' ? f.proposal.nodes.filter(node => node.kind === 'scene') : f.proposal.scenes;
      for (const item of scenes) for (const actor of item.actors) delete actor.identity;
      if (operation === 'replan') for (const item of f.context.replanning.current.scenes) for (const actor of item.actors) delete actor.identity;
      if (!scoped) delete f.context.retrieval;
      const a = adapter(runtime, view => view.index === 0 ? read : submit(operation, f.proposal), scoped ? f.memory : undefined);
      assert.deepEqual(await a.provider[operation](f.context, signal()), f.proposal); await a.drain(); a.verify();
    }
  });
}

test('combined preparation edits only missing time and host-named identity slots, preserving valid bindings', async () => {
  const f = await fixture('replan');
  const preparation = { identitySceneIds: [scene.id], missingTimeSceneIds: [scene.id], identitySlots: [{ sceneId: scene.id, actorIds: ['courier-slot'] }] };
  const context = chapterPreparationContext(f.context.project, f.context.canon, [], 2, f.plan, preparation); context.retrieval = f.context.retrieval;
  const result = structuredClone(context.replanning.current); result.scenes[0].timeFrame = { worldId: '渡口', axisId: '钟', coordinateSystem: '钟响顺序' };
  result.scenes[0].storyTime = 4; result.scenes[0].actors[0].identity = { kind: 'entity', target: target(courier) };
  assert.ok(mergeChapterReplan(context, result, f.plan, [], [], [courier]));
  for (const mutate of [
    x => { x.scenes[0].actors[1].identity = { kind: 'unbound', reason: 'new' }; },
    x => { x.scenes[0].actors[0].id = 'different-slot'; }, x => { x.scenes[0].actors[0].desire = '改写欲望'; },
    x => { x.scenes[0].viewpoint = 'doctor-slot'; }, x => { x.scenes[0].intent = '改写意图'; }, x => { x.chapter.title = '改写章名'; },
  ]) { const changed = structuredClone(result); mutate(changed); assert.throws(() => mergeChapterReplan(context, changed, f.plan, [], [], [courier]), error => error.code === 'INVALID_CHAPTER_REPLAN'); }
  const identityOnly = f.context, changedTime = structuredClone(f.proposal); changedTime.scenes[0].storyTime = 3;
  assert.throws(() => mergeChapterReplan(identityOnly, changedTime, f.plan), error => error.code === 'INVALID_CHAPTER_REPLAN');
  assert.throws(() => chapterPreparationContext(f.context.project, f.context.canon, [], 2, f.plan, { ...preparation, identitySlots: [{ sceneId: scene.id, actorIds: ['foreign-slot'] }] }), error => error.code === 'INVALID_CHAPTER_REPLAN');
});

test('v5 append requires the complete entity record for each newly bound actor', async () => {
  const f = await fixture('plan'); f.actor(f.proposal).identity = { kind: 'entity', target: target(doctor) };
  assert.throws(() => mergePlanExpansion(f.context, f.proposal, null), error => error.code === 'CANON_IDENTITY_NOT_PROVIDED');
  assert.ok(mergePlanExpansion(f.context, f.proposal, null, [], [], [], [doctor]));
});
