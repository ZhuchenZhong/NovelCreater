import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createCompletionFixture, completionFixture, completionResponse } from './helpers/book-completion-fixture.mjs';
import { workSubmission } from './helpers/book-repair-work-fixture.mjs';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { ChatGptConnectionStore } from '../dist/app/chatgpt-connections.js';
import { CopilotConnectionStore } from '../dist/app/copilot-connections.js';
import { startWorkbench } from '../dist/app/server.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { hashText } from '../dist/core/domain.js';
import { NovelStore } from '../dist/core/store.js';

test('HTTP parent opening restart retains the same paused initial step and budget without launching inference', async t => {
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:');
  let app;
  t.after(async () => { await app?.close(); store.close(); connections.close(); });
  const project = store.createProject({ title: '原自动成书要求', genres: ['现实'], brief: '渡口的旧信需要交还。' });
  const material = store.saveMaterial(project.id, { filename: '原要求.txt', title: '原材料', sourceNote: '本地机制夹具', format: 'txt', encoding: 'utf-8',
    purpose: 'requirement', selected: true, hidden: false, rawBase64: Buffer.from('不得拆开信件。').toString('base64') });
  const task = store.createBookCompletion(project.id, { requestId: 'parent-restart-http', connectionId: 'fixture',
    budget: { maxRequests: 40, unknownUsagePolicy: 'stop' }, maxRepairRounds: 2, maxNoProgressRounds: 1,
    goal: { kind: 'write-to-book', initialChapters: 1, maxWritingBatches: 3, maxBatchChapters: 2 } });
  const jobId = task.step.childId, lease = store.claimJob(project.id, jobId);
  for (let attempt = 0; attempt < 4; attempt++) {
    const state = store.getJobCreation(project.id, jobId).state;
    store.beginMaterialIntake(lease, { revision: state.revision, hash: state.hash });
  }
  store.blockJob(lease, 'creation-attempt-limit');
  const paused = store.pauseBookCompletion(project.id, task.id), previous = store.getJobCreation(project.id, jobId).state;
  const newer = store.saveMaterial(project.id, { materialId: material.materialId,
    expected: { materialId: material.materialId, version: material.version, hash: material.hash },
    filename: '原要求.txt', title: '新材料', sourceNote: '本地机制夹具', format: 'txt', encoding: 'utf-8',
    purpose: 'requirement', selected: true, hidden: false, rawBase64: Buffer.from('允许收信人亲自拆信。').toString('base64') });
  app = await startWorkbench({ store, connections, port: 0 });
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  const parentPath = `/api/projects/${project.id}/book-completions/${task.id}`, route = parentPath + '/creation/restart';
  const api = async (path, input, authenticated = true) => {
    const response = await fetch(app.url + path, { headers: { ...(authenticated ? { 'x-novel-session': token } : {}), 'content-type': 'application/json' },
      ...(input === undefined ? {} : { method: 'POST', body: JSON.stringify(input) }) });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await api(route, undefined, false)).status, 403);
  assert.equal((await api(route + '?extra=1')).status, 400);
  const read = await api(route); assert.equal(read.status, 200); assert.equal(read.body.restart.restart.allowed, true);
  assert.equal(read.body.restart.expected.jobId, jobId); assert.equal(read.body.currentMaterials[0].source.version, material.version);
  assert.equal(read.body.selectedMaterials[0].source.version, newer.version);
  assert.equal((await api(parentPath)).body.creationRestart, undefined, 'Polling does not transfer complete opening input');
  const input = { expected: read.body.restart.expected, restart: { requestId: randomUUID(), expected: read.body.restart.restart.expected,
    project: { title: '更新自动成书要求', genres: ['现实', '悬疑'], brief: '先由收信人自行决定是否拆信。' },
    sources: read.body.selectedMaterials.map(value => value.source) } };
  assert.equal((await api(route, { ...input, budget: { maxRequests: 1000 } })).status, 400);
  assert((await api(route, { ...input, expected: { ...input.expected, fence: input.expected.fence + 1 } })).status >= 400);
  const childRoute = `/api/projects/${project.id}/jobs/${jobId}/creation/restart`;
  assert.equal((await api(childRoute, input.restart)).body.error.code, 'CREATION_RESTART_UNAVAILABLE');
  const saved = await api(route, input); assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.replayed, false); assert.equal(saved.body.task.id, task.id); assert.equal(saved.body.task.status, 'paused');
  assert.deepEqual(saved.body.task.step, task.step); assert.deepEqual(saved.body.task.settings, task.settings);
  assert.deepEqual(saved.body.task.usage, paused.usage); assert.equal(saved.body.task.writingBatches, 1);
  assert.equal(saved.body.job, undefined, 'No raw lease fields in the response');
  assert.equal(store.getJob(project.id, jobId).status, 'paused'); assert.equal(store.getJobCreation(project.id, jobId).state.round.number, 2);
  assert.equal(store.getJobCreation(project.id, jobId).state.revision, previous.revision + 1);
  const retry = await api(route, input); assert.equal(retry.status, 200); assert.equal(retry.body.replayed, true);
  assert.deepEqual(retry.body.task, saved.body.task); assert.equal(app.bookCompletionRunner.isActive(task.id), false);
  await app.bookCompletionRunner.close();
  const closing = await api(route, input); assert.equal(closing.body.error.code, 'APP_CLOSING');
  assert.deepEqual(store.getBookCompletion(project.id, task.id), saved.body.task);
});

