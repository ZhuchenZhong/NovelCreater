import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { creationContext } from '../dist/creation/persistence.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { omitImageTables, omitEmptyMaterialUpdateTables } from './helpers/backup-schema.mjs';
import { imageTaskHash } from '../dist/images/domain.js';
import { prepareGeneratedImage, prepareImageReviewDelivery } from '../dist/images/admission.js';
import { IMAGE_PORTABLE_TABLES } from '../dist/images/persistence.js';
import { imageArtifactHash } from '../dist/materials/image-contract.js';
import { verifyArchivedImageOutputs } from '../dist/backup/validate-images.js';
import { BACKUP_FILE_LIMITS, createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { decodeBackupBlockFile } from '../dist/backup/block-codec.js';

const code = expected => error => error?.code === expected;
const success = { status: 'succeeded', usage: { status: 'unknown' }, errorCode: null };
const metadata = stage => ({ connectionId: `connection-${stage}`, modelId: `fixture/${stage}`, protocol: stage === 'generate' ? 'openrouter-images' : 'openai-completions',
  billing: { source: 'openrouter', mode: 'api', displayName: '备份机制夹具', revision: 1 } });
const seal = value => { const archive = structuredClone(value); omitEmptyMaterialUpdateTables(archive); const { hash, ...body } = archive; return JSON.stringify({ ...body, hash: imageTaskHash(body) }); };
function fixture(t) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'image-task-backup-')), stores = [], f = { directory, now: 20_000, options: { scratchDirectory: directory } };
  f.open = (name, options = {}) => { const store = new NovelStore(join(directory, name), { now: () => f.now, ...options }); stores.push(store); return store; };
  f.store = f.open('source.sqlite'); f.project = f.store.createProject({ title: '渡口的雨与灯', brief: '图片备份机制夹具，无模型调用。', genres: ['关系'] });
  const job = f.store.createJob(f.project.id, 1), lease = f.store.claimJob(f.project.id, job.id);
  for (let i = 0; i < 4; i++) {
    const state = f.store.getJobCreation(f.project.id, job.id).state;
    const admitted = f.store.beginCreationAttempt(lease, { revision: state.revision, hash: state.hash }).state;
    f.store.submitCreation(lease, { revision: admitted.revision, hash: admitted.hash }, creationSubmission(creationContext(admitted, f.project)));
  }
  const state = f.store.getJobCreation(f.project.id, job.id).state;
  f.target = { kind: 'cover', projectId: f.project.id, title: f.project.title, titleHash: hashText(f.project.title),
    creationRef: { revision: state.revision, hash: state.hash, inputHash: state.inputHash } };
  f.store.pauseJob(f.project.id, job.id);
  t.after(() => { for (const store of stores) store.close(); const child = relative(root, directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  return f;
}
function task(f, policy = {}) {
  const imageTask = f.store.createImageTask(f.project.id, { target: f.target, intent: '只画公开的渡口与灯，不画秘密。', references: [],
    policy: { maxBriefRequests: 2, maxGenerationRequests: 2, maxReviewRequests: 2, autoAdopt: true, ...policy } });
  const lease = f.store.claimImageTask(f.project.id, imageTask.id, 1000);
  const briefRequest = f.store.beginImageRequest(lease, { stage: 'brief', metadata: metadata('brief') });
  f.store.settleImageRequest(briefRequest.ticket, success);
  const brief = f.store.saveImageBrief(lease, briefRequest.ticket.requestId, { version: 'image-brief-v1', purpose: '封面底图', composition: '灯在下方，顶部留白。',
    prompt: '雨后的旧渡口，一盏灯，不含文字。', required: [...imageTask.context.requirements], excluded: ['秘密寄信人'],
    sourceUses: imageTask.context.sources.map(source => ({ id: source.id, hash: source.hash, rationale: '只用公开设定' })), references: [], scene: null,
    output: { aspectRatio: '2:3', leaveTitleSpace: true } });
  f.store.closeImageRequest(briefRequest.ticket);
  const generate = f.store.beginImageRequest(lease, { stage: 'generate', briefId: brief.id, metadata: metadata('generate'), request: { prompt: brief.payload.prompt } });
  return { task: imageTask, lease, brief, generate };
}
async function receive(f, run, format = 'png') {
  const raw = await sharp({ create: { width: 17, height: 23, channels: 4, background: { r: 30, g: 70, b: 130, alpha: 0.8 } } }).toFormat(format).toBuffer();
  const cap = await prepareGeneratedImage(f.project.id, run.generate.ticket.requestId, raw, format);
  const output = f.store.recordReceivedImage(run.generate.ticket, cap);
  f.store.observeImageRequest(run.generate.ticket, { source: 'image-response', protocol: 'openrouter-images',
    usage: { status: 'unknown', inputTokens: null, outputTokens: null, totalTokens: null, cachedInputTokens: null,
      inputImageTokens: null, inputTextTokens: null, outputImageTokens: null, outputTextTokens: null },
    cost: { currency: 'USD', amount: '0.04', raw: '0.04' }, rawCost: '0.04' });
  f.store.settleImageRequest(run.generate.ticket, success); f.store.closeImageRequest(run.generate.ticket);
  return { output, raw, view: Buffer.from(f.store.getImageOutputBytes(f.project.id, output.id, 'view').data) };
}
function assess(f, run, received, status = 'pass') {
  const request = f.store.beginImageRequest(run.lease, { stage: 'review', briefId: run.brief.id, outputId: received.output.id, metadata: metadata('review') });
  const bytes = f.store.getImageReviewBytes(request.ticket);
  const cap = prepareImageReviewDelivery({ projectId: f.project.id, requestId: request.ticket.requestId, outputId: received.output.id, viewHash: bytes.hash }, bytes.data, bytes.data);
  f.store.settleImageRequest(request.ticket, success); f.store.recordImageReviewDelivery(request.ticket, cap);
  const review = f.store.saveImageReview(run.lease, request.ticket.requestId, { version: 'image-review-v1', status, summary: '字节交付机制夹具，不代表模型理解质量。',
    issues: status === 'fail' ? [{ code: 'WRONG_LIGHT', severity: 'major', message: '灯光方向错误，需重写构图。' }] : [] });
  f.store.closeImageRequest(request.ticket);
  return review;
}
function adopt(f, run, received) {
  const review = assess(f, run, received);
  return f.store.adoptImage(run.lease, { outputId: received.output.id, reviewId: review.id, expectedBindingRevision: 0, mode: 'automatic' });
}
async function writeArchive(f, value, name) {
  const archive = structuredClone(value); omitEmptyMaterialUpdateTables(archive);
  const path = join(f.directory, name + '.gz'), spool = join(f.directory, name + '.jsonl');
  const { schema, backupId, createdAt, projectId, archived } = archive;
  const writer = createBackupSpool(spool, { type: 'header', format: 'novelcreater-project-v2', schema, backupId, createdAt, projectId, archived, tables: Object.keys(archive.rows) });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) writer.write(table, row);
  writer.finish(); await encodeBackupFile(spool, path); return path;
}

test('real schema38 failed-image golden restores without granting automatic repair or rewriting its original history', async t => {
  const f = fixture(t), goldenPath = resolve('test/helpers/image-task-v1-failed-golden.json');
  const bytes = readFileSync(goldenPath), archive = JSON.parse(bytes.toString());
  const provenance = JSON.parse(readFileSync('test/helpers/image-task-v1-failed-golden-provenance.json', 'utf8'));
  assert.equal(createHash('sha256').update(bytes).digest('hex'), provenance.sha256);
  assert.equal(provenance.sourceCommit, 'bb231bad2fd296e8beec33b9ac9e03327b82013f');
  assert.equal(archive.schema, 38); assert.equal(provenance.oldRestore.resumeAddedRequests, 0);
  assert.equal(archive.rows.image_attempts.length, 4);
  f.now = archive.createdAt + 1;
  const target = f.open('legacy-failed-image.sqlite');
  await target.inspectProjectBackupFile(goldenPath, f.options);
  await target.restoreProjectBackupFile(goldenPath, { mode: 'import' }, f.options);
  const task = target.getImageTask(provenance.projectId, provenance.taskId), history = target.getImageTaskHistory(provenance.projectId, provenance.taskId);
  assert.equal(Object.hasOwn(task.policy, 'maxRevisions'), false);
  assert.equal(task.status, 'paused'); assert.equal(task.reason, 'backup-restored');
  assert.equal(history.outputs.length, 1); assert.equal(history.reviews.length, 1);
  assert.equal(history.reviews[0].payload.status, 'fail'); assert.equal(history.openRequests.length, 0);
  assert.ok(history.attempts.every(attempt => attempt.snapshot.version === 'image-request-binding-v1'));
  const progress = target.getImageTaskProgress(provenance.projectId, provenance.taskId);
  assert.equal(progress.maxRevisions, 0); assert.equal(progress.next, 'stopped');
  assert.equal(progress.reason, 'IMAGE_REVIEW_FAILED'); assert.equal(progress.canResume, false);
  assert.equal(target.getImageBinding(provenance.projectId, task.targetKey), null);
  const exported = JSON.parse(target.exportProjectBackup(provenance.projectId)); assert.equal(exported.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  for (const table of ['image_attempts', 'image_briefs', 'image_reviews', 'image_deliveries', 'image_received_outputs', 'image_asset_bytes', 'billing_requests', 'billing_observations'])
    assert.deepEqual(exported.rows[table], archive.rows[table], `historical ${table} must remain exact`);
  assert.deepEqual(JSON.parse(exported.rows.image_tasks[0].policy), JSON.parse(archive.rows.image_tasks[0].policy));
  // A newly exported file containing only old contracts still has valid schema38 semantics.
  exported.schema = 38;
  const legacy = await writeArchive(f, exported, 'legacy-image-reexport'); await target.inspectProjectBackupFile(legacy, f.options);
});

test('explicit image repair policy, including zero rounds, cannot be disguised as schema38', async t => {
  for (const maxRevisions of [0, 2]) {
    const f = fixture(t);
    f.store.createImageTask(f.project.id, { target: f.target, intent: '有界图片返修策略归档。', references: [],
      policy: { maxBriefRequests: 6, maxGenerationRequests: 3, maxReviewRequests: 3, autoAdopt: true, maxRevisions } });
    const current = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.equal(current.schema, PROJECT_BACKUP_SCHEMA_VERSION);
    f.store.inspectProjectBackup(seal(current));
    const old = structuredClone(current); old.schema = 38;
    assert.throws(() => f.store.inspectProjectBackup(seal(old)), code('INVALID_BACKUP'));
    const path = await writeArchive(f, old, `repair-policy-${maxRevisions}`);
    await assert.rejects(f.store.inspectProjectBackupFile(path, f.options), code('INVALID_BACKUP'));
  }
});

test('repair archive replays exact failure ancestry and requires actual director delivery in the submitting execution', async t => {
  const f = fixture(t), first = task(f, { maxRevisions: 1, maxBriefRequests: 5 });
  const original = await receive(f, first), failed = assess(f, first, original, 'fail');
  const read = f.store.beginImageRequest(first.lease, { stage: 'brief', metadata: metadata('brief'), repairReviewId: failed.id });
  const view = f.store.getImageOutputBytes(f.project.id, original.output.id, 'view');
  f.store.settleImageRequest(read.ticket, success);
  f.store.recordImageReviewDelivery(read.ticket, prepareImageReviewDelivery({ projectId: f.project.id, requestId: read.ticket.requestId,
    outputId: original.output.id, viewHash: view.hash }, view.data, view.data));
  f.store.closeImageRequest(read.ticket);
  const compose = f.store.beginImageRequest(first.lease, { stage: 'brief', metadata: metadata('brief'), repairReviewId: failed.id });
  f.store.settleImageRequest(compose.ticket, success);
  const brief = f.store.saveImageBrief(first.lease, compose.ticket.requestId, { ...first.brief.payload, composition: '按失败意见将灯移到右侧。', prompt: '旧渡口，右侧灯光，保留顶部排字空间。' });
  f.store.closeImageRequest(compose.ticket);
  const generate = f.store.beginImageRequest(first.lease, { stage: 'generate', metadata: metadata('generate'), briefId: brief.id, request: { prompt: brief.payload.prompt } });
  const repaired = { ...first, brief, generate }, received = await receive(f, repaired), binding = adopt(f, repaired, received);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  assert.equal(archive.rows.image_attempts.length, 7); assert.equal(archive.rows.image_received_outputs.length, 2);
  const path = await writeArchive(f, archive, 'repaired-current'), target = f.open('repaired-current.sqlite');
  await target.inspectProjectBackupFile(path, f.options); await target.restoreProjectBackupFile(path, { mode: 'import' }, f.options);
  assert.deepEqual(target.getImageBinding(f.project.id, first.task.targetKey), binding);
  const restored = JSON.parse(target.exportProjectBackup(f.project.id));
  for (const table of ['image_attempts', 'image_briefs', 'image_reviews', 'image_deliveries', 'image_received_outputs', 'image_asset_bytes', 'billing_requests', 'billing_observations'])
    assert.deepEqual(restored.rows[table], archive.rows[table], `repair ${table} must remain exact`);
  const changes = [
    value => { value.schema = 38; },
    value => { value.schema = 38; const policy = JSON.parse(value.rows.image_tasks[0].policy); delete policy.maxRevisions; value.rows.image_tasks[0].policy = JSON.stringify(policy); },
    value => { value.rows.image_deliveries = value.rows.image_deliveries.filter(row => row.request_id !== read.ticket.requestId); },
    value => { value.rows.image_deliveries.find(row => row.request_id === read.ticket.requestId).created_at = brief.createdAt + 1; },
    value => { const row = value.rows.image_attempts.find(row => row.request_id === read.ticket.requestId), snapshot = JSON.parse(row.snapshot); snapshot.execution.fence++; row.snapshot = JSON.stringify(snapshot); },
    value => { const row = value.rows.image_attempts.find(row => row.request_id === compose.ticket.requestId), snapshot = JSON.parse(row.snapshot); snapshot.repair.review.payload.summary = '换过的失败报告'; row.snapshot = JSON.stringify(snapshot); },
    value => { const row = value.rows.image_attempts.find(row => row.request_id === generate.ticket.requestId), snapshot = JSON.parse(row.snapshot); snapshot.repair = null; row.snapshot = JSON.stringify(snapshot); },
  ];
  for (const [index, change] of changes.entries()) {
    const changed = structuredClone(archive); change(changed);
    const bad = await writeArchive(f, changed, `repair-conflict-${index}`);
    await assert.rejects(target.inspectProjectBackupFile(bad, f.options), code('INVALID_BACKUP'));
  }
});

test('domain20 contains all 70 tables; PNG/JPEG/WebP original, exact preview, review delivery and adopted binding survive v3 file restore', async t => {
  assert.equal(BACKUP_FILE_LIMITS.tables, 128);
  for (const format of ['png', 'jpeg', 'webp']) {
    const f = fixture(t), run = task(f), received = await receive(f, run, format), binding = adopt(f, run, received);
    const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
    assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(Object.keys(archive.rows).length, 128); assert.equal(archive.rows.image_request_authorities, undefined);
    assert(IMAGE_PORTABLE_TABLES.every(table => archive.rows[table].length > 0));
    assert.equal(archive.rows.image_tasks[0].lease_token, null); assert.equal(archive.rows.image_tasks[0].lease_until, null);
    assert(!JSON.stringify(archive).includes(run.generate.ticket.token));
    assert.throws(() => f.store.inspectProjectBackup(seal(archive)), code('BACKUP_FILE_REQUIRED'));
    const path = join(f.directory, 'actual-v3.novelbackup'); await f.store.exportProjectBackupFile(f.project.id, path, f.options);
    let header; await decodeBackupBlockFile(path, { onHeader: value => { header = value; } }); assert.equal(header.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(header.tables.length, 128);
    const restored = f.open('restored.sqlite'); await restored.restoreProjectBackupFile(path, { mode: 'import' }, f.options);
    assert.deepEqual(restored.getImageOutput(f.project.id, received.output.id), received.output);
    assert.deepEqual(Buffer.from(restored.getImageOutputBytes(f.project.id, received.output.id, 'raw').data), received.raw);
    assert.deepEqual(Buffer.from(restored.getImageOutputBytes(f.project.id, received.output.id, 'view').data), received.view);
    assert.deepEqual(restored.getImageBinding(f.project.id, 'cover'), binding);
    assert.equal(restored.getImageTask(f.project.id, run.task.id).status, 'completed');
    const db = new DatabaseSync(join(f.directory, 'restored.sqlite'), { readOnly: true });
    try { assert.equal(db.prepare('SELECT COUNT(*) n FROM image_request_authorities').get().n, 0); } finally { db.close(); }
  }
});

test('active other-store image lease blocks replacement; expiry pauses task, revokes lease, and retains original late accounting/output ticket', async t => {
  const f = fixture(t), run = task(f), old = JSON.parse(f.store.exportProjectBackup(f.project.id)), path = await writeArchive(f, old, 'pending');
  const peer = f.open('source.sqlite');
  await assert.rejects(peer.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: peer.getRestoration(f.project.id).fingerprint }, f.options), code('IMAGE_TASK_BUSY'));
  assert.equal(peer.listRestorePoints(f.project.id).length, 0);
  f.now += 1000;
  const restored = await peer.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: peer.getRestoration(f.project.id).fingerprint }, f.options);
  assert.deepEqual(restored.pausedImageTaskIds, [run.task.id]);
  const imageTask = f.store.getImageTask(f.project.id, run.task.id); assert.equal(imageTask.status, 'paused'); assert.equal(imageTask.reason, 'backup-restored');
  assert.equal(imageTask.generation, restored.generation); assert(imageTask.fence > run.lease.fence);
  assert.throws(() => f.store.heartbeatImageTask(run.lease), code('IMAGE_LEASE_LOST'));
  assert.equal(f.store.getImageAttempt(f.project.id, run.generate.ticket.requestId).outcome.status, 'failed');
  assert.equal(f.store.getBillingRequest(run.generate.ticket.requestId).status, 'pending');
  const received = await receive(f, run);
  assert.equal(f.store.getBillingRequest(run.generate.ticket.requestId).status, 'succeeded');
  assert.equal(f.store.getImageAttempt(f.project.id, run.generate.ticket.requestId).outcome.status, 'failed');
  assert.equal(f.store.getImageBinding(f.project.id, 'cover'), null);
  assert.throws(() => f.store.beginImageRequest(run.lease, { stage: 'review', briefId: run.brief.id, outputId: received.output.id, metadata: metadata('review') }), code('IMAGE_LEASE_LOST'));
  const latest = await writeArchive(f, JSON.parse(f.store.exportProjectBackup(f.project.id)), 'late-output');
  await f.store.inspectProjectBackupFile(latest, f.options);
});

