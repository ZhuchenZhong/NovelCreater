import { createLiteraryCanonAccess } from '../dist/agent/canon-tools.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { CopilotLiteraryProvider } from '../dist/agent/copilot-literary-provider.js';
import { CopilotCatalogHandler, CopilotHttpHandler, validateCopilotModelUrl } from '../dist/agent/copilot-request-handler.js';
import { discardCopilotStderr, retainCopilotProcess, stopCopilotRuntime } from '../dist/agent/copilot-runtime-compat.js';
import { hashPolicy, hashText } from '../dist/core/domain.js';
import { DEFAULT_POLICY } from '../dist/core/types.js';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { extensionCalls, extensionFixture, material } from './helpers/extensions-fixture.mjs';
import { creationSubmission, context as creationContext } from './helpers/creation-fixtures.mjs';
import { createCreationMaterial } from '../dist/creation/domain.js';

const secret = 'gho_synthetic_novel_copilot_canary', modelId = 'gpt-4.1';
const requestBody = url => JSON.stringify({ model: modelId, ...(url.endsWith('/responses') ? { input: [] } : { messages: [] }) });
const manuscript = '𠮷宁把铜钥匙收进袖中，推开了木门。';
const context = () => { const policy = structuredClone(DEFAULT_POLICY); return { project: { id: 'copilot-novel', title: '岸灯', brief: '离线夹具。', genres: ['悬疑'],
  canonRevision: 0, acceptedChapterCount: 0, policy, policyHash: hashPolicy(policy) }, canon: { revision: 0, entries: [] }, chapter: 1, previousChapters: [] }; };