/** One real admitted, cancelled-before-dispatch review request. It preserves
 * routing and budget evidence without pretending that a model returned text. */
async function missingCompletionConnection(t, { kind = 'api', maxRequests = 1 } = {}) {
  const cleanup = []; t.after(async () => { for (const fn of cleanup.reverse()) await fn(); });
  const secrets = new Map(); let decryptGate, externalCalls = 0;
  const connections = new ConnectionStore(':memory:', { vault: {
    async protect(value, scope) { const id = randomUUID(); secrets.set(id, { value, scope }); return id; },
    async unprotect(id, scope) {
      const gate = decryptGate; decryptGate = undefined;
      if (gate) { gate.enter(); await gate.wait; }
      assert.equal(secrets.get(id)?.scope, scope); return secrets.get(id).value;
    },
  } });
  const chatgpt = new ChatGptConnectionStore(':memory:'), copilot = new CopilotConnectionStore(':memory:');
  cleanup.push(() => { connections.close(); chatgpt.close(); copilot.close(); });
  const preferences = kind === 'api' ? connections : kind === 'chatgpt' ? chatgpt : copilot;
  const profile = { protocol: 'openai-completions', modelId: 'fixture-model', baseUrl: 'http://127.0.0.1:9/v1' };
  const createConnection = displayName => kind === 'api'
    ? connections.upsert({ displayName, profile, apiKey: 'synthetic-completion-recovery' })
    : preferences.upsert({ displayName, modelId: profile.modelId, ...(kind === 'chatgpt'
      ? { registrationId: 'oaiapp_completion_recovery' } : { accountId: `copilot-${'b'.repeat(32)}` }) });
  const original = await createConnection('原固定连接'), source = await createConnection('明确选择的恢复连接');
  const f = createCompletionFixture({ after(fn) { cleanup.push(fn); } }, { connectionId: original.id,
    budget: { maxRequests, maxTotalTokens: 2000, unknownUsagePolicy: 'stop' } });
  const review = f.store.getBookReviewTask(f.project.id, f.reviewId);
  f.store.configureBookReviewExecution(f.project.id, f.reviewId, { connectionId: original.id, budget: f.budget,
    expectedFence: review.fence, restorationGeneration: review.restorationGeneration });
  const lease = f.store.claimBookReviewTask(f.project.id, f.reviewId);
  const unit = f.store.listBookReviewUnits(f.project.id, f.reviewId, { limit: 1 }).items[0];
  const read = f.store.retrieveBookReviewUnit(lease, { callId: 'connection-recovery-one-reservation', unitId: unit.id });
  const request = f.store.beginBookReviewRequest(lease, { readId: read.receipt.id, metadata: {
    connectionId: original.id, modelId: profile.modelId,
    protocol: kind === 'api' ? profile.protocol : kind === 'chatgpt' ? 'openai-responses' : 'copilot-sdk',
    billing: { source: kind === 'api' ? 'custom-api' : kind, mode: kind === 'api' ? 'api' : 'subscription',
      displayName: original.displayName, revision: kind === 'api' ? original.revision : original.updatedAt },
  } });
  f.store.settleBookReviewRequest(request.ticket, { status: 'cancelled', errorCode: 'CANCELLED', usage: {
    status: 'known', inputTokens: 0, outputTokens: 0, cachedInputTokens: null, reasoningTokens: null } });
  f.store.closeBookReviewRequest(request.ticket);
  f.store.pauseBookReviewTask(f.project.id, f.reviewId, 'user-paused');
  f.store.pauseBookCompletion(f.project.id, f.completion.id);
  const archive = f.store.exportProjectBackup(f.project.id), store = f.open();
  store.restoreProjectBackup(archive, { mode: 'import' });
  preferences.delete(original.id);
  const forbidden = async () => { externalCalls++; throw Error('Connection recovery cannot call a model or account'); };
  const app = await startWorkbench({ store, connections, port: 0,
    chatgpt: { host: { connections: chatgpt, close: async () => {} }, createSession: forbidden,
      createBookReviewSession: forbidden, createMaterialUpdateSession: forbidden, createMaterialApplicationPlanSession: forbidden },
    copilot: { host: { connections: copilot, close: async () => {}, drain: async () => {} }, createSession: forbidden,
      createBookReviewSession: forbidden, createMaterialUpdateSession: forbidden, createMaterialApplicationPlanSession: forbidden },
  }); cleanup.push(() => app.close());
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  const api = async (path, input) => {
    const response = await fetch(app.url + '/api' + path, { headers: { 'x-novel-session': token, 'content-type': 'application/json' },
      ...(input === undefined ? {} : { method: 'POST', body: JSON.stringify(input) }) });
    return { status: response.status, body: await response.json() };
  };
  const parentPath = `/projects/${f.project.id}/book-completions/${f.completion.id}`, route = parentPath + '/connection';
  const history = () => {
    const rows = JSON.parse(store.exportProjectBackup(f.project.id)).rows;
    return { task: store.getBookCompletion(f.project.id, f.completion.id), bill: store.getBillingRequest(request.request.id),
      requests: rows.book_review_requests, billing: rows.billing_requests, observations: rows.billing_observations,
      steps: rows.book_completion_steps, anchors: rows.book_completion_anchors };
  };
  const blockDecrypt = () => {
    let enter, release;
    const wait = new Promise(resolve => { release = resolve; });
    const entered = new Promise((resolve, reject) => {
      const timer = setTimeout(() => { release(); reject(Error('Recovery did not reach the expected credential boundary')); }, 5000);
      timer.unref(); enter = () => { clearTimeout(timer); resolve(); };
    });
    decryptGate = { enter, wait }; return { entered, release };
  };
  return { ...f, store, app, api, connections, preferences, chatgpt, copilot, original, source, profile, route, parentPath,
    history, blockDecrypt, externalCalls: () => externalCalls };
}

