import { omitImageTables } from './helpers/backup-schema.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { billingHash } from '../dist/billing/domain.js';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';

const root = resolve('.test-runs/backup-capacity-admission');
const capacityError = error => error?.code === 'PROJECT_CAPACITY_EXCEEDED';
const outcome = { status: 'succeeded', errorCode: null, usage: { status: 'known', inputTokens: 12, outputTokens: 3, cachedInputTokens: 0, reasoningTokens: 0 } };
const metadata = { connectionId: 'fixture-connection', modelId: 'test/model', protocol: 'openai-completions',
  billing: { source: 'openrouter', mode: 'api', displayName: '离线恢复容量', revision: 1, activity: { operation: 'draft' } } };
const seal = archive => { const { hash: _hash, ...body } = archive; return JSON.stringify({ ...body, hash: billingHash(body) }); };
const archiveRows = archive => Object.values(archive.rows).reduce((sum, rows) => sum + rows.length, 0);
function fixture(t) {
  mkdirSync(root, { recursive: true }); const directory = mkdtempSync(join(root, 'case-')), stores = [];
  const open = (name, options = {}) => { const store = new NovelStore(join(directory, name), { now: () => 10_000, ...options }); stores.push(store); return store; };
  t.after(() => {
    for (const store of stores) store.close();
    const inside = relative(root, directory); assert(inside && !inside.startsWith('..') && !isAbsolute(inside));
    rmSync(directory, { recursive: true, force: true });
  });
  const source = open('source.sqlite'), project = source.createProject({ title: '恢复容量原子性', genres: ['机制'], brief: '本地夹具，不发起任何模型或账单网络请求。' });
  const job = source.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' });
  source.setModelBudget(project.id, job.id, { maxRequests: 20, unknownUsagePolicy: 'allow-with-request-cap' });
  return { directory, open, source, project, job, options: { scratchDirectory: directory } };
}
function request(store, lease, generation, custom = metadata) {
  const model = store.beginModelRequest(lease, custom); store.finishModelRequest(lease, model.id, outcome);
  if (custom.billing) store.recordModelBillingObservation(lease, model.id, { source: 'response-usage', generationId: generation, cost: { currency: 'USD', amount: '0.01' } });
  store.closeModelRequestAccounting(lease, model.id); return model;
}
function restoredLease(store, projectId, jobId) {
  store.configureRestoredJob(projectId, jobId, { expectedFence: store.getJob(projectId, jobId).fence, connectionId: 'fixture-connection', mcpBindings: [] });
  store.resumeJob(projectId, jobId); return store.claimJob(projectId, jobId, 60_000);
}
async function fileArchive(f, text, name) {
  const archive = JSON.parse(text), path = join(f.directory, `${name}.gz`), spool = join(f.directory, `${name}.jsonl`);
  const { schema, backupId, createdAt, projectId, archived } = archive;
  const writer = createBackupSpool(spool, { type: 'header', format: 'novelcreater-project-v2', schema, backupId, createdAt, projectId, archived, tables: Object.keys(archive.rows) });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) writer.write(table, row);
  writer.finish(); await encodeBackupFile(spool, path); return path;
}
function noScratch(f) { assert.deepEqual(readdirSync(f.directory).filter(name => name.startsWith('novel-backup-')), []); }

for (const format of ['json', 'v3']) test(`${format} import checks restored events and recovery rows before commit, then accepts the exact final row limit`, async t => {
  const f = fixture(t), lease = f.source.claimJob(f.project.id, f.job.id, 60_000); request(f.source, lease, 'gen-import'); f.source.pauseJob(f.project.id, f.job.id);
  const serialized = f.source.exportProjectBackup(f.project.id), rows = archiveRows(JSON.parse(serialized)), path = join(f.directory, 'source.novelbackup');
  await f.source.exportProjectBackupFile(f.project.id, path, f.options);
  const stages = [], target = f.open('target.sqlite', { capacityLimits: { totalRows: rows }, onRestoreStage: stage => stages.push(stage) });
  const restore = store => format === 'json' ? store.restoreProjectBackup(serialized, { mode: 'import' }) : store.restoreProjectBackupFile(path, { mode: 'import' }, f.options);
  if (format === 'json') assert.throws(() => restore(target), capacityError); else await assert.rejects(() => restore(target), capacityError);
  assert.deepEqual(stages, ['before-commit']); assert.deepEqual(target.listProjects(), []); assert.equal(target.listBillingRequests().summary.totalRequests, 0); noScratch(f);
  const mirror = f.open('mirror.sqlite'); await restore(mirror); const finalUsage = mirror.getProjectCapacityUsage(f.project.id), finalRows = finalUsage.usage.rows;
  assert(finalUsage.actual.rows > rows, 'restoration metadata must be included beyond the incoming row count');
  assert.equal(finalUsage.controlReserved.rows, 1, 'the restored paused job retains cancellation capacity'); target.close();
  const actualOnly = f.open('target.sqlite', { capacityLimits: { totalRows: finalUsage.actual.rows } });
  if (format === 'json') assert.throws(() => restore(actualOnly), capacityError); else await assert.rejects(() => restore(actualOnly), capacityError);
  assert.deepEqual(actualOnly.listProjects(), []); actualOnly.close();
  const exact = f.open('target.sqlite', { capacityLimits: { totalRows: finalRows } }); await restore(exact);
  assert.equal(exact.getProjectCapacityUsage(f.project.id).usage.rows, finalRows); assert.equal(exact.listBillingRequests().summary.totalRequests, 1); noScratch(f);
});

