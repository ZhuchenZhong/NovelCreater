import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { Value } from 'typebox/value';
import { futurePlanAmendmentSchema, validFuturePlanningContext, validateFuturePlanSubmission } from '../dist/agent/future-planning.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { CopilotLiteraryProvider } from '../dist/agent/copilot-literary-provider.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { createChatGptConnection } from '../dist/agent/chatgpt-connection.js';
import { buildChatGptRequest, validChatGptToolEvent } from '../dist/agent/chatgpt-request-policy.js';
import { submissionBinding } from '../dist/agent/submission-capture.js';
import { retrievalContext } from '../dist/agent/canon-seed.js';
import { canonToolsFor, createLiteraryCanonAccess } from '../dist/agent/canon-tools.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { DEFAULT_POLICY } from '../dist/core/types.js';
import { DomainError, hashPolicy, hashText } from '../dist/core/domain.js';
import { CANON_READ_LIMITS } from '../dist/canon/types.js';

// Real installed Pi/native Copilot loops and production wire adapters, with
// deterministic local inference only. No account, external model or credentials.
const signal = () => new AbortController().signal;
const emptyPatch = () => ({ upsertNodes: [], removeNodes: [], addLinks: [], removeLinks: [] });
function fixture() {
  const policy = structuredClone(DEFAULT_POLICY), project = { id: 'future-book', title: '过河', genres: ['现实'], brief: '多条线索需调整先后。',
    policy, policyHash: hashPolicy(policy), canonRevision: 2, acceptedChapterCount: 2 };
  const nodes = [{ id: 'book', parentId: null, kind: 'book', order: 0, title: '过河', intent: '全书安排。' },
    { id: 'volume', parentId: 'book', kind: 'volume', order: 0, title: '第一卷', intent: '跨过河流。' },
    ...[3, 4].flatMap(chapter => [{ id: `chapter-${chapter}`, parentId: 'volume', kind: 'chapter', chapter, order: chapter - 1,
      title: `第${chapter}章`, intent: '在渡口找到邮差。', targetCharacters: 2500 },
    { id: `scene-${chapter}`, parentId: `chapter-${chapter}`, kind: 'scene', order: 0, title: '寻信', intent: '核对信件去向。', storyTime: chapter,
      actors: [{ id: 'courier', desire: '找到信件', identity: { kind: 'unbound', reason: 'unresolved' } }], viewpoint: 'courier', intendedChange: '决定到桥边查看。', requiredMemoryIds: [] }])];
  const link = { from: 'scene-3', to: 'scene-4', relation: 'causes' };
  const coverage = { version: 1, basis: { projectId: project.id, jobId: 'future-job', chapter: 3,
    creationRef: { revision: 8, hash: hashText('design'), inputHash: hashText('input') }, canonRevision: 2, planRevision: 1,
    restorationGeneration: 1, accepted: { chapterCount: 2, hash: hashText('prefix'), codePoints: 3000, hanCharacters: 2500 }, previousReceiptId: 'needs-replan' },
    triggers: ['review-condition'], append: { fromChapter: 5, maxAddedChapters: 24, targetUnit: 'unicode-codepoints' },
    progress: { plannedThroughChapter: 4, remainingPlannedCodePoints: 5000, acceptedCodePointsSinceReview: 3000 },
    requirements: { phaseKeys: ['crossing'], setupKeys: ['letter'], reviewConditions: ['重新安排信件出现位置。'] },
    limits: { maxNodes: 96, maxLinks: 128, maxResponseCodePoints: 50000, maxResponseBytes: 200000 }, previous: null };
  const request = { version: 1, coverage, originReceiptId: 'needs-replan', sourcePlanHash: hashNarrativeValue({ nodes, links: [link] }),
    protection: { hash: hashNarrativeValue([]), nodeCount: 0 }, inheritedObservations: [], challengedObservationKeys: [], attempt: 1, nodeNamespace: 'amend-1:',
    limits: { maxAttempts: 2, maxChangedNodes: 96, maxChangedLinks: 128, maxAffectedChapters: 24, maxResponseCodePoints: 50000, maxResponseBytes: 200000 } };
  const ctx = { project, canon: { revision: 2, entries: [] }, chapter: 3, previousChapters: [], planning: { mode: 'future-amend-v1', planRevision: 1, request } };
  const scope = { id: 'future-scope', projectId: project.id, jobId: 'future-job', operation: 'plan', checkKind: null, chapter: 3,
    canonRevision: 2, policyHash: project.policyHash, planRevision: 1, candidateId: null, candidateTextHash: null, contextId: null,
    seed: [], providedSources: [], inputHash: hashText('scope input'), audience: { kind: 'author' }, basisHash: hashText('scope basis'),
    revisionJobId: null, recipeVersion: 'canon-read-v7', createdAt: 1, sealed: false, limits: { ...CANON_READ_LIMITS },
    planningAmendment: { originReceiptId: request.originReceiptId, attempt: request.attempt }, planningRequestHash: hashNarrativeValue(request) };
  ctx.retrieval = retrievalContext(scope, 0);
  const manifest = { scope, totalEntries: 0, entries: [], assertions: [], networkRecords: [], windows: [], reads: [], planNodes: [], planLinks: [] };
  const value = { status: 'applied', rationale: '重排寻信场景中的行动次序。', patch: { ...emptyPatch(),
    upsertNodes: [{ node: { ...nodes.find(node => node.id === 'scene-3'), intent: '先到橋头与邮差会面，再核对信件去向。' }, expectedHash: hashNarrativeValue(nodes.find(node => node.id === 'scene-3')) }] },
    coverage: { action: 'keep', stopReason: 'coverage-ready', rationale: '改纲后的完整安排可支持下一章。',
      phases: [{ phaseKey: 'crossing', coverage: 'partial', sceneIds: ['scene-3'], reason: '由桥头会面推进过河阶段。' }],
      setups: [{ setupKey: 'letter', disposition: 'planned', sceneIds: ['scene-3'], reason: '信件安排在会面时出现，尚未发生。' }], observations: [], pending: [],
      review: { afterAcceptedCodePoints: 3000, minRemainingPlannedCodePoints: 3000, conditions: ['正式正文未出现信件时复核。'] } }, observationRetractions: [] };
  const executed = [];
  const memory = { provided: () => structuredClone(manifest), async execute(scopeId, callId, name, args) {
    assert.equal(scopeId, scope.id); assert.equal(name, 'inspect_plan'); executed.push({ name, args });
    if (args.part === 'nodes') manifest.planNodes = structuredClone(nodes);
    if (args.part === 'links') manifest.planLinks = [structuredClone(link)];
    return { text: JSON.stringify({ scopeId, basisHash: scope.basisHash, readId: callId, resultHash: hashText(callId), entries: [], skipped: [], incomplete: false, truncated: false, nextCursor: null,
      futurePlan: { version: 1, revision: 1, nodes: args.part === 'nodes' ? nodes.map(node => ({ node, hash: hashNarrativeValue(node), protected: false, protectionCount: 0, protection: [] })) : [],
        links: args.part === 'links' ? [{ link, hash: hashNarrativeValue(link), protected: false }] : [] } }) };
  } };
  return { ctx, nodes, link, value, manifest, memory, executed, rebind() { scope.planningRequestHash = hashNarrativeValue(request); } };
}

