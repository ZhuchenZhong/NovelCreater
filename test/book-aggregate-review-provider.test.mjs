import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { access } from 'node:fs/promises';
import { PiBookReviewOperationProvider } from '../dist/agent/pi-book-reviewer.js';
import { CopilotBookReviewOperationProvider } from '../dist/agent/copilot-book-reviewer.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { createChatGptConnection } from '../dist/agent/chatgpt-connection.js';
import { bookAggregateReviewOperation } from '../dist/agent/book-aggregate-review-operation.js';
import { collectBookAggregateConcerns } from '../dist/book-closure/aggregate-review-domain.js';
import { validateBookReviewWire } from '../dist/agent/book-review-wire.js';
import { stopCopilotRuntime } from '../dist/agent/copilot-runtime-compat.js';
import { aggregateInput, aggregateSubmission, withRepairContext, repairPlanFor } from './helpers/book-aggregate-review-domain-fixture.mjs';

const signal = () => new AbortController().signal;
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
function send(response, route, args, toolName) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const event = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
  if (route === 'chatgpt') {
    const initial = { id: 'fc-source', call_id: 'source-call', type: 'function_call', name: toolName, namespace: 'novel', arguments: '', status: 'in_progress' };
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
      function: { name: toolName, arguments: args } }] }, finish_reason: null }] });
    event({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } });
    response.end('data: [DONE]\n\n');
  }
}
function inspectTools(body, route, toolName) {
  const names = route === 'chatgpt' ? body.tools[0].tools.map(tool => tool.name) : body.tools.map(tool => tool.function.name);
  assert.deepEqual(names, [toolName]);
  if (route === 'chatgpt') { assert.deepEqual(body.tools.map(tool => tool.name), ['novel']); assert.equal(body.store, false); }
  const schema = route === 'chatgpt' ? body.tools[0].tools[0].parameters : body.tools[0].function.parameters;
  assert.equal(schema.type, 'object'); assert.equal(schema.additionalProperties, false);
  assert.ok(schema.required.includes('existingFindings'));
  // Pinned native SDK projects nested collection constraints; host admission
  // retains the complete validator independently of that wire projection.
  if (route !== 'copilot') assert.equal(schema.properties.concerns.maxItems, 16);
}
async function provider(t, route, c, reply, purpose) {
  const operation = bookAggregateReviewOperation(purpose); const toolName = operation.toolName;
  if (route === 'copilot') {
    const requests = [];
    const instance = new CopilotBookReviewOperationProvider({ operation, accountId: 'synthetic-source-account',
      modelId: 'gpt-4.1', experimental: true, timeoutMs: 10000, maxModelRequests: 1, hooks: c.hooks,
      authorization: { async useAccessToken(_id, fn, abort) { return fn('synthetic-source-token', abort ?? signal(), { expiresAt: null }); } },
      testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-fixture-key' },
        fetch: async (_url, init) => { const body = JSON.parse(init.body); inspectTools(body, route, toolName); requests.push(body);
          return Response.json({ id: 'source-native', object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [{ index: 0,
            message: { role: 'assistant', content: '原生来源机制夹具。', tool_calls: [{ id: 'source-call', type: 'function',
              function: { name: toolName, arguments: JSON.stringify(reply) } }] }, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 100, completion_tokens: 40 } }); },
        async stopRuntime(client, child) { c.directories.push(client.options.baseDirectory); await stopCopilotRuntime(client, child); },
      } });
    return { instance, requests, verify() {} };
  }
  const server = await localServer(t, (body, response) => { inspectTools(body, route, toolName); send(response, route, JSON.stringify(reply), toolName); });
  const instance = new PiBookReviewOperationProvider({ operation, hooks: c.hooks, maxModelTurns: 1,
    connect: options => route === 'chatgpt' ? createChatGptConnection({ id: 'source-plan', registrationId: 'oaiapp_fixture', modelId: 'fixture' },
      { async useAccessToken(_id, fn, abort) { return fn('synthetic-plan-token', abort ?? signal()); } },
      { ...options, createTransport: (profile, token, config) => createApiConnection({ ...profile, baseUrl: server.baseUrl }, token, config) })
      : createApiConnection({ id: 'source-api', modelId: 'fixture', protocol: 'openai-completions', baseUrl: server.baseUrl }, 'synthetic-api-key', options) });
  return { instance, ...server };
}
async function cleaned(c) { for (const directory of c.directories) await assert.rejects(access(directory), error => error.code === 'ENOENT'); }