for (const format of ['json', 'v3']) test(`${format} replace checks the union with newer independent billing and rolls back its recovery point on rejection`, async t => {
  const f = fixture(t); f.source.claimJob(f.project.id, f.job.id, 60_000); f.source.pauseJob(f.project.id, f.job.id);
  const base = f.source.exportProjectBackup(f.project.id), local = f.open('local.sqlite'); local.restoreProjectBackup(base, { mode: 'import' });
  const localLease = restoredLease(local, f.project.id, f.job.id);
  const localRequests = [request(local, localLease, 'gen-local-1'), request(local, localLease, 'gen-local-2')]; local.pauseJob(f.project.id, f.job.id);
  f.source.resumeJob(f.project.id, f.job.id); const incomingLease = f.source.claimJob(f.project.id, f.job.id, 60_000);
  const incomingRequests = [request(f.source, incomingLease, 'gen-incoming-1'), request(f.source, incomingLease, 'gen-incoming-2')]; f.source.pauseJob(f.project.id, f.job.id);
  const serialized = f.source.exportProjectBackup(f.project.id), path = join(f.directory, 'union.novelbackup'); await f.source.exportProjectBackupFile(f.project.id, path, f.options);
  const before = local.getRestoration(f.project.id), beforeUsage = local.getProjectCapacityUsage(f.project.id), beforeBills = local.listBillingRequests(), beforePoints = local.listRestorePoints(f.project.id);
  const limit = beforeUsage.usage.rows; assert(archiveRows(JSON.parse(serialized)) <= limit, 'incoming rows and existing project including its control reservation each fit separately'); local.close();
  const stages = [], target = f.open('local.sqlite', { capacityLimits: { totalRows: limit }, onRestoreStage: stage => stages.push(stage) });
  const options = { mode: 'replace', expectedProjectFingerprint: before.fingerprint };
  if (format === 'json') assert.throws(() => target.restoreProjectBackup(serialized, options), capacityError);
  else await assert.rejects(target.restoreProjectBackupFile(path, options, f.options), capacityError);
  assert.deepEqual(stages, ['before-commit']); assert.deepEqual(target.getRestoration(f.project.id), before);
  assert.deepEqual(target.listBillingRequests(), beforeBills); assert.deepEqual(target.listRestorePoints(f.project.id), beforePoints);
  assert.deepEqual(target.getProjectCapacityUsage(f.project.id).actual, beforeUsage.actual); noScratch(f); target.close();
  const roomy = f.open('local.sqlite');
  if (format === 'json') roomy.restoreProjectBackup(serialized, options); else await roomy.restoreProjectBackupFile(path, options, f.options);
  assert.equal(roomy.listBillingRequests().summary.totalRequests, 4); assert.equal(roomy.listModelRequests(f.project.id, f.job.id).length, 2);
  for (const model of [...localRequests, ...incomingRequests]) assert.equal(roomy.getBillingRequest(model.id).cost.amount, '0.01');
  assert(roomy.getProjectCapacityUsage(f.project.id).actual.rows > limit); assert.equal(roomy.listRestorePoints(f.project.id).length, beforePoints.length + 1);
  assert.doesNotThrow(() => roomy.inspectProjectBackup(roomy.exportProjectBackup(f.project.id))); noScratch(f);
});

