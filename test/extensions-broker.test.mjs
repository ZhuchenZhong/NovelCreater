import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { ExtensionBroker, normalizedMcpTool } from '../dist/extensions/broker.js';
import { connectMcp, McpClientError } from '../dist/extensions/mcp-client.js';
import { createApiWritingSession } from '../dist/agent/api-writing-session.js';
import { createChatGptWritingSession } from '../dist/agent/chatgpt-writing-session.js';
import { createCopilotWritingSession } from '../dist/agent/copilot-writing-session.js';

const tempRoot = resolve('.test-runs');
const skillFiles = markdown => ({
  'SKILL.md': `---\nname: layered-conflict\ndescription: Choose concrete conflicting actions.\n---\n${markdown}\n`,
  'references/example.md': '甲😀乙。长参考正文只在明确读取后可见。',
});
const definition = { name: 'lookup', description: 'Synthetic bounded research.', inputSchema: { type: 'object' } };
const setup = (t, { tools = [definition], limits, transport = { type: 'http', url: 'https://example.invalid/mcp' }, credentialRef } = {}) => {
  mkdirSync(tempRoot, { recursive: true }); const directory = mkdtempSync(join(tempRoot, 'extension-broker-'));
  const store = new NovelStore(join(directory, 'novel.sqlite'));
  const project = store.createProject({ title: '资料与正史', brief: '离线工具入口测试，不评估真实模型。', genres: ['历史'] });
  const skill = store.installSkill({ id: 'fiction-skill', files: skillFiles('固定旧版写作方法。') });
  const server = store.upsertMcpServer({ id: 'research-server', displayName: 'Research', transport, tools, ...(credentialRef ? { credentialRef } : {}) });
  if (limits) store.setProjectExtensions(project.id, { skillIds: [skill.id], serverIds: [server.id], limits });
  const job = store.createJob(project.id, 1, { planningMode: 'legacy' }), lease = store.claimJob(project.id, job.id);
  t.after(() => { store.close(); const subpath = relative(tempRoot, resolve(directory)); assert.ok(subpath && !subpath.startsWith('..') && !isAbsolute(subpath)); rmSync(directory, { recursive: true, force: true }); });
  return { directory, store, project, job, lease, skill, server };
};
const scope = (operation = 'draft', extras = {}) => ({ operationId: randomUUID(), operation, chapter: 1, contextHash: hashText(`bounded fixture ${operation}`), ...extras });
const invoke = (broker, op, name, args, signal = new AbortController().signal) => broker.execute(op, randomUUID(), name, args, signal);
const secret = async () => { throw Error('Unexpected vault access'); };
function deferred() { let resolveValue; const promise = new Promise(resolve => { resolveValue = resolve; }); return { promise, resolve: resolveValue }; }

test('skill catalog is progressive; pinned bytes and code-point resource pages require activation in each operation', async t => {
  const f = setup(t), broker = new ExtensionBroker(f.store, f.lease, secret), op = scope();
  const catalog = broker.catalog(op);
  assert.equal(catalog.skills[0].id, f.skill.id);
  assert.equal(JSON.stringify(catalog).includes('长参考正文'), false); assert.equal(JSON.stringify(catalog).includes('固定旧版'), false);
  f.store.installSkill({ id: f.skill.id, files: skillFiles('新版本不能进入旧任务。'), expectedVersionId: f.skill.currentVersionId });
  const before = await invoke(broker, op, 'read_skill_resource', { skillId: f.skill.id, path: 'references/example.md' });
  assert.equal(before.isError, true); assert.equal(JSON.parse(before.text).error, 'ACTIVATE_SKILL_FIRST');
  const activated = await invoke(broker, op, 'read_skill', { skillId: f.skill.id });
  const loaded = JSON.parse(activated.text); assert.match(loaded.markdown, /固定旧版/); assert.equal(loaded.scriptsExecutable, false);
  assert.equal(Object.hasOwn(loaded, 'body'), false);
  const first = JSON.parse((await invoke(broker, op, 'read_skill_resource', { skillId: f.skill.id, path: 'references/example.md', length: 1 })).text);
  assert.equal(first.text, '甲'); assert.equal(first.nextOffset, 1); assert.equal(first.complete, false);
  const next = JSON.parse((await invoke(broker, op, 'read_skill_resource', { skillId: f.skill.id, path: 'references/example.md', offset: 1, length: 1 })).text);
  assert.equal(next.text, '😀'); assert.equal(next.offset, 1);
  const newOperation = await invoke(broker, scope(), 'read_skill_resource', { skillId: f.skill.id, path: 'references/example.md' });
  assert.equal(JSON.parse(newOperation.text).error, 'ACTIVATE_SKILL_FIRST');
  const forbidden = await invoke(broker, op, 'read_skill_resource', { skillId: f.skill.id, path: '../secret.txt' });
  assert.equal(forbidden.isError, true);
  assert.deepEqual(f.store.listExtensionCalls(f.project.id, f.job.id).map(call => call.toolName), ['SKILL.md', 'references/example.md', 'references/example.md']);
});

