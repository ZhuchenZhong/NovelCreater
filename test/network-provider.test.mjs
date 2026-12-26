import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { createAssistantMessageEventStream, getCurrentTools } from '@earendil-works/pi-ai';
import { Value } from 'typebox/value';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { CopilotLiteraryProvider } from '../dist/agent/copilot-literary-provider.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { createLiteraryCanonAccess, canonToolsFor } from '../dist/agent/canon-tools.js';
import { buildChatGptRequest, validChatGptToolEvent } from '../dist/agent/chatgpt-request-policy.js';
import { NovelStore } from '../dist/core/store.js';
import { hashPolicy, hashText } from '../dist/core/domain.js';
import { DEFAULT_POLICY } from '../dist/core/types.js';
import { CANON_READ_LIMITS } from '../dist/canon/types.js';
import { modelReviewSchema, strictReviewSchema } from '../dist/agent/review-schema.js';
import { assistant, calls, call, results, fixtureModel, deferred } from './helpers/pi-stream.mjs';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { createChatGptConnection } from '../dist/agent/chatgpt-connection.js';
import { retrievalContext } from '../dist/agent/canon-seed.js';
import * as networkFixture from './helpers/network-agent-fixture.mjs';

// Real installed Pi/native Copilot tool loops and production SQLite. Messages are
// synthetic model replies: these tests do not judge extraction or literary quality.
const signal = () => new AbortController().signal;
const read = { name: 'read_context', args: {} }, search = (args = {}) => ({ name: 'search_network', args });
const submit = args => ({ name: 'submit_review', args });
const span = candidate => ({ revisionId: candidate.id, start: 0, end: [...candidate.text].length, quote: candidate.text });
const target = record => ({ id: record.id, version: record.version, hash: record.hash });
const passed = proposedDelta => ({ status: 'pass', issues: [], summary: '合成协议报告，不是模型文学验收。', ...(proposedDelta ? { proposedDelta } : {}) });
const envelope = (operations = []) => ({ version: 3, state: { upsert: [], remove: [] }, network: { operations } });
const entity = { kind: 'entity', entityType: 'person', name: '沈澄', description: '河工；同名者另有其人。', aliases: [], identity: 'established' };

function fixture(operation = 'review', recipeVersion = 'canon-read-v4') {
  const policy = structuredClone(DEFAULT_POLICY), context = { project: { id: 'network-project', title: '渡口', genres: ['现实'], brief: '机制夹具', policy, policyHash: hashPolicy(policy), canonRevision: 1, acceptedChapterCount: 1 }, chapter: 2, canon: { revision: 1, entries: [] }, previousChapters: [] };
  const candidate = { id: 'current', projectId: context.project.id, jobId: 'network-job', chapter: 2, parentId: null, attempt: 0, text: '河工沈澄也叫桥西沈。', baseCanonRevision: 1, policyHash: context.project.policyHash, createdAt: 1 }; candidate.textHash = hashText(candidate.text);
  const scope = { id: 'scope', projectId: context.project.id, jobId: candidate.jobId, operation, checkKind: operation === 'review' ? 'state' : null, chapter: 2, canonRevision: 1, policyHash: context.project.policyHash, planRevision: null, candidateId: operation === 'review' || operation === 'revise' ? candidate.id : null, candidateTextHash: operation === 'review' || operation === 'revise' ? candidate.textHash : null, contextId: null, seed: [], providedSources: [], inputHash: hashText('network-input'), audience: { kind: 'author' }, basisHash: hashText('network-basis'), revisionJobId: null, recipeVersion, createdAt: 1, sealed: false, limits: { ...CANON_READ_LIMITS } };
  context.retrieval = { scopeId: scope.id, basisHash: scope.basisHash, recipeVersion, totalEntries: 0, seedEntries: 0, omittedEntries: 0, limits: scope.limits };
  const record = { id: 'river-worker', version: 1, hash: hashText('original-record'), candidateId: 'old', recordedChapter: 1, operation: 'create', status: 'active', content: entity, evidence: [{ revisionId: 'old', start: 0, end: 2, quote: '河工' }], reason: null, previous: null };
  const manifest = { scope, totalEntries: 0, entries: [], assertions: [], networkRecords: [], windows: [], reads: [] }, executed = [];
  const memory = { provided: () => structuredClone(manifest), async execute(scopeId, callId, name, args, active) {
    active.throwIfAborted(); assert.equal(scopeId, scope.id); assert.equal(name, 'search_network'); executed.push({ callId, args }); manifest.networkRecords = [record];
    return { text: JSON.stringify({ scopeId, basisHash: scope.basisHash, readId: `read-${executed.length}`, resultHash: hashText(callId), entries: [], skipped: [], incomplete: false, truncated: false, nextCursor: null, network: { version: 1, items: [{ record, support: { status: 'not-applicable' } }] } }) };
  } };
  const amended = passed(envelope([{ op: 'amend', target: target(record), content: { ...entity, aliases: ['桥西沈'] }, reason: '当章明确称呼。', evidence: [span(candidate)] }]));
  return { context, candidate, manifest, memory, record, executed, amended };
}

