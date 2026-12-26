import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { aggregateFixture, aggregateSubmission, aggregateTool } from './helpers/book-aggregate-review-fixture.mjs';
import { metadata } from './helpers/book-review-execution-fixture.mjs';
import { createApiBookReviewSession, createChatGptBookReviewSession, createCopilotBookReviewSession } from '../dist/agent/book-review-session.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';

const inputFrom = body => {
  const user = (body.messages ?? body.input).find(message => message.role === 'user');
  const text = typeof user.content === 'string' ? user.content : user.content.find(part => ['text', 'input_text'].includes(part.type)).text;
  return JSON.parse(text.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''));
};
function resumed(f) { f.store.pauseBookReviewLease(f.lease, 'continue-aggregate'); f.store.resumeBookReviewTask(f.project.id, f.task.id); }

for (const source of ['api', 'chatgpt']) test(`production ${source} resumes an interrupted aggregate scope and adopts a current-basis gate without resetting historical cost`, async t => {
  const f = aggregateFixture(t), pending = f.prepareAggregate(), actual = [], failures = []; let pauseOnce = true;
  const server = createServer((req, res) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const serialized = Buffer.concat(chunks).toString(), body = JSON.parse(serialized), input = inputFrom(body), toolName = aggregateTool(input);
      assert.equal(input.scope.version, 'book-aggregate-review-scope-v5');
      const tools = body.tools.flatMap(tool => tool.type === 'namespace' ? tool.tools : [tool.function ?? tool]);
      assert.deepEqual(tools.map(tool => tool.name), [toolName]);
      const submission = aggregateSubmission(input); actual.push({ serialized, input, submission, toolName });
      if (pauseOnce) { pauseOnce = false; f.store.pauseBookReviewTask(f.project.id, f.task.id, 'pause-aggregate-response'); }
      res.writeHead(200, { 'content-type': 'text/event-stream' }); const emit = value => res.write(`data: ${JSON.stringify(value)}\n\n`), args = JSON.stringify(submission);
      if (body.input) {
        const item = { id: 'fc-aggregate', call_id: 'call-aggregate', type: 'function_call', name: toolName, namespace: 'novel', arguments: '', status: 'in_progress' };
        emit({ type: 'response.created', response: { id: 'response-aggregate', object: 'response', status: 'in_progress', output: [] } });
        emit({ type: 'response.output_item.added', output_index: 0, item });
        emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args });
        emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args });
        const final = { ...item, arguments: args, status: 'completed' }; emit({ type: 'response.output_item.done', output_index: 0, item: final });
        emit({ type: 'response.completed', response: { id: 'response-aggregate', object: 'response', status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 40 } } }); res.end();
      } else {
        const base = { id: 'response-aggregate', object: 'chat.completion.chunk', created: 1, model: metadata.modelId };
        emit({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-aggregate', type: 'function', function: { name: toolName, arguments: args } }] }, finish_reason: null }] });
        emit({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } }); res.end('data: [DONE]\n\n');
      }
    } catch (error) { failures.push(error); if (!res.headersSent) res.writeHead(500); res.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const makeSession = () => source === 'api' ? createApiBookReviewSession(f.store, { id: metadata.connectionId, modelId: metadata.modelId, protocol: 'openai-completions', baseUrl },
    'synthetic-aggregate-key', { displayName: 'Aggregate fixture', connectionRevision: 1 })
    : createChatGptBookReviewSession(f.store, { id: metadata.connectionId, registrationId: 'oaiapp_fixture', modelId: metadata.modelId },
      { async useAccessToken(_id, operation, signal) { return operation('synthetic-aggregate-plan', signal ?? new AbortController().signal); } },
      { displayName: 'Aggregate plan fixture', createTransport: (profile, key, options) => createApiConnection({ ...profile, baseUrl }, key, options) });
  resumed(f); const first = makeSession(); await first.worker.run(f.project.id, f.task.id, new AbortController().signal); await first.drain();
  assert.deepEqual(failures, []); assert.deepEqual(actual[0].input, pending);
  const old = f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).items.find(row => row.binding.version === 'book-review-request-v3'); assert(old);
  const historicalBill = f.store.getBillingRequest(old.id), historicalRaw = f.store.getReceivedBookReviewOutput(f.project.id, old.id); assert(historicalRaw);
  assert.equal(f.store.getBookAggregateReviewProgress(f.project.id, f.run.id).pendingScopeId, pending.scopeId);
  f.store.resumeBookReviewTask(f.project.id, f.task.id); const second = makeSession();
  const result = await second.worker.run(f.project.id, f.task.id, new AbortController().signal); await second.drain();
  assert.deepEqual(failures, []); assert.equal(actual.filter(item => item.input.scopeId === pending.scopeId).length, 1);
  assert.equal(new Set(actual.map(item => item.input.scopeId)).size, actual.length);
  assert.equal(result.task.status, 'paused'); assert.equal(result.task.reason, 'book-review-passed');
  const progress = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id); assert.equal(progress.gateAllowed, true); assert.equal(progress.current, true);
  assert.equal(progress.finalVerdict, 'complete'); assert(progress.finalResultId); assert.equal(progress.pendingScopeId, null);
  assert.deepEqual(f.store.getBillingRequest(old.id), historicalBill); assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, old.id), historicalRaw);
  assert.deepEqual(f.store.getBookReviewRuntime(f.project.id, f.task.id).policy.budget, f.budget);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  for (const row of archive.rows.book_review_requests.filter(row => JSON.parse(row.binding).version === 'book-review-request-v3')) {
    const binding = JSON.parse(row.binding), captured = actual.find(item => item.input.scopeId === binding.scopeId), raw = f.store.getReceivedBookReviewOutput(f.project.id, row.id).raw;
    const bill = f.store.getBillingRequest(row.id), proof = JSON.parse(archive.rows.book_review_deliveries.find(delivery => delivery.request_id === row.id).payload);
    assert.equal(bill.snapshot.version, 'billing-request-v5'); assert.equal(bill.subject.scopePurpose, binding.input.scope.purpose); assert.equal(bill.subject.bindingHash, hash(binding));
    assert.equal(bill.source, source === 'api' ? 'custom-api' : 'chatgpt'); assert.equal(raw.toolCalls[0].name, captured.toolName);
    assert.equal(proof.requestHash, hashText(captured.serialized)); assert.equal(raw.toolCalls[0].arguments, JSON.stringify(captured.submission));
  }
  assert.doesNotThrow(() => f.store.inspectProjectBackup(JSON.stringify(archive)));
});

