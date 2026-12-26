import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { BILLING_SCHEMA, BillingPersistence } from '../dist/billing/persistence.js';
import { billingHash, validateBillingSnapshot, validateBillingSnapshotV1, normalizeBillingObservation,
  normalizeImageBillingObservation, validateImagePriceSnapshot, BILLING_IMAGE_OBSERVATION_MAX_BYTES } from '../dist/billing/domain.js';

const projectId = '10000000-0000-4000-8000-000000000001';
const hash = value => createHash('sha256').update(value).digest('hex');
const cover = () => ({ kind: 'cover', projectId, title: '图片费用夹具', titleHash: hash('图片费用夹具'), creationRef: { revision: 1, hash: 'a'.repeat(64), inputHash: 'b'.repeat(64) } });
const chapter = () => ({ kind: 'chapter', projectId, visibility: 'private', chapter: 7, candidateId: 'candidate-exact', textHash: 'c'.repeat(64),
  contextId: null, contextHash: null, revisionJobId: 'revision-exact' });
const context = () => ({ source: 'openrouter', mode: 'api', displayName: 'OpenRouter 图片', revision: 3 });
const imageQuote = () => ({ source: 'openrouter-image-endpoints', modelId: 'maker/image', fetchedAt: 100,
  providerTag: 'maker', providerName: 'Maker', pricing: [{ billable: 'output_image', unit: 'token', costUsd: '0.00003', rawCostUsd: '3e-5' }] });
const textQuote = () => ({ source: 'openrouter-models', modelId: 'maker/text', fetchedAt: 100, pricing: { prompt: '0.000001', completion: '0.000002' } });
const v1 = (extra = {}) => ({ version: 'billing-request-v1', id: 'writing-request', projectId, projectTitle: '图片费用夹具', jobId: 'writing-job',
  connectionId: 'writing-connection', modelId: 'maker/text', protocol: 'openai-completions', chapter: 1, candidateId: null, phase: 'draft', createdAt: 100,
  billing: { ...context(), pricing: textQuote(), activity: { operation: 'draft' } }, ...extra });
const v2 = (extra = {}) => ({ version: 'billing-request-v2', id: 'image-request', projectId, projectTitle: '图片费用夹具',
  subject: { kind: 'image-task', taskId: 'image-task', attemptId: 'image-attempt', stage: 'generate', target: cover() },
  connectionId: 'image-connection', modelId: 'maker/image', protocol: 'openrouter-images', createdAt: 200,
  billing: { ...context(), pricing: imageQuote() }, ...extra });
const unknown = () => ({ status: 'unknown', inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null,
  inputImageTokens: null, inputTextTokens: null, outputImageTokens: null, outputTextTokens: null });
const counted = () => ({ status: 'known', inputTokens: 13, outputTokens: 17, totalTokens: 30, cachedInputTokens: 3,
  inputImageTokens: 8, inputTextTokens: 5, outputImageTokens: 16, outputTextTokens: 1 });
const imageEvidence = (extra = {}) => ({ source: 'image-response', protocol: 'openrouter-images', usage: counted(), costError: 'not-reported', ...extra });
const actual = (amount = '0.1', raw = amount) => imageEvidence({ costError: undefined, cost: { currency: 'USD', amount, raw }, rawCost: raw });
const success = usage => ({ status: 'succeeded', errorCode: null, usage: usage ?? { status: 'unknown' } });
function fixture(t) { const db = new DatabaseSync(':memory:'); db.exec('PRAGMA foreign_keys=ON'); db.exec(BILLING_SCHEMA); t.after(() => db.close()); return { db, ledger: new BillingPersistence(db) }; }
const code = expected => error => error.code === expected;

