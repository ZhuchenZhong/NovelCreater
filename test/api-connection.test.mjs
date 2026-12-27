import { selectionPrefix } from '../dist/core/selection.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { AuthorDesk } from '../dist/app/author-desk.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { Type } from 'typebox';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { PiScopedOperationProvider } from '../dist/agent/pi-scoped-operation-provider.js';
import { ApiConnectionError, createApiConnection } from '../dist/agent/api-connection.js';
import { createApiWritingSession } from '../dist/agent/api-writing-session.js';
import { NovelStore } from '../dist/core/store.js';
import { DomainError, hashPolicy, hashText } from '../dist/core/domain.js';
import { buildMaterialUpdatePacket, compileMaterialUpdateScope, validateMaterialUpdatePacket } from '../dist/creation/material-update-task-domain.js';
import { validateMaterialUpdateRawOutput, validateMaterialUpdateWire } from '../dist/agent/material-update-wire.js';
import { DEFAULT_POLICY } from '../dist/core/types.js';
import { decodeManuscript, suggestSections } from '../dist/manuscript/parser.js';
import { createLiteraryCanonAccess } from '../dist/agent/canon-tools.js';
import { retrievalContext } from '../dist/agent/canon-seed.js';
import * as networkFixture from './helpers/network-agent-fixture.mjs';

// Only loopback HTTP is used. The server sends deterministic OpenAI-wire messages;
// Pi's production protocol parser and Agent tool loop remain real in these tests.
const fakeApiKey = 'synthetic-test-key-not-a-real-credential';
const manuscript = '𠮷宁推开木门，把铜钥匙🗝️收进袖中。';
const rawCounts = { input: 120, output: 37, cached: 41, reasoning: 9 };

function literaryContext() {
  const policy = structuredClone(DEFAULT_POLICY);
  return {
    project: { id: 'http-novel', title: '岸灯', genres: ['悬疑'], brief: '仅供本地协议验证的原创夹具。',
      canonRevision: 0, acceptedChapterCount: 0, policy, policyHash: hashPolicy(policy) },
    canon: { revision: 0, entries: [] }, chapter: 1, previousChapters: [],
  };
}

function deferred() {
  let resolve;
  const promise = new Promise(fulfill => { resolve = fulfill; });
  return { promise, resolve };
}

async function loopback(t, handler) {
  const requests = [], failures = [];
  const server = createServer((request, response) => {
    void (async () => {
      try {
        const chunks = [];
        for await (const chunk of request) chunks.push(chunk);
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const entry = { method: request.method, url: request.url, headers: { ...request.headers }, body };
        requests.push(entry);
        await handler(entry, response, requests.length - 1);
      } catch (error) {
        failures.push(error);
        if (!response.headersSent) response.writeHead(500, { 'content-type': 'application/json' });
        if (!response.writableEnded) response.end(JSON.stringify({ error: { message: 'Local fixture assertion failed' } }));
      }
    })();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, requests,
    verify() { if (failures.length) throw failures[0]; },
  };
}

function startSse(response) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  response.flushHeaders();
}

function event(response, data) {
  response.write(`data: ${JSON.stringify(data)}\n\n`);
}

function responsesTool(response, name, args, { usage = true, complete = true, end = true, rawArguments } = {}) {
  startSse(response);
  const id = `response-${name}`;
  const item = { id: `fc-${name}`, call_id: `call-${name}`, type: 'function_call', name, arguments: '', status: 'in_progress' };
  event(response, { type: 'response.created', response: { id, object: 'response', status: 'in_progress', output: [] } });
  event(response, { type: 'response.output_item.added', output_index: 0, item });
  const serialized = rawArguments ?? JSON.stringify(args);
  const split = Math.floor(serialized.length / 2);
  for (const delta of [serialized.slice(0, split), serialized.slice(split)]) {
    event(response, { type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta });
  }
  const finished = { ...item, arguments: serialized, status: 'completed' };
  event(response, { type: 'response.function_call_arguments.done', item_id: item.id, output_index: 0, arguments: serialized });
  event(response, { type: 'response.output_item.done', output_index: 0, item: finished });
  if (complete) event(response, { type: 'response.completed', response: {
    id, object: 'response', status: 'completed', output: [finished],
    ...(usage ? { usage: typeof usage === 'object' ? usage : { input_tokens: rawCounts.input, output_tokens: rawCounts.output,
      total_tokens: rawCounts.input + rawCounts.output, input_tokens_details: { cached_tokens: rawCounts.cached },
      output_tokens_details: { reasoning_tokens: rawCounts.reasoning } } } : {}),
  } });
  if (end) response.end();
}

function completionsTool(response, name, args, { usage = true, complete = true, end = true, rawArguments } = {}) {
  startSse(response);
  const base = { id: `completion-${name}`, object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
  const serialized = rawArguments ?? JSON.stringify(args);
  const split = Math.floor(serialized.length / 2);
  event(response, { ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{
    index: 0, id: `call-${name}`, type: 'function', function: { name, arguments: serialized.slice(0, split) },
  }] }, finish_reason: null }] });
  event(response, { ...base, choices: [{ index: 0, delta: { tool_calls: [{
    index: 0, function: { arguments: serialized.slice(split) },
  }] }, finish_reason: null }] });
  if (complete) event(response, { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  if (usage) event(response, { ...base, choices: [], usage: typeof usage === 'object' ? usage : { prompt_tokens: rawCounts.input, completion_tokens: rawCounts.output,
    total_tokens: rawCounts.input + rawCounts.output, prompt_tokens_details: { cached_tokens: rawCounts.cached },
    completion_tokens_details: { reasoning_tokens: rawCounts.reasoning } } });
  if (end) { response.write('data: [DONE]\n\n'); response.end(); }
}

const sendTool = (protocol, response, name, args, options) => protocol === 'openai-responses'
  ? responsesTool(response, name, args, options) : completionsTool(response, name, args, options);

function checkWire(entry, protocol, index) {
  assert.equal(entry.method, 'POST');
  assert.equal(entry.url, protocol === 'openai-responses' ? '/v1/responses' : '/v1/chat/completions');
  assert.equal(entry.headers.authorization, `Bearer ${fakeApiKey}`);
  assert.equal(entry.body.model, 'fixture-model');
  assert.equal(entry.body.stream, true);
  const tools = protocol === 'openai-responses' ? entry.body.tools : entry.body.tools.map(tool => tool.function);
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['read_context', 'submit_text']);
  assert.equal(tools.find(tool => tool.name === 'read_context').parameters.additionalProperties, false);
  if (protocol === 'openai-completions') assert.equal(entry.body.stream_options.include_usage, true);
  if (index === 1) {
    const readResult = protocol === 'openai-responses'
      ? entry.body.input.find(message => message.type === 'function_call_output')?.output
      : entry.body.messages.find(message => message.role === 'tool')?.content;
    assert.ok(readResult, 'Pi must serialize the executed read_context result into the next real request');
    assert.equal(JSON.parse(readResult).context.project.id, 'http-novel');
  }
}

