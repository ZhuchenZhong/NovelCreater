import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { Value } from 'typebox/value';
import { planningContext, planExpansionSchemaFor, mergePlanExpansion, mergeAdaptivePlanSubmission, validPlanningContext } from '../dist/agent/literary-planning.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { CopilotLiteraryProvider } from '../dist/agent/copilot-literary-provider.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { createChatGptConnection } from '../dist/agent/chatgpt-connection.js';
import { submissionBinding } from '../dist/agent/submission-capture.js';
import { retrievalContext } from '../dist/agent/canon-seed.js';
import { canonToolsFor } from '../dist/agent/canon-tools.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { DEFAULT_POLICY } from '../dist/core/types.js';
import { hashPolicy, hashText } from '../dist/core/domain.js';
import { CANON_READ_LIMITS } from '../dist/canon/types.js';

// Installed Pi/SDK runtimes and production wire parsers; all inference is a
// deterministic local fixture. This does not measure literary/model quality.
const signal = () => new AbortController().signal;
function context(plan = null, chapter = 1, fromChapter = chapter) {
  const policy = structuredClone(DEFAULT_POLICY), project = { id: 'adaptive-book', title: '过河', genres: ['现实'], brief: '安静场景也可承担人物变化。',
    policy, policyHash: hashPolicy(policy), canonRevision: chapter - 1, acceptedChapterCount: chapter - 1 };
  const request = { version: 1, basis: { projectId: project.id, jobId: 'adaptive-job', chapter, creationRef: { revision: 8, hash: hashText('design'), inputHash: hashText('input') },
    canonRevision: chapter - 1, planRevision: plan?.revision ?? null, restorationGeneration: 1, accepted: { chapterCount: chapter - 1, hash: hashText('prefix'), codePoints: 0, hanCharacters: 0 }, previousReceiptId: null },
    triggers: ['initial'], append: { fromChapter, maxAddedChapters: 24, targetUnit: 'unicode-codepoints' },
    progress: { plannedThroughChapter: fromChapter - 1, remainingPlannedCodePoints: 0, acceptedCodePointsSinceReview: 0 },
    requirements: { phaseKeys: ['crossing'], setupKeys: ['letter'], reviewConditions: ['到岸后复核。'] },
    limits: { maxNodes: 96, maxLinks: 128, maxResponseCodePoints: 50000, maxResponseBytes: 200000 }, previous: null };
  return planningContext(project, { revision: chapter - 1, entries: [] }, [], chapter, plan, request);
}
async function proposal(ctx, count = 3) {
  const result = await new FixtureProvider().plan(ctx, signal());
  const firstChapter = result.nodes.find(node => node.kind === 'chapter'), firstScene = result.nodes.find(node => node.kind === 'scene');
  result.nodes = result.nodes.filter(node => node.kind === 'book' || node.kind === 'volume');
  const scenes = [];
  for (let index = 0; index < count; index++) {
    const chapter = ctx.planning.coverage.append.fromChapter + index, id = `chapter-${chapter}`, sceneId = `scene-${chapter}`;
    result.nodes.push({ ...firstChapter, id, chapter, order: index, targetCharacters: 2000 }, { ...firstScene, id: sceneId, parentId: id, storyTime: chapter }); scenes.push(sceneId);
  }
  for (const item of result.coverage.phases) item.sceneIds = [...scenes];
  for (const item of result.coverage.setups) item.sceneIds = scenes.slice(0, 1);
  return result;
}
function stored(ctx, value) {
  return { id: 'stored-plan', projectId: ctx.project.id, revision: 1, createdAgainstCanonRevision: ctx.canon.revision,
    ...mergeAdaptivePlanSubmission(ctx, value, null).plan };
}
const merge = (ctx, value, plan = null, nodes = [], windows = []) => mergeAdaptivePlanSubmission(ctx, value, plan, [], [], nodes, [], windows);

