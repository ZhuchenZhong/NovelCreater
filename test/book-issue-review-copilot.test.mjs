import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { access } from 'node:fs/promises';
import { issueFixture } from './helpers/book-issue-review-fixture.mjs';
import { issuePageResponse } from './helpers/book-issue-review-page-response.mjs';
import { drainSources } from './helpers/book-source-review-fixture.mjs';
import { isAggregate, aggregateSubmission, aggregateTool } from './helpers/book-aggregate-review-fixture.mjs';
import { metadata } from './helpers/book-review-execution-fixture.mjs';
import { createCopilotBookReviewSession } from '../dist/agent/book-review-session.js';
import { stopCopilotRuntime } from '../dist/agent/copilot-runtime-compat.js';
import { hashText } from '../dist/core/validation.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';

test('production native Copilot issue worker searches real chapter three and adopts exact original evidence with billing-v4 and archive replay', async t => {
  const f = issueFixture(t), actual = [], failures = [], directories = [];
  const sourceRequests = drainSources(f), initialArchive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const server = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const serialized = Buffer.concat(chunks).toString('utf8'), body = JSON.parse(serialized);
      assert.equal(request.method, 'POST'); assert.equal(request.url, '/v1/chat/completions');
      const users = body.messages.filter(message => message.role === 'user'); assert.equal(users.length, 1);
      const source = users[0].content.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, '');
      const input = JSON.parse(source), aggregate = isAggregate(input), toolName = aggregate ? aggregateTool(input) : 'submit_book_issue_review';
      assert.deepEqual(body.tools.map(tool => tool.function.name), [toolName]);
      const schema = body.tools[0].function.parameters; assert.equal(schema.type, 'object'); assert.equal(schema.additionalProperties, false);
      // The pinned native runtime projects the host schema into an object and
      // omits root anyOf. Exact action-variant admission is enforced by the host,
      // including the invalid native response exercised below.
      if (!aggregate) {
        assert.deepEqual(Object.keys(schema.properties).sort(), ['action', 'disposition', 'evidence', 'originalPageIndex', 'query', 'ranges', 'rationale', 'scopeHash', 'scopeId', 'status', 'summary', 'version'].sort());
        assert.ok(['version', 'scopeId', 'scopeHash', 'action'].every(name => schema.required.includes(name)));
        assert.equal(input.scope.version, 'book-issue-review-scope-v2');
      }
      assert.equal(hash(input.scope), input.scopeHash);
      assert.equal(source, JSON.stringify(input));
      const submitted = aggregate ? aggregateSubmission(input) : issuePageResponse(input, actual.map(item => item.input));
      actual.push({ serialized, input, source, submitted });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ id: `native-issue-${actual.length}`, object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [{ index: 0,
        message: { role: 'assistant', content: '当前单一议题的机制夹具输出。', tool_calls: [{ id: `call-issue-${actual.length}`, type: 'function',
          function: { name: toolName, arguments: JSON.stringify(submitted) } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 100, completion_tokens: 40 } }));
    } catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  f.store.pauseBookReviewLease(f.lease, 'continue-native-issue-review'); f.store.resumeBookReviewTask(f.project.id, f.task.id);
  const session = createCopilotBookReviewSession(f.store, { id: metadata.connectionId, accountId: 'synthetic-issue-account', modelId: 'gpt-4.1' },
    { async useAccessToken(_account, operation, signal) { return operation('synthetic-issue-token', signal ?? new AbortController().signal, { expiresAt: null }); } },
    { displayName: 'Copilot issue fixture', experimental: true, timeoutMs: 20000, testOnly: {
      provider: { type: 'openai', wireApi: 'completions', baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: 'synthetic-loopback-key' },
      async stopRuntime(client, child) { directories.push(client.options.baseDirectory); await stopCopilotRuntime(client, child); },
    } });
  const result = await session.worker.run(f.project.id, f.task.id, new AbortController().signal); await session.drain();
  if (failures.length) throw failures[0];
  const issueCalls = actual.filter(item => !isAggregate(item.input)); assert(issueCalls.some(item => item.input.scope.phase === 'original-page'));
  assert.equal(issueCalls.filter(item => item.input.scope.phase === 'decision').length, 2); assert.equal(directories.length, actual.length);
  for (const directory of directories) await assert.rejects(access(directory), error => error.code === 'ENOENT');
  assert.equal(result.task.status, 'paused'); assert.equal(result.task.reason, 'book-review-passed');
  const head = f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items[0];
  assert.equal(head.version, 2); assert.equal(head.disposition, 'resolved'); assert.equal(head.evidence[0].quote, '终于把旧信');
  const navigationCall = issueCalls.find(item => item.input.scope.phase === 'navigation-page' && item.input.scope.grants.some(grant => grant.text.includes('终于把旧信')));
  assert(navigationCall); assert(navigationCall.input.scope.page.locations.some(location => location.chapter === 3));
  assert.equal(head.evidence[0].sourceId, navigationCall.input.scope.grants.find(grant => grant.text.includes('终于把旧信')).sourceId);
  assert.equal(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).assessedIssues, 1);
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, f.units.length + sourceRequests + actual.length);
  const requests = f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).items.filter(item => item.binding.version === 'book-review-request-v2' && item.binding.stage === 'issue-review');
  assert.equal(requests.length, issueCalls.length);
  const archiveText = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(archiveText); assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  assert.equal(archive.rows.book_review_work_results.length, initialArchive.rows.book_review_work_results.length + actual.length);
  assert.equal(archive.rows.book_review_ledger_rounds.filter(row => row.kind === 'model').length, initialArchive.rows.book_review_ledger_rounds.filter(row => row.kind === 'model').length + 1);
  for (const request of requests) {
    const expected = actual.find(item => item.input.scopeId === request.binding.scopeId); assert(expected);
    assert.deepEqual(request.binding.input, expected.input); assert.equal(request.binding.packet.text, expected.source);
    const raw = f.store.getReceivedBookReviewOutput(f.project.id, request.id).raw;
    assert.equal(raw.protocol, 'openai-completions'); assert.equal(raw.toolCalls[0].name, 'submit_book_issue_review');
    assert.equal(raw.toolCalls[0].arguments, JSON.stringify(expected.submitted));
    const delivery = archive.rows.book_review_deliveries.find(row => row.request_id === request.id); assert(delivery);
    const proof = JSON.parse(delivery.payload); assert.equal(proof.requestHash, hashText(expected.serialized)); assert.equal(proof.packetHash, hashText(expected.source));
    assert.equal(proof.bindingHash, hash(request.binding));
    const bill = f.store.getBillingRequest(request.id);
    assert.equal(bill.snapshot.version, 'billing-request-v4'); assert.equal(bill.snapshot.billing.source, 'copilot');
    assert.equal(bill.snapshot.billing.mode, 'subscription'); assert.equal(bill.snapshot.billing.revision, null);
    assert.equal(bill.subject.stage, 'issue-review'); assert.equal(bill.subject.scopeId, request.binding.scopeId); assert.equal(bill.subject.scopeHash, request.binding.scopeHash);
    assert.equal(bill.subject.bindingHash, hash(request.binding)); assert.equal(bill.outcome.status, 'succeeded');
    assert.equal(bill.cost.amount, null); assert.equal(bill.cost.status, 'unknown');
  }
  assert.doesNotThrow(() => f.store.inspectProjectBackup(archiveText));
  const restored = f.open(); restored.restoreProjectBackup(archiveText, { mode: 'import' });
  assert.deepEqual(restored.listBookReviewIssueHeads(f.project.id, f.run.id).items, [head]);
  for (const request of requests) {
    assert.deepEqual(restored.getReceivedBookReviewOutput(f.project.id, request.id).raw, f.store.getReceivedBookReviewOutput(f.project.id, request.id).raw);
    assert.deepEqual(restored.getBillingRequest(request.id).snapshot, f.store.getBillingRequest(request.id).snapshot);
  }
});

