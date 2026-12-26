import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { access } from 'node:fs/promises';
import { PiBookReviewOperationProvider } from '../dist/agent/pi-book-reviewer.js';
import { CopilotBookReviewOperationProvider } from '../dist/agent/copilot-book-reviewer.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { createChatGptConnection } from '../dist/agent/chatgpt-connection.js';
import { bookSourceReviewOperation, bookSourceReviewOperationFor, bookSourceReviewV2Operation } from '../dist/agent/book-source-review-operation.js';
import { collectBookSourceReviewCandidates, collectBookSourceReviewV2FreshCandidates, buildBookSourceReviewV2Input,
  compileBookSourceCandidateRecords, compileBookSourceReviewCandidatePage } from '../dist/book-closure/source-review-domain.js';
import { compileBookSourceCandidateSet, compileBookSourceCandidateCommitment } from '../dist/book-closure/source-candidate-domain.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { validateBookReviewWire } from '../dist/agent/book-review-wire.js';
import { stopCopilotRuntime } from '../dist/agent/copilot-runtime-compat.js';
import { sourceInput, submission, nextInput } from './helpers/book-source-review-domain-fixture.mjs';
import { sourceSubmission } from './helpers/book-source-review-fixture.mjs';

const signal = () => new AbortController().signal;
function input(purpose, version = 'v1') {
  const legacy = sourceInput();
  if (version === 'v1') return purpose === 'source-part' ? legacy : nextInput(legacy, submission(legacy), purpose);
  const scope = { ...legacy.scope, version: 'book-source-review-scope-v2', projectId: 'source-project', candidatePage: null };
  const basis = { projectId: scope.projectId, taskId: scope.taskId, runId: scope.runId, basisHash: scope.basisHash,
    inventoryHash: scope.inventoryHash, physicalInventoryHash: scope.physicalInventoryHash, manifestHash: scope.manifestHash,
    sourceId: scope.source.itemId, sourceHash: scope.source.contentHash };
  const part = buildBookSourceReviewV2Input({ ...scope, candidateSet: compileBookSourceCandidateCommitment(basis, []) });
  if (purpose === 'source-part') return part;
  const output = sourceSubmission(part, { propose: true }), records = compileBookSourceCandidateRecords(part, output,
    { scopeId: part.scopeId, scopeHash: part.scopeHash, resultId: 'part-result', resultHash: hash(output), requestId: 'part-request' });
  const { commitment, records: ordered } = compileBookSourceCandidateSet(basis, records);
  const dependency = { version: 'book-source-review-projection-v1', resultId: 'part-result', resultHash: hash(output), requestId: 'part-request',
    purpose: 'source-part', status: output.status, summary: output.summary, candidateSet: commitment };
  const page = buildBookSourceReviewV2Input({ ...scope, purpose: 'source-reduce', part: null, candidateSet: commitment,
    dependencies: [dependency], candidatePage: compileBookSourceReviewCandidatePage(commitment, ordered[0], 0, 0) });
  if (purpose === 'source-reduce') return page;
  const reduced = sourceSubmission(page);
  return buildBookSourceReviewV2Input({ ...scope, purpose, part: null, grants: [], candidateSet: commitment,
    dependencies: [{ ...dependency, resultId: 'page-result', resultHash: hash(reduced), requestId: 'page-request',
      purpose: 'source-reduce', summary: reduced.summary }] });
}
const responseFor = value => value.scope.version === 'book-source-review-scope-v2' ? sourceSubmission(value, { propose: true }) : submission(value);
function capture() {
  const deliveries = [], raws = [], events = [], directories = []; let requests = 0;
  return { deliveries, raws, events, directories, hooks: {
    async beforeRequest() { const id = `source-request-${++requests}`; events.push(`reserve:${id}`); return id; },
    async recordDelivery(id, packet, wire) { validateBookReviewWire(wire, packet); deliveries.push({ id, packet, wire }); events.push(`delivery:${id}`); },
    async receiveRaw(id, raw) { raws.push({ id, raw }); events.push(`raw:${id}`); },
    async afterRequest(id, outcome) { events.push(`settle:${id}:${outcome.status}`); },
    async closeRequestAccounting(id) { events.push(`account-close:${id}`); },
    async closeRequestOutput(id) { events.push(`output-close:${id}`); },
  } };
}
async function localServer(t, respond) {
  const failures = [], requests = [];
  const server = createServer((request, response) => { void (async () => {
    try { const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')); requests.push(body); await respond(body, response);
    } catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests, verify() { if (failures.length) throw failures[0]; } };
}
function send(response, route, args) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
  if (route === 'chatgpt') {
    const initial = { id: 'fc-source', call_id: 'source-call', type: 'function_call', name: 'submit_book_synthesis', namespace: 'novel', arguments: '', status: 'in_progress' };
    const final = { ...initial, arguments: args, status: 'completed' };
    event({ type: 'response.created', response: { id: 'source-response', object: 'response', status: 'in_progress', output: [] } });
    event({ type: 'response.output_item.added', output_index: 0, item: initial });
    event({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: initial.id, delta: args });
    event({ type: 'response.function_call_arguments.done', output_index: 0, item_id: initial.id, arguments: args });
    event({ type: 'response.output_item.done', output_index: 0, item: final });
    event({ type: 'response.completed', response: { id: 'source-response', object: 'response', status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 40 } } });
    response.end();
  } else {
    const base = { id: 'source-completion', object: 'chat.completion.chunk', created: 1, model: 'fixture' };
    event({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '原始来源判断。', tool_calls: [{ index: 0, id: 'source-call', type: 'function',
      function: { name: 'submit_book_synthesis', arguments: args } }] }, finish_reason: null }] });
    event({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } });
    response.end('data: [DONE]\n\n');
  }
}
function inspectTools(body, route, version) {
  const names = route === 'chatgpt' ? body.tools[0].tools.map(tool => tool.name) : body.tools.map(tool => tool.function.name);
  assert.deepEqual(names, ['submit_book_synthesis']);
  if (route === 'chatgpt') { assert.deepEqual(body.tools.map(tool => tool.name), ['novel']); assert.equal(body.store, false); }
  const schema = route === 'chatgpt' ? body.tools[0].tools[0].parameters : body.tools[0].function.parameters;
  assert.equal(schema.type, 'object'); assert.equal(schema.additionalProperties, false);
  assert.ok(schema.required.includes(version === 'book-source-review-v2' ? 'candidateSet' : 'retainedCandidateHashes'));
  assert.equal(schema.required.includes(version === 'book-source-review-v2' ? 'retainedCandidateHashes' : 'candidateSet'), false);
  // Pinned native SDK projects nested collection constraints; host admission
  // retains the complete validator independently of that wire projection.
  if (route !== 'copilot') assert.equal(schema.properties.candidates.maxItems, 16);
}
async function provider(t, route, c, reply, value) {
  const operation = bookSourceReviewOperationFor(value);
  if (route === 'copilot') {
    const requests = [];
    const instance = new CopilotBookReviewOperationProvider({ operation, accountId: 'synthetic-source-account',
      modelId: 'gpt-4.1', experimental: true, timeoutMs: 10000, maxModelRequests: 1, hooks: c.hooks,
      authorization: { async useAccessToken(_id, fn, abort) { return fn('synthetic-source-token', abort ?? signal(), { expiresAt: null }); } },
      testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-fixture-key' },
        fetch: async (_url, init) => { const body = JSON.parse(init.body); inspectTools(body, route, reply.version); requests.push(body);
          return Response.json({ id: 'source-native', object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [{ index: 0,
            message: { role: 'assistant', content: '原生来源机制夹具。', tool_calls: [{ id: 'source-call', type: 'function',
              function: { name: 'submit_book_synthesis', arguments: JSON.stringify(reply) } }] }, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 100, completion_tokens: 40 } }); },
        async stopRuntime(client, child) { c.directories.push(client.options.baseDirectory); await stopCopilotRuntime(client, child); },
      } });
    return { instance, requests, verify() {} };
  }
  const server = await localServer(t, (body, response) => { inspectTools(body, route, reply.version); send(response, route, JSON.stringify(reply)); });
  const instance = new PiBookReviewOperationProvider({ operation, hooks: c.hooks, maxModelTurns: 1,
    connect: options => route === 'chatgpt' ? createChatGptConnection({ id: 'source-plan', registrationId: 'oaiapp_fixture', modelId: 'fixture' },
      { async useAccessToken(_id, fn, abort) { return fn('synthetic-plan-token', abort ?? signal()); } },
      { ...options, createTransport: (profile, token, config) => createApiConnection({ ...profile, baseUrl: server.baseUrl }, token, config) })
      : createApiConnection({ id: 'source-api', modelId: 'fixture', protocol: 'openai-completions', baseUrl: server.baseUrl }, 'synthetic-api-key', options) });
  return { instance, ...server };
}
async function cleaned(c) { for (const directory of c.directories) await assert.rejects(access(directory), error => error.code === 'ENOENT'); }