test('HTTP missing completion connection restores the original API UUID without resuming or resetting its budget', { timeout: 60000 }, async t => {
  const f = await missingCompletionConnection(t), before = f.history(), read = await f.api(f.route);
  assert.equal(read.status, 200); assert.equal(read.body.missing, true); assert.equal(read.body.identity, 'partial');
  assert.equal(read.body.connectionId, f.original.id); assert.equal(read.body.latest.modelId, f.profile.modelId);
  assert.deepEqual(read.body.expectation, { fence: before.task.fence, generation: before.task.generation });
  assert.equal(before.task.status, 'paused'); assert.equal(before.task.generation, 1);
  assert.equal(before.task.usage.totalRequests, 1); assert.equal(before.bill.status, 'cancelled');
  assert.equal(before.bill.usage.status, 'known'); assert.equal(before.bill.usage.inputTokens, 0);
  const body = { expected: read.body.expectation, sourceConnectionId: f.source.id,
    sourceVersion: f.source.revision, acknowledgeUnverifiedIdentity: true };
  const rejected = async (input, code) => { const result = await f.api(f.route, input); assert(result.status >= 400); assert.equal(result.body.error.code, code); };
  await rejected({ ...body, acknowledgeUnverifiedIdentity: false }, 'INVALID_INPUT');
  await rejected({ ...body, targetConnectionId: randomUUID() }, 'INVALID_INPUT');
  await rejected({ ...body, budget: { maxRequests: 999, unknownUsagePolicy: 'stop' } }, 'INVALID_INPUT');
  await rejected({ ...body, expected: { ...body.expected, fence: body.expected.fence + 1 } }, 'BOOK_COMPLETION_OWNER_CHANGED');
  await rejected({ ...body, expected: { ...body.expected, generation: body.expected.generation - 1 } }, 'BOOK_COMPLETION_OWNER_CHANGED');
  await rejected({ ...body, sourceVersion: f.source.revision + 1 }, 'CONNECTION_CONFLICT');
  const wrong = await f.connections.upsert({ displayName: '不同模型', profile: { ...f.profile, modelId: 'different-model' }, apiKey: 'synthetic-wrong' });
  await rejected({ ...body, sourceConnectionId: wrong.id, sourceVersion: wrong.revision }, 'BOOK_COMPLETION_CONNECTION_MISMATCH');
  const foreign = f.store.createProject({ title: '另一项目', genres: ['现实'], brief: '不得跨项目配置任务。' });
  const crossProject = await f.api(`/projects/${foreign.id}/book-completions/${f.completion.id}/connection`, body);
  assert(crossProject.status >= 400); assert.throws(() => f.connections.get(f.original.id), { code: 'CONNECTION_NOT_FOUND' });
  const saved = await f.api(f.route, body); assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.missing, false); assert.equal(saved.body.reason, 'present');
  assert(f.connections.get(f.original.id).revision > f.source.revision);
  assert.equal((await f.connections.getResolved(f.original.id)).apiKey, 'synthetic-completion-recovery');
  assert.deepEqual(f.connections.get(f.source.id), f.source); assert.deepEqual(f.history(), before);
  assert.equal(f.app.bookCompletionRunner.isActive(f.completion.id), false);
  await rejected(body, 'BOOK_COMPLETION_CONNECTION_NOT_RESTORABLE');
  const resumed = await f.api(f.parentPath + '/resume', {});
  assert.equal(resumed.body.error.code, 'BOOK_COMPLETION_REQUEST_LIMIT'); assert(resumed.status >= 400);
  assert.deepEqual(f.history(), before); assert.equal(f.externalCalls(), 0);
  f.connections.delete(f.original.id); f.store.setProjectArchived(f.project.id, true);
  const archived = await f.api(f.route); assert.equal(archived.body.reason, 'archived');
  await rejected({ ...body, expected: archived.body.expectation }, 'BOOK_COMPLETION_CONNECTION_NOT_RESTORABLE');
  f.store.setProjectArchived(f.project.id, false); f.store.cancelBookCompletion(f.project.id, f.completion.id);
  const terminal = await f.api(f.route); assert.equal(terminal.body.reason, 'terminal');
  await rejected({ ...body, expected: terminal.body.expectation }, 'BOOK_COMPLETION_CONNECTION_NOT_RESTORABLE');
  assert.throws(() => f.connections.get(f.original.id), { code: 'CONNECTION_NOT_FOUND' });
});