function connect(server, protocol = 'openai-responses', options = {}, customHooks = {}) {
  const before = [], after = [];
  const connection = createApiConnection({ id: 'loopback-connection', protocol, baseUrl: server.baseUrl,
    modelId: 'fixture-model', contextWindow: 32768, maxOutputTokens: 2048 }, fakeApiKey, {
    timeoutMs: 10_000, ...options,
    hooks: {
      async beforeRequest() {
        const id = `request-${before.length + 1}`;
        before.push(id);
        await customHooks.beforeRequest?.(id);
        return id;
      },
      async afterRequest(id, outcome) {
        after.push({ id, outcome: structuredClone(outcome) });
        await customHooks.afterRequest?.(id, outcome);
      },
    },
  });
  return { connection, before, after };
}

async function consume(connection, signal = new AbortController().signal) {
  const events = [];
  const stream = await connection.streamFn(connection.model, {
    messages: [{ role: 'user', content: '仅供本地协议测试。', timestamp: 1 }],
  }, { signal });
  for await (const message of stream) events.push(message);
  assert.ok(events.length > 0);
  return { events, terminal: events.at(-1) };
}

function knownOutcome() {
  return { status: 'succeeded', errorCode: null, usage: { status: 'known',
    inputTokens: rawCounts.input, outputTokens: rawCounts.output,
    cachedInputTokens: rawCounts.cached, reasoningTokens: rawCounts.reasoning } };
}

// This fixture owns only transport callbacks; it grants no task adoption or persisted billing authority.
function materialUpdateTransportFixture(server, protocol) {
  const scope = compileMaterialUpdateScope({ id: 'update-task', projectId: 'http-novel', input: { inputHash: hashText('update-input') } },
    0, hashText('update-root'), { phase: 'foundation', toolName: 'submit_material_update_design', input: { reference: '新的设定材料。' } });
  const packet = buildMaterialUpdatePacket(scope), submission = { scopeId: scope.id, note: '本机传输夹具。' };
  const before = [], after = [], deliveries = [], raws = [], ordinaryReceipts = [], events = [];
  let validations = 0;
  const hooks = {
    async beforeRequest() { const id = `material-request-${before.length + 1}`; before.push(id); events.push('reserve'); return id; },
    async recordDelivery(id, sent, actual) { const proof = validateMaterialUpdateWire(actual, sent); deliveries.push({ id, packet: sent, actual, proof }); events.push('delivery'); },
    async receiveRaw(id, raw) { validateMaterialUpdateRawOutput(raw); raws.push({ id, raw: structuredClone(raw) }); events.push('raw'); },
    async afterRequest(id, outcome) { after.push({ id, outcome: structuredClone(outcome) }); events.push('settle'); },
    async receiveSubmission(id, calls) { ordinaryReceipts.push({ id, calls }); },
    async closeRequestAccounting() { events.push('account-close'); },
    async closeRequestOutput() { events.push('output-close'); },
  };
  const provider = new PiScopedOperationProvider({ hooks, maxModelTurns: 1,
    operation: { toolName: packet.toolName, instructions: '只提交当前材料更新范围；这是本机协议夹具。',
      schema: Type.Object({ scopeId: Type.String(), note: Type.String() }, { additionalProperties: false }),
      packet: buildMaterialUpdatePacket, validateWire: validateMaterialUpdateWire,
      validateSubmission(value) { validations++; assert.deepEqual(value, submission); return structuredClone(value); },
    },
    connect({ hooks: accounting, packet: sent, recordDelivery, receiveRaw }) {
      return createApiConnection({ id: 'material-api', protocol, baseUrl: server.baseUrl, modelId: 'fixture-model', maxOutputTokens: 2048 }, fakeApiKey,
        { timeoutMs: 10000, hooks: { ...accounting, receiveSubmission: hooks.receiveSubmission }, materialUpdate: { packet: sent, recordDelivery, receiveRaw } });
    },
  });
  return { scope, packet, submission, provider, before, after, deliveries, raws, ordinaryReceipts, events, get validations() { return validations; } };
}

test('material-update actual HTTP binds one fixed tool, exact packet and raw output with invocation usage', async t => {
  for (const protocol of ['openai-responses', 'openai-completions']) {
    let f;
    const server = await loopback(t, (entry, response) => {
      assert.equal(entry.url, protocol === 'openai-responses' ? '/v1/responses' : '/v1/chat/completions');
      const tools = entry.body.tools.map(tool => tool.function ?? tool);
      assert.deepEqual(tools.map(tool => tool.name), ['submit_material_update_design']);
      assert.equal(tools[0].parameters.additionalProperties, false);
      sendTool(protocol, response, f.packet.toolName, f.submission);
    });
    f = materialUpdateTransportFixture(server, protocol);
    const result = await f.provider.assess(f.scope, new AbortController().signal);
    await f.provider.drain(); server.verify();
    assert.deepEqual(result, { requestId: 'material-request-1', submission: f.submission });
    assert.equal(server.requests.length, 1); assert.equal(f.validations, 1);
    assert.deepEqual(f.before, ['material-request-1']); assert.deepEqual(f.after, [{ id: f.before[0], outcome: knownOutcome() }]);
    assert.equal(f.deliveries.length, 1); assert.equal(f.raws.length, 1); assert.deepEqual(f.ordinaryReceipts, []);
    assert.deepEqual(JSON.parse(f.deliveries[0].actual.body), server.requests[0].body);
    assert.equal(f.deliveries[0].proof.requestHash, hashText(f.deliveries[0].actual.body));
    assert.equal(f.deliveries[0].proof.packetHash, hashText(f.packet.text));
    assert.equal(f.raws[0].raw.toolCalls[0].arguments, JSON.stringify(f.submission));
    assert.deepEqual(f.events, ['reserve', 'delivery', 'raw', 'settle', 'account-close', 'output-close']);
    assert.throws(() => validateMaterialUpdatePacket({ ...f.packet, toolName: 'submit_text' }));
    const transport = { packet: f.packet, recordDelivery: async () => {}, receiveRaw: async () => {} };
    assert.throws(() => createApiConnection({ id: 'mixed', protocol, baseUrl: server.baseUrl, modelId: 'fixture-model' }, fakeApiKey,
      { hooks: { beforeRequest: async () => 'unused', afterRequest: async () => {} }, materialUpdate: transport, bookRepairWork: transport }),
    error => error instanceof ApiConnectionError && error.code === 'INVALID_CONNECTION');
    assert.equal(server.requests.length, 1, 'invalid mixed operation cannot send another request');
  }
});