test('billing v1 and v2 coexist without fictitious chapter/job fields or mutable parent foreign keys', t => {
  const { db, ledger } = fixture(t); ledger.reserve(v1()); ledger.reserve(v2());
  const writing = ledger.get('writing-request'), image = ledger.get('image-request');
  assert.deepEqual(writing.subject, { kind: 'writing-job', jobId: 'writing-job' }); assert.equal(writing.chapter, 1); assert.equal(writing.imageTaskId, null);
  assert.equal(image.subject.kind, 'image-task'); assert.equal(image.imageTaskId, 'image-task'); assert.equal(image.imageStage, 'generate');
  assert.equal(image.jobId, null); assert.equal(image.chapter, null); assert.equal(image.phase, null);
  assert.equal(db.prepare('PRAGMA foreign_key_list(billing_requests)').all().length, 0);
  assert.deepEqual(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all().map(r => r.name), ['billing_observations', 'billing_requests']);
  ledger.observe('image-request', actual(), 300); ledger.validateArchive(projectId);
});

test('strict v1 validator still rejects every image-only field, protocol, quote and observation', t => {
  const { ledger } = fixture(t);
  // Captured from the pre-v2 runtime, not regenerated from the implementation.
  assert.equal(billingHash(v1()), 'f977f3dde868df3d4776c9c13510b2f6ebebddf507031181243ff99726551a70');
  for (const value of [v1({ protocol: 'openrouter-images' }), v1({ subject: v2().subject }), v1({ billing: { ...context(), pricing: imageQuote() } }),
    v1({ billing: { ...context(), activity: { operation: 'generate' } } }), { ...v2(), version: 'billing-request-v1' }])
    assert.throws(() => validateBillingSnapshot(value));
  assert.throws(() => validateBillingSnapshotV1(v2())); assert.throws(() => normalizeBillingObservation(actual()));
  ledger.reserve(v1()); assert.throws(() => ledger.observe('writing-request', actual(), 300));
  assert.equal(ledger.get('writing-request').observationCount, 0);
});

test('v2 enforces stage/protocol/provider, exact target project and independent quote identity', () => {
  for (const value of [v2({ protocol: 'openai-completions' }), v2({ protocol: 'copilot-sdk' }),
    v2({ protocol: 'openai-images' }), v2({ billing: { ...context(), source: 'chatgpt', mode: 'subscription', pricing: undefined } }),
    v2({ billing: { ...context(), pricing: textQuote() } }), v2({ billing: { ...context(), pricing: { ...imageQuote(), modelId: 'other/image' } } }),
    v2({ billing: { ...context(), activity: { operation: 'draft' } } }), v2({ billing: { ...context(), revision: null } }),
    v2({ subject: { ...v2().subject, target: { ...cover(), projectId: 'other-project' } } }),
    v2({ subject: { ...v2().subject, target: { ...cover(), titleHash: 'f'.repeat(64) } } }), v2({ jobId: 'fake-job' }),
    v2({ subject: { ...v2().subject, stage: 'review' } })]) assert.throws(() => validateBillingSnapshot(value));
  assert.doesNotThrow(() => validateBillingSnapshot(v2()));
  assert.doesNotThrow(() => validateBillingSnapshot(v2({ subject: { ...v2().subject, target: chapter() } })));
  for (const value of [{ ...imageQuote(), pricing: [{ ...imageQuote().pricing[0], costUsd: '0.1' }] },
    { ...imageQuote(), providerTag: null }, { ...imageQuote(), pricing: [{ ...imageQuote().pricing[0], rawCostUsd: '-1' }] }]) assert.throws(() => validateImagePriceSnapshot(value));
});

test('image amounts retain all original decimal digits and equivalent reports deduplicate by original evidence', t => {
  const { db, ledger } = fixture(t), amount = '0.123456789012345678901234567890123456'; ledger.reserve(v2());
  const evidence = actual(amount); ledger.observe('image-request', evidence, 300); ledger.observe('image-request', evidence, 400);
  let row = ledger.get('image-request'); assert.equal(row.cost.amount, amount); assert.equal(row.observationCount, 1);
  assert.equal(row.observations[0].cost.raw, amount); assert.equal(row.observations[0].rawCost, amount);
  assert.equal(JSON.parse(db.prepare('SELECT payload FROM billing_observations').get().payload).cost.raw, amount);
  assert.equal(ledger.list().summary.actualUSD, amount); ledger.validateArchive(projectId);
  ledger.reserve(v2({ id: 'tiny-request' })); ledger.observe('tiny-request', actual('0.000000000000000000000000000000000001', '1e-36'), 500);
  assert.equal(ledger.list().summary.actualUSD, '0.123456789012345678901234567890123457');
});

