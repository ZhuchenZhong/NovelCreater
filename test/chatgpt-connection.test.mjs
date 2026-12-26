import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { ChatGptOAuthService } from '../dist/auth/chatgpt-oauth.js';
import { createChatGptConnection, listChatGptModels, validateChatGptConnectionProfile } from '../dist/agent/chatgpt-connection.js';
import { buildChatGptRequest, validChatGptToolEvent } from '../dist/agent/chatgpt-request-policy.js';
import { createApiConnection } from '../dist/agent/api-connection.js';
import { PiLiteraryProvider } from '../dist/agent/pi-literary-provider.js';
import { hashPolicy, hashText } from '../dist/core/domain.js';
import { DEFAULT_POLICY } from '../dist/core/types.js';
import { NovelStore } from '../dist/core/store.js';
import { createChatGptWritingSession } from '../dist/agent/chatgpt-writing-session.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { extensionCalls, extensionFixture, material } from './helpers/extensions-fixture.mjs';
import { createLiteraryCanonAccess } from '../dist/agent/canon-tools.js';
import { retrievalContext } from '../dist/agent/canon-seed.js';
import { planningContext, mergePlanExpansion } from '../dist/agent/literary-planning.js';
import * as networkFixture from './helpers/network-agent-fixture.mjs';
import { creationSubmission } from './helpers/creation-fixtures.mjs';

const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
const registrationId = 'oaiapp_plan_fixture';
const secret = 'synthetic-chatgpt-access-canary';
const manuscript = '林舟推开木门，把铜钥匙收进袖中。';
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
function deferred() { let resolve; const promise = new Promise(done => { resolve = done; }); return { promise, resolve }; }
function context() {
  const policy = structuredClone(DEFAULT_POLICY);
  return { project: { id: 'plan-novel', title: '岸灯', genres: ['悬疑'], brief: '离线小说协议夹具。',
    canonRevision: 0, acceptedChapterCount: 0, policy, policyHash: hashPolicy(policy) },
    canon: { revision: 0, entries: [] }, chapter: 1, previousChapters: [] };
}
function authFixture() {
  let now = Date.now();
  const calls = [];
  let state = { version: 1, hostId: 'urn:uuid:chatgpt-transport-fixture', registrations: [{
    clientId: registrationId, subject: 'subject-fixture', email: 'fixture@example.invalid', name: '本地夹具', refreshPending: false,
    credentials: { accessToken: secret, refreshToken: 'refresh-initial', idToken: 'retained-id-fixture', nonce: 'nonce-fixture',
      expiresAt: now + 3_600_000, scopes: scope.split(' ') },
  }] };
  let tail = Promise.resolve();
  const storage = { runExclusive(operation) {
    const result = tail.then(() => operation({ read: async () => structuredClone(state), write: async (next, signal) => {
      if (signal?.aborted) throw Object.assign(new Error('cancelled'), { code: 'CANCELLED' }); state = structuredClone(next);
    } })); tail = result.catch(() => {}); return result;
  } };
  const service = new ChatGptOAuthService({ storage, now: () => now, fetch: async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/openid-configuration')) return Response.json({ issuer: 'https://auth.openai.com',
      authorization_endpoint: 'https://auth.openai.com/api/accounts/authorize', token_endpoint: 'https://auth.openai.com/api/accounts/oauth/token',
      jwks_uri: 'https://auth.openai.com/.well-known/jwks.json', revocation_endpoint: 'https://auth.openai.com/api/accounts/oauth/revoke' });
    if (url.endsWith('/oauth/revoke')) return new Response(null, { status: 200 });
    assert.equal(url, 'https://auth.openai.com/api/accounts/oauth/token');
    const body = new URLSearchParams(init.body);
    assert.equal(body.get('grant_type'), 'refresh_token'); assert.equal(body.get('client_id'), registrationId);
    assert.equal(body.get('resource'), 'https://api.openai.com/v1');
    assert.equal(body.get('refresh_token'), 'refresh-initial');
    return Response.json({ access_token: 'access-rotated-fixture', refresh_token: 'refresh-rotated', token_type: 'Bearer', expires_in: 3600, scope });
  } });
  return { service, calls, get state() { return state; }, advance(ms) { now += ms; }, disablePlan() { state.registrations[0].credentials.scopes = ['openid']; } };
}
async function loopback(t, handler) {
  const requests = [], failures = [];
  const server = createServer((request, response) => {
    void (async () => {
      try {
        const chunks = []; for await (const chunk of request) chunks.push(chunk);
        const entry = { method: request.method, url: request.url, headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) };
        requests.push(entry); await handler(entry, response, requests.length - 1);
      } catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
    })();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, verify() { if (failures.length) throw failures[0]; } };
}
function event(response, value) { response.write(`data: ${JSON.stringify(value)}\n\n`); }
function start(response) { response.writeHead(200, { 'content-type': 'text/event-stream' }); response.flushHeaders(); }
function tool(response, name, args, { namespace = 'novel', doneNamespace = namespace, completedNamespace = doneNamespace, usage = true, terminal = 'completed', errorCode } = {}) {
  start(response);
  const item = { type: 'function_call', id: `fc_${name}`, call_id: `call_${name}`, namespace, name, arguments: '', status: 'in_progress' };
  const responseId = `response_${name}`;
  event(response, { type: 'response.created', response: { id: responseId, status: 'in_progress', output: [] } });
  event(response, { type: 'response.output_item.added', output_index: 0, item });
  const serialized = JSON.stringify(args);
  event(response, { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: serialized });
  event(response, { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: serialized });
  const finished = { ...item, namespace: doneNamespace, arguments: serialized, status: 'completed' };
  event(response, { type: 'response.output_item.done', output_index: 0, item: finished });
  if (terminal) event(response, { type: `response.${terminal}`, response: {
    id: responseId, status: terminal, output: [{ ...finished, namespace: completedNamespace }],
    ...(usage ? { usage: { input_tokens: 120, output_tokens: 37, total_tokens: 157,
      input_tokens_details: { cached_tokens: 41 }, output_tokens_details: { reasoning_tokens: 9 } } } : {}),
    ...(errorCode ? { error: { code: errorCode, message: secret } } : {}),
  } });
  response.end();
}
function toolBatch(response, calls) {
  start(response);
  const responseId = 'response_plan_batch', output = [];
  event(response, { type: 'response.created', response: { id: responseId, status: 'in_progress', output: [] } });
  for (const [index, call] of calls.entries()) {
    const item = { type: 'function_call', id: `fc_batch_${index}`, call_id: `call_batch_${call.name}`, namespace: 'novel', name: call.name, arguments: '', status: 'in_progress' };
    event(response, { type: 'response.output_item.added', output_index: index, item });
    const serialized = JSON.stringify(call.args);
    event(response, { type: 'response.function_call_arguments.delta', output_index: index, item_id: item.id, delta: serialized });
    event(response, { type: 'response.function_call_arguments.done', output_index: index, item_id: item.id, arguments: serialized });
    const finished = { ...item, arguments: serialized, status: 'completed' }; output.push(finished);
    event(response, { type: 'response.output_item.done', output_index: index, item: finished });
  }
  event(response, { type: 'response.completed', response: { id: responseId, status: 'completed', output,
    usage: { input_tokens: 120, output_tokens: 37, total_tokens: 157 } } });
  response.end();
}
function connect(auth, server, customHooks = {}) {
  const reservations = [], outcomes = [], transportInputs = [];
  const connection = createChatGptConnection({ id: 'chatgpt-fixture', registrationId, modelId: 'fixture-model' }, auth.service, {
    timeoutMs: 10_000,
    hooks: {
      async beforeRequest() { await customHooks.before?.(); const id = `reserved-${reservations.length + 1}`; reservations.push(id); return id; },
      async afterRequest(id, outcome) { outcomes.push({ id, outcome }); await customHooks.after?.(); },
    },
    createTransport(profile, accessToken, options) {
      assert.equal(profile.baseUrl, 'https://api.openai.com/v1');
      assert.equal(profile.protocol, 'openai-responses'); assert.equal(options.requestPolicy, 'chatgpt-plan');
      transportInputs.push({ modelId: profile.modelId, accessToken });
      // Explicit, test-owned injection: production factory has no endpoint setting.
      return createApiConnection({ ...profile, baseUrl: server.baseUrl }, accessToken, options);
    },
  });
  return { connection, reservations, outcomes, transportInputs };
}

