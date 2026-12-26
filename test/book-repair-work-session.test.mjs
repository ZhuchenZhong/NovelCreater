import test from 'node:test';
import { validateBookRepairWorkRawOutput } from '../dist/agent/book-repair-work-wire.js';
import { validateBookReviewRawOutput } from '../dist/book-closure/raw-output.js';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { completionFixture } from './helpers/book-completion-fixture.mjs';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { createApiWritingSession } from '../dist/agent/api-writing-session.js';
import { createChatGptWritingSession } from '../dist/agent/chatgpt-writing-session.js';
import { createCopilotWritingSession } from '../dist/agent/copilot-writing-session.js';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { validateBookRepairWorkSubmission } from '../dist/book-closure/repair-work-domain.js';



async function fixture(t, source, { action = 'revision', chapters } = {}) {
  const connectionId = `work-${source}`, f = await completionFixture(t, { connectionId, action, ...(chapters ? { chapters } : {}), changeSubmission(value, input) {
    if (input.scope.purpose !== 'book-final') return;
    value.concerns[0].detail = `保留原始分行要求：${'\n'.repeat(3950)}登船前应明确人物如何承担旧信后果。`;
  } });
  assert.equal(f.repair.version, 'book-completion-repair-v2'); assert(f.child);
  f.connectionId = connectionId; f.reviewRequests = JSON.parse(f.store.exportProjectBackup(f.project.id)).rows.book_review_requests.length;
  f.parentUsage = f.refresh().usage.totalRequests; f.original = f.store.listAccepted(f.project.id);
  f.writerBudget = f.store.getModelBudget(f.project.id, f.child.id); f.parentBudget = structuredClone(f.refresh().budget);
  return f;
}
function userInput(body) {
  const messages = body.messages ?? body.input, user = messages.find(message => message.role === 'user');
  if (!user) return null;
  const content = typeof user.content === 'string' ? user.content : user.content?.find(part => ['text', 'input_text'].includes(part.type))?.text;
  if (typeof content !== 'string') return null;
  try { return JSON.parse(content.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, '')); } catch { return null; }
}
const VERIFY_FAILURE = '核验失败尾标记：必须明确她把旧信交给弟弟，而非只暗示和解。';
async function transport(t, f, source, { large = false, missingWire = false, verifyUnresolvedOnce = false, verifyUnavailable = false } = {}) {
  const actual = [], work = [], ordinary = [], failures = [], fixture = new FixtureProvider(), signal = new AbortController().signal;
  let largeWritten = false;
  const choose = async serialized => {
    const body = JSON.parse(serialized); actual.push(serialized);
    const input = userInput(body);
    if (input?.scope?.version === 'book-repair-work-scope-v1') {
      const names = body.tools.flatMap(tool => tool.type === 'namespace' ? tool.tools : [tool.function ?? tool]).map(tool => tool.name);
      assert.deepEqual(names, ['submit_book_repair_work']);
      const users = (body.messages ?? body.input).filter(message => message.role === 'user'); assert.equal(users.length, 1);
      assert.equal(input.scope.jobId, f.child.id); assert.equal(input.scope.projectId, f.project.id);
      assert.deepEqual(input.scope.parent, f.repair); assert(!Object.hasOwn(input.scope, 'taskId'));
      const common = { version: 'book-repair-work-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, stage: input.scope.stage, summary: '只处理当前目标页，逐项修改或核验当前章。' };
      const feedbackReceived = input.scope.feedback?.findings?.includes(VERIFY_FAILURE);
      const text = large && !largeWritten ? `她当着弟弟的面读完旧信，承担隐瞒的后果。${'"'.repeat(24000)}`
        : `${input.scope.scratch.text}\n她说出了迟迟没有说出的理由，并请弟弟保管旧信。${feedbackReceived ? '\n她把旧信交到弟弟手中，确认他接稳后才松开。' : ''}`;
      const verifyStatus = verifyUnavailable ? 'unavailable' : verifyUnresolvedOnce && input.scope.revisionPass === 0 ? 'unresolved' : 'satisfied';
      const submission = input.scope.stage === 'apply' ? { ...common, status: 'changed', revisedText: text }
        : { ...common, status: verifyStatus, currentCandidateId: input.scope.currentCandidateId, textHash: input.scope.scratch.textHash,
          findings: verifyStatus === 'satisfied' ? [] : [verifyUnavailable ? '当前目标仍无法核实，需要进一步材料。' : VERIFY_FAILURE] };
      validateBookRepairWorkSubmission(submission, input);
      if (input.scope.stage === 'apply') largeWritten = true;
      const argumentsText = `\n${JSON.stringify(Object.fromEntries(Object.entries(submission).reverse()))}\n`;
      work.push({ input, submission, serialized, argumentsText });
      return { body, name: 'submit_book_repair_work', argumentsText };
    }
    const result = body.input?.findLast(item => item.type === 'function_call_output') ?? body.messages?.findLast(item => item.role === 'tool');
    if (!result) return { body, name: 'read_context', argumentsText: '{}' };
    const payload = JSON.parse(result.output ?? (typeof result.content === 'string' ? result.content : result.content.map(part => part.text).join('')));
    const { operation, context, kind } = payload;
    ordinary.push({ operation, chapter: context.chapter, kind: kind ?? null });
    let reply;
    if (operation === 'plan') reply = { name: 'submit_plan', args: await fixture.plan(context, signal) };
    else if (operation === 'replan') reply = { name: 'submit_replan', args: await fixture.replan(context, signal) };
    else if (operation === 'draft' || operation === 'revise') reply = { name: 'submit_text', args: { text: '她把旧信念给弟弟听。弟弟接过信，她才踏上渡板。' } };
    else {
      assert.equal(operation, 'review'); reply = { name: 'submit_review', args: { status: 'pass', issues: [], summary: '受控正文检查。',
        ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) } };
    }
    return { body, name: reply.name, argumentsText: JSON.stringify(reply.args) };
  };
  const server = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const { body, name, argumentsText } = await choose(Buffer.concat(chunks).toString());
      response.writeHead(200, { 'content-type': 'text/event-stream' }); const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`);
      const item = { id: `fc-${actual.length}`, call_id: `call-${actual.length}`, type: 'function_call', name,
        ...(source === 'chatgpt' ? { namespace: 'novel' } : {}), arguments: '', status: 'in_progress' };
      assert(body.input, 'API/ChatGPT fixtures use their actual Responses serialization');
      emit({ type: 'response.created', response: { id: 'work-response', status: 'in_progress', output: [] } });
      emit({ type: 'response.output_item.added', output_index: 0, item });
      emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: argumentsText });
      emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: argumentsText });
      const final = { ...item, arguments: argumentsText, status: 'completed' }; emit({ type: 'response.output_item.done', output_index: 0, item: final });
      emit({ type: 'response.completed', response: { id: 'work-response', status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 30 } } }); response.end();
    } catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`, modelId = source === 'copilot' ? 'gpt-4.1' : 'fixture-model';
  const auth = { async useAccessToken(_account, operation, caller) { return operation('synthetic-repair-token', caller ?? signal, { expiresAt: null }); } };
  const createTransport = (profile, key, options) => {
    const connection = createApiConnection({ ...profile, baseUrl }, key, options);
    if (!missingWire || !options.bookRepairWork) return connection;
    return { ...connection, streamFn(model, context, settings) {
      const changed = structuredClone(context);
      for (const message of changed.messages) if (message.role === 'user') message.content = 'Current target page was omitted by this controlled broken transport.';
      return connection.streamFn(model, changed, settings);
    } };
  };
  const session = source === 'api' ? createApiWritingSession(f.store,
    { id: f.connectionId, protocol: 'openai-responses', baseUrl, modelId }, 'synthetic-work-key', { timeoutMs: 20000 })
    : source === 'chatgpt' ? createChatGptWritingSession(f.store,
      { id: f.connectionId, registrationId: 'oaiapp_work_fixture', modelId }, auth, { timeoutMs: 20000, createTransport })
      : createCopilotWritingSession(f.store, { id: f.connectionId, accountId: 'synthetic-work-account', modelId }, auth,
        { experimental: true, timeoutMs: 20000, testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic-work-key' },
          fetch: async (_url, options) => {
            try { const { name, argumentsText } = await choose(options.body);
              return Response.json({ id: 'work-native-response', model: modelId, object: 'chat.completion', created: 1,
                choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
                  tool_calls: [{ id: `call-${actual.length}`, type: 'function', function: { name, arguments: argumentsText } }] } }], usage: { prompt_tokens: 100, completion_tokens: 30 } });
            } catch (error) { failures.push(error); throw error; }
          } } });
  return { session, actual, work, ordinary, verify() { assert.deepEqual(failures, []); } };
}
function verifyProof(f, remote) {
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), rows = archive.rows;
  assert.equal(rows.book_review_requests.length, f.reviewRequests, 'repair work must not reserve a review-task request');
  assert.equal(rows.book_repair_work_requests.length, remote.work.length);
  for (const sent of remote.work) {
    const row = rows.book_repair_work_requests.find(value => JSON.parse(value.binding).scopeId === sent.input.scopeId); assert(row);
    const binding = JSON.parse(row.binding), delivery = JSON.parse(rows.book_repair_work_deliveries.find(value => value.request_id === row.id).payload);
    const rawRow = rows.book_repair_work_received_outputs.find(value => value.request_id === row.id), raw = JSON.parse(rawRow.payload);
    const bill = f.store.getBillingRequest(row.id), saved = rows.book_repair_work_results.find(value => value.request_id === row.id);
    assert.equal(binding.version, 'book-repair-work-request-v1'); assert.equal(binding.jobId, f.child.id); assert.deepEqual(binding.input, sent.input);
    assert.equal(binding.packet.version, 'book-repair-work-wire-v1'); assert.equal(binding.packet.jobId, f.child.id); assert.equal(Object.hasOwn(binding.packet, 'taskId'), false);
    assert.equal(delivery.requestHash, hashText(sent.serialized)); assert.equal(delivery.packetHash, hashText(JSON.stringify(sent.input))); assert.equal(delivery.bindingHash, hash(binding));
    assert.equal(raw.toolCalls[0].arguments, sent.argumentsText); assert.equal(raw.toolCalls[0].name, 'submit_book_repair_work'); assert.equal(rawRow.payload_hash, hash(raw));
    assert.equal(bill.snapshot.version, 'billing-request-v7'); assert.equal(bill.subject.kind, 'writing-job'); assert.equal(bill.subject.jobId, f.child.id);
    assert.deepEqual(bill.snapshot.repair, { stage: sent.input.scope.stage, scopeId: sent.input.scopeId,
      scopeHash: sent.input.scopeHash, bindingHash: hash(binding) });
    assert.equal(bill.status, 'succeeded'); assert.equal(bill.usage.inputTokens, 100); assert.equal(bill.usage.outputTokens, 30); assert.equal(bill.cost.amount, null);
    assert(saved, 'every valid fully received work page must be adopted before a later capacity failure'); assert.deepEqual(JSON.parse(saved.payload), sent.submission);
  }
  assert.equal(f.refresh().usage.totalRequests, f.parentUsage + f.store.getModelUsage(f.project.id, f.child.id).totalRequests);
  assert.deepEqual(f.store.getModelBudget(f.project.id, f.child.id), f.writerBudget);
  assert.deepEqual(f.refresh().budget, f.parentBudget);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
  return archive;
}
for (const source of ['api', 'chatgpt', 'copilot']) test(`${source} writing factory runs isolated apply and verify pages through actual job-owned wire/raw/billing before publication`, { timeout: 180000 }, async t => {
  const f = await fixture(t, source), remote = await transport(t, f, source);
  const result = await remote.session.worker.run(f.project.id, f.child.id); await remote.session.drain(); remote.verify();
  assert.equal(result.status, 'completed', result.reason); assert.equal(result.revision.status, 'published');
  const apply = remote.work.filter(item => item.input.scope.stage === 'apply'), verify = remote.work.filter(item => item.input.scope.stage === 'verify');
  assert(apply.length > 1); assert.equal(verify.length, apply.length);
  for (const [index, item] of apply.entries()) { assert.equal(item.input.scope.document.page.index, index); if (index) assert.equal(item.input.scope.scratch.text, apply[index - 1].submission.revisedText); }
  const accepted = f.store.listAccepted(f.project.id).at(-1);
  assert.equal(accepted.text, apply.at(-1).submission.revisedText);
  for (const item of verify) assert.equal(item.input.scope.scratch.textHash, hashText(accepted.text));
  verifyProof(f, remote); assert.equal(f.refresh().repairRounds, 1); assert.equal(f.refresh().status, 'running');
  t.diagnostic(JSON.stringify({ source, applyPages: apply.length, verifyPages: verify.length, workRequests: remote.work.length, allWriterRequests: remote.actual.length, parentRepairRounds: 1 }));
});
test('near-limit legal repair output survives raw argument re-escaping and remains paid/adopted if a later input cannot fit', { timeout: 180000 }, async t => {
  const f = await fixture(t, 'api'), remote = await transport(t, f, 'api', { large: true });
  const result = await remote.session.worker.run(f.project.id, f.child.id); await remote.session.drain(); remote.verify();
  assert(remote.work.length > 0); const first = remote.work[0];
  const points = [...JSON.stringify(first.submission)].length; assert(points > 48000 && points <= 50000);
  const archive = verifyProof(f, remote), rawRow = archive.rows.book_repair_work_received_outputs.find(row => JSON.parse(row.binding).scopeId === first.input.scopeId);
  const raw = JSON.parse(rawRow.payload); assert([...JSON.stringify(raw)].length > 50000);
  assert.throws(() => validateBookReviewRawOutput(raw)); assert.doesNotThrow(() => validateBookRepairWorkRawOutput(raw));
  assert.notEqual(result.status, 'completed', 'the larger next verify input must remain an explicit unfinished capacity boundary');
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
  const restored = f.open(); restored.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' });
  const after = JSON.parse(restored.exportProjectBackup(f.project.id));
  assert.deepEqual(after.rows.book_repair_work_received_outputs, archive.rows.book_repair_work_received_outputs);
  assert.deepEqual(after.rows.book_repair_work_results, archive.rows.book_repair_work_results);
  t.diagnostic(JSON.stringify({ submissionCodePoints: points, rawCodePoints: rawRow.code_points, rawBytes: rawRow.bytes, adoptedPages: remote.work.length, status: result.status, reason: result.reason }));
});
test('a missing repair page in the actual ChatGPT HTTP serialization cannot be sent or adopted under a prepared packet hash', { timeout: 120000 }, async t => {
  const f = await fixture(t, 'chatgpt'), remote = await transport(t, f, 'chatgpt', { missingWire: true });
  const result = await remote.session.worker.run(f.project.id, f.child.id); await remote.session.drain(); remote.verify();
  assert.notEqual(result.status, 'completed'); assert.equal(remote.work.length, 0);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert(archive.rows.book_repair_work_requests.length > 0);
  assert.equal(archive.rows.book_repair_work_deliveries.length, 0); assert.equal(archive.rows.book_repair_work_received_outputs.length, 0); assert.equal(archive.rows.book_repair_work_results.length, 0);
  for (const row of archive.rows.book_repair_work_requests) assert.equal(f.store.getBillingRequest(row.id).status, 'failed');
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original); assert.equal(f.refresh().repairRounds, 1);
});

