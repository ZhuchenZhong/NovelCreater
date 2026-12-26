import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { relative, isAbsolute } from 'node:path';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { PiBookReviewer } from '../dist/agent/pi-book-reviewer.js';
import { CopilotBookReviewer } from '../dist/agent/copilot-book-reviewer.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { createChatGptConnection } from '../dist/agent/chatgpt-connection.js';
import { buildChatGptRequest } from '../dist/agent/chatgpt-request-policy.js';
import { buildBookReviewPacket, validateBookReviewLeafAssessment } from '../dist/book-closure/leaf-domain.js';
import { BookReviewRawCollector, bookReviewRawFromBody, validateBookReviewWire } from '../dist/agent/book-review-wire.js';
import { closureInventorySourcePart } from '../dist/book-closure/inventory-fragments.js';
import { CopilotCleanupError, stopCopilotRuntime } from '../dist/agent/copilot-runtime-compat.js';

const signal = () => new AbortController().signal;
const prose = '𠮷宁推开木门，铜铃却没有响。她停住脚步。';
function leaf() {
  const range = { chapter: 1, candidateId: 'formal-first', canonRevision: 1, textHash: hashText(prose), start: 0, end: [...prose].length, rangeHash: hashText(prose), text: prose };
  const payload = { version: 'book-reading-unit-v1', projectId: 'book', canonRevision: 1, manifestHash: hashText('manifest'), unitId: 'reading-first', ranges: [range] };
  const unit = { id: 'unit-first', ordinal: 0, kind: 'prose', hash: hashText('unit'), view: 'reader-sequential',
    readerPrefix: { chapter: 1, candidateId: range.candidateId, end: range.end }, prose: null, inventory: null };
  return { taskId: 'review-one', basisHash: hashText('basis'), unit, payload,
    read: { id: 'read-one', projectId: 'book', taskId: 'review-one', callId: 'read-call', unitId: unit.id, unitHash: unit.hash, basisHash: hashText('basis'),
      kind: 'host-retrieval', payloadHash: hashNarrativeValue(payload), payloadCodePoints: [...JSON.stringify(payload)].length, payloadBytes: Buffer.byteLength(JSON.stringify(payload)), ownerFence: 1, restorationGeneration: 0, claimSequence: 1, createdAt: 1 } };
}
function assessment(input) {
  return { version: 'book-review-leaf-v1', unitId: input.unit.id, unitHash: input.unit.hash, view: input.unit.view, status: 'assessed', summary: '读者对铜铃没有响产生疑问，人物停步尚未解释。',
    findings: [{ kind: 'reader-promise', severity: 'note', statement: '铜铃沉默引起期待，当前不应认定为遗漏。',
      evidence: [{ sourceId: 'formal-first', sourceHash: hashText(prose), start: 0, end: 2, quote: [...prose].slice(0, 2).join('') }] }], sourceAssessments: [] };
}
function capture() {
  const events = [], raws = [], deliveries = [], outcomes = []; let n = 0;
  return { events, raws, deliveries, outcomes, hooks: {
    async beforeRequest() { const id = `request-${++n}`; events.push(`reserve:${id}`); return id; },
    async afterRequest(id, outcome) { events.push(`settle:${id}`); outcomes.push(outcome); },
    async recordDelivery(id, packet, actual) { validateBookReviewWire(actual, packet); events.push(`delivery:${id}`); deliveries.push({ id, packet, actual }); },
    async receiveRaw(id, raw) { events.push(`raw:${id}`); raws.push({ id, raw }); },
    async closeRequestAccounting(id) { events.push(`account-close:${id}`); },
    async closeRequestOutput(id) { events.push(`output-close:${id}`); },
  } };
}
async function server(t, handler) {
  const failures = [], requests = [];
  const srv = createServer((req, res) => { void (async () => {
    try { const chunks = []; for await (const chunk of req) chunks.push(chunk); const body = JSON.parse(Buffer.concat(chunks).toString()); requests.push(body); await handler(body, res); }
    catch (error) { failures.push(error); if (!res.headersSent) res.writeHead(500); res.end(); }
  })(); });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(async () => { srv.closeAllConnections(); await new Promise(resolve => srv.close(resolve)); });
  return { baseUrl: `http://127.0.0.1:${srv.address().port}/v1`, requests, verify() { if (failures.length) throw failures[0]; } };
}
function sse(res, protocol, args, namespace, finish = true) {
  res.writeHead(200, { 'content-type': 'text/event-stream' }); res.flushHeaders();
  const event = value => res.write(`data: ${JSON.stringify(value)}\n\n`);
  if (protocol === 'openai-completions') {
    const base = { id: 'completion', object: 'chat.completion.chunk', created: 1, model: 'fixture' };
    event({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '逐段观察。', tool_calls: [{ index: 0, id: 'call-leaf', type: 'function', function: { name: 'submit_book_assessment', arguments: args } }] }, finish_reason: null }] });
    if (finish) event({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } });
    res.end('data: [DONE]\n\n');
  } else {
    const item = { id: 'fc-leaf', call_id: 'call-leaf', type: 'function_call', name: 'submit_book_assessment', arguments: '', status: 'in_progress', ...(namespace ? { namespace } : {}) };
    event({ type: 'response.created', response: { id: 'resp-leaf', object: 'response', status: 'in_progress', output: [] } });
    event({ type: 'response.output_item.added', output_index: 0, item });
    event({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args });
    const final = { ...item, arguments: args, status: 'completed' };
    event({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args });
    event({ type: 'response.output_item.done', output_index: 0, item: final });
    if (finish) event({ type: 'response.completed', response: { id: 'resp-leaf', object: 'response', status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 40 } } });
    res.end();
  }
}