test('replacement with pre-task archive preserves later paid original/preview and billing even after the old task and brief disappear', async t => {
  const f = fixture(t), old = JSON.parse(f.store.exportProjectBackup(f.project.id)), path = await writeArchive(f, old, 'before-task');
  const run = task(f); f.store.cancelImageTask(f.project.id, run.task.id); const received = await receive(f, run);
  const before = f.store.listBillingRequests({ projectId: f.project.id }).summary.totalRequests;
  await f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint }, f.options);
  assert.equal(f.store.listImageTasks(f.project.id).length, 0);
  assert.deepEqual(f.store.getImageOutput(f.project.id, received.output.id), received.output);
  assert.deepEqual(Buffer.from(f.store.getImageOutputBytes(f.project.id, received.output.id, 'raw').data), received.raw);
  assert.equal(f.store.listBillingRequests({ projectId: f.project.id }).summary.totalRequests, before);
  assert.equal(f.store.listBillingRequests({ projectId: f.project.id }).summary.actualUSD, '0.04');
  assert.equal(f.store.getImageBinding(f.project.id, 'cover'), null);
  const retainedArchive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.deepEqual(retainedArchive.rows.image_tasks, []); assert.deepEqual(retainedArchive.rows.image_attempts, []);
  // Independent image originals and V2 billing keep their existing portable contract.
  retainedArchive.schema = 38;
  const retained = await writeArchive(f, retainedArchive, 'retained'); await f.store.inspectProjectBackupFile(retained, f.options);
});