function runtimeProvider(runtime, step, options = {}) {
  const requests = [], failures = [], reservations = [], outcomes = [];
  const inspect = (toolResults, tools, transcript) => {
    const view = { results: toolResults, tools, transcript, index: requests.length }; requests.push(view);
    assert.ok(requests.length <= 40, 'bounded synthetic model dialogue'); return step(view);
  };
  if (runtime === 'Pi') {
    const streamFn = (_model, transcript) => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(async () => { try {
        const result = await inspect(results(transcript).map(item => ({ name: item.toolName, text: item.content[0].text })), getCurrentTools(transcript.messages), transcript);
        const message = calls(...(Array.isArray(result) ? result : [result]).map((item, i) => call(`call-${requests.length}-${i}`, item.name, item.args)));
        stream.push({ type: 'done', reason: 'toolUse', message }); stream.end();
      } catch (error) { failures.push(error); const message = assistant([], 'error', 'fixture failed'); stream.push({ type: 'error', reason: 'error', error: message }); stream.end(); } }); return stream;
    };
    const provider = new PiLiteraryProvider({ model: fixtureModel, streamFn, ...options });
    return { provider, requests, reservations, outcomes, drain: async () => {}, verify: () => { if (failures.length) throw failures[0]; } };
  }
  const provider = new CopilotLiteraryProvider({ modelId: 'gpt-4.1', accountId: 'synthetic-network', experimental: true, timeoutMs: 15_000,
    authorization: { async useAccessToken(_id, operation, active = signal()) { active.throwIfAborted(); return operation('synthetic-token', active, { expiresAt: null }); } },
    hooks: { async beforeRequest() { const id = `request-${reservations.length}`; reservations.push(id); return id; }, async afterRequest(id, outcome) { outcomes.push({ id, outcome }); } }, ...options,
    testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic' }, fetch: async (_url, init) => {
      try { const body = JSON.parse(init.body), toolCalls = new Map(body.messages.flatMap(item => item.tool_calls ?? []).map(item => [item.id, item.function.name]));
        const result = await inspect(body.messages.filter(item => item.role === 'tool').map(item => ({ name: toolCalls.get(item.tool_call_id), text: item.content })), body.tools.map(item => item.function), body);
        return Response.json({ id: 'network-fixture', model: 'gpt-4.1', object: 'chat.completion', created: 1, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: (Array.isArray(result) ? result : [result]).map((item, i) => ({ id: `call-${requests.length}-${i}`, type: 'function', function: { name: item.name, arguments: JSON.stringify(item.args) } })) } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } });
      } catch (error) { failures.push(error); throw error; }
    } },
  });
  return { provider, requests, reservations, outcomes, drain: () => provider.drain(), verify: () => { if (failures.length) throw failures[0]; } };
}