test('material-update retains NUL and lone-surrogate raw arguments before rejecting the scoped result', async t => {
  for (const protocol of ['openai-responses', 'openai-completions']) for (const rawArguments of ['\0', '\ud800']) {
    let f;
    const server = await loopback(t, (_entry, response) => {
      // event() JSON-escapes the bad argument: the outer protocol remains valid UTF-8 and JSON.
      if (protocol === 'openai-responses') responsesTool(response, f.packet.toolName, undefined, { rawArguments });
      else {
        startSse(response);
        event(response, { id: 'material-bad-arguments', object: 'chat.completion.chunk', created: 1, model: 'fixture-model',
          choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-material-bad', type: 'function',
            function: { name: f.packet.toolName, arguments: rawArguments } }] }, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: rawCounts.input, completion_tokens: rawCounts.output, total_tokens: rawCounts.input + rawCounts.output,
            prompt_tokens_details: { cached_tokens: rawCounts.cached }, completion_tokens_details: { reasoning_tokens: rawCounts.reasoning } } });
        response.end('data: [DONE]\n\n');
      }
    });
    f = materialUpdateTransportFixture(server, protocol);
    await assert.rejects(f.provider.assess(f.scope, new AbortController().signal));
    await f.provider.drain(); server.verify();
    assert.equal(server.requests.length, 1); assert.equal(f.before.length, 1); assert.equal(f.after.length, 1);
    assert.equal(f.deliveries.length, 1); assert.equal(f.raws.length, 1);
    assert.equal(f.raws[0].raw.toolCalls[0].arguments, rawArguments);
    assert.equal(JSON.parse(JSON.stringify(f.raws[0].raw)).toolCalls[0].arguments, rawArguments);
    assert.deepEqual(f.after[0].outcome.usage, knownOutcome().usage);
    assert.equal(f.validations, 0, 'a salvaged SDK argument must fail the exact-raw comparison before submission');
    assert.deepEqual(f.ordinaryReceipts, [], 'an independent material result is not a writing-job receipt');
    assert.ok(f.events.indexOf('raw') < f.events.indexOf('settle'));
    assert.equal(f.events.filter(value => value === 'account-close').length, 1);
  }
});

test('real HTTP Responses and Completions carry Pi tools, replay tool results and preserve raw usage', async t => {
  for (const protocol of ['openai-responses', 'openai-completions']) {
    await t.test(protocol, async t => {
      const server = await loopback(t, (entry, response, index) => {
        checkWire(entry, protocol, index);
        assert.ok(index < 2, 'No hidden transport retry or post-submission request is allowed');
        sendTool(protocol, response, index === 0 ? 'read_context' : 'submit_text', index === 0 ? {} : { text: manuscript });
      });
      const { connection, before, after } = connect(server, protocol);
      const result = await new PiLiteraryProvider(connection).draft(literaryContext(), new AbortController().signal);
      await connection.drain();
      server.verify();
      assert.equal(result, manuscript);
      assert.equal(server.requests.length, 2);
      assert.deepEqual(before, ['request-1', 'request-2']);
      assert.deepEqual(after, before.map(id => ({ id, outcome: knownOutcome() })));
      assert.equal(connection.metadata.protocol, protocol);
      assert.equal(connection.metadata.connectionId, 'loopback-connection');
      assert.equal(connection.metadata.modelId, 'fixture-model');
      assert.equal(JSON.stringify(connection.metadata).includes(fakeApiKey), false);
      if (protocol === 'openai-responses') assert.equal(server.requests[0].body.store, false);
    });
  }
});

test('a successful stream without raw provider usage is unknown rather than Pi-synthesized zero', async t => {
  for (const protocol of ['openai-responses', 'openai-completions']) {
    await t.test(protocol, async t => {
      const server = await loopback(t, (_entry, response) => sendTool(protocol, response, 'read_context', {}, { usage: false }));
      const { connection, before, after } = connect(server, protocol);
      const { terminal } = await consume(connection);
      await connection.drain();
      server.verify();
      assert.equal(terminal.type, 'done');
      assert.deepEqual(after, [{ id: before[0], outcome: { status: 'succeeded', errorCode: null, usage: { status: 'unknown' } } }]);
    });
  }
});

