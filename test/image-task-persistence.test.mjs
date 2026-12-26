import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import sharp from 'sharp';
import { NovelStore } from '../dist/core/store.js';
import { BillingPersistence } from '../dist/billing/persistence.js';
import { creationContext } from '../dist/creation/persistence.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { ImagePersistence, IMAGE_PORTABLE_TABLES, imageOutputBytes, storedImageOutput, validateImageTaskArchive } from '../dist/images/persistence.js';
import { resolveImageTaskContext, imageTargetCurrent, validateImageSceneSource } from '../dist/images/context.js';
import { imageBytesHash, imageTaskHash, validateImageTarget, validateImageBrief, validateImageReview } from '../dist/images/domain.js';
import { prepareGeneratedImage, preparedGeneratedImage, prepareImageReviewDelivery } from '../dist/images/admission.js';

const root = resolve('.test-runs'), code = expected => error => error?.code === expected;
const success = () => ({ status: 'succeeded', usage: { status: 'unknown' }, errorCode: null });
const failed = () => ({ status: 'failed', usage: { status: 'unknown' }, errorCode: 'PROVIDER_ERROR' });
const reviewPayload = () => ({ version: 'image-review-v1', status: 'pass', summary: '机制夹具：已传输对应图片。', issues: [] });
const metadata = stage => ({ connectionId: 'fixture-connection', modelId: stage === 'generate' ? 'fixture/image' : 'fixture/text',
  protocol: stage === 'generate' ? 'openrouter-images' : 'openai-completions',
  billing: { source: 'openrouter', mode: 'api', displayName: '图片任务机制夹具', revision: 1 } });
const evidence = amount => ({ source: 'image-response', protocol: 'openrouter-images',
  usage: { status: 'unknown', inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null,
    inputImageTokens: null, inputTextTokens: null, outputImageTokens: null, outputTextTokens: null },
  cost: { currency: 'USD', amount, raw: amount }, rawCost: amount });