for (const route of ['api', 'chatgpt', 'copilot']) for (const purpose of ['book-reduce', 'book-reconcile', 'book-final'])
test(`${route} actual aggregate ${purpose} preserves full input, original raw, exact evidence and cleanup`, async t => {
  const value = aggregateInput(purpose), expected = aggregateSubmission(value), c = capture(), p = await provider(t, route, c, expected, purpose);
  const result = await p.instance.assess(value, signal()); await p.instance.drain(); p.verify(); await cleaned(c);
  assert.deepEqual(result.submission, expected); assert.equal(p.requests.length, 1); assert.equal(c.deliveries.length, 1); assert.equal(c.raws.length, 1);
  assert.equal(c.deliveries[0].packet.stage, purpose === 'book-final' ? 'final-review' : 'synthesis');
  assert.equal(c.deliveries[0].packet.text, JSON.stringify(value)); assert.equal(c.raws[0].raw.toolCalls[0].arguments, JSON.stringify(expected));
  assert.equal(c.raws[0].id, result.requestId); assert.ok(c.events.indexOf(`raw:${result.requestId}`) < c.events.indexOf(`settle:${result.requestId}:succeeded`));
  assert.equal(collectBookAggregateConcerns(value, result.submission)[0].evidence[0].quote, '𠮷她');
  if (route === 'copilot') assert.equal(c.directories.length, 1);
});
for (const route of ['api', 'chatgpt', 'copilot']) for (const wrong of ['purpose', 'host-completion'])
test(`${route} actual raw/cost is retained but aggregate ${wrong} cannot become adopted judgement`, async t => {
  const value = aggregateInput('book-final'), c = capture();
  if (wrong === 'host-completion') { value.scope.hostChecks.sourceCoverageValid = false; const { hash } = await import('./helpers/book-aggregate-review-domain-fixture.mjs'); value.scopeHash = hash(value.scope); }
  const expected = aggregateSubmission(value);
  if (wrong === 'purpose') expected.purpose = 'book-reduce'; else { expected.verdict = 'complete'; expected.concerns = []; }
  const p = await provider(t, route, c, expected, 'book-final');
  await assert.rejects(p.instance.assess(value, signal())); await p.instance.drain(); p.verify(); await cleaned(c);
  assert.equal(p.requests.length, 1); assert.equal(c.raws.length, 1); assert.equal(c.deliveries.length, 1);
  assert.equal(c.raws[0].raw.toolCalls[0].arguments, JSON.stringify(expected));
  assert.ok(c.events.includes('settle:source-request-1:succeeded')); assert.ok(c.events.includes('account-close:source-request-1'));
  assert.ok(c.events.includes('output-close:source-request-1'));
});
test('aggregate final descriptor rejects partial scope before connection, authorization or paid admission', async () => {
  let connections = 0; const c = capture(), value = aggregateInput();
  const instance = new PiBookReviewOperationProvider({ operation: bookAggregateReviewOperation('book-final'), hooks: c.hooks,
    connect: async () => { connections++; throw Error('must not connect'); } });
  await assert.rejects(instance.assess(value, signal())); await instance.drain(); assert.equal(connections, 0); assert.deepEqual(c.events, []);
});
for (const route of ['api', 'chatgpt', 'copilot']) for (const action of [{ kind: 'revision', startChapter: 2 }, { kind: 'append', chapters: 2 }])
test(`${route} actual final needs-writing preserves explicit ${action.kind} repair plan and every target`, async t => {
  const value = withRepairContext(), expected = aggregateSubmission(value, { verdict: 'needs-writing' });
  expected.repairPlan = repairPlanFor(value, expected, action);
  const c = capture(), p = await provider(t, route, c, expected, 'book-final');
  const result = await p.instance.assess(value, signal()); await p.instance.drain(); p.verify(); await cleaned(c);
  assert.deepEqual(result.submission.repairPlan, expected.repairPlan); assert.equal(c.deliveries[0].packet.text, JSON.stringify(value));
  assert.equal(c.raws[0].raw.toolCalls[0].arguments, JSON.stringify(expected)); assert.equal(c.raws[0].raw.toolCalls[0].name, 'submit_book_final_review');
  assert.equal(p.requests.length, 1); assert.ok(c.events.includes('account-close:source-request-1')); assert.ok(c.events.includes('output-close:source-request-1'));
});
for (const route of ['api', 'chatgpt', 'copilot'])
test(`${route} repair plan omission is rejected after preserving real raw/delivery/cost evidence`, async t => {
  const value = withRepairContext(), expected = aggregateSubmission(value); expected.repairPlan = repairPlanFor(value, expected); expected.repairPlan.newConcernIndices = [];
  const c = capture(), p = await provider(t, route, c, expected, 'book-final');
  await assert.rejects(p.instance.assess(value, signal())); await p.instance.drain(); p.verify(); await cleaned(c);
  assert.equal(p.requests.length, 1); assert.equal(c.raws.length, 1); assert.equal(c.deliveries.length, 1);
  assert.equal(c.raws[0].raw.toolCalls[0].arguments, JSON.stringify(expected)); assert.ok(c.events.includes('settle:source-request-1:succeeded'));
  assert.ok(c.events.includes('account-close:source-request-1')); assert.ok(c.events.includes('output-close:source-request-1'));
});