for (const runtime of ['Pi', 'native Copilot']) {
  test(`${runtime}: v4 state rejects a silent legacy downgrade then accepts explicit empty v3`, async () => {
    const f = fixture(), steps = [read, submit(passed({ upsert: [], remove: [] })), view => { assert.match(view.results.at(-1).text, /NETWORK_V3_REQUIRED/); return submit(passed(envelope())); }];
    const a = runtimeProvider(runtime, view => typeof steps[view.index] === 'function' ? steps[view.index](view) : steps[view.index], { memory: f.memory });
    assert.deepEqual(await a.provider.review(f.context, f.candidate, 'state', signal()), passed(envelope())); await a.drain(); a.verify(); assert.equal(a.requests.length, 3);
    assert.ok(a.requests[0].tools.some(tool => tool.name === 'search_network')); assert.match(JSON.stringify(a.requests[0].transcript), /同名/);
  });
  test(`${runtime}: guessed old target is recoverably refused, exact search must reach a later turn`, async () => {
    const f = fixture(); const steps = [read, submit(f.amended), view => { assert.match(view.results.at(-1).text, /CANON_NETWORK_NOT_PROVIDED/); return [search({ objectIds: [f.record.id] }), submit(f.amended)]; }, view => { assert.match(view.results.at(-1).text, /下一模型轮|later model request/); assert.equal(f.executed.length, 1); const page = JSON.parse(view.results.find(result => result.name === 'search_network').text); assert.deepEqual(target(page.network.items[0].record), f.amended.proposedDelta.network.operations[0].target); return submit(f.amended); }];
    const a = runtimeProvider(runtime, view => typeof steps[view.index] === 'function' ? steps[view.index](view) : steps[view.index], { memory: f.memory });
    assert.deepEqual(await a.provider.review(f.context, f.candidate, 'state', signal()), f.amended); await a.drain(); a.verify(); assert.equal(a.requests.length, 4);
  });
  test(`${runtime}: no network read channel is advertised during draft and model cannot add scope authority`, async () => {
    const f = fixture('draft'), a = runtimeProvider(runtime, view => { assert.equal(view.tools.some(tool => tool.name === 'search_network'), false); return view.index === 0 ? read : { name: 'submit_text', args: { text: '河岸起风。' } }; }, { memory: f.memory });
    assert.equal(await a.provider.draft(f.context, signal()), '河岸起风。'); await a.drain(); a.verify();
    const review = fixture(), b = runtimeProvider(runtime, view => view.index === 0 ? read : search({ scopeId: 'other', objectIds: ['other'] }), { memory: review.memory });
    await assert.rejects(b.provider.review(review.context, review.candidate, 'state', signal()), error => ['INVALID_INPUT', 'PROTOCOL_ERROR'].includes(error.code)); await b.drain(); b.verify(); assert.equal(review.executed.length, 0);
  });
  test(`${runtime}: author network revision source is rejected before draft or revise makes any request`, async () => {
    for (const operation of ['draft', 'revise']) {
      const f = fixture(operation);
      f.context.networkRevision = { purpose: 'historical-editing-reference', sourceHash: hashText('author-only-source'), capturedCanonRevision: 1,
        capturedThroughChapter: 1, target: target(f.record), reference: { record: f.record, hiddenToWriter: 'AUTHOR_REFERENCE_MUST_NOT_REACH_WRITER' } };
      const adapter = runtimeProvider(runtime, () => { assert.fail('No model request may receive an author-only graph reference.'); }, { memory: f.memory });
      const result = operation === 'draft' ? adapter.provider.draft(f.context, signal()) : adapter.provider.revise(f.context, f.candidate, [], signal());
      await assert.rejects(result, error => error.code === (runtime === 'Pi' ? 'INVALID_INPUT' : 'INVALID_REQUEST'));
      await adapter.drain(); adapter.verify();
      assert.equal(adapter.requests.length, 0); assert.equal(adapter.reservations.length, 0); assert.equal(adapter.outcomes.length, 0); assert.equal(f.executed.length, 0);
    }
  });
  test(`${runtime}: a cancelled network result cannot be used by a later submission`, async () => {
    const f = fixture(), entered = deferred(), release = deferred(), stop = new AbortController();
    f.memory.execute = async (_scope, _call, _name, _args, active) => { entered.resolve(); await release.promise; assert.equal(active.aborted, true); return { text: 'LATE_NETWORK_RECORD' }; };
    const a = runtimeProvider(runtime, view => view.index === 0 ? read : search(), { memory: f.memory });
    const pending = a.provider.review(f.context, f.candidate, 'state', stop.signal), rejected = assert.rejects(pending, error => ['ABORTED', 'CANCELLED'].includes(error.code));
    await entered.promise; stop.abort(); release.resolve(); await rejected; await a.drain(); a.verify(); assert.equal(a.requests.length, 2);
  });
  test(`${runtime}: unscoped legacy use still accepts its original v1 report`, async () => {
    const f = fixture(); delete f.context.retrieval; const report = passed({ upsert: [], remove: [] });
    const a = runtimeProvider(runtime, view => view.index === 0 ? read : submit(report)); assert.deepEqual(await a.provider.review(f.context, f.candidate, 'state', signal()), report); await a.drain(); a.verify();
  });
  test(`${runtime}: the actual compact review advertisement fits the original input budget`, async () => {
    const f = fixture(), report = passed(envelope());
    const a = runtimeProvider(runtime, view => view.index === 0 ? read : submit(report), { memory: f.memory, maxInputChars: 50_000 });
    assert.deepEqual(await a.provider.review(f.context, f.candidate, 'state', signal()), report); await a.drain(); a.verify();
    assert.equal(a.requests.length, 2);
    const measurements = a.requests.map(view => {
      const schema = view.tools.find(tool => tool.name === 'submit_review').parameters;
      const schemaChars = [...JSON.stringify(schema)].length, requestChars = [...JSON.stringify(view.transcript)].length;
      assert.ok(schemaChars < 35_000); assert.ok(requestChars < 50_000);
      assert.match(JSON.stringify(schema), /Use only fields of the selected variant/);
      assert.equal(JSON.stringify(schema).includes('"$ref"'), false);
      return { request: view.index + 1, advertisedSchemaChars: schemaChars, requestChars };
    });
    const root = resolve('.test-runs/network-agent'); mkdirSync(root, { recursive: true });
    const directory = mkdtempSync(join(root, runtime === 'Pi' ? 'pi-schema-' : 'copilot-schema-'));
    writeFileSync(join(directory, 'result.json'), JSON.stringify({ runtime, status: 'passed', source: runtime === 'Pi' ? 'Real Pi stream input' : 'Real native Copilot intercepted HTTP body',
      strictHostSchemaChars: [...JSON.stringify(strictReviewSchema)].length, configuredInputCap: 50_000, measurements,
      boundary: 'Synthetic replies; no external inference or extraction-quality conclusion.' }, null, 2));
  });
  test(`${runtime}: strict raw batch validation still rejects compact-only combinations before any read executes`, async t => {
    const shapes = f => {
      const evidence = [span(f.candidate)], temporalTarget = { assertionId: 'a', interpretationVersion: 1, interpretationHash: hashText('a') };
      const point = { kind: 'point', frame: { worldId: '渡口', axisId: '钟', coordinateSystem: '钟响顺序' }, expression: '第二声', at: 2, evidence };
      const content = time => ({ entry: { id: 'a', layer: 'fact', subject: '钥匙', value: '归还', evidence }, nature: 'event', time });
      const temporal = operation => passed({ version: 3, state: { version: 2, operations: [operation] }, network: { operations: [] } });
      const create = content => passed(envelope([{ op: 'create', key: 'new', content, evidence }]));
      const progress = { kind: 'progress', storyline: { kind: 'new', key: 'line' }, events: [], summary: '借还', support: { kind: 'operation-result', index: 0 } };
      return [
        ['temporal assert mixed with amend target', temporal({ op: 'assert', key: 'a', target: temporalTarget, content: content(point), activate: false, evidence }), true],
        ['temporal point with interval-only field', temporal({ op: 'assert', key: 'a', content: content({ ...point, until: 4 }), activate: false, evidence }), true],
        ['temporal interval missing its boundary', temporal({ op: 'assert', key: 'a', content: content({ kind: 'interval', frame: point.frame, expression: point.expression, from: 1, evidence }), activate: false, evidence }), true],
        ['network create mixed with amend target', passed(envelope([{ op: 'create', key: 'new', target: target(f.record), content: entity, evidence }])), true],
        ['progress advance without change', create({ ...progress, activity: 'advance' }), true],
        ['progress mention with forbidden change', create({ ...progress, activity: 'mention', change: '假推进' }), true],
        ['progress defer without reason', create({ ...progress, activity: 'defer' }), true],
        ['reference mixes new key and existing target', create({ kind: 'relation', from: { kind: 'new', key: 'x', target: target(f.record) }, to: { kind: 'existing', target: target(f.record) }, predicate: '交还', support: progress.support }), true],
        ['hidden nested authority', create({ ...entity, projectId: 'foreign' }), false],
      ];
    };
    for (let index = 0; index < shapes(fixture()).length; index++) await t.test(shapes(fixture())[index][0], async () => {
      const f = fixture(), [, report, compactAccepts] = shapes(f)[index];
      assert.equal(Value.Check(modelReviewSchema, report), compactAccepts); assert.equal(Value.Check(strictReviewSchema, report), false);
      const a = runtimeProvider(runtime, view => view.index === 0 ? read : [search(), submit(report)], { memory: f.memory });
      await assert.rejects(a.provider.review(f.context, f.candidate, 'state', signal()), error => ['INVALID_INPUT', 'PROTOCOL_ERROR'].includes(error.code));
      await a.drain(); a.verify(); assert.equal(a.requests.length, 2); assert.equal(f.executed.length, 0);
    });
  });
}