for (const protocol of ['openai-completions', 'openai-responses']) test(`real Pi ${protocol} retains exact original output and receives source before local assessment`, async t => {
  const input = leaf(), expected = assessment(input), c = capture();
  const fixture = await server(t, (body, response) => {
    assert.equal(body.tools[0].function?.name ?? body.tools[0].name, 'submit_book_assessment');
    sse(response, protocol, JSON.stringify(expected));
  });
  const reviewer = new PiBookReviewer({ hooks: c.hooks, connect: options => createApiConnection({ id: 'test', modelId: 'fixture', protocol, baseUrl: fixture.baseUrl }, 'synthetic-not-a-credential', options) });
  assert.deepEqual(await reviewer.assess(input, signal()), { requestId: 'request-1', submission: expected }); fixture.verify();
  assert.equal(c.raws.length, 1); assert.equal(c.raws[0].raw.toolCalls[0].arguments, JSON.stringify(expected));
  assert.deepEqual(c.events, ['reserve:request-1', 'delivery:request-1', 'raw:request-1', 'settle:request-1', 'account-close:request-1', 'output-close:request-1']);
});

for (const protocol of ['openai-completions', 'openai-responses']) test(`real Pi ${protocol} retains malformed terminal JSON before SDK validation`, async t => {
  const input = leaf(), c = capture(), broken = '{"version":"book-review-leaf-v1",broken';
  const fixture = await server(t, (_body, response) => sse(response, protocol, broken));
  const reviewer = new PiBookReviewer({ maxModelTurns: 1, hooks: c.hooks, connect: options => createApiConnection({ id: 'test', modelId: 'fixture', protocol, baseUrl: fixture.baseUrl }, 'synthetic-key', options) });
  await assert.rejects(reviewer.assess(input, signal())); fixture.verify();
  assert.equal(c.raws.length, 1); assert.equal(c.raws[0].raw.toolCalls[0].arguments, broken);
});

test('cancellation after a complete wire output retains raw but returns no admitted leaf', async t => {
  const input = leaf(), c = capture(), stop = new AbortController();
  const fixture = await server(t, (_body, response) => sse(response, 'openai-completions', JSON.stringify(assessment(input))));
  const receive = c.hooks.receiveRaw;
  c.hooks.receiveRaw = async (...args) => { await receive(...args); stop.abort(); };
  const reviewer = new PiBookReviewer({ hooks: c.hooks, connect: options => createApiConnection({ id: 'test', modelId: 'fixture', protocol: 'openai-completions', baseUrl: fixture.baseUrl }, 'synthetic-key', options) });
  await assert.rejects(reviewer.assess(input, stop.signal)); fixture.verify(); assert.equal(c.raws.length, 1);
  assert.ok(c.events.includes('output-close:request-1'));
});

