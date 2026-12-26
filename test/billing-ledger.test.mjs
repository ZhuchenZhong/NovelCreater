import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NovelStore } from '../dist/core/store.js';
import { normalizeDecimal, validatePriceSnapshot, validateBillingSnapshot } from '../dist/billing/domain.js';
import { BILLING_SCHEMA, BillingPersistence } from '../dist/billing/persistence.js';
import { ModelInvocationObserver } from '../dist/agent/model-invocation-observer.js';
import { createCreationMaterialUpdateBillingSnapshot } from '../dist/creation/material-update-billing.js';
import { createMaterialApplicationPlanBillingSnapshot } from '../dist/creation/material-application-plan-billing.js';

const known = (inputTokens = 10, outputTokens = 2, cachedInputTokens = 0) => ({ status: 'known', inputTokens, outputTokens, cachedInputTokens, reasoningTokens: 0 });
const outcome = (usage = known()) => ({ status: 'succeeded', errorCode: null, usage });
const quote = { source: 'openrouter-models', modelId: 'test/model', fetchedAt: 1000, pricing: { prompt: '0.000001', completion: '0.000002', request: '0' } };
const metadata = (extra = {}) => ({ connectionId: 'fixture-connection', modelId: 'test/model', protocol: 'openai-completions',
  billing: { source: 'openrouter', mode: 'api', displayName: '调用时的连接名', revision: 7, activity: { operation: 'draft' }, pricing: structuredClone(quote), ...extra } });
function fixture(t, path = ':memory:') {
  let now = 1000; const store = new NovelStore(path, { now: () => now }); t.after(() => store.close());
  const project = store.createProject({ title: '费用机制夹具', genres: ['机制'], brief: '无模型调用、无文学质量结论。' });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' });
  store.setModelBudget(project.id, job.id, { maxRequests: 200, unknownUsagePolicy: 'allow-with-request-cap' });
  const lease = store.claimJob(project.id, job.id, 60000);
  return { store, project, job, lease, advance: n => { now += n; }, begin: (m = metadata()) => store.beginModelRequest(lease, m) };
}
const code = expected => error => error.code === expected;

test('decimal normalization preserves 36 fractional digits and exact large sums without floating point', t => {
  assert.equal(normalizeDecimal('1.23456789e-19'), '0.000000000000000000123456789');
  assert.equal(normalizeDecimal('0.0000'), '0');
  assert.equal(normalizeDecimal('100e-2'), '1');
  for (const value of ['-0', 'NaN', '01', '1e-37', '1000000000000000000']) assert.throws(() => normalizeDecimal(value));
  const f = fixture(t);
  for (const amount of ['999999999999999999.999999999999999999999999999999999999', '0.000000000000000000000000000000000001']) {
    const r = f.begin(); f.store.recordModelBillingObservation(f.lease, r.id, { source: 'response-usage', cost: { currency: 'USD', amount } });
  }
  assert.equal(f.store.listBillingRequests().summary.actualUSD, '1000000000000000000');
});

test('catalog estimates are conservative for routed models, missing cache counts, conditional rates and unsupported units', t => {
  const f = fixture(t);
  const cases = [
    [quote.pricing, known(), undefined, 'estimated', '0.000014'],
    [quote.pricing, known(), 'different/model', 'unknown', null],
    [{ ...quote.pricing, input_cache_read: '0.0000001' }, known(10, 2, null), undefined, 'unknown', null],
    [{ ...quote.pricing, overrides: [{ condition: 'night' }] }, known(), undefined, 'unknown', null],
    [{ ...quote.pricing, image: '0.01' }, known(), undefined, 'unknown', null],
  ];
  for (const [pricing, usage, actualModel, status, amount] of cases) {
    const r = f.begin(metadata({ pricing: { ...quote, pricing } })); f.store.finishModelRequest(f.lease, r.id, outcome(usage));
    if (actualModel) f.store.recordModelBillingObservation(f.lease, r.id, { source: 'response-usage', actualModel });
    const row = f.store.getBillingRequest(r.id); assert.equal(row.cost.status, status); assert.equal(row.cost.amount, amount);
  }
  assert.throws(() => validatePriceSnapshot({ ...quote, pricing: { x: 'x'.repeat(24001) } }));
  assert.throws(() => f.begin(metadata({ pricing: { ...quote, modelId: 'other' } })), code('INVALID_MODEL_METADATA'));
});