test('ChatGPT namespace permits search_network and its replay but rejects a foreign namespace', () => {
  const request = buildChatGptRequest({ model: 'fixture', input: [{ type: 'function_call', call_id: 'n1', name: 'search_network', arguments: '{}' }, { type: 'function_call_output', call_id: 'n1', output: '{"network":{"items":[]}}' }], tools: [{ type: 'function', name: 'search_network', parameters: canonToolsFor('review').find(tool => tool.name === 'search_network').parameters }] }, 'fixture');
  assert.equal(request.tools[0].tools[0].name, 'search_network'); assert.equal(request.input[0].namespace, 'novel'); assert.equal(request.input[1].call_id, 'n1');
  assert.equal(validChatGptToolEvent({ type: 'response.output_item.done', item: { type: 'function_call', namespace: 'novel', name: 'search_network' } }), true);
  assert.equal(validChatGptToolEvent({ type: 'response.output_item.done', item: { type: 'function_call', namespace: 'foreign', name: 'search_network' } }), false);
  assert.equal(canonToolsFor('review', { kind: 'scenes', sceneIds: ['s'] }).some(tool => tool.name === 'search_network'), false);
});

const texts = ['河工沈澄把铜钥匙借给医生沈澄。两人只是同名，钥匙明日交还。', '医生沈澄（诊所的人都叫她小沈）把铜钥匙还给河工沈澄。旧借用结束，归还记录写入交接簿。'];
/** Actual Responses HTTP for API and ChatGPT's namespaced transport. Only token
 * issuance/model replies are synthetic; production Pi/tool/Store paths execute. */