test('image director namespaces are explicit and cannot enter ordinary writing or the other image stage', () => {
  const request = names => ({ model: 'fixture', input: [], tools: names.map(name => ({ type: 'function', name, description: 'fixture', parameters: { type: 'object', properties: {} } })) });
  for (const name of ['select_scene', 'read_reference', 'submit_image_brief', 'submit_image_review']) assert.throws(() => buildChatGptRequest(request([name]), 'fixture'));
  const brief = buildChatGptRequest(request(['select_scene', 'read_reference', 'submit_image_brief']), 'fixture', 'image-brief');
  assert.deepEqual(brief.tools[0].tools.map(tool => tool.name), ['select_scene', 'read_reference', 'submit_image_brief']);
  assert.equal(brief.tools[0].name, 'novel');
  assert.doesNotThrow(() => buildChatGptRequest(request(['submit_image_review']), 'fixture', 'image-review'));
  assert.throws(() => buildChatGptRequest(request(['submit_image_review']), 'fixture', 'image-brief'));
  assert.throws(() => buildChatGptRequest(request(['submit_image_brief']), 'fixture', 'image-review'));
  const event = (name, namespace = 'novel') => ({ type: 'response.output_item.done', item: { type: 'function_call', name, namespace, arguments: '{}' } });
  assert.equal(validChatGptToolEvent(event('submit_image_brief'), 'image-brief'), true);
  assert.equal(validChatGptToolEvent(event('submit_image_review'), 'image-review'), true);
  assert.equal(validChatGptToolEvent(event('submit_image_review'), 'image-brief'), false);
  assert.equal(validChatGptToolEvent(event('submit_image_brief'), 'writing'), false);
  assert.equal(validChatGptToolEvent(event('submit_image_review', 'foreign'), 'image-review'), false);
});

test('ChatGPT namespace transports all four extension results into later real Pi HTTP turns', async t => {
  const extensions = extensionFixture();
  const server = await loopback(t, (entry, response, index) => {
    assert.equal(entry.body.tools[0].type, 'namespace'); assert.equal(entry.body.tools[0].name, 'novel');
    assert.deepEqual(entry.body.tools[0].tools.map(item => item.name).sort(), ['read_context', 'submit_text', ...extensionCalls.map(item => item.name)].sort());
    if (index === 0) return tool(response, 'read_context', {});
    if (index === 1) assert.ok(JSON.stringify(entry.body.input).includes('EXTENSION_CATALOG_CANARY'));
    else assert.ok(JSON.stringify(entry.body.input).includes(material(extensionCalls[index - 2].name)));
    const next = extensionCalls[index - 1];
    return next ? tool(response, next.name, next.args) : tool(response, 'submit_text', { text: manuscript });
  });
  const c = connect(authFixture(), server);
  assert.equal(await new PiLiteraryProvider({ ...c.connection, extensions }).draft(context(), new AbortController().signal), manuscript);
  await c.connection.drain(); server.verify();
  assert.equal(server.requests.length, 6); assert.equal(c.outcomes.length, 6); assert.equal(extensions.executed.length, 4);
});

test('ChatGPT extension cannot run before a prior read_context result reaches the model', async t => {
  const extensions = extensionFixture();
  const server = await loopback(t, (entry, response, index) => {
    if (index === 0) return tool(response, 'read_skill', extensionCalls[0].args);
    if (index === 1) { assert.equal(extensions.executed.length, 0); assert.ok(JSON.stringify(entry.body.input).includes('read_context')); return tool(response, 'read_context', {}); }
    if (index === 2) return tool(response, 'read_skill', extensionCalls[0].args);
    assert.ok(JSON.stringify(entry.body.input).includes(material('read_skill')));
    return tool(response, 'submit_text', { text: manuscript });
  });
  const c = connect(authFixture(), server);
  assert.equal(await new PiLiteraryProvider({ ...c.connection, extensions }).draft(context(), new AbortController().signal), manuscript);
  await c.connection.drain(); server.verify(); assert.equal(extensions.executed.length, 1); assert.equal(server.requests.length, 4);
});

test('ChatGPT extension transcript limit stops before another subscription reservation or HTTP call', async t => {
  const extensions = extensionFixture(() => ({ text: '料'.repeat(60_000) }));
  const server = await loopback(t, (_entry, response, index) => tool(response, index ? 'call_research' : 'read_context', index ? extensionCalls[2].args : {}));
  const c = connect(authFixture(), server);
  await assert.rejects(new PiLiteraryProvider({ ...c.connection, extensions, maxInputChars: 50_000 }).draft(context(), new AbortController().signal), error => error.code === 'INPUT_LIMIT');
  await c.connection.drain(); server.verify(); assert.equal(server.requests.length, 2); assert.equal(c.reservations.length, 2); assert.equal(extensions.executed.length, 1);
});

test('ChatGPT cancellation during research refuses a late material reply and another model request', async t => {
  const entered = deferred(), release = deferred(), stop = new AbortController(); let toolSignal;
  const extensions = extensionFixture(async (_name, active) => { toolSignal = active; entered.resolve(); await release.promise; return { text: 'LATE_EXTENSION_MUST_NOT_REACH_MODEL' }; });
  const server = await loopback(t, (_entry, response, index) => tool(response, index ? 'call_research' : 'read_context', index ? extensionCalls[2].args : {}));
  const c = connect(authFixture(), server);
  const running = new PiLiteraryProvider({ ...c.connection, extensions }).draft(context(), stop.signal);
  const rejected = assert.rejects(running, error => error.code === 'ABORTED');
  await entered.promise; stop.abort(); await rejected; release.resolve(); await pause(10); await c.connection.drain(); server.verify();
  assert.equal(toolSignal.aborted, true); assert.equal(server.requests.length, 2); assert.equal(c.reservations.length, 2);
});

test('ChatGPT fatal host extension failure prevents another reservation or submission response', async t => {
  const extensions = extensionFixture(() => { throw new Error('PRIVATE_HOST_DIAGNOSTIC_CANARY'); });
  const server = await loopback(t, (_entry, response, index) => index === 0 ? tool(response, 'read_context', {}) : index === 1 ? tool(response, 'call_research', extensionCalls[2].args) : tool(response, 'submit_text', { text: 'MUST_NOT_ACCEPT' }));
  const c = connect(authFixture(), server);
  await assert.rejects(new PiLiteraryProvider({ ...c.connection, extensions }).draft(context(), new AbortController().signal), error => error.code === 'PROVIDER_ERROR' && !error.message.includes('PRIVATE_HOST'));
  await c.connection.drain(); server.verify(); assert.equal(server.requests.length, 2); assert.equal(c.reservations.length, 2);
});

test('ChatGPT ordinary extension error is replayed as material without becoming terminal', async t => {
  const extensions = extensionFixture(() => ({ text: 'RESEARCH_UNAVAILABLE_CANARY', isError: true }));
  const server = await loopback(t, (entry, response, index) => {
    if (index === 0) return tool(response, 'read_context', {});
    if (index === 1) return tool(response, 'call_research', extensionCalls[2].args);
    assert.ok(JSON.stringify(entry.body.input).includes('RESEARCH_UNAVAILABLE_CANARY'));
    return tool(response, 'submit_text', { text: manuscript });
  });
  const c = connect(authFixture(), server);
  assert.equal(await new PiLiteraryProvider({ ...c.connection, extensions }).draft(context(), new AbortController().signal), manuscript);
  await c.connection.drain(); server.verify(); assert.equal(server.requests.length, 3);
});

test('production ChatGPT profiles cannot supply any endpoint or secret', () => {
  const profile = { id: 'chatgpt-test', registrationId, modelId: 'gpt-fixture' };
  assert.deepEqual(validateChatGptConnectionProfile(profile), profile);
  for (const extra of [{ baseUrl: 'https://evil.invalid' }, { apiKey: secret }, { protocol: 'openai-completions' }]) {
    assert.throws(() => validateChatGptConnectionProfile({ ...profile, ...extra }), error => error.code === 'INVALID_REQUEST');
  }
});

test('request policy strips unsupported fields, converts system messages, namespaces tools and preserves replay', () => {
  const unsupported = ['background', 'conversation', 'max_output_tokens', 'max_tool_calls', 'metadata', 'moderation',
    'multi_agent', 'prompt', 'prompt_cache_retention', 'safety_identifier', 'temperature', 'top_logprobs', 'top_p',
    'truncation', 'user', 'previous_response_id', 'service_tier'];
  const raw = { model: 'fixture', input: [{ type: 'message', role: 'system', content: 'host instruction' },
    { type: 'function_call', name: 'read_context', call_id: 'c1', arguments: '{}' }, { type: 'function_call_output', call_id: 'c1', output: '{}' }],
    tools: [{ type: 'function', name: 'read_context', parameters: { type: 'object', properties: {} }, allowed_callers: ['programmatic'] }],
    ...Object.fromEntries(unsupported.map(name => [name, 'must-not-be-forwarded'])) };
  const result = buildChatGptRequest(raw, 'fixture');
  for (const name of unsupported) assert.equal(Object.hasOwn(result, name), false, name);
  assert.equal(result.store, false); assert.equal(result.stream, true);
  assert.equal(result.input[0].role, 'developer'); assert.equal(result.input[1].namespace, 'novel');
  assert.equal(result.input[2].call_id, 'c1'); assert.equal(result.tools[0].type, 'namespace');
  assert.equal(result.tools[0].tools[0].allowed_callers, undefined);
  for (const type of ['tool_search', 'programmatic_tool_calling', 'mcp', 'code_interpreter', 'image_generation']) {
    assert.throws(() => buildChatGptRequest({ model: 'fixture', input: [], tools: [{ type }] }, 'fixture'));
  }
});