test('adaptive count is a contiguous model choice, with legacy exact-eight behavior preserved', async () => {
  for (const count of [1, 3, 12, 24]) {
    const ctx = context(), value = await proposal(ctx, count), result = merge(ctx, value);
    assert.equal(result.plan.nodes.filter(node => node.kind === 'chapter').length, count);
    assert.equal(Object.hasOwn(result.plan, 'coverage'), false);
    assert.ok(result.decision.phases[0].sceneIds.every(id => id.startsWith(ctx.planning.nodeNamespace)));
    assert.equal(value.coverage.phases[0].sceneIds[0], 'scene-1', 'raw captured arguments stay model-local');
  }
  const ctx = context(), value = await proposal(ctx, 3);
  value.nodes.find(node => node.kind === 'chapter').chapter = 8;
  assert.throws(() => merge(ctx, value), error => error.code === 'INVALID_PLAN_EXPANSION');
  const legacy = planningContext(ctx.project, ctx.canon, [], 1, null), scripted = await new FixtureProvider().plan(legacy, signal());
  assert.equal(scripted.nodes.filter(node => node.kind === 'chapter').length, 8);
  assert.doesNotThrow(() => mergePlanExpansion(legacy, scripted, null));
  scripted.coverage = (await proposal(ctx)).coverage;
  assert.equal(Value.Check(planExpansionSchemaFor(legacy), scripted), false);
});

test('outline includes recent ancestors but no unrelated volumes or implicit future-scene authority', async () => {
  const first = context(), plan = stored(first, await proposal(first, 12));
  const book = plan.nodes.find(node => node.kind === 'book');
  plan.nodes.push({ id: 'unrelated-volume', kind: 'volume', parentId: book.id, order: 99, title: '远卷', intent: '未提供的创作安排。' });
  const ctx = context(plan, 5, 13), value = await proposal(ctx, 1), future = plan.nodes.find(node => node.kind === 'scene' && node.parentId === plan.nodes.find(node => node.kind === 'chapter' && node.chapter === 12).id);
  assert.equal(ctx.planning.existingOutline.nodes.some(node => node.id === future.id || node.id === 'unrelated-volume'), false);
  value.coverage.phases[0].sceneIds = [future.id];
  assert.throws(() => merge(ctx, value, plan), error => error.code === 'CANON_PLAN_NOT_PROVIDED');
  const parent = plan.nodes.find(node => node.id === future.parentId), volume = plan.nodes.find(node => node.id === parent.parentId);
  assert.equal(merge(ctx, value, plan, [book, volume, parent, future]).decision.phases[0].sceneIds[0], future.id);
});

test('keep needs an executable current chapter and exact read scene references; needs-replan retains pending work', async () => {
  const first = context(), initial = await proposal(first, 3), plan = stored(first, initial), ctx = context(plan, 2, 4);
  const value = { nodes: [], links: [], coverage: structuredClone(initial.coverage) };
  value.coverage.action = 'keep';
  const parent = plan.nodes.find(node => node.kind === 'chapter' && node.chapter === 2), scene = plan.nodes.find(node => node.kind === 'scene' && node.parentId === parent.id);
  value.coverage.phases[0].sceneIds = [scene.id]; value.coverage.setups[0].sceneIds = [scene.id];
  assert.throws(() => merge(ctx, value, plan), error => error.code === 'CANON_PLAN_NOT_PROVIDED');
  assert.equal(merge(ctx, value, plan, [parent, scene]).plan, undefined);
  const unavailable = { nodes: [], links: [], coverage: { ...initial.coverage, action: 'needs-replan', stopReason: 'needs-replan', phases: [], setups: [],
    pending: [{ key: 'crossing', reason: '旧安排需改变。', reviewWhen: '完成正式重规划后。' }, { key: 'letter', reason: '铺垫位置尚未定。', reviewWhen: '完成正式重规划后。' }] } };
  assert.equal(merge(first, unavailable).decision.action, 'needs-replan');
  unavailable.coverage.action = 'keep'; unavailable.coverage.stopReason = 'coverage-ready';
  assert.throws(() => merge(first, unavailable), error => error.code === 'INVALID_PLANNING_COVERAGE');
});

test('actual observations need exact accepted windows; inherited claims cannot change their meaning', async () => {
  const ctx = context(null, 3), value = await proposal(ctx, 1), text = '𠮷宁把信留在渡口。';
  const window = { revisionId: 'accepted-one', chapter: 1, textHash: hashText(text), start: 0, end: [...text].length, text };
  const observation = { kind: 'setup-observed', key: 'letter', statement: '信已留在渡口。', evidence: [{ revisionId: window.revisionId, textHash: window.textHash, start: 0, end: window.end, quote: text }] };
  value.coverage.observations = [observation];
  assert.throws(() => merge(ctx, value), error => error.code === 'INVALID_PLANNING_EVIDENCE');
  assert.doesNotThrow(() => merge(ctx, value, null, [], [window]));
  assert.throws(() => merge(ctx, value, null, [], [{ ...window, chapter: 3 }]), error => error.code === 'INVALID_PLANNING_EVIDENCE');
  const inherited = structuredClone(ctx); inherited.planning.coverage.previous = { id: 'prior', usable: true, decision: structuredClone(value.coverage) };
  assert.doesNotThrow(() => merge(inherited, value));
  value.coverage.observations[0].statement = '信已经被另一人取走。';
  assert.throws(() => merge(inherited, value), error => error.code === 'INVALID_PLANNING_EVIDENCE');
});