test('actual source packet mismatch prevents API HTTP despite a reserved request', async t => {
  const input = leaf(), c = capture();
  const fixture = await server(t, (_body, response) => { response.writeHead(500); response.end(); });
  const reviewer = new PiBookReviewer({ maxModelTurns: 1, hooks: c.hooks, connect: options => createApiConnection({ id: 'test', modelId: 'fixture', protocol: 'openai-completions', baseUrl: fixture.baseUrl }, 'synthetic-key',
    { ...options, bookReview: { ...options.bookReview, packet: { ...options.bookReview.packet, text: 'replacement source' } } }) });
  await assert.rejects(reviewer.assess(input, signal())); assert.equal(fixture.requests.length, 0); assert.equal(c.deliveries.length, 0); assert.equal(c.raws.length, 0);
});

test('Pi durable callback uncertainty remains poisoned across drain and refuses another HTTP request', async t => {
  const input = leaf(), c = capture(); let writes = 0;
  c.hooks.closeRequestAccounting = async () => { writes++; throw new Error('ambiguous-accounting-close'); };
  const fixture = await server(t, (_body, response) => sse(response, 'openai-completions', JSON.stringify(assessment(input))));
  const reviewer = new PiBookReviewer({ hooks: c.hooks, connect: options => createApiConnection({ id: 'test', modelId: 'fixture', protocol: 'openai-completions', baseUrl: fixture.baseUrl }, 'synthetic-key', options) });
  await assert.rejects(reviewer.assess(input, signal()));
  await assert.rejects(reviewer.drain());
  await assert.rejects(reviewer.assess(input, signal()));
  await assert.rejects(reviewer.drain()); fixture.verify();
  assert.equal(fixture.requests.length, 1); assert.equal(writes, 1); assert.equal(c.raws.length, 1);
});

test('ChatGPT real Pi transport uses dedicated namespace allowlist and the same reserved request', async t => {
  const input = leaf(), expected = assessment(input), c = capture(); let authCalls = 0;
  const fixture = await server(t, (body, response) => {
    assert.deepEqual(body.tools.map(tool => tool.name), ['novel']); assert.deepEqual(body.tools[0].tools.map(tool => tool.name), ['submit_book_assessment']);
    assert.equal(body.store, false); assert.equal(body.max_output_tokens, undefined);
    sse(response, 'openai-responses', JSON.stringify(expected), 'novel');
  });
  const auth = { async useAccessToken(_id, operation, abort) { authCalls++; assert.equal(c.events[0], 'reserve:request-1'); return operation('synthetic-chatgpt', abort ?? signal()); } };
  const reviewer = new PiBookReviewer({ hooks: c.hooks, connect: options => createChatGptConnection({ id: 'chatgpt-test', registrationId: 'oaiapp_test', modelId: 'fixture' }, auth,
    { ...options, createTransport: (profile, key, config) => createApiConnection({ ...profile, baseUrl: fixture.baseUrl }, key, config) }) });
  assert.deepEqual((await reviewer.assess(input, signal())).submission, expected); fixture.verify(); assert.equal(authCalls, 1); assert.equal(c.raws.length, 1); assert.equal(c.deliveries[0].id, c.raws[0].id);
  assert.throws(() => buildChatGptRequest({ model: 'fixture', input: [], tools: [{ type: 'function', name: 'submit_book_assessment', parameters: {} }] }, 'fixture'));
});

