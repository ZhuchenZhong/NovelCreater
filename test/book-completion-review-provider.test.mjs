import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { access } from 'node:fs/promises';
import { createCompletionFixture, completionResponse } from './helpers/book-completion-fixture.mjs';
import { metadata } from './helpers/book-review-execution-fixture.mjs';
import { createApiBookReviewSession, createChatGptBookReviewSession, createCopilotBookReviewSession } from '../dist/agent/book-review-session.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { stopCopilotRuntime } from '../dist/agent/copilot-runtime-compat.js';
import { hashText } from '../dist/core/domain.js';

function wireInput(body) {
  const message = (body.messages ?? body.input).find(message => message.role === 'user');
  const content = typeof message.content === 'string' ? message.content : message.content.find(part => ['text', 'input_text'].includes(part.type)).text;
  return JSON.parse(content.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''));
}
function send(response, body, toolName, submission) {
  response.writeHead(200, { 'content-type': 'text/event-stream' }); const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
  const args = JSON.stringify(submission);
  if (body.input) {
    const item = { id: 'fc-completion', call_id: 'call-completion', type: 'function_call', name: toolName, namespace: 'novel', arguments: '', status: 'in_progress' };
    emit({ type: 'response.created', response: { id: 'response-completion', object: 'response', status: 'in_progress', output: [] } });
    emit({ type: 'response.output_item.added', output_index: 0, item });
    emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args });
    emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args });
    const final = { ...item, arguments: args, status: 'completed' }; emit({ type: 'response.output_item.done', output_index: 0, item: final });
    emit({ type: 'response.completed', response: { id: 'response-completion', object: 'response', status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 40 } } }); response.end();
  } else {
    const base = { id: 'response-completion', object: 'chat.completion.chunk', created: 1, model: metadata.modelId };
    emit({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-completion', type: 'function', function: { name: toolName, arguments: args } }] }, finish_reason: null }] });
    emit({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } }); response.end('data: [DONE]\n\n');
  }
}
for (const route of ['api', 'chatgpt', 'copilot']) test(`production ${route} completion child review and target planning authorize a real revision job`, { timeout: 120000 }, async t => {
  const f = createCompletionFixture(t), actual = [], failures = [], directories = [];
  const capture = serialized => {
    const body = JSON.parse(serialized), input = wireInput(body), response = completionResponse(input, { action: 'revision', verdict: 'needs-writing' });
    const names = body.tools.flatMap(tool => tool.type === 'namespace' ? tool.tools : [tool.function ?? tool]).map(tool => tool.name);
    assert.deepEqual(names, [response.toolName]); actual.push({ serialized, input, ...response }); return { body, ...response };
  };
  let session;
  if (route === 'copilot') session = createCopilotBookReviewSession(f.store, { id: metadata.connectionId, accountId: 'synthetic-completion-account', modelId: 'gpt-4.1' },
    { async useAccessToken(_id, operation, signal) { return operation('synthetic-completion-token', signal ?? new AbortController().signal, { expiresAt: null }); } },
    { displayName: 'Completion native fixture', experimental: true, timeoutMs: 20000, testOnly: {
      provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-local-key' },
      fetch: async (_url, options) => {
        const { toolName, submission } = capture(options.body);
        return Response.json({ id: 'completion-native', object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [{ index: 0,
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-completion', type: 'function', function: { name: toolName, arguments: JSON.stringify(submission) } }] },
          finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } });
      }, async stopRuntime(client, child) { directories.push(client.options.baseDirectory); await stopCopilotRuntime(client, child); },
    } });
  else {
    const server = createServer((request, response) => { void (async () => {
      try { const chunks = []; for await (const chunk of request) chunks.push(chunk); const { body, toolName, submission } = capture(Buffer.concat(chunks).toString()); send(response, body, toolName, submission); }
      catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
    })(); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    session = route === 'api' ? createApiBookReviewSession(f.store, { id: metadata.connectionId, modelId: metadata.modelId, protocol: 'openai-completions', baseUrl },
      'synthetic-completion-key', { displayName: 'Completion API fixture', connectionRevision: 1 })
      : createChatGptBookReviewSession(f.store, { id: metadata.connectionId, registrationId: 'oaiapp_fixture', modelId: metadata.modelId },
        { async useAccessToken(_id, operation, signal) { return operation('synthetic-completion-plan', signal ?? new AbortController().signal); } },
        { displayName: 'Completion ChatGPT fixture', createTransport: (profile, token, options) => createApiConnection({ ...profile, baseUrl }, token, options) });
  }
  const result = await session.worker.run(f.project.id, f.reviewId, new AbortController().signal); await session.drain();
  assert.deepEqual(failures, []); for (const directory of directories) await assert.rejects(access(directory), error => error.code === 'ENOENT');
  assert.equal(result.task.reason, 'book-needs-writing'); const final = actual.findLast(item => item.input.scope?.purpose === 'book-final'); assert(final);
  assert.equal(final.input.scope.version, 'book-aggregate-review-scope-v5');
  const planning = actual.filter(item => item.input.scope?.purpose === 'book-repair-plan'); assert(planning.length > 0);
  assert.equal(actual.at(-1), planning.at(-1), 'a current repair child requires actual post-final target planning');
  assert.equal(final.input.scope.repairContext.chapterCount, 1); assert.equal(final.submission.repairPlan.action.kind, 'revision');
  assert.ok(actual.some(item => item.input.version === 'book-review-input-v1')); assert.ok(actual.some(item => item.input.scope?.purpose === 'source-classify'));
  const parent = f.advance(); assert.equal(parent.status, 'running'); assert.equal(parent.step.kind, 'write'); assert.equal(f.child.kind, 'revision');
  assert.equal(f.repair.source.taskId, f.reviewId); assert.notEqual(f.repair.source.taskId, f.oldTask.id);
  assert.equal(f.repair.version, 'book-completion-repair-v2'); assert.deepEqual(f.repair.plan, final.submission.repairPlan);
  assert.equal(f.repair.targets.concernCount, 1); assert.equal(f.repair.plan.targets.concernCount, 0);
  assert.equal(f.repair.targets.count, 1); assert.deepEqual(f.repair.plan.newConcernIndices, [0]);
  assert.equal(Object.hasOwn(f.repair, 'issues'), false); assert.equal(Object.hasOwn(f.repair, 'concerns'), false);
  assert.deepEqual(f.repair.planning.targetSet, f.repair.targets); assert.equal(f.repair.planning.workItemCount, 1);
  assert.ok(f.repair.expectedCandidateId);
  const requests = f.store.listBookReviewRequests(f.project.id, f.reviewId, { limit: 100 }).items;
  const request = requests.find(row => row.binding.version === 'book-review-request-v3' && row.binding.input.scope.purpose === 'book-final'); assert(request);
  assert.equal(f.store.getReceivedBookReviewOutput(f.project.id, request.id).raw.toolCalls[0].arguments, JSON.stringify(final.submission));
  const bill = f.store.getBillingRequest(request.id); assert.equal(bill.snapshot.version, 'billing-request-v5'); assert.equal(bill.source, route === 'api' ? 'custom-api' : route);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const delivery = JSON.parse(archive.rows.book_review_deliveries.find(row => row.request_id === request.id).payload); assert.equal(delivery.requestHash, hashText(final.serialized));
  for (const page of planning) {
    assert.deepEqual(page.input.scope.targetSet, f.repair.targets);
    assert.equal(page.input.scope.finalResultId, f.repair.source.resultId);
    const planned = archive.rows.book_review_work_results.find(row => row.scope_id === page.input.scopeId); assert(planned);
    const plannedRequest = f.store.getBookReviewRequest(f.project.id, planned.request_id);
    assert.equal(plannedRequest.binding.version, 'book-review-request-v4');
    assert.equal(f.store.getBillingRequest(planned.request_id).snapshot.version, 'billing-request-v6');
    assert.equal(f.store.getReceivedBookReviewOutput(f.project.id, planned.request_id).raw.toolCalls[0].arguments, JSON.stringify(page.submission));
    const plannedDelivery = JSON.parse(archive.rows.book_review_deliveries.find(row => row.request_id === planned.request_id).payload);
    assert.equal(plannedDelivery.requestHash, hashText(page.serialized));
  }
  assert.doesNotThrow(() => f.store.inspectProjectBackup(JSON.stringify(archive)));
});