test('HTTP missing completion connection restores native subscription preferences without account access or consent', { timeout: 60000 }, async t => {
  for (const kind of ['chatgpt', 'copilot']) {
    const f = await missingCompletionConnection(t, { kind }), before = f.history(), read = await f.api(f.route);
    assert.equal(read.status, 200); assert.equal(read.body.kind, kind); assert.equal(read.body.identity, 'partial');
    assert.equal(read.body.latest.protocol, kind === 'chatgpt' ? 'openai-responses' : 'copilot-sdk');
    const saved = await f.api(f.route, { expected: read.body.expectation, sourceConnectionId: f.source.id,
      sourceVersion: f.source.updatedAt, acknowledgeUnverifiedIdentity: true });
    assert.equal(saved.status, 200, JSON.stringify(saved.body)); assert.equal(saved.body.reason, 'present');
    assert.deepEqual(f.preferences.get(f.original.id).profile, { ...f.source.profile, id: f.original.id });
    assert.deepEqual(f.preferences.get(f.source.id), f.source); assert.deepEqual(f.history(), before);
    assert.equal(kind === 'chatgpt' ? f.preferences.needsWelcome(f.source.profile.registrationId) : f.preferences.needsConsent(f.source.profile.accountId), true);
    assert.equal(f.app.bookCompletionRunner.isActive(f.completion.id), false); assert.equal(f.externalCalls(), 0);
  }
});

test('HTTP missing completion connection rejects running owners and changes during credential recovery', { timeout: 60000 }, async t => {
  const f = await missingCompletionConnection(t, { maxRequests: 2 }), initial = f.history();
  f.store.resumeBookCompletion(f.project.id, f.completion.id);
  const running = await f.api(f.route); assert.equal(running.body.reason, 'running');
  const body = view => ({ expected: view.expectation, sourceConnectionId: f.source.id,
    sourceVersion: f.connections.get(f.source.id).revision, acknowledgeUnverifiedIdentity: true });
  const denied = await f.api(f.route, body(running.body));
  assert.equal(denied.body.error.code, 'BOOK_COMPLETION_CONNECTION_NOT_RESTORABLE');
  f.store.pauseBookCompletion(f.project.id, f.completion.id);
  let read = await f.api(f.route), gate = f.blockDecrypt();
  let inFlight = f.api(f.route, body(read.body)); await gate.entered;
  await f.connections.upsert({ id: f.source.id, displayName: '源连接已变更', profile: f.profile, apiKey: 'synthetic-new-key' });
  gate.release(); const sourceChanged = await inFlight;
  assert.equal(sourceChanged.body.error.code, 'CONNECTION_CONFLICT');
  assert.throws(() => f.connections.get(f.original.id), { code: 'CONNECTION_NOT_FOUND' });
  read = await f.api(f.route); gate = f.blockDecrypt();
  inFlight = f.api(f.route, body(read.body)); await gate.entered;
  f.store.cancelBookCompletion(f.project.id, f.completion.id);
  gate.release(); const ownerChanged = await inFlight;
  assert.equal(ownerChanged.body.error.code, 'BOOK_COMPLETION_OWNER_CHANGED');
  assert.throws(() => f.connections.get(f.original.id), { code: 'CONNECTION_NOT_FOUND' });
  const after = f.history();
  for (const key of ['bill', 'requests', 'billing', 'observations', 'steps', 'anchors']) assert.deepEqual(after[key], initial[key]);
  assert.deepEqual(after.task.settings, initial.task.settings); assert.deepEqual(after.task.usage, initial.task.usage);
  assert.equal(f.externalCalls(), 0);
});