test('unresolved verification is delivered as exact page feedback to a new candidate, whose complete target pages must all be verified again', { timeout: 180000 }, async t => {
  const f = await fixture(t, 'api'), remote = await transport(t, f, 'api', { verifyUnresolvedOnce: true });
  const result = await remote.session.worker.run(f.project.id, f.child.id); await remote.session.drain(); remote.verify();
  assert.equal(result.status, 'completed', result.reason); assert.equal(result.revision.status, 'published');
  const initialApply = remote.work.filter(item => item.input.scope.stage === 'apply' && item.input.scope.revisionPass === 0);
  const initialVerify = remote.work.filter(item => item.input.scope.stage === 'verify' && item.input.scope.revisionPass === 0);
  const nextApply = remote.work.filter(item => item.input.scope.stage === 'apply' && item.input.scope.revisionPass === 1);
  const nextVerify = remote.work.filter(item => item.input.scope.stage === 'verify' && item.input.scope.revisionPass === 1);
  assert(initialApply.length > 1); assert.equal(initialVerify.length, initialApply.length);
  assert.equal(nextApply.length, initialApply.length); assert.equal(nextVerify.length, initialApply.length);
  assert(initialVerify.every(item => item.submission.status === 'unresolved' && item.submission.findings.includes(VERIFY_FAILURE)));
  const archive = verifyProof(f, remote), results = archive.rows.book_repair_work_results;
  for (const [index, item] of nextApply.entries()) {
    const prior = initialVerify[index], row = results.find(row => row.scope_id === prior.input.scopeId); assert(row);
    assert.deepEqual(item.input.scope.feedback, { candidateId: prior.input.scope.currentCandidateId, textHash: prior.input.scope.scratch.textHash,
      resultId: row.id, resultHash: row.hash, status: 'unresolved', summary: prior.submission.summary, findings: [VERIFY_FAILURE] });
    assert.equal(item.input.scope.sourceCandidateId, prior.input.scope.currentCandidateId);
  }
  const accepted = f.store.listAccepted(f.project.id).at(-1);
  assert.notEqual(accepted.candidateId, initialVerify[0].input.scope.currentCandidateId);
  assert(accepted.text.includes('她把旧信交到弟弟手中，确认他接稳后才松开。'));
  assert.equal(accepted.text, nextApply.at(-1).submission.revisedText);
  assert(nextVerify.every(item => item.input.scope.feedback === null && item.input.scope.currentCandidateId === accepted.candidateId
    && item.input.scope.scratch.textHash === accepted.textHash && item.submission.status === 'satisfied'));
  assert.equal(f.refresh().repairRounds, 1);
  t.diagnostic(JSON.stringify({ initialApply: initialApply.length, initialVerify: initialVerify.length,
    nextApply: nextApply.length, nextVerify: nextVerify.length, candidateAttempt: f.store.getCandidate(f.project.id, accepted.candidateId).attempt, parentRepairRounds: 1 }));
});