test('same received identity with a different valid immutable row rejects replacement atomically', async t => {
  const f = fixture(t), run = task(f); await receive(f, run); f.store.pauseImageTask(f.project.id, run.task.id);
  const original = f.store.getRestoration(f.project.id).fingerprint, archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  archive.rows.image_received_outputs[0].created_at += 1;
  const path = await writeArchive(f, archive, 'conflict');
  await assert.rejects(f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: original }, f.options), code('BACKUP_ID_CONFLICT'));
  assert.equal(f.store.getRestoration(f.project.id).fingerprint, original); assert.equal(f.store.listRestorePoints(f.project.id).length, 0);
});

test('a pre-task restore still accepts the original in-flight ticket after task deletion, without recreating execution authority', async t => {
  const f = fixture(t), old = JSON.parse(f.store.exportProjectBackup(f.project.id)), path = await writeArchive(f, old, 'before-request');
  const run = task(f); f.store.cancelImageTask(f.project.id, run.task.id);
  await f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint }, f.options);
  assert.throws(() => f.store.getImageAttempt(f.project.id, run.generate.ticket.requestId), code('IMAGE_ATTEMPT_NOT_FOUND'));
  const received = await receive(f, run);
  assert.equal(f.store.listImageTasks(f.project.id).length, 0); assert.equal(f.store.getImageBinding(f.project.id, 'cover'), null);
  assert.equal(f.store.getBillingRequest(run.generate.ticket.requestId).cost.amount, '0.04');
  assert.deepEqual(Buffer.from(f.store.getImageOutputBytes(f.project.id, received.output.id, 'raw').data), received.raw);
  const retained = await writeArchive(f, JSON.parse(f.store.exportProjectBackup(f.project.id)), 'received-after-replace');
  await f.store.inspectProjectBackupFile(retained, f.options);
});