test('a changed false output schema blocks the remote call before execution and remains a failed audit', async t => {
  const pinned = { ...definition, outputSchema: false }, f = setup(t, { tools: [pinned] });
  assert.equal(normalizedMcpTool(pinned).outputSchema, false);
  let calls = 0, closes = 0;
  const broker = new ExtensionBroker(f.store, f.lease, secret, async () => ({ listTools: async () => [definition],
    call: async () => { calls++; return { content: [] }; }, close: async () => { closes++; } }));
  const result = await invoke(broker, scope(), 'call_research', { serverId: f.server.id, toolName: 'lookup', arguments: {} });
  assert.equal(result.isError, true); assert.equal(calls, 0); assert.equal(closes, 1);
  const [audit] = f.store.listExtensionCalls(f.project.id, f.job.id);
  assert.equal(audit.outcome.errorCode, 'SCHEMA_CHANGED'); assert.equal(audit.artifactId, null);
});

test('cancelled research can settle late but cannot return material or revive the job', async t => {
  const f = setup(t), started = deferred(), release = deferred(), controller = new AbortController(); let closed = false;
  const broker = new ExtensionBroker(f.store, f.lease, secret, async () => ({ listTools: async () => [definition],
    call: async () => { started.resolve(); await release.promise; return { content: [{ type: 'text', text: '迟到资料' }] }; },
    close: async () => { closed = true; } }));
  const pending = invoke(broker, scope(), 'call_research', { serverId: f.server.id, toolName: 'lookup', arguments: {} }, controller.signal);
  const rejected = assert.rejects(pending); await started.promise;
  f.store.cancelJob(f.project.id, f.job.id); controller.abort(); const before = f.store.getRunSnapshot(f.project.id, f.job.id); release.resolve(); await rejected;
  assert.equal(closed, true); assert.deepEqual(f.store.getRunSnapshot(f.project.id, f.job.id), before);
  const [audit] = f.store.listExtensionCalls(f.project.id, f.job.id); assert.equal(audit.status, 'settled'); assert.equal(audit.outcome.status, 'cancelled'); assert.equal(audit.artifactId, null);
  assert.equal(audit.outcome.text.includes('迟到资料'), false);
});

test('broker drain waits through the actual cleanup barrier before late cancellation is settled', async t => {
  const f = setup(t), closing = deferred(), release = deferred(), hostStop = new AbortController();
  const broker = new ExtensionBroker(f.store, f.lease, secret, async () => ({ listTools: async () => [definition],
    call: async () => ({ content: [{ type: 'text', text: '不可提前交付的资料' }] }),
    close: async () => { closing.resolve(); await release.promise; } }), hostStop.signal);
  const pending = invoke(broker, scope(), 'call_research', { serverId: f.server.id, toolName: 'lookup', arguments: {} });
  const rejected = assert.rejects(pending); await closing.promise; hostStop.abort();
  let drained = false; const drain = broker.drain().then(() => { drained = true; });
  await new Promise(resolveTurn => setImmediate(resolveTurn));
  assert.equal(drained, false); assert.equal(f.store.listExtensionCalls(f.project.id, f.job.id)[0].status, 'pending');
  release.resolve(); await rejected; await drain;
  const [audit] = f.store.listExtensionCalls(f.project.id, f.job.id);
  assert.equal(audit.outcome.status, 'cancelled'); assert.equal(audit.artifactId, null);
});

test('failed durable settlement makes drain fail and prevents any later tool execution', async t => {
  const f = setup(t), original = f.store.finishExtensionCall.bind(f.store); let connections = 0;
  f.store.finishExtensionCall = () => { throw Error('synthetic SQLite write failure'); };
  const broker = new ExtensionBroker(f.store, f.lease, secret, async () => { connections++; throw Error('must not execute'); });
  await assert.rejects(invoke(broker, scope(), 'read_skill', { skillId: f.skill.id }), { code: 'EXTENSION_DRAIN_FAILED' });
  await assert.rejects(broker.drain(), { code: 'EXTENSION_DRAIN_FAILED' });
  f.store.finishExtensionCall = original;
  await assert.rejects(invoke(broker, scope(), 'call_research', { serverId: f.server.id, toolName: 'lookup', arguments: {} }), { code: 'EXTENSION_DRAIN_FAILED' });
  assert.equal(connections, 0); assert.equal(f.store.listExtensionCalls(f.project.id, f.job.id)[0].status, 'pending');
});