test('an adopted unavailable target verification remains explicitly blocked and cannot publish a candidate', { timeout: 120000 }, async t => {
  const f = await fixture(t, 'api'), remote = await transport(t, f, 'api', { verifyUnavailable: true });
  const result = await remote.session.worker.run(f.project.id, f.child.id); await remote.session.drain(); remote.verify();
  assert.equal(result.status, 'blocked'); assert.equal(result.reason, 'book-repair-work-unavailable');
  const verify = remote.work.filter(item => item.input.scope.stage === 'verify'); assert(verify.length > 1);
  assert(verify.every(item => item.submission.status === 'unavailable'));
  verifyProof(f, remote); assert.deepEqual(f.store.listAccepted(f.project.id), f.original); assert.equal(f.refresh().repairRounds, 1);
});

test('interruption after the last adopted verify page reopens and publishes its exact candidate without paying for any adopted page again', { timeout: 120000 }, async t => {
  const f = await fixture(t, 'api'), remote = await transport(t, f, 'api'), stop = new AbortController();
  const save = f.store.saveBookRepairWork.bind(f.store);
  f.store.saveBookRepairWork = (lease, requestId, submission) => {
    const result = save(lease, requestId, submission);
    const sent = remote.work.find(item => item.input.scopeId === submission.scopeId);
    if (sent?.input.scope.stage === 'verify' && sent.input.scope.document.page.index === sent.input.scope.document.manifest.pageCount - 1) stop.abort();
    return result;
  };
  const paused = await remote.session.worker.run(f.project.id, f.child.id, { signal: stop.signal }); await remote.session.drain(); remote.verify();
  assert.equal(paused.status, 'paused'); assert.equal(paused.reason, 'worker-stop-requested');
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
  const archive = verifyProof(f, remote), beforeRequests = f.store.getModelUsage(f.project.id, f.child.id).totalRequests;
  const verified = remote.work.filter(item => item.input.scope.stage === 'verify'); assert(verified.length > 1);
  const candidateId = verified[0].input.scope.currentCandidateId;
  assert(verified.every(item => item.input.scope.currentCandidateId === candidateId && item.submission.status === 'satisfied'));
  f.store.close(); f.store = f.open({ filename: f.filename }); f.store.prepareJobResume(f.project.id, f.child.id);
  const resumed = await transport(t, f, 'api');
  const result = await resumed.session.worker.run(f.project.id, f.child.id); await resumed.session.drain(); resumed.verify();
  assert.equal(result.status, 'completed', result.reason); assert.equal(result.revision.status, 'published');
  assert.equal(resumed.work.length, 0); assert.equal(resumed.actual.length, 0);
  assert.equal(f.store.getModelUsage(f.project.id, f.child.id).totalRequests, beforeRequests);
  assert.equal(f.store.listAccepted(f.project.id).at(-1).candidateId, candidateId);
  const after = JSON.parse(f.store.exportProjectBackup(f.project.id));
  for (const table of ['book_repair_work_results', 'book_repair_work_received_outputs', 'book_repair_work_deliveries'])
    assert.deepEqual(after.rows[table], archive.rows[table]);
  assert.equal(f.refresh().repairRounds, 1);
});

