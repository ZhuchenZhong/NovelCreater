import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { documentFixture, documentSubmission, finishDocument, resumeDocumentFixture } from './helpers/book-review-document-fixture.mjs';
import { aggregateFixture } from './helpers/book-aggregate-review-fixture.mjs';
import { metadata, seal } from './helpers/book-review-execution-fixture.mjs';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { hashText } from '../dist/core/domain.js';
import { createApiBookReviewSession, createChatGptBookReviewSession, createCopilotBookReviewSession } from '../dist/agent/book-review-session.js';
import { createApiConnection } from '../dist/agent/api-connection.js';

const invalidBackup = error => error?.code === 'INVALID_BACKUP';
const pageRow = row => JSON.parse(row.payload).documentPage;

test('large adopted original reaches every actual page, survives reopen/restore, and preserves early concerns through final review', { timeout: 120000 }, t => {
  const f = documentFixture(t), seen = [], pages = new Map(); let restored = false, mixedChecked = false, firstConcern = false;
  const baseline = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests;
  for (let iterations = 0; iterations < 100; iterations++) {
    let input = f.prepareAggregate(); if (!input) break;
    assert.equal(input.scope.version, 'book-aggregate-review-scope-v5');
    assert(Object.hasOwn(input.scope, 'documentPage'));
    const document = input.scope.documentPage;
    if (document) {
      assert.equal(input.scope.purpose, 'book-reduce');
      const original = f.originals.get(document.manifest.source.sourceId); assert(original);
      assert.equal(document.manifest.source.sourceHash, original.hash);
      assert.equal(document.page.text, [...original.text].slice(document.page.start, document.page.end).join(''));
      if (document.page.index === 0) assert.equal(document.previous, null);
      else {
        const previous = seen.findLast(item => item.input.scope.documentPage?.manifest.documentId === document.manifest.documentId);
        assert(previous); assert.deepEqual(document.previous, { resultHash: previous.saved.hash, summary: previous.submission.summary });
      }
      if (!restored && document.manifest.source.sourceId === f.largeOriginal.id && document.page.index === 2) {
        const expected = input;
        f.store.pauseBookReviewLease(f.lease, 'document-middle-page'); f.store.close(); f.store = f.open({ filename: f.filename });
        resumeDocumentFixture(f); assert.deepEqual(f.prepareAggregate(), expected);
        f.store.pauseBookReviewLease(f.lease, 'document-middle-backup');
        const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
        const forged = structuredClone(archive), pending = forged.rows.book_review_work_scopes.find(row => row.id === expected.scopeId);
        const scope = JSON.parse(pending.payload), page = scope.documentPage.page;
        page.text = `伪${[...page.text].slice(1).join('')}`;
        const { hash: _old, ...body } = page; page.hash = hash(body);
        pending.payload = JSON.stringify(scope); pending.hash = hash(scope); pending.id = `aggregate-scope-${pending.hash}`;
        assert.throws(() => f.store.inspectProjectBackup(seal(forged)), invalidBackup);
        const target = f.open(); target.restoreProjectBackup(seal(archive), { mode: 'import' });
        f.store = target; resumeDocumentFixture(f); input = f.prepareAggregate(); assert.deepEqual(input, expected); restored = true;
      }
    } else if (!mixedChecked) {
      const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), pending = archive.rows.book_review_work_scopes.find(row => row.id === input.scopeId);
      const scope = JSON.parse(pending.payload); scope.version = 'book-aggregate-review-scope-v1'; delete scope.documentPage; delete scope.targets;
      pending.payload = JSON.stringify(scope); pending.hash = hash(scope); pending.id = `aggregate-scope-${pending.hash}`;
      assert.throws(() => f.store.inspectProjectBackup(seal(archive)), invalidBackup); mixedChecked = true;
    }
    const extra = document && !firstConcern ? { verdict: 'needs-revision', concerns: [{ title: '首篇阅读中需要保留的问题',
      detail: '这是受控页面评审提出的问题，后面的连续摘要不能抹除它。', repair: 'revise', evidence: [] }] } : {};
    if (document) firstConcern = true;
    const result = finishDocument(f, input, extra); seen.push(result);
    if (document) {
      const list = pages.get(document.manifest.documentId) ?? []; list.push(document.page); pages.set(document.manifest.documentId, list);
      const bill = f.store.getBillingRequest(result.started.request.id);
      assert.equal(bill.snapshot.version, 'billing-request-v5'); assert.equal(bill.subject.scopePurpose, 'book-reduce');
      assert.equal(bill.subject.bindingHash, hash(result.started.request.binding)); assert.equal(bill.outcome.status, 'succeeded');
      assert.equal(f.store.getReceivedBookReviewOutput(f.project.id, result.started.request.id).raw.toolCalls[0].arguments, JSON.stringify(result.submission));
    }
    assert(iterations < 99, 'document review must converge to an actual final judgement');
  }
  assert(restored); assert(mixedChecked); assert.equal(pages.size, f.originals.size);
  for (const list of pages.values()) {
    const item = seen.find(item => item.input.scope.documentPage?.manifest.documentId === list[0].documentId).input.scope.documentPage;
    assert.equal(list.length, item.manifest.pageCount); assert.deepEqual(list.map(page => page.index), list.map((_, index) => index));
    assert.equal(list.map(page => page.text).join(''), f.originals.get(item.manifest.source.sourceId).text);
  }
  const large = seen.filter(item => item.input.scope.documentPage?.manifest.source.sourceId === f.largeOriginal.id);
  assert(large.length > 1); assert(large.slice(1).some(item => item.submission.concerns.length === 0));
  const final = seen.at(-1); assert.equal(final.input.scope.purpose, 'book-final');
  assert.equal(final.input.scope.targets.concernCount, 1);
  assert(final.input.scope.dependencies.every(dep => dep.concerns.length === 0), 'V5 retains producers without echoing their complete bodies');
  const concernProducer = seen.find(item => item.submission.concerns.length);
  assert.equal(concernProducer.submission.concerns[0].title, '首篇阅读中需要保留的问题');
  const progress = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id);
  assert.equal(progress.finalVerdict, 'needs-revision'); assert.equal(progress.gateAllowed, false);
  assert(progress.gateReasons.includes('CLOSURE_REVIEW_CONCERNS_UNRESOLVED'));
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, baseline + seen.length);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(archive)));
  const retainedConcern = archive.rows.book_review_work_results.find(row => row.id === concernProducer.saved.id);
  assert.deepEqual(JSON.parse(retainedConcern.payload).concerns, concernProducer.submission.concerns);
  const adoptedPage = archive.rows.book_review_work_scopes.find(row => {
    const document = pageRow(row);
    return document?.manifest.source.sourceId === f.largeOriginal.id && document.page.index === document.manifest.pageCount - 1;
  });
  assert(adoptedPage, 'the long original must have an adopted final page');
  const result = archive.rows.book_review_work_results.find(row => row.scope_id === adoptedPage.id); assert(result);
  for (const remove of [value => { value.rows.book_review_work_results = value.rows.book_review_work_results.filter(row => row.id !== result.id); },
    value => { value.rows.book_review_deliveries = value.rows.book_review_deliveries.filter(row => row.request_id !== result.request_id); },
    value => { value.rows.book_review_received_outputs = value.rows.book_review_received_outputs.filter(row => row.request_id !== result.request_id); }]) {
    const forged = structuredClone(archive); remove(forged); assert.throws(() => f.store.inspectProjectBackup(seal(forged)), invalidBackup);
  }
  const pageRequests = seen.filter(item => item.input.scope.documentPage);
  t.diagnostic(JSON.stringify({ evidence: 'actual-document-review-chain', originalCodePoints: [...f.largeOriginal.text].length,
    originalBytes: Buffer.byteLength(f.largeOriginal.text), originals: f.originals.size, pages: pageRequests.length,
    aggregateRequests: seen.length, totalRequests: baseline + seen.length,
    maxPageInputBytes: Math.max(...pageRequests.map(item => Buffer.byteLength(JSON.stringify(item.input)))),
    maxPageBindingBytes: Math.max(...pageRequests.map(item => Buffer.byteLength(JSON.stringify(item.started.request.binding)))),
    finalConcernCount: final.input.scope.targets.concernCount,
    finalFindingRefs: final.submission.existingFindings.length }));
});