async function fragmentHttpRuntime(t, route, step, hooks, memory) {
  const failures = [], requests = [];
  const server = createServer(async (request, response) => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      assert.equal(request.url, '/v1/responses'); assert.equal(request.headers.authorization, 'Bearer synthetic-fragment-token');
      const names = new Map(body.input.filter(item => item.type === 'function_call').map(item => [item.call_id, item.name]));
      if (route === 'ChatGPT') {
        assert.equal(body.tools[0].name, 'novel');
        for (const item of body.input.filter(item => item.type === 'function_call')) assert.equal(item.namespace, 'novel');
      }
      const index = requests.length; requests.push(body);
      const requested = step({ index, results: body.input.filter(item => item.type === 'function_call_output').map(item => ({ name: names.get(item.call_id), text: item.output })) });
      const batch = Array.isArray(requested) ? requested : [requested];
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = value => response.write(`data: ${JSON.stringify(value)}\n\n`), id = `fragment-response-${index}`, output = [];
      event({ type: 'response.created', response: { id, status: 'in_progress', output: [] } });
      for (const [slot, item] of batch.entries()) {
        const opened = { type: 'function_call', id: `fc-${index}-${slot}`, call_id: `call-${index}-${slot}`, name: item.name,
          ...(route === 'ChatGPT' ? { namespace: 'novel' } : {}), arguments: '', status: 'in_progress' };
        event({ type: 'response.output_item.added', output_index: slot, item: opened });
        const args = JSON.stringify(item.args), finished = { ...opened, arguments: args, status: 'completed' }; output.push(finished);
        event({ type: 'response.function_call_arguments.delta', output_index: slot, item_id: opened.id, delta: args });
        event({ type: 'response.function_call_arguments.done', output_index: slot, item_id: opened.id, arguments: args });
        event({ type: 'response.output_item.done', output_index: slot, item: finished });
      }
      event({ type: 'response.completed', response: { id, status: 'completed', output, usage: { input_tokens: 7, output_tokens: 3, total_tokens: 10 } } });
      response.end();
    } catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const connection = route === 'ChatGPT'
    ? createChatGptConnection({ id: 'fragment-fixture', registrationId: 'fragment_fixture', modelId: 'gpt-4.1' },
      { async useAccessToken(_id, operation, active = signal()) { active.throwIfAborted(); return operation('synthetic-fragment-token', active); } },
      { hooks, timeoutMs: 15_000, createTransport(profile, token, options) { return createApiConnection({ ...profile, baseUrl }, token, options); } })
    : createApiConnection({ id: 'fragment-fixture', protocol: 'openai-responses', baseUrl, modelId: 'gpt-4.1' }, 'synthetic-fragment-token', { hooks, timeoutMs: 15_000 });
  return { provider: new PiLiteraryProvider({ ...connection, memory }), requests, drain: () => connection.drain(), verify: () => { if (failures.length) throw failures[0]; } };
}

