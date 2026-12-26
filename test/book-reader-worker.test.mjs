import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { NovelStore } from '../dist/core/store.js';
import { createApiBookReviewSession } from '../dist/agent/book-review-session.js';
import { startAuthorPlanRead } from './helpers/plan-read-fixture.mjs';
import { metadata, outcome, leaf, rawFor, deliver, finish } from './helpers/book-review-execution-fixture.mjs';

function fixture(t, readerRequests) {
  const store = new NovelStore(':memory:', { now: () => 10000 }); t.after(() => store.close());
  const project = store.createProject({ title: '铜钥匙', genres: ['悬疑'], brief: 'AUTHOR_SECRET_CANARY 只有作者知道的谜底。' });
  const texts = ['𠮷她把铜钥匙交给弟弟。', '第二章她乘船离岸。', '第三章渡口没有回信。', '第四章她回到河岸。',
    '她发现门锁与旧铜片的刻痕相同。' + '雨'.repeat(110) + 'FUTURE_SUFFIX_CANARY', 'FUTURE_CHAPTER_CANARY 后文才揭示真相。'];
  const job = store.createJob(project.id, texts.length, { inceptionMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '钥匙', intent: '查明线索。' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '河岸', intent: '逐渐认识。' }];
  texts.forEach((_, index) => { const chapter = index + 1; nodes.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: '河岸', intent: '作出选择。', targetCharacters: 1000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '船', intent: '继续寻找。', storyTime: chapter,
      actors: [], viewpoint: null, intendedChange: '获得线索。', requiredMemoryIds: [] }); });
  const plan = { nodes, links: [], baseCanonRevision: 0, expectedRevision: null };
  store.savePlan(lease, plan, startAuthorPlanRead(store, lease, plan).id);
  for (const text of texts) {
    const run = store.getRunSnapshot(project.id, job.id), context = store.compileChapterContext(lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } });
    const candidate = store.saveCandidate(lease, { text, contextId: context.id, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
    for (const kind of run.project.policy.requiredChecks) store.recordCheck(lease, { projectId: project.id, candidateId: candidate.id, kind,
      status: 'pass', issues: [], summary: '机制夹具，不代表文学质量。', textHash: candidate.textHash,
      baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash,
      ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
    store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id });
  }
  const task = store.createBookReviewTask(project.id, { requestId: 'reader-chain',
    readingLimits: { maxTextCodePoints: 80, maxPayloadCodePoints: 4000, maxPayloadBytes: 16000, maxRanges: 1 } });
  const budget = { maxRequests: 4 + readerRequests, unknownUsagePolicy: 'stop' };
  store.configureBookReviewExecution(project.id, task.id, { connectionId: metadata.connectionId, budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  const reviewLease = store.claimBookReviewTask(project.id, task.id), units = store.listBookReviewUnits(project.id, task.id, { limit: 100 }).items;
  const f = { store, project, task, lease: reviewLease, budget, texts };
  for (const unit of units.filter(unit => unit.kind === 'prose' && unit.readerPrefix.chapter < 5)) {
    const read = store.retrieveBookReviewUnit(reviewLease, { callId: `seed-${unit.id}`, unitId: unit.id });
    finish(f, store.beginBookReviewRequest(reviewLease, { readId: read.receipt.id, metadata }));
  }
  store.pauseBookReviewTask(project.id, task.id, 'seeded-prefix'); store.resumeBookReviewTask(project.id, task.id);
  assert.equal(store.getBookReviewExecutionProgress(project.id, task.id).assessedUnits, 4);
  return f;
}
async function transport(t, reply) {
  const inputs = [], failures = [], bodies = [];
  const server = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()); bodies.push(body);
      const user = body.messages.find(message => message.role === 'user');
      const input = JSON.parse(typeof user.content === 'string' ? user.content : user.content.find(part => part.type === 'text').text);
      inputs.push(input);
      assert.deepEqual(body.tools.map(tool => tool.function.name), ['submit_book_reader']);
      assert.equal(input.scope.version, 'book-reader-scope-v1');
      const submission = reply(input, inputs.length);
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const base = { id: `response-${inputs.length}`, object: 'chat.completion.chunk', created: 1, model: metadata.modelId };
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [
        { index: 0, id: `reader-${inputs.length}`, type: 'function', function: { name: 'submit_book_reader', arguments: JSON.stringify(submission) } },
      ] }, finish_reason: null }] })}\n\n`);
      response.end(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 40 } })}\n\ndata: [DONE]\n\n`);
    } catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, inputs, bodies,
    verify() { if (failures.length) throw failures[0]; } };
}
function session(f, server) {
  return createApiBookReviewSession(f.store, { id: metadata.connectionId, modelId: metadata.modelId, protocol: 'openai-completions', baseUrl: server.baseUrl },
    'synthetic-fixture-key', { displayName: 'Reader local HTTP fixture', connectionRevision: 1 });
}
const identity = input => ({ version: 'book-reader-action-v1', scopeId: input.scopeId, scopeHash: input.scopeHash });
const searchAction = input => ({ ...identity(input), action: 'search', query: { query: '铜钥匙' }, summary: '核对较早章节的钥匙交接。' });