for (const backend of ['API', 'ChatGPT']) for (const usageMode of ['known', 'unknown', 'earlier-known'])
test(`${backend} Responses rejects malformed terminal arguments while preserving ${usageMode} raw usage`, async t => {
  const input = leaf(), c = capture(); let authCalls = 0;
  const knownUsage = { input_tokens: 120, output_tokens: 37, total_tokens: 157,
    input_tokens_details: { cached_tokens: 41 }, output_tokens_details: { reasoning_tokens: 9 } };
  const fixture = await server(t, (_body, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(`data: ${JSON.stringify({ type: 'response.created', response: {
      id: 'resp-invalid-arguments', object: 'response', status: 'in_progress', output: [],
    } })}\n\n`);
    if (usageMode === 'earlier-known') {
      const frame = `data: ${JSON.stringify({ type: 'response.incomplete', response: {
        id: 'resp-invalid-arguments', object: 'response', status: 'incomplete', output: [], usage: knownUsage,
      } })}\n\n`;
      response.write(frame); response.write(frame);
      response.write(`data: ${JSON.stringify({ type: 'response.incomplete', response: {
        id: 'resp-invalid-arguments', object: 'response', status: 'incomplete', output: [],
        usage: { input_tokens: 'invalid', output_tokens: 37 },
      } })}\n\n`);
    }
    // One complete provider frame contains independent, valid usage and an
    // invalid tool envelope. It must fail content admission without losing usage.
    response.end(`data: ${JSON.stringify({ type: 'response.completed', response: {
      id: 'resp-invalid-arguments', object: 'response', status: 'completed',
      output: [{ type: 'function_call', id: 'fc-invalid', call_id: 'call-invalid', name: 'submit_book_assessment',
        namespace: 'novel', status: 'completed', arguments: { invalid: 'arguments must be a string' } }],
      ...(usageMode === 'known' ? { usage: knownUsage }
        : usageMode === 'earlier-known' ? { usage: { input_tokens: 'invalid', output_tokens: 37 } } : {}),
    } })}\n\n`);
  });
  const connect = backend === 'API'
    ? options => createApiConnection({ id: 'usage-api', modelId: 'fixture', protocol: 'openai-responses', baseUrl: fixture.baseUrl }, 'synthetic-key', options)
    : options => createChatGptConnection({ id: 'usage-chatgpt', registrationId: 'oaiapp_test', modelId: 'fixture' },
      { async useAccessToken(_id, operation, abort) { authCalls++; return operation('synthetic-key', abort ?? signal()); } },
      { ...options, createTransport: (profile, key, config) => createApiConnection({ ...profile, baseUrl: fixture.baseUrl }, key, config) });
  const reviewer = new PiBookReviewer({ maxModelTurns: 1, hooks: c.hooks, connect });
  await assert.rejects(reviewer.assess(input, signal())); await reviewer.drain(); fixture.verify();
  assert.equal(fixture.requests.length, 1); assert.equal(c.deliveries.length, 1); assert.equal(c.raws.length, 0);
  assert.equal(authCalls, backend === 'ChatGPT' ? 1 : 0);
  assert.deepEqual(c.events, ['reserve:request-1', 'delivery:request-1', 'settle:request-1', 'account-close:request-1', 'output-close:request-1']);
  // Assert after the durable callbacks: an assertion must not be classified as
  // a persistence failure or trigger a second settlement attempt.
  assert.deepEqual(c.outcomes, [{ status: 'failed', errorCode: 'PROTOCOL_ERROR', usage: usageMode !== 'unknown'
    ? { status: 'known', inputTokens: 120, outputTokens: 37, cachedInputTokens: 41, reasoningTokens: 9 }
    : { status: 'unknown' } }]);
});

for (const protocol of ['openai-completions', 'openai-responses']) test(`wire proof requires unique actual user content: ${protocol}`, () => {
  const packet = buildBookReviewPacket(leaf());
  const body = messages => JSON.stringify(protocol === 'openai-completions' ? { messages } : { input: messages });
  assert.equal(validateBookReviewWire({ protocol, body: body([{ role: 'user', content: packet.text }]) }, packet).occurrences, 1);
  assert.equal(validateBookReviewWire({ protocol, body: body([{ role: 'user', content: '<current_datetime>2026-10-12T20:00:00.001+08:00</current_datetime>\n\n' + packet.text }]) }, packet).occurrences, 1);
  for (const messages of [[{ role: 'assistant', content: packet.text }], [{ role: 'system', content: packet.text }], [{ role: 'user', content: packet.text + 'changed' }], [{ role: 'user', content: packet.text }, { role: 'user', content: packet.text }]]) {
    assert.throws(() => validateBookReviewWire({ protocol, body: body(messages) }, packet));
  }
});

test('reader packet never spreads author secrets and refuses future prose or author notes', () => {
  const input = leaf(); input.project = { secret: 'AUTHOR_SECRET_CANARY' }; input.canon = { secret: 'FUTURE_CANARY' };
  assert.ok(!buildBookReviewPacket(input).text.includes('CANARY'));
  const future = structuredClone(input); future.unit.readerPrefix.end--;
  assert.throws(() => buildBookReviewPacket(future), error => error.code === 'BOOK_REVIEW_READER_PREFIX');
  const shifted = assessment(input); shifted.findings[0].evidence[0].start++;
  assert.throws(() => validateBookReviewLeafAssessment(shifted, input));
});

