import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { BookReviewWorker } from '../dist/book-closure/worker.js';
import { PiBookReviewer } from '../dist/agent/pi-book-reviewer.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { createApiBookReviewSession, createChatGptBookReviewSession, createCopilotBookReviewSession } from '../dist/agent/book-review-session.js';
import { startAuthorPlanRead } from './helpers/plan-read-fixture.mjs';
import { CopilotCleanupError, stopCopilotRuntime } from '../dist/agent/copilot-runtime-compat.js';
import { createCompletionFixture, completionReviewWorker } from './helpers/book-completion-fixture.mjs';

const metadata = { connectionId: 'review-connection', modelId: 'fixture-model', protocol: 'openai-completions',
  billing: { source: 'custom-api', mode: 'api', displayName: 'Local mechanism fixture', revision: 1, activity: { operation: 'review' } } };
function leafProjection(input) {
  return input.scope?.version === 'book-reader-scope-v1'
    ? { unitId: input.scope.unitId, unitHash: input.scope.unitHash, view: 'reader-sequential', payload: input.scope.current } : input;
}
function submissionFor(input, assessment) {
  return input.scope?.version === 'book-reader-scope-v1'
    ? { tool: 'submit_book_reader', value: { version: 'book-reader-action-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, action: 'assess', assessment } }
    : { tool: 'submit_book_assessment', value: assessment };
}
function fixture(t, budget = { maxRequests: 30, unknownUsagePolicy: 'stop' }) {
  const f = { now: 10000 }, store = new NovelStore(':memory:', { now: () => f.now }); t.after(() => store.close());
  const project = store.createProject({ title: '渡口', genres: ['现实'], brief: '书外秘密CANARY，读者不得获得。' });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  const plan = { baseCanonRevision: 0, expectedRevision: null, links: [], nodes: [
    { id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '留白。' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '信', intent: '决定。' },
    { id: 'chapter', kind: 'chapter', parentId: 'volume', order: 1, chapter: 1, title: '船', intent: '登船。', targetCharacters: 1000 },
    { id: 'scene', kind: 'scene', parentId: 'chapter', order: 0, title: '岸', intent: '登船。', storyTime: 1, actors: [], viewpoint: null, intendedChange: '选择。', requiredMemoryIds: [] },
  ] };
  store.savePlan(lease, plan, startAuthorPlanRead(store, lease, plan).id);
  const context = store.compileChapterContext(lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } });
  const text = '𠮷她把信折好，登上最后一班船。'.repeat(12);
  const candidate = store.saveCandidate(lease, { text, contextId: context.id, baseCanonRevision: 0, policyHash: project.policyHash });
  for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: project.id, candidateId: candidate.id, kind, status: 'pass', issues: [], textHash: candidate.textHash,
    baseCanonRevision: 0, policyHash: project.policyHash, summary: '机制夹具', ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id });
  const task = store.createBookReviewTask(project.id, { requestId: 'review-one', readingLimits: { maxTextCodePoints: 80, maxPayloadCodePoints: 4000, maxPayloadBytes: 16000, maxRanges: 2 } });
  store.configureBookReviewExecution(project.id, task.id, { connectionId: metadata.connectionId, budget, expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  return Object.assign(f, { store, project, task, text });
}
async function localTransport(t, script) {
  const inputs = [], failures = [];
  const server = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk); const body = JSON.parse(Buffer.concat(chunks).toString());
      const message = (body.messages ?? body.input).find(message => message.role === 'user');
      const input = JSON.parse(typeof message.content === 'string' ? message.content : message.content.find(part => ['text', 'input_text'].includes(part.type)).text);
      inputs.push(input); const custom = await script?.(input, inputs.length), leaf = leafProjection(input);
      const assessment = { version: 'book-review-leaf-v1', unitId: leaf.unitId, unitHash: leaf.unitHash, view: leaf.view, status: 'assessed',
        summary: `读者笔记 ${inputs.length}：她已上船，旧信的意义仍待阅读。`, findings: [],
        sourceAssessments: leaf.view === 'reader-sequential' ? [] : leaf.payload.items.map(item => ({ itemId: item.id, itemHash: item.contentHash,
          disposition: input.sourceParts?.find(part => part.partId === item.id)?.role === 'header' ? 'unavailable' : 'context', reason: '本来源的局部观察，不宣告最终义务判定。' })), ...custom };
      const submission = submissionFor(input, assessment);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      if (body.input) {
        const event = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
        const item = { id: 'fc-assess', call_id: 'call-assess', type: 'function_call', name: submission.tool, namespace: 'novel', arguments: '', status: 'in_progress' };
        event({ type: 'response.created', response: { id: 'resp-assess', object: 'response', status: 'in_progress', output: [] } });
        event({ type: 'response.output_item.added', output_index: 0, item });
        const args = JSON.stringify(submission.value);
        event({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args });
        const final = { ...item, arguments: args, status: 'completed' };
        event({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args });
        event({ type: 'response.output_item.done', output_index: 0, item: final });
        event({ type: 'response.completed', response: { id: 'resp-assess', object: 'response', status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 40 } } });
        response.end(); return;
      }
      const base = { id: 'response', object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-assess', type: 'function', function: { name: submission.tool, arguments: JSON.stringify(submission.value) } }] }, finish_reason: null }] })}\n\n`);
      response.end(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } })}\n\ndata: [DONE]\n\n`);
    } catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, inputs, verify() { if (failures.length) throw failures[0]; } };
}
function worker(f, server, options = {}) {
  return new BookReviewWorker(f.store, { metadata, leaseMs: 30000, ...options, createProvider(input, hooks) {
    return new PiBookReviewer({ maxModelTurns: 1, hooks, connect: config => createApiConnection({ id: metadata.connectionId, modelId: metadata.modelId, protocol: metadata.protocol, baseUrl: server.baseUrl }, 'synthetic-fixture-key', config) });
  } });
}

test('standalone worker reads the complete actual manuscript, retains wire/raw/billing, and carries only prior reader note', async t => {
  const f = fixture(t), server = await localTransport(t);
  const result = await worker(f, server).run(f.project.id, f.task.id, new AbortController().signal); server.verify();
  assert.equal(result.task.status, 'paused'); assert.equal(result.task.reason, 'leaf-review-finished');
  assert.equal(result.progress.assessedUnits, result.progress.totalUnits); assert.equal(result.progress.nextUnitId, null);
  const readers = server.inputs.filter(input => input.view === 'reader-sequential'); assert.ok(readers.length > 1);
  assert.equal(readers.flatMap(input => input.payload.ranges.map(range => range.text)).join(''), f.text);
  assert.equal(readers[0].previousReaderNote, undefined);
  assert.equal(readers[1].previousReaderNote.summary, '读者笔记 1：她已上船，旧信的意义仍待阅读。');
  for (const input of readers) { assert.ok(!JSON.stringify(input).includes('CANARY')); assert.equal(input.sourceParts, undefined); }
  assert.ok(server.inputs.some(input => input.view === 'author-audit' && JSON.stringify(input).includes('CANARY')));
  const requests = f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).items;
  assert.equal(requests.length, result.progress.assessedUnits);
  for (const request of requests) {
    assert.equal(request.outcome.status, 'succeeded'); assert.ok(f.store.getReceivedBookReviewOutput(f.project.id, request.id));
    const bill = f.store.getBillingRequest(request.id); assert.equal(bill.subject.kind, 'book-review'); assert.equal(bill.chapter, null); assert.equal(bill.jobId, null);
  }
});

test('budget stops before another real HTTP request and never pretends the remaining leaves are complete', async t => {
  const f = fixture(t, { maxRequests: 1, unknownUsagePolicy: 'stop' }), server = await localTransport(t);
  const result = await worker(f, server).run(f.project.id, f.task.id, new AbortController().signal); server.verify();
  assert.equal(server.inputs.length, 1); assert.equal(result.progress.assessedUnits, 1); assert.ok(result.progress.nextUnitId);
  assert.equal(result.task.reason, 'review-budget-reached');
});

test('an old worker cannot pause a newly claimed owner after its real HTTP request returns', async t => {
  const f = fixture(t); let successor;
  const server = await localTransport(t, () => {
    f.now += 30001; successor = f.store.claimBookReviewTask(f.project.id, f.task.id); return {};
  });
  const result = await worker(f, server).run(f.project.id, f.task.id, new AbortController().signal); server.verify();
  assert.ok(successor); assert.equal(result.task.status, 'running'); assert.equal(result.task.fence, successor.fence);
  assert.equal(result.progress.assessedUnits, 0); assert.equal(server.inputs.length, 1);
  const request = f.store.listBookReviewRequests(f.project.id, f.task.id).items[0]; assert.ok(f.store.getReceivedBookReviewOutput(f.project.id, request.id));
});

test('external pause keeps complete late raw, then resume adopts it without spending the exhausted request budget again', async t => {
  const f = fixture(t, { maxRequests: 1, unknownUsagePolicy: 'stop' }); let paused = false;
  const server = await localTransport(t, () => { if (!paused) { paused = true; f.store.pauseBookReviewTask(f.project.id, f.task.id, 'manual-pause'); } });
  const stopped = await worker(f, server).run(f.project.id, f.task.id, new AbortController().signal);
  assert.equal(stopped.task.reason, 'manual-pause'); assert.equal(stopped.progress.assessedUnits, 0);
  const first = f.store.listBookReviewRequests(f.project.id, f.task.id).items[0]; assert.ok(f.store.getReceivedBookReviewOutput(f.project.id, first.id));
  const bill = f.store.getBillingRequest(first.id), raw = f.store.getReceivedBookReviewOutput(f.project.id, first.id);
  f.store.resumeBookReviewTask(f.project.id, f.task.id);
  const resumed = await worker(f, server).run(f.project.id, f.task.id, new AbortController().signal); server.verify();
  assert.equal(resumed.task.reason, 'review-budget-reached'); assert.equal(server.inputs.length, 1);
  assert.equal(resumed.progress.assessedUnits, 1); assert.equal(resumed.progress.usage.totalRequests, 1);
  assert.equal(f.store.listBookReviewAssessments(f.project.id, f.task.id).items[0].requestId, first.id);
  assert.deepEqual(f.store.getBillingRequest(first.id), bill); assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, first.id), raw);
});

test('abort after successful close recovers an unavailable original without declaring a finished review', async t => {
  const f = fixture(t, { maxRequests: 1, unknownUsagePolicy: 'stop' }), caller = new AbortController();
  const server = await localTransport(t, () => ({ status: 'unavailable' }));
  const close = f.store.closeBookReviewRequest.bind(f.store);
  f.store.closeBookReviewRequest = ticket => { close(ticket); caller.abort(); };
  const stopped = await worker(f, server).run(f.project.id, f.task.id, caller.signal);
  assert.equal(stopped.progress.assessedUnits, 0); assert.equal(stopped.progress.unavailableUnits, 0);
  f.store.closeBookReviewRequest = close; f.store.resumeBookReviewTask(f.project.id, f.task.id);
  const resumed = await worker(f, server).run(f.project.id, f.task.id, new AbortController().signal); server.verify();
  assert.equal(server.inputs.length, 1); assert.equal(resumed.progress.usage.totalRequests, 1);
  assert.equal(resumed.progress.unavailableUnits, 1); assert.equal(resumed.task.reason, 'review-unit-unavailable');
});

test('every review stage resumes its closed original under the successor lease without a second request', { timeout: 120000 }, async t => {
  const f = createCompletionFixture(t, { budget: { maxRequests: 300, unknownUsagePolicy: 'stop' } });
  let finding = false;
  const options = { makeFindings(input) {
    if (finding || !input.payload.ranges?.length) return [];
    finding = true; const range = input.payload.ranges[0];
    return [{ kind: 'reader-promise', severity: 'concern', statement: '旧信为何没有交出？', evidence: [{ sourceId: range.candidateId,
      sourceHash: range.textHash, start: range.start, end: range.start + 2, quote: [...range.text].slice(0, 2).join('') }] }];
  } };
  const paused = new Map(), recovered = new Set(), close = f.store.closeBookReviewRequest.bind(f.store), recover = f.store.adoptRecoveredBookReviewResult.bind(f.store);
  f.store.closeBookReviewRequest = ticket => {
    close(ticket); const request = f.store.getBookReviewRequest(f.project.id, ticket.requestId), b = request.binding;
    const kind = b.version === 'book-review-request-v1' ? 'leaf' : b.version === 'book-review-request-v4' ? 'planning'
      : b.version === 'book-review-request-v3' ? 'aggregate' : b.stage === 'issue-review' ? 'issue' : 'source';
    if (!paused.has(kind)) {
      paused.set(kind, { request, raw: f.store.getReceivedBookReviewOutput(f.project.id, ticket.requestId), bill: f.store.getBillingRequest(ticket.requestId) });
      f.store.pauseBookReviewTask(f.project.id, f.reviewId, `after-${kind}-close`);
    }
  };
  f.store.adoptRecoveredBookReviewResult = (lease, target) => {
    const original = f.store.getBookReviewRecoverableResult(lease, target);
    if (original) {
      const method = { leaf: 'saveBookReviewAssessment', issue: 'saveBookIssueReview', source: 'saveBookSourceReview',
        aggregate: 'saveBookAggregateReview', planning: 'saveBookRepairPlanning' }[original.kind];
      assert.throws(() => f.store[method](lease, original.requestId, original.submission), error => error.code === 'BOOK_REVIEW_LEASE_LOST');
    }
    const value = recover(lease, target); if (value) recovered.add(value.requestId); return value;
  };
  let result;
  for (let attempt = 0; attempt < 7; attempt++) {
    result = await completionReviewWorker(f, options).run(f.project.id, f.reviewId, new AbortController().signal);
    if (!result.task.reason?.startsWith('after-')) break;
    f.store.resumeBookReviewTask(f.project.id, f.reviewId);
  }
  assert.equal(result.task.reason, 'book-needs-revision');
  assert.deepEqual([...paused.keys()].sort(), ['aggregate', 'issue', 'leaf', 'planning', 'source']);
  for (const { request, raw, bill } of paused.values()) {
    assert(recovered.has(request.id)); assert.deepEqual(f.store.getBookReviewRequest(f.project.id, request.id), request);
    assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, request.id), raw); assert.deepEqual(f.store.getBillingRequest(request.id), bill);
  }
  const identities = f.actual.map(({ input }) => input.scopeId ?? input.unit.id);
  assert.equal(new Set(identities).size, identities.length);
  assert.equal(result.progress.usage.totalRequests, f.actual.length);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

for (const source of ['custom-api', 'chatgpt']) test(`production ${source} session binds independent Store raw and correct billing revision`, async t => {
  const f = fixture(t, { maxRequests: 1, unknownUsagePolicy: 'stop' }), server = await localTransport(t);
  const session = source === 'custom-api' ? createApiBookReviewSession(f.store,
    { id: metadata.connectionId, modelId: metadata.modelId, protocol: metadata.protocol, baseUrl: server.baseUrl }, 'synthetic-fixture-key', { displayName: 'Review model', connectionRevision: 3 })
    : createChatGptBookReviewSession(f.store, { id: metadata.connectionId, registrationId: 'oaiapp_fixture', modelId: metadata.modelId },
      { async useAccessToken(_id, operation, signal) { return operation('synthetic-plan-key', signal ?? new AbortController().signal); } },
      { displayName: 'ChatGPT plan', createTransport: (profile, key, options) => createApiConnection({ ...profile, baseUrl: server.baseUrl }, key, options) });
  const result = await session.worker.run(f.project.id, f.task.id, new AbortController().signal); await session.drain(); server.verify();
  assert.equal(result.progress.assessedUnits, 1); assert.equal(server.inputs.length, 1); assert.equal(result.task.reason, 'review-budget-reached');
  const request = f.store.listBookReviewRequests(f.project.id, f.task.id).items[0], bill = f.store.getBillingRequest(request.id);
  assert.equal(request.binding.version, 'book-review-request-v5');
  assert.equal(bill.subject.kind, 'book-review'); assert.equal(bill.snapshot.billing.source, source);
  assert.equal(bill.snapshot.billing.revision, source === 'chatgpt' ? null : 3);
  assert.equal(bill.snapshot.billing.mode, source === 'chatgpt' ? 'subscription' : 'api');
  assert.ok(f.store.getReceivedBookReviewOutput(f.project.id, request.id));
});

test('production API session and worker keep ambiguous request close observable without replay or admission', async t => {
  const f = fixture(t), server = await localTransport(t); let closes = 0;
  const original = f.store.closeBookReviewRequest.bind(f.store);
  f.store.closeBookReviewRequest = ticket => { closes++; original(ticket); throw new Error('commit-result-unconfirmed'); };
  const session = createApiBookReviewSession(f.store,
    { id: metadata.connectionId, modelId: metadata.modelId, protocol: metadata.protocol, baseUrl: server.baseUrl }, 'synthetic-fixture-key',
    { displayName: 'Review model', connectionRevision: 3 });
  await assert.rejects(session.worker.run(f.project.id, f.task.id, new AbortController().signal));
  await assert.rejects(session.drain(), error => error.code === 'SESSION_DRAIN_FAILED');
  await assert.rejects(session.drain(), error => error.code === 'SESSION_DRAIN_FAILED'); server.verify();
  assert.equal(server.inputs.length, 1); assert.equal(closes, 1);
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).assessedUnits, 0);
  const request = f.store.listBookReviewRequests(f.project.id, f.task.id).items[0];
  assert.ok(f.store.getReceivedBookReviewOutput(f.project.id, request.id));
  assert.equal(f.store.getBillingRequest(request.id).outcome.status, 'succeeded');
});

test('production native Copilot session binds subscription null revision and actual HTTP delivery to independent Store', async t => {
  const f = fixture(t, { maxRequests: 1, unknownUsagePolicy: 'stop' }); let requests = 0;
  const session = createCopilotBookReviewSession(f.store, { id: metadata.connectionId, accountId: 'synthetic-account', modelId: 'gpt-4.1' },
    { async useAccessToken(_id, operation, signal) { return operation('synthetic-github-key', signal ?? new AbortController().signal, { expiresAt: null }); } },
    { displayName: 'GitHub Copilot', experimental: true, timeoutMs: 10000, testOnly: {
      provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-fixture-key' },
      fetch: async (_url, options) => {
        requests++; const body = JSON.parse(options.body), message = body.messages.find(message => message.role === 'user');
        const input = JSON.parse(message.content.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''));
        assert.ok(!JSON.stringify(input).includes('CANARY'));
        const leaf = leafProjection(input), assessment = { version: 'book-review-leaf-v1', unitId: leaf.unitId, unitHash: leaf.unitHash, view: leaf.view, status: 'assessed', summary: '她已登船，继续阅读。', findings: [], sourceAssessments: [] };
        const submission = submissionFor(input, assessment);
        return Response.json({ id: 'native-review', object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [{ index: 0, message: { role: 'assistant', content: null,
          tool_calls: [{ id: 'call-review', type: 'function', function: { name: submission.tool, arguments: JSON.stringify(submission.value) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } });
      },
    } });
  const result = await session.worker.run(f.project.id, f.task.id, new AbortController().signal); await session.drain();
  assert.equal(result.progress.assessedUnits, 1, result.task.reason); assert.equal(requests, 1); assert.equal(result.task.reason, 'review-budget-reached');
  const request = f.store.listBookReviewRequests(f.project.id, f.task.id).items[0], bill = f.store.getBillingRequest(request.id);
  assert.equal(request.binding.version, 'book-review-request-v5');
  assert.equal(bill.subject.kind, 'book-review'); assert.equal(bill.snapshot.billing.source, 'copilot'); assert.equal(bill.snapshot.billing.mode, 'subscription'); assert.equal(bill.snapshot.billing.revision, null);
  assert.equal(f.store.getReceivedBookReviewOutput(f.project.id, request.id).raw.protocol, 'openai-completions');
});

test('native production session and worker propagate unconfirmed cleanup instead of ordinary pause success', async t => {
  const f = fixture(t); let directory, stops = 0;
  t.after(async () => { if (directory) { const scope = relative(tmpdir(), directory); assert.ok(scope.startsWith('novelcreater-copilot-book-') && !isAbsolute(scope) && !scope.startsWith('..')); await rm(directory, { recursive: true, force: true }); } });
  const session = createCopilotBookReviewSession(f.store, { id: metadata.connectionId, accountId: 'synthetic-account', modelId: 'gpt-4.1' },
    { async useAccessToken(_id, operation, signal) { return operation('synthetic-github-key', signal ?? new AbortController().signal, { expiresAt: null }); } },
    { displayName: 'GitHub Copilot', experimental: true, timeoutMs: 10000, testOnly: {
      provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-fixture-key' },
      async stopRuntime(client, child) { stops++; directory = client.options.baseDirectory; await stopCopilotRuntime(client, child); throw new CopilotCleanupError(); },
      fetch: async (_url, options) => {
        const body = JSON.parse(options.body), message = body.messages.find(message => message.role === 'user');
        const input = JSON.parse(message.content.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''));
        const leaf = leafProjection(input), assessment = { version: 'book-review-leaf-v1', unitId: leaf.unitId, unitHash: leaf.unitHash, view: leaf.view, status: 'assessed', summary: '她已登船。', findings: [], sourceAssessments: [] };
        const submission = submissionFor(input, assessment);
        return Response.json({ id: 'native-review', object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [{ index: 0, message: { role: 'assistant', content: null,
          tool_calls: [{ id: 'call-review', type: 'function', function: { name: submission.tool, arguments: JSON.stringify(submission.value) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } });
      },
    } });
  await assert.rejects(session.worker.run(f.project.id, f.task.id, new AbortController().signal), error => error.cleanupUnconfirmed === true);
  await assert.rejects(session.drain(), error => error.cleanupUnconfirmed === true);
  await assert.rejects(session.drain(), error => error.cleanupUnconfirmed === true);
  assert.equal(stops, 1); assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).assessedUnits, 0);
  assert.equal(f.store.listBookReviewRequests(f.project.id, f.task.id).total, 1);
});