test('native issue worker retains paid invalid raw and cost without buying the scope again after correcting the provider', async t => {
  const f = issueFixture(t), originals = [], inputs = []; let corrected = false;
  const sourceRequests = drainSources(f), initialArchive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const initialResults = initialArchive.rows.book_review_work_results.length, initialRounds = initialArchive.rows.book_review_ledger_rounds.filter(row => row.kind === 'model').length;
  f.store.pauseBookReviewLease(f.lease, 'continue-invalid-native-issue'); f.store.resumeBookReviewTask(f.project.id, f.task.id);
  const session = createCopilotBookReviewSession(f.store, { id: metadata.connectionId, accountId: 'synthetic-issue-account', modelId: 'gpt-4.1' },
    { async useAccessToken(_account, operation, signal) { return operation('synthetic-issue-token', signal ?? new AbortController().signal, { expiresAt: null }); } },
    { displayName: 'Invalid Copilot issue fixture', experimental: true, timeoutMs: 10000, testOnly: {
      provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-fixture-key' },
      fetch: async (_url, options) => {
        const body = JSON.parse(options.body), user = body.messages.find(message => message.role === 'user');
        const input = JSON.parse(user.content.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''));
        inputs.push(input);
        const valid = isAggregate(input) ? aggregateSubmission(input) : issuePageResponse(input, inputs, { resolve: false });
        const submitted = isAggregate(input) || corrected ? valid : { ...valid, query: { query: '另外混入搜索动作' } };
        const args = JSON.stringify(submitted); originals.push(args);
        return Response.json({ id: `invalid-native-${originals.length}`, object: 'chat.completion', created: 1, model: 'gpt-4.1', choices: [{ index: 0,
          message: { role: 'assistant', content: null, tool_calls: [{ id: `call-invalid-${originals.length}`, type: 'function',
            function: { name: isAggregate(input) ? aggregateTool(input) : 'submit_book_issue_review', arguments: args } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } });
      },
    } });
  const result = await session.worker.run(f.project.id, f.task.id, new AbortController().signal); await session.drain();
  // A successful paid response cannot authorize another purchase of its scope,
  // even when the response is invalid and the task still has budget remaining.
  assert.equal(result.task.reason, 'review-recovery-unavailable'); assert.equal(result.task.status, 'paused');
  assert.equal(originals.length, 1); assert.equal(inputs.length, 1);
  assert.equal(result.progress.usage.totalRequests, f.units.length + sourceRequests + 1);
  assert.ok(result.progress.usage.totalRequests < f.budget.maxRequests);
  const progress = f.store.getBookIssueReviewProgress(f.project.id, f.run.id); assert.equal(progress.assessedIssues, 0); assert.equal(progress.navigationRequests, 0);
  const head = f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items[0]; assert.equal(head.version, 1); assert.equal(head.disposition, 'open');
  const requests = f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).items.filter(item => item.binding.version === 'book-review-request-v2' && item.binding.stage === 'issue-review');
  assert.equal(requests.length, originals.length);
  const historicalBills = new Map(requests.map(request => [request.id, f.store.getBillingRequest(request.id)]));
  const historicalRaw = new Map(requests.map(request => [request.id, f.store.getReceivedBookReviewOutput(f.project.id, request.id)]));
  for (const request of requests) {
    assert.ok(originals.includes(f.store.getReceivedBookReviewOutput(f.project.id, request.id).raw.toolCalls[0].arguments));
    const bill = f.store.getBillingRequest(request.id); assert.equal(bill.snapshot.version, 'billing-request-v4'); assert.equal(bill.outcome.status, 'succeeded');
    assert.equal(bill.cost.amount, null); assert.equal(bill.cost.status, 'unknown');
  }
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.equal(archive.rows.book_review_work_results.length, initialResults);
  assert.equal(archive.rows.book_review_ledger_rounds.filter(row => row.kind === 'model').length, initialRounds);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(JSON.stringify(archive)));

  corrected = true;
  f.store.resumeBookReviewTask(f.project.id, f.task.id);
  const resumed = await session.worker.run(f.project.id, f.task.id, new AbortController().signal); await session.drain();
  assert.equal(resumed.task.status, 'paused'); assert.equal(resumed.task.reason, 'review-recovery-unavailable');
  const issueInputs = inputs.filter(input => !isAggregate(input)); assert.equal(issueInputs.length, 1);
  assert.equal(inputs.length, 1); assert.equal(originals.length, 1);
  assert.deepEqual(issueInputs[0], requests[0].binding.input);
  assert.equal(issueInputs.filter(input => input.scope.phase === 'decision').length, 0);
  assert.deepEqual(resumed.progress.usage, result.progress.usage);
  assert.deepEqual(f.store.getBookReviewRuntime(f.project.id, f.task.id).policy.budget, f.budget);
  const resumedHead = f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items[0];
  assert.deepEqual(resumedHead, head);
  assert.deepEqual(f.store.getBookIssueReviewProgress(f.project.id, f.run.id), progress);
  const resumedRequests = f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).items.filter(item => item.binding.version === 'book-review-request-v2' && item.binding.stage === 'issue-review');
  assert.equal(resumedRequests.length, issueInputs.length);
  assert.deepEqual(resumedRequests, requests);
  for (const request of requests) {
    assert.deepEqual(f.store.getBillingRequest(request.id), historicalBills.get(request.id));
    assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, request.id), historicalRaw.get(request.id));
  }
  const resumedArchive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(resumedArchive.rows.book_review_work_results.length, initialResults);
  assert(!resumedArchive.rows.book_review_work_results.some(row => row.request_id === requests[0].id));
  assert.equal(resumedArchive.rows.book_review_ledger_rounds.filter(row => row.kind === 'model').length, initialRounds);
  for (const table of ['book_review_work_scopes', 'book_review_work_results', 'book_review_ledger_rounds', 'book_review_issue_versions'])
    assert.deepEqual(resumedArchive.rows[table], archive.rows[table]);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(JSON.stringify(resumedArchive)));
});