test('real Pi draft/review/revise namespace loop replays tool context and records raw usage per HTTP request', async t => {
  const auth = authFixture();
  const server = await loopback(t, (entry, response, index) => {
    assert.equal(entry.method, 'POST'); assert.equal(entry.url, '/v1/responses');
    assert.equal(entry.body.store, false); assert.equal(entry.body.stream, true);
    assert.equal(entry.body.max_output_tokens, undefined); assert.equal(entry.body.temperature, undefined);
    assert.equal(entry.body.previous_response_id, undefined);
    assert.ok(entry.body.input.every(item => item.role !== 'system'));
    const namespace = entry.body.tools[0]; assert.equal(namespace.type, 'namespace'); assert.equal(namespace.name, 'novel');
    const submit = namespace.tools.some(item => item.name === 'submit_review') ? 'submit_review' : 'submit_text';
    if (index % 2 === 0) tool(response, 'read_context', {});
    else {
      const call = entry.body.input.find(item => item.type === 'function_call');
      const result = entry.body.input.find(item => item.type === 'function_call_output');
      assert.equal(call.namespace, 'novel'); assert.equal(call.name, 'read_context'); assert.equal(result.call_id, call.call_id);
      assert.equal(JSON.parse(result.output).context.project.id, 'plan-novel');
      tool(response, submit, submit === 'submit_text' ? { text: manuscript } : { status: 'pass', issues: [], summary: '离线连续性检查通过' });
    }
  });
  const c = connect(auth, server); const provider = new PiLiteraryProvider(c.connection);
  const ctx = context(); const signal = new AbortController().signal;
  assert.equal(await provider.draft(ctx, signal), manuscript);
  const candidate = { id: 'candidate-fixture', projectId: ctx.project.id, jobId: 'job-fixture', chapter: 1, parentId: null,
    attempt: 0, text: manuscript, textHash: hashText(manuscript), baseCanonRevision: 0, policyHash: ctx.project.policyHash, createdAt: Date.now() };
  assert.equal((await provider.review(ctx, candidate, 'continuity', signal)).status, 'pass');
  assert.equal(await provider.revise(ctx, candidate, [], signal), manuscript);
  await c.connection.drain(); server.verify();
  assert.equal(server.requests.length, 6); assert.equal(c.reservations.length, 6); assert.equal(c.outcomes.length, 6);
  for (const { outcome } of c.outcomes) assert.deepEqual(outcome, { status: 'succeeded', errorCode: null, usage: {
    status: 'known', inputTokens: 120, outputTokens: 37, cachedInputTokens: 41, reasoningTokens: 9 } });
});

test('every Pi request checks current account credentials and refreshes before the next HTTP call', async t => {
  const auth = authFixture();
  const server = await loopback(t, (entry, response, index) => {
    if (index === 0) { assert.equal(entry.headers.authorization, `Bearer ${secret}`); auth.advance(3_550_000); tool(response, 'read_context', {}); }
    else { assert.equal(entry.headers.authorization, 'Bearer access-rotated-fixture'); tool(response, 'submit_text', { text: manuscript }); }
  });
  const c = connect(auth, server);
  assert.equal(await new PiLiteraryProvider(c.connection).draft(context(), new AbortController().signal), manuscript);
  await c.connection.drain(); server.verify();
  assert.equal(auth.calls.filter(call => call.url.endsWith('/oauth/token')).length, 1);
  assert.deepEqual(c.transportInputs.map(input => input.accessToken), [secret, 'access-rotated-fixture']);
  assert.equal(auth.state.registrations[0].credentials.refreshToken, 'refresh-rotated');
});

test('model catalog filters visibility, preserves order, returns only safe names and uses fixed official URL', async () => {
  const auth = authFixture();
  const models = await listChatGptModels(auth.service, registrationId, { fetch: async (url, init) => {
    assert.equal(url, 'https://api.openai.com/v1/models'); assert.equal(init.method, 'GET'); assert.equal(init.redirect, 'manual');
    assert.deepEqual(init.headers, { authorization: `Bearer ${secret}`, accept: 'application/json' });
    return Response.json({ models: [{ slug: 'second', display_name: '第二', visibility: 'list', ignored_secret: secret },
      { slug: 'hidden', display_name: '隐藏', visibility: 'hidden' }, { slug: 'first', display_name: '第一', visibility: 'list' }] });
  } });
  assert.deepEqual(models, [{ slug: 'second', displayName: '第二' }, { slug: 'first', displayName: '第一' }]);
  assert.equal(JSON.stringify(models).includes(secret), false);
});

test('catalog rejects malformed shape, redirects and reports sanitized HTTP errors', async () => {
  for (const [response, expected] of [[Response.json({ data: [] }), 'PROTOCOL_ERROR'],
    [Response.json({ models: [{ slug: 'dup', display_name: 'A', visibility: 'list' }, { slug: 'dup', display_name: 'B', visibility: 'list' }] }), 'PROTOCOL_ERROR'],
    [new Response(null, { status: 302, headers: { location: 'https://evil.invalid' } }), 'PROTOCOL_ERROR'],
    [Response.json({ detail: secret }, { status: 401 }), 'AUTH_REQUIRED'],
    [Response.json({ error: { code: 'subscription_sharing_usage_limit_exceeded', message: secret } }, { status: 429 }), 'RATE_LIMITED']]) {
    const auth = authFixture(); let calls = 0;
    await assert.rejects(listChatGptModels(auth.service, registrationId, { fetch: async () => { calls++; return response; } }),
      error => error.code === expected && !error.message.includes(secret));
    assert.equal(calls, 1);
  }
});

test('missing direct scope blocks catalog and inference before transport', async t => {
  const auth = authFixture(); auth.disablePlan(); let catalogCalls = 0;
  await assert.rejects(listChatGptModels(auth.service, registrationId, { fetch: async () => { catalogCalls++; return Response.json({ models: [] }); } }), error => error.code === 'AUTH_REQUIRED');
  assert.equal(catalogCalls, 0);
  const server = await loopback(t, () => { throw Error('must not contact model'); });
  const c = connect(auth, server);
  await assert.rejects(new PiLiteraryProvider(c.connection).draft(context(), new AbortController().signal)); await c.connection.drain();
  assert.equal(server.requests.length, 0); assert.equal(c.outcomes[0].outcome.errorCode, 'AUTH_REQUIRED');
});

test('before hook rejection prevents refresh, worker creation and HTTP', async t => {
  const auth = authFixture(); auth.advance(3_600_000);
  const server = await loopback(t, () => { throw Error('must not contact model'); });
  const c = connect(auth, server, { before: async () => { throw Object.assign(Error('budget'), { code: 'MODEL_REQUEST_LIMIT' }); } });
  await assert.rejects(new PiLiteraryProvider(c.connection).draft(context(), new AbortController().signal)); await c.connection.drain();
  assert.equal(auth.calls.length, 0); assert.equal(c.transportInputs.length, 0); assert.equal(server.requests.length, 0); assert.equal(c.outcomes.length, 0);
});