for (const route of ['API', 'ChatGPT', 'native Copilot']) test(`${route}: real multi-turn fragmented network record grants amendment only after complete delivery`, async t => {
  const f = networkFixture.fixture(t, 2), first = networkFixture.candidate(f, '𠮷砂在名录末页留下了铜铃的旧称。');
  networkFixture.accept(f, first, networkFixture.envelope([networkFixture.create(first, 'large', networkFixture.entity('铜铃名录', 'item', { description: `${'录'.repeat(7850)}𠮷砂尾标` }))]));
  const record = networkFixture.records(f)[0], candidate = networkFixture.candidate(f, '核对完整名录后，记录员将铜铃的说明缩为“渡口旧铃”。');
  const readScope = networkFixture.scope(f), run = f.store.getRunSnapshot(f.p.id, f.job.id);
  const context = { project: run.project, canon: run.canon, chapter: candidate.chapter, previousChapters: [], retrieval: retrievalContext(readScope, run.canon.entries.length) };
  const proposal = passed(networkFixture.envelope([networkFixture.amend(candidate, record, { ...record.content, description: '渡口旧铃。' })]));
  let attemptedEarly = false, batchedFinal = false, readPages = [];
  const step = view => {
    assert.ok(view.index < 12, 'Keep the existing model-turn limit.');
    if (!view.results.some(item => item.name === 'read_context')) return read;
    const pages = view.results.filter(item => item.name === 'search_network').map(item => JSON.parse(item.text));
    if (!pages.length) return search({ objectIds: [record.id] });
    assert.equal(pages[0].network.version, 1); assert.ok(pages[0].skipped.length); assert.equal(pages[0].network.items.length, 0);
    if (!attemptedEarly) { attemptedEarly = true; assert.deepEqual(networkFixture.manifest(f, readScope).networkRecords, []); return submit(proposal); }
    readPages = pages.filter(page => page.network.version === 2);
    if (!readPages.length) {
      assert.match(view.results.at(-1).text, /CANON_NETWORK_NOT_PROVIDED/);
      return search({ part: 'record-source', objectId: record.id, start: 0, limit: 4000 });
    }
    const last = readPages.at(-1).network.fragment;
    if (last.end < last.total) {
      assert.deepEqual(networkFixture.manifest(f, readScope).networkRecords, []);
      const next = search({ part: 'record-source', objectId: record.id, start: last.end, limit: 4000 });
      if (last.total - last.end <= 4000) { batchedFinal = true; return [next, submit(proposal)]; }
      return next;
    }
    assert.ok(batchedFinal); assert.match(view.results.at(-1).text, /下一模型轮|later model request/);
    assert.deepEqual(JSON.parse(readPages.map(page => page.network.fragment.text).join('')).record, record);
    assert.ok(readPages.map(page => page.network.fragment.text).join('').includes('𠮷砂尾标'));
    assert.deepEqual(networkFixture.manifest(f, readScope).networkRecords, [record]);
    return submit(proposal);
  };
  const hooks = { async beforeRequest() { return f.store.beginModelRequest(f.lease, { connectionId: 'fragment-fixture', modelId: 'gpt-4.1', protocol: route === 'native Copilot' ? 'copilot-sdk' : 'openai-responses' }).id; },
    async afterRequest(id, outcome) { f.store.finishModelRequest(f.lease, id, outcome); } };
  const memory = createLiteraryCanonAccess(f.store, f.lease);
  const adapter = route === 'native Copilot' ? runtimeProvider(route, step, { memory, hooks }) : await fragmentHttpRuntime(t, route, step, hooks, memory);
  const result = await adapter.provider.review(context, candidate, 'state', signal()); await adapter.drain(); adapter.verify();
  assert.deepEqual(result, proposal); assert.ok(readPages.length >= 3);
  networkFixture.accept(f, candidate, result.proposedDelta, readScope);
  const updated = networkFixture.records(f)[0]; assert.equal(updated.version, 2); assert.equal(updated.content.description, '渡口旧铃。');
  assert.deepEqual(networkFixture.records(f, 1), [record]);
  const requests = f.store.listModelRequests(f.p.id, f.job.id); assert.equal(requests.length, adapter.requests.length);
  assert.ok(requests.every(item => item.status === 'settled' && item.outcome.usage.status === 'known'));
  const archive = f.store.exportProjectBackup(f.p.id), restored = f.open(`fragment-${route.replaceAll(' ', '-')}.sqlite`);
  restored.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(restored.getCanonReadManifest(f.p.id, readScope.id).networkRecords, [record]);
  assert.deepEqual(restored.getStoryNetwork(f.p.id), f.store.getStoryNetwork(f.p.id));
});