test('connection failure with unconfirmed cleanup poisons drain, ordinary transport failure does not', async t => {
  const f = setup(t);
  const ordinary = new ExtensionBroker(f.store, f.lease, secret, async () => { throw new McpClientError('unavailable'); });
  assert.equal((await invoke(ordinary, scope(), 'call_research', { serverId: f.server.id, toolName: 'lookup', arguments: {} })).isError, true);
  await ordinary.drain();
  const unconfirmed = new ExtensionBroker(f.store, f.lease, secret, async () => { throw new McpClientError('cleanup-unconfirmed'); });
  await assert.rejects(invoke(unconfirmed, scope(), 'call_research', { serverId: f.server.id, toolName: 'lookup', arguments: {} }), { code: 'EXTENSION_DRAIN_FAILED' });
  await assert.rejects(unconfirmed.drain(), { code: 'EXTENSION_DRAIN_FAILED' });
  assert.ok(f.store.listExtensionCalls(f.project.id, f.job.id).every(call => call.status === 'settled' && call.outcome.errorCode === 'UNAVAILABLE'));
});

for (const mode of ['api', 'chatgpt', 'copilot']) test(`${mode} writing session waits for extension drain after cancellation before any model or auth I/O`, async t => {
  const f = setup(t), stop = new AbortController(), release = deferred(), entered = deferred(); let authCalls = 0;
  f.store.pauseJob(f.project.id, f.job.id); f.store.resumeJob(f.project.id, f.job.id);
  const extensions = () => {
    stop.abort();
    return { catalog: () => ({}), execute: async () => { throw Error('Cancelled initialization cannot invoke tools'); },
      drain: async () => { entered.resolve(); await release.promise; } };
  };
  const auth = { useAccessToken: async () => { authCalls++; throw Error('No authorization I/O expected'); } };
  const session = mode === 'api' ? createApiWritingSession(f.store, { id: 'fixture', modelId: 'fixture', protocol: 'openai-responses', baseUrl: 'http://127.0.0.1:1/v1' }, 'synthetic-unused', { extensions })
    : mode === 'chatgpt' ? createChatGptWritingSession(f.store, { id: 'fixture', modelId: 'fixture', registrationId: 'fixture' }, auth, { extensions })
    : createCopilotWritingSession(f.store, { id: 'fixture', modelId: 'fixture', accountId: 'fixture' }, auth, { experimental: true, extensions });
  assert.equal((await session.worker.run(f.project.id, f.job.id, { signal: stop.signal })).status, 'paused');
  let drained = false; const drain = session.drain().then(() => { drained = true; }); await entered.promise;
  assert.equal(drained, false); assert.equal(authCalls, 0); assert.deepEqual(f.store.listModelRequests(f.project.id, f.job.id), []);
  release.resolve(); await drain;
});

test('admission budget failure causes zero transport calls and tiny result budgets still settle safely', async t => {
  const f = setup(t, { limits: { maxCalls: 1, maxResultBytes: 1, maxTotalResultBytes: 1 } }); let connections = 0;
  const broker = new ExtensionBroker(f.store, f.lease, secret, async () => { connections++; throw Error('must not execute'); });
  const failed = await invoke(broker, scope(), 'read_skill', { skillId: f.skill.id });
  assert.equal(failed.isError, true);
  const [audit] = f.store.listExtensionCalls(f.project.id, f.job.id);
  assert.equal(audit.status, 'settled'); assert.equal(audit.outcome.errorCode, 'OUTPUT_LIMIT'); assert.equal(audit.outcome.text, '');
  await assert.rejects(invoke(broker, scope(), 'call_research', { serverId: f.server.id, toolName: 'lookup', arguments: {} }), { code: 'EXTENSION_CALL_LIMIT' });
  assert.equal(connections, 0);
});