test('image token subsets remain evidence but are never summed again into input/output totals', t => {
  const { ledger } = fixture(t); ledger.reserve(v2()); ledger.observe('image-request', imageEvidence(), 300);
  const row = ledger.get('image-request'); assert.deepEqual(row.usage, { status: 'known', inputTokens: 13, outputTokens: 17, cachedInputTokens: 3, reasoningTokens: null });
  assert.equal(row.observations[0].usage.inputImageTokens, 8); assert.equal(row.observations[0].usage.outputImageTokens, 16);
  assert.equal(ledger.list().summary.knownInputTokens, '13'); assert.equal(ledger.list().summary.knownOutputTokens, '17');
  assert.equal(row.cost.status, 'unknown'); assert.equal(row.cost.estimatedAmount, null); assert.equal(row.cost.reason, 'image-pricing-not-estimated');
  ledger.settle('image-request', success({ status: 'known', inputTokens: 20, outputTokens: 30, cachedInputTokens: null, reasoningTokens: null }), 400);
  assert.equal(ledger.list().summary.knownInputTokens, '20'); assert.equal(ledger.list().summary.knownOutputTokens, '30');
});

test('invalid image token evidence stays unknown and mismatched known totals are rejected', t => {
  const { ledger } = fixture(t); ledger.reserve(v2());
  const invalid = imageEvidence({ usage: { ...counted(), status: 'unknown', inputTokens: null, totalTokens: 999 }, usageError: 'invalid' });
  ledger.observe('image-request', invalid, 300); assert.equal(ledger.get('image-request').usage.status, 'unknown');
  assert.equal(ledger.list().summary.unknownTokenRequests, 1);
  for (const value of [imageEvidence({ usage: { ...counted(), totalTokens: 99 } }), imageEvidence({ usage: { ...counted(), inputImageTokens: 999 } }),
    imageEvidence({ usage: { ...counted(), cachedInputTokens: 999 } }), imageEvidence({ usageError: 'invalid' })]) assert.throws(() => ledger.observe('image-request', value, 400));
  assert.throws(() => ledger.observe('image-request', imageEvidence({ rawCost: '0.1', costError: 'invalid' }), 400));
  ledger.observe('image-request', imageEvidence({ rawCost: '\u0000\ninvalid', costError: 'invalid', usage: unknown() }), 450);
  assert.equal(ledger.get('image-request').observations.at(-1).rawCost, '\u0000\ninvalid');
  ledger.validateArchive(projectId);
});

test('custom image token evidence cannot claim actual USD or borrow an OpenRouter generation identity', t => {
  const { ledger } = fixture(t); ledger.reserve(v2({ protocol: 'openai-images', billing: { source: 'custom-api', mode: 'api', displayName: '私有图片API', revision: 1 } }));
  const evidence = imageEvidence({ protocol: 'openai-images', costError: 'unsupported', rawCost: '0.012' });
  ledger.observe('image-request', evidence, 300); assert.equal(ledger.get('image-request').cost.status, 'unknown');
  assert.equal(ledger.get('image-request').observations[0].rawCost, '0.012');
  for (const value of [actual('0.1'), { ...actual('0.1'), protocol: 'openai-images' }, { ...evidence, generationId: 'gen-forged' },
    { source: 'generation', generationId: 'gen-forged', cost: { currency: 'USD', amount: '0.1' } }]) assert.throws(() => ledger.observe('image-request', value, 400));
  assert.equal(ledger.get('image-request').observationCount, 1); ledger.validateArchive(projectId);
});

