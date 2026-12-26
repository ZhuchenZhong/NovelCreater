import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { syncBuiltinESMExports } from 'node:module';
import childProcess from 'node:child_process';
import os from 'node:os';
import { validateLocalCopilotInput } from '../dist/agent/local-copilot.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { LocalModelConnections, localAccountFactory, installedCodex } from '../dist/app/local-models.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
import { NovelStore } from '../dist/core/store.js';
import { JobRunner } from '../dist/app/job-runner.js';

// A process-local RPC double. No installed CLI, real home, account or network model.
function codexPeer(t) {
  const dir = mkdtempSync(join(os.tmpdir(), 'novel-local-peer-'));
  const binary = join(dir, process.platform === 'win32' ? 'codex.exe' : 'codex');
  writeFileSync(binary, 'inert fixture');
  mkdirSync(join(dir, '.codex'));
  writeFileSync(join(dir, '.codex/config.toml'), '[mcp_servers.fixture]\ncommand="must-not-start"\n');
  const previous = process.env.NOVEL_CODEX_EXE;
  process.env.NOVEL_CODEX_EXE = binary;
  const state = { userId: 'private-login', turns: 0, started: 0, stopped: 0, detached: 0, errors: [], mode: 'normal' };
  t.mock.method(os, 'homedir', () => dir);
  t.mock.method(childProcess, 'spawn', (file, args, { cwd, env }) => {
    assert.equal(file, binary);
    assert.ok(args.includes('mcp_servers.fixture.enabled=false'));
    assert.equal(env.OPENAI_API_KEY, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);
    state.started++;
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
    function send(packet) { child.stdout.write(JSON.stringify(packet) + '\n'); }
    const lines = createInterface({ input: child.stdin });
    lines.on('close', () => { child.stdout.end(); child.stderr.end(); state.stopped++; child.emit('close', 0); });
    lines.on('line', async line => {
      const { id, method, params } = JSON.parse(line);
      const reply = result => send({ id, result });
      try {
        switch (method) {
          case 'initialized': return;
          case 'initialize': return reply({});
          case 'account/read': return reply({ account: { type: 'chatgpt' }, userId: state.userId });
          case 'model/list': return reply({ data: [{ model: 'test-model', displayName: '本地协议夹具' }] });
          case 'mcpServerStatus/list': return reply({ data: [] });
          case 'thread/start':
            assert.equal(params.ephemeral, true); assert.deepEqual(params.environments, []);
            assert.equal(params.sandbox, 'read-only'); assert.equal(params.approvalPolicy, 'never');
            return reply({ thread: { id: 'thread', ephemeral: true }, model: params.model, modelProvider: 'openai',
              approvalPolicy: 'never', sandbox: { type: 'readOnly', networkAccess: false }, instructionSources: [], cwd });
          case 'thread/unsubscribe': state.detached++; return reply({});
          case 'turn/interrupt': return reply({});
          case 'turn/start': break;
          default: assert.fail(method);
        }
        state.turns++;
        const turnId = 'turn-' + state.turns;
        const event = (method, body) => send({ method, params: { threadId: params.threadId, turnId, ...body } });
        reply({ turn: { id: turnId } });
        if (state.mode === 'hold') { state.held(); return; }
        const { tools, messages } = JSON.parse(params.input[0].text);
        assert.equal(messages[0].role, 'user');
        assert.ok(tools.every(tool => tool.name !== 'read_context'));
        const raw = messages[0].content;
        const input = JSON.parse((typeof raw === 'string' ? raw : raw[0].text).split('\n').at(-1));
        const { context, operation, candidate, kind } = input;
        const fixture = new FixtureProvider(), signal = AbortSignal.timeout(5000);
        const name = operation === 'draft' ? 'submit_text' : 'submit_' + operation;
        assert.ok(params.outputSchema.properties.calls.items.properties.name.enum.includes(name));
        const contents = operation === 'draft' ? { text: '门牌上留着两个浅浅的钉孔。' }
          : operation === 'review' ? await fixture.review(context, candidate, kind, signal)
          : await fixture[operation](context, signal);
        const calls = [{ name: state.mode === 'invalid' ? 'shell' : name, argumentsJson: JSON.stringify(contents) }];
        event('item/completed', { item: { type: 'agentMessage', phase: 'final_answer', id: turnId, text: JSON.stringify({ calls }) } });
        if (state.mode !== 'unknown') event('thread/tokenUsage/updated', { tokenUsage: {
          total: { inputTokens: 100, outputTokens: 30, cachedInputTokens: 70, reasoningOutputTokens: 10 } } });
        event('turn/completed', { turn: { id: turnId, status: 'completed' } });
      } catch (error) { state.errors.push(error); send({ id, error: { code: -32602 } }); }
    });
    return child;
  });
  syncBuiltinESMExports();
  const cleanup = () => {
    t.mock.restoreAll(); syncBuiltinESMExports();
    if (previous === undefined) delete process.env.NOVEL_CODEX_EXE; else process.env.NOVEL_CODEX_EXE = previous;
    rmSync(dir, { force: true, recursive: true });
    assert.deepEqual(state.errors, []); assert.equal(state.stopped, state.started);
  };
  return { dir, state, cleanup };
}
const budget = { maxRequests: 16, maxTotalTokens: 5000, unknownUsagePolicy: 'stop' };
const book = { title: '门牌', brief: '离线协议夹具。', genres: ['日常'] };
const signal = () => AbortSignal.timeout(10_000);
function setup(t) {
  const { dir, state, cleanup } = codexPeer(t);
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:');
  const file = join(dir, 'local-models.sqlite');
  const local = new LocalModelConnections(file, localAccountFactory(store));
  const runner = new JobRunner(store, connections, false, undefined, undefined, undefined, local);
  t.after(async () => {
    try { await runner.close(); }
    finally { local.close(); connections.close(); store.close(); cleanup(); }
  });
  return { state, store, connections, file, local, runner };
}
async function bind(local) {
  const { catalogId } = await local.models('codex', signal());
  return local.add({ catalogId, modelId: 'test-model', subscriptionUsage: true });
}