test('reserved ChatGPT cancellation before inference preserves known zero and closes the outer owner once', async t => {
  for (const stage of ['outer-reservation', 'authorization', 'inner-credential']) await t.test(stage, async t => {
    const entered = deferred(), release = deferred(), controller = new AbortController();
    const auth = authFixture(), operations = [], outcomes = [];
    let authorizationCalls = 0, transportCalls = 0;
    const server = await loopback(t, () => assert.fail('An unstarted ChatGPT inference must not send HTTP'));
    const authorization = { useAccessToken(id, operation, signal) {
      authorizationCalls++;
      return auth.service.useAccessToken(id, async (token, active) => {
        if (stage === 'authorization') { entered.resolve(); await release.promise; }
        return operation(token, active);
      }, signal);
    } };
    const connection = createChatGptConnection({ id: 'unstarted-chatgpt', registrationId, modelId: 'fixture-model' }, authorization, {
      hooks: {
        async beforeRequest() {
          operations.push('reserve');
          if (stage === 'outer-reservation') { entered.resolve(); await release.promise; }
          return 'reserved-before-inference';
        },
        async afterRequest(id, outcome) { assert.equal(id, 'reserved-before-inference'); operations.push('settle'); outcomes.push(structuredClone(outcome)); },
        async closeRequestAccounting(id) { assert.equal(id, 'reserved-before-inference'); operations.push('close-accounting'); },
        async closeRequestOutput(id) { assert.equal(id, 'reserved-before-inference'); operations.push('close-output'); },
      },
      createTransport(profile, token, options) {
        transportCalls++;
        // The real API transport delays only its credential read, after its own
        // admission. Its known-zero outcome must survive the subscription wrapper.
        return createApiConnection({ ...profile, baseUrl: server.baseUrl }, async () => {
          assert.equal(stage, 'inner-credential'); entered.resolve(); await release.promise; return token;
        }, options);
      },
    });
    const running = (async () => {
      const stream = await connection.streamFn(connection.model, {
        messages: [{ role: 'user', content: '取消前的订阅协议夹具。', timestamp: 1 }],
      }, { signal: controller.signal });
      const events = []; for await (const event of stream) events.push(event); return events.at(-1);
    })();
    await entered.promise; controller.abort(); release.resolve();
    const terminal = await running;
    await connection.drain(); await connection.drain(); server.verify();
    assert.equal(terminal.type, 'error'); assert.equal(terminal.error.errorMessage, 'CANCELLED');
    assert.deepEqual(outcomes, [{ status: 'cancelled', errorCode: 'CANCELLED',
      usage: { status: 'known', inputTokens: 0, outputTokens: 0, cachedInputTokens: null, reasoningTokens: null } }]);
    assert.deepEqual(operations, ['reserve', 'settle', 'close-accounting', 'close-output']);
    assert.equal(authorizationCalls, stage === 'outer-reservation' ? 0 : 1);
    assert.equal(transportCalls, stage === 'inner-credential' ? 1 : 0);
    assert.equal(auth.calls.length, 0); assert.equal(server.requests.length, 0);
  });
});

test('unknown raw usage remains unknown and never becomes Pi synthetic zero', async t => {
  const auth = authFixture(); const server = await loopback(t, (_entry, response, index) => {
    tool(response, index ? 'submit_text' : 'read_context', index ? { text: manuscript } : {}, { usage: false });
  });
  const c = connect(auth, server); await new PiLiteraryProvider(c.connection).draft(context(), new AbortController().signal); await c.connection.drain();
  assert.equal(c.outcomes.length, 2); assert.ok(c.outcomes.every(item => item.outcome.usage.status === 'unknown'));
});

for (const [terminal, providerCode, expected] of [['failed', 'subscription_sharing_usage_limit_exceeded', 'RATE_LIMITED'],
  ['failed', 'subscription_sharing_usage_unavailable', 'PROVIDER_ERROR'], ['incomplete', undefined, 'PROTOCOL_ERROR'], [null, undefined, 'PROTOCOL_ERROR']]) {
  test(`stream terminal ${terminal}/${providerCode} cannot execute a returned submit or count as success`, async t => {
    const auth = authFixture(); const server = await loopback(t, (_entry, response) => tool(response, 'submit_text', { text: 'must never accept' }, { terminal, errorCode: providerCode }));
    const c = connect(auth, server);
    await assert.rejects(new PiLiteraryProvider(c.connection).draft(context(), new AbortController().signal)); await c.connection.drain();
    assert.equal(server.requests.length, 1); assert.equal(c.outcomes.length, 1);
    assert.equal(c.outcomes[0].outcome.status, 'failed'); assert.equal(c.outcomes[0].outcome.errorCode, expected);
    assert.equal(JSON.stringify(c.outcomes).includes(secret), false);
  });
}

test('unrelated tool namespaces are rejected by the transport before Pi tool execution', async t => {
  const auth = authFixture(); const server = await loopback(t, (_entry, response) => tool(response, 'read_context', {}, { namespace: 'shell' }));
  const c = connect(auth, server);
  await assert.rejects(new PiLiteraryProvider(c.connection).draft(context(), new AbortController().signal)); await c.connection.drain();
  assert.equal(server.requests.length, 1); assert.equal(c.outcomes[0].outcome.errorCode, 'PROTOCOL_ERROR');
});

async function canonicalReviewFixture(t) {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '套餐主动查证', brief: '本机合成协议验收，不评估文学质量。', genres: ['悬疑'] });
  const first = store.createJob(project.id, 1, { planningMode: 'legacy' });
  assert.equal((await new ChapterWorker(store, new FixtureProvider()).run(project.id, first.id)).status, 'completed');
  const accepted = store.listAccepted(project.id)[0], job = store.createJob(project.id, 1, { planningMode: 'legacy' });
  const lease = store.claimJob(project.id, job.id, 60000), current = store.getProject(project.id), canon = store.getCanon(project.id);
  const candidate = store.saveCandidate(lease, { text: manuscript, baseCanonRevision: canon.revision, policyHash: current.policyHash });
  const scope = store.beginCanonReadScope(lease, { operation: 'review', checkKind: 'continuity', chapter: 2, canonRevision: canon.revision,
    policyHash: current.policyHash, candidateId: candidate.id, candidateTextHash: candidate.textHash, seed: [], inputHash: hashText('offline ChatGPT canonical read fixture') });
  return { store, scope, accepted, candidate, memory: createLiteraryCanonAccess(store, lease),
    context: { project: current, canon: { revision: canon.revision, entries: [] }, chapter: 2, previousChapters: [], retrieval: retrievalContext(scope, canon.entries.length) } };
}

test('ChatGPT namespace replays actual search and source pages before accepting a review through real Pi and HTTP', async t => {
  const f = await canonicalReviewFixture(t), auth = authFixture(); let searched, sourced;
  const report = { status: 'pass', summary: '离线协议核对，非文学质量结论。', issues: [{ code: 'SOURCE_CHECKED', severity: 'minor', message: '已读取远章原文。',
    evidence: [{ revisionId: f.accepted.candidateId, start: 0, end: 6, quote: [...f.accepted.text].slice(0, 6).join('') }] }] };
  const server = await loopback(t, (entry, response, index) => {
    assert.equal(entry.body.tools[0].type, 'namespace'); assert.equal(entry.body.tools[0].name, 'novel');
    assert.deepEqual(entry.body.tools[0].tools.map(item => item.name).sort(), ['read_canon_source', 'read_context', 'search_canon', 'search_network', 'submit_review']);
    for (const item of entry.body.input.filter(item => item.type === 'function_call')) assert.equal(item.namespace, 'novel');
    const output = entry.body.input.filter(item => item.type === 'function_call_output').at(-1);
    if (index === 0) return tool(response, 'read_context', {});
    if (index === 1) { assert.equal(JSON.parse(output.output).context.retrieval.omittedEntries, 1); return tool(response, 'search_canon', { query: '账本' }); }
    if (index === 2) {
      searched = JSON.parse(output.output); assert.equal(searched.entries[0].id, 'fixture-ledger-location'); assert.equal(searched.incomplete, false);
      assert.equal(f.store.getCanonReadManifest(f.context.project.id, f.scope.id).reads.length, 1);
      return tool(response, 'read_canon_source', { revisionId: f.accepted.candidateId, start: 0, limit: 16 });
    }
    assert.equal(index, 3); sourced = JSON.parse(output.output);
    assert.equal(sourced.text, [...f.accepted.text].slice(0, 16).join('')); assert.equal(sourced.revisionId, f.accepted.candidateId);
    assert.equal(f.store.getCanonReadManifest(f.context.project.id, f.scope.id).reads.length, 2);
    return tool(response, 'submit_review', report);
  });
  const c = connect(auth, server);
  assert.deepEqual(await new PiLiteraryProvider({ ...c.connection, memory: f.memory }).review(f.context, f.candidate, 'continuity', new AbortController().signal), report);
  await c.connection.drain(); server.verify(); assert.equal(server.requests.length, 4);
  const manifest = f.store.getCanonReadManifest(f.context.project.id, f.scope.id);
  assert.deepEqual(manifest.entries, searched.entries); assert.equal(manifest.reads[0].resultHash, searched.resultHash); assert.equal(manifest.reads[1].resultHash, sourced.resultHash);
  assert.ok(c.outcomes.every(item => item.outcome.status === 'succeeded'));
});

