import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
import { fixture } from './helpers/book-review-execution-fixture.mjs';
import { sourceSubmission } from './helpers/book-source-review-fixture.mjs';
import { assessment } from './helpers/book-issue-review-fixture.mjs';
import { isAggregate, aggregateSubmission, aggregateTool } from './helpers/book-aggregate-review-fixture.mjs';

async function setup(t, script) {
  const cleanup = []; t.after(async () => { for (const operation of cleanup.reverse()) await operation(); });
  const f = fixture({ after(fn) { cleanup.push(fn); } }); f.store.cancelBookReviewTask(f.project.id, f.task.id);
  const inputs = [], failures = [];
  const model = createServer((req, res) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()), user = body.messages.find(message => message.role === 'user');
      const input = JSON.parse(typeof user.content === 'string' ? user.content : user.content.find(part => part.type === 'text').text); inputs.push(input);
      await script?.(input, res);
      const source = ['book-source-review-scope-v1', 'book-source-review-scope-v2'].includes(input.scope?.version),
        issue = ['book-issue-review-scope-v1', 'book-issue-review-scope-v2'].includes(input.scope?.version),
        reader = input.scope?.version === 'book-reader-scope-v1';
      const toolName = isAggregate(input) ? aggregateTool(input) : source ? 'submit_book_synthesis' : issue ? 'submit_book_issue_review' : reader ? 'submit_book_reader' : 'submit_book_assessment';
      assert.deepEqual(body.tools.map(tool => tool.function.name), [toolName]);
      const value = isAggregate(input) ? aggregateSubmission(input) : source ? sourceSubmission(input) : issue ? assessment(input) : reader ? {
        version: 'book-reader-action-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, action: 'assess', assessment: {
          version: 'book-review-leaf-v1', unitId: input.scope.unitId, unitHash: input.scope.unitHash, view: 'reader-sequential',
          status: 'assessed', summary: '本段读到她已经上船，尚未获知旧信的后续。', findings: [], sourceAssessments: [],
        },
      } : { version: 'book-review-leaf-v1', unitId: input.unitId, unitHash: input.unitHash, view: input.view,
        status: 'assessed', summary: '本段读到她已经上船，尚未获知旧信的后续。', findings: [],
        sourceAssessments: input.view === 'reader-sequential' ? [] : input.payload.items.map(item => ({ itemId: item.id, itemHash: item.contentHash,
          disposition: input.sourceParts?.find(part => part.partId === item.id)?.role === 'header' ? 'unavailable' : 'context', reason: '本页的局部观察。' })) };
      const base = { id: 'completion', object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-assess', type: 'function', function: { name: toolName, arguments: JSON.stringify(value) } }] }, finish_reason: null }] })}\n\n`);
      res.end(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } })}\n\ndata: [DONE]\n\n`);
    } catch (error) { failures.push(error); if (!res.headersSent) res.writeHead(500); res.end(); }
  })(); });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => { model.closeAllConnections(); await new Promise(resolve => model.close(resolve)); });
  const secrets = new Map(), connections = new ConnectionStore(':memory:', { vault: {
    async protect(value) { const id = randomUUID(); secrets.set(id, value); return id; }, async unprotect(id) { return secrets.get(id); },
  } }); cleanup.push(() => connections.close());
  const connection = await connections.upsert({ displayName: '本地机制检查', profile: { protocol: 'openai-completions', modelId: 'fixture-model', baseUrl: `http://127.0.0.1:${model.address().port}/v1` }, apiKey: 'synthetic-book-key' });
  const app = await startWorkbench({ store: f.store, connections, port: 0 }); cleanup.push(() => app.close());
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  const api = async (path, body, useToken = true) => {
    const response = await fetch(app.url + '/api' + path, { ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      headers: { 'content-type': 'application/json', ...(useToken ? { 'x-novel-session': token } : {}) } });
    return { status: response.status, body: await response.json() };
  };
  return { ...f, app, connection, api, inputs, failures, base: `/projects/${f.project.id}/book-reviews`,
    settings: { connectionId: connection.id, budget: { maxRequests: 30, unknownUsagePolicy: 'stop' } } };
}