const candidate = ctx => ({ id: 'copilot-candidate', projectId: ctx.project.id, jobId: 'copilot-job', chapter: 1, parentId: null,
  attempt: 0, text: manuscript, textHash: hashText(manuscript), baseCanonRevision: 0, policyHash: ctx.project.policyHash, createdAt: 1 });
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function auth() {
  const stop = new AbortController(); let calls = 0;
  return { get calls() { return calls; }, logout() { stop.abort(); }, async useAccessToken(_id, operation, caller) {
    calls++; const signal = caller ? AbortSignal.any([caller, stop.signal]) : stop.signal;
    signal.throwIfAborted(); const result = await operation(secret, signal); signal.throwIfAborted(); return result;
  } };
}
function completion(name, args, options = {}) {
  const tool_calls = (options.calls ?? [{ name, args }]).map((call, index) => ({ id: `call-${index}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.args) } }));
  return Response.json({ id: 'offline-response', object: 'chat.completion', created: 1, model: modelId,
    choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls }, finish_reason: options.finish ?? 'tool_calls' }],
    ...(options.usage === false ? {} : { usage: { prompt_tokens: 120, completion_tokens: 37, total_tokens: 157,
      prompt_tokens_details: { cached_tokens: 41 }, completion_tokens_details: { reasoning_tokens: 9 } } }) });
}
function fixture(script, extra = {}) {
  const authorization = extra.authorization ?? auth(), requests = [], outcomes = [], reservations = [];
  const provider = new CopilotLiteraryProvider({ modelId, accountId: 'copilot-synthetic-account', authorization, experimental: true,
    timeoutMs: 10_000, hooks: {
      async beforeRequest() { await extra.before?.(); const id = `request-${reservations.length + 1}`; reservations.push(id); return id; },
      async afterRequest(id, outcome) { outcomes.push({ id, outcome }); await extra.after?.(); },
    }, ...extra.options,
    testOnly: { provider: { type: 'openai', wireApi: extra.wireApi ?? 'completions', baseUrl: extra.baseUrl ?? 'http://127.0.0.1:9/v1', apiKey: 'synthetic-byok-model-fixture' },
      fetch: async (url, init) => { const request = { url: String(url), body: JSON.parse(init.body), headers: new Headers(init.headers), signal: init.signal, redirect: init.redirect }; requests.push(request); return script(request, requests.length - 1); } },
  });
  return { provider, requests, outcomes, reservations, authorization };
}
const noSignal = () => new AbortController().signal;

test('native Copilot designs all four stages with exact stage schema, prior materials and no canon tools', async () => {
  const materials = [];
  for (const stage of ['direction', 'foundation', 'architecture', 'review']) {
    const ctx = creationContext(stage, materials), submission = creationSubmission(ctx);
    const f = fixture((request, index) => {
      assert.deepEqual(request.body.tools.map(tool => tool.function.name).sort(), ['read_context', 'submit_design']);
      assert.equal(request.body.tools.find(tool => tool.function.name === 'submit_design').function.parameters.properties.stage.const, stage);
      assert.match(JSON.stringify(request.body.messages), /不是已发生事实/);
      if (index === 0) return completion('read_context', {});
      const toolMessage = request.body.messages.findLast(message => message.role === 'tool');
      const payload = JSON.parse(toolMessage.content);
      assert.equal(payload.operation, 'design'); assert.deepEqual(payload.context, ctx);
      return completion('submit_design', submission);
    });
    assert.deepEqual(await f.provider.design(ctx, noSignal()), submission); await f.provider.drain();
    assert.equal(f.requests.length, 2); assert.equal(f.outcomes.length, 2);
    if (stage !== 'review') materials.push(createCreationMaterial(submission, ctx));
  }
});

test('native Copilot repeat reads preserve the first snapshot without appending another copy', async () => {
  const ctx = context(); ctx.project.brief = '暮色里，远山渐隐。'.repeat(220);
  const f = fixture(({ body }, index) => {
    if (index < 2) return completion('read_context', {});
    const results = body.messages.filter(message => message.role === 'tool');
    assert.equal(results.length, 2);
    assert.ok(JSON.stringify(results[0]).includes(ctx.project.brief));
    assert.ok(!JSON.stringify(results[1]).includes(ctx.project.brief));
    assert.ok(JSON.stringify(results[1]).includes('本轮资料已提供'));
    return completion('submit_text', { text: manuscript });
  });
  assert.equal(await f.provider.draft(ctx, noSignal()), manuscript);
  await f.provider.drain();
  assert.equal(f.outcomes.length, 3);
});

test('native Copilot source review accepts only the exact distant canon span and carries source preservation instructions', async () => {
  const ctx = context(); ctx.chapter = 4; ctx.project.canonRevision = ctx.canon.revision = 3; ctx.project.acceptedChapterCount = 3;
  ctx.import = { sourceId: 'source-book', sourceOrder: 4, title: '第四章', allowRewrite: false };
  const span = { revisionId: 'accepted-first', start: 4, end: 8, quote: '铜印丢失' };
  ctx.canon.entries = [{ id: 'seal', layer: 'fact', subject: '铜印', value: '丢失', evidence: [span] }];
  const c = { ...candidate(ctx), chapter: 4, baseCanonRevision: 3 };
  const observation = evidence => ({ status: 'fail', summary: 'Source fixture: distant contradiction.', issues: [{ code: 'SEAL_CONTRADICTION', severity: 'critical', message: '已审前缀与当前稿件矛盾。', evidence: [evidence] }] });
  const f = fixture((request, index) => {
    assert.ok(JSON.stringify(request.body.messages).includes('只有宿主明确允许改写并调用返修时才修改正文'));
    if (index === 0) return completion('read_context', {});
    if (index === 1) return completion('submit_review', observation({ ...span, start: 5, end: 9 }));
    assert.ok(JSON.stringify(request.body.messages).includes('INVALID_EVIDENCE'));
    return completion('submit_review', observation(index === 2 ? { ...span, revisionId: 'foreign-novel' } : span));
  });
  assert.deepEqual(await f.provider.review(ctx, c, 'continuity', noSignal()), observation(span)); await f.provider.drain(); assert.equal(f.requests.length, 4);
});

test('native Copilot treats all four extension tools as nonterminal and replays their material', async () => {
  const extensions = extensionFixture();
  const f = fixture((request, index) => {
    assert.deepEqual(request.body.tools.map(tool => tool.function.name).sort(), ['read_context', 'submit_text', ...extensionCalls.map(item => item.name)].sort());
    if (index === 0) return completion('read_context', {});
    if (index === 1) assert.ok(JSON.stringify(request.body.messages).includes('EXTENSION_CATALOG_CANARY'));
    else assert.ok(JSON.stringify(request.body.messages).includes(material(extensionCalls[index - 2].name)));
    return index <= 4 ? completion(extensionCalls[index - 1].name, extensionCalls[index - 1].args) : completion('submit_text', { text: manuscript });
  }, { options: { extensions } });
  assert.equal(await f.provider.draft(context(), noSignal()), manuscript); await f.provider.drain();
  assert.equal(f.requests.length, 6); assert.equal(f.outcomes.length, 6);
  assert.deepEqual(extensions.executed.map(item => item.name), extensionCalls.map(item => item.name));
});

test('native Copilot rejects premature and same-request extension access then recovers', async () => {
  const extensions = extensionFixture();
  const f = fixture((request, index) => {
    if (index === 0) return completion('read_skill', extensionCalls[0].args);
    if (index <= 2) { assert.equal(extensions.executed.length, 0); assert.ok(JSON.stringify(request.body.messages).includes('read_context')); }
    if (index === 1) return completion('', {}, { calls: [{ name: 'read_context', args: {} }, extensionCalls[0]] });
    if (index === 2) return completion('read_skill', extensionCalls[0].args);
    assert.ok(JSON.stringify(request.body.messages).includes(material('read_skill')));
    return completion('submit_text', { text: manuscript });
  }, { options: { extensions } });
  assert.equal(await f.provider.draft(context(), noSignal()), manuscript); await f.provider.drain();
  assert.equal(f.requests.length, 4); assert.equal(extensions.executed.length, 1);
});

test('native Copilot caps accumulated extension input before admission without creating a rejected request', async () => {
  const extensions = extensionFixture(() => ({ text: '料'.repeat(60_000) }));
  const f = fixture((_request, index) => index === 0 ? completion('read_context', {}) : completion('call_research', extensionCalls[2].args), { options: { extensions, maxInputChars: 50_000 } });
  await assert.rejects(f.provider.draft(context(), noSignal()), error => error.code === 'BUDGET_EXCEEDED'); await f.provider.drain();
  // Final-body validation rejects turn three before beforeRequest and HTTP;
  // only the two completed model calls have durable accounting obligations.
  assert.equal(extensions.executed.length, 1); assert.equal(f.requests.length, 2); assert.equal(f.reservations.length, 2);
  assert.equal(f.outcomes.length, 2); assert.deepEqual(f.outcomes.map(item => item.id), f.reservations);
  assert.ok(f.outcomes.every(item => item.outcome.status === 'succeeded' && item.outcome.usage.status === 'known'));
});

test('native Copilot cancellation blocks ignored late extension replies and submission', async () => {
  const entered = deferred(), release = deferred(), stop = new AbortController();
  let toolSignal;
  const extensions = extensionFixture(async (_name, active) => { toolSignal = active; entered.resolve(); await release.promise; return { text: 'LATE_EXTENSION_MUST_NOT_REACH_MODEL' }; });
  const f = fixture((_request, index) => index === 0 ? completion('read_context', {}) : completion('call_research', extensionCalls[2].args), { options: { extensions } });
  const running = f.provider.draft(context(), stop.signal);
  const rejected = assert.rejects(running, error => error.code === 'CANCELLED');
  await entered.promise; stop.abort(); release.resolve(); await rejected; await f.provider.drain();
  assert.equal(toolSignal.aborted, true); assert.equal(f.requests.length, 2);
});

test('native Copilot fatal host extension error forbids a later submission turn', async () => {
  const extensions = extensionFixture(() => { throw new Error('PRIVATE_HOST_DIAGNOSTIC_CANARY'); });
  const f = fixture((_request, index) => index === 0 ? completion('read_context', {}) : index === 1 ? completion('call_research', extensionCalls[2].args) : completion('submit_text', { text: 'MUST_NOT_ACCEPT' }), { options: { extensions } });
  await assert.rejects(f.provider.draft(context(), noSignal()), error => error.code === 'PROVIDER_ERROR' && !error.message.includes('PRIVATE_HOST')); await f.provider.drain();
  assert.equal(extensions.executed.length, 1); assert.equal(f.requests.length, 2);
});

test('native Copilot ordinary extension failure can be read without ending the operation', async () => {
  const extensions = extensionFixture(() => ({ text: 'RESEARCH_UNAVAILABLE_CANARY', isError: true }));
  const f = fixture((request, index) => {
    if (index === 0) return completion('read_context', {});
    if (index === 1) return completion('call_research', extensionCalls[2].args);
    assert.ok(JSON.stringify(request.body.messages).includes('RESEARCH_UNAVAILABLE_CANARY'));
    return completion('submit_text', { text: manuscript });
  }, { options: { extensions } });
  assert.equal(await f.provider.draft(context(), noSignal()), manuscript); await f.provider.drain(); assert.equal(f.requests.length, 3);
});

test('native Copilot replays large Chinese context, research pages and skill manifests without file spill', async () => {
  const varied = length => Array.from({ length }, (_, index) => String.fromCodePoint(0x4e00 + index % 15000)).join('');
  const cases = [
    { name: 'read_context', text: varied(12_000) },
    { name: 'call_research', text: JSON.stringify({ artifactId: 'research-one', text: varied(12_000), offset: 0, nextOffset: null, complete: true, untrusted: true }) },
    { name: 'read_skill', text: JSON.stringify({ markdown: varied(10_900), resources: ['references/scene.md'], scriptsExecutable: false }) },
    { name: 'read_skill', text: JSON.stringify({ markdown: '\n'.repeat(16_000) + 'A'.repeat(16_000), resources: ['references/scene.md'], scriptsExecutable: false }) },
  ];
  for (const sample of cases) {
    const ctx = context(); if (sample.name === 'read_context') ctx.project.brief = sample.text;
    const extensions = extensionFixture(() => ({ text: sample.text }));
    const f = fixture((request, index) => {
      if (index === 0) return completion('read_context', {});
      if (index === 1 && sample.name !== 'read_context') return completion(sample.name, extensionCalls.find(item => item.name === sample.name).args);
      const last = request.body.messages.filter(item => item.role === 'tool').at(-1).content;
      if (sample.name === 'read_context') assert.equal(JSON.parse(last).context.project.brief, sample.text);
      else assert.equal(last, sample.text);
      assert.equal(last.includes('copilot-tool-output-'), false);
      return completion('submit_text', { text: manuscript });
    }, { options: { extensions } });
    assert.equal(await f.provider.draft(ctx, noSignal()), manuscript); await f.provider.drain();
    assert.equal(f.requests.length, sample.name === 'read_context' ? 2 : 3);
  }
});

test('Copilot requires explicit experimental opt-in and never accepts a configurable production endpoint', () => {
  assert.throws(() => new CopilotLiteraryProvider({}), error => error.code === 'EXPERIMENTAL_REQUIRED');
  for (const url of ['https://api.individual.githubcopilot.com/responses', 'https://api.business.githubcopilot.com/chat/completions', 'https://api.enterprise.githubcopilot.com/v1/responses']) assert.equal(validateCopilotModelUrl(url).href, url);
  for (const url of ['https://evil.invalid/responses', 'https://api.individual.githubcopilot.com.attacker.invalid/responses', 'http://api.individual.githubcopilot.com/responses',
    'https://token@api.individual.githubcopilot.com/responses', 'https://api.individual.githubcopilot.com/responses?', 'https://api.individual.githubcopilot.com/anything']) assert.throws(() => validateCopilotModelUrl(url));
});

test('real native Copilot runtime performs read then terminal submit for draft, review and revision', async () => {
  const f = fixture((request, index) => {
    assert.deepEqual(request.body.tools.map(tool => tool.function.name).sort(), index >= 2 && index < 4 ? ['read_context', 'submit_review'] : ['read_context', 'submit_text']);
    assert.equal(request.redirect, 'manual');
    if (index % 2 === 0) return completion('read_context', {});
    const read = request.body.messages.find(message => message.role === 'tool');
    assert.ok(JSON.stringify(read).includes('copilot-novel'));
    return completion(index === 3 ? 'submit_review' : 'submit_text', index === 3 ? { status: 'fail', issues: [], summary: '离线审稿观察，不评价文学质量。' } : { text: manuscript });
  });
  const ctx = context(), c = candidate(ctx);
  assert.equal(await f.provider.draft(ctx, noSignal()), manuscript);
  assert.equal((await f.provider.review(ctx, c, 'continuity', noSignal())).status, 'fail');
  assert.equal(await f.provider.revise(ctx, c, [], noSignal()), manuscript);
  await f.provider.drain(); assert.equal(f.requests.length, 6); assert.equal(f.reservations.length, 6); assert.equal(f.authorization.calls, 9);
  assert.deepEqual(f.outcomes.map(item => item.outcome), Array.from({ length: 6 }, () => ({ status: 'succeeded', errorCode: null, usage: {
    status: 'known', inputTokens: 120, outputTokens: 37, cachedInputTokens: 41, reasoningTokens: 9 } })));
});

for (const [name, malformed] of [['unknown tool', { name: 'bash', args: { command: 'ignored' } }],
  ['cross-project input', { name: 'read_context', args: { projectId: 'foreign-project' } }],
  ['primitive coercion', { name: 'submit_text', args: { text: 100 } }],
  ['invalid Unicode', { name: 'submit_text', args: { text: '\ud800' } }]]) {
  test(`real runtime never receives ${name} from a model response`, async () => {
    const f = fixture(() => completion(malformed.name, malformed.args));
    await assert.rejects(f.provider.draft(context(), noSignal()), error => error.code === 'PROTOCOL_ERROR'); await f.provider.drain();
    assert.equal(f.requests.length, 1); assert.equal(f.outcomes[0].outcome.errorCode, 'PROTOCOL_ERROR');
  });
}

test('duplicate submissions in one batch fail closed after a valid context read', async () => {
  const f = fixture((_request, index) => index ? completion('', {}, { calls: [{ name: 'submit_text', args: { text: manuscript } }, { name: 'submit_text', args: { text: manuscript } }] }) : completion('read_context', {}));
  await assert.rejects(f.provider.draft(context(), noSignal()), error => error.code === 'PROTOCOL_ERROR'); await f.provider.drain();
  assert.equal(f.requests.length, 2);
});

test('a submit before read is rejected and the real runtime can correct it within the bounded operation', async () => {
  const f = fixture((_request, index) => index === 1 ? completion('read_context', {}) : completion('submit_text', { text: index === 0 ? 'must not accept' : manuscript }));
  assert.equal(await f.provider.draft(context(), noSignal()), manuscript); await f.provider.drain(); assert.equal(f.requests.length, 3);
});

test('state review source and delta targets are validated before accepting the observation', async () => {
  const f = fixture((_request, index) => index === 0 ? completion('read_context', {}) : completion('submit_review', { status: 'pass', issues: [], summary: '离线观察',
    proposedDelta: index === 1 ? { upsert: [], remove: [{ id: 'unknown', reason: 'fixture', evidence: [{ revisionId: 'copilot-candidate', start: 0, end: [...manuscript].length, quote: manuscript }] }] } : { upsert: [], remove: [] } }));
  const ctx = context(); const result = await f.provider.review(ctx, candidate(ctx), 'state', noSignal()); await f.provider.drain();
  assert.deepEqual(result.proposedDelta, { upsert: [], remove: [] }); assert.equal(f.requests.length, 3);
});

test('request cap blocks internal next request before forwarding or reserving it', async () => {
  const f = fixture(() => completion('read_context', {}), { options: { maxModelRequests: 1 } });
  await assert.rejects(f.provider.draft(context(), noSignal()), error => error.code === 'BUDGET_EXCEEDED'); await f.provider.drain();
  assert.equal(f.requests.length, 1); assert.equal(f.reservations.length, 1); assert.equal(f.outcomes.length, 1);
});

test('before rejection makes zero HTTP requests and no unmatched settlement', async () => {
  const f = fixture(() => { throw Error('must not fetch'); }, { before: () => { throw Object.assign(Error(secret), { code: 'MODEL_REQUEST_LIMIT' }); } });
  await assert.rejects(f.provider.draft(context(), noSignal()), error => error.code === 'BUDGET_EXCEEDED' && !error.message.includes(secret)); await f.provider.drain();
  assert.equal(f.requests.length, 0); assert.equal(f.outcomes.length, 0);
});

test('account logout cancels an ignored fetch, settles unknown usage and waits for native exit', async () => {
  const arrived = deferred(), late = deferred();
  const f = fixture(async () => { arrived.resolve(); return late.promise; });
  const drafting = f.provider.draft(context(), noSignal()); const rejected = assert.rejects(drafting, error => error.code === 'CANCELLED');
  await arrived.promise; f.authorization.logout(); await rejected; await f.provider.drain();
  late.resolve(completion('submit_text', { text: 'late' }));
  assert.deepEqual(f.outcomes.map(item => item.outcome), [{ status: 'cancelled', errorCode: 'CANCELLED', usage: { status: 'unknown' } }]);
});

test('unknown usage stays unknown and truncated output is never accepted', async () => {
  const f = fixture((_request, index) => completion(index ? 'submit_text' : 'read_context', index ? { text: manuscript } : {}, { usage: false }));
  assert.equal(await f.provider.draft(context(), noSignal()), manuscript); assert.ok(f.outcomes.every(item => item.outcome.usage.status === 'unknown'));
  const bad = fixture(() => completion('submit_text', { text: manuscript }, { finish: 'length' }));
  await assert.rejects(bad.provider.draft(context(), noSignal()), error => error.code === 'PROTOCOL_ERROR'); await bad.provider.drain();
  assert.equal(bad.requests.length, 1);
});

test('settlement failure suppresses tool execution and permanently stops this provider', async () => {
  const f = fixture(() => completion('read_context', {}), { after: () => { throw Error(secret); } });
  await assert.rejects(f.provider.draft(context(), noSignal()), error => error.code === 'PROVIDER_ERROR' && !error.message.includes(secret));
  await assert.rejects(f.provider.drain(), error => error.code === 'PROVIDER_ERROR');
  await assert.rejects(f.provider.draft(context(), noSignal()), error => error.code === 'PROVIDER_ERROR');
  assert.equal(f.requests.length, 1); assert.equal(f.outcomes.length, 1);
});

test('real native runtime routes its model HTTP through the handler and local HTTP fixture', async t => {
  const server = createServer(async (request, response) => {
    const chunks = []; for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks));
    const read = body.messages.some(message => message.role === 'tool');
    const result = completion(read ? 'submit_text' : 'read_context', read ? { text: manuscript } : {});
    response.writeHead(200, { 'content-type': 'application/json' }); response.end(await result.text());
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const f = fixture((request) => fetch(request.url, { method: 'POST', headers: request.headers, body: JSON.stringify(request.body), signal: request.signal, redirect: 'manual' }), { baseUrl: `http://127.0.0.1:${server.address().port}/v1` });
  assert.equal(await f.provider.draft(context(), noSignal()), manuscript); await f.provider.drain(); assert.equal(f.requests.length, 2);
});

test('real native Responses runtime uses the same bounded domain tools and raw usage ledger', async () => {
  const f = fixture((request, index) => {
    assert.ok(request.url.endsWith('/responses'));
    return Response.json({ id: `response-${index}`, object: 'response', created_at: 1, status: 'completed', model: modelId,
      output: [{ type: 'function_call', id: `fc_${index}`, call_id: `call_${index}`, name: index ? 'submit_text' : 'read_context',
        arguments: JSON.stringify(index ? { text: manuscript } : {}), status: 'completed' }],
      usage: { input_tokens: 120, output_tokens: 37, input_tokens_details: { cached_tokens: 41 }, output_tokens_details: { reasoning_tokens: 9 } } });
  }, { wireApi: 'responses' });
  assert.equal(await f.provider.draft(context(), noSignal()), manuscript); await f.provider.drain();
  assert.equal(f.requests.length, 2); assert.equal(f.outcomes[1].outcome.usage.inputTokens, 120);
});

test('a delayed stdio close after process exit cannot be mistaken for complete cleanup', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'pipe', windowsHide: true, env: {} });
  const client = { cliProcess: child, stop: () => new Promise(() => {}), forceStop: async () => {} };
  retainCopilotProcess(client);
  // Simulate the real Node ordering: exit metadata may precede close while inherited pipes drain.
  const originalEmit = child.emit.bind(child), lateClose = deferred(); let exited = false;
  child.emit = (name, ...args) => {
    if (name === 'exit') exited = true;
    if (name === 'close') { lateClose.resolve(() => originalEmit(name, ...args)); return true; }
    return originalEmit(name, ...args);
  };
  child.kill('SIGKILL'); const release = await lateClose.promise; assert.equal(exited, true);
  let complete = false;
  const stopping = stopCopilotRuntime(client, child, 200).then(() => { complete = true; });
  await new Promise(resolve => setTimeout(resolve, 25)); assert.equal(complete, false);
  release(); await stopping; assert.equal(complete, true);
});