test('header/body IDs and differing actual amounts remain conflicts rather than overwrite', t => {
  const { ledger } = fixture(t); ledger.reserve(v2());
  ledger.observe('image-request', { source: 'image-response-header', protocol: 'openrouter-images', usage: unknown(), generationId: 'gen-header' }, 300);
  ledger.observe('image-request', { ...actual('0.1'), generationId: 'gen-body' }, 400);
  let row = ledger.get('image-request'); assert.equal(row.cost.status, 'conflict'); assert.equal(row.generationId, null); assert.equal(row.observationCount, 2);
  assert.equal(ledger.list().summary.actualUSD, '0');
  ledger.observe('image-request', actual('0.2'), 500); row = ledger.get('image-request'); assert.equal(row.cost.status, 'conflict');
  assert.equal(row.observations.filter(o => o.cost).length, 2); ledger.validateArchive(projectId);
});

test('image receipts reconcile only a uniquely observed generation and retain original cancelled outcome', t => {
  const { ledger } = fixture(t); ledger.reserve(v2());
  const outcome = { status: 'cancelled', errorCode: 'CANCELLED', usage: { status: 'unknown' } }; ledger.settle('image-request', outcome, 300);
  ledger.observe('image-request', { source: 'image-response-header', protocol: 'openrouter-images', usage: unknown(), generationId: 'gen-late' }, 400);
  const receipt = { source: 'generation', generationId: 'gen-late', cost: { currency: 'USD', amount: '0.075' } };
  assert.throws(() => ledger.observe('image-request', receipt, 500), code('BILLING_SOURCE_MISMATCH'));
  ledger.observe('image-request', receipt, 500, true); ledger.observe('image-request', receipt, 600, true);
  const row = ledger.get('image-request'); assert.equal(row.cost.amount, '0.075'); assert.equal(row.status, 'cancelled'); assert.deepEqual(row.outcome, outcome);
  assert.equal(row.observationCount, 2); assert.throws(() => ledger.observe('image-request', { ...receipt, generationId: 'gen-unobserved' }, 700, true), code('BILLING_GENERATION_MISMATCH'));
});

test('brief and review remain image subjects with text billing; subscriptions never fabricate dollar cost', t => {
  const { ledger } = fixture(t);
  const brief = v2({ id: 'brief-request', modelId: 'maker/text', protocol: 'openai-completions', subject: { ...v2().subject, stage: 'brief' }, billing: { ...context(), pricing: textQuote(), activity: { operation: 'design' } } });
  const review = v2({ id: 'review-request', modelId: 'copilot-review', protocol: 'copilot-sdk', subject: { ...v2().subject, stage: 'review', target: chapter() }, billing: { source: 'copilot', mode: 'subscription', displayName: 'Copilot 审图', revision: 1 } });
  ledger.reserve(brief); ledger.reserve(review);
  const known = { status: 'known', inputTokens: 10, outputTokens: 5, cachedInputTokens: null, reasoningTokens: null };
  ledger.settle(brief.id, success(known), 300); ledger.settle(review.id, success(known), 400);
  assert.equal(ledger.get(brief.id).cost.amount, '0.00002'); assert.equal(ledger.get(brief.id).cost.status, 'estimated');
  assert.equal(ledger.get(review.id).chapter, 7); assert.equal(ledger.get(review.id).phase, null); assert.equal(ledger.get(review.id).jobId, null);
  assert.equal(ledger.get(review.id).cost.status, 'unknown'); assert.equal(ledger.list().summary.subscriptionRequests, 1);
  assert.throws(() => ledger.observe(brief.id, actual(), 500), code('BILLING_SOURCE_MISMATCH'));
});