for (const version of ['v1', 'v2']) for (const route of ['api', 'chatgpt', 'copilot']) for (const purpose of ['source-part', 'source-reduce', 'source-classify'])
test(`${route} actual ${version} source operation preserves ${purpose} input, raw candidate quotes and cleanup`, async t => {
  const value = input(purpose, version), expected = responseFor(value), c = capture(), p = await provider(t, route, c, expected, value);
  const result = await p.instance.assess(value, signal()); await p.instance.drain(); p.verify(); await cleaned(c);
  assert.deepEqual(result.submission, expected); assert.equal(p.requests.length, 1); assert.equal(c.deliveries.length, 1); assert.equal(c.raws.length, 1);
  assert.equal(c.deliveries[0].packet.stage, 'synthesis'); assert.equal(c.deliveries[0].packet.text, JSON.stringify(value));
  assert.equal(c.raws[0].raw.toolCalls[0].arguments, JSON.stringify(expected)); assert.equal(c.raws[0].id, result.requestId);
  assert.ok(c.events.indexOf(`raw:${result.requestId}`) < c.events.indexOf(`settle:${result.requestId}:succeeded`));
  if (version === 'v1') {
    const candidates = collectBookSourceReviewCandidates(value, result.submission); assert.equal(candidates[0].evidence[0].quote, '𠮷她');
  } else {
    assert.deepEqual(result.submission.candidateSet, value.scope.candidateSet);
    const fresh = collectBookSourceReviewV2FreshCandidates(value, result.submission);
    if (purpose === 'source-part') assert.equal(fresh[0].evidence[0].quote, '𠮷她');
    else { assert.deepEqual(fresh, []); assert.equal(value.scope.candidateSet.count, 1); }
    if (purpose === 'source-reduce') {
      const document = JSON.parse(value.scope.candidatePage.page.text);
      assert.equal(document.representation, 'canonical-source-candidate-json'); assert.equal(document.candidate.evidence[0].quote, '𠮷她');
      assert.deepEqual(document.producer, value.scope.candidatePage.producer);
    }
    if (purpose === 'source-classify') { assert.deepEqual(value.scope.grants, []); assert.equal(value.scope.candidatePage, null); }
  }
  if (route === 'copilot') assert.equal(c.directories.length, 1);
});

