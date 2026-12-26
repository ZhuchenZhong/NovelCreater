import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { completionFixture, completionResponse } from './helpers/book-completion-fixture.mjs';
import { metadata, seal } from './helpers/book-review-execution-fixture.mjs';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { hashText } from '../dist/core/domain.js';
import { compileBookRepairTargetDocument, compileBookRepairTargetUniverse } from '../dist/book-closure/repair-target-domain.js';
import { createApiBookReviewSession, createChatGptBookReviewSession, createCopilotBookReviewSession } from '../dist/agent/book-review-session.js';
import { createApiConnection } from '../dist/agent/api-connection.js';

// The large target is a legal adopted concern with significant original
// whitespace. Its canonical JSON crosses the fixed page boundary without
// manufacturing rows or weakening the 4000-code-point concern contract.
async function fixture(t) {
  const f = await completionFixture(t, { advance: false, planning: false, changeSubmission(value, input) {
    if (input.scope.purpose !== 'book-final') return;
    value.concerns = [{ title: '完整保留分行设定', detail: `保留设定中的逐行停顿与空白：${'\n'.repeat(3950)}人物必须承担旧信后果。`, repair: 'revise', evidence: [] },
      { title: '独立的结尾问题', detail: '她登船之后应有能回看前文的后果，不能将这个独立问题并入第一项后遗忘。', repair: 'revise', evidence: [] }];
    value.repairPlan.newConcernIndices = [0, 1];
  } });
  assert.equal(f.reviewResult.task.reason, 'book-repair-planning-incomplete');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const final = archive.rows.book_review_work_results.find(row => row.id === f.aggregate.finalResultId); assert(final);
  const submission = JSON.parse(final.payload), raw = f.store.getReceivedBookReviewOutput(f.project.id, final.request_id), call = raw.raw.toolCalls[0];
  assert.equal(submission.version, 'book-aggregate-review-v3'); assert.equal(submission.repairPlan.version, 'book-repair-plan-v2');
  const basis = { projectId: f.project.id, taskId: f.reviewId, runId: f.run.id, basisHash: f.run.basisHash, ledgerHash: f.run.ledgerHash };
  const sources = submission.concerns.map((concern, index) => ({ kind: 'concern', scopeId: final.scope_id, resultId: final.id,
    requestId: final.request_id, index, concern: { ...concern, hash: hash(concern) }, raw: { requestId: final.request_id,
      outputId: raw.id, outputHash: raw.hash, toolCallId: call.id, argumentsHash: hashText(call.arguments) } }));
  f.universe = compileBookRepairTargetUniverse(basis, sources);
  f.documents = sources.map(source => compileBookRepairTargetDocument(basis, source));
  assert.equal(f.universe.commitment.count, 2); assert(f.documents[0].pages.length > 1);
  f.expected = f.documents.flatMap((document, targetIndex) => document.pages.map(page => ({ targetIndex, manifest: document.manifest, page })));
  f.baseline = f.store.getBookReviewExecutionProgress(f.project.id, f.reviewId).usage;
  f.runtime = f.store.getBookReviewRuntime(f.project.id, f.reviewId);
  f.store.resumeBookReviewTask(f.project.id, f.reviewId);
  return f;
}
function inputFrom(body) {
  const messages = body.messages ?? body.input, users = messages.filter(message => message.role === 'user');
  assert.equal(users.length, 1, 'each planning operation receives one current page, not all previous page histories');
  const content = users[0].content, text = typeof content === 'string' ? content : content.find(part => ['text', 'input_text'].includes(part.type)).text;
  return JSON.parse(text.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''));
}
function send(response, body, submission, index) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'x-generation-id': `gen-planning-${index}` });
  const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`), args = JSON.stringify(submission), name = 'submit_book_synthesis';
  if (body.input) {
    const item = { id: `fc-planning-${index}`, call_id: `call-planning-${index}`, type: 'function_call', name, namespace: 'novel', arguments: '', status: 'in_progress' };
    emit({ type: 'response.created', response: { id: `response-planning-${index}`, object: 'response', status: 'in_progress', output: [] } });
    emit({ type: 'response.output_item.added', output_index: 0, item });
    emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args });
    emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args });
    const final = { ...item, arguments: args, status: 'completed' }; emit({ type: 'response.output_item.done', output_index: 0, item: final });
    emit({ type: 'response.completed', response: { id: `response-planning-${index}`, object: 'response', status: 'completed', output: [final],
      usage: { input_tokens: 100, output_tokens: 40 } } }); response.end();
  } else {
    const base = { id: `gen-planning-${index}`, object: 'chat.completion.chunk', created: 1, model: metadata.modelId };
    emit({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: `call-planning-${index}`, type: 'function', function: { name, arguments: args } }] }, finish_reason: null }] });
    emit({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40, cost: 0.001 } });
    response.end('data: [DONE]\n\n');
  }
}
async function session(t, f, source, { rejectLast = false } = {}) {
  const actual = [], failures = [];
  const record = serialized => {
    const body = JSON.parse(serialized), input = inputFrom(body), scope = input.scope;
    assert.equal(scope.version, 'book-repair-planning-scope-v1'); assert.equal(scope.purpose, 'book-repair-plan');
    assert.deepEqual(scope.targetSet, f.universe.commitment);
    const expected = f.expected.find(item => item.targetIndex === scope.targetIndex && item.page.index === scope.document.page.index); assert(expected);
    assert.deepEqual(scope.document, { manifest: expected.manifest, page: expected.page });
    assert.deepEqual(body.tools.flatMap(tool => tool.type === 'namespace' ? tool.tools : [tool.function ?? tool]).map(tool => tool.name), ['submit_book_synthesis']);
    const submission = completionResponse(input).submission;
    const last = scope.targetIndex === f.universe.commitment.count - 1 && scope.document.page.index === scope.document.manifest.pageCount - 1;
    if (rejectLast && last) submission.actions = [];
    actual.push({ serialized, input, submission }); return { body, submission };
  };
  let created;
  if (source === 'copilot') {
    created = createCopilotBookReviewSession(f.store, { id: metadata.connectionId, accountId: 'synthetic-planning-account', modelId: 'gpt-4.1' },
      { async useAccessToken(_id, operation, signal) { return operation('synthetic-planning-token', signal ?? new AbortController().signal, { expiresAt: null }); } },
      { displayName: 'Planning native fixture', experimental: true, timeoutMs: 20000, testOnly: {
        provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-planning-key' },
        fetch: async (_url, options) => { const { submission } = record(options.body);
          return Response.json({ id: `native-planning-${actual.length}`, object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [{ index: 0,
            message: { role: 'assistant', content: null, tool_calls: [{ id: `call-planning-${actual.length}`, type: 'function',
              function: { name: 'submit_book_synthesis', arguments: JSON.stringify(submission) } }] }, finish_reason: 'tool_calls' }],
            usage: { prompt_tokens: 100, completion_tokens: 40 } }); },
      } });
  } else {
    const server = createServer((request, response) => { void (async () => {
      try { const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const { body, submission } = record(Buffer.concat(chunks).toString()); send(response, body, submission, actual.length);
      } catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
    })(); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    created = source === 'api' ? createApiBookReviewSession(f.store,
      { id: metadata.connectionId, modelId: metadata.modelId, protocol: 'openai-completions', baseUrl }, 'synthetic-planning-key',
      { displayName: 'Planning fixture', connectionRevision: 1 })
      : createChatGptBookReviewSession(f.store, { id: metadata.connectionId, registrationId: 'oaiapp_fixture', modelId: metadata.modelId },
        { async useAccessToken(_id, operation, signal) { return operation('synthetic-planning-plan', signal ?? new AbortController().signal); } },
        { displayName: 'Planning plan fixture', createTransport: (profile, key, options) => createApiConnection({ ...profile, baseUrl }, key, options) });
  }
  const result = await created.worker.run(f.project.id, f.reviewId, new AbortController().signal); await created.drain();
  assert.deepEqual(failures, []);
  return { result, actual };
}
function verifyRequests(f, actual, source) {
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const requests = archive.rows.book_review_requests.filter(row => JSON.parse(row.binding).version === 'book-review-request-v4');
  assert.equal(requests.length, actual.length); const used = new Set();
  for (const row of requests) {
    const request = f.store.getBookReviewRequest(f.project.id, row.id), binding = request.binding;
    const delivery = JSON.parse(archive.rows.book_review_deliveries.find(value => value.request_id === row.id).payload);
    const index = actual.findIndex((value, index) => !used.has(index) && hashText(value.serialized) === delivery.requestHash); assert(index >= 0); used.add(index);
    const sent = actual[index], raw = f.store.getReceivedBookReviewOutput(f.project.id, row.id), bill = f.store.getBillingRequest(row.id);
    assert.deepEqual(binding.input, sent.input); assert.equal(binding.packet.text, JSON.stringify(sent.input));
    assert.equal(binding.inputHash, hashText(binding.packet.text)); assert.equal(delivery.packetHash, binding.inputHash);
    assert.equal(delivery.bindingHash, hash(binding)); assert.equal(delivery.role, 'user'); assert.equal(delivery.occurrences, 1);
    assert.equal(raw.raw.toolCalls[0].name, 'submit_book_synthesis'); assert.equal(raw.raw.toolCalls[0].arguments, JSON.stringify(sent.submission));
    assert.equal(request.outcome.status, 'succeeded'); assert.equal(bill.status, 'succeeded');
    assert.equal(bill.snapshot.version, 'billing-request-v6'); assert.equal(bill.subject.stage, 'synthesis'); assert.equal(bill.subject.scopePurpose, 'book-repair-plan');
    assert.equal(bill.subject.bindingHash, hash(binding)); assert.equal(bill.subject.scopeId, binding.scopeId); assert.equal(bill.subject.scopeHash, binding.scopeHash);
    assert.equal(bill.source, source === 'api' ? 'custom-api' : source);
    assert.equal(bill.usage.status, 'known'); assert.equal(bill.usage.inputTokens, 100); assert.equal(bill.usage.outputTokens, 40);
    assert.equal(bill.mode, source === 'api' ? 'api' : 'subscription');
    assert.equal(bill.cost.status, 'unknown'); assert.equal(bill.cost.amount, null, 'known tokens do not invent an API or subscription dollar price');
    assert.deepEqual(binding.policy, f.runtime.policy);
  }
  assert.deepEqual(f.store.getBookReviewRuntime(f.project.id, f.reviewId), f.runtime);
  const usage = f.store.getBookReviewExecutionProgress(f.project.id, f.reviewId).usage;
  assert.equal(usage.totalRequests, f.baseline.totalRequests + actual.length);
  assert.equal(usage.knownInputTokens, f.baseline.knownInputTokens + 100 * actual.length);
  assert.equal(usage.knownOutputTokens, f.baseline.knownOutputTokens + 40 * actual.length);
  assert.equal(f.refresh().usage.totalRequests, usage.totalRequests);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(archive)));
  return { archive, requests };
}

for (const source of ['api', 'chatgpt', 'copilot']) test(`production ${source} factory actually sends and adopts every repair target page with v4 requests and v6 billing`, { timeout: 120000 }, async t => {
  const f = await fixture(t), { result, actual } = await session(t, f, source);
  assert.equal(result.task.reason, 'book-needs-revision'); assert.equal(actual.length, f.expected.length);
  const { archive, requests } = verifyRequests(f, actual, source);
  const planning = f.store.getBookRepairPlanningProgress(f.project.id, f.run.id);
  assert.equal(planning.required, true); assert.equal(planning.ready, true); assert.equal(planning.targetCount, 2);
  assert.equal(planning.plannedTargets, 2); assert.equal(planning.unavailableTargets, 0); assert.equal(planning.pendingScopeId, null);
  const expectedResults = [];
  for (const [index, item] of actual.entries()) {
    const expected = f.expected[index], scope = item.input.scope;
    assert.equal(scope.targetIndex, expected.targetIndex); assert.equal(scope.document.page.index, expected.page.index);
    const saved = archive.rows.book_review_work_results.find(row => row.scope_id === item.input.scopeId); assert(saved);
    assert.deepEqual(JSON.parse(saved.payload), item.submission); assert.equal(saved.hash, hash(item.submission));
    expectedResults.push({ scopeId: item.input.scopeId, scopeHash: item.input.scopeHash, requestId: saved.request_id, resultId: saved.id, resultHash: saved.hash });
    if (scope.document.page.index === 0) assert.equal(scope.previous, null);
    else { const previous = actual[index - 1]; assert.deepEqual(scope.previous, { resultHash: hash(previous.submission), summary: previous.submission.summary, status: previous.submission.status }); }
  }
  assert.equal(planning.resultSetHash, hash(expectedResults));
  for (const [index, document] of f.documents.entries()) assert.equal(actual.filter(item => item.input.scope.targetIndex === index).map(item => item.input.scope.document.page.text).join(''), document.pages.map(page => page.text).join(''));
  const task = f.advance(); assert.equal(task.step.kind, 'write'); assert.equal(task.repairRounds, 1);
  assert.equal(f.repair.version, 'book-completion-repair-v2'); assert.deepEqual(f.repair.targets, f.universe.commitment);
  assert.equal(f.repair.planning.resultSetHash, planning.resultSetHash); assert.equal(f.repair.planning.workItemCount, 2);
  assert.equal(Object.hasOwn(f.repair, 'issues'), false); assert.equal(Object.hasOwn(f.repair, 'concerns'), false);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
  t.diagnostic(JSON.stringify({ source, targets: planning.targetCount, pages: actual.length, adopted: expectedResults.length,
    requests: requests.length, maxWireBytes: Math.max(...actual.map(item => Buffer.byteLength(item.serialized))),
    maxInputBytes: Math.max(...actual.map(item => Buffer.byteLength(JSON.stringify(item.input)))), parentRepairRounds: task.repairRounds }));
});

test('paid invalid final planning page retains raw, delivery and charges but cannot complete coverage or create a writer', { timeout: 120000 }, async t => {
  const f = await fixture(t), { result, actual } = await session(t, f, 'api', { rejectLast: true });
  assert.equal(result.task.status, 'paused'); assert.equal(result.task.reason, 'review-recovery-unavailable');
  const { archive, requests } = verifyRequests(f, actual, 'api');
  const last = actual.at(-1); assert(last); assert.equal(last.input.scope.targetIndex, 1); assert.equal(last.submission.actions.length, 0);
  const finalRequests = requests.filter(row => JSON.parse(row.binding).scopeId === last.input.scopeId);
  assert.equal(finalRequests.length, 1, 'a paid invalid result must not trigger another purchase of that page');
  assert.equal(requests.length, f.expected.length);
  for (const row of finalRequests) assert.equal(archive.rows.book_review_work_results.some(value => value.request_id === row.id), false);
  const planning = f.store.getBookRepairPlanningProgress(f.project.id, f.run.id);
  assert.equal(planning.ready, false); assert.equal(planning.plannedTargets, 1); assert.equal(planning.resultSetHash, null); assert.equal(planning.pendingScopeId, last.input.scopeId);
  // Even with a provider that would now return a valid plan, ordinary resume
  // must retain the paid result and stop without making another request.
  f.store.resumeBookReviewTask(f.project.id, f.reviewId);
  const resumed = await session(t, f, 'api');
  assert.deepEqual(resumed.actual, []);
  assert.equal(resumed.result.task.status, 'paused'); assert.equal(resumed.result.task.reason, 'review-recovery-unavailable');
  assert.deepEqual(resumed.result.progress.usage, result.progress.usage);
  assert.deepEqual(f.store.getBookRepairPlanningProgress(f.project.id, f.run.id), planning);
  const parent = f.advance(); assert.equal(parent.status, 'paused'); assert.equal(parent.reason, 'book-repair-planning-incomplete');
  assert.equal(parent.step.kind, 'review'); assert.equal(parent.repairRounds, 0);
  const restored = f.open(); restored.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' });
  assert.deepEqual(restored.getBookRepairPlanningProgress(f.project.id, f.run.id), planning);
  for (const row of finalRequests) {
    assert.deepEqual(restored.getBillingRequest(row.id), f.store.getBillingRequest(row.id));
    assert.deepEqual(restored.getReceivedBookReviewOutput(f.project.id, row.id), f.store.getReceivedBookReviewOutput(f.project.id, row.id));
  }
  t.diagnostic(JSON.stringify({ pages: f.expected.length, paidRequests: actual.length, finalPaidUnadopted: finalRequests.length, ready: planning.ready, repairRounds: parent.repairRounds }));
});
