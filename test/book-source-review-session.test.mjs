import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { sourceFixture, sourceSubmission } from './helpers/book-source-review-fixture.mjs';
import { issueFixture, assessment } from './helpers/book-issue-review-fixture.mjs';
import { metadata } from './helpers/book-review-execution-fixture.mjs';
import { isAggregate, aggregateSubmission, aggregateTool } from './helpers/book-aggregate-review-fixture.mjs';
import { createApiBookReviewSession, createChatGptBookReviewSession, createCopilotBookReviewSession } from '../dist/agent/book-review-session.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';

const inputFrom = body => {
  const message = (body.messages ?? body.input).find(message => message.role === 'user');
  const text = typeof message.content === 'string' ? message.content : message.content.find(part => ['text', 'input_text'].includes(part.type)).text;
  return JSON.parse(text.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''));
};
const isSource = input => ['book-source-review-scope-v1', 'book-source-review-scope-v2'].includes(input.scope.version);
const isIssue = input => ['book-issue-review-scope-v1', 'book-issue-review-scope-v2'].includes(input.scope.version);
const toolFor = input => isAggregate(input) ? aggregateTool(input) : isSource(input) ? 'submit_book_synthesis' : 'submit_book_issue_review';
async function transport(t, choose) {
  const actual = [], errors = [];
  const server = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const serialized = Buffer.concat(chunks).toString(), body = JSON.parse(serialized), input = inputFrom(body), toolName = toolFor(input);
      const tools = body.tools.flatMap(tool => tool.type === 'namespace' ? tool.tools : [tool.function ?? tool]);
      assert.equal(tools.length, 1); assert.equal(tools[0].name, toolName);
      const submitted = isAggregate(input) ? aggregateSubmission(input) : await choose(input); actual.push({ serialized, input, submitted, toolName });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`), args = JSON.stringify(submitted);
      if (body.input) {
        const item = { id: 'fc-source', call_id: 'call-source', type: 'function_call', name: toolName, namespace: 'novel', arguments: '', status: 'in_progress' };
        emit({ type: 'response.created', response: { id: 'response-source', object: 'response', status: 'in_progress', output: [] } });
        emit({ type: 'response.output_item.added', output_index: 0, item });
        emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args });
        emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args });
        const final = { ...item, arguments: args, status: 'completed' }; emit({ type: 'response.output_item.done', output_index: 0, item: final });
        emit({ type: 'response.completed', response: { id: 'response-source', object: 'response', status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 40 } } }); response.end();
      } else {
        const base = { id: 'response-source', object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
        emit({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-source', type: 'function', function: { name: toolName, arguments: args } }] }, finish_reason: null }] });
        emit({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } }); response.end('data: [DONE]\n\n');
      }
    } catch (error) { errors.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { actual, errors, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}
function resume(f) { f.store.pauseBookReviewLease(f.lease, 'continue-source-review'); f.store.resumeBookReviewTask(f.project.id, f.task.id); }
function session(f, remote, source) {
  return source === 'api' ? createApiBookReviewSession(f.store, { id: metadata.connectionId, modelId: metadata.modelId, protocol: 'openai-completions', baseUrl: remote.baseUrl },
    'synthetic-source-key', { displayName: 'Source API fixture', connectionRevision: 1 })
    : createChatGptBookReviewSession(f.store, { id: metadata.connectionId, registrationId: 'oaiapp_fixture', modelId: metadata.modelId },
      { async useAccessToken(_account, operation, signal) { return operation('synthetic-source-plan', signal ?? new AbortController().signal); } },
      { displayName: 'Source plan fixture', createTransport: (profile, key, options) => createApiConnection({ ...profile, baseUrl: remote.baseUrl }, key, options) });
}

for (const source of ['api', 'chatgpt']) test(`production ${source} reviews actual source parts and parents before evidence-based issues without marking the book complete`, async t => {
  const f = sourceFixture(t); let firstSource;
  const remote = await transport(t, input => {
    if (isIssue(input)) return assessment(input);
    firstSource ??= input.scope.source.itemId;
    return sourceSubmission(input, { propose: input.scope.source.itemId === firstSource });
  });
  resume(f); const run = session(f, remote, source), result = await run.worker.run(f.project.id, f.task.id, new AbortController().signal); await run.drain();
  assert.deepEqual(remote.errors, []); assert.equal(result.task.status, 'paused'); assert.equal(result.task.reason, 'book-needs-revision');
  const sources = remote.actual.filter(item => isSource(item.input)), issues = remote.actual.filter(item => isIssue(item.input));
  assert(sources.every(item => item.input.scope.version === 'book-source-review-scope-v2'));
  assert(sources.some(item => item.input.scope.purpose === 'source-part')); assert(sources.some(item => item.input.scope.purpose === 'source-classify')); assert(issues.length > 0);
  assert(issues.every(item => item.input.scope.version === 'book-issue-review-scope-v2'));
  assert(issues.some(item => item.input.scope.phase === 'original-page' && item.submitted.action === 'page'));
  assert(issues.some(item => item.input.scope.phase === 'decision' && item.submitted.action === 'assess'));
  const issueProgress = f.store.getBookIssueReviewProgress(f.project.id, f.run.id);
  assert.equal(issueProgress.pageRequests, issues.filter(item => item.submitted.action === 'page').length);
  assert.equal(issueProgress.assessedIssues, issues.filter(item => item.submitted.action === 'assess').length);
  assert(sources.some(item => item.input.scope.candidatePage !== null));
  for (const item of sources) {
    assert.deepEqual(item.submitted.candidateSet, item.input.scope.candidateSet);
    if (item.input.scope.purpose === 'source-classify') assert.deepEqual(item.submitted.candidates, []);
  }
  const firstIssue = remote.actual.findIndex(item => isIssue(item.input)); assert.equal(firstIssue, sources.length);
  const progress = f.store.getBookSourceReviewProgress(f.project.id, f.run.id); assert.equal(progress.classifiedSources, progress.sourceCount); assert.equal(progress.pendingScopeId, null);
  assert.equal(result.progress.usage.totalRequests, f.units.length + remote.actual.length);
  const archiveText = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(archiveText);
  const registrations = archive.rows.book_review_work_scopes.filter(row => row.purpose === 'source-register');
  assert(registrations.length > 0);
  for (const scope of registrations) {
    assert.equal(scope.stage, 'host-import');
    assert(archive.rows.book_review_ledger_rounds.some(row => row.scope_id === scope.id));
    assert.equal(archive.rows.book_review_work_results.filter(row => row.scope_id === scope.id).length, 0);
    assert.equal(archive.rows.book_review_requests.filter(row => JSON.parse(row.binding).scopeId === scope.id).length, 0);
  }
  for (const captured of remote.actual) {
    const request = archive.rows.book_review_requests.find(row => JSON.parse(row.binding).scopeId === captured.input.scopeId); assert(request);
    const binding = JSON.parse(request.binding), stage = captured.toolName === 'submit_book_final_review' ? 'final-review' : captured.toolName === 'submit_book_synthesis' ? 'synthesis' : 'issue-review';
    assert.equal(binding.stage, stage); assert.equal(binding.packet.stage, stage); assert.equal(binding.packet.text, JSON.stringify(captured.input));
    const bill = f.store.getBillingRequest(request.id); assert.equal(bill.snapshot.version, isAggregate(captured.input) ? 'billing-request-v5' : 'billing-request-v4'); assert.equal(bill.subject.stage, stage);
    assert.equal(bill.snapshot.billing.source, source === 'api' ? 'custom-api' : 'chatgpt'); assert.equal(bill.subject.bindingHash, hash(binding));
    const raw = f.store.getReceivedBookReviewOutput(f.project.id, request.id).raw; assert.equal(raw.toolCalls[0].name, captured.toolName); assert.equal(raw.toolCalls[0].arguments, JSON.stringify(captured.submitted));
    const delivery = JSON.parse(archive.rows.book_review_deliveries.find(row => row.request_id === request.id).payload);
    assert.equal(delivery.requestHash, hashText(captured.serialized)); assert.equal(delivery.packetHash, hashText(binding.packet.text));
  }
  assert.doesNotThrow(() => f.store.inspectProjectBackup(archiveText)); const restored = f.open(); restored.restoreProjectBackup(archiveText, { mode: 'import' });
  assert.deepEqual(restored.getBookSourceReviewProgress(f.project.id, f.run.id), progress);
  assert.deepEqual(restored.listBookReviewIssueHeads(f.project.id, f.run.id), f.store.listBookReviewIssueHeads(f.project.id, f.run.id));
});

test('native Copilot source request uses synthesis tool and preserves raw and V4 subscription cost when the host task budget stops', async t => {
  const f = sourceFixture(t, { executionBudget: { maxRequests: 5, unknownUsagePolicy: 'allow-with-request-cap' } }), actual = [];
  resume(f);
  const run = createCopilotBookReviewSession(f.store, { id: metadata.connectionId, accountId: 'synthetic-source-account', modelId: 'gpt-4.1' },
    { async useAccessToken(_account, operation, signal) { return operation('synthetic-source-token', signal ?? new AbortController().signal, { expiresAt: null }); } },
    { displayName: 'Native source fixture', experimental: true, timeoutMs: 20000, testOnly: {
      provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-loopback-key' },
      fetch: async (_url, options) => {
        const body = JSON.parse(options.body), input = inputFrom(body); assert.equal(input.scope.version, 'book-source-review-scope-v2');
        assert.deepEqual(body.tools.map(tool => tool.function.name), ['submit_book_synthesis']);
        const submitted = sourceSubmission(input); actual.push({ serialized: options.body, input, submitted });
        return Response.json({ id: 'native-source', object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [{ index: 0,
          message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-source', type: 'function', function: { name: 'submit_book_synthesis', arguments: JSON.stringify(submitted) } }] },
          finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } });
      },
    } });
  const result = await run.worker.run(f.project.id, f.task.id, new AbortController().signal); await run.drain();
  assert.equal(actual.length, 1); assert.equal(result.task.status, 'paused'); assert.equal(result.task.reason, 'review-budget-reached'); assert.equal(result.progress.usage.totalRequests, 5);
  const request = f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).items.find(row => row.binding.version === 'book-review-request-v2'); assert(request);
  assert.equal(request.binding.stage, 'synthesis'); const bill = f.store.getBillingRequest(request.id); assert.equal(bill.subject.stage, 'synthesis');
  assert.equal(bill.snapshot.billing.source, 'copilot'); assert.equal(bill.snapshot.billing.mode, 'subscription'); assert.equal(bill.snapshot.billing.revision, null);
  assert.equal(f.store.getReceivedBookReviewOutput(f.project.id, request.id).raw.toolCalls[0].arguments, JSON.stringify(actual[0].submitted));
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), proof = JSON.parse(archive.rows.book_review_deliveries.find(row => row.request_id === request.id).payload);
  assert.equal(proof.requestHash, hashText(actual[0].serialized)); assert.equal(archive.rows.book_review_work_results.length, 1);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(JSON.stringify(archive)));
});

test('worker finishes an existing pending issue scope before source classification can change its ledger epoch', async t => {
  const f = issueFixture(t), pending = f.prepare();
  const remote = await transport(t, input => isIssue(input) ? assessment(input) : sourceSubmission(input));
  resume(f); const run = session(f, remote, 'api'), result = await run.worker.run(f.project.id, f.task.id, new AbortController().signal); await run.drain();
  assert.deepEqual(remote.errors, []); assert.equal(result.task.reason, 'book-needs-revision');
  assert.deepEqual(remote.actual[0].input, pending); assert.equal(remote.actual[0].toolName, 'submit_book_issue_review');
  assert(remote.actual.slice(1).some(item => item.toolName === 'submit_book_synthesis'));
  assert.equal(f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items[0].version, 2);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});