test('zero-token failed attempts do not infer per-request charges but preserve actual provider money', t => {
  const f = fixture(t), priced = metadata({ pricing: { ...quote, pricing: { ...quote.pricing, request: '0.02' } } });
  for (const status of ['cancelled', 'failed']) {
    const r = f.begin(priced), terminal = { status, errorCode: status === 'cancelled' ? 'CANCELLED' : 'AUTH_REQUIRED', usage: known(0, 0) };
    f.store.finishModelRequest(f.lease, r.id, terminal);
    const row = f.store.getBillingRequest(r.id);
    assert.equal(row.usage.status, 'known'); assert.equal(row.cost.status, 'unknown');
    assert.equal(row.cost.reason, 'request-charge-unconfirmed'); assert.equal(row.cost.amount, null);
    f.store.recordModelBillingObservation(f.lease, r.id, { source: 'response-usage', cost: { currency: 'USD', amount: '0.02' } });
    const reported = f.store.getBillingRequest(r.id);
    assert.equal(reported.cost.status, 'actual'); assert.equal(reported.cost.amount, '0.02'); assert.deepEqual(reported.outcome, terminal);
  }
  const completed = f.begin(priced); f.store.finishModelRequest(f.lease, completed.id, outcome(known(0, 0)));
  assert.equal(f.store.getBillingRequest(completed.id).cost.amount, '0.02');
  assert.equal(f.store.getModelUsage(f.project.id, f.job.id).totalRequests, 3);
});

test('actual money replaces estimates, zero differs from missing, and conflicts never produce invented totals', t => {
  const f = fixture(t), r = f.begin(); f.store.finishModelRequest(f.lease, r.id, outcome());
  const observation = { source: 'response-usage', generationId: 'gen-one', cost: { currency: 'USD', amount: '0' } };
  f.store.recordModelBillingObservation(f.lease, r.id, observation); f.advance(100);
  f.store.recordModelBillingObservation(f.lease, r.id, observation);
  let row = f.store.getBillingRequest(r.id); assert.equal(row.cost.status, 'actual'); assert.equal(row.cost.amount, '0'); assert.equal(row.observationCount, 1);
  assert.equal(row.cost.estimatedAmount, '0.000014'); assert.equal(f.store.listBillingRequests().summary.estimatedUSD, '0');
  f.store.reconcileBillingObservation(r.id, { source: 'generation', generationId: 'gen-one', cost: { currency: 'USD', amount: '0.1' } });
  row = f.store.getBillingRequest(r.id); assert.equal(row.cost.status, 'conflict'); assert.equal(row.cost.amount, null);
  assert.equal(f.store.listBillingRequests().summary.conflictRequests, 1);
  assert.deepEqual(row.outcome, outcome());
});

test('subscriptions and old metadata remain explicitly unpriced with independent known tokens', t => {
  const f = fixture(t);
  for (const m of [metadata({ source: 'copilot', mode: 'subscription', pricing: undefined }), { connectionId: 'old', modelId: 'old-model', protocol: 'openai-responses' }]) {
    const r = f.begin(m); f.store.finishModelRequest(f.lease, r.id, outcome()); const row = f.store.getBillingRequest(r.id);
    assert.equal(row.cost.status, 'unknown'); assert.equal(row.cost.amount, null); assert.equal(row.usage.status, 'known');
    assert.throws(() => f.store.recordModelBillingObservation(f.lease, r.id, { source: 'response-usage', cost: { currency: 'USD', amount: '0' } }), code('BILLING_SOURCE_MISMATCH'));
  }
  const page = f.store.listBillingRequests(); assert.equal(page.summary.unknownRequests, 2); assert.equal(page.summary.subscriptionRequests, 1); assert.equal(page.summary.knownInputTokens, '20');
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)), 'optional undefined pricing hashes the persisted JSON shape');
});