test('a two-chapter append with targets assigned only to its first chapter still drafts and checks the unassigned chapter without claiming paid repair reads', { timeout: 180000 }, async t => {
  const f = await fixture(t, 'api', { action: 'append', chapters: 2 }), remote = await transport(t, f, 'api');
  assert.equal(f.child.targetChapters, 2);
  const result = await remote.session.worker.run(f.project.id, f.child.id); await remote.session.drain(); remote.verify();
  assert.equal(result.status, 'completed', result.reason); assert.equal(result.completedChapters, 2);
  const assigned = f.child.startChapter, unassigned = assigned + 1;
  assert.equal(remote.work.length, 4); assert(remote.work.every(item => item.input.scope.chapter === assigned));
  assert(remote.ordinary.some(item => item.operation === 'draft' && item.chapter === unassigned));
  assert.deepEqual(remote.ordinary.filter(item => item.operation === 'review' && item.chapter === unassigned).map(item => item.kind).sort(), ['continuity', 'state']);
  const archive = verifyProof(f, remote), passes = archive.rows.book_repair_work_passes.filter(row => row.chapter === unassigned);
  assert.equal(passes.length, 2);
  for (const row of passes) {
    const progress = f.store.getBookRepairWorkProgress(f.project.id, row.id);
    assert.equal(progress.requiredWorkCount, 0); assert.equal(progress.adoptedWorkCount, 0); assert.equal(progress.complete, true);
    assert.equal(progress.status, row.stage === 'apply' ? 'ready' : 'satisfied');
  }
  const accepted = f.store.listAccepted(f.project.id);
  assert.equal(accepted.length, f.original.length + 2);
  assert.equal(accepted.at(-1).text, '她把旧信念给弟弟听。弟弟接过信，她才踏上渡板。');
  assert.equal(f.refresh().repairRounds, 1);
});