test('native aggregate requests consume the same host cap and stop before a final request when only one slot remains', async t => {
  const probe = aggregateFixture(t), baseline = probe.store.getBookReviewExecutionProgress(probe.project.id, probe.task.id).usage.totalRequests;
  const f = aggregateFixture(t, { executionBudget: { maxRequests: baseline + 1, unknownUsagePolicy: 'allow-with-request-cap' } }), actual = [];
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, baseline); resumed(f);
  const run = createCopilotBookReviewSession(f.store, { id: metadata.connectionId, accountId: 'synthetic-aggregate-account', modelId: 'gpt-4.1' },
    { async useAccessToken(_account, operation, signal) { return operation('synthetic-aggregate-token', signal ?? new AbortController().signal, { expiresAt: null }); } },
    { displayName: 'Native aggregate fixture', experimental: true, timeoutMs: 20000, testOnly: {
      provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-loopback-key' },
      fetch: async (_url, options) => {
        const body = JSON.parse(options.body), input = inputFrom(body), toolName = aggregateTool(input), submission = aggregateSubmission(input);
        assert.deepEqual(body.tools.map(tool => tool.function.name), [toolName]); actual.push({ input, submission });
        return Response.json({ id: 'native-aggregate', object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [{ index: 0,
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-aggregate', type: 'function', function: { name: toolName, arguments: JSON.stringify(submission) } }] },
          finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } });
      },
    } });
  const result = await run.worker.run(f.project.id, f.task.id, new AbortController().signal); await run.drain();
  assert.equal(actual.length, 1); assert.equal(result.task.reason, 'review-budget-reached'); assert.equal(result.progress.usage.totalRequests, baseline + 1);
  const progress = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id); assert.equal(progress.finalResultId, null); assert.equal(progress.gateAllowed, null); assert(progress.pendingScopeId);
  const request = f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).items.find(row => row.binding.version === 'book-review-request-v3'); assert(request);
  const bill = f.store.getBillingRequest(request.id); assert.equal(bill.snapshot.version, 'billing-request-v5'); assert.equal(bill.source, 'copilot'); assert.equal(bill.mode, 'subscription');
  assert.equal(f.store.getReceivedBookReviewOutput(f.project.id, request.id).raw.toolCalls[0].arguments, JSON.stringify(actual[0].submission));
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});