test('optional undefined observation fields normalize before hashing and deduplicate after JSON persistence', t => {
  const f = fixture(t), r = f.begin();
  f.store.recordModelBillingObservation(f.lease, r.id, { source: 'response-usage', upstreamProvider: undefined, costError: 'not-reported' });
  f.store.recordModelBillingObservation(f.lease, r.id, { source: 'response-usage', costError: 'not-reported' });
  assert.equal(f.store.getBillingRequest(r.id).observationCount, 1);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
});

test('late cancellation accounting preserves original outcome and cannot be supplied by another lease', t => {
  const f = fixture(t), r = f.begin(); f.store.cancelJob(f.project.id, f.job.id);
  const cancelled = { status: 'cancelled', errorCode: 'CANCELLED', usage: { status: 'unknown' } };
  f.store.finishModelRequest(f.lease, r.id, cancelled);
  f.store.recordModelBillingObservation(f.lease, r.id, { source: 'response-header', generationId: 'gen-cancelled' });
  const receipt = { source: 'generation', generationId: 'gen-cancelled', cost: { currency: 'USD', amount: '0.002' }, usage: known(7, 1) };
  f.store.reconcileBillingObservation(r.id, receipt); f.advance(200); f.store.reconcileBillingObservation(r.id, receipt);
  const row = f.store.getBillingRequest(r.id); assert.equal(row.status, 'cancelled'); assert.equal(row.cost.status, 'actual'); assert.equal(row.usage.inputTokens, 7); assert.equal(row.observationCount, 2);
  assert.deepEqual(f.store.listModelRequests(f.project.id, f.job.id)[0].outcome, cancelled);
  assert.equal(f.store.getJob(f.project.id, f.job.id).status, 'cancelled');
  assert.throws(() => f.store.recordModelBillingObservation({ ...f.lease, token: 'different' }, r.id, receipt), code('MODEL_REQUEST_OWNER'));
  assert.throws(() => f.store.reconcileBillingObservation(r.id, { ...receipt, generationId: 'gen-other' }), code('BILLING_GENERATION_MISMATCH'));
});

test('bounded observations reject overflow and assigning one generation to multiple requests', t => {
  const f = fixture(t), r = f.begin(), other = f.begin();
  f.store.recordModelBillingObservation(f.lease, r.id, { source: 'response-header', generationId: 'gen-unique' });
  assert.throws(() => f.store.recordModelBillingObservation(f.lease, other.id, { source: 'response-header', generationId: 'gen-unique' }), code('BILLING_GENERATION_CONFLICT'));
  for (let i = 0; i < 127; i++) f.store.recordModelBillingObservation(f.lease, r.id, { source: 'response-usage', upstreamProvider: `provider-${i}` });
  assert.throws(() => f.store.recordModelBillingObservation(f.lease, r.id, { source: 'response-usage', upstreamProvider: 'overflow' }), code('BILLING_OBSERVATION_LIMIT'));
  assert.equal(f.store.getBillingRequest(r.id).observationCount, 128);
  assert.equal(f.store.getBillingRequest(other.id).observationCount, 0);
});

test('global summaries cover all filtered rows, dates are half-open and cursors bind their selection', t => {
  const f = fixture(t);
  for (let i = 0; i < 3; i++) { const r = f.begin(); f.store.finishModelRequest(f.lease, r.id, outcome()); f.advance(100); }
  const first = f.store.listBillingRequests({ from: 1000, to: 1200, limit: 1 });
  assert.equal(first.rows.length, 1); assert.equal(first.summary.totalRequests, 2); assert.equal(first.summary.estimatedUSD, '0.000028');
  const second = f.store.listBillingRequests({ from: 1000, to: 1200, limit: 1, cursor: first.nextCursor });
  assert.notEqual(first.rows[0].id, second.rows[0].id); assert.equal(second.nextCursor, null); assert.deepEqual(second.summary, first.summary);
  assert.throws(() => f.store.listBillingRequests({ from: 1000, to: 1300, cursor: first.nextCursor }), code('INVALID_BILLING_CURSOR'));
});