test('production Pi reader searches distant prose, rereads it and adopts only the final assessment with one ledger request per action', async t => {
  const f = fixture(t, 3);
  const server = await transport(t, input => {
    const s = input.scope;
    assert.equal(s.prefix.chapter, 5); assert.equal(s.prefix.end, 80);
    assert.deepEqual(Object.keys(s.current).sort(), ['projectId', 'ranges', 'unitId', 'version']);
    assert.equal(s.current.version, 'book-reader-current-v1');
    assert.equal(s.current.canonRevision, undefined); assert.equal(s.current.manifestHash, undefined);
    const encoded = JSON.stringify(input);
    for (const secret of ['AUTHOR_SECRET_CANARY', 'FUTURE_SUFFIX_CANARY', 'FUTURE_CHAPTER_CANARY']) assert.ok(!encoded.includes(secret));
    const progress = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id);
    assert.equal(progress.assessedUnits, 4, 'Navigation cannot complete the current reader unit.');
    if (s.round === 0) { assert.equal(s.recall, null); return searchAction(input); }
    if (s.round === 1) {
      assert.equal(s.recall.version, 'book-reader-evidence-search-v1'); assert.equal(s.recall.matches[0].chapter, 1);
      return { ...identity(input), action: 'read', summary: '已找到第一章的交接，取回确切原句核对当前线索。', ranges: [s.recall.matches[0].range] };
    }
    assert.equal(s.round, 2); assert.equal(s.recall.version, 'book-reader-evidence-read-v1');
    const prior = s.recall.windows[0].grant, current = s.current.ranges[0];
    assert.equal(prior.text, '铜钥匙'); assert.equal(s.recall.windows[0].chapter, 1);
    return { ...identity(input), action: 'assess', assessment: { version: 'book-review-leaf-v1', unitId: s.unitId, unitHash: s.unitHash,
      view: 'reader-sequential', status: 'assessed', summary: '旧钥匙与本章门锁形成可定位的联系，后续仍待阅读。', sourceAssessments: [],
      findings: [{ kind: 'continuity', severity: 'note', statement: '当前门锁线索可与早期钥匙交接联系核对。', evidence: [
        { sourceId: prior.sourceId, sourceHash: prior.textHash, start: prior.start, end: prior.end, quote: prior.text },
        { sourceId: current.candidateId, sourceHash: current.textHash, start: current.start, end: current.start + 6, quote: [...current.text].slice(0, 6).join('') },
      ] }] } };
  });
  const run = session(f, server), result = await run.worker.run(f.project.id, f.task.id, new AbortController().signal);
  await run.drain(); server.verify();
  assert.equal(server.inputs.length, 3); assert.equal(result.task.reason, 'review-budget-reached');
  assert.equal(result.progress.assessedUnits, 5); assert.equal(result.progress.usage.totalRequests, 7);
  const requests = f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).items.filter(row => row.binding.version === 'book-review-request-v5');
  assert.equal(requests.length, 3); assert.equal(new Set(requests.map(row => row.binding.scopeId)).size, 3);
  const actions = requests.map(request => {
    assert.equal(request.outcome.status, 'succeeded');
    const raw = f.store.getReceivedBookReviewOutput(f.project.id, request.id), bill = f.store.getBillingRequest(request.id);
    assert.equal(raw.raw.toolCalls[0].name, 'submit_book_reader'); assert.equal(bill.subject.kind, 'book-review');
    assert.equal(bill.subject.unitId, request.binding.unitId); assert.equal(bill.outcome.usage.inputTokens, 100);
    return JSON.parse(raw.raw.toolCalls[0].arguments).action;
  });
  assert.deepEqual(actions, ['search', 'read', 'assess']);
  const saved = f.store.listBookReviewAssessments(f.project.id, f.task.id, { limit: 100 }).items.find(row => row.requestId === requests[2].id);
  assert.equal(saved.assessment.findings[0].evidence[0].quote, '铜钥匙');
  assert.equal(saved.assessment.findings[0].evidence[1].sourceId, server.inputs[2].scope.current.ranges[0].candidateId);
  assert.ok(JSON.stringify(server.bodies[2]).includes('铜钥匙'), 'The remote quotation must appear in the actual final HTTP request.');
});

