import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { OpenRouterClient } from '../dist/agent/openrouter.js';
import { validateApiConnectionProfile } from '../dist/agent/api-connection.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { NovelStore } from '../dist/core/store.js';
import { startWorkbench } from '../dist/app/server.js';
const key = 'synthetic-openrouter-server-key';
const model = (pricing = { prompt: '0.000001', completion: '0.000003' }) => ({ id: 'fiction/model', name: '写作模型', context_length: 100000,
  architecture: { input_modalities: ['text'], output_modalities: ['text'] }, supported_parameters: ['tools'],
  top_provider: { context_length: 100000, max_completion_tokens: 12000 }, pricing });
const custom = { protocol: 'openai-completions', baseUrl: 'https://custom.invalid/v1', modelId: 'fiction/model' };
function vault() { const secrets = new Map(); return {
  async protect(value, scope) { const id = randomUUID(); secrets.set(id, { value, scope }); return id; },
  async unprotect(id, scope) { const data = secrets.get(id); assert.equal(data.scope, scope); return data.value; },
}; }
async function fixture(t) {
  const requests = []; let directory = { data: [model()] }, response = { status: 200, value: { data: { id: 'gen-fixture', total_cost: '0.01234567890123456789', model: 'actual/model', provider_name: 'fixture-provider' } } };
  let directoryStatus = 200, nextHold;
  const remote = createServer((req, res) => {
    requests.push({ path: req.url, auth: req.headers.authorization, method: req.method });
    const isDirectory = req.url === '/api/v1/models/user';
    assert.ok(isDirectory || req.url.startsWith('/api/v1/generation?id='));
    if (nextHold) { const capture = nextHold; nextHold = undefined; res.once('close', capture.closed); capture.entered(); return; }
    res.writeHead(isDirectory ? directoryStatus : response.status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(isDirectory ? directory : response.value));
  });
  await new Promise(resolve => remote.listen(0, '127.0.0.1', resolve));
  const remoteUrl = `http://127.0.0.1:${remote.address().port}`;
  const client = new OpenRouterClient({ fetch: (input, options) => {
    const url = new URL(input); assert.equal(url.origin, 'https://openrouter.ai'); assert.equal(options.redirect, 'manual');
    return fetch(remoteUrl + url.pathname + url.search, options);
  } });
  const store = new NovelStore(':memory:'), connections = new ConnectionStore(':memory:', { vault: vault(), openrouter: client });
  const app = await startWorkbench({ store, connections, port: 0, allowFixture: true });
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  t.after(async () => { await app.close(); connections.close(); store.close(); remote.closeAllConnections(); await new Promise(resolve => remote.close(resolve)); });
  return { store, connections, requests, app, setDirectory(value, status = 200) { directory = value; directoryStatus = status; }, setGeneration(value, status = 200) { response = { value, status }; },
    holdNext() { let entered, closed; const waiting = { entered: new Promise(resolve => { entered = resolve; }), closed: new Promise(resolve => { closed = resolve; }) }; nextHold = { entered, closed }; return waiting; },
    async api(path, method = 'GET', input, signal) {
      const res = await fetch(app.url + path, { method, signal, headers: { 'X-Novel-Session': token, ...(input !== undefined ? { 'Content-Type': 'application/json' } : {}) }, ...(input !== undefined ? { body: JSON.stringify(input) } : {}) });
      const text = await res.text(); assert.equal(text.includes(key), false); return { status: res.status, value: JSON.parse(text) };
    },
    async add() { const result = await this.api('/api/openrouter/connections', 'POST', { apiKey: key, modelId: 'fiction/model' }); assert.equal(result.status, 200); return result.value.connection; },
  };
}
function request(f, connection, options = {}) {
  const p = f.store.createProject({ title: '费用测试', genres: ['悬疑'], brief: '检查账目不改变小说。' });
  const job = f.store.createJob(p.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' });
  const lease = f.store.claimJob(p.id, job.id, 300000);
  const req = f.store.beginModelRequest(lease, { connectionId: connection.id, modelId: connection.profile.modelId, protocol: connection.profile.protocol,
    billing: { source: 'openrouter', mode: 'api', displayName: connection.displayName, revision: connection.revision, pricing: connection.profile.pricing, activity: { operation: 'draft' } } });
  if (options.generation !== false) f.store.recordModelBillingObservation(lease, req.id, { source: 'response-header', generationId: options.generation ?? 'gen-fixture' });
  if (!options.pending) f.store.finishModelRequest(lease, req.id, { status: options.failed ? 'failed' : 'succeeded', errorCode: options.failed ? 'NETWORK' : null,
    usage: { status: 'known', inputTokens: 100, outputTokens: 30, cachedInputTokens: 0, reasoningTokens: 0 } });
  f.store.cancelJob(p.id, job.id);
  return { p, req, lease };
}

test('OpenRouter settings API validates account directory and host quote, retains an omitted key, and clears preset on custom conversion', async t => {
  const f = await fixture(t);
  const catalog = await f.api('/api/openrouter/models', 'POST', { apiKey: key });
  assert.equal(catalog.status, 200); assert.equal(catalog.value.source, 'user'); assert.equal(catalog.value.models[0].id, 'fiction/model');
  const changedPricing = { prompt: '0.000009', completion: '0.000011', conditional: { minimum: '0.0001' } }; f.setDirectory({ data: [model(changedPricing)] });
  const connection = await f.add(); assert.equal(f.requests.length, 2);
  assert.equal(connection.profile.preset, 'openrouter'); assert.equal(connection.profile.baseUrl, 'https://openrouter.ai/api/v1');
  assert.deepEqual(connection.profile.pricing.pricing, changedPricing);
  const edited = await f.api('/api/openrouter/connections', 'POST', { id: connection.id, modelId: 'fiction/model', displayName: '自用 OpenRouter' });
  assert.equal(edited.status, 200); assert.equal(edited.value.connection.revision, 2); assert.equal((await f.connections.getResolved(connection.id)).apiKey, key);
  assert.equal((await f.api('/api/openrouter/models', 'POST', { connectionId: connection.id })).status, 200);
  const listed = await f.api('/api/connections'); assert.equal(listed.value.connections[0].kind, 'api'); assert.equal(listed.value.connections[0].profile.preset, 'openrouter');
  f.setDirectory({ error: { message: key } }, 401);
  const failed = await f.api('/api/openrouter/connections', 'POST', { id: connection.id, modelId: 'fiction/model', displayName: '失败编辑' });
  assert.equal(failed.value.error.code, 'OPENROUTER_AUTH_REQUIRED'); assert.equal(f.connections.get(connection.id).revision, 2);
  const converted = await f.api('/api/connections', 'POST', { id: connection.id, displayName: '自定义', profile: custom });
  assert.equal(converted.status, 200); assert.equal(converted.value.connection.profile.preset, undefined); assert.equal(converted.value.connection.profile.pricing, undefined);
  const before = f.requests.length;
  assert.equal((await f.api('/api/openrouter/models', 'POST', { connectionId: connection.id })).status, 400);
  assert.equal((await f.api('/api/openrouter/connections', 'POST', { id: connection.id, modelId: 'fiction/model' })).status, 400);
  assert.equal(f.requests.length, before); assert.ok(f.requests.every(req => req.method === 'GET' && req.auth === 'Bearer ' + key));
});

test('OpenRouter client disconnect and workbench shutdown cancel directory, save and reconciliation reads promptly', async t => {
  const f = await fixture(t), connection = await f.add(), { req } = request(f, connection);
  const bounded = async promise => { let timer; try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error('Cancellation was not prompt')), 2000); })]); } finally { clearTimeout(timer); } };
  for (const path of ['/api/openrouter/models', '/api/openrouter/connections']) {
    const waiting = f.holdNext(), controller = new AbortController();
    const result = f.api(path, 'POST', { apiKey: key, ...(path.endsWith('connections') ? { modelId: 'fiction/model' } : {}) }, controller.signal).catch(error => error);
    await bounded(waiting.entered); controller.abort(); await result; await bounded(waiting.closed);
    assert.equal(f.connections.list().length, 1);
  }
  const prior = f.store.getBillingRequest(req.id), waiting = f.holdNext();
  const result = f.api(`/api/billing/requests/${req.id}/reconcile`, 'POST', {}).catch(error => error);
  await bounded(waiting.entered); await bounded(f.app.close()); await result; await bounded(waiting.closed);
  assert.deepEqual(f.store.getBillingRequest(req.id), prior);
});