async function canonicalPlanFixture(t) {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '套餐远章规划', brief: '本机真实 HTTP 与旧计划读取协议验收，不调用真实模型。', genres: ['悬疑'] });
  const initial = store.createJob(project.id, 8, { inceptionMode: 'legacy' });
  assert.equal((await new ChapterWorker(store, new FixtureProvider()).run(project.id, initial.id)).status, 'completed');
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy' }), lease = store.claimJob(project.id, job.id, 60000);
  const current = store.getProject(project.id), canon = store.getCanon(project.id), plan = store.getRunPlan(project.id, job.id);
  const context = planningContext(current, canon, [], 9, plan);
  const firstChapter = plan.nodes.find(node => node.kind === 'chapter' && node.chapter === 1);
  const oldScene = plan.nodes.find(node => node.kind === 'scene' && node.parentId === firstChapter.id);
  assert.equal(context.planning.existingOutline.nodes.some(node => node.id === oldScene.id), false);
  const scope = store.beginCanonReadScope(lease, { operation: 'plan', chapter: 9, canonRevision: canon.revision,
    policyHash: current.policyHash, planRevision: plan.revision, seed: context.canon.entries,
    inputHash: hashText(JSON.stringify({ operation: 'plan', context })) });
  context.retrieval = retrievalContext(scope, canon.entries.length);
  const proposed = await new FixtureProvider().plan(context, new AbortController().signal);
  proposed.links.push({ from: oldScene.id, to: proposed.nodes.find(node => node.kind === 'scene').id, relation: 'setup-payoff' });
  return { store, project, job, lease, plan, scope, context, oldScene, proposed, memory: createLiteraryCanonAccess(store, lease) };
}

test('ChatGPT namespace consumes an actual remote plan page in a later HTTP turn before saving the referenced plan', async t => {
  const f = await canonicalPlanFixture(t), auth = authFixture(); let searched;
  const server = await loopback(t, (entry, response, index) => {
    assert.equal(entry.body.tools[0].type, 'namespace'); assert.equal(entry.body.tools[0].name, 'novel');
    assert.deepEqual(entry.body.tools[0].tools.map(item => item.name).sort(), ['read_canon_source', 'read_context', 'search_canon', 'search_network', 'search_plan', 'submit_plan']);
    for (const item of entry.body.input.filter(item => item.type === 'function_call')) assert.equal(item.namespace, 'novel');
    if (index === 0) return tool(response, 'read_context', {});
    if (index === 1) {
      const payload = JSON.parse(entry.body.input.filter(item => item.type === 'function_call_output').at(-1).output);
      assert.equal(payload.context.planning.planRevision, f.plan.revision);
      assert.equal(f.store.getCanonReadManifest(f.project.id, f.scope.id).reads.length, 0);
      // Both calls originate in one model response: the old plan is read, but
      // this submission must still be refused until the next actual HTTP turn.
      return toolBatch(response, [{ name: 'search_plan', args: { nodeIds: [f.oldScene.id] } }, { name: 'submit_plan', args: f.proposed }]);
    }
    assert.equal(index, 2);
    const outputs = entry.body.input.filter(item => item.type === 'function_call_output');
    searched = JSON.parse(outputs.find(item => item.call_id === 'call_batch_search_plan').output);
    assert.match(outputs.find(item => item.call_id === 'call_batch_submit_plan').output, /下一模型轮/);
    assert.equal(searched.plan.revision, f.plan.revision);
    assert.deepEqual(searched.plan.nodes.map(node => node.kind), ['book', 'volume', 'chapter', 'scene']);
    assert.deepEqual(searched.plan.nodes.at(-1), f.oldScene);
    assert.deepEqual(searched.entries, []);
    const manifest = f.store.getCanonReadManifest(f.project.id, f.scope.id);
    assert.equal(manifest.reads.length, 1); assert.equal(manifest.reads[0].resultHash, searched.resultHash);
    assert.deepEqual(manifest.planNodes, searched.plan.nodes);
    return tool(response, 'submit_plan', f.proposed);
  });
  const c = connect(auth, server);
  const result = await new PiLiteraryProvider({ ...c.connection, memory: f.memory }).plan(f.context, new AbortController().signal);
  await c.connection.drain(); server.verify(); assert.deepEqual(result, f.proposed); assert.equal(server.requests.length, 3);
  const manifest = f.store.getCanonReadManifest(f.project.id, f.scope.id);
  const merged = mergePlanExpansion(f.context, result, f.plan, manifest.entries, manifest.assertions, manifest.planNodes);
  const saved = f.store.savePlan(f.lease, { ...merged, baseCanonRevision: f.context.canon.revision, expectedRevision: f.plan.revision }, f.scope.id);
  assert.deepEqual(saved.nodes.slice(0, f.plan.nodes.length), f.plan.nodes);
  assert.ok(saved.links.some(link => link.from === f.oldScene.id && link.to.endsWith(f.proposed.links[0].to)));
  assert.equal(f.store.getCanonReadManifest(f.project.id, f.scope.id).scope.sealed, true);
  assert.ok(c.outcomes.every(item => item.outcome.status === 'succeeded'));
});

for (const field of ['namespace', 'doneNamespace', 'completedNamespace']) test(`ChatGPT rejects search_plan with unrelated ${field} before any durable plan read`, async t => {
  const f = await canonicalPlanFixture(t), auth = authFixture();
  const server = await loopback(t, (_entry, response, index) => index === 0 ? tool(response, 'read_context', {}) :
    tool(response, 'search_plan', { nodeIds: [f.oldScene.id] }, { [field]: 'shell' }));
  const c = connect(auth, server);
  await assert.rejects(new PiLiteraryProvider({ ...c.connection, memory: f.memory }).plan(f.context, new AbortController().signal));
  await c.connection.drain(); server.verify(); assert.equal(server.requests.length, 2);
  assert.equal(c.outcomes.at(-1).outcome.errorCode, 'PROTOCOL_ERROR');
  assert.equal(f.store.getCanonReadManifest(f.project.id, f.scope.id).reads.length, 0);
  assert.deepEqual(f.store.getActivePlan(f.project.id), f.plan);
});

for (const name of ['search_canon', 'read_canon_source']) test(`ChatGPT rejects ${name} under an unrelated namespace before canonical reads`, async t => {
  const f = await canonicalReviewFixture(t), auth = authFixture();
  const server = await loopback(t, (_entry, response, index) => index === 0 ? tool(response, 'read_context', {}) :
    tool(response, name, name === 'search_canon' ? { query: '账本' } : { revisionId: f.accepted.candidateId, start: 0, limit: 16 }, { namespace: 'shell' }));
  const c = connect(auth, server);
  await assert.rejects(new PiLiteraryProvider({ ...c.connection, memory: f.memory }).review(f.context, f.candidate, 'continuity', new AbortController().signal));
  await c.connection.drain(); server.verify(); assert.equal(server.requests.length, 2);
  assert.equal(c.outcomes.at(-1).outcome.errorCode, 'PROTOCOL_ERROR'); assert.equal(f.store.getCanonReadManifest(f.context.project.id, f.scope.id).reads.length, 0);
});

test('logout cancels an active model stream, releases credentials and settles its reserved request', async t => {
  const auth = authFixture(); const arrived = deferred(); const settled = deferred();
  const server = await loopback(t, (_entry, response) => { start(response); arrived.resolve(); });
  const c = connect(auth, server, { after: async () => { await pause(25); settled.resolve(); } });
  const drafting = new PiLiteraryProvider(c.connection).draft(context(), new AbortController().signal);
  const rejected = assert.rejects(drafting);
  await arrived.promise;
  await auth.service.logout(registrationId);
  await rejected; await c.connection.drain(); await settled.promise;
  assert.equal(auth.state.registrations[0].credentials, null);
  assert.equal(c.outcomes.length, 1); assert.deepEqual(c.outcomes[0].outcome, { status: 'cancelled', errorCode: 'CANCELLED', usage: { status: 'unknown' } });
});

test('catalog timeout and logout abort ignored fetch without accepting its late result', async () => {
  const auth = authFixture(); const arrival = deferred(); const response = deferred();
  const catalog = listChatGptModels(auth.service, registrationId, { fetch: async () => { arrival.resolve(); return response.promise; } });
  const rejected = assert.rejects(catalog, error => error.code === 'CANCELLED');
  await arrival.promise; await auth.service.logout(registrationId); await rejected;
  response.resolve(Response.json({ models: [{ slug: 'late', display_name: '迟到', visibility: 'list' }] }));
  const b = authFixture();
  await assert.rejects(listChatGptModels(b.service, registrationId, { timeoutMs: 20, fetch: async () => new Promise(() => {}) }), error => error.code === 'TIMEOUT');
});