for (const version of ['v1', 'v2']) for (const route of ['api', 'chatgpt', 'copilot']) for (const wrong of ['purpose', 'omission'])
test(`${route} retains real raw/cost outcome but rejects ${version} source ${wrong}`, async t => {
  const value = input('source-classify', version), expected = responseFor(value), c = capture();
  if (wrong === 'purpose') expected.purpose = 'source-reduce';
  else if (version === 'v1') expected.retainedCandidateHashes = [];
  else { expected.candidateSet = compileBookSourceCandidateCommitment(value.scope.candidateSet.basis, []); expected.classification = 'context-only'; }
  const p = await provider(t, route, c, expected, value);
  await assert.rejects(p.instance.assess(value, signal())); await p.instance.drain(); p.verify(); await cleaned(c);
  assert.equal(p.requests.length, 1); assert.equal(c.raws.length, 1); assert.equal(c.deliveries.length, 1);
  assert.equal(c.raws[0].raw.toolCalls[0].arguments, JSON.stringify(expected));
  assert.ok(c.events.includes('settle:source-request-1:succeeded'));
  assert.ok(c.events.includes('account-close:source-request-1')); assert.ok(c.events.includes('output-close:source-request-1'));
});

for (const version of ['v1', 'v2']) test(`${version} source input overflow is rejected before connection, authorization or paid admission`, async () => {
  let connections = 0; const c = capture(), value = input('source-part', version); value.scope.grants[0].text = '中'.repeat(60000);
  const instance = new PiBookReviewOperationProvider({ operation: version === 'v1' ? bookSourceReviewOperation : bookSourceReviewV2Operation, hooks: c.hooks,
    connect: async () => { connections++; throw Error('must not connect'); } });
  await assert.rejects(instance.assess(value, signal())); await instance.drain();
  assert.equal(connections, 0); assert.deepEqual(c.events, []);
});