test('equal-time imported request IDs paginate in SQLite UTF8 order including BMP and supplementary characters', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); db.exec(BILLING_SCHEMA); const billing = new BillingPersistence(db);
  for (const id of ['\uE000', '\u{10000}']) billing.reserve({ version: 'billing-request-v1', id, projectId: 'p', projectTitle: 'Unicode 导入编号', jobId: 'j',
    connectionId: 'c', modelId: 'm', protocol: 'openai-completions', chapter: 1, candidateId: null, phase: 'draft', createdAt: 1000,
    billing: { source: 'legacy', mode: 'unknown', displayName: '历史', revision: null } });
  const first = billing.list({ limit: 1 }), second = billing.list({ limit: 1, cursor: first.nextCursor });
  assert.equal(first.rows[0].id, '\u{10000}'); assert.equal(second.rows[0].id, '\uE000'); assert.equal(second.nextCursor, null);
});

test('book completion billing filter stays empty in an older standalone ledger without retained anchors', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); db.exec(BILLING_SCHEMA); const billing = new BillingPersistence(db);
  billing.reserve({ version: 'billing-request-v1', id: 'retained-writing', projectId: 'p', projectTitle: '独立历史账簿', jobId: 'completion-lookalike',
    connectionId: 'c', modelId: 'm', protocol: 'openai-completions', chapter: 1, candidateId: null, phase: 'draft', createdAt: 1000,
    billing: { source: 'legacy', mode: 'unknown', displayName: '历史', revision: null } });
  const original = billing.get('retained-writing'), page = billing.list({ bookCompletionTaskId: 'completion-lookalike', limit: 1 });
  assert.deepEqual(page.rows, []); assert.equal(page.nextCursor, null); assert.equal(page.summary.totalRequests, 0);
  assert.equal(page.summary.knownInputTokens, '0'); assert.equal(page.summary.actualUSD, '0'); assert.equal(page.summary.estimatedUSD, '0');
  assert.deepEqual(billing.get('retained-writing'), original); assert.equal(billing.list().summary.totalRequests, 1);
  assert.throws(() => billing.list({ bookCompletionTaskId: '' }));
});

test('material-update V9 keeps exact task ownership while the invocation observer records usage and actual money', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); db.exec(BILLING_SCHEMA); const billing = new BillingPersistence(db);
  const subject = { kind: 'creation-update', taskId: 'update-one', scopeId: 'update-scope', scopeHash: 'a'.repeat(64),
    bindingHash: 'b'.repeat(64), stage: 'foundation', basisHash: 'c'.repeat(64) };
  const m = metadata({ activity: { operation: 'design', creationStage: 'foundation' } });
  const snapshot = createCreationMaterialUpdateBillingSnapshot({ requestId: 'update-request', projectId: 'p', projectTitle: '独立材料更新',
    createdAt: 1000, metadata: m, subject });
  subject.scopeHash = 'd'.repeat(64); m.billing.displayName = '后来改名';
  assert.equal(snapshot.subject.scopeHash, 'a'.repeat(64)); assert.equal(snapshot.billing.displayName, '调用时的连接名');
  let closes = 0;
  const observer = new ModelInvocationObserver({
    async beforeRequest() { billing.reserve(snapshot); return snapshot.id; },
    async afterRequest(id, value) { billing.settle(id, value, 1100); },
    async observeBilling(id, value) { billing.observe(id, value, 1050); },
    async closeRequestAccounting() { closes++; },
  });
  await observer.reserve();
  // Controlled provider events validate accounting mechanics, not an external invoice or model invocation.
  const event = { source: 'response-usage', generationId: 'gen-material-update', cost: { currency: 'USD', amount: '0.003' }, usage: known(120, 37) };
  await observer.observe(event); await observer.observe(event);
  await observer.settle({ status: 'failed', errorCode: 'PROTOCOL_ERROR', usage: known(120, 37) });
  await observer.closeAccounting(); await observer.closeAccounting();
  const row = billing.get(snapshot.id);
  assert.deepEqual(row.subject, snapshot.subject); assert.equal(row.jobId, null); assert.equal(row.chapter, null); assert.equal(row.phase, null);
  assert.equal(row.status, 'failed'); assert.deepEqual(row.usage, known(120, 37)); assert.equal(row.observationCount, 1); assert.equal(closes, 1);
  assert.equal(row.cost.status, 'actual'); assert.equal(row.cost.amount, '0.003'); assert.equal(row.cost.estimatedAmount, '0.000194');
  billing.reserve({ ...snapshot, id: 'other-update-request', subject: { ...snapshot.subject, taskId: 'update-other' } });
  const page = billing.list({ creationUpdateTaskId: 'update-one' });
  assert.deepEqual(page.rows.map(item => item.id), [snapshot.id]); assert.equal(page.summary.totalRequests, 1);
  assert.equal(page.summary.knownInputTokens, '120'); assert.equal(page.summary.actualUSD, '0.003'); assert.equal(page.summary.estimatedUSD, '0');
  assert.equal(billing.list({ bookReviewTaskId: 'update-one' }).summary.totalRequests, 0);
  assert.equal(billing.list({ imageTaskId: 'update-one' }).summary.totalRequests, 0);
  assert.throws(() => billing.reserve({ ...snapshot, subject: { ...snapshot.subject, bindingHash: 'e'.repeat(64) } }), code('BILLING_REQUEST_CONFLICT'));
  assert.doesNotThrow(() => billing.validateArchive('p'));
});