test('explicit provider zero counts are known while omitted cache and reasoning subsets stay null', async t => {
  for (const protocol of ['openai-responses', 'openai-completions']) {
    await t.test(protocol, async t => {
      const usage = protocol === 'openai-responses' ? { input_tokens: 0, output_tokens: 0, total_tokens: 0 }
        : { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      const server = await loopback(t, (_entry, response) => sendTool(protocol, response, 'read_context', {}, { usage }));
      const { connection, after } = connect(server, protocol);
      const { terminal } = await consume(connection);
      await connection.drain();
      server.verify();
      assert.equal(terminal.type, 'done');
      assert.equal(after.length, 1);
      assert.deepEqual(after[0].outcome.usage, { status: 'known', inputTokens: 0, outputTokens: 0, cachedInputTokens: null, reasoningTokens: null });
    });
  }
});

test('oversized raw token counts become unknown before settlement instead of failing the usage ledger', async t => {
  for (const protocol of ['openai-responses', 'openai-completions']) {
    await t.test(protocol, async t => {
      for (const oversizedField of ['input', 'output']) {
        const input = oversizedField === 'input' ? 1_000_000_001 : 120;
        const output = oversizedField === 'output' ? 1_000_000_001 : 37;
        const usage = protocol === 'openai-responses' ? { input_tokens: input, output_tokens: output, total_tokens: input + output }
          : { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
        const server = await loopback(t, (_entry, response) => sendTool(protocol, response, 'read_context', {}, { usage }));
        const { connection, after } = connect(server, protocol);
        const { terminal } = await consume(connection);
        await connection.drain();
        server.verify();
        assert.equal(terminal.type, 'done');
        assert.equal(after.length, 1);
        assert.deepEqual(after[0].outcome, { status: 'succeeded', usage: { status: 'unknown' }, errorCode: null });
      }
    });
  }
});

test('an interrupted SSE stream before its terminal event and usage settles once as failed with unknown usage', async t => {
  for (const protocol of ['openai-responses', 'openai-completions']) {
    await t.test(protocol, async t => {
      const server = await loopback(t, (_entry, response) => sendTool(protocol, response, 'submit_text', { text: manuscript }, { usage: false, complete: false }));
      const { connection, after } = connect(server, protocol);
      const { terminal } = await consume(connection);
      await connection.drain();
      server.verify();
      assert.equal(terminal.type, 'error');
      assert.equal(after.length, 1);
      assert.equal(after[0].outcome.status, 'failed');
      assert.deepEqual(after[0].outcome.usage, { status: 'unknown' });
      assert.equal(server.requests.length, 1);
      assert.equal(terminal.error.content.some(block => block.type === 'toolCall'), false, 'Interrupted tool calls cannot reach downstream tool dispatch');
    });
  }
});

test('HTTP 401 and 429 are sanitized, classified and settled exactly once without automatic retries', async t => {
  for (const [status, expectedCode] of [[401, 'AUTH_REQUIRED'], [429, 'RATE_LIMITED']]) {
    await t.test(String(status), async t => {
      const server = await loopback(t, (_entry, response) => {
        response.writeHead(status, { 'content-type': 'application/json', 'retry-after': '0' });
        response.end(JSON.stringify({ error: { code: status === 401 ? 'invalid_api_key' : 'rate_limit_exceeded',
          message: `SERVER_SECRET_SENTINEL:${fakeApiKey}:PRIVATE_MANUSCRIPT_SENTINEL` } }));
      });
      const { connection, before, after } = connect(server);
      const { events, terminal } = await consume(connection);
      await connection.drain();
      server.verify();
      assert.equal(terminal.type, 'error');
      assert.equal(terminal.error.errorMessage, expectedCode);
      assert.equal(server.requests.length, 1);
      assert.equal(before.length, 1);
      assert.deepEqual(after, [{ id: before[0], outcome: { status: 'failed', errorCode: expectedCode, usage: { status: 'unknown' } } }]);
      const publicOutput = JSON.stringify({ events, after });
      for (const secret of [fakeApiKey, 'SERVER_SECRET_SENTINEL', 'PRIVATE_MANUSCRIPT_SENTINEL']) assert.equal(publicOutput.includes(secret), false);
    });
  }
});

test('all HTTP redirects are rejected before credentials or request data can reach the target', async t => {
  const target = await loopback(t, (_entry, response) => responsesTool(response, 'read_context', {}));
  const origin = await loopback(t, (_entry, response) => {
    response.writeHead(307, { location: `${target.baseUrl}/responses` });
    response.end();
  });
  const { connection, after } = connect(origin);
  const { terminal } = await consume(connection);
  await connection.drain();
  origin.verify(); target.verify();
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.error.errorMessage, 'PROTOCOL_ERROR');
  assert.equal(origin.requests.length, 1);
  assert.equal(target.requests.length, 0);
  assert.equal(after.length, 1);
  assert.equal(after[0].outcome.errorCode, 'PROTOCOL_ERROR');
});

test('beforeRequest failure sends no HTTP request and creates no unmatched afterRequest settlement', async t => {
  const server = await loopback(t, (_entry, response) => responsesTool(response, 'read_context', {}));
  const { connection, before, after } = connect(server, 'openai-responses', {}, {
    beforeRequest: async () => { throw new Error('HOOK_SECRET_SENTINEL'); },
  });
  const { events, terminal } = await consume(connection);
  await connection.drain();
  server.verify();
  assert.equal(terminal.type, 'error');
  assert.equal(before.length, 1);
  assert.equal(after.length, 0);
  assert.equal(server.requests.length, 0);
  assert.equal(JSON.stringify(events).includes('HOOK_SECRET_SENTINEL'), false);
});

test('all durable budget refusal codes map to BUDGET_EXCEEDED before any HTTP or settlement', async t => {
  for (const refusal of ['MODEL_REQUEST_LIMIT', 'MODEL_TOKEN_LIMIT', 'MODEL_USAGE_UNKNOWN']) {
    const server = await loopback(t, (_entry, response) => responsesTool(response, 'read_context', {}));
    const { connection, before, after } = connect(server, 'openai-responses', {}, {
      beforeRequest: async () => { throw new DomainError(refusal, 'BUDGET_INTERNAL_SENTINEL'); },
    });
    const { events, terminal } = await consume(connection);
    await connection.drain();
    server.verify();
    assert.equal(terminal.type, 'error');
    assert.equal(terminal.error.errorMessage, 'BUDGET_EXCEEDED');
    assert.equal(before.length, 1);
    assert.equal(after.length, 0);
    assert.equal(server.requests.length, 0);
    assert.equal(JSON.stringify(events).includes('BUDGET_INTERNAL_SENTINEL'), false);
  }
});

test('afterRequest failure is not retried and cannot turn an unrecorded response into success', async t => {
  const server = await loopback(t, (_entry, response) => responsesTool(response, 'read_context', {}));
  const { connection, after } = connect(server, 'openai-responses', {}, {
    afterRequest: async () => { throw new Error('SETTLEMENT_SECRET_SENTINEL'); },
  });
  const { events, terminal } = await consume(connection);
  await assert.rejects(connection.drain(), error => error instanceof ApiConnectionError && !error.message.includes('SETTLEMENT_SECRET_SENTINEL'));
  server.verify();
  assert.equal(terminal.type, 'error');
  assert.equal(after.length, 1);
  assert.equal(server.requests.length, 1);
  assert.equal(JSON.stringify(events).includes('SETTLEMENT_SECRET_SENTINEL'), false);
});

test('reserved API attempts before worker construction settle known zero and close once without HTTP', async t => {
  for (const stage of ['reservation-cancel', 'credential-cancel', 'context-copy-failure']) await t.test(stage, async t => {
    const entered = deferred(), release = deferred(), controller = new AbortController();
    const operations = [], outcomes = [];
    const server = await loopback(t, () => assert.fail('An unstarted worker must not send HTTP'));
    const connection = createApiConnection({ id: 'unstarted-api', protocol: 'openai-responses',
      baseUrl: server.baseUrl, modelId: 'fixture-model' }, async () => {
      if (stage === 'credential-cancel') { entered.resolve(); await release.promise; }
      return fakeApiKey;
    }, { hooks: {
      async beforeRequest() {
        operations.push('reserve');
        if (stage === 'reservation-cancel') { entered.resolve(); await release.promise; }
        return 'reserved-before-worker';
      },
      async afterRequest(id, outcome) { assert.equal(id, 'reserved-before-worker'); operations.push('settle'); outcomes.push(structuredClone(outcome)); },
      async closeRequestAccounting(id) { assert.equal(id, 'reserved-before-worker'); operations.push('close-accounting'); },
      async closeRequestOutput(id) { assert.equal(id, 'reserved-before-worker'); operations.push('close-output'); },
    } });
    const running = (async () => {
      const stream = await connection.streamFn(connection.model, {
        messages: [{ role: 'user', content: '取消前的本地协议夹具。', timestamp: 1 }],
        ...(stage === 'context-copy-failure' ? { uncloneable: () => {} } : {}),
      }, { signal: controller.signal });
      const events = []; for await (const event of stream) events.push(event); return events.at(-1);
    })();
    if (stage !== 'context-copy-failure') { await entered.promise; controller.abort(); release.resolve(); }
    const terminal = await running;
    await connection.drain(); await connection.drain(); server.verify();
    const cancelled = stage !== 'context-copy-failure';
    assert.equal(terminal.type, 'error');
    assert.equal(terminal.error.errorMessage, cancelled ? 'CANCELLED' : 'PROVIDER_ERROR');
    assert.deepEqual(outcomes, [{ status: cancelled ? 'cancelled' : 'failed', errorCode: cancelled ? 'CANCELLED' : 'PROVIDER_ERROR',
      usage: { status: 'known', inputTokens: 0, outputTokens: 0, cachedInputTokens: null, reasoningTokens: null } }]);
    assert.deepEqual(operations, ['reserve', 'settle', 'close-accounting', 'close-output']);
    assert.equal(server.requests.length, 0);
  });
});

test('cancellation reaches an open network stream and settles one cancelled attempt with unknown usage', async t => {
  const entered = deferred(), closed = deferred();
  const server = await loopback(t, (_entry, response) => {
    startSse(response);
    event(response, { type: 'response.created', response: { id: 'waiting-response', status: 'in_progress', output: [] } });
    response.once('close', () => closed.resolve());
    entered.resolve();
  });
  const controller = new AbortController();
  const { connection, after } = connect(server);
  const running = consume(connection, controller.signal);
  await entered.promise;
  controller.abort();
  const { terminal } = await running;
  await closed.promise;
  await connection.drain();
  server.verify();
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.error.errorMessage, 'CANCELLED');
  assert.equal(after.length, 1);
  assert.deepEqual(after[0].outcome, { status: 'cancelled', errorCode: 'CANCELLED', usage: { status: 'unknown' } });
  assert.equal(server.requests.length, 1);
});

test('transport deadline settles TIMEOUT once, including when worker startup consumes the deadline', async t => {
  const closed = deferred();
  const server = await loopback(t, (_entry, response) => {
    startSse(response);
    response.once('close', () => closed.resolve());
  });
  const { connection, after } = connect(server, 'openai-responses', { timeoutMs: 100 });
  const { terminal } = await consume(connection);
  await connection.drain();
  if (server.requests.length > 0) await closed.promise;
  server.verify();
  assert.equal(terminal.type, 'error');
  assert.equal(terminal.error.errorMessage, 'TIMEOUT');
  assert.equal(after.length, 1);
  assert.deepEqual(after[0].outcome, { status: 'failed', errorCode: 'TIMEOUT', usage: { status: 'unknown' } });
  assert.ok(server.requests.length <= 1, 'A deadline must never trigger an automatic retry');
});