test('a repair output settlement failure keeps paid raw evidence, blocks adoption and poisons repeated session drains', { timeout: 120000 }, async t => {
  const f = await fixture(t, 'api'), remote = await transport(t, f, 'api');
  let closeAttempts = 0;
  f.store.closeBookRepairWorkOutput = () => { closeAttempts++; throw new Error('CONTROLLED_REPAIR_OUTPUT_SETTLEMENT_FAILURE'); };
  const result = await remote.session.worker.run(f.project.id, f.child.id); remote.verify();
  assert.notEqual(result.status, 'completed'); assert.equal(remote.work.length, 1); assert.equal(closeAttempts, 1);
  for (let attempt = 0; attempt < 2; attempt++) await assert.rejects(remote.session.drain(), error => error.code === 'SESSION_DRAIN_FAILED');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), rows = archive.rows;
  assert.equal(rows.book_repair_work_requests.length, 1); assert.equal(rows.book_repair_work_deliveries.length, 1);
  assert.equal(rows.book_repair_work_received_outputs.length, 1); assert.equal(rows.book_repair_work_results.length, 0);
  assert.equal(JSON.parse(rows.book_repair_work_received_outputs[0].payload).toolCalls[0].arguments, remote.work[0].argumentsText);
  const bill = f.store.getBillingRequest(rows.book_repair_work_requests[0].id);
  assert.equal(bill.status, 'succeeded'); assert.equal(bill.usage.inputTokens, 100); assert.equal(bill.usage.outputTokens, 30);
  assert.deepEqual(f.store.listAccepted(f.project.id), f.original);
  assert.deepEqual(f.store.getModelBudget(f.project.id, f.child.id), f.writerBudget);
  assert.equal(f.refresh().repairRounds, 1);
});