test('restore capacity checks the final union of local and incoming image bytes/fees, rolling back novel and restore point together', async t => {
  const f = fixture(t), base = JSON.parse(f.store.exportProjectBackup(f.project.id)), basePath = await writeArchive(f, base, 'shared-base');
  const local = f.open('local.sqlite'); await local.restoreProjectBackupFile(basePath, { mode: 'import' }, f.options);
  const remoteRun = task(f); await receive(f, remoteRun); f.store.cancelImageTask(f.project.id, remoteRun.task.id);
  const localFixture = { ...f, store: local }, localRun = task(localFixture), localOutput = await receive(localFixture, localRun);
  local.cancelImageTask(f.project.id, localRun.task.id);
  const path = await writeArchive(f, JSON.parse(f.store.exportProjectBackup(f.project.id)), 'incoming-distinct-image');
  const before = local.getRestoration(f.project.id), beforeUsage = local.getProjectCapacityUsage(f.project.id), beforeBills = local.listBillingRequests();
  local.close(); const stages = [], tight = f.open('local.sqlite', { capacityLimits: { totalRows: beforeUsage.usage.rows }, onRestoreStage: stage => stages.push(stage) });
  await assert.rejects(tight.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: before.fingerprint }, f.options), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.deepEqual(stages, ['before-commit']); assert.deepEqual(tight.getRestoration(f.project.id), before);
  assert.deepEqual(tight.listBillingRequests(), beforeBills); assert.equal(tight.listRestorePoints(f.project.id).length, 0);
  assert.deepEqual(Buffer.from(tight.getImageOutputBytes(f.project.id, localOutput.output.id, 'raw').data), localOutput.raw);
  assert.deepEqual(tight.getProjectCapacityUsage(f.project.id).actual, beforeUsage.actual); tight.close();
  const roomy = f.open('local.sqlite'); await roomy.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: before.fingerprint }, f.options);
  assert.equal(roomy.listBillingRequests({ projectId: f.project.id }).summary.actualUSD, '0.08');
  assert.equal(JSON.parse(roomy.exportProjectBackup(f.project.id)).rows.image_received_outputs.length, 2);
});