test('restored opening checks the frozen image intake before rebinding a local connection', async t => {
  const { runner, local, state, store } = setup(t);
  const connectionId = (await bind(local)).id;
  const work = { input: { version: 'creation-input-v4', sources: [{ kind: 'image' }] }, intake: { workItems: [1], completed: [] } };
  t.mock.method(store, 'getJob', () => ({ kind: 'append' }));
  t.mock.method(store, 'getJobCreation', () => ({ mode: 'required', state: work }));
  t.mock.method(store, 'getMaterialUpdateTaskIdForChild', () => null);
  t.mock.method(store, 'getStructurePlanTaskIdForWriter', () => null);
  const configure = t.mock.method(store, 'configureRestoredJob', () => true);
  assert.throws(() => runner.reconnect('p', 'j', { connectionId }), { code: 'LOCAL_TEXT_ONLY' });
  assert.equal(configure.mock.callCount(), 0);
  work.intake.completed.push(1);
  assert.equal(runner.reconnect('p', 'j', { connectionId }), true);
  assert.equal(state.turns, 0);
});

test('local account endpoints require user action, session, catalog and explicit usage consent', async t => {
  const { store, connections, local, state, file } = setup(t);
  const app = await startWorkbench({ store, connections, localModels: local, port: 0 });
  try {
    const { token, capabilities } = await (await fetch(app.url + '/api/session')).json();
    assert.equal(capabilities.localModels, true);
    const call = async (path, body, status, authenticated = true) => {
      const res = await fetch(app.url + '/api/' + path, { headers: { ...(authenticated ? { 'x-novel-session': token } : {}),
        'Content-Type': 'application/json', Origin: app.url }, ...(body ? { method: 'POST', body: JSON.stringify(body) } : {}) });
      const data = await res.json();
      assert.equal(res.status, status, JSON.stringify(data));
      assert.doesNotMatch(JSON.stringify(data), /private-login|accountId|codex\.exe|secret/iu);
      return data;
    };
    await call('connections', null, 200);
    await call('local/models', { provider: 'codex' }, 403, false);
    await call('local/models', { provider: 'codex', executable: 'ignored' }, 400);
    await call('local/models', { provider: 'unsupported' }, 400);
    assert.equal(state.started, 0);
    const { catalogId, models } = await call('local/models', { provider: 'codex' }, 200);
    assert.equal(state.turns, 0); assert.equal(state.stopped, 1);
    const input = { catalogId, modelId: models[0].id, subscriptionUsage: true };
    await call('local/connections', { ...input, subscriptionUsage: false }, 400);
    await call('local/connections', { ...input, modelId: 'auto' }, 400);
    const { connection } = await call('local/connections', input, 200);
    await call('local/connections', input, 400);
    assert.deepEqual((await call('connections', null, 200)).connections, [connection]);
    const reopened = new LocalModelConnections(file, () => assert.fail('Listing must never start a client'));
    try { assert.deepEqual(reopened.list(), [connection]); } finally { reopened.close(); }
    assert.ok(local.delete(connection.id));
    assert.equal((await bind(local)).id, connection.id);
  } finally { await app.close(); }
});