test('settlement failure prevents a successful terminal and stops further model requests', async t => {
  const auth = authFixture(); const server = await loopback(t, (_entry, response) => tool(response, 'read_context', {}));
  const c = connect(auth, server, { after: async () => { throw Error(secret); } });
  const provider = new PiLiteraryProvider(c.connection);
  await assert.rejects(provider.draft(context(), new AbortController().signal));
  await assert.rejects(c.connection.drain(), error => error.code === 'PROVIDER_ERROR');
  await assert.rejects(provider.draft(context(), new AbortController().signal));
  assert.equal(server.requests.length, 1); assert.equal(c.outcomes.length, 1); assert.equal(c.reservations.length, 1);
});

test('logout after inner completion but before authorization return cancels acceptance while retaining known usage', async t => {
  const auth = authFixture();
  const server = await loopback(t, (_entry, response) => tool(response, 'read_context', {}));
  const authorization = { useAccessToken(id, operation, signal) {
    return auth.service.useAccessToken(id, async (token, active) => {
      const result = await operation(token, active);
      await auth.service.logout(id);
      return result;
    }, signal);
  } };
  const c = connect({ service: authorization }, server);
  await assert.rejects(new PiLiteraryProvider(c.connection).draft(context(), new AbortController().signal));
  await c.connection.drain(); server.verify();
  assert.equal(server.requests.length, 1);
  assert.deepEqual(c.outcomes.map(item => item.outcome), [{ status: 'cancelled', errorCode: 'CANCELLED', usage: {
    status: 'known', inputTokens: 120, outputTokens: 37, cachedInputTokens: 41, reasoningTokens: 9 } }]);
});

for (const mismatch of [{ doneNamespace: 'shell' }, { completedNamespace: 'shell' }]) {
  test(`a namespace changed at ${Object.keys(mismatch)[0]} rejects buffered submit content`, async t => {
    const auth = authFixture();
    const server = await loopback(t, (_entry, response, index) => tool(response, index ? 'submit_text' : 'read_context',
      index ? { text: 'must never accept' } : {}, index ? mismatch : {}));
    const c = connect(auth, server);
    await assert.rejects(new PiLiteraryProvider(c.connection).draft(context(), new AbortController().signal));
    await c.connection.drain(); server.verify();
    assert.equal(server.requests.length, 2); assert.equal(c.outcomes[1].outcome.errorCode, 'PROTOCOL_ERROR');
  });
}

function writingSession(store, auth, server) {
  return createChatGptWritingSession(store, { id: 'chatgpt-session', registrationId, modelId: 'fixture-model' }, auth.service, {
    timeoutMs: 10_000,
    createTransport(profile, accessToken, options) {
      assert.equal(profile.baseUrl, 'https://api.openai.com/v1');
      assert.equal(options.requestPolicy, 'chatgpt-plan');
      return createApiConnection({ ...profile, baseUrl: server.baseUrl }, accessToken, options);
    },
  });
}

test('ChatGPT default writing session designs, plans and commits a chapter through sixteen namespaced HTTP requests', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '套餐默认开书', brief: 'ORIGINAL_BRIEF_CANARY_本机合成协议验收，不调用真实账号或评价文学质量。', genres: ['悬疑'] });
  const job = store.createJob(project.id, 1), auth = authFixture(), operations = [];
  const server = await loopback(t, async (entry, response, index) => {
    assert.equal(entry.headers.authorization, `Bearer ${secret}`); assert.equal(entry.url, '/v1/responses');
    assert.ok(index < 16, 'Four design stages, planning, drafting and two reviews each read then submit');
    assert.equal(entry.body.tools[0].type, 'namespace'); assert.equal(entry.body.tools[0].name, 'novel');
    const advertised = entry.body.tools[0].tools.map(item => item.name).sort();
    if (index < 8) assert.deepEqual(advertised, ['read_context', 'submit_design']);
    else assert.ok(!advertised.includes('submit_design'));
    for (const item of entry.body.input.filter(item => item.type === 'function_call')) assert.equal(item.namespace, 'novel');
    if (index % 2 === 0) {
      assert.deepEqual(entry.body.input.filter(item => item.type === 'function_call' || item.type === 'function_call_output'), [], 'Each operation starts with a fresh tool transcript');
      return tool(response, 'read_context', {});
    }
    const payload = JSON.parse(entry.body.input.find(item => item.type === 'function_call_output').output);
    assert.equal(payload.context.project.id, project.id); assert.equal(store.listAccepted(project.id).length, 0);
    operations.push([payload.operation, payload.operation === 'design' ? payload.context.creation.stage : payload.kind ?? null]);
    if (payload.operation === 'design') return tool(response, 'submit_design', creationSubmission(payload.context));
    if (payload.operation === 'plan') return tool(response, 'submit_plan', await new FixtureProvider().plan(payload.context, new AbortController().signal));
    if (payload.operation === 'draft') {
      const transcript = JSON.stringify(entry.body);
      for (const authorOnly of ['AUTHOR_SECRET_', 'FUTURE_ENDING_', 'ORIGINAL_BRIEF_CANARY_']) assert.equal(transcript.includes(authorOnly), false);
      return tool(response, 'submit_text', { text: manuscript });
    }
    assert.equal(payload.operation, 'review');
    const candidate = payload.candidate;
    return tool(response, 'submit_review', { status: 'pass', issues: [], summary: '手写夹具，仅验证套餐端到端流程。',
      ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [{ id: 'key-holder', layer: 'fact', subject: '铜钥匙', value: '林舟持有',
        evidence: [{ revisionId: candidate.id, start: 0, end: [...candidate.text].length, quote: candidate.text }] }], remove: [] }, network: { operations: [] } } } : {}),
    });
  });
  const session = writingSession(store, auth, server), result = await session.worker.run(project.id, job.id);
  await session.drain(); server.verify();
  const requests = store.listModelRequests(project.id, job.id);
  assert.equal(result.status, 'completed', JSON.stringify({ reason: result.reason, httpRequests: server.requests.length, outcomes: requests.map(request => request.outcome) }));
  assert.equal(server.requests.length, 16); assert.equal(requests.length, 16);
  assert.deepEqual(operations, [['design', 'direction'], ['design', 'foundation'], ['design', 'architecture'], ['design', 'review'], ['plan', null], ['draft', null], ['review', 'continuity'], ['review', 'state']]);
  const creation = store.getProjectCreation(project.id); assert.equal(creation.status, 'ready'); assert.equal(creation.materials.length, 3);
  assert.deepEqual(store.getRunPlan(project.id, job.id).creationRef, store.getJobCreation(project.id, job.id).design);
  assert.equal(store.listAccepted(project.id).length, 1); assert.equal(store.listAccepted(project.id)[0].text, manuscript); assert.equal(store.getCanon(project.id).entries[0].value, '林舟持有');
  assert.ok(requests.every(request => request.status === 'settled' && request.connectionId === 'chatgpt-session' && request.modelId === 'fixture-model'));
  assert.deepEqual(requests.map(request => request.outcome), Array.from({ length: 16 }, () => ({ status: 'succeeded', errorCode: null, usage: {
    status: 'known', inputTokens: 120, outputTokens: 37, cachedInputTokens: 41, reasoningTokens: 9 } })));
  const bills = requests.map(request => store.getBillingRequest(request.id));
  assert.ok(bills.every(row => row.source === 'chatgpt' && row.mode === 'subscription' && row.cost.status === 'unknown' && row.cost.amount === null));
  assert.deepEqual(bills.map(row => row.activity.operation), operations.flatMap(([operation]) => [operation, operation]));
  assert.deepEqual(bills.slice(0, 8).map(row => row.activity.creationStage), ['direction', 'foundation', 'architecture', 'review'].flatMap(stage => [stage, stage]));
  assert.deepEqual(bills.slice(-4).map(row => row.activity.checkKind), ['continuity', 'continuity', 'state', 'state']);
  assert.equal(store.listBillingRequests().summary.subscriptionRequests, 16);
  assert.deepEqual(store.getModelUsage(project.id, job.id), { totalRequests: 16, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 1920, knownOutputTokens: 592 });
  assert.equal(JSON.stringify({ requests, events: store.getEvents(project.id, job.id) }).includes(secret), false);
});