test('parallel model callbacks are denied before another reservation and keep the first request number', async () => {
  const stop = new AbortController(), arrived = deferred(), response = deferred(); let reservations = 0; const numbers = [];
  const handler = new CopilotHttpHandler({ hooks: { beforeRequest: async () => `r-${++reservations}`, afterRequest: async () => {} },
    signal: stop.signal, sessionId: 's', modelId, maxRequests: 5, timeoutMs: 1000, beforeForward: async () => {},
    inspectReply(_reply, number) { numbers.push(number); }, fail() {}, fetch: async () => { arrived.resolve(); return response.promise; } });
  const url = 'https://api.individual.githubcopilot.com/chat/completions';
  const ctx = { requestId: 'r', sessionId: 's', transport: 'http', url, headers: {}, signal: stop.signal };
  const request = () => new Request(url, { method: 'POST', body: requestBody(url) });
  const first = handler.sendRequest(request(), ctx); await arrived.promise;
  await assert.rejects(handler.sendRequest(request(), { ...ctx, requestId: 'r2' }), error => error.code === 'PROTOCOL_ERROR');
  response.resolve(completion('read_context', {})); await first; await handler.drain();
  assert.equal(reservations, 1); assert.deepEqual(numbers, [1]);
});

test('state and continuity review can cite exact distant evidence from the bound narrative package', async () => {
  const ctx = context(); ctx.narrative = { contextId: 'bounded-context', planRevision: 1, text: '远章证据', evidence: [{ revisionId: 'distant-accepted', start: 10, end: 13, quote: '旧车票' }] };
  const f = fixture((_request, index) => index ? completion('submit_review', { status: 'fail', issues: [{ code: 'DISTANT_CLUE', severity: 'critical', message: '存在需要复核的旧章线索。', evidence: ctx.narrative.evidence }], summary: '离线报告。' }) : completion('read_context', {}));
  const result = await f.provider.review(ctx, candidate(ctx), 'continuity', noSignal()); await f.provider.drain();
  assert.equal(result.issues[0].evidence[0].revisionId, 'distant-accepted'); assert.equal(f.requests.length, 2);
});

