import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { validateBookReviewLeafAssessment, validateNewBookReviewLeafAssessment } from '../dist/book-closure/leaf-domain.js';
import { validateBookReviewRawOutput } from '../dist/book-closure/raw-output.js';
import { leafBookReviewOperation } from '../dist/agent/book-review-operation.js';
import { bookReviewRawFromBody, validateBookReviewWire } from '../dist/agent/book-review-wire.js';
import { PiBookReviewer } from '../dist/agent/pi-book-reviewer.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { fixture, leaf, deliver, finish, metadata, outcome, code } from './helpers/book-review-execution-fixture.mjs';

const UNICODE = 'BOOK_REVIEW_LEAF_UNICODE';
function prepared(f, kind = 'prose') {
  const unit = f.units.find(unit => unit.kind === kind); assert(unit);
  const read = f.read(unit), input = f.store.prepareBookReviewLeaf(f.lease, read.receipt.id);
  return { unit, input, value: leaf({ binding: { input } }) };
}
function argumentsFor(value, encoding) {
  const json = JSON.stringify(value);
  return encoding === 'literal' ? json.replaceAll('\\ud800', '\ud800').replaceAll('\\udfff', '\udfff') : json;
}
function decodedRaw(argumentsText) {
  const body = { choices: [{ index: 0, message: { role: 'assistant', content: '', tool_calls: [{ id: 'unicode-call', type: 'function',
    function: { name: 'submit_book_assessment', arguments: argumentsText } }] }, finish_reason: 'tool_calls' }] };
  const raw = bookReviewRawFromBody(Buffer.from(JSON.stringify(body)), false, 'openai-completions');
  assert(raw); assert.equal(raw.toolCalls[0].arguments, argumentsText); validateBookReviewRawOutput(raw); return raw;
}

test('historical validation accepts both decoded surrogate encodings while new adoption and the provider operation reject them', t => {
  const f = fixture(t), { input, value } = prepared(f);
  for (const surrogate of ['\ud800', '\udfff']) for (const encoding of ['literal', 'escaped']) {
    const malformed = { ...value, summary: `观察${surrogate}` }, args = argumentsFor(malformed, encoding), raw = decodedRaw(args);
    assert.equal(/[\uD800-\uDFFF]/u.test(args), encoding === 'literal');
    const parsed = JSON.parse(raw.toolCalls[0].arguments);
    assert.deepEqual(validateBookReviewLeafAssessment(parsed, input), malformed);
    assert.throws(() => validateNewBookReviewLeafAssessment(parsed, input), code(UNICODE));
    assert.throws(() => leafBookReviewOperation.validateSubmission(parsed, input), code(UNICODE));
    assert.equal(raw.toolCalls[0].arguments, args, 'validation must not repair or normalize the retained original');
  }
});

test('new validation checks nested finding statements and source reasons, preserving existing semantic errors', t => {
  const f = fixture(t), prose = prepared(f), range = prose.input.payload.ranges[0];
  const finding = { ...prose.value, findings: [{ kind: 'continuity', severity: 'concern', statement: '观察\ud800',
    evidence: [{ sourceId: range.candidateId, sourceHash: range.textHash, start: range.start, end: range.start + 2,
      quote: [...range.text].slice(0, 2).join('') }] }] };
  assert.deepEqual(validateBookReviewLeafAssessment(finding, prose.input), finding);
  assert.throws(() => validateNewBookReviewLeafAssessment(finding, prose.input), code(UNICODE));
  const source = prepared(f, 'inventory'); assert(source.value.sourceAssessments.length > 0);
  source.value.sourceAssessments[0].reason = '来源\udfff';
  assert.deepEqual(validateBookReviewLeafAssessment(source.value, source.input), source.value);
  assert.throws(() => validateNewBookReviewLeafAssessment(source.value, source.input), code(UNICODE));
  assert.throws(() => validateNewBookReviewLeafAssessment({ ...prose.value, unitId: 'foreign-unit', summary: '坏\ud800' }, prose.input),
    code('BOOK_REVIEW_LEAF_INVALID'));
});