test('rehashed bad pixels, false geometry, source binding and cross-project records cannot enter restored data', async t => {
  const f = fixture(t), run = task(f); await receive(f, run); f.store.pauseImageTask(f.project.id, run.task.id);
  const original = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const changes = [
    archive => { const row = archive.rows.image_asset_bytes.find(row => row.role === 'view'); const bytes = Buffer.from('not a png'); row.data_base64 = bytes.toString('base64'); row.hash = hashText('not a png'); },
    archive => { const row = archive.rows.image_received_outputs[0], artifact = JSON.parse(row.artifact); artifact.source.width += 1; row.artifact = JSON.stringify(artifact); row.artifact_hash = imageArtifactHash(artifact); },
    archive => { archive.rows.image_received_outputs[0].context_hash = 'f'.repeat(64); },
    archive => { archive.rows.image_asset_bytes[0].project_id = 'other-project'; },
    archive => { archive.rows.image_tasks[0].lease_token = 'must-never-import'; archive.rows.image_tasks[0].lease_until = 99_999; },
  ];
  for (const [index, change] of changes.entries()) {
    const archive = structuredClone(original); change(archive); const path = await writeArchive(f, archive, `bad-${index}`), restored = f.open(`bad-${index}.sqlite`);
    await assert.rejects(restored.restoreProjectBackupFile(path, { mode: 'import' }, f.options), code('INVALID_BACKUP'));
    assert.equal(restored.listProjects().length, 0);
  }
});