test('a paid reader search paused after close is adopted on resume without another HTTP request or a reset budget', async t => {
  const f = fixture(t, 1), server = await transport(t, searchAction);
  const close = f.store.closeBookReviewRequest.bind(f.store); let paused = false;
  f.store.closeBookReviewRequest = ticket => {
    close(ticket);
    if (!paused && f.store.getBookReviewRequest(f.project.id, ticket.requestId).binding.version === 'book-review-request-v5') {
      paused = true; f.store.pauseBookReviewTask(f.project.id, f.task.id, 'after-reader-close');
    }
  };
  const firstSession = session(f, server), first = await firstSession.worker.run(f.project.id, f.task.id, new AbortController().signal);
  await firstSession.drain(); server.verify();
  assert.equal(first.task.reason, 'after-reader-close'); assert.equal(first.progress.assessedUnits, 4);
  const request = f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).items.find(row => row.binding.version === 'book-review-request-v5');
  const raw = f.store.getReceivedBookReviewOutput(f.project.id, request.id), bill = f.store.getBillingRequest(request.id);
  f.store.closeBookReviewRequest = close;
  const recover = f.store.adoptRecoveredBookReviewResult.bind(f.store), recovered = [], prepared = [];
  f.store.adoptRecoveredBookReviewResult = (lease, target) => { const value = recover(lease, target); if (value) recovered.push(value); return value; };
  const prepare = f.store.prepareBookReader.bind(f.store);
  f.store.prepareBookReader = (lease, readId) => { const input = prepare(lease, readId); prepared.push(input); return input; };
  f.store.resumeBookReviewTask(f.project.id, f.task.id);
  const secondSession = session(f, server), second = await secondSession.worker.run(f.project.id, f.task.id, new AbortController().signal);
  await secondSession.drain(); server.verify();
  assert.equal(server.inputs.length, 1); assert.equal(second.task.reason, 'review-budget-reached');
  assert.equal(second.progress.assessedUnits, 4); assert.equal(second.progress.usage.totalRequests, 5);
  assert.deepEqual(recovered.map(row => [row.kind, row.requestId, row.submission.action]), [['reader', request.id, 'search']]);
  assert.equal(prepared.at(-1).scope.round, 1); assert.equal(prepared.at(-1).scope.recall.matches[0].chapter, 1);
  assert.deepEqual(f.store.getBookReviewRuntime(f.project.id, f.task.id).policy.budget, f.budget);
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, request.id), raw); assert.deepEqual(f.store.getBillingRequest(request.id), bill);
});

test('production reader first adopts a closed legacy leaf before the exhausted budget can admit a new action', async t => {
  const f = fixture(t, 1), server = await transport(t, () => { throw new Error('The exhausted legacy budget must prevent HTTP.'); });
  const lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  const unitId = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).nextUnitId;
  const read = f.store.retrieveBookReviewUnit(lease, { callId: 'legacy-pending', unitId });
  const started = f.store.beginBookReviewRequest(lease, { readId: read.receipt.id, metadata });
  const assessment = leaf(started.request); deliver(f, started);
  f.store.recordReceivedBookReviewOutput(started.ticket, rawFor(assessment));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  f.store.pauseBookReviewTask(f.project.id, f.task.id, 'legacy-paid'); f.store.resumeBookReviewTask(f.project.id, f.task.id);
  const run = session(f, server), result = await run.worker.run(f.project.id, f.task.id, new AbortController().signal);
  await run.drain(); server.verify();
  assert.equal(server.inputs.length, 0); assert.equal(result.task.reason, 'review-budget-reached');
  assert.equal(result.progress.assessedUnits, 5); assert.equal(result.progress.usage.totalRequests, 5);
  const rows = f.store.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).items;
  assert.ok(rows.every(row => row.binding.version === 'book-review-request-v1'));
  const adopted = f.store.listBookReviewAssessments(f.project.id, f.task.id, { limit: 100 }).items.find(row => row.requestId === started.request.id);
  assert.deepEqual(adopted.assessment, assessment);
});