test('ChatGPT default creation request budget stops after one settled context read without saving material', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '套餐开书预算', brief: '第一次读取后不得超预算继续设计。', genres: ['机制'] });
  const job = store.createJob(project.id, 1), auth = authFixture();
  store.setModelBudget(project.id, job.id, { maxRequests: 1, unknownUsagePolicy: 'stop' });
  const server = await loopback(t, (_entry, response) => { auth.advance(3_600_000); tool(response, 'read_context', {}); });
  const session = writingSession(store, auth, server), result = await session.worker.run(project.id, job.id);
  await session.drain(); server.verify();
  assert.equal(result.status, 'blocked'); assert.equal(result.reason, 'model-request-limit');
  assert.equal(server.requests.length, 1); assert.equal(auth.calls.length, 0);
  const state = store.getProjectCreation(project.id); assert.equal(state.status, 'pending'); assert.equal(state.stage, 'direction'); assert.deepEqual(state.materials, []);
  assert.equal(store.getRunPlan(project.id, job.id), null); assert.deepEqual(store.listAccepted(project.id), []);
  const requests = store.listModelRequests(project.id, job.id); assert.equal(requests.length, 1); assert.equal(requests[0].status, 'settled');
  assert.deepEqual(requests[0].outcome, { status: 'succeeded', errorCode: null, usage: { status: 'known', inputTokens: 120, outputTokens: 37, cachedInputTokens: 41, reasoningTokens: 9 } });
  assert.deepEqual(store.getModelUsage(project.id, job.id), { totalRequests: 1, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 120, knownOutputTokens: 37 });
  const bill = store.getBillingRequest(requests[0].id); assert.equal(bill.source, 'chatgpt'); assert.equal(bill.mode, 'subscription');
  assert.deepEqual(bill.activity, { operation: 'design', creationStage: 'direction' }); assert.equal(bill.cost.status, 'unknown'); assert.equal(bill.cost.amount, null);
});

for (const field of ['namespace', 'doneNamespace', 'completedNamespace']) test(`ChatGPT rejects submit_design with unrelated ${field} before persisting design material`, async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '套餐开书命名空间', brief: '异命名空间的合法设计仍不得提交。', genres: ['机制'] });
  const job = store.createJob(project.id, 1), auth = authFixture();
  const server = await loopback(t, (entry, response, index) => {
    if (index === 0) return tool(response, 'read_context', {});
    assert.equal(index, 1);
    const payload = JSON.parse(entry.body.input.find(item => item.type === 'function_call_output').output);
    return tool(response, 'submit_design', creationSubmission(payload.context), { [field]: 'shell' });
  });
  const session = writingSession(store, auth, server), result = await session.worker.run(project.id, job.id);
  await session.drain(); server.verify();
  assert.equal(result.status, 'blocked'); assert.equal(server.requests.length, 2);
  const outcome = store.listModelRequests(project.id, job.id).at(-1).outcome;
  assert.equal(outcome.status, 'failed'); assert.equal(outcome.errorCode, 'PROTOCOL_ERROR');
  assert.deepEqual(outcome.usage, field === 'completedNamespace'
    ? { status: 'known', inputTokens: 120, outputTokens: 37, cachedInputTokens: 41, reasoningTokens: 9 }
    : { status: 'unknown' });
  const state = store.getProjectCreation(project.id); assert.equal(state.status, 'pending'); assert.equal(state.stage, 'direction'); assert.deepEqual(state.materials, []);
  assert.equal(store.getRunPlan(project.id, job.id), null); assert.deepEqual(store.listAccepted(project.id), []);
});

test('ChatGPT writing session commits one chapter with automatic planning, eight namespace HTTP calls and a matching SQLite ledger', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '套餐验收', brief: '离线真实HTTP与账本联合验证。', genres: ['悬疑'] });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy' }); const auth = authFixture(); const operations = [];
  const server = await loopback(t, async (entry, response, index) => {
    assert.equal(entry.headers.authorization, `Bearer ${secret}`);
    assert.ok(index < 8);
    assert.deepEqual(entry.body.tools[0].tools.map(item => item.name).sort(), ['read_canon_source', 'read_context', 'search_canon', ...(index < 2 || index >= 4 ? ['search_network'] : []), ...(index < 2 ? ['search_plan'] : []), ['submit_plan', 'submit_text', 'submit_review', 'submit_review'][Math.floor(index / 2)]]);
    if (index % 2 === 0) return tool(response, 'read_context', {});
    const payload = JSON.parse(entry.body.input.find(item => item.type === 'function_call_output').output);
    assert.equal(payload.context.project.id, project.id); operations.push([payload.operation, payload.kind ?? null]);
    assert.equal(store.listAccepted(project.id).length, 0);
    if (payload.operation === 'plan') return tool(response, 'submit_plan', await new FixtureProvider().plan(payload.context, new AbortController().signal));
    if (payload.operation === 'draft') return tool(response, 'submit_text', { text: manuscript });
    const c = payload.candidate;
    tool(response, 'submit_review', { status: 'pass', issues: [], summary: '离线协议夹具，未评价文学质量。',
      ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [{ id: 'key-holder', layer: 'fact', subject: '铜钥匙', value: '林舟持有',
        evidence: [{ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text }] }], remove: [] }, network: { operations: [] } } } : {}),
    });
  });
  const session = writingSession(store, auth, server);
  const result = await session.worker.run(project.id, job.id); await session.drain(); server.verify();
  assert.equal(result.status, 'completed'); assert.equal(server.requests.length, 8);
  assert.deepEqual(operations, [['plan', null], ['draft', null], ['review', 'continuity'], ['review', 'state']]);
  assert.equal(store.listAccepted(project.id)[0].text, manuscript);
  assert.equal(store.getCanon(project.id).entries[0].value, '林舟持有');
  const requests = store.listModelRequests(project.id, job.id);
  assert.equal(requests.length, 8);
  assert.ok(requests.every(request => request.status === 'settled' && request.connectionId === 'chatgpt-session' && request.modelId === 'fixture-model'));
  const bills = requests.map(request => store.getBillingRequest(request.id));
  assert.ok(bills.every(row => row.source === 'chatgpt' && row.mode === 'subscription' && row.cost.amount === null));
  assert.deepEqual(bills.map(row => row.activity.operation), ['plan', 'plan', 'draft', 'draft', 'review', 'review', 'review', 'review']);
  assert.equal(store.listBillingRequests().summary.subscriptionRequests, 8);
  assert.deepEqual(requests.map(request => request.outcome), Array.from({ length: 8 }, () => ({ status: 'succeeded', errorCode: null, usage: {
    status: 'known', inputTokens: 120, outputTokens: 37, cachedInputTokens: 41, reasoningTokens: 9 } })));
  assert.deepEqual(store.getModelUsage(project.id, job.id), { totalRequests: 8, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 960, knownOutputTokens: 296 });
  assert.equal(JSON.stringify({ requests, events: store.getEvents(project.id, job.id) }).includes(secret), false);
});

test('ChatGPT writing session request budget stops the next token check and model HTTP', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '套餐预算', brief: '预算验收', genres: ['悬疑'] }); const job = store.createJob(project.id, 1, { inceptionMode: 'legacy' });
  store.setModelBudget(project.id, job.id, { maxRequests: 1, unknownUsagePolicy: 'stop' });
  const auth = authFixture();
  const server = await loopback(t, (_entry, response) => { auth.advance(3_600_000); tool(response, 'read_context', {}); });
  const session = writingSession(store, auth, server);
  const result = await session.worker.run(project.id, job.id); await session.drain(); server.verify();
  assert.equal(result.status, 'blocked'); assert.equal(result.reason, 'model-request-limit');
  assert.equal(server.requests.length, 1); assert.equal(auth.calls.length, 0);
  assert.deepEqual(store.listAccepted(project.id), []); assert.equal(store.getJob(project.id, job.id).candidateId, null);
  assert.deepEqual(store.getModelUsage(project.id, job.id), { totalRequests: 1, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 120, knownOutputTokens: 37 });
});

test('ChatGPT namespace carries replan and staged replacement through real Pi, HTTP and the durable session ledger', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '套餐修订', brief: '离线套餐线路协议检查。', genres: ['悬疑'] });
  const seed = store.createJob(project.id, 1, { inceptionMode: 'legacy' });
  assert.equal((await new ChapterWorker(store, new FixtureProvider()).run(project.id, seed.id)).status, 'completed');
  const original = store.listAccepted(project.id)[0], originalPlan = store.getActivePlan(project.id);
  const job = store.createRevisionJob(project.id, { chapter: 1, expectedCandidateId: original.candidateId, instruction: '将第一章改为铜钥匙场景。', replacementText: manuscript });
  const auth = authFixture(), operations = [];
  const server = await loopback(t, async (entry, response, index) => {
    assert.deepEqual(store.listAccepted(project.id), [original]); assert.deepEqual(store.getActivePlan(project.id), originalPlan);
    assert.equal(entry.body.tools[0].type, 'namespace'); assert.equal(entry.body.tools[0].name, 'novel');
    if (index % 2 === 0) return tool(response, 'read_context', {});
    const payload = JSON.parse(entry.body.input.find(item => item.type === 'function_call_output').output);
    assert.equal(payload.context.revision.original.candidateId, original.candidateId); operations.push(payload.operation);
    if (payload.operation === 'replan') {
      assert.deepEqual(entry.body.tools[0].tools.map(item => item.name).sort(), ['read_canon_source', 'read_context', 'search_canon', 'search_network', 'submit_replan']);
      return tool(response, 'submit_replan', await new FixtureProvider().replan(payload.context, new AbortController().signal));
    }
    assert.equal(payload.candidate.text, manuscript);
    tool(response, 'submit_review', { status: 'pass', issues: [], summary: '离线重新检查', ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) });
  });
  const session = writingSession(store, auth, server);
  assert.equal((await session.worker.run(project.id, job.id)).status, 'completed'); await session.drain(); server.verify();
  assert.deepEqual(operations, ['replan', 'review', 'review']); assert.equal(server.requests.length, 6);
  assert.equal(store.listAccepted(project.id)[0].text, manuscript); assert.notEqual(store.listAccepted(project.id)[0].candidateId, original.candidateId);
  assert.deepEqual(store.getModelUsage(project.id, job.id), { totalRequests: 6, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 720, knownOutputTokens: 222 });
});