test('fixed SDK internal compatibility mismatch fails closed', () => {
  for (const client of [{}, { cliProcess: {} }, { cliProcess: { pid: 1 } }]) assert.throws(() => retainCopilotProcess(client), error => error.code === 'RUNTIME_INCOMPATIBLE');
});

test('compat cleanup discards stderr and waits for close after forced kill, not merely a stop call', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'pipe', windowsHide: true, env: {} });
  let leaked = false, closed = false;
  child.stderr.on('data', () => { leaked = true; }); discardCopilotStderr(child);
  child.once('close', () => { closed = true; });
  const client = { cliProcess: child, stop: () => new Promise(() => {}), forceStop: async () => {} };
  assert.equal(retainCopilotProcess(client), child);
  await stopCopilotRuntime(client, child, 10); assert.equal(closed, true); assert.equal(leaked, false);
});

test('SDK catalog reads only the exact official GET and cannot start or account inference', async () => {
  const stop = new AbortController(), reads = [];
  const url = 'https://api.individual.githubcopilot.com/models';
  const ctx = { url, transport: 'http', signal: stop.signal };
  const read = async (target, options) => {
    assert.equal(options.redirect, 'manual'); assert.equal(options.method, 'GET');
    assert.equal(options.headers.has('cookie'), false);
    reads.push(target); return Response.json({ data: [] });
  };
  const catalog = new CopilotCatalogHandler(stop.signal, read);
  assert.deepEqual(await (await catalog.sendRequest(new Request(url, { headers: { cookie: 'unused' } }), ctx)).json(), { data: [] });
  for (const other of [url + '?x=1', url + '#fragment', url.replace('https:', 'http:'), url.replace('individual.', 'other.'),
    url.replace('/models', '/responses'), url + '/foo']) {
    await assert.rejects(catalog.sendRequest(new Request(other), { ...ctx, url: other }), { code: 'PROTOCOL_ERROR' });
  }
  await assert.rejects(catalog.sendRequest(new Request(url, { method: 'POST' }), ctx), { code: 'PROTOCOL_ERROR' });
  await assert.rejects(catalog.sendRequest(new Request(url), { ...ctx, url: url + '?other' }), { code: 'PROTOCOL_ERROR' });
  await assert.rejects(catalog.openWebSocket(ctx), { code: 'PROTOCOL_ERROR' });
  const redirect = new CopilotCatalogHandler(stop.signal, async () => new Response(null, { status: 302 }));
  await assert.rejects(redirect.sendRequest(new Request(url), ctx), { code: 'PROTOCOL_ERROR' });
  const writing = new CopilotHttpHandler({ signal: stop.signal, sessionId: 's', fetch: read,
    hooks: { beforeRequest: assert.fail, afterRequest: assert.fail }, fail: assert.fail });
  assert.equal((await writing.sendRequest(new Request(url), ctx)).status, 200);
  assert.equal(writing.requestCount, 0); assert.deepEqual(reads, [url, url]);
  stop.abort(); await assert.rejects(catalog.sendRequest(new Request(url), ctx), { name: 'AbortError' });
  assert.equal(reads.length, 2);
});