test('valid non-BMP, combining marks, literal escape text and existing NUL semantics remain exact through adoption', t => {
  const f = fixture(t), { unit } = prepared(f), started = f.begin(unit);
  const expected = leaf(started.request, { summary: '𠮷😀e\u0301；保留字面量 \\ud800 和控制字符\0。' });
  const original = `\n${JSON.stringify(Object.fromEntries(Object.entries(expected).reverse()))}\n`;
  const raw = decodedRaw(original), parsed = JSON.parse(raw.toolCalls[0].arguments);
  assert.deepEqual(validateNewBookReviewLeafAssessment(parsed, started.request.binding.input), expected);
  assert.deepEqual(leafBookReviewOperation.validateSubmission(parsed, started.request.binding.input), expected);
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, raw);
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  const saved = f.store.saveBookReviewAssessment(f.lease, started.request.id, parsed);
  assert.deepEqual(saved.assessment, expected);
  assert.deepEqual(f.store.saveBookReviewAssessment(f.lease, started.request.id, parsed), saved);
  assert.equal(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw.toolCalls[0].arguments, original);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

for (const encoding of ['literal', 'escaped']) test(`paid ${encoding} malformed original remains portable with unchanged costs and cannot be purchased again`, t => {
  const f = fixture(t), { unit } = prepared(f), started = f.begin(unit);
  const malformed = leaf(started.request, { summary: '观察\ud800' }), args = argumentsFor(malformed, encoding), raw = decodedRaw(args);
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, raw);
  f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', usage: outcome.usage, cost: { currency: 'USD', amount: '0.0001' } });
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  const parsed = JSON.parse(args); assert.deepEqual(validateBookReviewLeafAssessment(parsed, started.request.binding.input), malformed);
  assert.throws(() => f.store.saveBookReviewAssessment(f.lease, started.request.id, parsed), code(UNICODE));
  assert.equal(f.store.listBookReviewAssessments(f.project.id, f.task.id).total, 0);
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, raw);
  assert.equal(f.store.getBillingRequest(started.request.id).cost.amount, '0.0001');
  assert.equal(f.store.getBillingRequest(started.request.id).outcome.status, 'succeeded');

  const bill = f.store.getBillingRequest(started.request.id), usage = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage;
  const archive = f.store.exportProjectBackup(f.project.id); f.store.inspectProjectBackup(archive);
  const before = JSON.parse(archive);
  const restored = f.open(); restored.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(restored.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, raw);
  assert.deepEqual(restored.getBillingRequest(started.request.id), bill);
  assert.equal(restored.listBookReviewAssessments(f.project.id, f.task.id).total, 0);

  const resume = store => {
    const task = store.getBookReviewTask(f.project.id, f.task.id);
    store.configureBookReviewExecution(f.project.id, f.task.id, { connectionId: metadata.connectionId, budget: f.config.budget,
      expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
    store.resumeBookReviewTask(f.project.id, f.task.id);
    return store.claimBookReviewTask(f.project.id, f.task.id);
  };
  const noRepurchase = (store, lease) => {
    const read = store.retrieveBookReviewUnit(lease, { callId: `unicode-retry-${lease.fence}`, unitId: unit.id });
    assert.throws(() => store.beginBookReviewRequest(lease, { readId: read.receipt.id, metadata }), code('BOOK_REVIEW_RECOVERY_UNAVAILABLE'));
    assert.deepEqual(store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage, usage);
    assert.equal(store.listBookReviewAssessments(f.project.id, f.task.id).total, 0);
    assert.deepEqual(store.getBillingRequest(started.request.id), bill);
    assert.equal(store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw.toolCalls[0].arguments, args);
    const current = JSON.parse(store.exportProjectBackup(f.project.id));
    for (const table of ['book_review_requests', 'book_review_received_outputs', 'book_review_deliveries', 'billing_requests'])
      assert.deepEqual(current.rows[table], before.rows[table]);
    assert.doesNotThrow(() => store.inspectProjectBackup(JSON.stringify(current)));
  };
  noRepurchase(f.store, f.lease);
  f.store.pauseBookReviewLease(f.lease, 'unicode-paid-invalid'); f.lease = resume(f.store); noRepurchase(f.store, f.lease);
  noRepurchase(restored, resume(restored));
});

test('an independent valid leaf request adopts complete Unicode without malformed paid history', t => {
  const f = fixture(t), { unit } = prepared(f), started = f.begin(unit);
  const corrected = leaf(started.request, { summary: '𠮷她作出选择，观察文字完整。😀' });
  const saved = finish(f, started, corrected);
  assert.deepEqual(saved.assessment, corrected); assert.equal(saved.requestId, started.request.id);
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, 1);
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).assessedUnits, 1);
  assert.equal(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw.toolCalls[0].arguments, JSON.stringify(corrected));
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('the real Pi leaf provider retains the malformed response and requests correction before returning a valid assessment', async t => {
  const f = fixture(t), { input, value } = prepared(f), malformed = { ...value, summary: '观察\ud800' };
  const corrected = { ...value, summary: '𠮷她作出选择。😀' }, requests = [], errors = [], raws = [], outcomes = [];
  const server = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()); requests.push(body);
      const assessment = requests.length === 1 ? malformed : corrected;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const event = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
      const base = { id: `unicode-${requests.length}`, object: 'chat.completion.chunk', created: 1, model: 'fixture' };
      event({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '', tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function',
        function: { name: 'submit_book_assessment', arguments: JSON.stringify(assessment) } }] }, finish_reason: null }] });
      event({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } });
      response.end('data: [DONE]\n\n');
    } catch (error) { errors.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  let sequence = 0;
  const reviewer = new PiBookReviewer({ maxModelTurns: 2, hooks: {
    async beforeRequest() { return `unicode-${++sequence}`; },
    async afterRequest(id, outcome) { outcomes.push({ id, outcome }); },
    async recordDelivery(_id, packet, actual) { validateBookReviewWire(actual, packet); },
    async receiveRaw(id, raw) { raws.push({ id, raw }); },
  }, connect: options => createApiConnection({ id: 'unicode-provider', modelId: 'fixture', protocol: 'openai-completions',
    baseUrl: `http://127.0.0.1:${server.address().port}/v1` }, 'synthetic-not-a-credential', options) });
  const result = await reviewer.assess(input, new AbortController().signal); await reviewer.drain();
  assert.deepEqual(errors, []); assert.equal(requests.length, 2);
  assert.deepEqual(result, { requestId: 'unicode-2', submission: corrected });
  assert.equal(raws.length, 2); assert.equal(raws[0].raw.toolCalls[0].arguments, JSON.stringify(malformed));
  assert.equal(raws[1].raw.toolCalls[0].arguments, JSON.stringify(corrected));
  assert.equal(outcomes.length, 2); assert(outcomes.every(item => item.outcome.status === 'succeeded'));
  assert(JSON.stringify(requests[1]).includes('Invalid review submission'));
});