test('insecure non-loopback URLs and blank credentials are rejected without consulting ambient accounts', () => {
  const hooks = { beforeRequest: async () => 'unused', afterRequest: async () => {} };
  for (const baseUrl of ['http://example.invalid/v1', 'https://user:password@example.invalid/v1', 'https://example.invalid/v1?api_key=secret']) {
    assert.throws(() => createApiConnection({ id: 'bad', protocol: 'openai-responses', baseUrl, modelId: 'fixture-model' }, fakeApiKey, { hooks }),
      error => error instanceof ApiConnectionError && error.code === 'INVALID_CONNECTION');
  }
  assert.throws(() => createApiConnection({ id: 'missing-key', protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:1/v1', modelId: 'fixture-model' }, '', { hooks }),
    error => error instanceof ApiConnectionError && error.code === 'AUTH_REQUIRED');
});

test('empty query or fragment delimiters and lone surrogates are rejected without lossy normalization', () => {
  const base = { id: 'original-connection', protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:1/v1', modelId: 'fixture-model' };
  const hooks = { beforeRequest: async () => 'unused', afterRequest: async () => {} };
  for (const patch of [
    { baseUrl: `${base.baseUrl}?` }, { baseUrl: `${base.baseUrl}#` },
    { baseUrl: `${base.baseUrl}/\ud800` }, { baseUrl: `${base.baseUrl}/\udc00` },
    { id: 'invalid-\ud800' }, { id: 'invalid-\udc00' },
    { modelId: 'invalid-\ud800' }, { modelId: 'invalid-\udc00' },
  ]) {
    assert.throws(() => createApiConnection({ ...base, ...patch }, fakeApiKey, { hooks }),
      error => error instanceof ApiConnectionError && error.code === 'INVALID_CONNECTION');
  }
  for (const key of ['synthetic-\ud800', 'synthetic-\udc00']) {
    assert.throws(() => createApiConnection(base, key, { hooks }),
      error => error instanceof ApiConnectionError && error.code === 'AUTH_REQUIRED');
  }
});

test('mutating returned model and metadata descriptors cannot retarget authenticated HTTP or raise its output limit', async t => {
  const target = await loopback(t, (_entry, response) => completionsTool(response, 'read_context', {}));
  const original = await loopback(t, (entry, response) => {
    assert.equal(entry.url, '/v1/responses');
    assert.equal(entry.body.model, 'fixture-model');
    assert.equal(entry.body.max_output_tokens, 2048);
    assert.equal(entry.headers.authorization, `Bearer ${fakeApiKey}`);
    responsesTool(response, 'read_context', {});
  });
  const { connection, after } = connect(original);
  Object.assign(connection.model, { baseUrl: target.baseUrl, id: 'forged-model', name: 'forged-model', api: 'openai-completions',
    provider: 'forged-provider', contextWindow: 1_000_000, maxTokens: 999_999,
    headers: { Authorization: 'Bearer synthetic-forged-key' } });
  Object.assign(connection.metadata, { connectionId: 'forged-connection', modelId: 'forged-model', protocol: 'openai-completions' });
  const { terminal } = await consume(connection);
  await connection.drain();
  original.verify(); target.verify();
  assert.equal(terminal.type, 'done');
  assert.equal(terminal.message.api, 'openai-responses');
  assert.equal(terminal.message.model, 'fixture-model');
  assert.equal(original.requests.length, 1);
  assert.equal(target.requests.length, 0);
  assert.equal(after.length, 1);
  assert.deepEqual(after[0].outcome, knownOutcome());
});

test('ambient OpenAI credentials, attribution and custom headers cannot contaminate an explicit connection', async t => {
  const injected = {
    OPENAI_API_KEY: 'synthetic-ambient-key-must-not-be-used',
    OPENAI_ORG_ID: 'synthetic-ambient-org',
    OPENAI_PROJECT_ID: 'synthetic-ambient-project',
    OPENAI_CUSTOM_HEADERS: 'X-Ambient-Only: synthetic-ambient-header\nAuthorization: Bearer synthetic-ambient-override',
    OPENAI_LOG: 'debug',
  };
  // Preserve only these exact environment entries in memory; never log their original values.
  const original = new Map(Object.keys(injected).map(name => [name, process.env[name]]));
  try {
    Object.assign(process.env, injected);
    const server = await loopback(t, (entry, response) => {
      assert.equal(entry.headers.authorization, `Bearer ${fakeApiKey}`);
      assert.equal(entry.headers['openai-organization'], undefined);
      assert.equal(entry.headers['openai-project'], undefined);
      assert.equal(entry.headers['x-ambient-only'], undefined);
      responsesTool(response, 'read_context', {});
    });
    const { connection, after } = connect(server);
    const { terminal } = await consume(connection);
    await connection.drain();
    server.verify();
    assert.equal(terminal.type, 'done');
    assert.equal(after.length, 1);
    for (const [name, value] of Object.entries(injected)) assert.equal(process.env[name], value, 'Transport must not scrub or mutate the parent process environment');
  } finally {
    for (const [name, value] of original) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('API writing session designs, plans and commits one chapter through sixteen real HTTP requests with a matching SQLite ledger', async t => {
  const store = new NovelStore(':memory:');
  t.after(() => store.close());
  const project = store.createProject({ title: '岸灯', brief: '本地HTTP协议和请求账本联合验收。', genres: ['悬疑'] });
  const job = store.createJob(project.id, 1);
  const operations = [];
  const server = await loopback(t, async (entry, response, index) => {
    assert.equal(entry.headers.authorization, `Bearer ${fakeApiKey}`);
    assert.equal(entry.url, '/v1/responses');
    assert.ok(index < 16, 'Four design stages, one plan, one draft and two checks each require read plus submit');
    if (index % 2 === 0) {
      responsesTool(response, 'read_context', {});
      return;
    }
    const readResult = entry.body.input.find(message => message.type === 'function_call_output');
    const payload = JSON.parse(readResult.output);
    assert.equal(payload.context.project.id, project.id);
    operations.push([payload.operation, payload.operation === 'design' ? payload.context.creation.stage : payload.kind ?? null]);
    assert.equal(store.listAccepted(project.id).length, 0);
    if (payload.operation === 'design') { responsesTool(response, 'submit_design', await new FixtureProvider().design(payload.context, new AbortController().signal)); return; }
    if (payload.operation === 'plan') { responsesTool(response, 'submit_plan', await new FixtureProvider().plan(payload.context, new AbortController().signal)); return; }
    if (payload.operation === 'draft') {
      responsesTool(response, 'submit_text', { text: manuscript });
    } else {
      assert.equal(payload.operation, 'review');
      const c = payload.candidate;
      responsesTool(response, 'submit_review', {
        status: 'pass', issues: [], summary: '本地HTTP确定性检查，未评估真实文学质量。',
        ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [{
          id: 'key-holder', layer: 'fact', subject: '铜钥匙', value: '𠮷宁持有',
          evidence: [{ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text }],
        }], remove: [] }, network: { operations: [] } } } : {}),
      });
    }
  });
  const session = createApiWritingSession(store, { id: 'session-connection', protocol: 'openai-responses', baseUrl: server.baseUrl, modelId: 'fixture-model' }, fakeApiKey, { timeoutMs: 10_000 });
  const result = await session.worker.run(project.id, job.id);
  await session.drain();
  server.verify();
  assert.equal(result.status, 'completed');
  assert.equal(server.requests.length, 16);
  assert.deepEqual(operations, [['design', 'direction'], ['design', 'foundation'], ['design', 'architecture'], ['design', 'review'], ['plan', null], ['draft', null], ['review', 'continuity'], ['review', 'state']]);
  assert.equal(store.getProjectCreation(project.id).status, 'ready');
  assert.equal(store.listAccepted(project.id).length, 1);
  assert.equal(store.listAccepted(project.id)[0].text, manuscript);
  assert.equal(store.getCanon(project.id).entries[0].value, '𠮷宁持有');
  const requests = store.listModelRequests(project.id, job.id);
  assert.equal(requests.length, 16);
  assert.ok(requests.every(request => request.status === 'settled'));
  assert.ok(requests.every(request => request.connectionId === 'session-connection' && request.modelId === 'fixture-model'));
  assert.deepEqual(requests.map(request => request.outcome), Array.from({ length: 16 }, knownOutcome));
  const billing = requests.map(request => store.getBillingRequest(request.id));
  assert.ok(billing.every(row => row.source === 'custom-api' && row.mode === 'api' && row.cost.status === 'unknown'));
  assert.deepEqual(billing.map(row => row.activity.operation), operations.flatMap(([operation]) => [operation, operation]));
  assert.deepEqual(billing.slice(0, 8).map(row => row.activity.creationStage), ['direction', 'foundation', 'architecture', 'review'].flatMap(stage => [stage, stage]));
  assert.deepEqual(billing.slice(-4).map(row => row.activity.checkKind), ['continuity', 'continuity', 'state', 'state']);
  const received = store.listReceivedModelSubmissions(project.id, { jobId: job.id });
  assert.equal(received.total, 8, 'Read-only tool responses do not create creative result receipts');
  assert.ok(received.items.every(item => !Object.hasOwn(item, 'calls') && item.status === 'received'));
  const receipts = received.items.map(item => store.getReceivedModelSubmission(project.id, item.id));
  assert.equal(receipts.find(item => item.operation === 'draft').calls[0].payload.text, manuscript);
  assert.equal(receipts.filter(item => item.operation === 'design').length, 4);
  assert.ok(receipts.every(item => requests.some(request => request.id === item.requestId)));
  assert.equal(JSON.stringify(receipts).includes(fakeApiKey), false);
  assert.deepEqual(store.getModelUsage(project.id, job.id), { totalRequests: 16, pendingRequests: 0, unknownRequests: 0,
    knownInputTokens: 16 * rawCounts.input, knownOutputTokens: 16 * rawCounts.output });
  assert.equal(JSON.stringify({ requests, events: store.getEvents(project.id, job.id) }).includes(fakeApiKey), false);
});

for (const protocol of ['openai-responses', 'openai-completions']) {
  for (const interruption of ['cancel-after-receive', 'adoption-failed', 'premature-submit']) {
    test(`${protocol}: preserves complete received text when ${interruption} without advancing canon`, async t => {
      const store = new NovelStore(':memory:'); t.after(() => store.close());
      const project = store.createProject({ title: '完整回包保留', brief: '只验证本地保留，不评估文学质量。', genres: ['悬疑'] });
      const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' });
      let captures = 0;
      const record = store.recordReceivedModelSubmission.bind(store);
      store.recordReceivedModelSubmission = (...args) => {
        const receipt = record(...args); captures++;
        if (interruption === 'cancel-after-receive') store.cancelJob(project.id, job.id);
        return receipt;
      };
      if (interruption === 'adoption-failed') store.saveCandidate = () => { throw new DomainError('FIXTURE_ADOPTION_FAILURE', 'Synthetic storage denial'); };
      const server = await loopback(t, async (_entry, response, index) => {
        if (interruption === 'premature-submit') {
          // A complete but out-of-sequence proposal is preserved while remaining ineligible.
          if (index === 0) sendTool(protocol, response, 'submit_text', { text: manuscript });
          else { response.writeHead(400, { 'content-type': 'application/json' }); response.end('{}'); }
        } else sendTool(protocol, response, index === 0 ? 'read_context' : 'submit_text', index === 0 ? {} : { text: manuscript });
      });
      const session = createApiWritingSession(store, { id: 'retention-fixture', protocol, baseUrl: server.baseUrl, modelId: 'fixture-model' }, fakeApiKey, { timeoutMs: 10_000 });
      const result = await session.worker.run(project.id, job.id); await session.drain(); server.verify();
      assert.equal(result.status, interruption === 'cancel-after-receive' ? 'cancelled' : 'blocked');
      assert.equal(captures, 1);
      const page = store.listReceivedModelSubmissions(project.id);
      assert.equal(page.total, 1); assert.equal(page.items[0].operation, 'draft');
      const receipt = store.getReceivedModelSubmission(project.id, page.items[0].id);
      assert.equal(receipt.calls[0].payload.text, manuscript);
      assert.equal(receipt.binding.policyHash, project.policyHash); assert.equal(receipt.binding.canonRevision, 0);
      assert.deepEqual(store.listAccepted(project.id), []); assert.equal(store.getCanon(project.id).revision, 0);
      assert.equal(store.getJob(project.id, job.id).candidateId, null);
      assert.equal(store.listModelRequests(project.id, job.id).every(item => item.status === 'settled'), true);
    });
  }
}

test('import reviews source chapters through real Pi and both API protocols without planning or drafting, with a matching usage ledger', async t => {
  for (const protocol of ['openai-responses', 'openai-completions']) await t.test(protocol, async t => {
    const store = new NovelStore(':memory:'); t.after(() => store.close());
    const project = store.createProject({ title: '来源稿协议', brief: '本地协议联合验收，不代表真实模型质量。', genres: ['悬疑'] });
    const raw = Buffer.from('\ufeff第一章\r\n𠮷宁推开木门，把铜钥匙🗝️收进袖中。\r\n第二章\r\n后续秘密是白色纸鹤。\r\n');
    const decoded = decodeManuscript(raw, 'utf-8');
    const job = store.createImportJob(project.id, { filename: '原稿.txt', format: 'txt', encoding: 'utf-8', rawBase64: raw.toString('base64'),
      sections: suggestSections(decoded.text, 'txt'), expectedProjectFingerprint: store.getRestoration(project.id).fingerprint });
    store.configureImportJob(project.id, job.id, { expectedFence: job.fence, connectionId: 'source-api', budget: { maxRequests: 8, unknownUsagePolicy: 'stop' }, allowRewrite: false });
    store.resumeJob(project.id, job.id); const operations = [];
    const server = await loopback(t, (entry, response, index) => {
      assert.ok(index < 8, 'Two chapters with two checks each require exactly eight read/submit requests');
      const toolNames = (protocol === 'openai-responses' ? entry.body.tools : entry.body.tools.map(tool => tool.function)).map(tool => tool.name).sort();
      assert.deepEqual(toolNames, ['read_canon_source', 'read_context', 'search_canon', 'search_network', 'submit_review']);
      if (index % 2 === 0) { sendTool(protocol, response, 'read_context', {}); return; }
      const readResult = protocol === 'openai-responses' ? entry.body.input.find(message => message.type === 'function_call_output')?.output
        : entry.body.messages.find(message => message.role === 'tool')?.content;
      const payload = JSON.parse(readResult); assert.equal(payload.operation, 'review');
      operations.push([payload.context.chapter, payload.kind]);
      assert.equal(payload.context.import.sourceOrder, payload.context.chapter); assert.equal(payload.context.import.allowRewrite, false);
      assert.equal(payload.context.narrative, undefined);
      assert.equal(store.listAccepted(project.id).length, payload.context.chapter - 1);
      if (payload.context.chapter === 1) assert.equal(JSON.stringify(payload).includes('后续秘密'), false);
      else assert.equal(payload.context.canon.entries[0].value, '𠮷宁持有');
      const candidate = payload.candidate;
      sendTool(protocol, response, 'submit_review', { status: 'pass', issues: [], summary: 'Local deterministic source review.',
        ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: payload.context.chapter === 1 ? [{ id: 'key-holder', layer: 'fact', subject: '铜钥匙', value: '𠮷宁持有',
          evidence: [{ revisionId: candidate.id, start: 0, end: [...candidate.text].length, quote: candidate.text }] }] : [], remove: [] }, network: { operations: [] } } } : {}) });
    });
    const session = createApiWritingSession(store, { id: 'source-api', protocol, baseUrl: server.baseUrl, modelId: 'fixture-model' }, fakeApiKey, { timeoutMs: 10_000 });
    const completed = await session.worker.run(project.id, job.id); await session.drain(); server.verify();
    assert.equal(completed.status, 'completed'); assert.deepEqual(operations, [[1, 'continuity'], [1, 'state'], [2, 'continuity'], [2, 'state']]);
    assert.equal(store.listAccepted(project.id).map(c => c.text).join(''), decoded.text); assert.equal(store.getActivePlan(project.id), null);
    const requests = store.listModelRequests(project.id, job.id); assert.equal(requests.length, 8);
    assert.ok(requests.every(request => request.status === 'settled' && request.connectionId === 'source-api' && request.protocol === protocol));
    assert.deepEqual(requests.map(request => request.outcome), Array.from({ length: 8 }, knownOutcome));
    assert.equal(JSON.stringify(store.getEvents(project.id, job.id)).includes(fakeApiKey), false);
  });
});