test('paid V5 pages retain more than 64 concern producers through final judgement and restore without repeated billing', { timeout: 120000 }, t => {
  const f = documentFixture(t), seen = [], documents = new Map();
  for (let iteration = 0; iteration < 100; iteration++) {
    const input = f.prepareAggregate(); if (!input) break;
    assert.equal(input.scope.version, 'book-aggregate-review-scope-v5');
    const document = input.scope.documentPage;
    const extra = document ? { verdict: 'needs-revision', concerns: Array.from({ length: 16 }, (_, index) => ({
      title: `页问题 ${document.manifest.documentId.slice(0, 12)} ${document.page.index} ${index}`,
      detail: '保留这项独立的受控评审问题；容量耗尽不能撤销已经采用的模型结果。', repair: 'revise', evidence: [],
    })) } : {};
    const result = finishDocument(f, input, extra); seen.push(result);
    if (document) {
      const prior = documents.get(document.manifest.source.sourceId) ?? [];
      prior.push(document); documents.set(document.manifest.source.sourceId, prior);
    }
    assert(iteration < 99, 'bounded V5 scopes must reach a real final judgement without discarding targets');
  }
  assert.equal(documents.size, f.originals.size);
  for (const [id, pages] of documents) {
    assert.equal(pages.length, pages[0].manifest.pageCount);
    assert.deepEqual(pages.map(item => item.page.index), pages.map((_, index) => index));
    assert.equal(pages.map(item => item.page.text).join(''), f.originals.get(id).text);
  }
  const pageResults = seen.filter(item => item.input.scope.documentPage);
  const concernCount = pageResults.reduce((total, item) => total + item.submission.concerns.length, 0);
  assert(concernCount > 64);
  const final = seen.at(-1); assert.equal(final.input.scope.purpose, 'book-final');
  assert.equal(final.input.scope.targets.concernCount, concernCount);
  assert.equal(final.submission.concerns.length, 0);
  assert(final.input.scope.dependencies.every(dep => dep.concerns.length === 0));
  const last = pageResults.at(-1), retainedRaw = f.store.getReceivedBookReviewOutput(f.project.id, last.started.request.id);
  const retainedBill = f.store.getBillingRequest(last.started.request.id);
  const usage = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage;
  assert.equal(retainedBill.outcome.status, 'succeeded');
  assert.deepEqual(JSON.parse(retainedRaw.raw.toolCalls[0].arguments), last.submission);
  const progress = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id);
  assert.equal(progress.finalResultId, final.saved.id); assert.equal(progress.finalVerdict, 'needs-revision');
  assert.equal(progress.gateAllowed, false); assert(progress.gateReasons.includes('CLOSURE_REVIEW_CONCERNS_UNRESOLVED'));
  f.store.pauseBookReviewLease(f.lease, 'document-concerns-restoration');
  const archive = f.store.exportProjectBackup(f.project.id); assert.doesNotThrow(() => f.store.inspectProjectBackup(archive));
  const expected = JSON.parse(archive).rows.book_review_work_results;
  const target = f.open(); target.restoreProjectBackup(archive, { mode: 'import' }); f.store = target; resumeDocumentFixture(f);
  assert.equal(f.prepareAggregate(), null);
  assert.deepEqual(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage, usage, 'reopening must not rebill or retry adopted pages');
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, last.started.request.id), retainedRaw);
  assert.deepEqual(f.store.getBillingRequest(last.started.request.id), retainedBill);
  assert.deepEqual(JSON.parse(f.store.exportProjectBackup(f.project.id)).rows.book_review_work_results, expected);
  assert.deepEqual(f.store.getBookAggregateReviewProgress(f.project.id, f.run.id), progress);
  t.diagnostic(JSON.stringify({ evidence: 'v5-page-concern-universe-recovery', finalTargetCount: final.input.scope.targets.count,
    adoptedPages: pageResults.length, adoptedPageConcerns: concernCount,
    adoptedResults: expected.length, retainedLastPaidResults: expected.filter(item => item.request_id === last.started.request.id).length,
    totalRequestsAfterRestore: f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests }));
});