function chapterProposal(candidate, records) {
  const evidence = [span(candidate)], ref = key => ({ kind: 'new', key }), existing = record => ({ kind: 'existing', target: target(record) });
  const support = { kind: 'operation-result', index: 0 }, create = (key, content) => ({ op: 'create', key, content, evidence });
  const state = { version: 2, operations: [{ op: 'assert', key: candidate.chapter === 1 ? 'loan' : 'returned', activate: false, evidence, content: { entry: { id: `key-event-${candidate.chapter}`, layer: 'fact', subject: '铜钥匙', value: candidate.text, evidence }, nature: 'event', time: { kind: 'point', frame: { worldId: '渡口', axisId: '交接', coordinateSystem: '原文交接先后顺序。' }, at: candidate.chapter, expression: candidate.text, evidence } } }] };
  const operations = candidate.chapter === 1 ? [
    create('worker', entity), create('doctor', { ...entity, description: '医生；同名者是河工。' }), create('key', { ...entity, entityType: 'item', name: '铜钥匙', description: '借还的铜钥匙。' }),
    create('line', { kind: 'storyline', storylineType: 'subplot', name: '钥匙借还', summary: '完成借用与归还', participants: [ref('worker'), ref('doctor')] }),
    create('loan-edge', { kind: 'relation', from: ref('worker'), to: ref('doctor'), predicate: '借出铜钥匙', support }),
    create('loan-progress', { kind: 'progress', storyline: ref('line'), events: [], activity: 'advance', summary: '钥匙借出', change: '医生拿到钥匙。', support }),
  ] : (() => {
    const doctor = records.find(item => item.content.kind === 'entity' && item.content.description.startsWith('医生')), worker = records.find(item => item.content.kind === 'entity' && item.content.description.startsWith('河工')), line = records.find(item => item.content.kind === 'storyline');
    assert.ok(doctor && worker && line); return [
      { op: 'amend', target: target(doctor), content: { ...doctor.content, aliases: ['小沈'] }, reason: '本章给出诊所称呼。', evidence },
      create('return-edge', { kind: 'relation', from: existing(doctor), to: existing(worker), predicate: '归还铜钥匙', support }),
      create('return-progress', { kind: 'progress', storyline: existing(line), events: [], activity: 'payoff', summary: '钥匙归还', change: '河工收回钥匙，借用结束。', support }),
    ];
  })();
  return passed({ version: 3, state, network: { operations } });
}