test('response budgets, missing obligations, duplicate keys and review bounds fail before adoption', async () => {
  const ctx = context(), original = await proposal(ctx, 1);
  for (const mutate of [value => { value.coverage.phases = []; }, value => { value.coverage.setups = []; },
    value => { value.coverage.phases.push(structuredClone(value.coverage.phases[0])); },
    value => { value.coverage.stopReason = 'response-budget'; value.coverage.pending = []; },
    value => { value.coverage.review.afterAcceptedCodePoints = 20001; }, value => { value.coverage.review.minRemainingPlannedCodePoints = 0; }]) {
    const value = structuredClone(original); mutate(value); assert.throws(() => merge(ctx, value));
  }
  const small = structuredClone(ctx); small.planning.coverage.limits.maxResponseBytes = 100;
  assert.throws(() => merge(small, original), error => error.code === 'PLANNING_RESPONSE_BUDGET');
  const malformed = structuredClone(ctx); delete malformed.planning.coverage.basis;
  assert.equal(validPlanningContext(malformed), false);
  assert.notEqual(submissionBinding('plan', [ctx]).contextHash, submissionBinding('plan', [small]).contextHash);
});

test('all 64 design observations fit, remain inherited, and can only be challenged with an explicit stop', async () => {
  const ctx = context(null, 3), value = await proposal(ctx, 1), quote = '信在渡口。';
  const evidence = { revisionId: 'accepted-one', textHash: hashText(quote), start: 0, end: [...quote].length, quote };
  const window = { ...evidence, chapter: 1, text: quote }; delete window.quote;
  const phases = Array.from({ length: 16 }, (_, index) => `phase-${index}`), setups = Array.from({ length: 32 }, (_, index) => `setup-${index}`);
  ctx.planning.coverage.requirements.phaseKeys = phases; ctx.planning.coverage.requirements.setupKeys = setups;
  value.coverage.phases = []; value.coverage.setups = [];
  value.coverage.observations = [
    ...phases.flatMap(key => ['phase-entered', 'phase-exited'].map(kind => ({ kind, key, statement: `已核实${key}的${kind}。`, evidence: [evidence] }))),
    ...setups.map(key => ({ kind: 'setup-observed', key, statement: `已核实${key}的铺垫。`, evidence: [evidence] })),
  ];
  assert.equal(value.coverage.observations.length, 64);
  assert.doesNotThrow(() => merge(ctx, value, null, [], [window]));
  const tooMany = structuredClone(value); tooMany.coverage.observations.push(structuredClone(value.coverage.observations[0]));
  assert.equal(Value.Check(planExpansionSchemaFor(ctx), tooMany), false);
  ctx.planning.coverage.previous = { id: 'earlier-assessment', usable: true, decision: structuredClone(value.coverage) };
  assert.doesNotThrow(() => merge(ctx, value));
  assert.deepEqual((await new FixtureProvider().plan(ctx, signal())).coverage.observations, value.coverage.observations);
  value.coverage.observations.shift();
  assert.throws(() => merge(ctx, value), error => error.code === 'INVALID_PLANNING_COVERAGE');
  value.nodes = []; value.links = []; value.coverage.action = 'needs-replan'; value.coverage.stopReason = 'needs-replan';
  value.coverage.pending = [{ key: phases[0], reason: '需重新核对阶段进入的判断。', reviewWhen: '重新读取正式正文后。' }];
  assert.equal(merge(ctx, value).decision.action, 'needs-replan');
});

test('v6 still requires actor identity and supplies the author network catalog', async () => {
  const ctx = context(); ctx.retrieval = { recipeVersion: 'canon-read-v6' };
  const value = await proposal(ctx, 1); delete value.nodes.find(node => node.kind === 'scene').actors[0].identity;
  assert.throws(() => merge(ctx, value), error => error.code === 'ACTOR_IDENTITY_REQUIRED');
  const descriptor = retrievalContext({ id: 'scope', basisHash: hashText('scope'), recipeVersion: 'canon-read-v6', planRevision: null,
    operation: 'plan', audience: { kind: 'author' }, seed: [], limits: CANON_READ_LIMITS }, 0);
  assert.equal(descriptor.network.stateReviewFormat, 'v3');
});