test('OpenRouter save cancellation during credential encryption prevents its local commit', async () => {
  let entered, release;
  const encrypting = new Promise(resolve => { entered = resolve; }), held = new Promise(resolve => { release = resolve; });
  const connections = new ConnectionStore(':memory:', { vault: { async protect() { entered(); await held; return 'ciphertext'; }, async unprotect() { throw Error('unused'); } },
    openrouter: new OpenRouterClient({ fetch: async () => Response.json({ data: [model()] }) }) });
  try {
    const controller = new AbortController();
    const saving = connections.upsertOpenRouter({ modelId: 'fiction/model', apiKey: key }, controller.signal);
    await encrypting; controller.abort(); release();
    await assert.rejects(saving, { code: 'OPENROUTER_CANCELLED' }); assert.equal(connections.list().length, 0);
  } finally { connections.close(); }
});

test('OpenRouter settings rejects caller prices, base URLs, wrong protocol and unavailable models without saving', async t => {
  const f = await fixture(t), connection = await f.add(), { id, ...profile } = connection.profile;
  assert.throws(() => validateApiConnectionProfile({ ...connection.profile, baseUrl: 'https://elsewhere.invalid' }), { code: 'INVALID_CONNECTION' });
  assert.throws(() => validateApiConnectionProfile({ ...connection.profile, protocol: 'openai-responses' }), { code: 'INVALID_CONNECTION' });
  assert.throws(() => validateApiConnectionProfile({ ...connection.profile, modelId: 'different/model' }), { code: 'INVALID_CONNECTION' });
  for (const input of [{ modelId: 'fiction/model', apiKey: key, baseUrl: 'https://elsewhere.invalid' }, { modelId: 'fiction/model', apiKey: key, pricing: profile.pricing }])
    assert.equal((await f.api('/api/openrouter/connections', 'POST', input)).status, 400);
  assert.equal((await f.api('/api/connections', 'POST', { displayName: '伪装', profile, apiKey: key })).status, 400);
  f.setDirectory({ data: [] }); const missing = await f.api('/api/openrouter/connections', 'POST', { id: connection.id, modelId: 'fiction/model' });
  assert.equal(missing.value.error.code, 'OPENROUTER_MODEL_UNAVAILABLE'); assert.equal(f.connections.get(connection.id).revision, 1);
  assert.equal(f.connections.list().length, 1);
});