for (const runtime of ['Pi', 'native Copilot']) test(`${runtime}: production worker creates, queries and amends a two-chapter network through real runtime tools`, async t => {
  const root = resolve('.test-runs/network-agent'); mkdirSync(root, { recursive: true }); const directory = mkdtempSync(join(root, runtime === 'Pi' ? 'pi-' : 'copilot-'));
  const store = new NovelStore(join(directory, 'novels.sqlite')); t.after(() => store.close());
  const project = store.createProject({ title: '渡口两个沈澄', genres: ['现实'], brief: '两章人工脚本，验证自动维护机制，不代表真实模型抽取。' }), job = store.createJob(project.id, 2, { planningMode: 'legacy', connectionId: 'network-fixture' });
  const adapters = [];
  const worker = new ChapterWorker(store, lease => {
    const adapter = runtimeProvider(runtime, view => {
      const contextResult = view.results.find(result => result.name === 'read_context'); if (!contextResult) return read;
      const input = JSON.parse(contextResult.text); assert.equal(input.context.project.id, project.id);
      if (input.operation === 'draft') { assert.equal(input.context.retrieval.network, undefined); assert.equal(view.tools.some(tool => tool.name === 'search_network'), false); return { name: 'submit_text', args: { text: texts[input.context.chapter - 1] } }; }
      assert.equal(input.operation, 'review'); if (input.kind !== 'state') return submit(passed());
      assert.equal(input.context.retrieval.recipeVersion, 'canon-read-v5'); assert.equal(input.context.retrieval.network.initialRecords, 0);
      const network = view.results.find(result => result.name === 'search_network'); if (!network) return search({ status: 'all' });
      const page = JSON.parse(network.text); assert.equal(page.network.version, 1); assert.equal(page.nextCursor, null);
      if (input.context.chapter === 1) assert.equal(page.network.items.length, 0);
      if (input.context.chapter === 2 && !view.results.some(result => result.name === 'read_canon_source')) {
        const proof = page.network.items[0].record.evidence[0]; return { name: 'read_canon_source', args: { revisionId: proof.revisionId, start: proof.start, limit: proof.end - proof.start } };
      }
      if (input.context.chapter === 2) assert.equal(JSON.parse(view.results.find(result => result.name === 'read_canon_source').text).text, texts[0]);
      return submit(chapterProposal(input.candidate, page.network.items.map(item => item.record)));
    }, { memory: createLiteraryCanonAccess(store, lease), ...(runtime === 'native Copilot' ? { hooks: { async beforeRequest() { return store.beginModelRequest(lease, { connectionId: 'network-fixture', modelId: 'gpt-4.1', protocol: 'copilot-sdk' }).id; }, async afterRequest(id, outcome) { store.finishModelRequest(lease, id, outcome); } } } : {}) });
    adapters.push(adapter); return adapter.provider;
  });
  const result = await worker.run(project.id, job.id); for (const adapter of adapters) { await adapter.drain(); adapter.verify(); }
  assert.equal(result.status, 'completed', result.reason); assert.equal(store.listAccepted(project.id).length, 2);
  const state = store.getStoryNetwork(project.id), people = state.records.filter(record => record.content.kind === 'entity' && record.content.name === '沈澄');
  assert.equal(people.length, 2); assert.notEqual(people[0].id, people[1].id); const doctor = people.find(record => record.content.aliases.includes('小沈')); assert.equal(doctor.version, 2);
  assert.equal(state.records.filter(record => record.content.kind === 'relation').length, 2); assert.equal(state.records.filter(record => record.content.kind === 'progress').length, 2);
  const scopes = store.listCanonReadScopes(project.id, job.id); assert.equal(scopes.filter(scope => scope.checkKind === 'state').length, 2);
  const manifests = scopes.filter(scope => scope.checkKind === 'state').map(scope => store.getCanonReadManifest(project.id, scope.id));
  assert.equal(manifests.every(manifest => manifest.scope.sealed), true); assert.equal(manifests.find(manifest => manifest.scope.chapter === 2).networkRecords.length, 6);
  assert.ok(manifests.find(manifest => manifest.scope.chapter === 2).assertions.length > 0);
  const modelRequests = store.listModelRequests(project.id, job.id); if (runtime === 'native Copilot') { assert.equal(modelRequests.length, adapters.reduce((sum, adapter) => sum + adapter.requests.length, 0)); assert.ok(modelRequests.every(request => request.status === 'settled')); }
  writeFileSync(join(directory, 'result.json'), JSON.stringify({ status: 'passed', runtime, chapters: 2, entitiesNamedShen: people.map(record => ({ id: record.id, version: record.version })), records: state.records.length, scopedReads: manifests.map(manifest => ({ chapter: manifest.scope.chapter, networkRecords: manifest.networkRecords.length, reads: manifest.reads.length, sealed: manifest.scope.sealed })), runtimeRequests: adapters.reduce((sum, adapter) => sum + adapter.requests.length, 0), ledgerRequests: modelRequests.length, limitation: 'Synthetic model replies over genuine installed runtimes and SQLite; no real inference or literary acceptance.' }, null, 2));
});