test('v2 source headers remain directories and physical source parts are delivered and classified exactly', () => {
  const input = leaf();
  const item = { id: 'logical-source', kind: 'closure-fragment-header-v1', contentHash: hashText('header'),
    content: { itemId: 'logical-source', contentHash: hashText('full-source'), fragmentCount: 3 } };
  input.payload = { version: 'closure-inventory-page-v2', sourceInventoryHash: hashText('logical-inventory'), inventoryHash: hashText('physical-inventory'), total: 4, offset: 0, items: [item], next: { inventoryHash: hashText('physical-inventory'), offset: 1 } };
  input.unit.kind = 'inventory'; input.unit.view = 'author-audit'; input.unit.readerPrefix = null;
  input.unit.inventory = { offset: 0, itemIds: [item.id], payloadHash: hashNarrativeValue(input.payload), payloadCodePoints: 1, payloadBytes: 1, sourceParts: [closureInventorySourcePart(item)] };
  input.read.payloadHash = hashNarrativeValue(input.payload);
  const packet = JSON.parse(buildBookReviewPacket(input).text);
  assert.deepEqual(packet.sourceParts, input.unit.inventory.sourceParts);
  const result = { ...assessment(input), findings: [], sourceAssessments: [{ itemId: item.id, itemHash: item.contentHash, disposition: 'unavailable', reason: '目录不含原文，仍需三个片段及后续汇总。' }] };
  assert.deepEqual(validateBookReviewLeafAssessment(result, input), result);
  assert.throws(() => validateBookReviewLeafAssessment({ ...result, sourceAssessments: [] }, input), error => error.code === 'BOOK_REVIEW_SOURCE_COVERAGE');
  assert.throws(() => validateBookReviewLeafAssessment({ ...result, sourceAssessments: [{ ...result.sourceAssessments[0], disposition: 'context' }] }, input), error => error.code === 'BOOK_REVIEW_SOURCE_HEADER');
  input.unit.inventory.sourceParts[0].role = 'complete-source';
  assert.throws(() => buildBookReviewPacket(input), error => error.code === 'BOOK_REVIEW_SOURCE_COVERAGE');
});