function fixture(t, { chapter = false } = {}) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'image-task-'));
  const f = { dir, path: join(dir, 'novel.sqlite'), now: 20_000, generation: 0, current: true, failOutput: false, hooks: [] };
  const stores = [], databases = [];
  t.after(() => { for (const s of stores) s.close(); for (const db of databases) if (db.isOpen) db.close();
    const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  const novel = new NovelStore(f.path, { now: () => f.now }); stores.push(novel);
  f.project = novel.createProject({ title: '渡口图片机制夹具', genres: ['关系', '悬疑'], brief: 'BRIEF_SECRET_幕后真相不得进入公开图片。' });
  const job = novel.createJob(f.project.id, 1, chapter ? { planningMode: 'legacy', inceptionMode: 'legacy' } : {});
  const lease = novel.claimJob(f.project.id, job.id);
  if (chapter) {
    f.candidate = novel.saveCandidate(lease, { text: '𠮷把铜钥匙放在窗台。门外的雨还没有停。', baseCanonRevision: 0, policyHash: f.project.policyHash });
    for (const kind of ['continuity', 'state']) novel.recordCheck(lease, { projectId: f.project.id, candidateId: f.candidate.id, kind,
      status: 'pass', issues: [], summary: '确定性机制报告。', textHash: f.candidate.textHash, baseCanonRevision: 0,
      policyHash: f.project.policyHash, ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
    novel.commitCandidate(lease, { candidateId: f.candidate.id, operationId: 'fixture-publish' });
    f.project = novel.getProject(f.project.id);
    f.target = { kind: 'chapter', projectId: f.project.id, visibility: 'official', chapter: 1, candidateId: f.candidate.id,
      textHash: f.candidate.textHash, contextId: null, contextHash: null, revisionJobId: null };
  } else {
    for (let i = 0; i < 4; i++) {
      let state = novel.getJobCreation(f.project.id, job.id).state;
      state = novel.beginCreationAttempt(lease, { revision: state.revision, hash: state.hash }).state;
      novel.submitCreation(lease, { revision: state.revision, hash: state.hash }, creationSubmission(creationContext(state, f.project)));
    }
    f.target = { kind: 'cover', projectId: f.project.id, title: f.project.title, titleHash: imageBytesHash(f.project.title),
      creationRef: novel.getRunCreativeDesign(f.project.id, job.id).ref };
    novel.cancelJob(f.project.id, job.id);
  }
  novel.close();
  f.host = {
    now: () => f.now, projectTitle: () => f.project.title, restorationGeneration: () => f.generation, assertAvailable() {},
    resolveContext: (pid, target, input) => resolveImageTaskContext(f.db, f.project, target, input),
    validateScene: (pid, target, scene) => validateImageSceneSource(f.db, pid, target, scene),
    targetCurrent: (pid, target) => f.current && imageTargetCurrent(f.db, f.project, target),
    reserveBilling: snapshot => f.ledger.reserve(snapshot),
    observeBilling: (id, input) => { const n = f.ledger.get(id).observationCount; return f.ledger.observe(id, input, f.now).observationCount > n; },
    settleBilling: (id, outcome, now) => f.ledger.settle(id, outcome, now),
    requestReserved: id => f.hooks.push(['reserve', id]), observationRecorded: (id, inserted) => f.hooks.push(['observation', id, inserted]),
    outputRecorded: id => { if (f.failOutput) throw Error('fixture capacity rollback'); f.hooks.push(['output', id]); },
    requestSettled: id => f.hooks.push(['settle', id]), accountingClosed: id => f.hooks.push(['close', id]),
  };
  f.open = () => { const db = new DatabaseSync(f.path); db.exec('PRAGMA foreign_keys=ON'); databases.push(db); return db; };
  f.reopen = () => { if (f.db?.isOpen) f.db.close(); f.db = f.open(); f.ledger = new BillingPersistence(f.db); f.images = new ImagePersistence(f.db, f.host); };
  f.tx = body => { f.db.exec('BEGIN IMMEDIATE'); try { const value = body(); f.db.exec('COMMIT'); return value; } catch (error) { f.db.exec('ROLLBACK'); throw error; } };
  f.reopen(); return f;
}
function start(f, overrides = {}) {
  const input = { target: structuredClone(f.target), intent: '让雨夜显得安静，为书名留白。', references: [],
    policy: { maxBriefRequests: 3, maxGenerationRequests: 3, maxReviewRequests: 3, autoAdopt: true }, ...overrides };
  const task = f.tx(() => f.images.create(f.project.id, input)), lease = f.tx(() => f.images.claim(f.project.id, task.id));
  return { task, lease, input };
}
function briefPayload(f, flow) {
  const c = flow.task.context;
  return { version: 'image-brief-v1', purpose: '为当前版本制定画面。', composition: '主体在下方，顶部留白。', prompt: '雨夜，一把铜钥匙放在窗台上，克制的冷暖色。',
    required: [...c.requirements], excluded: ['书名和作者文字'], sourceUses: c.sources.map(s => ({ id: s.id, hash: s.hash, rationale: '画面依据来自确切版本。' })),
    references: c.sources.filter(s => s.kind.endsWith('image')).map(s => ({ id: s.id, hash: s.hash, purpose: s.purpose })),
    scene: f.target.kind === 'chapter' ? { candidateId: f.candidate.id, textHash: f.candidate.textHash, start: 0, end: 1, quoteHash: imageBytesHash('𠮷') } : null,
    output: { aspectRatio: '2:3', leaveTitleSpace: true } };
}
function brief(f, flow) {
  const request = f.tx(() => f.images.beginRequest(flow.lease, { stage: 'brief', metadata: metadata('brief') }));
  f.tx(() => f.images.settle(request.ticket, success()));
  const result = f.tx(() => f.images.saveBrief(flow.lease, request.ticket.requestId, briefPayload(f, flow)));
  f.tx(() => f.images.close(request.ticket)); return { ...flow, brief: result, briefRequest: request };
}
async function prepared(f, request, colour = '#335577') {
  const bytes = await sharp({ create: { width: 24, height: 36, channels: 3, background: colour } }).png().toBuffer();
  return { bytes, cap: await prepareGeneratedImage(f.project.id, request.ticket.requestId, bytes, 'png') };
}
async function generate(f, flow) {
  const request = f.tx(() => f.images.beginRequest(flow.lease, { stage: 'generate', metadata: metadata('generate'), briefId: flow.brief.id,
    request: { version: 'fixture-wire-v1', prompt: flow.brief.payload.prompt } }));
  const image = await prepared(f, request);
  const output = f.tx(() => f.images.recordReceived(request.ticket, image.cap));
  f.tx(() => { f.images.observe(request.ticket, evidence('0.0123')); f.images.settle(request.ticket, success()); f.images.close(request.ticket); });
  return { ...flow, generateRequest: request, image, output };
}
function beginReview(f, flow) { return f.tx(() => f.images.beginRequest(flow.lease, { stage: 'review', metadata: metadata('review'), briefId: flow.brief.id, outputId: flow.output.id })); }
function proof(f, request) {
  const view = f.images.reviewImage(request.ticket);
  return prepareImageReviewDelivery({ projectId: f.project.id, requestId: request.ticket.requestId, outputId: view.outputId, viewHash: view.hash }, view.data, Buffer.from(view.data));
}
function reviewed(f, flow) {
  const request = beginReview(f, flow), delivery = proof(f, request);
  const review = f.tx(() => { f.images.settle(request.ticket, success()); f.images.recordDelivery(request.ticket, delivery);
    const value = f.images.saveReview(flow.lease, request.ticket.requestId, reviewPayload()); f.images.close(request.ticket); return value; });
  return { ...flow, review, reviewRequest: request, delivery };
}
const adoption = flow => ({ outputId: flow.output.id, reviewId: flow.review.id, expectedBindingRevision: 0, mode: 'automatic' });
function archive(f, verify) {
  f.db.exec('BEGIN'); try { f.db.exec('UPDATE image_tasks SET lease_token=NULL,lease_until=NULL'); validateImageTaskArchive(f.db, f.project.id, verify); }
  finally { f.db.exec('ROLLBACK'); }
}
async function archiveProof(f) {
  const results = new Map();
  for (const row of f.db.prepare('SELECT id FROM image_received_outputs WHERE project_id=?').iterate(f.project.id)) {
    const output = storedImageOutput(f.db, f.project.id, row.id), raw = imageOutputBytes(f.db, f.project.id, row.id, 'raw');
    const cap = await prepareGeneratedImage(f.project.id, row.id, raw.data, output.artifact.format), replay = preparedGeneratedImage(cap, f.project.id, row.id);
    assert.equal(replay.artifactHash, output.artifactHash); assert.deepEqual(replay.view, Buffer.from(imageOutputBytes(f.db, f.project.id, row.id, 'view').data));
    results.set(row.id, replay.artifactHash);
  }
  return output => assert.equal(results.get(output.id), output.artifactHash);
}

test('image task freezes authoritative source context, user intent and strict policy in a real transaction', t => {
  const f = fixture(t), flow = start(f);
  flow.input.intent = '后续变化'; flow.input.target.title = '变化'; flow.input.policy.maxBriefRequests = 99;
  assert.equal(f.images.get(f.project.id, flow.task.id).context.intent, '让雨夜显得安静，为书名留白。');
  assert.equal(f.images.get(f.project.id, flow.task.id).policy.maxBriefRequests, 3);
  assert.doesNotMatch(flow.task.context.text, /BRIEF_SECRET_|AUTHOR_SECRET_|FUTURE_ENDING_/);
  assert.throws(() => f.images.create(f.project.id, { ...flow.input, target: f.target }), code('IMAGE_TRANSACTION_REQUIRED'));
  for (const policy of [{ ...flow.task.policy, maxBriefRequests: 0 }, { ...flow.task.policy, maxGenerationRequests: 101 }, { ...flow.task.policy, extra: true }])
    assert.throws(() => f.tx(() => f.images.create(f.project.id, { ...flow.input, target: f.target, policy })));
  assert.throws(() => validateImageTarget({ ...f.target, titleHash: 'a'.repeat(64) }));
  assert.throws(() => f.tx(() => f.images.beginRequest(flow.lease, { stage: 'generate', metadata: metadata('generate') })));
  assert.equal(f.ledger.list().summary.totalRequests, 0);
});

test('brief to generated bytes to actual wire review to CAS adoption survives SQLite reopen', async t => {
  const f = fixture(t), flow = reviewed(f, await generate(f, brief(f, start(f))));
  const binding = f.tx(() => f.images.adopt(flow.lease, adoption(flow)));
  assert.equal(binding.revision, 1); assert.equal(f.images.get(f.project.id, flow.task.id).status, 'completed');
  assert.equal(f.ledger.list().summary.totalRequests, 3); assert.equal(f.ledger.list().summary.actualUSD, '0.0123');
  f.reopen(); assert.deepEqual(f.images.binding(f.project.id, 'cover'), binding);
  assert.deepEqual(Buffer.from(imageOutputBytes(f.db, f.project.id, flow.output.id, 'raw').data), flow.image.bytes);
  assert.deepEqual(f.tx(() => f.images.adopt(flow.lease, adoption(flow))), binding);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM image_bindings').get().n, 1);
  assert.throws(() => archive(f), code('IMAGE_OUTPUT_VERIFICATION_REQUIRED')); archive(f, await archiveProof(f)); f.ledger.validateArchive(f.project.id);
});

test('brief source-use and scene checks bind codepoint ranges to the actual chapter payload', t => {
  const f = fixture(t, { chapter: true }), flow = start(f), request = f.tx(() => f.images.beginRequest(flow.lease, { stage: 'brief', metadata: metadata('brief') }));
  f.tx(() => f.images.settle(request.ticket, success())); const payload = briefPayload(f, flow);
  assert.throws(() => f.tx(() => f.images.saveBrief(flow.lease, request.ticket.requestId, { ...payload, scene: { ...payload.scene, end: 2 } })), code('IMAGE_SCENE_SOURCE'));
  assert.throws(() => validateImageBrief({ ...payload, sourceUses: [{ ...payload.sourceUses[0], hash: 'f'.repeat(64) }] }, flow.task.context));
  assert.throws(() => validateImageBrief({ ...payload, required: [] }, flow.task.context));
  const stored = f.tx(() => f.images.saveBrief(flow.lease, request.ticket.requestId, payload)); assert.equal(stored.payload.scene.quoteHash, imageBytesHash('𠮷'));
  archive(f);
  f.tx(() => f.db.prepare('UPDATE image_tasks SET context=?,context_hash=? WHERE id=?').run(JSON.stringify({ ...flow.task.context, text: '伪造的正文' }), imageTaskHash({ ...flow.task.context, text: '伪造的正文' }), flow.task.id));
  assert.throws(() => archive(f), code('IMAGE_ARCHIVE_CONFLICT'));
});

test('cancelled task still accepts its original owner late image and fee without adoption rights', async t => {
  const f = fixture(t), flow = brief(f, start(f)), request = f.tx(() => f.images.beginRequest(flow.lease, { stage: 'generate', metadata: metadata('generate'), briefId: flow.brief.id }));
  const image = await prepared(f, request); f.tx(() => f.images.cancel(f.project.id, flow.task.id));
  assert.throws(() => f.tx(() => f.images.recordReceived({ ...request.ticket, token: 'wrong-token' }, image.cap)), code('IMAGE_REQUEST_OWNER'));
  const output = f.tx(() => f.images.recordReceived(request.ticket, image.cap));
  f.tx(() => { f.images.observe(request.ticket, evidence('0.07')); f.images.settle(request.ticket, success()); f.images.close(request.ticket); });
  assert.equal(output.id, request.ticket.requestId); assert.equal(f.ledger.list().summary.actualUSD, '0.07');
  assert.equal(f.images.get(f.project.id, flow.task.id).status, 'cancelled'); assert.equal(f.images.binding(f.project.id, 'cover'), null);
  assert.throws(() => f.tx(() => f.images.beginRequest(flow.lease, { stage: 'review', metadata: metadata('review'), briefId: flow.brief.id, outputId: output.id })), code('IMAGE_LEASE_LOST'));
  f.reopen(); assert.equal(storedImageOutput(f.db, f.project.id, output.id).artifactHash, output.artifactHash);
});

test('retained authority permits late original bytes and expense after restorable task rows disappear', async t => {
  const f = fixture(t), flow = brief(f, start(f)), request = f.tx(() => f.images.beginRequest(flow.lease, { stage: 'generate', metadata: metadata('generate'), briefId: flow.brief.id }));
  const image = await prepared(f, request); f.generation++;
  f.tx(() => { f.db.exec('DELETE FROM image_briefs; DELETE FROM image_attempts; DELETE FROM image_tasks'); });
  const output = f.tx(() => { const result = f.images.recordReceived(request.ticket, image.cap); f.images.observe(request.ticket, evidence('0.09'));
    f.images.settle(request.ticket, success()); f.images.close(request.ticket); return result; });
  assert.equal(f.images.list(f.project.id).length, 0); assert.equal(f.ledger.list().summary.actualUSD, '0.09');
  assert.deepEqual(output.brief, flow.brief.payload); archive(f, await archiveProof(f));
  assert.equal(IMAGE_PORTABLE_TABLES.includes('image_request_authorities'), false);
});

test('real second SQLite connection cannot steal an active lease; expiry fences task mutation but preserves old request accounting', t => {
  const f = fixture(t), flow = start(f, { policy: { maxBriefRequests: 2, maxGenerationRequests: 1, maxReviewRequests: 1, autoAdopt: true } }), secondDb = f.open(), second = new ImagePersistence(secondDb, f.host);
  secondDb.exec('BEGIN IMMEDIATE'); assert.throws(() => second.claim(f.project.id, flow.task.id), code('IMAGE_TASK_BUSY')); secondDb.exec('ROLLBACK');
  const request = f.tx(() => f.images.beginRequest(flow.lease, { stage: 'brief', metadata: metadata('brief') }));
  f.now += 300001; secondDb.exec('BEGIN IMMEDIATE'); const next = second.claim(f.project.id, flow.task.id); secondDb.exec('COMMIT');
  assert.equal(next.fence, flow.lease.fence + 1);
  assert.throws(() => f.tx(() => f.images.heartbeat(flow.lease)), code('IMAGE_LEASE_LOST'));
  const restarted = f.tx(() => f.images.beginRequest(next, { stage: 'brief', metadata: metadata('brief') }));
  assert.notEqual(restarted.ticket.requestId, request.ticket.requestId);
  assert.throws(() => f.tx(() => f.images.beginRequest(next, { stage: 'brief', metadata: metadata('brief') })), code('IMAGE_REQUEST_BUSY'));
  f.tx(() => { f.images.settle(request.ticket, failed()); f.images.close(request.ticket); });
  f.tx(() => { f.images.settle(restarted.ticket, success()); f.images.close(restarted.ticket); });
  assert.equal(f.ledger.get(request.ticket.requestId).status, 'failed'); assert.equal(f.ledger.get(restarted.ticket.requestId).status, 'succeeded');
  assert.equal(f.ledger.list().summary.totalRequests, 2);
  assert.throws(() => f.tx(() => f.images.beginRequest(next, { stage: 'brief', metadata: metadata('brief') })), code('IMAGE_REQUEST_LIMIT'));
});

test('failed transaction preserves real-byte preparation capability for exact retry and rejects forged or cross-request JSON', async t => {
  const f = fixture(t), flow = brief(f, start(f)), request = f.tx(() => f.images.beginRequest(flow.lease, { stage: 'generate', metadata: metadata('generate'), briefId: flow.brief.id }));
  const image = await prepared(f, request); assert.throws(() => f.tx(() => f.images.recordReceived(request.ticket, {})), code('IMAGE_OUTPUT_CAPABILITY'));
  assert.throws(() => preparedGeneratedImage(image.cap, f.project.id, 'other-request'), code('IMAGE_OUTPUT_CAPABILITY'));
  f.failOutput = true; assert.throws(() => f.tx(() => f.images.recordReceived(request.ticket, image.cap)), /fixture capacity rollback/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM image_received_outputs').get().n, 0); assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM image_asset_bytes').get().n, 0);
  f.failOutput = false; const first = f.tx(() => f.images.recordReceived(request.ticket, image.cap));
  assert.deepEqual(f.tx(() => f.images.recordReceived(request.ticket, image.cap)), first);
  const other = await prepared(f, request, '#992233'); assert.throws(() => f.tx(() => f.images.recordReceived(request.ticket, other.cap)), code('IMAGE_OUTPUT_CONFLICT'));
  assert.deepEqual(Buffer.from(imageOutputBytes(f.db, f.project.id, first.id, 'raw').data), image.bytes);
});

test('review requires successful actual-byte delivery, not matching caller hashes or model claims', async t => {
  const f = fixture(t), flow = await generate(f, brief(f, start(f))), request = beginReview(f, flow), view = f.images.reviewImage(request.ticket), delivery = proof(f, request);
  const input = { projectId: f.project.id, requestId: request.ticket.requestId, outputId: view.outputId, viewHash: view.hash };
  assert.throws(() => prepareImageReviewDelivery(input, view.data, Buffer.from('not the image')), code('IMAGE_DELIVERY_BYTES'));
  assert.throws(() => f.tx(() => f.images.recordDelivery(request.ticket, { ...input, wireHash: view.hash, bytes: view.data.length })), code('IMAGE_DELIVERY_CAPABILITY'));
  assert.throws(() => f.tx(() => f.images.recordDelivery(request.ticket, delivery)), code('IMAGE_REVIEW_DELIVERY'));
  f.tx(() => f.images.settle(request.ticket, success()));
  assert.throws(() => f.tx(() => f.images.saveReview(flow.lease, request.ticket.requestId, reviewPayload())), code('IMAGE_REVIEW_UNSEEN'));
  f.tx(() => f.images.recordDelivery(request.ticket, delivery));
  const review = f.tx(() => f.images.saveReview(flow.lease, request.ticket.requestId, reviewPayload())); assert.equal(review.payload.status, 'pass');
  assert.throws(() => validateImageReview({ ...reviewPayload(), issues: [{ code: 'wrong-face', severity: 'major', message: '与要求不同' }] }));
});

test('closed request cannot append a new brief, review, delivery or accounting observation', async t => {
  const f = fixture(t), first = start(f), request = f.tx(() => f.images.beginRequest(first.lease, { stage: 'brief', metadata: metadata('brief') }));
  f.tx(() => { f.images.settle(request.ticket, success()); f.images.close(request.ticket); });
  assert.throws(() => f.tx(() => f.images.saveBrief(first.lease, request.ticket.requestId, briefPayload(f, first))), code('IMAGE_ACCOUNTING_CLOSED'));
  const flow = await generate(f, brief(f, start(f))), r = beginReview(f, flow), delivery = proof(f, r);
  f.tx(() => { f.images.settle(r.ticket, success()); f.images.recordDelivery(r.ticket, delivery); f.images.close(r.ticket); });
  assert.throws(() => f.tx(() => f.images.saveReview(flow.lease, r.ticket.requestId, reviewPayload())), code('IMAGE_ACCOUNTING_CLOSED'));
  assert.deepEqual(f.tx(() => f.images.saveBrief(flow.lease, flow.briefRequest.ticket.requestId, flow.brief.payload)), flow.brief);
  f.tx(() => f.images.observe(flow.generateRequest.ticket, evidence('0.0123')));
  assert.throws(() => f.tx(() => f.images.observe(flow.generateRequest.ticket, evidence('0.99'))), code('IMAGE_ACCOUNTING_CLOSED'));
  assert.equal(f.ledger.get(flow.generateRequest.ticket.requestId).observationCount, 1);
  const third = await generate(f, brief(f, start(f))), unseen = beginReview(f, third), p = proof(f, unseen);
  f.tx(() => { f.images.settle(unseen.ticket, success()); f.images.close(unseen.ticket); });
  assert.throws(() => f.tx(() => f.images.recordDelivery(unseen.ticket, p)), code('IMAGE_ACCOUNTING_CLOSED'));
});

test('late review still settles billing but cannot attach delivery to a restored failed or missing attempt', async t => {
  for (const removed of [false, true]) {
    const f = fixture(t), flow = await generate(f, brief(f, start(f))), request = beginReview(f, flow), delivery = proof(f, request);
    f.generation++;
    f.tx(() => {
      if (removed) f.db.exec('DELETE FROM image_briefs; DELETE FROM image_attempts; DELETE FROM image_tasks');
      else f.db.prepare('UPDATE image_attempts SET outcome=?,finished_at=? WHERE request_id=?').run(JSON.stringify(failed()), f.now, request.ticket.requestId);
      f.images.settle(request.ticket, success());
    });
    assert.throws(() => f.tx(() => f.images.recordDelivery(request.ticket, delivery)), code('IMAGE_REVIEW_DELIVERY'));
    f.tx(() => f.images.close(request.ticket));
    assert.equal(f.ledger.get(request.ticket.requestId).status, 'succeeded');
    assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM image_deliveries').get().n, 0);
    archive(f, await archiveProof(f));
  }
});

test('target CAS and adoption policy reject stale or competing adoption without losing received bytes', async t => {
  const f = fixture(t), first = reviewed(f, await generate(f, brief(f, start(f)))), second = reviewed(f, await generate(f, brief(f, start(f))));
  f.current = false; assert.throws(() => f.tx(() => f.images.adopt(first.lease, adoption(first))), code('IMAGE_TARGET_CHANGED'));
  f.current = true; f.tx(() => f.images.adopt(first.lease, adoption(first)));
  assert.throws(() => f.tx(() => f.images.adopt(second.lease, adoption(second))), code('IMAGE_BINDING_CONFLICT'));
  assert.equal(f.images.binding(f.project.id, 'cover').outputId, first.output.id);
  const replacement = f.tx(() => f.images.adopt(second.lease, { ...adoption(second), expectedBindingRevision: 1 })); assert.equal(replacement.revision, 2);
  const policy = { maxBriefRequests: 3, maxGenerationRequests: 3, maxReviewRequests: 3, autoAdopt: false };
  const third = reviewed(f, await generate(f, brief(f, start(f, { policy }))));
  assert.throws(() => f.tx(() => f.images.adopt(third.lease, { ...adoption(third), expectedBindingRevision: 2 })), code('IMAGE_ADOPTION_POLICY'));
  assert.equal(f.tx(() => f.images.adopt(third.lease, { ...adoption(third), expectedBindingRevision: 2, mode: 'manual' })).revision, 3);
  archive(f, await archiveProof(f));
});

test('paid request caps survive deletion of restorable attempts and count orphan imported billing snapshots', t => {
  const f = fixture(t), policy = { maxBriefRequests: 1, maxGenerationRequests: 1, maxReviewRequests: 1, autoAdopt: true }, flow = start(f, { policy });
  const request = f.tx(() => f.images.beginRequest(flow.lease, { stage: 'brief', metadata: metadata('brief') }));
  f.tx(() => { f.images.settle(request.ticket, failed()); f.images.close(request.ticket); f.db.prepare('DELETE FROM image_attempts WHERE request_id=?').run(request.ticket.requestId); });
  assert.throws(() => f.tx(() => f.images.beginRequest(flow.lease, { stage: 'brief', metadata: metadata('brief') })), code('IMAGE_REQUEST_LIMIT'));
  const other = start(f, { policy }), snapshot = structuredClone(f.ledger.get(request.ticket.requestId).snapshot);
  snapshot.id = 'imported-request'; snapshot.subject.taskId = other.task.id; snapshot.subject.attemptId = 'imported-attempt';
  f.ledger.reserve(snapshot, failed(), f.now);
  assert.throws(() => f.tx(() => f.images.beginRequest(other.lease, { stage: 'brief', metadata: metadata('brief') })), code('IMAGE_REQUEST_LIMIT'));
  assert.equal(f.ledger.list().summary.totalRequests, 2);
});

test('restoration generation fences live adoption but original late owner settles independent billing', t => {
  const f = fixture(t), flow = start(f), request = f.tx(() => f.images.beginRequest(flow.lease, { stage: 'brief', metadata: metadata('brief') }));
  f.generation++;
  assert.throws(() => f.tx(() => f.images.heartbeat(flow.lease)), code('IMAGE_LEASE_LOST'));
  f.tx(() => { f.db.prepare('UPDATE image_attempts SET outcome=?,finished_at=? WHERE request_id=?').run(JSON.stringify(failed()), f.now, request.ticket.requestId);
    f.images.settle(request.ticket, success()); f.images.close(request.ticket); });
  assert.equal(f.images.getAttempt(f.project.id, request.ticket.requestId).outcome.status, 'failed');
  assert.equal(f.ledger.get(request.ticket.requestId).outcome.status, 'succeeded');
  archive(f);
});

test('published historical chapter can start and finish an illustration after official pointer changes but cannot adopt it', async t => {
  const f = fixture(t, { chapter: true }), existing = start(f);
  const newer = { ...f.candidate, id: 'replacement-candidate', text: '新稿中的人已经离开窗台。', textHash: imageBytesHash('新稿中的人已经离开窗台。') };
  f.tx(() => {
    f.db.prepare('INSERT INTO candidates VALUES(?,?,?,?)').run(newer.id, f.project.id, newer.jobId, JSON.stringify(newer));
    f.db.prepare('INSERT INTO chapter_versions VALUES(?,?,?,?,?,1,NULL,NULL)').run(newer.id, f.project.id, 1, 2, f.now);
    f.db.prepare('UPDATE accepted SET candidate_id=?,canon_revision=2 WHERE project_id=? AND chapter=1').run(newer.id, f.project.id);
  });
  assert.equal(imageTargetCurrent(f.db, f.project, f.target), false);
  const historical = start(f);
  for (const started of [existing, historical]) {
    const flow = reviewed(f, await generate(f, brief(f, started)));
    assert.equal(flow.output.target.candidateId, f.candidate.id);
    assert.throws(() => f.tx(() => f.images.adopt(flow.lease, adoption(flow))), code('IMAGE_TARGET_CHANGED'));
  }
  assert.equal(f.images.binding(f.project.id, 'chapter:1'), null); assert.equal(f.ledger.list().summary.totalRequests, 6);
  archive(f, await archiveProof(f));
});

test('archive rejects tampered result pixels, binding, request identity and fabricated image-review delivery', async t => {
  const f = fixture(t), flow = reviewed(f, await generate(f, brief(f, start(f)))); f.tx(() => f.images.adopt(flow.lease, adoption(flow)));
  const verify = await archiveProof(f); archive(f, verify);
  const corruptions = [
    () => f.db.prepare("UPDATE image_asset_bytes SET data_base64=? WHERE output_id=? AND role='raw'").run(Buffer.from('forged').toString('base64'), flow.output.id),
    () => f.db.prepare('UPDATE image_received_outputs SET brief_hash=? WHERE id=?').run('a'.repeat(64), flow.output.id),
    () => f.db.prepare('UPDATE image_deliveries SET wire_hash=? WHERE request_id=?').run('a'.repeat(64), flow.reviewRequest.ticket.requestId),
    () => f.db.prepare('UPDATE image_bindings SET revision=3 WHERE output_id=?').run(flow.output.id),
    () => f.db.prepare("UPDATE image_tasks SET status='running',phase='review' WHERE id=?").run(flow.task.id),
    () => { const a = f.images.getAttempt(f.project.id, flow.reviewRequest.ticket.requestId); a.snapshot.metadata.modelId = 'other-model';
      f.db.prepare('UPDATE image_attempts SET snapshot=? WHERE request_id=?').run(JSON.stringify(a.snapshot), a.requestId); },
    () => f.db.prepare('DELETE FROM image_deliveries WHERE request_id=?').run(flow.reviewRequest.ticket.requestId),
  ];
  for (const corrupt of corruptions) { f.db.exec('BEGIN'); try { corrupt(); assert.throws(() => validateImageTaskArchive(f.db, f.project.id, verify)); } finally { f.db.exec('ROLLBACK'); } }
  archive(f, verify);
});

test('self-consistent rehashed archive cannot replace a frozen cover title with one absent from the approved design', t => {
  const f = fixture(t), flow = start(f), forgedTarget = { ...f.target, title: '设计中没有这本书', titleHash: imageBytesHash('设计中没有这本书') };
  const forgedContext = structuredClone(flow.task.context); forgedContext.target = forgedTarget;
  const text = JSON.parse(forgedContext.text); text.title = forgedTarget.title; forgedContext.text = JSON.stringify(text);
  f.tx(() => f.db.prepare('UPDATE image_tasks SET target=?,context=?,context_hash=? WHERE id=?')
    .run(JSON.stringify(forgedTarget), JSON.stringify(forgedContext), imageTaskHash(forgedContext), flow.task.id));
  assert.throws(() => archive(f), code('IMAGE_SOURCE_SCOPE'));
});

test('all image task portable tables use project identities and TEXT or INTEGER storage without authority export', t => {
  const f = fixture(t);
  for (const name of IMAGE_PORTABLE_TABLES) { const columns = f.db.prepare(`PRAGMA table_info(${name})`).all();
    assert.ok(columns.some(c => c.name === 'project_id')); assert.ok(columns.every(c => ['TEXT', 'INTEGER'].includes(c.type))); }
  for (const table of ['image_request_authorities', 'image_received_outputs'])
    assert.equal(f.db.prepare(`PRAGMA foreign_key_list(${table})`).all().length, 0);
});