test('future tool catalog stays v7 author-plan-only and routes through bound store plan-edit reads', async () => {
  const f = fixture(); assert.equal(f.ctx.retrieval.network.stateReviewFormat, 'v3');
  assert.ok(canonToolsFor('plan', { kind: 'author' }, 'canon-read-v7').some(tool => tool.name === 'inspect_plan'));
  for (const recipe of ['canon-read-v5', 'canon-read-v6', 'canon-read-v7']) {
    for (const operation of ['draft', 'revise', 'review', 'replan']) assert.equal(canonToolsFor(operation, { kind: 'author' }, recipe).some(tool => tool.name === 'inspect_plan'), false);
    assert.equal(canonToolsFor('plan', { kind: 'scenes', sceneIds: ['scene-3'] }, recipe).some(tool => ['inspect_plan', 'search_plan', 'search_network'].includes(tool.name)), false);
  }
  const queries = [], access = createLiteraryCanonAccess({ getCanonReadManifest: () => f.manifest,
    readCanon(_lease, scopeId, query) { queries.push({ scopeId, query }); return {}; } }, { projectId: f.ctx.project.id, jobId: 'future-job' });
  await access.execute('future-scope', 'read-1', 'inspect_plan', { part: 'nodes', chapterFrom: 3, limit: 2 }, signal());
  assert.deepEqual(queries, [{ scopeId: 'future-scope', query: { part: 'nodes', chapterFrom: 3, limit: 2, callId: 'read-1', view: 'plan-edit' } }]);
});