function responseTool(response, next, namespace) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
  event({ type: 'response.created', response: { id: 'adaptive-response', status: 'in_progress', output: [] } });
  const output = [];
  for (const [index, { name, args }] of (Array.isArray(next) ? next : [next]).entries()) {
    const item = { type: 'function_call', id: `fc-${index}-${name}`, call_id: `call-${index}-${name}`, ...(namespace ? { namespace } : {}), name, arguments: '', status: 'in_progress' };
    event({ type: 'response.output_item.added', output_index: index, item });
    const argsJson = JSON.stringify(args), complete = { ...item, arguments: argsJson, status: 'completed' }; output.push(complete);
    event({ type: 'response.function_call_arguments.delta', output_index: index, item_id: item.id, delta: argsJson });
    event({ type: 'response.function_call_arguments.done', output_index: index, item_id: item.id, arguments: argsJson });
    event({ type: 'response.output_item.done', output_index: index, item: complete });
  }
  event({ type: 'response.completed', response: { id: 'adaptive-response', status: 'completed', output, usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } } }); response.end();
}
async function adapter(t, runtime, step, memory) {
  const requests = [], receipts = [], failures = []; let requestCount = 0;
  const hooks = { async beforeRequest() { return `request-${++requestCount}`; }, async afterRequest() {}, async receiveSubmission(id, calls) { receipts.push({ id, calls: structuredClone(calls) }); } };
  const inspect = body => { const index = requests.length; requests.push(body); assert.ok(index < 12); return step(body, index); };
  if (runtime === 'Copilot') {
    const provider = new CopilotLiteraryProvider({ modelId: 'gpt-4.1', accountId: 'adaptive-fixture', experimental: true, timeoutMs: 15000, hooks, memory,
      authorization: { async useAccessToken(_id, operation, active = signal()) { return operation('synthetic-only', active, { expiresAt: null }); } },
      testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-only' }, fetch: async (_url, init) => {
        try { const next = inspect(JSON.parse(init.body)); return Response.json({ id: 'adaptive', object: 'chat.completion', created: 1, model: 'gpt-4.1',
          choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
            tool_calls: (Array.isArray(next) ? next : [next]).map((item, index) => ({ id: `call-${requests.length}-${index}`, type: 'function', function: { name: item.name, arguments: JSON.stringify(item.args) } })) } }], usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 } });
        } catch (error) { failures.push(error); throw error; }
      } } });
    return { provider, requests, receipts, drain: () => provider.drain(), verify() { if (failures.length) throw failures[0]; } };
  }
  const server = createServer((request, response) => { void (async () => {
    try { const chunks = []; for await (const chunk of request) chunks.push(chunk); const next = inspect(JSON.parse(Buffer.concat(chunks).toString())); responseTool(response, next, runtime === 'ChatGPT' ? 'novel' : undefined); }
    catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const connection = runtime === 'ChatGPT' ? createChatGptConnection({ id: 'adaptive-chatgpt', registrationId: 'oaiapp_adaptive_fixture', modelId: 'fixture-model' },
    { async useAccessToken(_id, operation, active = signal()) { return operation('synthetic-only', active); } }, { hooks, timeoutMs: 15000,
      createTransport(profile, token, options) { return createApiConnection({ ...profile, baseUrl }, token, options); } })
    : createApiConnection({ id: 'adaptive-api', protocol: 'openai-responses', baseUrl, modelId: 'fixture-model' }, 'synthetic-only', { hooks, timeoutMs: 15000 });
  return { provider: new PiLiteraryProvider({ ...connection, memory }), requests, receipts, drain: () => connection.drain(), verify() { if (failures.length) throw failures[0]; } };
}
const tools = body => body.tools.flatMap(tool => tool.type === 'namespace' ? tool.tools : [tool.function ?? tool]);

function scopedMemory(ctx, operation = 'plan', recipeVersion = 'canon-read-v6', audience = { kind: 'author' }) {
  const scope = { id: 'adaptive-network-scope', projectId: ctx.project.id, jobId: 'adaptive-job', operation, checkKind: null,
    chapter: ctx.chapter, canonRevision: ctx.canon.revision, policyHash: ctx.project.policyHash, planRevision: ctx.planning?.planRevision ?? null,
    candidateId: null, candidateTextHash: null, contextId: null, seed: [], providedSources: [], inputHash: hashText('scope input'), audience,
    basisHash: hashText('scope basis'), revisionJobId: null, recipeVersion, createdAt: 1, sealed: false, limits: { ...CANON_READ_LIMITS },
    ...(recipeVersion === 'canon-read-v6' ? { planningRequestHash: hashNarrativeValue(ctx.planning.coverage) } : {}) };
  const record = { id: 'established-courier', version: 1, hash: hashText('已登场邮差'), candidateId: 'accepted-first', recordedChapter: 1, operation: 'create', status: 'active',
    content: { kind: 'entity', entityType: 'person', name: '沈澄', aliases: [], description: '已登场的邮差。', identity: 'established' },
    evidence: [{ revisionId: 'accepted-first', start: 0, end: 2, quote: '邮差' }], reason: null, previous: null };
  const manifest = { scope, totalEntries: 0, entries: [], assertions: [], networkRecords: [], windows: [], reads: [], planNodes: [] }, executed = [];
  ctx.retrieval = retrievalContext(scope, 0);
  const memory = { provided: () => structuredClone(manifest), async execute(scopeId, callId, name, args) {
    assert.equal(scopeId, scope.id); assert.equal(name, 'search_network'); assert.deepEqual(args, { objectIds: [record.id] });
    executed.push({ name, args }); manifest.networkRecords = [record];
    return { text: JSON.stringify({ scopeId, basisHash: scope.basisHash, readId: callId, resultHash: hashText(callId), entries: [], skipped: [], incomplete: false, truncated: false, nextCursor: null,
      network: { version: 1, items: [{ record, support: { status: 'not-applicable' } }] } }) };
  } };
  return { scope, record, manifest, executed, memory };
}

test('tool descriptors include v6 author network and future planning, while all writer recipes stay isolated', () => {
  assert.deepEqual(canonToolsFor('plan', { kind: 'author' }, 'canon-read-v6').map(tool => tool.name), ['search_network', 'search_plan', 'search_canon', 'read_canon_source']);
  assert.match(canonToolsFor('plan', { kind: 'author' }, 'canon-read-v6').find(tool => tool.name === 'search_plan').description, /canon-read-v6.*未写尾部/);
  for (const recipe of ['canon-read-v1', 'canon-read-v2', 'canon-read-v3', 'canon-read-v4', 'canon-read-v5', 'canon-read-v6']) {
    for (const operation of ['draft', 'revise']) for (const audience of [{ kind: 'author' }, { kind: 'scenes', sceneIds: ['scene'] }]) {
      assert.deepEqual(canonToolsFor(operation, audience, recipe).map(tool => tool.name), ['search_canon', 'read_canon_source']);
    }
    assert.equal(canonToolsFor('plan', { kind: 'scenes', sceneIds: ['scene'] }, recipe).some(tool => ['search_plan', 'search_network'].includes(tool.name)), false);
  }
});

for (const runtime of ['API', 'ChatGPT', 'Copilot']) {
  test(`${runtime} v6 planning exposes network lookup and consumes the exact result before identity binding`, async t => {
    const ctx = context(null, 2), f = scopedMemory(ctx), value = await proposal(ctx, 1);
    const actor = value.nodes.find(node => node.kind === 'scene').actors[0];
    actor.identity = { kind: 'entity', target: { id: f.record.id, version: f.record.version, hash: f.record.hash } };
    const submission = { name: 'submit_plan', args: value };
    const a = await adapter(t, runtime, (body, index) => {
      assert.ok(tools(body).some(tool => tool.name === 'search_network'), 'the actual runtime tool catalog must contain v6 search_network');
      assert.ok(tools(body).some(tool => tool.name === 'search_plan'));
      if (index === 0) return { name: 'read_context', args: {} };
      if (index === 1) return submission; // A guessed ID is not read authority.
      if (index === 2) {
        assert.match(JSON.stringify(body), /CANON_IDENTITY_NOT_PROVIDED/);
        return [{ name: 'search_network', args: { objectIds: [f.record.id] } }, submission];
      }
      assert.match(JSON.stringify(body), /下一模型轮|later model request/);
      assert.ok(JSON.stringify(body).includes(f.record.content.description));
      assert.equal(f.executed.length, 1); return submission;
    }, f.memory);
    try { assert.deepEqual(await a.provider.plan(ctx, signal()), value); } finally { await a.drain(); a.verify(); }
    assert.equal(a.requests.length, 4); assert.equal(f.executed.length, 1);
    assert.throws(() => merge(ctx, value), error => error.code === 'CANON_IDENTITY_NOT_PROVIDED');
    assert.ok(mergeAdaptivePlanSubmission(ctx, value, null, [], [], [], f.manifest.networkRecords).plan);
  });
  test(`${runtime} v5 scene writer still has no network or future-plan tool`, async t => {
    const ctx = context(null, 2); delete ctx.planning;
    const f = scopedMemory(ctx, 'draft', 'canon-read-v5', { kind: 'scenes', sceneIds: ['writer-scene'] });
    const prose = '她把信留在渡口，独自走向桥边。';
    const a = await adapter(t, runtime, (body, index) => {
      assert.deepEqual(tools(body).map(tool => tool.name).sort(), ['read_context', 'read_canon_source', 'search_canon', 'submit_text'].sort());
      return index === 0 ? { name: 'read_context', args: {} } : { name: 'submit_text', args: { text: prose } };
    }, f.memory);
    try { assert.equal(await a.provider.draft(ctx, signal()), prose); } finally { await a.drain(); a.verify(); }
    assert.equal(f.executed.length, 0);
  });
  test(`${runtime} carries adaptive schema and exact raw coverage; non-eight choices survive the real runtime`, async t => {
    const ctx = context(), value = await proposal(ctx, 3);
    const a = await adapter(t, runtime, (body, index) => {
      const schema = tools(body).find(tool => tool.name === 'submit_plan').parameters;
      assert.ok(schema.required.includes('coverage'));
      // The Copilot SDK simplifies wire JSON Schema. Its production raw-reply
      // gate still uses the shared full schema (verified by the rejection below).
      assert.equal(planExpansionSchemaFor(ctx).properties.coverage.properties.review.properties.afterAcceptedCodePoints.maximum, 20000);
      if (runtime !== 'Copilot') assert.equal(schema.properties.coverage.properties.review.properties.afterAcceptedCodePoints.maximum, 20000);
      assert.match(JSON.stringify(body), /不要求固定八章/);
      return index === 0 ? { name: 'read_context', args: {} } : { name: 'submit_plan', args: value };
    });
    try { assert.deepEqual(await a.provider.plan(ctx, signal()), value); } finally { await a.drain(); a.verify(); }
    assert.equal(a.requests.length, 2); assert.equal(a.receipts.length, 1);
    assert.deepEqual(a.receipts[0].calls[0].payload, value);
  });
  test(`${runtime} rejects an unsupported occurrence and preserves a repair opportunity`, async t => {
    const ctx = context(null, 3), value = await proposal(ctx, 1), invalid = structuredClone(value);
    invalid.coverage.observations = [{ kind: 'setup-observed', key: 'letter', statement: '未读原文不得证明已发生。', evidence: [{ revisionId: 'unread', textHash: hashText('信'), start: 0, end: 1, quote: '信' }] }];
    const a = await adapter(t, runtime, (body, index) => {
      if (index === 0) return { name: 'read_context', args: {} };
      if (index === 1) return { name: 'submit_plan', args: invalid };
      assert.match(JSON.stringify(body), /INVALID_PLANNING_EVIDENCE/); return { name: 'submit_plan', args: value };
    });
    try { assert.deepEqual(await a.provider.plan(ctx, signal()), value); } finally { await a.drain(); a.verify(); }
    assert.equal(a.requests.length, 3); assert.equal(a.receipts.length, 2, 'complete invalid raw output remains a receipt, not adoption');
  });
  test(`${runtime} rejects out-of-range numeric coverage even when the wire schema is simplified`, async t => {
    const ctx = context(), value = await proposal(ctx, 1); value.coverage.review.afterAcceptedCodePoints = 20001;
    const a = await adapter(t, runtime, (_body, index) => index === 0 ? { name: 'read_context', args: {} } : { name: 'submit_plan', args: value });
    try { await assert.rejects(a.provider.plan(ctx, signal()), error => ['INVALID_INPUT', 'PROTOCOL_ERROR'].includes(error.code)); }
    finally { await a.drain(); a.verify(); }
    assert.equal(a.requests.length, 2); assert.equal(a.receipts.length, 1);
    assert.deepEqual(a.receipts[0].calls[0].payload, value, 'complete receipt is preserved but is never a valid plan');
  });
}