test('a one-request budget blocks the next HTTP call before transmission and leaves the novel unaccepted', async t => {
  const store = new NovelStore(':memory:');
  t.after(() => store.close());
  const project = store.createProject({ title: '预算边界', brief: '请求预算阻断联合验收。', genres: ['悬疑'] });
  const job = store.createJob(project.id, 1);
  store.setModelBudget(project.id, job.id, { maxRequests: 1, unknownUsagePolicy: 'stop' });
  const server = await loopback(t, (_entry, response, index) => {
    assert.equal(index, 0, 'The second model call must never reach HTTP');
    responsesTool(response, 'read_context', {});
  });
  const session = createApiWritingSession(store, { id: 'capped-connection', protocol: 'openai-responses', baseUrl: server.baseUrl, modelId: 'fixture-model' }, fakeApiKey, { timeoutMs: 10_000 });
  const result = await session.worker.run(project.id, job.id);
  await session.drain();
  server.verify();
  assert.equal(result.status, 'blocked');
  assert.equal(result.reason, 'model-request-limit');
  assert.equal(server.requests.length, 1);
  assert.deepEqual(store.listAccepted(project.id), []);
  assert.deepEqual(store.getCanon(project.id), { revision: 0, entries: [] });
  assert.equal(store.getJob(project.id, job.id).candidateId, null);
  assert.equal(store.listModelRequests(project.id, job.id).length, 1);
  assert.deepEqual(store.listModelRequests(project.id, job.id)[0].outcome, knownOutcome());
  assert.deepEqual(store.getModelUsage(project.id, job.id), { totalRequests: 1, pendingRequests: 0, unknownRequests: 0,
    knownInputTokens: rawCounts.input, knownOutputTokens: rawCounts.output });
});