test('ChatGPT fixed route accepts only the exact registered inspect_plan name and novel namespace', () => {
  const tool = canonToolsFor('plan', { kind: 'author' }, 'canon-read-v7').find(item => item.name === 'inspect_plan');
  const request = buildChatGptRequest({ model: 'model', input: [{ role: 'system', content: 'Read then amend.' }],
    tools: [{ type: 'function', name: tool.name, parameters: tool.parameters }] }, 'model');
  assert.equal(request.tools[0].type, 'namespace'); assert.equal(request.tools[0].tools[0].name, 'inspect_plan');
  const event = { type: 'response.output_item.done', item: { type: 'function_call', namespace: 'novel', name: 'inspect_plan' } };
  assert.equal(validChatGptToolEvent(event), true);
  assert.equal(validChatGptToolEvent({ ...event, item: { ...event.item, namespace: 'untrusted' } }), false);
  assert.equal(validChatGptToolEvent({ ...event, item: { ...event.item, name: 'inspect_filesystem' } }), false);
});

test('a missing future node can be searched again without weakening scope-denial errors', async () => {
  const f = fixture(); let errorCode = 'CANON_PLAN_NOT_PROVIDED';
  const access = createLiteraryCanonAccess({ getCanonReadManifest: () => f.manifest, readCanon() { throw new DomainError(errorCode, 'fixture'); } },
    { projectId: f.ctx.project.id, jobId: 'future-job' });
  const args = { part: 'node-source', nodeId: 'not-found', start: 0, limit: 100 };
  assert.deepEqual(await access.execute('future-scope', 'read-1', 'inspect_plan', args, signal()),
    { text: JSON.stringify({ error: 'CANON_PLAN_NOT_PROVIDED', coverage: 'incomplete' }), isError: true });
  errorCode = 'CANON_PLAN_NOT_ALLOWED';
  await assert.rejects(access.execute('future-scope', 'read-2', 'inspect_plan', args, signal()), error => error.code === errorCode);
});

test('future request binds full envelope, exact old node/edge reads and empty-patch reassessment', () => {
  const f = fixture(); assert.equal(validFuturePlanningContext(f.ctx), true); assert.equal(Value.Check(futurePlanAmendmentSchema, f.value), true);
  assert.throws(() => validateFuturePlanSubmission(f.ctx, f.value, f.manifest), error => error.code === 'CANON_PLAN_NOT_PROVIDED');
  f.manifest.planNodes = structuredClone(f.nodes); assert.doesNotThrow(() => validateFuturePlanSubmission(f.ctx, f.value, f.manifest));
  f.value.patch.removeLinks = [{ link: f.link, expectedHash: hashNarrativeValue(f.link) }];
  assert.throws(() => validateFuturePlanSubmission(f.ctx, f.value, f.manifest), error => error.code === 'CANON_PLAN_NOT_PROVIDED');
  f.manifest.planLinks = [f.link]; assert.doesNotThrow(() => validateFuturePlanSubmission(f.ctx, f.value, f.manifest));
  f.value.patch = emptyPatch(); assert.doesNotThrow(() => validateFuturePlanSubmission(f.ctx, f.value, f.manifest));
  const oldHash = submissionBinding('plan', [f.ctx]).contextHash; f.ctx.planning.request.attempt = 2;
  assert.notEqual(oldHash, submissionBinding('plan', [f.ctx]).contextHash);
  assert.throws(() => validateFuturePlanSubmission(f.ctx, f.value, f.manifest), error => error.code === 'CANON_SCOPE_CHANGED');
});