test('material-update V9 rejects ambiguous ownership and keeps subscription tokens separate from unknown price', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); db.exec(BILLING_SCHEMA); const billing = new BillingPersistence(db);
  const subject = { kind: 'creation-update', taskId: 'update-subscription', scopeId: 'scope-subscription', scopeHash: 'a'.repeat(64),
    bindingHash: 'b'.repeat(64), stage: 'intake', basisHash: 'c'.repeat(64) };
  const base = { requestId: 'request', projectId: 'p', projectTitle: '订阅材料更新', createdAt: 1000, subject };
  for (const source of ['chatgpt', 'copilot']) {
    const m = { connectionId: source, modelId: 'test/model', protocol: source === 'copilot' ? 'copilot-sdk' : 'openai-responses',
      billing: { source, mode: 'subscription', displayName: source, revision: 7, activity: { operation: 'organize' } } };
    const snapshot = createCreationMaterialUpdateBillingSnapshot({ ...base, requestId: source, metadata: m });
    const observer = new ModelInvocationObserver({
      async beforeRequest() { billing.reserve(snapshot); return snapshot.id; },
      async afterRequest(id, value) { billing.settle(id, value, 1100); },
      async observeBilling(id, value) { billing.observe(id, value, 1050); },
    });
    await observer.reserve(); await observer.observe({ source: 'response-usage', usage: known(12, 3) });
    await observer.settle(outcome(known(12, 3))); await observer.closeAccounting();
    const row = billing.get(snapshot.id);
    assert.deepEqual(row.usage, known(12, 3)); assert.equal(row.cost.status, 'unknown'); assert.equal(row.cost.amount, null);
    assert.equal(row.cost.reason, 'subscription-not-priced'); assert.equal(row.cost.estimatedAmount, null);
    assert.throws(() => billing.observe(snapshot.id, { source: 'response-usage', cost: { currency: 'USD', amount: '0' } }, 1100), code('BILLING_SOURCE_MISMATCH'));
    assert.throws(() => createCreationMaterialUpdateBillingSnapshot({ ...base, metadata: { ...m, protocol: 'openai-completions' } }));
  }
  const valid = createCreationMaterialUpdateBillingSnapshot({ ...base, metadata: metadata() });
  for (const patch of [{ kind: 'book-review' }, { stage: 'draft' }, { scopeHash: 'wrong' }, { bindingHash: null }, { basisHash: 'wrong' }, { taskId: '' }, { extra: true }])
    assert.throws(() => validateBillingSnapshot({ ...valid, subject: { ...valid.subject, ...patch } }));
  for (const stage of ['intake', 'direction', 'foundation', 'architecture', 'review'])
    assert.doesNotThrow(() => validateBillingSnapshot({ ...valid, subject: { ...valid.subject, stage } }));
  assert.throws(() => createCreationMaterialUpdateBillingSnapshot({ ...base, metadata: { connectionId: 'old', modelId: 'old', protocol: 'openai-responses' } }));
  assert.throws(() => createCreationMaterialUpdateBillingSnapshot({ ...base, metadata: metadata({ source: 'legacy', mode: 'unknown', revision: null, pricing: undefined }) }));
  const summary = billing.list({ creationUpdateTaskId: subject.taskId }).summary;
  assert.equal(summary.subscriptionRequests, 2); assert.equal(summary.knownInputTokens, '24'); assert.equal(summary.actualRequests, 0); assert.equal(summary.unknownRequests, 2);
  assert.doesNotThrow(() => billing.validateArchive('p'));
});