for (const protocol of ['openai-responses', 'openai-completions']) test(`${protocol}: real HTTP search_network returns exact CAS and sources before a bound v3 amendment is accepted`, async t => {
  const f = networkFixture.fixture(t, 2), history = networkFixture.seed(f);
  const candidate = networkFixture.candidate(f, '邮差沈澄说明：“小舟是我的旧称，医生沈澄没有这个称呼。”');
  const readScope = networkFixture.scope(f), run = f.store.getRunSnapshot(f.p.id, f.job.id);
  const context = { project: run.project, canon: run.canon, chapter: candidate.chapter, previousChapters: [], retrieval: retrievalContext(readScope, run.canon.entries.length) };
  let networkPage, originalWindow, returnedCourier, proposal;
  const outputOf = (entry, name) => protocol === 'openai-responses'
    ? entry.body.input.find(item => item.type === 'function_call_output' && item.call_id === `call-${name}`)?.output
    : entry.body.messages.find(item => item.role === 'tool' && item.tool_call_id === `call-${name}`)?.content;
  const server = await loopback(t, (entry, response, index) => {
    assert.equal(entry.url, protocol === 'openai-responses' ? '/v1/responses' : '/v1/chat/completions');
    assert.equal(entry.headers.authorization, `Bearer ${fakeApiKey}`);
    const tools = protocol === 'openai-responses' ? entry.body.tools : entry.body.tools.map(item => item.function);
    assert.deepEqual(tools.map(item => item.name).sort(), ['read_canon_source', 'read_context', 'search_canon', 'search_network', 'submit_review']);
    assert.ok(index < 4, 'No hidden request is needed after the accepted proposal.');
    if (index === 0) return sendTool(protocol, response, 'read_context', {});
    if (index === 1) {
      const received = JSON.parse(outputOf(entry, 'read_context'));
      assert.equal(received.context.retrieval.scopeId, readScope.id); assert.equal(received.context.retrieval.network.initialRecords, 0);
      assert.equal(networkFixture.manifest(f, readScope).reads.length, 0);
      return sendTool(protocol, response, 'search_network', { objectIds: [history.courier.id, history.link.id] });
    }
    if (index === 2) {
      networkPage = JSON.parse(outputOf(entry, 'search_network')); assert.equal(networkPage.scopeId, readScope.id); assert.equal(networkPage.network.version, 1);
      returnedCourier = networkPage.network.items.find(item => item.record.id === history.courier.id).record;
      assert.deepEqual(networkFixture.target(returnedCourier), networkFixture.target(history.courier)); assert.equal(returnedCourier.version, 1);
      assert.deepEqual(returnedCourier.evidence, history.courier.evidence); assert.notEqual(returnedCourier.id, history.doctor.id);
      const link = networkPage.network.items.find(item => item.record.id === history.link.id);
      assert.equal(link.support.status, 'current'); assert.deepEqual(networkFixture.temporalTarget(link.support.interpretation), networkFixture.temporalTarget(history.assertion));
      assert.equal(link.support.interpretation.content.entry.holder, history.observer.id);
      assert.equal(networkFixture.manifest(f, readScope).reads[0].resultHash, networkPage.resultHash);
      const proof = returnedCourier.evidence[0];
      assert.equal(proof.quote, history.quote); assert.notEqual(proof.start, history.c.text.indexOf(proof.quote));
      return sendTool(protocol, response, 'read_canon_source', { revisionId: proof.revisionId, start: proof.start, limit: proof.end - proof.start });
    }
    assert.equal(index, 3); originalWindow = JSON.parse(outputOf(entry, 'read_canon_source'));
    const proof = returnedCourier.evidence[0];
    assert.equal(originalWindow.text, proof.quote); assert.equal(originalWindow.revisionId, proof.revisionId);
    assert.equal(originalWindow.textHash, history.c.textHash); assert.equal(originalWindow.start, proof.start); assert.equal(originalWindow.end, proof.end);
    assert.equal(f.store.getChecks(f.p.id, candidate.id).length, 0, 'Wire delivery alone does not accept a report.');
    const operation = networkFixture.amend(candidate, returnedCourier, { ...returnedCourier.content, aliases: ['小舟'] });
    operation.evidence.push({ revisionId: originalWindow.revisionId, start: originalWindow.start, end: originalWindow.end, quote: originalWindow.text });
    proposal = { status: 'pass', issues: [], summary: '合成 HTTP 报告，仅证明实际读取和提交链路。', proposedDelta: networkFixture.envelope([operation]) };
    return sendTool(protocol, response, 'submit_review', proposal);
  });
  const { connection, before, after } = connect(server, protocol);
  const result = await new PiLiteraryProvider({ ...connection, memory: createLiteraryCanonAccess(f.store, f.lease) })
    .review(context, candidate, 'state', new AbortController().signal);
  await connection.drain(); server.verify(); assert.deepEqual(result, proposal); assert.equal(server.requests.length, 4);
  assert.equal(before.length, 4); assert.deepEqual(after, before.map(id => ({ id, outcome: knownOutcome() })));
  const saved = f.store.recordCheck(f.lease, { ...networkFixture.report(f, candidate, 'state', result.proposedDelta), ...result }, readScope.id);
  f.store.recordCheck(f.lease, networkFixture.report(f, candidate, 'continuity'));
  f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: `network-http:${candidate.id}` });
  const received = networkFixture.manifest(f, readScope);
  assert.equal(received.scope.sealed, true); assert.deepEqual(received.networkRecords, networkPage.network.items.map(item => item.record));
  assert.deepEqual(received.reads.map(item => item.resultHash), [networkPage.resultHash, originalWindow.resultHash]);
  assert.equal(f.store.listCanonReadScopes(f.p.id, f.job.id).find(item => item.id === readScope.id).binding.id, saved.id);
  const updated = networkFixture.records(f).find(item => item.id === returnedCourier.id);
  assert.equal(updated.version, 2); assert.deepEqual(updated.previous, networkFixture.target(returnedCourier)); assert.deepEqual(updated.content.aliases, ['小舟']);
  assert.deepEqual(networkFixture.records(f, 1).find(item => item.id === returnedCourier.id), returnedCourier);
  assert.deepEqual(networkFixture.records(f).find(item => item.id === history.doctor.id).content.aliases, []);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.p.id));
});