for (const format of ['json', 'v2']) test(`${format} legacy import includes newly backfilled billing in strict admission`, async t => {
  const f = fixture(t), lease = f.source.claimJob(f.project.id, f.job.id, 60_000), model = request(f.source, lease, null, { connectionId: 'legacy', modelId: 'legacy', protocol: 'openai-completions' });
  f.source.pauseJob(f.project.id, f.job.id); const archive = JSON.parse(f.source.exportProjectBackup(f.project.id)); archive.schema = 12; omitImageTables(archive);
  for (const table of ['billing_requests', 'billing_observations', 'material_blobs', 'material_versions', 'material_read_scopes', 'material_reads', 'material_extractions', 'material_image_views', 'material_images', 'material_image_deliveries', 'received_model_submissions']) delete archive.rows[table];
  const serialized = seal(archive), rows = archiveRows(archive), target = f.open('legacy-target.sqlite', { capacityLimits: { totalRows: rows } });
  const path = await fileArchive(f, serialized, 'legacy');
  if (format === 'json') assert.throws(() => target.restoreProjectBackup(serialized, { mode: 'import' }), capacityError);
  else await assert.rejects(target.restoreProjectBackupFile(path, { mode: 'import' }, f.options), capacityError);
  assert.deepEqual(target.listProjects(), []); assert.equal(target.listBillingRequests().summary.totalRequests, 0); noScratch(f); target.close();
  const roomy = f.open('legacy-target.sqlite');
  if (format === 'json') roomy.restoreProjectBackup(serialized, { mode: 'import' }); else await roomy.restoreProjectBackupFile(path, { mode: 'import' }, f.options);
  assert.equal(roomy.getBillingRequest(model.id).source, 'legacy'); assert.equal(roomy.getBillingRequest(model.id).cost.status, 'unknown');
  assert(roomy.getProjectCapacityUsage(f.project.id).actual.rows > rows); noScratch(f);
});

for (const format of ['json', 'v3']) test(`${format} replacement refuses an automatic recovery point that exceeds canonical staging capacity`, async t => {
  const f = fixture(t), old = f.source.exportProjectBackup(f.project.id), path = join(f.directory, 'small.novelbackup');
  await f.source.exportProjectBackupFile(f.project.id, path, f.options);
  f.source.saveMaterial(f.project.id, { filename: '设定.txt', format: 'txt', encoding: 'utf-8', title: '后来补充的完整设定', sourceNote: '离线夹具', purpose: 'research', selected: false, hidden: false, rawBase64: Buffer.from('需要保留的历史材料𠮷'.repeat(4000)).toString('base64') });
  const before = f.source.getRestoration(f.project.id), usage = f.source.getProjectCapacityUsage(f.project.id), stages = [];
  const sourceActualPages = usage.usage.stagePages - usage.reserved.stagePages - usage.controlReserved.stagePages;
  f.source.close(); const target = f.open('source.sqlite', { capacityLimits: { stagePages: sourceActualPages - 1 }, onRestoreStage: stage => stages.push(stage) });
  const options = { mode: 'replace', expectedProjectFingerprint: before.fingerprint };
  if (format === 'json') assert.throws(() => target.restoreProjectBackup(old, options), capacityError);
  else await assert.rejects(target.restoreProjectBackupFile(path, options, f.options), capacityError);
  assert.deepEqual(stages, [], 'recovery-point capacity is checked before any replacement');
  assert.deepEqual(target.getRestoration(f.project.id), before); assert.equal(target.listMaterials(f.project.id).total, 1);
  assert.equal(target.listRestorePoints(f.project.id).length, 0); noScratch(f);
});