test('direct handler refuses WebSockets, redirects, foreign session, unknown host and settles only reserved attempts', async () => {
  const stop = new AbortController(); const outcomes = []; let calls = 0;
  const make = (fetcher = async () => { calls++; return new Response(null, { status: 302, headers: { location: 'https://evil.invalid' } }); }) => new CopilotHttpHandler({
    hooks: { beforeRequest: async () => 'r', afterRequest: async (_id, outcome) => { outcomes.push(outcome); } }, signal: stop.signal,
    sessionId: 's', modelId, maxRequests: 2, timeoutMs: 1000, beforeForward: async () => {}, inspectReply() {}, fail() {}, fetch: fetcher,
  });
  const ctx = { requestId: 'runtime-r', sessionId: 's', transport: 'http', url: 'https://api.individual.githubcopilot.com/chat/completions', headers: {}, signal: stop.signal };
  const request = url => new Request(url ?? ctx.url, { method: 'POST', body: requestBody(url ?? ctx.url) });
  await assert.rejects(make().sendRequest(request(), ctx), error => error.code === 'PROTOCOL_ERROR'); assert.equal(calls, 1); assert.equal(outcomes.length, 1);
  await assert.rejects(make().sendRequest(request('https://evil.invalid/responses'), ctx));
  await assert.rejects(make().sendRequest(request(), { ...ctx, sessionId: 'other' }));
  await assert.rejects(make().openWebSocket({ ...ctx, transport: 'websocket' }));
  assert.equal(calls, 1); assert.equal(outcomes.length, 1);
});