test('a metered selection sends just the requested prose window; the result cannot become an accepted chapter', async t => {
  const store = new NovelStore(':memory:'), desk = new AuthorDesk();
  t.after(() => { desk.close(); store.close(); });
  const { id } = store.createProject({ title: '局部改稿', brief: '全书大纲不应随局部请求发送', genres: ['悬疑'] });
  const seed = store.createJob(id, 1, { inceptionMode: 'legacy' }), fixture = new FixtureProvider();
  const quote = '𠮷宁转过身。', replacement = '𠮷宁停下脚步，转身看向桥头。';
  fixture.draft = async () => '不要发送的开头' + '风'.repeat(700) + quote + '雨'.repeat(700) + '不要发送的结尾';
  await new ChapterWorker(store, fixture).run(id, seed.id);
  const original = store.getAcceptedChapter(id, 1), generation = store.getRestorationState(id).generation;
  const start = [...original.text.split(quote)[0]].length;
  const input = { source: original.candidateId, generation, chapter: 1, start, end: start + [...quote].length,
    bodyHash: hashText(original.text), quote, instruction: '更具体', mode: 'expand' };
  assert.throws(() => desk.selection(store, id, { ...input, start: start + 1 }), { code: 'DESK_CHANGED' });
  assert.throws(() => desk.selection(store, id, { ...input, bodyHash: hashText('outdated') }), { code: 'DESK_CONFLICT' });
  const edit = desk.selection(store, id, input);
  const settings = { chapter: 1, expectedCandidateId: original.candidateId, connectionId: 'selection-loopback',
    instruction: selectionPrefix + JSON.stringify(edit), budget: { maxRequests: 2, unknownUsagePolicy: 'stop' } };
  const job = store.createRevisionJob(id, settings);
  const server = await loopback(t, async (entry, response, index) => {
    assert.ok(!/全书大纲不应|不要发送的|read_canon/.test(JSON.stringify(entry.body)));
    if (!index) return responsesTool(response, 'read_context', {});
    const payload = JSON.parse(entry.body.input.find(message => message.type === 'function_call_output').output);
    assert.deepEqual(Object.keys(payload.context), ['selection']);
    assert.equal(payload.context.selection.quote, quote);
    assert.equal(payload.context.selection.before.length, 400);
    assert.equal(payload.context.selection.after.length, 400);
    return responsesTool(response, 'submit_text', { text: replacement });
  });
  const session = createApiWritingSession(store, { id: settings.connectionId, protocol: 'openai-responses', baseUrl: server.baseUrl, modelId: 'fixture-model' }, fakeApiKey);
  const result = await session.worker.run(id, job.id);
  await session.drain();
  assert.equal(result.reason, 'selection-ready');
  assert.equal(result.candidateId, null);
  assert.equal(result.revision.status, 'discarded');
  assert.deepEqual(store.selectionProposal(id, job.id), { ...edit, replacement });
  assert.equal(store.listModelRequests(id, job.id).length, 2);
  assert.equal(store.listModelRequests(id, job.id).every(row => row.status === 'settled'), true);
  assert.throws(() => store.prepareJobResume(id, job.id), { code: 'JOB_NOT_RESUMABLE' });
  const interrupted = store.createRevisionJob(id, settings), lease = store.claimJob(id, interrupted.id);
  assert.throws(() => store.saveCandidate(lease, { text: replacement, baseCanonRevision: 0, policyHash: store.getProject(id).policyHash }), { code: 'INVALID_PHASE' });
  store.cancelJob(id, interrupted.id);
  assert.throws(() => store.finishSelection(lease, replacement));
  assert.equal(store.selectionProposal(id, interrupted.id).replacement, undefined);
  const restored = new NovelStore(':memory:'); t.after(() => restored.close());
  restored.restoreProjectBackup(store.exportProjectBackup(id), { mode: 'import' });
  assert.deepEqual(restored.getAcceptedChapter(id, 1), original);
  assert.equal(restored.selectionProposal(id, job.id).replacement, replacement);
});