test('old domain18 keeps its exact table and billing-v1 contract; new v2 cannot hide behind a downgraded header', async t => {
  const f = fixture(t), empty = JSON.parse(f.store.exportProjectBackup(f.project.id)); empty.schema = 18; omitImageTables(empty);
  const oldTarget = f.open('domain18.sqlite'); oldTarget.restoreProjectBackup(seal(empty), { mode: 'import' });
  const extra = structuredClone(empty); extra.rows.image_tasks = []; assert.throws(() => oldTarget.inspectProjectBackup(seal(extra)), code('INVALID_BACKUP'));
  task(f); const disguised = JSON.parse(f.store.exportProjectBackup(f.project.id)); disguised.schema = 18; omitImageTables(disguised);
  assert.throws(() => oldTarget.inspectProjectBackup(seal(disguised)), code('INVALID_BACKUP'));
});

test('received image decoding uses cancellable asynchronous validation and a shared expired deadline', async t => {
  const f = fixture(t), run = task(f); await receive(f, run); f.store.pauseImageTask(f.project.id, run.task.id);
  const db = new DatabaseSync(join(f.directory, 'source.sqlite'), { readOnly: true });
  try { await assert.rejects(verifyArchivedImageOutputs(db, f.project.id, {}, performance.now() - 1), code('BACKUP_IMAGE_TIMEOUT')); } finally { db.close(); }
  const path = join(f.directory, 'source.json'); writeFileSync(path, f.store.exportProjectBackup(f.project.id));
  const controller = new AbortController(); controller.abort(); const target = f.open('cancelled.sqlite');
  await assert.rejects(target.restoreProjectBackupFile(path, { mode: 'import' }, { ...f.options, signal: controller.signal }), code('BACKUP_CANCELLED'));
  assert.equal(target.listProjects().length, 0);
});