for (const format of ['json', 'v3']) test(`${format} billing reconciliation retains its reserved observation slot across restore and cannot be crowded out by ledger union`, async t => {
  const f = fixture(t), lease = f.source.claimJob(f.project.id, f.job.id, 60_000), model = f.source.beginModelRequest(lease, metadata);
  f.source.finishModelRequest(lease, model.id, outcome);
  f.source.recordModelBillingObservation(lease, model.id, { source: 'response-header', generationId: 'gen-capacity-union' });
  f.source.pauseJob(f.project.id, f.job.id);
  const original = f.source.exportProjectBackup(f.project.id), target = f.open('reconciliation.sqlite'); target.restoreProjectBackup(original, { mode: 'import' });
  const ticket = target.beginBillingReconciliation(model.id, 1), before = target.getRestoration(f.project.id), beforeUsage = target.getProjectCapacityUsage(f.project.id);
  // The source environment has no knowledge of this environment's active read.
  // Its complete archive is valid on its own, including all 128 observations.
  for (let index = 0; index < 126; index++) f.source.recordModelBillingObservation(lease, model.id, {
    source: 'response-usage', generationId: 'gen-capacity-union', upstreamProvider: `offline-provider-${index}`,
  });
  const partial = f.source.exportProjectBackup(f.project.id), partialPath = join(f.directory, 'observations-127.novelbackup'); await f.source.exportProjectBackupFile(f.project.id, partialPath, f.options);
  f.source.recordModelBillingObservation(lease, model.id, { source: 'response-usage', generationId: 'gen-capacity-union', upstreamProvider: 'offline-provider-final' });
  const full = f.source.exportProjectBackup(f.project.id), fullPath = join(f.directory, 'observations-128.novelbackup'); await f.source.exportProjectBackupFile(f.project.id, fullPath, f.options);
  const options = { mode: 'replace', expectedProjectFingerprint: before.fingerprint };
  if (format === 'json') assert.throws(() => target.restoreProjectBackup(full, options), { code: 'BILLING_OBSERVATION_LIMIT' });
  else await assert.rejects(target.restoreProjectBackupFile(fullPath, options, f.options), { code: 'BILLING_OBSERVATION_LIMIT' });
  assert.deepEqual(target.getRestoration(f.project.id), before); assert.equal(target.getBillingRequest(model.id).observationCount, 1);
  assert.deepEqual(target.getProjectCapacityUsage(f.project.id), beforeUsage); assert.equal(target.listRestorePoints(f.project.id).length, 0); noScratch(f);
  if (format === 'json') target.restoreProjectBackup(partial, options); else await target.restoreProjectBackupFile(partialPath, options, f.options);
  assert.equal(target.getBillingRequest(model.id).observationCount, 127); assert.equal(target.getProjectCapacityUsage(f.project.id).reserved.rows, 1);
  const result = target.finishBillingReconciliation(ticket, { source: 'generation', generationId: 'gen-capacity-union', cost: { currency: 'USD', amount: '0.23' } });
  assert.equal(result.observationCount, 128); assert.equal(result.cost.amount, '0.23'); assert.equal(target.getProjectCapacityUsage(f.project.id).reserved.rows, 0); noScratch(f);
  const settled = target.getRestoration(f.project.id), settledPoints = target.listRestorePoints(f.project.id);
  // This rejection now happens while merging actual rows, before the transaction
  // gate. It must preserve the capacity code rather than imply an ID conflict.
  const overUnion = { mode: 'replace', expectedProjectFingerprint: settled.fingerprint };
  if (format === 'json') assert.throws(() => target.restoreProjectBackup(full, overUnion), { code: 'BILLING_OBSERVATION_LIMIT' });
  else await assert.rejects(target.restoreProjectBackupFile(fullPath, overUnion, f.options), { code: 'BILLING_OBSERVATION_LIMIT' });
  assert.deepEqual(target.getRestoration(f.project.id), settled); assert.deepEqual(target.listRestorePoints(f.project.id), settledPoints);
  assert.deepEqual(target.getBillingRequest(model.id), result); noScratch(f);
});

for (const format of ['json', 'v3']) test(`${format} rollback before a job existed retains that job's independent billing read and its capacity`, async t => {
  const f = fixture(t), project = f.source.createProject({ title: '较早无任务的项目', genres: ['机制'], brief: '恢复到任务创建前，独立费用记录仍必须完整。' });
  const old = f.source.exportProjectBackup(project.id), path = join(f.directory, 'before-job.novelbackup'); await f.source.exportProjectBackupFile(project.id, path, f.options);
  const job = f.source.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' }), lease = f.source.claimJob(project.id, job.id, 60_000);
  const model = f.source.beginModelRequest(lease, metadata); f.source.finishModelRequest(lease, model.id, outcome);
  f.source.recordModelBillingObservation(lease, model.id, { source: 'response-header', generationId: 'gen-orphan-job' });
  const ticket = f.source.beginBillingReconciliation(model.id, 1); f.source.pauseJob(project.id, job.id);
  const options = { mode: 'replace', expectedProjectFingerprint: f.source.getRestoration(project.id).fingerprint };
  if (format === 'json') f.source.restoreProjectBackup(old, options); else await f.source.restoreProjectBackupFile(path, options, f.options);
  assert.throws(() => f.source.getJob(project.id, job.id), { code: 'JOB_NOT_FOUND' });
  assert.equal(f.source.getBillingRequest(model.id).jobId, job.id); assert.equal(f.source.getProjectCapacityUsage(project.id).actual.tableRows.billing_requests, 1);
  assert.equal(f.source.getProjectCapacityUsage(project.id).reserved.rows, 1);
  const bill = f.source.finishBillingReconciliation(ticket, { source: 'generation', generationId: 'gen-orphan-job', cost: { currency: 'USD', amount: '0.17' } });
  assert.equal(bill.status, 'succeeded'); assert.equal(bill.cost.amount, '0.17'); assert.equal(f.source.getProjectCapacityUsage(project.id).reserved.rows, 0);
  assert.doesNotThrow(() => f.source.inspectProjectBackup(f.source.exportProjectBackup(project.id))); noScratch(f);
});