test('material application planner V10 records one observer bill with a fixed parent marker and rejects ambiguous subjects', async t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close()); db.exec(BILLING_SCHEMA); const billing = new BillingPersistence(db);
  const marker = { version: 'material-application-billing-v1', applicationId: 'application-one', taskId: 'material-task',
    applicationHash: 'a'.repeat(64), sourceBasisHash: 'b'.repeat(64), parentPolicyHash: 'c'.repeat(64) };
  const snapshot = createMaterialApplicationPlanBillingSnapshot({ requestId: 'plan-request', projectId: 'p', projectTitle: '材料应用规划',
    createdAt: 1000, metadata: metadata({ activity: { operation: 'plan' } }), subject: {
      kind: 'material-application-plan', applicationId: marker.applicationId, taskId: marker.taskId, scopeId: 'plan-scope',
      scopeHash: 'd'.repeat(64), bindingHash: 'e'.repeat(64), evidenceHash: 'f'.repeat(64), stage: 'plan', materialApplication: marker } });
  let closed = 0;
  const observer = new ModelInvocationObserver({
    async beforeRequest() { billing.reserve(snapshot); return snapshot.id; },
    async afterRequest(id, value) { billing.settle(id, value, 1200); },
    async observeBilling(id, value) { billing.observe(id, value, 1100); },
    async closeRequestAccounting() { closed++; },
  });
  await observer.reserve();
  const observation = { source: 'response-usage', usage: known(120, 37), cost: { currency: 'USD', amount: '0.003' } };
  await observer.observe(observation); await observer.observe(observation);
  await observer.settle({ status: 'failed', errorCode: 'PROTOCOL_ERROR', usage: known(120, 37) });
  await observer.closeAccounting(); await observer.closeAccounting();
  const row = billing.get(snapshot.id);
  assert.equal(row.subject.kind, 'material-application-plan'); assert.equal(row.jobId, null); assert.equal(row.chapter, null);
  assert.equal(row.status, 'failed'); assert.equal(row.cost.amount, '0.003'); assert.equal(row.cost.estimatedAmount, '0.000194');
  assert.equal(row.observationCount, 1); assert.equal(closed, 1);
  const page = billing.list({ creationUpdateTaskId: marker.taskId });
  assert.equal(page.summary.totalRequests, 1); assert.equal(page.summary.actualUSD, '0.003'); assert.equal(page.summary.estimatedUSD, '0');
  for (const patch of [{ applicationId: 'another' }, { taskId: 'another' }, { kind: 'creation-update' }, { stage: 'review' },
    { evidenceHash: 'bad' }, { bindingHash: null }, { materialApplication: undefined }, { extra: true }])
    assert.throws(() => validateBillingSnapshot({ ...snapshot, subject: { ...snapshot.subject, ...patch } }));
  assert.doesNotThrow(() => billing.validateArchive('p'));
});

test('schema 13 database migration preserves requests and records explicit unknown legacy billing once', t => {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'billing-migration-')), path = join(dir, 'novels.sqlite');
  t.after(() => { const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  const f = fixture(t, path), r = f.begin({ connectionId: 'old', modelId: 'old', protocol: 'openai-completions' });
  f.store.finishModelRequest(f.lease, r.id, outcome()); f.store.close();
  const db = new DatabaseSync(path); db.exec('DROP TABLE billing_observations; DROP TABLE billing_requests; PRAGMA user_version=13;'); db.close();
  const store = new NovelStore(path); t.after(() => store.close());
  assert.equal(store.getBillingRequest(r.id).source, 'legacy'); assert.equal(store.getBillingRequest(r.id).cost.status, 'unknown');
  assert.deepEqual(store.listModelRequests(f.project.id, f.job.id)[0].outcome, outcome()); assert.equal(store.listBillingRequests().summary.totalRequests, 1);
  store.close(); const reopened = new NovelStore(path); t.after(() => reopened.close()); assert.equal(reopened.listBillingRequests().summary.totalRequests, 1);
  reopened.close();
});
