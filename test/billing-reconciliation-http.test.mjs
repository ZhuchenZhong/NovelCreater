import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setImmediate as immediate } from 'node:timers/promises';
import { NovelStore } from '../dist/core/store.js';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';
import { OpenRouterClient } from '../dist/agent/openrouter.js';

const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const response = () => Response.json({ data: { id: 'gen-http-capacity', total_cost: '0.0123' } });
const model = { id: 'fiction/model', name: 'Fixture', context_length: 10000, architecture: { input_modalities: ['text'], output_modalities: ['text'] },
  supported_parameters: ['tools'], top_provider: { max_completion_tokens: 5000 }, pricing: { prompt: '0.000001', completion: '0.000002' } };
async function fixture(t, { tight = false, timeoutMs = 15000 } = {}) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'reconciliation-http-')), filename = join(dir, 'novel.sqlite');
  let store = new NovelStore(filename), reads = 0, decryption = 0, remote = async () => response(); const secrets = new Map();
  const client = new OpenRouterClient({ timeoutMs, fetch: async (url, options) => {
    assert.equal(new URL(url).origin, 'https://openrouter.ai'); assert.equal(options.method, 'GET');
    if (url.endsWith('/models/user')) return Response.json({ data: [model] });
    reads++; return remote(options.signal);
  } });
  const connections = new ConnectionStore(':memory:', { openrouter: client, vault: {
    async protect(value) { const id = randomUUID(); secrets.set(id, value); return id; }, async unprotect(id) { decryption++; return secrets.get(id); },
  } });
  const connection = await connections.upsertOpenRouter({ modelId: 'fiction/model', apiKey: 'synthetic-reconciliation-key' });
  const project = store.createProject({ title: '核对预约HTTP', genres: ['机制'], brief: '离线 transport 验证。' });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' }), lease = store.claimJob(project.id, job.id, 300000);
  const request = store.beginModelRequest(lease, { connectionId: connection.id, modelId: connection.profile.modelId, protocol: connection.profile.protocol,
    billing: { source: 'openrouter', mode: 'api', displayName: connection.displayName, revision: connection.revision } });
  store.recordModelBillingObservation(lease, request.id, { source: 'response-header', generationId: 'gen-http-capacity' });
  store.finishModelRequest(lease, request.id, { status: 'failed', errorCode: 'NETWORK', usage: { status: 'unknown' } }); store.closeModelRequestAccounting(lease, request.id);
  if (tight) { const usage = store.getProjectCapacityUsage(project.id).usage; store.close(); store = new NovelStore(filename, { capacityLimits: { totalRows: usage.rows } }); }
  const app = await startWorkbench({ store, connections, port: 0 }), token = (await (await fetch(app.url + '/api/session')).json()).token, db = new DatabaseSync(filename);
  const f = { store, app, connections, connection, project, request, db, reads: () => reads, decryption: () => decryption,
    setRemote(operation) { remote = operation; }, channel: () => db.prepare('SELECT * FROM capacity_reconciliation_channels WHERE request_id=?').get(request.id),
    async api(signal) { const r = await fetch(`${app.url}/api/billing/requests/${request.id}/reconcile`, { method: 'POST', signal,
      headers: { 'content-type': 'application/json', 'x-novel-session': token }, body: '{}' }); return { status: r.status, body: await r.json() }; } };
  t.after(async () => { await app.close(); db.close(); store.close(); connections.close(); const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  return f;
}

test('capacity denial happens before credential decryption or generation HTTP', async t => {
  const f = await fixture(t, { tight: true }), before = f.decryption(), result = await f.api();
  assert.equal(result.body.error.code, 'PROJECT_CAPACITY_EXCEEDED'); assert.equal(f.reads(), 0); assert.equal(f.decryption(), before); assert.equal(f.channel(), undefined);
  assert.equal(f.store.getBillingRequest(f.request.id).observationCount, 1);
});

test('HTTP singleflight returns conflict while the independent reservation is already durable', async t => {
  const f = await fixture(t), entered = deferred(), reply = deferred(); f.setRemote(() => { entered.resolve(); return reply.promise; });
  const first = f.api(); await entered.promise; assert.equal(f.channel().closed_at, null); assert.equal(JSON.parse(f.channel().cost).rows, 1);
  const duplicate = await f.api(); assert.equal(duplicate.status, 409); assert.equal(duplicate.body.error.code, 'BILLING_RECONCILIATION_BUSY'); assert.equal(f.reads(), 1);
  reply.resolve(response()); const complete = await first; assert.equal(complete.status, 200); assert.equal(complete.body.request.cost.amount, '0.0123'); assert.notEqual(f.channel().closed_at, null);
  assert.equal(JSON.stringify(complete.body).includes('token_hash'), false); assert.equal(complete.body.request.status, 'failed');
});

test('aborted HTTP retains the reservation until a non-cooperative fetch and late body cancellation have joined', async t => {
  const f = await fixture(t), entered = deferred(), fetchEnd = deferred(), cancelEnd = deferred(), cancelled = deferred();
  f.setRemote(() => { entered.resolve(); return fetchEnd.promise; }); const controller = new AbortController();
  const pending = f.api(controller.signal).catch(error => error); await entered.promise; controller.abort(); await pending; await immediate();
  assert.equal(f.channel().closed_at, null, 'a disconnected browser is not a drained provider read');
  fetchEnd.resolve(new Response(new ReadableStream({ cancel() { cancelled.resolve(); return cancelEnd.promise; } })));
  await cancelled.promise; assert.equal(f.channel().closed_at, null); cancelEnd.resolve();
  await f.app.close(); assert.notEqual(f.channel().closed_at, null); assert.equal(f.store.getBillingRequest(f.request.id).observationCount, 1);
});

test('generation timeout also waits for pending fetch before releasing local accounting capacity', async t => {
  const f = await fixture(t, { timeoutMs: 15 }), entered = deferred(), fetchEnd = deferred(), aborted = deferred();
  f.setRemote(signal => { signal.addEventListener('abort', () => aborted.resolve(), { once: true }); entered.resolve(); return fetchEnd.promise; });
  const pending = f.api(); await entered.promise; await aborted.promise; assert.equal(f.channel().closed_at, null);
  fetchEnd.resolve(response()); const result = await pending; assert.equal(result.body.error.code, 'OPENROUTER_TIMEOUT'); assert.notEqual(f.channel().closed_at, null);
});

test('complete receipt survives a connection edit after the bound credential was sent', async t => {
  const f = await fixture(t), entered = deferred(), reply = deferred(); f.setRemote(() => { entered.resolve(); return reply.promise; });
  const pending = f.api(); await entered.promise;
  await f.connections.upsert({ id: f.connection.id, displayName: 'changed', profile: { protocol: 'openai-completions', baseUrl: 'https://example.invalid/v1', modelId: 'other' } });
  reply.resolve(response()); const result = await pending; assert.equal(result.status, 200); assert.equal(result.body.request.cost.amount, '0.0123');
  assert.equal(result.body.reconciliation.reason, 'connection-changed'); assert.equal(f.channel().closed_at !== null, true);
});

test('receipt storage failure does not execute HTTP failure cleanup or release its reservation', async t => {
  const f = await fixture(t); f.db.exec("CREATE TRIGGER fixture_fail_receipt BEFORE INSERT ON billing_observations BEGIN SELECT RAISE(ABORT,'fixture storage failure'); END");
  const result = await f.api(); assert.equal(result.status, 500); assert.equal(f.reads(), 1); assert.equal(f.channel().closed_at, null);
  assert.equal(JSON.parse(f.channel().cost).rows, 1); assert.equal(f.store.getBillingRequest(f.request.id).observationCount, 1);
  const again = await f.api(); assert.equal(again.body.error.code, 'BILLING_RECONCILIATION_BUSY'); assert.equal(f.reads(), 1);
});