test('future observations preserve history, require fresh exact prose for replacement/retraction, and cannot silently vanish', () => {
  const f = fixture(), quote = '𠮷宁把信留在渡口。', evidence = { revisionId: 'accepted-one', textHash: hashText(quote), start: 0, end: [...quote].length, quote };
  const prior = { kind: 'setup-observed', key: 'letter', statement: '信已留在渡口。', evidence: [evidence] };
  f.ctx.planning.request.inheritedObservations = [prior]; f.ctx.planning.request.challengedObservationKeys = ['setup-observed:letter']; f.rebind();
  f.manifest.planNodes = structuredClone(f.nodes);
  assert.throws(() => validateFuturePlanSubmission(f.ctx, f.value, f.manifest));
  f.value.coverage.observations = [structuredClone(prior)]; assert.doesNotThrow(() => validateFuturePlanSubmission(f.ctx, f.value, f.manifest));
  f.value.coverage.observations[0].statement = '重读后认为只证明信件位置。';
  assert.throws(() => validateFuturePlanSubmission(f.ctx, f.value, f.manifest), error => error.code === 'INVALID_PLANNING_EVIDENCE');
  f.manifest.windows = [{ ...evidence, chapter: 1, text: quote }]; delete f.manifest.windows[0].quote;
  assert.doesNotThrow(() => validateFuturePlanSubmission(f.ctx, f.value, f.manifest));
  f.value.coverage.observations = []; f.value.observationRetractions = [{ kind: prior.kind, key: prior.key, expectedHash: hashNarrativeValue(prior), reason: '原观察的解释需撤销，另行安排铺垫。', evidence: [evidence] }];
  assert.doesNotThrow(() => validateFuturePlanSubmission(f.ctx, f.value, f.manifest));
  f.manifest.windows[0].chapter = 3;
  assert.throws(() => validateFuturePlanSubmission(f.ctx, f.value, f.manifest), error => error.code === 'INVALID_PLANNING_EVIDENCE');
  f.manifest.windows[0].chapter = 1; f.value.observationRetractions[0].expectedHash = hashText('wrong');
  assert.throws(() => validateFuturePlanSubmission(f.ctx, f.value, f.manifest), error => error.code === 'INVALID_PLANNING_EVIDENCE');
});