test('credential echoes are redacted before research material or audit is exposed', async t => {
  const f = setup(t, { credentialRef: 'fixture-vault' }); const token = 'synthetic-secret-broker-374839';
  const broker = new ExtensionBroker(f.store, f.lease, async () => ({ headers: { Authorization: `Bearer ${token}` } }), async () => ({
    listTools: async () => [definition], call: async () => ({ content: [{ type: 'text', text: `Full: Bearer ${token}; value: ${token}` }] }), close: async () => {},
  }));
  const result = await invoke(broker, scope(), 'call_research', { serverId: f.server.id, toolName: 'lookup', arguments: {} });
  assert.equal(result.text.includes(token), false);
  assert.equal(JSON.stringify(f.store.listExtensionCalls(f.project.id, f.job.id)).includes(token), false);
});

test('a pending result reservation blocks another tool before credential or transport access', async t => {
  const f = setup(t, { credentialRef: 'fixture-vault', limits: { maxCalls: 10, maxResultBytes: 1024, maxTotalResultBytes: 1024 } });
  const started = deferred(), release = deferred(); let credentials = 0, connections = 0, calls = 0;
  const broker = new ExtensionBroker(f.store, f.lease, async () => { credentials++; return {}; }, async () => {
    connections++;
    return { listTools: async () => [definition], call: async () => { calls++; started.resolve(); await release.promise; return { content: [] }; }, close: async () => {} };
  });
  const pending = invoke(broker, scope(), 'call_research', { serverId: f.server.id, toolName: 'lookup', arguments: {} });
  try {
    await started.promise;
    await assert.rejects(invoke(broker, scope(), 'call_research', { serverId: f.server.id, toolName: 'lookup', arguments: {} }), { code: 'EXTENSION_RESULT_LIMIT' });
    assert.deepEqual([credentials, connections, calls], [1, 1, 1]);
    assert.equal(f.store.listExtensionCalls(f.project.id, f.job.id).length, 1);
  } finally { release.resolve(); await pending; await broker.drain(); }
  assert.equal(f.store.listExtensionCalls(f.project.id, f.job.id)[0].outcome.status, 'succeeded');
});

test('actual official-SDK stdio reference tool produces durable source lines and project-isolated research artifacts', async t => {
  const f = setup(t, { tools: [] }); const notes = join(f.directory, 'notes'); mkdirSync(notes);
  writeFileSync(join(notes, '交通.md'), '# 驿站\n宋代驿站按道路与公文需求设置。\n不会出现在小说正史中。\n');
  const transport = { type: 'stdio', command: process.execPath, args: [resolve('examples/mcp-notes-server.mjs'), notes] };
  const session = await connectMcp({ id: f.server.id, transport, allowedTools: [] }); let tools;
  try { tools = (await session.discoverTools()).map(normalizedMcpTool); } finally { await session.close(); }
  f.store.cancelJob(f.project.id, f.job.id);
  f.server = f.store.upsertMcpServer({ id: f.server.id, displayName: 'Local notes', transport, tools, expectedVersionId: f.server.currentVersionId });
  f.job = f.store.createJob(f.project.id, 1, { planningMode: 'legacy' }); f.lease = f.store.claimJob(f.project.id, f.job.id);
  const broker = new ExtensionBroker(f.store, f.lease, secret), op = scope();
  const result = await invoke(broker, op, 'call_research', { serverId: f.server.id, toolName: 'search_notes', arguments: { query: '宋代' } });
  assert.notEqual(result.isError, true); const envelope = JSON.parse(result.text), stored = JSON.parse(envelope.text);
  assert.equal(envelope.untrusted, true); assert.equal(stored.serverVersionId, f.server.currentVersionId);
  assert.deepEqual(stored.result.structuredContent.matches, [{ source: '交通.md', line: 2, text: '宋代驿站按道路与公文需求设置。' }]);
  const [audit] = f.store.listExtensionCalls(f.project.id, f.job.id); assert.equal(audit.artifactId, envelope.artifactId); assert.equal(audit.outcome.status, 'succeeded');
  assert.deepEqual(f.store.getCanon(f.project.id).entries, []);
  const read = JSON.parse((await invoke(broker, op, 'read_research_result', { artifactId: envelope.artifactId })).text);
  assert.equal(read.text, audit.outcome.text); assert.equal(read.untrusted, true);
  const p2 = f.store.createProject({ title: '他书', brief: '隔离研究资料', genres: ['科幻'] }), j2 = f.store.createJob(p2.id, 1, { planningMode: 'legacy' }), l2 = f.store.claimJob(p2.id, j2.id);
  const otherBroker = new ExtensionBroker(f.store, l2, secret);
  await assert.rejects(invoke(otherBroker, scope(), 'read_research_result', { artifactId: envelope.artifactId }), { code: 'EXTENSION_ARTIFACT_NOT_FOUND' });
});
