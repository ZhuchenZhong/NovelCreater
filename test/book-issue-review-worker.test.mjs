import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { issueFixture } from './helpers/book-issue-review-fixture.mjs';
import { issuePageResponse } from './helpers/book-issue-review-page-response.mjs';
import { drainSources } from './helpers/book-source-review-fixture.mjs';
import { isAggregate, aggregateSubmission, aggregateTool } from './helpers/book-aggregate-review-fixture.mjs';
import { metadata } from './helpers/book-review-execution-fixture.mjs';
import { createApiBookReviewSession, createChatGptBookReviewSession } from '../dist/agent/book-review-session.js';
import { createApiConnection } from '../dist/agent/api-connection.js';

async function transport(t, choose) {
  const inputs = [], errors = [];
  const server = createServer((req, res) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()), user = (body.messages ?? body.input).find(message => message.role === 'user');
      const input = JSON.parse(typeof user.content === 'string' ? user.content : user.content.find(part => ['text','input_text'].includes(part.type)).text);
      inputs.push(input); const aggregate = isAggregate(input), toolName = aggregate ? aggregateTool(input) : 'submit_book_issue_review';
      if (!aggregate) assert.equal(input.scope.version, 'book-issue-review-scope-v2');
      const value = aggregate ? aggregateSubmission(input) : choose ? await choose(input, inputs) : issuePageResponse(input, inputs);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = value => res.write(`data: ${JSON.stringify(value)}\n\n`);
      if (body.input) {
        const item = { id: 'fc-issue', call_id: 'call-issue', type: 'function_call', name: toolName, namespace: 'novel', arguments: '', status: 'in_progress' };
        emit({ type: 'response.created', response: { id: 'response-issue', object: 'response', status: 'in_progress', output: [] } });
        emit({ type: 'response.output_item.added', output_index: 0, item });
        const args = JSON.stringify(value), final = { ...item, arguments: args, status: 'completed' };
        emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args });
        emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args });
        emit({ type: 'response.output_item.done', output_index: 0, item: final });
        emit({ type: 'response.completed', response: { id: 'response-issue', object: 'response', status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 40 } } });
        res.end();
      } else {
        const base = { id: 'response-issue', object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
        emit({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-issue', type: 'function', function: { name: toolName, arguments: JSON.stringify(value) } }] }, finish_reason: null }] });
        emit({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } }); res.end('data: [DONE]\n\n');
      }
    } catch (error) { errors.push(error); if (!res.headersSent) res.writeHead(500); res.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { inputs, errors, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}
function resumed(f) { f.store.pauseBookReviewLease(f.lease, 'continue-issues'); f.store.resumeBookReviewTask(f.project.id, f.task.id); }
function session(f, remote, source) {
  return source === 'api' ? createApiBookReviewSession(f.store, { id: metadata.connectionId, modelId: metadata.modelId, protocol: 'openai-completions', baseUrl: remote.baseUrl },
    'synthetic-issue-key', { displayName: 'Issue fixture', connectionRevision: 1 })
    : createChatGptBookReviewSession(f.store, { id: metadata.connectionId, registrationId: 'oaiapp_fixture', modelId: metadata.modelId },
      { async useAccessToken(_id, operation, signal) { return operation('synthetic-issue-plan', signal ?? new AbortController().signal); } },
      { displayName: 'Issue fixture plan', createTransport: (profile, key, options) => createApiConnection({ ...profile, baseUrl: remote.baseUrl }, key, options) });
}
for (const source of ['api', 'chatgpt']) test(`production ${source} session searches and adopts cross-chapter issue review with real loopback transport`, async t => {
  const f = issueFixture(t), sourceRequests = drainSources(f), remote = await transport(t); resumed(f); const run = session(f, remote, source);
  const result = await run.worker.run(f.project.id, f.task.id, new AbortController().signal); await run.drain();
  assert.deepEqual(remote.errors, []); assert.equal(result.task.reason, 'book-review-passed'); assert.equal(result.task.status, 'paused');
  const issues = remote.inputs.filter(input => !isAggregate(input));
  assert(issues.some(input => input.scope.phase === 'original-page'));
  assert.equal(issues.filter(input => input.scope.phase === 'decision').length, 2);
  assert(issues.some(input => input.scope.phase === 'navigation-page' && input.scope.page.locations.some(location => location.chapter === 3)));
  assert.equal(f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items[0].disposition, 'resolved');
  assert.equal(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).assessedIssues, 1);
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, f.units.length + sourceRequests + remote.inputs.length);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('an interrupted issue HTTP request resumes its closed paid page and sends only subsequent scopes', async t => {
  const f = issueFixture(t); let once = true;
  drainSources(f);
  const remote = await transport(t, (input, history) => { if (once) { once = false; f.store.pauseBookReviewTask(f.project.id, f.task.id, 'manual-issue-pause'); } return issuePageResponse(input, history, { resolve: false }); });
  resumed(f); const first = session(f, remote, 'api'); await first.worker.run(f.project.id, f.task.id, new AbortController().signal); await first.drain();
  assert.equal(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).assessedIssues, 0);
  const old = f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).items.find(item => item.binding.version === 'book-review-request-v2' && item.binding.stage === 'issue-review');
  assert(old); assert(f.store.getReceivedBookReviewOutput(f.project.id, old.id));
  f.store.resumeBookReviewTask(f.project.id, f.task.id); const second = session(f, remote, 'api');
  const result = await second.worker.run(f.project.id, f.task.id, new AbortController().signal); await second.drain();
  assert.equal(result.task.reason, 'book-needs-revision');
  const issues = remote.inputs.filter(input => !isAggregate(input)); assert(issues.length > 2);
  assert.notEqual(issues[0].scopeId, issues[1].scopeId); assert.equal(new Set(issues.map(input => input.scopeId)).size, issues.length);
  assert.equal(issues.filter(input => input.scope.phase === 'decision').length, 1);
  assert.equal(f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).items.filter(item => item.binding.scopeId === old.binding.scopeId).length, 1);
  assert.equal(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).assessedIssues, 1);
  assert.equal(f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items[0].disposition, 'open');
});