test('billing HTTP query, detail and reconciliation use only the stored generation and credential revision, with exact idempotent money', async t => {
  const f = await fixture(t), connection = await f.add(), { p, req } = request(f, connection, { failed: true });
  const path = `/api/billing/requests/${req.id}`;
  let detail = await f.api(path); assert.equal(detail.status, 200); assert.deepEqual(detail.value.reconciliation, { eligible: true, reason: null });
  const before = f.requests.length;
  assert.equal((await f.api(path + '/reconcile', 'POST', { generationId: 'gen-forged' })).status, 400); assert.equal(f.requests.length, before);
  detail = await f.api(path + '/reconcile', 'POST', {}); assert.equal(detail.status, 200); assert.equal(detail.value.request.cost.status, 'actual');
  assert.equal(detail.value.request.cost.amount, '0.01234567890123456789'); assert.equal(detail.value.request.status, 'failed');
  assert.equal(detail.value.request.actualModel, 'actual/model'); assert.equal(f.requests.at(-1).path, '/api/v1/generation?id=gen-fixture');
  const observed = detail.value.request.observationCount;
  assert.equal((await f.api(path + '/reconcile', 'POST', {})).value.request.observationCount, observed);
  const page = await f.api(`/api/billing?projectId=${p.id}&source=openrouter&operation=draft&limit=1`);
  assert.equal(page.status, 200); assert.equal(page.value.rows.length, 1); assert.equal(page.value.summary.actualUSD, '0.01234567890123456789');
  assert.equal(page.value.summary.failedRequests, 1); assert.equal(page.value.rows[0].observations, undefined);
  assert.equal((await f.api('/api/billing?source=unknown')).status, 400);
  assert.equal((await f.api('/api/billing?limit=1&limit=2')).status, 400);
  assert.equal((await f.api('/api/billing?limit=-1')).status, 400);
  assert.equal((await f.api('/api/billing?cursor=invalid')).value.error.code, 'INVALID_BILLING_CURSOR');
  assert.equal((await f.api('/api/billing/requests/missing')).status, 404);
  assert.equal((await f.api('/api/openrouter/connections', 'POST', { id: connection.id, modelId: 'fiction/model', displayName: '新版本' })).status, 200);
  detail = await f.api(path); assert.deepEqual(detail.value.reconciliation, { eligible: false, reason: 'connection-changed' });
  const unchanged = f.requests.length;
  assert.equal((await f.api(path + '/reconcile', 'POST', {})).status, 409); assert.equal(f.requests.length, unchanged);
  await f.api(`/api/connections/${connection.id}`, 'DELETE');
  assert.equal((await f.api(path)).value.reconciliation.reason, 'connection-missing');
  assert.equal((await f.api(path)).value.request.snapshot.billing.displayName, 'OpenRouter');
});