test('native handler records zero usage when cancelled after reservation but before fetch', async () => {
  const stop = new AbortController(), outcomes = [], closed = []; let reservations = 0, calls = 0;
  const handler = new CopilotHttpHandler({
    hooks: { beforeRequest: async () => `reserved-${++reservations}`,
      afterRequest: async (id, outcome) => { outcomes.push({ id, outcome }); },
      closeRequestAccounting: async id => { closed.push(id); } },
    signal: stop.signal, sessionId: 's', modelId, maxRequests: 1, timeoutMs: 1000,
    beforeForward: async () => { assert.equal(reservations, 1); stop.abort(); },
    inspectReply() { assert.fail('An unforwarded request cannot produce a reply.'); }, fail() {},
    fetch: async () => { calls++; throw new Error('must not fetch'); },
  });
  const url = 'https://api.individual.githubcopilot.com/chat/completions';
  await assert.rejects(handler.sendRequest(new Request(url, { method: 'POST', body: requestBody(url) }),
    { requestId: 'runtime-r', sessionId: 's', transport: 'http', url, headers: {}, signal: stop.signal }), error => error.code === 'CANCELLED');
  await handler.drain();
  assert.equal(reservations, 1); assert.equal(calls, 0); assert.deepEqual(closed, ['reserved-1']);
  assert.deepEqual(outcomes, [{ id: 'reserved-1', outcome: { status: 'cancelled', errorCode: 'CANCELLED',
    usage: { status: 'known', inputTokens: 0, outputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0 } } }]);
});

test('native handler retains unknown usage after fetch rejects without a response', async () => {
  const stop = new AbortController(), outcomes = [], closed = []; let reservations = 0, calls = 0;
  const handler = new CopilotHttpHandler({
    hooks: { beforeRequest: async () => `reserved-${++reservations}`,
      afterRequest: async (id, outcome) => { outcomes.push({ id, outcome }); },
      closeRequestAccounting: async id => { closed.push(id); } },
    signal: stop.signal, sessionId: 's', modelId, maxRequests: 1, timeoutMs: 1000,
    beforeForward: async () => {}, inspectReply() { assert.fail('A rejected fetch cannot produce a reply.'); }, fail() {},
    fetch: async () => { calls++; throw new Error('network response unavailable'); },
  });
  const url = 'https://api.individual.githubcopilot.com/chat/completions';
  await assert.rejects(handler.sendRequest(new Request(url, { method: 'POST', body: requestBody(url) }),
    { requestId: 'runtime-r', sessionId: 's', transport: 'http', url, headers: {}, signal: stop.signal }), error => error.code === 'NETWORK');
  await handler.drain();
  assert.equal(reservations, 1); assert.equal(calls, 1); assert.deepEqual(closed, ['reserved-1']);
  assert.deepEqual(outcomes, [{ id: 'reserved-1', outcome: { status: 'failed', errorCode: 'NETWORK', usage: { status: 'unknown' } } }]);
});

test('real Copilot literary provider completes the host draft/check/commit transaction with per-request ledger', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '原生Copilot夹具', brief: '无真实账号的领域闭环。', genres: ['悬疑'] });
  const job = store.createJob(project.id, 1, { planningMode: 'legacy' });
  let provider; let calls = 0;
  const worker = new ChapterWorker(store, lease => {
    provider = new CopilotLiteraryProvider({ modelId, accountId: 'fixture', authorization: auth(), experimental: true, timeoutMs: 10_000, memory: createLiteraryCanonAccess(store, lease),
      hooks: { beforeRequest: async () => store.beginModelRequest(lease, { connectionId: 'copilot-native-fixture', modelId, protocol: 'openai-completions' }).id,
        afterRequest: async (id, outcome) => { store.finishModelRequest(lease, id, outcome); } },
      testOnly: { provider: { type: 'openai', wireApi: 'completions', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic' }, fetch: async (_url, init) => {
        const request = JSON.parse(init.body); calls++;
        if (calls % 2 === 1) return completion('read_context', {});
        const result = request.messages.find(message => message.role === 'tool');
        const payload = JSON.parse(typeof result.content === 'string' ? result.content : result.content.map(item => item.text).join(''));
        assert.equal(payload.context.project.id, project.id);
        if (payload.operation === 'draft') return completion('submit_text', { text: manuscript });
        return completion('submit_review', { status: 'pass', issues: [], summary: '离线合约验证。', ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) });
      } } }); return provider;
  });
  const result = await worker.run(project.id, job.id); await provider.drain();
  assert.equal(result.status, 'completed'); assert.equal(calls, 6);
  assert.equal(store.listAccepted(project.id)[0].text, manuscript);
  assert.deepEqual(store.getModelUsage(project.id, job.id), { totalRequests: 6, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 720, knownOutputTokens: 222 });
});

test('HTTP 401, 429, unavailable and transport errors are sanitized and settled exactly once', async () => {
  for (const [status, expected] of [[401, 'AUTH_REQUIRED'], [429, 'RATE_LIMITED'], [503, 'PROVIDER_ERROR'], [null, 'NETWORK']]) {
    const outcomes = []; const stop = new AbortController(); let calls = 0;
    const handler = new CopilotHttpHandler({ hooks: { beforeRequest: async () => 'r', afterRequest: async (_id, outcome) => { outcomes.push(outcome); } },
      signal: stop.signal, sessionId: 's', modelId, maxRequests: 2, timeoutMs: 1000, beforeForward: async () => {}, inspectReply() {}, fail() {},
      fetch: async () => { calls++; if (status === null) throw Error(secret); return Response.json({ error: { message: secret } }, { status }); } });
    const url = 'https://api.individual.githubcopilot.com/chat/completions';
    await assert.rejects(handler.sendRequest(new Request(url, { method: 'POST', body: requestBody(url) }), { requestId: 'r', sessionId: 's', transport: 'http', url, headers: {}, signal: stop.signal }), error => error.code === expected && !error.message.includes(secret));
    await handler.drain(); assert.equal(calls, 1); assert.deepEqual(outcomes, [{ status: 'failed', errorCode: expected, usage: { status: 'unknown' } }]);
  }
});