test('complete raw collector retains text and malformed arguments; partial/length response grants no terminal', () => {
  const collector = new BookReviewRawCollector('openai-completions');
  const part = { choices: [{ index: 0, delta: { content: '原始正文', tool_calls: [{ index: 0, id: 'c', function: { name: 'submit_book_assessment', arguments: '{bad' } }] }, finish_reason: null }] };
  assert.equal(collector.observe(part), undefined);
  const terminal = collector.observe({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  assert.equal(terminal.text, '原始正文'); assert.equal(terminal.toolCalls[0].arguments, '{bad');
  assert.equal(new BookReviewRawCollector('openai-completions').observe({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] }), undefined);
  assert.equal(bookReviewRawFromBody(Buffer.from('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}'), true, 'openai-completions'), undefined);
});

test('a corrupt frame after a complete SSE terminal cannot erase the retained raw', () => {
  const body = 'data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: '已完整收到。', tool_calls: [{ index: 0, id: 'c', function: { name: 'submit_book_assessment', arguments: '{bad-json' } }] }, finish_reason: 'tool_calls' }] }) + '\n\ndata: {corrupt-trailing-frame\n\n';
  const raw = bookReviewRawFromBody(Buffer.from(body), true, 'openai-completions');
  assert.equal(raw.text, '已完整收到。'); assert.equal(raw.toolCalls[0].arguments, '{bad-json');
});

function copilotFixture(input, c, script, wireApi = 'completions', extra = {}) {
  return new CopilotBookReviewer({ accountId: 'synthetic-account', modelId: 'gpt-4.1', experimental: true, timeoutMs: 10_000, hooks: c.hooks,
    authorization: { async useAccessToken(_id, fn, abort) { return fn('synthetic-github-key', abort ?? signal(), { expiresAt: null }); } },
    testOnly: { provider: { type: 'openai', wireApi, baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-fixture' },
      fetch: async (_url, init) => script(JSON.parse(init.body)), ...extra } });
}
function nativeResponse(args) { return Response.json({ id: 'native-leaf', object: 'chat.completion', created: 1, model: 'gpt-4.1',
  choices: [{ index: 0, message: { role: 'assistant', content: '原生逐段评审。', tool_calls: [{ id: 'call-leaf', type: 'function', function: { name: 'submit_book_assessment', arguments: args } }] }, finish_reason: 'tool_calls' }],
  usage: { prompt_tokens: 120, completion_tokens: 37 } }); }
test('native Copilot actual runtime exposes only leaf submission and retains actual HTTP content', async () => {
  const input = leaf(), c = capture(), expected = assessment(input); let requests = 0;
  const reviewer = copilotFixture(input, c, body => { requests++; assert.deepEqual(body.tools.map(tool => tool.function.name), ['submit_book_assessment']);
    assert.ok(!JSON.stringify(body).includes('AUTHOR_SECRET_CANARY')); return nativeResponse(JSON.stringify(expected)); });
  assert.deepEqual(await reviewer.assess(input, signal()), { requestId: 'request-1', submission: expected });
  assert.equal(requests, 1); assert.equal(c.raws[0].raw.protocol, 'openai-completions'); assert.equal(c.raws[0].raw.text, '原生逐段评审。');
});
test('native Copilot malformed terminal arguments remain retained before native tool dispatch', async () => {
  const input = leaf(), c = capture(), broken = '{"unfinished":';
  const reviewer = copilotFixture(input, c, () => nativeResponse(broken));
  await assert.rejects(reviewer.assess(input, signal())); assert.equal(c.raws.length, 1); assert.equal(c.raws[0].raw.toolCalls[0].arguments, broken);
});

test('native Copilot Responses protocol retains original complete argument strings', async () => {
  const input = leaf(), c = capture(), expected = assessment(input);
  const reviewer = copilotFixture(input, c, () => Response.json({ id: 'resp-native', object: 'response', status: 'completed', model: 'gpt-4.1',
    output: [{ type: 'function_call', id: 'fc-native', call_id: 'call-leaf', name: 'submit_book_assessment', arguments: JSON.stringify(expected), status: 'completed' }],
    usage: { input_tokens: 120, output_tokens: 37 } }), 'responses');
  assert.deepEqual((await reviewer.assess(input, signal())).submission, expected); assert.equal(c.raws[0].raw.protocol, 'openai-responses');
});

test('native Copilot retains complete output when the delivery proof write fails and does not retry the ambiguous write', async () => {
  const input = leaf(), c = capture(); let deliveryWrites = 0;
  c.hooks.recordDelivery = async () => { deliveryWrites++; throw new Error('durable-proof-write-failed'); };
  const reviewer = copilotFixture(input, c, () => nativeResponse(JSON.stringify(assessment(input))));
  await assert.rejects(reviewer.assess(input, signal())); assert.equal(deliveryWrites, 1); assert.equal(c.raws.length, 1);
  assert.ok(!c.events.includes('output-close:request-1'));
});

test('native Copilot retains complete HTTP output when cancellation wins before dispatch', async () => {
  const input = leaf(), c = capture(), stop = new AbortController(), receive = c.hooks.receiveRaw;
  c.hooks.receiveRaw = async (...args) => { await receive(...args); stop.abort(); };
  const reviewer = copilotFixture(input, c, () => nativeResponse(JSON.stringify(assessment(input))));
  await assert.rejects(reviewer.assess(input, stop.signal)); assert.equal(c.raws.length, 1);
  assert.equal(c.outcomes[0].status, 'cancelled'); assert.ok(c.events.includes('output-close:request-1'));
});

test('native cleanup uncertainty remains poisoned across drain and refuses another runtime', async t => {
  const input = leaf(), c = capture(); let directory, stops = 0, requests = 0;
  t.after(async () => { if (directory) { const scope = relative(tmpdir(), directory); assert.ok(scope.startsWith('novelcreater-copilot-book-') && !isAbsolute(scope) && !scope.startsWith('..')); await rm(directory, { recursive: true, force: true }); } });
  const reviewer = copilotFixture(input, c, () => { requests++; return nativeResponse(JSON.stringify(assessment(input))); }, 'completions', {
    async stopRuntime(client, child) { stops++; directory = client.options.baseDirectory; await stopCopilotRuntime(client, child); throw new CopilotCleanupError(); },
  });
  await assert.rejects(reviewer.assess(input, signal()), error => error.cleanupUnconfirmed === true);
  await assert.rejects(reviewer.drain(), error => error.cleanupUnconfirmed === true);
  await assert.rejects(reviewer.assess(input, signal()), error => error.cleanupUnconfirmed === true);
  await assert.rejects(reviewer.drain(), error => error.cleanupUnconfirmed === true);
  assert.equal(requests, 1); assert.equal(stops, 1); assert.equal(c.raws.length, 1);
});