test('Codex stdio → Pi → store goes from a frozen brief to a reviewed chapter, retaining budgets across re-login', async t => {
  const { store, local, runner, state } = setup(t), pid = store.createProject(book).id;
  const connection = await bind(local);
  const job = runner.start(pid, connection.id, 2, { ...budget, maxRequests: 2 });
  await runner.wait(job.id);
  assert.deepEqual(state.errors, []);
  assert.equal(store.getJob(pid, job.id).reason, 'model-request-limit');
  assert.equal(state.turns, 2);
  state.userId = 'different-login';
  runner.resume(pid, job.id, budget);
  await runner.wait(job.id);
  assert.equal(store.getJob(pid, job.id).reason, 'local-account-changed');
  assert.equal(state.turns, 2);
  state.userId = 'private-login';
  runner.resume(pid, job.id, budget, true);
  await runner.wait(job.id);
  const paused = store.getJob(pid, job.id), checkpoint = store.listAccepted(pid);
  assert.equal(paused.reason, 'chapter-checkpoint');
  assert.equal(paused.status, 'paused');
  assert.equal(paused.completedChapters, 1);
  assert.equal(checkpoint.length, 1);
  assert.equal(state.turns, 8);
  runner.resume(pid, job.id, budget);
  await runner.wait(job.id);
  assert.deepEqual(state.errors, []);
  const done = store.getJob(pid, job.id);
  assert.equal(done.status, 'completed', JSON.stringify({ reason: done.reason, turns: state.turns }));
  assert.equal(store.listAccepted(pid).length, 2);
  assert.deepEqual(store.listAccepted(pid)[0], checkpoint[0]);
  assert.equal(store.listAccepted(pid)[0].text, '门牌上留着两个浅浅的钉孔。');
  assert.equal(store.listReceivedModelSubmissions(pid).total, state.turns);
  assert.deepEqual(store.getModelUsage(pid, job.id), { totalRequests: state.turns, unknownRequests: 0, pendingRequests: 0,
    knownInputTokens: state.turns * 100, knownOutputTokens: state.turns * 30 });
  assert.ok(store.listModelRequests(pid, job.id).every(r => r.billing.source === 'chatgpt' &&
    r.billing.mode === 'subscription' && r.billing.displayName === '本机 Codex' && r.outcome.usage.cachedInputTokens === 70));
});

for (const mode of ['unknown', 'invalid', 'hold']) test('local turn settles once and stops on ' + mode, async t => {
  const { store, local, runner, state } = setup(t), pid = store.createProject(book).id;
  const connection = await bind(local);
  state.mode = mode;
  const held = new Promise(resolve => { state.held = resolve; });
  const job = runner.start(pid, connection.id, 1, budget);
  if (mode === 'hold') { await held; runner.pause(pid, job.id); }
  await runner.wait(job.id);
  assert.equal(state.turns, 1);
  const usage = store.getModelUsage(pid, job.id);
  assert.equal(usage.pendingRequests, 0); assert.equal(usage.totalRequests, 1);
  assert.equal(usage.unknownRequests, mode === 'invalid' ? 0 : 1);
  assert.equal(store.getJob(pid, job.id).status, mode === 'hold' ? 'paused' : 'blocked');
  if (mode === 'unknown') assert.equal(store.getJob(pid, job.id).reason, 'model-usage-unknown');
  else assert.equal(store.listReceivedModelSubmissions(pid).total, 0);
});

test('local clients reject arbitrary executable overrides and unexpected Copilot prompt, system or tools', () => {
  assert.throws(() => installedCodex({ NOVEL_CODEX_EXE: 'codex' }), { code: 'LOCAL_CODEX_MISSING' });
  assert.throws(() => installedCodex({ PATH: '.' }), { code: 'LOCAL_CODEX_MISSING' });
  const body = { input: [{ role: 'system', content: 'instructions' },
    { role: 'user', content: '<current_datetime>2026-11-12T06:23:01.654Z</current_datetime>\n\nsnapshot' }],
    tools: [{ type: 'function', name: 'submit_text' }] };
  const check = value => validateLocalCopilotInput(value, new Map([['submit_text', true]]), 'snapshot', 'instructions');
  check(body);
  for (const key of ['user', 'system']) {
    const copy = structuredClone(body); copy.input.find(m => m.role === key).content += 'unexpected';
    assert.throws(() => check(copy), { code: 'PROTOCOL_ERROR' });
  }
  assert.throws(() => check({ ...body, tools: [...body.tools, { type: 'function', name: 'shell' }] }), { code: 'PROTOCOL_ERROR' });
});