test('restored completion writer reconnects, explicitly retries verification on the same candidate, and retains the parent budget', { timeout: 120000 }, async t => {
  const cleanup = []; t.after(async () => { for (const fn of cleanup.reverse()) await fn(); });
  const failures = [], sent = [], work = [], fixture = new FixtureProvider();
  let verificationUnavailable = true;
  const text = '她在渡板前读完旧信，向弟弟承认那次离开的真正原因。弟弟收好信，替她提起行李，她才踏上渡船。';
  const model = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const serialized = Buffer.concat(chunks).toString(), body = JSON.parse(serialized); sent.push(body);
      const tools = body.tools.map(tool => tool.function.name); let name, args;
      if (tools.some(tool => tool.startsWith('submit_book_'))) {
        const user = body.messages.find(message => message.role === 'user');
        const content = typeof user.content === 'string' ? user.content : user.content.find(part => part.type === 'text').text;
        const input = JSON.parse(content.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''));
        if (['book-repair-work-scope-v1', 'book-repair-work-scope-v2'].includes(input.scope?.version)) {
          assert.deepEqual(tools, ['submit_book_repair_work']);
          assert.equal(input.scope.jobId, f.child.id); assert.deepEqual(input.scope.parent, f.repair);
          if (input.scope.stage === 'verify') assert.equal(input.scope.scratch.text, text);
          name = 'submit_book_repair_work'; args = workSubmission(input, input.scope.stage === 'apply' ? { status: 'changed', revisedText: text }
            : verificationUnavailable ? { status: 'unavailable', findings: ['受控暂时不可核实；保留原候选和费用。'] } : {});
          work.push({ serialized, input, submission: args });
        } else ({ toolName: name, submission: args } = completionResponse(input, { createConcern: false }));
      } else {
        const result = body.messages.findLast(message => message.role === 'tool');
        if (!result) { name = 'read_context'; args = {}; }
        else {
          const payload = JSON.parse(typeof result.content === 'string' ? result.content : result.content.map(part => part.text).join(''));
          assert(payload.context.bookRepair, 'the restored writer retains the original complete repair input');
          if (payload.operation === 'replan') { name = 'submit_replan'; args = await fixture.replan(payload.context, new AbortController().signal); }
          else if (payload.operation === 'draft' || payload.operation === 'revise') { name = 'submit_text'; args = { text }; }
          else {
            assert.equal(payload.operation, 'review'); name = 'submit_review'; args = { status: 'pass', issues: [], summary: 'Local restored execution proof only.',
              ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) };
          }
        }
      }
      const base = { id: 'restored-completion', object: 'chat.completion.chunk', created: 1, model: 'fixture-model' };
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call-restored', type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: null }] })}\n\n`);
      response.end(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 30 } })}\n\ndata: [DONE]\n\n`);
    } catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => model.listen(0, '127.0.0.1', resolve));
  cleanup.push(async () => { model.closeAllConnections(); await new Promise(resolve => model.close(resolve)); });
  const secrets = new Map(), connections = new ConnectionStore(':memory:', { vault: {
    async protect(value) { const id = randomUUID(); secrets.set(id, value); return id; }, async unprotect(id) { return secrets.get(id); },
  } }); cleanup.push(() => connections.close());
  const profile = { protocol: 'openai-completions', modelId: 'fixture-model', baseUrl: `http://127.0.0.1:${model.address().port}/v1` };
  const connection = await connections.upsert({ displayName: 'Original fixed local connection', profile, apiKey: 'synthetic-restore-key' });
  const other = await connections.upsert({ displayName: 'Must not replace fixed connection', profile, apiKey: 'synthetic-other-key' });
  // Bind the original controlled review to this actual connection before any
  // request is admitted. Existing archives or bills are never relabelled.
  const metadata = { connectionId: connection.id, modelId: connection.profile.modelId, protocol: connection.profile.protocol,
    billing: { source: 'custom-api', mode: 'api', displayName: connection.displayName, revision: connection.revision, activity: { operation: 'review' } } };
  const f = await completionFixture({ after(fn) { cleanup.push(fn); } }, { connectionId: connection.id, metadata, advance: false });
  const skill = f.store.installSkill({ id: 'completion-restored-skill', files: { 'SKILL.md': '---\nname: restored-fiction-method\ndescription: Preserve the approved method.\n---\n保留人物行动的具体依据。' } });
  const tool = { name: 'lookup', inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false } };
  const server = f.store.upsertMcpServer({ id: 'completion-original-research', displayName: 'Approved historical lookup',
    transport: { type: 'http', url: 'https://example.invalid/mcp' }, tools: [tool] });
  f.store.setProjectExtensions(f.project.id, { skillIds: [skill.id], serverIds: [server.id] });
  f.advance(); assert.equal(f.completion.step.kind, 'write');
  const originalExtensions = f.store.getJobExtensions(f.project.id, f.child.id), before = f.completion.usage;
  const store = f.open(); store.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' });
  const local = store.upsertMcpServer({ id: 'completion-local-research', displayName: 'Explicit local match', transport: { type: 'http', url: 'https://example.invalid/local-mcp' }, tools: [tool] });
  assert.equal(connections.delete(connection.id), true);
  const app = await startWorkbench({ store, connections, port: 0 }); cleanup.push(() => app.close());
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  const api = async (path, input) => {
    const response = await fetch(app.url + '/api' + path, { headers: { 'x-novel-session': token, 'content-type': 'application/json' },
      ...(input === undefined ? {} : { method: 'POST', body: JSON.stringify(input) }) });
    return { status: response.status, body: await response.json() };
  };
  const parentPath = `/projects/${f.project.id}/book-completions/${f.completion.id}`, jobPath = `/projects/${f.project.id}/jobs/${f.child.id}`;
  let detail = (await api(jobPath)).body;
  assert.equal(detail.job.bookCompletionTaskId, f.completion.id); assert.equal(detail.connectionId, null); assert.equal(detail.recovery.needsConfiguration, true);
  assert.deepEqual((await api(parentPath)).body.task.usage, before);
  const priorRecovery = (await api(parentPath)).body.task, beforeWriterArchive = store.exportProjectBackup(f.project.id);
  const priorRows = JSON.parse(beforeWriterArchive).rows;
  assert.equal(priorRecovery.status, 'paused');
  const missing = await api(parentPath + '/connection'); assert.equal(missing.status, 200);
  assert.equal(missing.body.missing, true); assert.equal(missing.body.connectionId, connection.id);
  assert.equal(missing.body.latest.source, 'custom-api'); assert.equal(missing.body.latest.modelId, profile.modelId);
  assert.equal(missing.body.latest.protocol, profile.protocol); assert.equal(missing.body.identity, 'partial');
  const restoredConnection = await api(parentPath + '/connection', { expected: missing.body.expectation,
    sourceConnectionId: other.id, sourceVersion: other.revision, acknowledgeUnverifiedIdentity: true });
  assert.equal(restoredConnection.status, 200, JSON.stringify(restoredConnection.body));
  assert.equal(restoredConnection.body.missing, false); assert.equal(restoredConnection.body.reason, 'present');
  assert.deepEqual(connections.get(connection.id).profile, { ...other.profile, id: connection.id });
  assert(connections.get(connection.id).revision > connection.revision); assert.deepEqual(connections.get(other.id), other);
  assert.deepEqual((await api(parentPath)).body.task, priorRecovery);
  assert.deepEqual(JSON.parse(store.exportProjectBackup(f.project.id)).rows, priorRows);
  assert.equal(app.bookCompletionRunner.isActive(f.completion.id), false); assert.equal(sent.length, 0);
  assert.equal((await api(parentPath + '/resume', {})).status, 200); await app.bookCompletionRunner.wait(f.completion.id);
  assert.equal((await api(parentPath)).body.task.reason, 'CONNECTION_REQUIRED'); assert.equal(sent.length, 0);
  detail = (await api(jobPath)).body;
  const binding = { sourceServerId: server.id, targetServerId: local.id, expectedVersionId: local.currentVersionId };
  const reconnect = input => api(jobPath + '/reconnect', { expectedFence: detail.recovery.expectedFence, connectionId: connection.id, mcpBindings: [binding], ...input });
  assert.equal((await reconnect({ connectionId: other.id })).body.error.code, 'BOOK_COMPLETION_CONNECTION_FIXED');
  assert.equal((await reconnect({ mcpBindings: [] })).status, 400);
  assert.equal((await reconnect({ mcpBindings: [{ ...binding, expectedVersionId: 'stale-version' }] })).body.error.code, 'EXTENSION_VERSION_CONFLICT');
  assert.equal(store.getJobRecovery(f.project.id, f.child.id).needsConfiguration, true); assert.equal(sent.length, 0);
  const configured = await reconnect({}); assert.equal(configured.status, 200, JSON.stringify(configured.body));
  assert.equal(configured.body.job.status, 'paused'); assert.equal(configured.body.recovery.needsConfiguration, false);
  assert.deepEqual(store.getJobExtensions(f.project.id, f.child.id), originalExtensions);
  assert.deepEqual(store.getModelBudget(f.project.id, f.child.id), f.budget);
  assert.deepEqual(store.getBookCompletion(f.project.id, f.completion.id).usage, before); assert.equal(sent.length, 0);
  assert.equal((await api(parentPath + '/resume', {})).status, 200); await app.bookCompletionRunner.wait(f.completion.id);
  let retryDetail = (await api(parentPath)).body;
  assert.equal(retryDetail.task.status, 'paused'); assert.equal(retryDetail.task.reason, 'book-repair-work-unavailable');
  assert.equal(retryDetail.verificationRetry.available, true); assert.equal(retryDetail.verificationRetry.attempt, 0);
  const candidateId = retryDetail.verificationRetry.candidateId, beforeRetry = JSON.parse(store.exportProjectBackup(f.project.id));
  const initialCalls = sent.length, initialWork = work.length;
  // Ordinary continue preserves the old unavailable decision and creates no paid retry.
  assert.equal((await api(parentPath + '/resume', {})).status, 200); await app.bookCompletionRunner.wait(f.completion.id);
  assert.equal(sent.length, initialCalls); assert.equal(work.length, initialWork);
  retryDetail = (await api(parentPath)).body;
  const expected = retryDetail.verificationRetry.expected;
  const missingRetry = await api(parentPath + '/retry-repair-verification', { ...expected, previousPassId: 'missing-pass' });
  assert.equal(missingRetry.status, 400, JSON.stringify(missingRetry.body));
  const invalidRetry = await api(parentPath + '/retry-repair-verification', { ...expected, currentCandidateId: null });
  assert.equal(invalidRetry.status, 400, JSON.stringify(invalidRetry.body));
  const staleRetry = await api(parentPath + '/retry-repair-verification', { ...expected, textHash: '0'.repeat(64) });
  assert.equal(staleRetry.status, 400, JSON.stringify(staleRetry.body));
  assert.equal(JSON.parse(store.exportProjectBackup(f.project.id)).rows.book_repair_work_passes.length, beforeRetry.rows.book_repair_work_passes.length);
  verificationUnavailable = false;
  const firstRetry = await api(parentPath + '/retry-repair-verification', expected);
  assert.equal(firstRetry.status, 200, JSON.stringify(firstRetry.body));
  const duplicateRetry = await api(parentPath + '/retry-repair-verification', expected);
  assert.equal(duplicateRetry.status, 200, JSON.stringify(duplicateRetry.body));
  await app.bookCompletionRunner.wait(f.completion.id);
  assert.deepEqual(failures, []);
  const completed = (await api(parentPath)).body.task;
  assert.equal(completed.status, 'completed', completed.reason); assert.equal(completed.current, true); assert.equal(completed.repairRounds, 1);
  assert.equal(store.getJob(f.project.id, f.child.id).revision.status, 'published'); assert.equal(store.listAccepted(f.project.id)[0].text, text);
  assert.equal(store.listAccepted(f.project.id)[0].candidateId, candidateId);
  assert.equal(completed.usage.totalRequests, before.totalRequests + sent.length);
  assert.deepEqual(completed.settings, f.completion.settings); assert.deepEqual(store.getJobExtensions(f.project.id, f.child.id), originalExtensions);
  assert(work.some(item => item.input.scope.stage === 'apply')); assert(work.some(item => item.input.scope.stage === 'verify'));
  const rows = JSON.parse(store.exportProjectBackup(f.project.id)).rows;
  const retried = work.filter(item => item.input.scope.version === 'book-repair-work-scope-v2');
  assert(retried.length > 0); assert(retried.every(item => item.input.scope.stage === 'verify'
    && item.input.scope.currentCandidateId === candidateId && item.input.scope.retry.attempt === 1
    && item.input.scope.retry.previousPassId === expected.previousPassId));
  assert.equal(rows.book_repair_work_passes.filter(row => row.attempt > 0).length, 1);
  assert.equal(rows.candidates.filter(row => row.job_id === f.child.id).length, beforeRetry.rows.candidates.filter(row => row.job_id === f.child.id).length);
  for (const table of ['book_repair_work_passes', 'book_repair_work_scopes', 'book_repair_work_results', 'book_repair_work_requests',
    'book_repair_work_received_outputs', 'book_repair_work_deliveries', 'billing_requests', 'billing_observations']) {
    const oldRows = beforeRetry.rows[table];
    for (const row of oldRows) assert(rows[table].some(current => JSON.stringify(current) === JSON.stringify(row)), `${table}: old paid history retained`);
  }
  assert.equal(rows.book_repair_work_requests.length, work.length);
  for (const item of work) {
    const request = rows.book_repair_work_requests.find(row => JSON.parse(row.binding).scopeId === item.input.scopeId); assert(request);
    assert.deepEqual(JSON.parse(request.binding).input, item.input);
    const delivery = JSON.parse(rows.book_repair_work_deliveries.find(row => row.request_id === request.id).payload);
    assert.equal(delivery.requestHash, hashText(item.serialized));
    const raw = JSON.parse(rows.book_repair_work_received_outputs.find(row => row.request_id === request.id).payload);
    assert.equal(raw.toolCalls[0].arguments, JSON.stringify(item.submission));
    assert.deepEqual(JSON.parse(rows.book_repair_work_results.find(row => row.request_id === request.id).payload), item.submission);
    assert.equal(store.getBillingRequest(request.id).snapshot.version, item.input.scope.version === 'book-repair-work-scope-v2' ? 'billing-request-v8' : 'billing-request-v7');
    assert.equal(store.getBillingRequest(request.id).status, 'succeeded');
  }
  assert.doesNotThrow(() => store.inspectProjectBackup(store.exportProjectBackup(f.project.id)));

  // The parent's ledger includes every real writer/review request, including
  // V7 repair work and V8 explicitly retried verification across all pages.
  const expectedIds = rows.billing_requests.map(row => row.request_id).sort(), callCount = sent.length;
  assert.equal(expectedIds.length, completed.usage.totalRequests);
  const selection = { projectId: f.project.id, bookCompletionTaskId: completed.id, limit: '7' };
  const billingPath = filters => `/billing?${new URLSearchParams(filters)}`;
  const paged = async () => {
    const ids = [], pages = []; let cursor;
    do {
      const page = await api(billingPath({ ...selection, ...(cursor ? { cursor } : {}) }));
      assert.equal(page.status, 200, JSON.stringify(page.body)); assert(page.body.rows.length <= 7);
      const { summary } = page.body;
      assert.equal(summary.totalRequests, completed.usage.totalRequests);
      assert.equal(summary.knownInputTokens, String(completed.usage.knownInputTokens));
      assert.equal(summary.knownOutputTokens, String(completed.usage.knownOutputTokens));
      assert.equal(summary.unknownRequests, completed.usage.totalRequests); assert.equal(summary.actualUSD, '0');
      assert.equal(summary.estimatedUSD, '0'); assert.equal(summary.subscriptionRequests, 0);
      if (pages.length) assert.deepEqual(summary, pages[0].summary);
      ids.push(...page.body.rows.map(row => row.id)); pages.push(page.body); cursor = page.body.nextCursor;
    } while (cursor);
    assert.equal(new Set(ids).size, ids.length); assert.deepEqual(ids.sort(), expectedIds);
    return pages;
  };
  const parentPages = await paged(); assert(parentPages.length > 1);
  for (const version of ['billing-request-v7', 'billing-request-v8']) {
    const id = expectedIds.find(id => store.getBillingRequest(id).snapshot.version === version); assert(id);
    const retained = await api(`/billing/requests/${id}`); assert.equal(retained.status, 200);
    assert.equal(retained.body.request.snapshot.version, version);
  }

  // New unrelated reservations are genuine cancelled records, with no model
  // output. Neither another parent in this novel nor another project belongs
  // to the completed parent's scope.
  const another = store.createBookCompletion(f.project.id, { requestId: 'separate-cost-scope', connectionId: connection.id,
    budget: f.budget, maxRepairRounds: 1, maxNoProgressRounds: 1 });
  const anotherReview = store.getBookReviewTask(f.project.id, another.step.childId);
  store.configureBookReviewExecution(f.project.id, anotherReview.id, { connectionId: connection.id, budget: f.budget,
    expectedFence: anotherReview.fence, restorationGeneration: anotherReview.restorationGeneration });
  const anotherLease = store.claimBookReviewTask(f.project.id, anotherReview.id), unit = store.listBookReviewUnits(f.project.id, anotherReview.id, { limit: 1 }).items[0];
  const read = store.retrieveBookReviewUnit(anotherLease, { callId: 'unrelated-parent-cost', unitId: unit.id });
  const currentMetadata = { ...metadata, billing: { ...metadata.billing, revision: connections.get(connection.id).revision } };
  const unrelated = store.beginBookReviewRequest(anotherLease, { readId: read.receipt.id, metadata: currentMetadata });
  const cancelled = { status: 'cancelled', errorCode: 'CANCELLED', usage: {
    status: 'known', inputTokens: 0, outputTokens: 0, cachedInputTokens: null, reasoningTokens: null } };
  store.settleBookReviewRequest(unrelated.ticket, cancelled); store.closeBookReviewRequest(unrelated.ticket);
  store.pauseBookCompletion(f.project.id, another.id);
  const foreign = store.createProject({ title: '另一项目的费用', genres: ['机制'], brief: '不应进入此成书任务费用。' });
  const foreignJob = store.createJob(foreign.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' });
  const foreignLease = store.claimJob(foreign.id, foreignJob.id), foreignRequest = store.beginModelRequest(foreignLease, currentMetadata);
  store.finishModelRequest(foreignLease, foreignRequest.id, cancelled); store.closeModelRequestAccounting(foreignLease, foreignRequest.id);
  store.pauseOwnedJob(foreignLease, 'fixture-cost-only');
  assert.deepEqual(await paged(), parentPages);
  const wrongProject = await api(billingPath({ ...selection, projectId: foreign.id }));
  assert.equal(wrongProject.status, 200); assert.equal(wrongProject.body.summary.totalRequests, 0);
  const wrongCursor = await api(billingPath({ ...selection, bookCompletionTaskId: another.id, cursor: parentPages[0].nextCursor }));
  assert.equal(wrongCursor.body.error.code, 'INVALID_BILLING_CURSOR');
  const duplicateFilter = await api(`${billingPath(selection)}&bookCompletionTaskId=${completed.id}`);
  assert.equal(duplicateFilter.status, 400);
  const billHistory = expectedIds.map(id => store.getBillingRequest(id));
  const output = process.env.NOVEL_COMPLETION_COST_OUTPUT;
  if (output) {
    writeFileSync(join(resolve(output), 'completed-with-other-parent.json'), store.exportProjectBackup(f.project.id), { flag: 'wx' });
    writeFileSync(join(resolve(output), 'other-project.json'), store.exportProjectBackup(foreign.id), { flag: 'wx' });
  }
  store.restoreProjectBackup(beforeWriterArchive, { mode: 'replace', expectedProjectFingerprint: store.getRestoration(f.project.id).fingerprint });
  assert.equal(JSON.parse(store.exportProjectBackup(f.project.id)).rows.book_repair_work_requests.length, 0,
    'The live repair work is genuinely absent after rollback; retained bills still belong to this parent');
  assert.equal(store.getBookCompletion(f.project.id, completed.id).usage.totalRequests, expectedIds.length);
  assert.deepEqual(await paged(), parentPages); assert.deepEqual(expectedIds.map(id => store.getBillingRequest(id)), billHistory);
  assert.equal(sent.length, callCount);
  if (output) {
    writeFileSync(join(resolve(output), 'rollback-with-retained-costs.json'), store.exportProjectBackup(f.project.id), { flag: 'wx' });
    writeFileSync(join(resolve(output), 'cost-evidence.json'), JSON.stringify({ projectId: f.project.id, taskId: completed.id,
      otherTaskId: another.id, otherProjectId: foreign.id, childId: f.child.id, expectedIds, pages: parentPages,
      finalRequests: completed.usage.totalRequests, modelCalls: sent.length, rollbackRetainsV7V8: true,
      note: 'One-chapter controlled review plus real local Pi HTTP writer/retry; no external model or account.' }, null, 2), { flag: 'wx' });
  }
  t.diagnostic(JSON.stringify({ originalControlledReviewRequests: before.totalRequests, continuedPiHttpRequests: sent.length,
    repairWorkRequests: work.length, finalRequests: completed.usage.totalRequests, restoredOriginalConnectionId: true,
    recoveryDidNotResumeOrChangeHistory: true, explicitVerificationRetry: true, publishedSameCandidate: true,
    parentBillingPages: parentPages.length, rollbackRetainsV7V8: true, unrelatedRequestsExcluded: 2,
    finalStatus: completed.status, externalModels: 0 }));
});