test('unavailable has no patch/retraction and explicitly retains outstanding assessment', async () => {
  const f = fixture(), value = await new FixtureProvider().futureReplan(f.ctx, signal());
  assert.doesNotThrow(() => validateFuturePlanSubmission(f.ctx, value, f.manifest));
  value.patch = f.value.patch;
  assert.throws(() => validateFuturePlanSubmission(f.ctx, value, f.manifest));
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

for (const runtime of ['API', 'ChatGPT', 'Copilot']) {
  test(`${runtime} future amendment requires consumed inspect reads and retains the exact patch receipt`, async t => {
    const f = fixture(), submission = { name: 'submit_plan', args: f.value };
    const a = await adapter(t, runtime, (body, index) => {
      const catalog = tools(body), schema = catalog.find(tool => tool.name === 'submit_plan').parameters;
      assert.ok(catalog.some(tool => tool.name === 'inspect_plan')); assert.ok(catalog.some(tool => tool.name === 'search_network'));
      assert.ok(schema.required.includes('patch')); assert.ok(schema.required.includes('observationRetractions')); assert.equal(schema.properties.nodes, undefined);
      assert.match(JSON.stringify(body), /future-amend-v1/);
      if (index === 0) return { name: 'read_context', args: {} };
      if (index === 1) return submission;
      if (index === 2) { assert.match(JSON.stringify(body), /CANON_PLAN_NOT_PROVIDED/); return [{ name: 'inspect_plan', args: { part: 'nodes', chapterFrom: 3, chapterTo: 4, limit: 16 } }, submission]; }
      assert.match(JSON.stringify(body), /下一模型轮|later model request/);
      assert.ok(JSON.stringify(body).includes(hashNarrativeValue(f.nodes.find(node => node.id === 'scene-3'))));
      return submission;
    }, f.memory);
    try { assert.deepEqual(await a.provider.futureReplan(f.ctx, signal()), f.value); } finally { await a.drain(); a.verify(); }
    assert.equal(a.requests.length, 4); assert.equal(f.executed.length, 1);
    assert.equal(a.receipts.length, 3, 'invalid guessed and unconsumed raw submissions remain auditable');
    for (const receipt of a.receipts) assert.deepEqual(receipt.calls[0].payload, f.value);
  });

  test(`${runtime} deleting an edge requires exact separately consumed link records`, async t => {
    const f = fixture(); f.value.patch.removeLinks = [{ link: f.link, expectedHash: hashNarrativeValue(f.link) }];
    const submission = { name: 'submit_plan', args: f.value };
    const a = await adapter(t, runtime, (body, index) => {
      if (index === 0) return { name: 'read_context', args: {} };
      if (index === 1) return { name: 'inspect_plan', args: { part: 'nodes', nodeIds: f.nodes.map(node => node.id) } };
      if (index === 2) return submission;
      if (index === 3) { assert.match(JSON.stringify(body), /CANON_PLAN_NOT_PROVIDED/); return { name: 'inspect_plan', args: { part: 'links', chapterFrom: 3, limit: 16 } }; }
      assert.ok(JSON.stringify(body).includes(hashNarrativeValue(f.link))); return submission;
    }, f.memory);
    try { assert.deepEqual(await a.provider.futureReplan(f.ctx, signal()), f.value); } finally { await a.drain(); a.verify(); }
    assert.equal(a.requests.length, 5); assert.deepEqual(f.executed.map(item => item.args.part), ['nodes', 'links']);
  });

  test(`${runtime} mismatched future request and non-v7 scope fail before inference`, async t => {
    for (const change of [f => { f.ctx.planning.request.attempt = 2; }, f => { f.ctx.retrieval.recipeVersion = 'canon-read-v6'; },
      f => { f.manifest.scope.planningAmendment.originReceiptId = 'another-receipt'; }]) {
      const f = fixture(); change(f);
      const a = await adapter(t, runtime, () => { throw new Error('Invalid host envelope must not make an upstream request.'); }, f.memory);
      try { await assert.rejects(a.provider.futureReplan(f.ctx, signal()), error => ['INVALID_INPUT', 'INVALID_REQUEST'].includes(error.code)); }
      finally { await a.drain(); a.verify(); }
      assert.equal(a.requests.length, 0);
    }
  });

  test(`${runtime} rejects malformed future coverage from raw wire without accepting a repaired SDK value`, async t => {
    const f = fixture(); f.value.coverage.review.afterAcceptedCodePoints = 20001;
    const a = await adapter(t, runtime, (_body, index) => index === 0 ? { name: 'read_context', args: {} } : { name: 'submit_plan', args: f.value }, f.memory);
    try { await assert.rejects(a.provider.futureReplan(f.ctx, signal()), error => ['INVALID_INPUT', 'PROTOCOL_ERROR'].includes(error.code)); }
    finally { await a.drain(); a.verify(); }
    assert.equal(a.requests.length, 2); assert.deepEqual(a.receipts[0].calls[0].payload, f.value);
  });

  test(`${runtime} v7 changed actor binding still needs consumed author-network lookup`, async t => {
    const f = fixture(), record = { id: 'established-courier', version: 1, hash: hashText('沈澄是邮差'), candidateId: 'accepted-first', recordedChapter: 1,
      operation: 'create', status: 'active', content: { kind: 'entity', entityType: 'person', name: '沈澄', aliases: [], description: '已登场的邮差。', identity: 'established' },
      evidence: [{ revisionId: 'accepted-first', start: 0, end: 2, quote: '邮差' }], reason: null, previous: null };
    f.value.patch.upsertNodes[0].node.actors = [{ id: 'courier', desire: '找到信件', identity: { kind: 'entity', target: { id: record.id, version: record.version, hash: record.hash } } }];
    const memory = { provided: f.memory.provided, async execute(scopeId, callId, name, args, active) {
      if (name === 'inspect_plan') return f.memory.execute(scopeId, callId, name, args, active);
      assert.equal(name, 'search_network'); assert.deepEqual(args, { objectIds: [record.id] }); f.manifest.networkRecords = [record];
      return { text: JSON.stringify({ network: { version: 1, items: [{ record, support: { status: 'not-applicable' } }] } }) };
    } };
    const submission = { name: 'submit_plan', args: f.value };
    const a = await adapter(t, runtime, (body, index) => {
      if (index === 0) return { name: 'read_context', args: {} };
      if (index === 1) return { name: 'inspect_plan', args: { part: 'nodes', chapterFrom: 3 } };
      if (index === 2) return submission;
      if (index === 3) { assert.match(JSON.stringify(body), /CANON_IDENTITY_NOT_PROVIDED/); return [{ name: 'search_network', args: { objectIds: [record.id] } }, submission]; }
      assert.match(JSON.stringify(body), /下一模型轮|later model request/); return submission;
    }, memory);
    try { assert.deepEqual(await a.provider.futureReplan(f.ctx, signal()), f.value); } finally { await a.drain(); a.verify(); }
    assert.equal(a.requests.length, 5);
  });

  test(`${runtime} scene writer never receives future-edit or network tools`, async t => {
    const f = fixture(); delete f.ctx.planning;
    f.manifest.scope.operation = 'draft'; f.manifest.scope.recipeVersion = 'canon-read-v5';
    f.manifest.scope.audience = { kind: 'scenes', sceneIds: ['scene-3'] };
    delete f.manifest.scope.planningRequestHash; delete f.manifest.scope.planningAmendment;
    f.ctx.retrieval = retrievalContext(f.manifest.scope, 0);
    const a = await adapter(t, runtime, (body, index) => {
      assert.deepEqual(tools(body).map(tool => tool.name).sort(), ['read_context', 'read_canon_source', 'search_canon', 'submit_text'].sort());
      return index === 0 ? { name: 'read_context', args: {} } : { name: 'submit_text', args: { text: '她在桥头停了片刻。' } };
    }, f.memory);
    try { assert.equal(await a.provider.draft(f.ctx, signal()), '她在桥头停了片刻。'); } finally { await a.drain(); a.verify(); }
  });
}

test('API future amendments cannot use a partial large-node fragment as node authority', async t => {
  const f = fixture(), target = f.nodes.find(node => node.id === 'scene-3');
  target.intent = '𠮷'.repeat(3990); const serialized = JSON.stringify(target), points = [...serialized], hash = hashNarrativeValue(target);
  f.value.patch.upsertNodes[0].expectedHash = hash;
  f.ctx.planning.request.sourcePlanHash = hashNarrativeValue({ nodes: f.nodes, links: [f.link] }); f.rebind();
  const memory = { provided: f.memory.provided, async execute(_scopeId, _callId, name, args) {
    assert.equal(name, 'inspect_plan'); assert.equal(args.part, 'node-source'); assert.equal(args.nodeId, target.id);
    const start = args.start, end = Math.min(points.length, start + args.limit);
    if (end === points.length) f.manifest.planNodes = structuredClone(f.nodes);
    return { text: JSON.stringify({ futurePlan: { version: 1, revision: 1, nodes: [], links: [],
      fragment: { nodeId: target.id, hash, start, end, total: points.length, text: points.slice(start, end).join(''), protected: false, protectionCount: 0, protection: [] } } }) };
  } };
  const submission = { name: 'submit_plan', args: f.value };
  const a = await adapter(t, 'API', (body, index) => {
    if (index === 0) return { name: 'read_context', args: {} };
    if (index === 1) return { name: 'inspect_plan', args: { part: 'node-source', nodeId: target.id, start: 0, limit: 4000 } };
    if (index === 2) { assert.equal(f.manifest.planNodes.length, 0); return submission; }
    if (index === 3) { assert.match(JSON.stringify(body), /CANON_PLAN_NOT_PROVIDED/); return { name: 'inspect_plan', args: { part: 'node-source', nodeId: target.id, start: 4000, limit: 4000 } }; }
    return submission;
  }, memory);
  try { assert.deepEqual(await a.provider.futureReplan(f.ctx, signal()), f.value); } finally { await a.drain(); a.verify(); }
  assert.equal(a.requests.length, 5);
});