const inputFrom = body => {
  const user = (body.messages ?? body.input).find(message => message.role === 'user');
  const text = typeof user.content === 'string' ? user.content : user.content.find(part => ['text', 'input_text'].includes(part.type)).text;
  return JSON.parse(text.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''));
};
function send(response, body, submission) {
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`), args = JSON.stringify(submission), toolName = 'submit_book_synthesis';
  if (body.input) {
    const item = { id: 'fc-document', call_id: 'call-document', type: 'function_call', name: toolName, namespace: 'novel', arguments: '', status: 'in_progress' };
    emit({ type: 'response.created', response: { id: 'response-document', object: 'response', status: 'in_progress', output: [] } });
    emit({ type: 'response.output_item.added', output_index: 0, item });
    emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args });
    emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args });
    const final = { ...item, arguments: args, status: 'completed' }; emit({ type: 'response.output_item.done', output_index: 0, item: final });
    emit({ type: 'response.completed', response: { id: 'response-document', object: 'response', status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 40 } } }); response.end();
  } else {
    const base = { id: 'response-document', object: 'chat.completion.chunk', created: 1, model: metadata.modelId };
    emit({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-document', type: 'function', function: { name: toolName, arguments: args } }] }, finish_reason: null }] });
    emit({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } }); response.end('data: [DONE]\n\n');
  }
}

for (const source of ['api', 'chatgpt', 'copilot']) test(`production ${source} factory delivers and adopts a V5 document page with the existing request budget`, { timeout: 60000 }, async t => {
  const probe = aggregateFixture(t), baseline = probe.store.getBookReviewExecutionProgress(probe.project.id, probe.task.id).usage.totalRequests;
  const f = aggregateFixture(t, { executionBudget: { maxRequests: baseline + 1, unknownUsagePolicy: 'allow-with-request-cap' } });
  const pending = f.prepareAggregate(); assert.equal(pending.scope.version, 'book-aggregate-review-scope-v5'); assert(pending.scope.documentPage);
  f.store.pauseBookReviewLease(f.lease, 'start-document-provider'); f.store.resumeBookReviewTask(f.project.id, f.task.id);
  const actual = [], failures = [];
  const record = serialized => {
    const body = JSON.parse(serialized), input = inputFrom(body); assert.deepEqual(input, pending);
    const names = body.tools.flatMap(tool => tool.type === 'namespace' ? tool.tools : [tool.function ?? tool]).map(tool => tool.name);
    assert.deepEqual(names, ['submit_book_synthesis']); const submission = documentSubmission(input);
    actual.push({ serialized, input, submission }); return { body, submission };
  };
  let session;
  if (source === 'copilot') {
    session = createCopilotBookReviewSession(f.store, { id: metadata.connectionId, accountId: 'synthetic-document-account', modelId: 'gpt-4.1' },
      { async useAccessToken(_id, operation, signal) { return operation('synthetic-document-token', signal ?? new AbortController().signal, { expiresAt: null }); } },
      { displayName: 'Document native fixture', experimental: true, timeoutMs: 20000, testOnly: {
        provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-document-key' },
        fetch: async (_url, options) => {
          const { submission } = record(options.body);
          return Response.json({ id: 'native-document', object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [{ index: 0,
            message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-document', type: 'function', function: { name: 'submit_book_synthesis', arguments: JSON.stringify(submission) } }] },
            finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } });
        },
      } });
  } else {
    const server = createServer((request, response) => { void (async () => {
      try { const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const { body, submission } = record(Buffer.concat(chunks).toString()); send(response, body, submission);
      } catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
    })(); });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    session = source === 'api' ? createApiBookReviewSession(f.store,
      { id: metadata.connectionId, modelId: metadata.modelId, protocol: 'openai-completions', baseUrl }, 'synthetic-document-key',
      { displayName: 'Document fixture', connectionRevision: 1 })
      : createChatGptBookReviewSession(f.store, { id: metadata.connectionId, registrationId: 'oaiapp_fixture', modelId: metadata.modelId },
        { async useAccessToken(_id, operation, signal) { return operation('synthetic-document-plan', signal ?? new AbortController().signal); } },
        { displayName: 'Document plan fixture', createTransport: (profile, key, options) => createApiConnection({ ...profile, baseUrl }, key, options) });
  }
  const result = await session.worker.run(f.project.id, f.task.id, new AbortController().signal); await session.drain();
  assert.deepEqual(failures, []); assert.equal(actual.length, 1); assert.equal(result.task.reason, 'review-budget-reached');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const row = archive.rows.book_review_work_results.find(row => row.scope_id === pending.scopeId); assert(row);
  const request = f.store.getBookReviewRequest(f.project.id, row.request_id), bill = f.store.getBillingRequest(row.request_id);
  assert.equal(request.binding.version, 'book-review-request-v3'); assert.equal(bill.snapshot.version, 'billing-request-v5');
  assert.equal(bill.source, source === 'api' ? 'custom-api' : source); assert.equal(bill.subject.scopePurpose, 'book-reduce');
  const delivery = JSON.parse(archive.rows.book_review_deliveries.find(row => row.request_id === request.id).payload);
  assert.equal(delivery.requestHash, hashText(actual[0].serialized));
  assert.equal(f.store.getReceivedBookReviewOutput(f.project.id, request.id).raw.toolCalls[0].arguments, JSON.stringify(actual[0].submission));
  assert.equal(result.progress.usage.totalRequests, baseline + 1);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(archive)));
});