test('image task/stage filters bind pagination without changing writing filters or counting subsets', t => {
  const { ledger } = fixture(t); ledger.reserve(v1());
  for (let i = 0; i < 3; i++) { ledger.reserve(v2({ id: `image-${i}`, createdAt: 200 + i })); ledger.observe(`image-${i}`, actual('0.1'), 300); }
  ledger.reserve(v2({ id: 'other-task', subject: { ...v2().subject, taskId: 'another-task' } }));
  const filters = { imageTaskId: 'image-task', imageStage: 'generate', limit: 1 }, first = ledger.list(filters), next = ledger.list({ ...filters, cursor: first.nextCursor });
  assert.equal(first.summary.totalRequests, 3); assert.equal(first.summary.actualUSD, '0.3'); assert.equal(first.summary.knownInputTokens, '39');
  assert.notEqual(first.rows[0].id, next.rows[0].id); assert.deepEqual(first.summary, next.summary);
  assert.throws(() => ledger.list({ ...filters, imageTaskId: 'another-task', cursor: first.nextCursor }), code('INVALID_BILLING_CURSOR'));
  assert.equal(ledger.list({ jobId: 'writing-job' }).summary.totalRequests, 1);
  assert.equal(ledger.list({ operation: 'draft' }).summary.totalRequests, 1);
  assert.throws(() => ledger.list({ imageStage: 'draft' }), code('INVALID_BILLING_FILTER'));
});

test('image observations remain bounded and one generation cannot belong to two image or writing requests', t => {
  const { ledger } = fixture(t); ledger.reserve(v2()); ledger.reserve(v1());
  const evidence = { ...actual('0.1'), generationId: 'gen-unique-image' }; ledger.observe('image-request', evidence, 300);
  assert.throws(() => ledger.observe('writing-request', { source: 'response-header', generationId: evidence.generationId }, 400), code('BILLING_GENERATION_CONFLICT'));
  for (let i = 0; i < 127; i++) ledger.observe('image-request', imageEvidence({ providerRequestId: `req-${i}` }), 500 + i);
  assert.throws(() => ledger.observe('image-request', imageEvidence({ providerRequestId: 'overflow' }), 700), code('BILLING_OBSERVATION_LIMIT'));
  assert.equal(BILLING_IMAGE_OBSERVATION_MAX_BYTES, 4096); assert.throws(() => normalizeImageBillingObservation(imageEvidence({ upstreamProvider: 'x'.repeat(5000) })));
  ledger.validateArchive(projectId);
});

test('archive validation and merge retain image evidence and reject rehashed version confusion or price tampering', t => {
  const source = fixture(t), target = fixture(t); source.ledger.reserve(v1()); source.ledger.reserve(v2()); source.ledger.observe('image-request', actual('0.02', '2e-2'), 300);
  for (const row of source.db.prepare('SELECT * FROM billing_requests').all()) target.ledger.reserve(JSON.parse(row.snapshot));
  for (const row of source.db.prepare('SELECT * FROM billing_observations').all()) { const value = JSON.parse(row.payload); target.ledger.mergeObservation(value); target.ledger.mergeObservation(value); }
  target.ledger.validateArchive(projectId); assert.equal(target.ledger.list().summary.actualUSD, '0.02');
  assert.deepEqual(target.ledger.get('image-request'), source.ledger.get('image-request'));
  const original = v2(), corrupted = { ...original, version: 'billing-request-v1' };
  target.db.prepare('UPDATE billing_requests SET snapshot=?,snapshot_hash=? WHERE request_id=?').run(JSON.stringify(corrupted), billingHash(corrupted), original.id);
  assert.throws(() => target.ledger.validateArchive(projectId));
  target.db.prepare('UPDATE billing_requests SET snapshot=?,snapshot_hash=? WHERE request_id=?').run(JSON.stringify(original), billingHash(original), original.id);
  const obs = JSON.parse(target.db.prepare('SELECT payload FROM billing_observations').get().payload); obs.cost.raw = '0.03';
  const { id: _id, requestId, projectId: _projectId, observedAt: _time, ...input } = obs; obs.id = billingHash({ requestId, input });
  target.db.prepare('UPDATE billing_observations SET id=?,payload=?').run(obs.id, JSON.stringify(obs));
  assert.throws(() => target.ledger.validateArchive(projectId));
});