test('workbench starts actual whole-book requests, paginates adopted findings and exposes independent billing without local authority', async t => {
  const f = await setup(t), start = await f.api(f.base, { requestId: 'http-review', ...f.settings }); assert.equal(start.status, 200);
  const task = start.body.task; await f.app.bookReviewRunner.wait(task.id); assert.deepEqual(f.failures, []);
  const details = await f.api(`${f.base}/${task.id}`); assert.equal(details.status, 200); assert.equal(details.body.active, false);
  assert.equal(details.body.task.status, 'paused'); assert.equal(details.body.task.reason, 'book-review-passed');
  assert.equal(details.body.progress.assessedUnits, details.body.progress.totalUnits); assert(f.inputs.length >= 2);
  assert(f.inputs.some(input => input.scope?.version === 'book-reader-scope-v1'));
  assert(f.inputs.some(input => input.scope?.purpose === 'source-part')); assert(f.inputs.some(input => input.scope?.purpose === 'source-classify'));
  const assessments = await f.api(`${f.base}/${task.id}/assessments?limit=1`); assert.equal(assessments.body.items.length, 1); assert.equal(assessments.body.nextOffset, 1);
  const requests = await f.api(`${f.base}/${task.id}/requests?limit=1`); assert.equal(requests.status, 200);
  assert.equal(requests.body.items[0].binding, undefined); assert.equal(JSON.stringify(requests.body).includes('synthetic-book-key'), false);
  const readerRequests = (await f.api(`${f.base}/${task.id}/requests?limit=100`)).body.items.filter(item => item.stage === 'reader');
  assert(readerRequests.length > 0); assert(readerRequests.every(item => typeof item.unitId === 'string' && typeof item.unitHash === 'string'));
  const billing = await f.api(`/billing?projectId=${f.project.id}&bookReviewTaskId=${task.id}`);
  assert.equal(billing.status, 200); assert.equal(billing.body.summary.totalRequests, f.inputs.length); assert(billing.body.rows.every(row => row.subject.kind === 'book-review' && row.chapter === null));
  assert.equal((await f.api(`/billing?imageTaskId=${task.id}`)).body.summary.totalRequests, 0);
  assert.equal((await f.api(`${f.base}/${task.id}/requests?limit=101`)).status, 400);
  assert.equal((await f.api(`${f.base}/missing-task`)).status, 404);
});

test('book routes reject unsupported input before model I/O; fixed request budget survives resume', async t => {
  const f = await setup(t), body = { requestId: 'budget-http', ...f.settings, budget: { maxRequests: 1, unknownUsagePolicy: 'stop' } };
  assert.equal((await f.api(f.base, body, false)).status, 403);
  assert.equal((await f.api(f.base, { ...body, token: 'not-a-host-ticket' })).status, 400);
  assert.equal((await f.api(f.base, { ...body, budget: { maxRequests: 0, unknownUsagePolicy: 'stop' } })).status, 400);
  assert.equal(f.inputs.length, 0);
  const start = await f.api(f.base, body); assert.equal(start.status, 200); const id = start.body.task.id;
  await f.app.bookReviewRunner.wait(id); assert.equal(f.inputs.length, 1);
  assert.equal((await f.api(`${f.base}/${id}`)).body.task.reason, 'review-budget-reached');
  const larger = await f.api(`${f.base}/${id}/resume`, f.settings); assert.equal(larger.status, 409); assert.equal(f.inputs.length, 1);
  const same = await f.api(`${f.base}/${id}/resume`, { connectionId: f.connection.id, budget: body.budget }); assert.equal(same.status, 200);
  await f.app.bookReviewRunner.wait(id); assert.equal(f.inputs.length, 1);
});

test('pause route bypasses queued mutations and shutdown drains a running book transport', async t => {
  let entered; const arrived = new Promise(resolve => { entered = resolve; });
  const f = await setup(t, async (_input, response) => { entered(); await new Promise(resolve => response.once('close', resolve)); });
  const start = await f.api(f.base, { requestId: 'pause-http', ...f.settings }); assert.equal(start.status, 200);
  const id = start.body.task.id; await arrived;
  const pause = await f.api(`${f.base}/${id}/pause`, {}); assert.equal(pause.status, 200);
  await f.app.bookReviewRunner.wait(id); assert.equal(f.store.getBookReviewTask(f.project.id, id).status, 'paused');
  const billing = f.store.listBillingRequests({ bookReviewTaskId: id }); assert.equal(billing.summary.totalRequests, 1); assert.equal(billing.summary.pendingRequests, 0);
  await f.app.close(); assert.equal(f.app.bookReviewRunner.isActive(id), false);
});