test('a stalled response body times out, aborts forwarding and settles unknown usage', async () => {
  const outcomes = []; const stop = new AbortController(); let cancelled = false;
  const handler = new CopilotHttpHandler({ hooks: { beforeRequest: async () => 'r', afterRequest: async (_id, outcome) => { outcomes.push(outcome); } },
    signal: stop.signal, sessionId: 's', modelId, maxRequests: 2, timeoutMs: 25, beforeForward: async () => {}, inspectReply() {}, fail() {},
    fetch: async () => new Response(new ReadableStream({ start() {}, cancel() { cancelled = true; } }), { headers: { 'content-type': 'text/event-stream' } }) });
  const url = 'https://api.individual.githubcopilot.com/responses';
  await assert.rejects(handler.sendRequest(new Request(url, { method: 'POST', body: requestBody(url) }), { requestId: 'r', sessionId: 's', transport: 'http', url, headers: {}, signal: stop.signal }), error => error.code === 'TIMEOUT');
  await handler.drain(); assert.equal(cancelled, true); assert.deepEqual(outcomes, [{ status: 'failed', errorCode: 'TIMEOUT', usage: { status: 'unknown' } }]);
});

for (const [protocol, sse, invalidUsage] of [
  ['completions', false, false], ['completions', true, false], ['responses', false, false], ['responses', true, false], ['completions', false, true],
]) test(`malformed tool arguments preserve independent Copilot usage: ${protocol}/${sse ? 'SSE' : 'JSON'}/${invalidUsage ? 'invalid usage' : 'reported usage'}`, async () => {
  const outcomes = [], closed = [], received = [], stop = new AbortController(); let inspected = 0;
  const usage = protocol === 'responses'
    ? { input_tokens: 120, output_tokens: 37, input_tokens_details: { cached_tokens: 41 }, output_tokens_details: { reasoning_tokens: 9 } }
    : { prompt_tokens: 120, completion_tokens: invalidUsage ? -1 : 37, prompt_tokens_details: { cached_tokens: 41 }, completion_tokens_details: { reasoning_tokens: 9 } };
  const args = '{"text":"unterminated';
  const reply = protocol === 'responses' ? { status: 'completed', usage,
    output: [{ type: 'function_call', call_id: 'broken-call', name: 'submit_text', arguments: args }] }
    : { choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
      tool_calls: [{ id: 'broken-call', type: 'function', function: { name: 'submit_text', arguments: args } }] } }], usage };
  const frames = protocol === 'responses' ? [{ type: 'response.completed', response: reply }]
    : [{ choices: [{ index: 0, finish_reason: 'tool_calls', delta: { tool_calls: [{ index: 0, id: 'broken-call',
      type: 'function', function: { name: 'submit_text', arguments: args } }] } }] }, { choices: [], usage }];
  const handler = new CopilotHttpHandler({ hooks: {
    beforeRequest: async () => 'r', afterRequest: async (_id, outcome) => { outcomes.push(outcome); },
    receiveSubmission: async (_id, calls) => { received.push(calls); },
    closeRequestAccounting: async id => { closed.push(['accounting', id]); }, closeRequestOutput: async id => { closed.push(['output', id]); },
  }, signal: stop.signal, sessionId: 's', modelId, maxRequests: 2, timeoutMs: 1000, beforeForward: async () => {},
    inspectReply() { inspected++; }, fail() {}, fetch: async () => sse
      ? new Response(`${frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
      : Response.json(reply),
  });
  const url = `https://api.individual.githubcopilot.com/${protocol === 'responses' ? 'responses' : 'chat/completions'}`;
  await assert.rejects(handler.sendRequest(new Request(url, { method: 'POST', body: requestBody(url) }),
    { requestId: 'r', sessionId: 's', transport: 'http', url, headers: {}, signal: stop.signal }), { code: 'PROTOCOL_ERROR' });
  await handler.drain();
  assert.deepEqual(outcomes, [{ status: 'failed', errorCode: 'PROTOCOL_ERROR', usage: invalidUsage ? { status: 'unknown' }
    : { status: 'known', inputTokens: 120, outputTokens: 37, cachedInputTokens: 41, reasoningTokens: 9 } }]);
  assert.deepEqual(received, []); assert.equal(inspected, 0);
  assert.deepEqual(closed, [['accounting', 'r'], ['output', 'r']]);
});

test('runtime deadline cancels ignored model fetch and provider waits for process cleanup', async () => {
  const f = fixture(async () => new Promise(() => {}), { options: { timeoutMs: 500 } });
  await assert.rejects(f.provider.draft(context(), noSignal()), error => error.code === 'TIMEOUT'); await f.provider.drain();
  assert.equal(f.requests.length, 1); assert.equal(f.outcomes.length, 1); assert.equal(f.outcomes[0].outcome.errorCode, 'TIMEOUT');
});

test('output and tool count budgets fail before the real runtime sees over-budget tool arguments', async () => {
  for (const options of [{ maxOutputChars: 3 }, { maxToolCalls: 1 }]) {
    const f = fixture((_request, index) => completion(index ? 'submit_text' : 'read_context', index ? { text: manuscript } : {}), { options });
    await assert.rejects(f.provider.draft(context(), noSignal()), error => error.code === 'BUDGET_EXCEEDED'); await f.provider.drain();
    assert.equal(f.requests.length, 2); assert.equal(f.outcomes[1].outcome.errorCode, 'BUDGET_EXCEEDED');
  }
});

test('real SDK empty configuration excludes ambient credentials and discards raw runtime stderr', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'novelcreater-copilot-env-test-'));
  const runtimePath = join(directory, 'peer.js'), auditPath = join(directory, 'audit.json');
  const rpc = pathToFileURL(createRequire(import.meta.url).resolve('vscode-jsonrpc/node.js')).href;
  await writeFile(runtimePath, `import {createMessageConnection,StreamMessageReader,StreamMessageWriter} from ${JSON.stringify(rpc)};
import {writeFileSync} from 'node:fs';
const audit={envKeys:Object.keys(process.env),home:process.env.HOME,userProfile:process.env.USERPROFILE,args:process.argv.slice(2)};
const c=createMessageConnection(new StreamMessageReader(process.stdin),new StreamMessageWriter(process.stdout));
c.onRequest((method,params)=>{
if(method==='connect')return {protocolVersion:3};
if(method==='session.create'){audit.create=params;writeFileSync(${JSON.stringify(auditPath)},JSON.stringify(audit));return {sessionId:params.sessionId};}
if(method==='session.options.update'){audit.patch=params;writeFileSync(${JSON.stringify(auditPath)},JSON.stringify(audit));return {};}
if(method==='session.send'){process.stderr.write('synthetic-runtime-secret-canary\\n');setTimeout(()=>c.sendNotification('session.event',{sessionId:params.sessionId,event:{id:'e',parentId:null,timestamp:new Date().toISOString(),type:'session.error',data:{message:'synthetic-runtime-secret-canary'}}}),5);return {messageId:'m'};}
return {};});c.onClose(()=>process.exit(0));c.listen();
`);
  const env = { GH_TOKEN: 'synthetic-env-gh', GITHUB_TOKEN: 'synthetic-env-github', OPENAI_API_KEY: 'synthetic-env-openai', NODE_OPTIONS: '--trace-warnings', COPILOT_CLI_PATH: 'untrusted-ambient-path', COPILOT_SDK_DEFAULT_CONNECTION: 'inprocess' };
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  const stderr = process.stderr.write; let leaked = false;
  process.stderr.write = function (chunk, ...args) { if (String(chunk).includes('synthetic-runtime-secret-canary')) { leaked = true; return true; } return stderr.call(this, chunk, ...args); };
  try {
    Object.assign(process.env, env);
    const provider = new CopilotLiteraryProvider({ modelId, accountId: 'fixture', authorization: auth(), experimental: true,
      hooks: { beforeRequest: async () => 'r', afterRequest: async () => {} }, timeoutMs: 2000,
      testOnly: { runtimePath, provider: { type: 'openai', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'synthetic' }, fetch: async () => { throw Error('must not fetch'); } } });
    await assert.rejects(provider.draft(context(), noSignal()), error => error.code === 'PROVIDER_ERROR' && !error.message.includes('canary')); await provider.drain();
    const audit = JSON.parse(await readFile(auditPath, 'utf8'));
    for (const key of Object.keys(env)) { assert.equal(audit.envKeys.includes(key), false, key); assert.equal(process.env[key], env[key]); }
    assert.equal(audit.home, audit.userProfile); assert.ok(audit.home.includes('novelcreater-copilot-'));
    assert.ok(audit.args.includes('--no-auto-login')); assert.ok(audit.args.includes('--no-auto-update'));
    assert.deepEqual(audit.create.availableTools, ['custom:read_context', 'custom:submit_text']);
    for (const key of ['enableSkills', 'enableFileHooks', 'enableHostGitOperations', 'enableSessionStore', 'enableSessionTelemetry']) assert.equal(audit.create[key], false, key);
    assert.deepEqual(audit.patch.installedPlugins, []); assert.deepEqual(audit.patch.includedBuiltinSkills, []);
    assert.equal(leaked, false);
  } finally {
    process.stderr.write = stderr;
    for (const [key, value] of previous) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    const scope = relative(tmpdir(), directory); assert.ok(scope.startsWith('novelcreater-copilot-env-test-') && !scope.startsWith('..') && !isAbsolute(scope));
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test('opaque Responses reasoning metadata consumes the wire limit but not the literary output allowance', async () => {
  const url = 'https://api.individual.githubcopilot.com/responses';
  const visible = { type: 'reasoning', summary: [{ type: 'summary_text', text: '可见摘要' }] };
  const proposal = { type: 'function_call', name: 'submit_text', call_id: 'c', arguments: JSON.stringify({ text: '正文' }) };
  const output = [{ ...visible, encrypted_content: 'x'.repeat(60000) }, proposal];
  let observed, settled;
  const { signal } = new AbortController();
  const handler = new CopilotHttpHandler({ hooks: { beforeRequest: async () => 'r', afterRequest: async (_id, outcome) => { settled = outcome; } },
    signal, sessionId: 's', modelId, maxRequests: 1, timeoutMs: 1000, beforeForward: async () => {},
    inspectReply(reply) { observed = reply; }, fail: assert.fail,
    fetch: async () => Response.json({ status: 'completed', output, usage: { input_tokens: 15, output_tokens: 14, output_tokens_details: { reasoning_tokens: 7 } } }) });
  const response = await handler.sendRequest(new Request(url, { method: 'POST', body: requestBody(url) }),
    { requestId: 'a', sessionId: 's', transport: 'http', url, headers: {}, signal });
  assert.deepEqual((await response.json()).output, output);
  assert.equal(observed.outputChars, [...JSON.stringify(visible) + JSON.stringify(proposal)].length);
  assert.equal(settled.usage.outputTokens, 14); assert.equal(settled.usage.reasoningTokens, 7);
});

for (const complete of [true, false]) test(`Responses SSE ${complete ? 'complete' : 'interrupted'} settles only after the full body and terminal validation`, async () => {
  const stop = new AbortController(), arrived = deferred(); let controller, settled = false;
  const outcomes = [];
  const handler = new CopilotHttpHandler({ hooks: { beforeRequest: async () => 'r', afterRequest: async (_id, outcome) => { settled = true; outcomes.push(outcome); } },
    signal: stop.signal, sessionId: 's', modelId, maxRequests: 2, timeoutMs: 1000, beforeForward: async () => {}, inspectReply() {}, fail() {},
    fetch: async () => new Response(new ReadableStream({ start(value) { controller = value; arrived.resolve(); } }), { headers: { 'content-type': 'text/event-stream' } }) });
  const url = 'https://api.individual.githubcopilot.com/responses';
  const response = handler.sendRequest(new Request(url, { method: 'POST', body: requestBody(url) }), { requestId: 'r', sessionId: 's', transport: 'http', url, headers: {}, signal: stop.signal });
  const handled = complete ? response : assert.rejects(response, error => error.code === 'PROTOCOL_ERROR');
  await arrived.promise;
  controller.enqueue(new TextEncoder().encode('data: {"type":"response.created","response":{"status":"in_progress"}}\n\n'));
  await new Promise(resolve => setTimeout(resolve, 5)); assert.equal(settled, false);
  if (complete) controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify({ type: 'response.completed', response: { status: 'completed', output: [], usage: { input_tokens: 120, output_tokens: 37 } } })}\n\n`));
  controller.close(); await handled; await handler.drain();
  assert.equal(settled, true); assert.equal(outcomes[0].usage.status, complete ? 'known' : 'unknown');
  assert.equal(outcomes[0].status, complete ? 'succeeded' : 'failed');
});