test('billing reconciliation preserves prior ledger on missing/mismatched results and refuses generation-less requests', async t => {
  const f = await fixture(t), connection = await f.add(), { req } = request(f, connection);
  const path = `/api/billing/requests/${req.id}`, prior = f.store.getBillingRequest(req.id);
  f.setGeneration({ error: { message: key } }, 404);
  assert.equal((await f.api(path + '/reconcile', 'POST', {})).value.error.code, 'OPENROUTER_GENERATION_MISSING');
  assert.deepEqual(f.store.getBillingRequest(req.id), prior);
  f.setGeneration({ data: { id: 'gen-other', total_cost: '0' } });
  assert.equal((await f.api(path + '/reconcile', 'POST', {})).value.error.code, 'OPENROUTER_INVALID_RESPONSE');
  assert.deepEqual(f.store.getBillingRequest(req.id), prior);
  f.setGeneration({ data: { id: 'gen-fixture' } });
  const missing = await f.api(path + '/reconcile', 'POST', {}); assert.equal(missing.status, 200); assert.notEqual(missing.value.request.cost.amount, '0');
  for (const [options, reason] of [[{ generation: false }, 'generation-missing']]) {
    const other = request(f, connection, options), otherPath = `/api/billing/requests/${other.req.id}`;
    assert.equal((await f.api(otherPath)).value.reconciliation.reason, reason);
    const before = f.requests.length; assert.equal((await f.api(otherPath + '/reconcile', 'POST', {})).status, 409); assert.equal(f.requests.length, before);
  }
  const pending = request(f, connection, { pending: true, generation: 'gen-pending' }), pendingPath = `/api/billing/requests/${pending.req.id}`;
  assert.deepEqual((await f.api(pendingPath)).value.reconciliation, { eligible: true, reason: null });
  f.setGeneration({ data: { id: 'gen-pending', total_cost: '0.003' } });
  const reconciled = await f.api(pendingPath + '/reconcile', 'POST', {});
  assert.equal(reconciled.status, 200); assert.equal(reconciled.value.request.cost.amount, '0.003');
  assert.equal(reconciled.value.request.status, 'pending'); assert.equal(reconciled.value.request.outcome, null); assert.equal(reconciled.value.request.finishedAt, null);
});

test('restored OpenRouter connection creation time fences an old generation even when its revision is reused', async t => {
  const f = await fixture(t); let original = await f.add();
  for (let n = 0; n < 2; n++) {
    const edited = await f.api('/api/openrouter/connections', 'POST', { id: original.id, modelId: 'fiction/model', displayName: `旧连接版本${n + 2}` });
    assert.equal(edited.status, 200); original = edited.value.connection;
  }
  assert(original.revision >= 3);
  const { req } = request(f, original), path = `/api/billing/requests/${req.id}`, prior = f.store.getBillingRequest(req.id);
  assert.deepEqual((await f.api(path)).value.reconciliation, { eligible: true, reason: null });
  assert.equal((await f.api(`/api/connections/${original.id}`, 'DELETE')).status, 200);
  const source = await f.add(); assert.equal(source.revision, 1);
  // Deliberately bypass the HTTP recovery route's global revision floor while
  // obeying the trusted store method's contract, isolating the createdAt guard.
  if (Date.now() <= prior.createdAt) await new Promise(resolve => setTimeout(resolve, 2));
  const restored = await f.connections.restoreMissingFrom(source.id, original.id, source.revision, prior.revision);
  assert.equal(restored.revision, prior.revision); assert(restored.createdAt > prior.createdAt);
  assert.equal(restored.profile.preset, 'openrouter'); assert.deepEqual(f.connections.get(source.id), source);
  const calls = f.requests.length, detail = await f.api(path);
  assert.equal(detail.status, 200); assert.deepEqual(detail.value.reconciliation, { eligible: false, reason: 'connection-changed' });
  const rejected = await f.api(path + '/reconcile', 'POST', {});
  assert.equal(rejected.status, 409); assert.equal(rejected.value.error.code, 'BILLING_RECONCILIATION_UNAVAILABLE');
  assert.equal(f.requests.length, calls); assert.equal(f.requests.filter(value => value.path.startsWith('/api/v1/generation')).length, 0);
  assert.deepEqual(f.store.getBillingRequest(req.id), prior, 'Recovery must not amend the historical bill or attach a new observation');
});