test('ChatGPT writing session cancellation drains the active HTTP and ledger without accepting a candidate', async t => {
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const project = store.createProject({ title: '套餐取消', brief: '取消验收', genres: ['悬疑'] }); const job = store.createJob(project.id, 1, { inceptionMode: 'legacy' });
  const auth = authFixture(); const arrived = deferred(); const stop = new AbortController();
  const server = await loopback(t, (_entry, response) => { start(response); arrived.resolve(); });
  const session = writingSession(store, auth, server);
  const running = session.worker.run(project.id, job.id, { signal: stop.signal });
  await arrived.promise; stop.abort();
  const result = await running; await session.drain(); server.verify();
  assert.equal(result.status, 'paused'); assert.equal(server.requests.length, 1);
  assert.deepEqual(store.listAccepted(project.id), []); assert.equal(store.getJob(project.id, job.id).candidateId, null);
  assert.deepEqual(store.listModelRequests(project.id, job.id).map(request => request.outcome), [{ status: 'cancelled', errorCode: 'CANCELLED', usage: { status: 'unknown' } }]);
  assert.deepEqual(store.getModelUsage(project.id, job.id), { totalRequests: 1, pendingRequests: 0, unknownRequests: 1, knownInputTokens: 0, knownOutputTokens: 0 });
});

test('ChatGPT namespace search_network must reach the next actual HTTP turn before a bound v3 identity amendment is accepted', async t => {
  const f = networkFixture.fixture(t, 2), history = networkFixture.seed(f), auth = authFixture();
  const candidate = networkFixture.candidate(f, '邮差沈澄说明：“小舟是我的旧称，医生沈澄没有这个称呼。”');
  const readScope = networkFixture.scope(f), run = f.store.getRunSnapshot(f.p.id, f.job.id);
  const reviewContext = { project: run.project, canon: run.canon, chapter: candidate.chapter, previousChapters: [], retrieval: retrievalContext(readScope, run.canon.entries.length) };
  const premature = { status: 'pass', issues: [], summary: '同轮未消费的提案必须被拒绝。', proposedDelta: networkFixture.envelope([
    networkFixture.amend(candidate, history.courier, { ...history.courier.content, aliases: ['小舟'] }),
  ]) };
  let networkPage, originalWindow, returnedCourier, proposal;
  const server = await loopback(t, (entry, response, index) => {
    assert.equal(entry.url, '/v1/responses'); assert.equal(entry.headers.authorization, `Bearer ${secret}`);
    assert.equal(entry.body.tools[0].type, 'namespace'); assert.equal(entry.body.tools[0].name, 'novel');
    assert.deepEqual(entry.body.tools[0].tools.map(item => item.name).sort(), ['read_canon_source', 'read_context', 'search_canon', 'search_network', 'submit_review']);
    for (const item of entry.body.input.filter(item => item.type === 'function_call')) assert.equal(item.namespace, 'novel');
    const outputs = entry.body.input.filter(item => item.type === 'function_call_output'); assert.ok(index < 4);
    if (index === 0) return tool(response, 'read_context', {});
    if (index === 1) {
      const received = JSON.parse(outputs.at(-1).output);
      assert.equal(received.context.retrieval.scopeId, readScope.id); assert.equal(received.context.retrieval.network.initialRecords, 0);
      return toolBatch(response, [{ name: 'search_network', args: { objectIds: [history.courier.id, history.link.id] } }, { name: 'submit_review', args: premature }]);
    }
    if (index === 2) {
      assert.match(outputs.find(item => item.call_id === 'call_batch_submit_review').output, /下一模型轮/);
      networkPage = JSON.parse(outputs.find(item => item.call_id === 'call_batch_search_network').output);
      assert.equal(networkPage.scopeId, readScope.id); assert.equal(networkPage.network.version, 1);
      returnedCourier = networkPage.network.items.find(item => item.record.id === history.courier.id).record;
      assert.deepEqual(networkFixture.target(returnedCourier), networkFixture.target(history.courier)); assert.equal(returnedCourier.version, 1);
      assert.deepEqual(returnedCourier.evidence, history.courier.evidence); assert.notEqual(returnedCourier.id, history.doctor.id);
      const link = networkPage.network.items.find(item => item.record.id === history.link.id);
      assert.equal(link.support.status, 'current'); assert.deepEqual(networkFixture.temporalTarget(link.support.interpretation), networkFixture.temporalTarget(history.assertion));
      assert.equal(link.support.interpretation.content.entry.holder, history.observer.id);
      assert.equal(networkFixture.manifest(f, readScope).reads[0].resultHash, networkPage.resultHash);
      assert.equal(f.store.getChecks(f.p.id, candidate.id).length, 0);
      const proof = returnedCourier.evidence[0]; assert.equal(proof.quote, history.quote); assert.notEqual(proof.start, history.c.text.indexOf(proof.quote));
      return tool(response, 'read_canon_source', { revisionId: proof.revisionId, start: proof.start, limit: proof.end - proof.start });
    }
    assert.equal(index, 3); originalWindow = JSON.parse(outputs.find(item => item.call_id === 'call_read_canon_source').output);
    const proof = returnedCourier.evidence[0]; assert.equal(originalWindow.text, proof.quote); assert.equal(originalWindow.textHash, history.c.textHash);
    assert.equal(originalWindow.revisionId, proof.revisionId); assert.equal(originalWindow.start, proof.start); assert.equal(originalWindow.end, proof.end);
    const operation = networkFixture.amend(candidate, returnedCourier, { ...returnedCourier.content, aliases: ['小舟'] });
    operation.evidence.push({ revisionId: originalWindow.revisionId, start: originalWindow.start, end: originalWindow.end, quote: originalWindow.text });
    proposal = { status: 'pass', issues: [], summary: '合成 namespace 报告，仅证明实际读取和提交链路。', proposedDelta: networkFixture.envelope([operation]) };
    return tool(response, 'submit_review', proposal);
  });
  const c = connect(auth, server);
  const result = await new PiLiteraryProvider({ ...c.connection, memory: createLiteraryCanonAccess(f.store, f.lease) })
    .review(reviewContext, candidate, 'state', new AbortController().signal);
  await c.connection.drain(); server.verify(); assert.deepEqual(result, proposal); assert.equal(server.requests.length, 4);
  assert.equal(c.reservations.length, 4); assert.equal(c.outcomes.length, 4); assert.ok(c.outcomes.every(item => item.outcome.status === 'succeeded'));
  const saved = f.store.recordCheck(f.lease, { ...networkFixture.report(f, candidate, 'state', result.proposedDelta), ...result }, readScope.id);
  f.store.recordCheck(f.lease, networkFixture.report(f, candidate, 'continuity'));
  f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: `network-chatgpt:${candidate.id}` });
  const received = networkFixture.manifest(f, readScope); assert.equal(received.scope.sealed, true);
  assert.deepEqual(received.networkRecords, networkPage.network.items.map(item => item.record));
  assert.deepEqual(received.reads.map(item => item.resultHash), [networkPage.resultHash, originalWindow.resultHash]);
  assert.equal(f.store.listCanonReadScopes(f.p.id, f.job.id).find(item => item.id === readScope.id).binding.id, saved.id);
  const updated = networkFixture.records(f).find(item => item.id === returnedCourier.id);
  assert.equal(updated.version, 2); assert.deepEqual(updated.previous, networkFixture.target(returnedCourier)); assert.deepEqual(updated.content.aliases, ['小舟']);
  assert.deepEqual(networkFixture.records(f, 1).find(item => item.id === returnedCourier.id), returnedCourier);
  assert.deepEqual(networkFixture.records(f).find(item => item.id === history.doctor.id).content.aliases, []);
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.p.id));
});
