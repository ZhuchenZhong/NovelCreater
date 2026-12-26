import { omitImageTables, omitEmptyMaterialApplicationTables, omitEmptyStructureRevisionTables } from './helpers/backup-schema.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { billingHash, validateBillingSnapshot } from '../dist/billing/domain.js';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { createBackupBlockWriter } from '../dist/backup/block-codec.js';
import { DatabaseSync } from 'node:sqlite';
import { BillingPersistence } from '../dist/billing/persistence.js';
import { createMaterialApplicationPlanBillingSnapshot } from '../dist/creation/material-application-plan-billing.js';
import { materialApplicationUsage } from '../dist/creation/material-application-usage.js';
import { createStructurePlanBillingSnapshot } from '../dist/narrative/structure-plan-billing.js';
import { structurePlanUsage } from '../dist/narrative/structure-plan-usage.js';

const metadata = { connectionId: 'fixture-connection', modelId: 'test/model', protocol: 'openai-completions',
  billing: { source: 'openrouter', mode: 'api', displayName: '旧连接名', revision: 3, activity: { operation: 'review', checkKind: 'state' } } };
const outcome = { status: 'succeeded', errorCode: null, usage: { status: 'known', inputTokens: 12, outputTokens: 3, cachedInputTokens: 0, reasoningTokens: 0 } };
function fixture(t) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'billing-backup-')), stores = [];
  t.after(() => { stores.forEach(store => store.close()); const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  const open = name => { const store = new NovelStore(join(dir, name), { now: () => 10000 }); stores.push(store); return store; };
  const store = open('source.sqlite'), project = store.createProject({ title: '费用备份夹具', genres: ['机制'], brief: '无外部推理和凭据。' });
  const job = store.createJob(project.id, 1, { inceptionMode: 'legacy', planningMode: 'legacy' }); store.setModelBudget(project.id, job.id, { maxRequests: 20, unknownUsagePolicy: 'allow-with-request-cap' });
  const lease = store.claimJob(project.id, job.id, 60000);
  return { dir, open, store, project, job, lease, options: { scratchDirectory: dir }, request: (m = metadata) => store.beginModelRequest(lease, m) };
}
const seal = value => { const { hash: _hash, ...body } = value; return JSON.stringify({ ...body, hash: billingHash(body) }); };
const replace = f => ({ mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
const cost = amount => ({ source: 'response-usage', generationId: 'gen-original', cost: { currency: 'USD', amount } });
async function file(f, archive) {
  const path = join(f.dir, 'mutated.gz'), spool = join(f.dir, 'mutated.jsonl'); const { schema, backupId, createdAt, projectId, archived } = archive;
  const writer = createBackupSpool(spool, { type: 'header', format: 'novelcreater-project-v2', schema, backupId, createdAt, projectId, archived, tables: Object.keys(archive.rows) });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) writer.write(table, row);
  writer.finish(); await encodeBackupFile(spool, path); return path;
}

test('JSON and gzip round trips preserve exact observations, request snapshots and duplicate-import totals', async t => {
  const f = fixture(t), r = f.request(); f.store.finishModelRequest(f.lease, r.id, outcome); f.store.recordModelBillingObservation(f.lease, r.id, cost('0.000000000000000000123456789'));
  const before = f.store.getBillingRequest(r.id), serialized = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(serialized);
  assert.equal(archive.schema, 57); assert.equal(archive.rows.billing_requests.length, 1); assert.equal(archive.rows.billing_observations.length, 1);
  const gzip = join(f.dir, 'portable.gz'); await f.store.exportProjectBackupFile(f.project.id, gzip, f.options);
  for (const format of ['json', 'gzip']) {
    const target = f.open(`${format}.sqlite`);
    if (format === 'json') target.restoreProjectBackup(serialized, { mode: 'import' }); else await target.restoreProjectBackupFile(gzip, { mode: 'import' }, f.options);
    assert.deepEqual(target.getBillingRequest(r.id), before);
    target.restoreProjectBackup(serialized, { mode: 'replace', expectedProjectFingerprint: target.getRestoration(f.project.id).fingerprint });
    assert.equal(target.listBillingRequests().summary.totalRequests, 1); assert.equal(target.listBillingRequests().summary.actualUSD, before.cost.amount);
  }
});

test('schema54 archives without the batch recipe retain exact billing bytes through JSON and both portable codecs', async t => {
  const f = fixture(t), request = f.request();
  f.store.finishModelRequest(f.lease, request.id, outcome);
  const bill = f.store.getBillingRequest(request.id), current = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(current.schema, 57);
  // All payloads here predate batched material reading; only the outer archive
  // format is selected. Do not rewrite any request, header, proof or raw bytes.
  const legacy = structuredClone(current); legacy.schema = 54;
  const serialized = seal(legacy), gzip = await file(f, legacy), block = join(f.dir, 'legacy-schema54.ncb');
  const writer = createBackupBlockWriter(block, { type: 'header', format: 'novelcreater-project-v3', schema: legacy.schema,
    backupId: legacy.backupId, createdAt: legacy.createdAt, projectId: legacy.projectId, archived: legacy.archived, tables: Object.keys(legacy.rows) });
  for (const [table, rows] of Object.entries(legacy.rows)) for (const row of rows) writer.write(table, row);
  writer.finish();
  for (const [index, input] of [serialized, gzip, block].entries()) {
    const target = f.open(`compatible-${index}.sqlite`);
    if (index === 0) target.restoreProjectBackup(input, { mode: 'import' });
    else await target.restoreProjectBackupFile(input, { mode: 'import' }, f.options);
    assert.deepEqual(target.getBillingRequest(request.id), bill);
    const exported = JSON.parse(target.exportProjectBackup(f.project.id));
    assert.equal(exported.schema, 57);
    assert.deepEqual(exported.rows.billing_requests, current.rows.billing_requests);
    assert.deepEqual(exported.rows.billing_observations, current.rows.billing_observations);
  }
});

test('replacing with an older novel retains newer request history and reconciliation; reimported observations are not counted twice', t => {
  const f = fixture(t), first = f.request(); f.store.finishModelRequest(f.lease, first.id, outcome); f.store.recordModelBillingObservation(f.lease, first.id, { source: 'response-header', generationId: 'gen-original' });
  const old = f.store.exportProjectBackup(f.project.id);
  const later = f.request(); f.store.finishModelRequest(f.lease, later.id, outcome);
  f.store.recordModelBillingObservation(f.lease, later.id, { source: 'response-usage', generationId: 'gen-later', cost: { currency: 'USD', amount: '0.2' } });
  f.store.reconcileBillingObservation(first.id, { source: 'generation', generationId: 'gen-original', cost: { currency: 'USD', amount: '0.1' } });
  f.store.pauseJob(f.project.id, f.job.id); f.store.restoreProjectBackup(old, replace(f));
  assert.equal(f.store.listModelRequests(f.project.id, f.job.id).length, 1); assert.equal(f.store.listBillingRequests().summary.totalRequests, 2);
  assert.equal(f.store.listBillingRequests().summary.actualUSD, '0.3'); assert.equal(f.store.getBillingRequest(first.id).observationCount, 2);
  f.store.restoreProjectBackup(old, replace(f)); assert.equal(f.store.listBillingRequests().summary.actualUSD, '0.3');
  const merged = f.store.exportProjectBackup(f.project.id); assert.doesNotThrow(() => f.store.inspectProjectBackup(merged));
  const target = f.open('merged.sqlite'); target.restoreProjectBackup(merged, { mode: 'import' }); assert.equal(target.listBillingRequests().summary.actualUSD, '0.3');
});

test('restored pending original request retains generation evidence and can be reconciled without fabricated terminal outcome', t => {
  const f = fixture(t), r = f.request(); f.store.recordModelBillingObservation(f.lease, r.id, { source: 'response-header', generationId: 'gen-pending' });
  const target = f.open('pending.sqlite'); target.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' });
  assert.equal(target.getBillingRequest(r.id).status, 'pending'); assert.equal(target.listModelRequests(f.project.id, f.job.id)[0].outcome.status, 'failed');
  target.reconcileBillingObservation(r.id, { source: 'generation', generationId: 'gen-pending', cost: { currency: 'USD', amount: '0.04' } });
  const bill = target.getBillingRequest(r.id); assert.equal(bill.cost.status, 'actual'); assert.equal(bill.status, 'pending'); assert.equal(bill.outcome, null); assert.equal(bill.finishedAt, null);
  assert.throws(() => target.recordModelBillingObservation(f.lease, r.id, cost('9')), error => error.code === 'MODEL_REQUEST_OWNER');
  assert.doesNotThrow(() => target.inspectProjectBackup(target.exportProjectBackup(f.project.id)));
});

test('true schema 12 input backfills explicit legacy unknown; stripping current billing into an old schema is rejected', async t => {
  const f = fixture(t), r = f.request({ connectionId: 'old', modelId: 'old', protocol: 'openai-completions' }); f.store.finishModelRequest(f.lease, r.id, outcome);
  const old = JSON.parse(f.store.exportProjectBackup(f.project.id)); old.schema = 12; omitImageTables(old); delete old.rows.received_model_submissions; for (const table of ['billing_requests', 'billing_observations', 'material_blobs', 'material_versions', 'material_read_scopes', 'material_reads', 'material_extractions', 'material_image_views', 'material_images', 'material_image_deliveries']) delete old.rows[table];
  const serialized = seal(old), target = f.open('old-json.sqlite'); target.restoreProjectBackup(serialized, { mode: 'import' });
  assert.equal(target.getBillingRequest(r.id).source, 'legacy'); assert.equal(target.getBillingRequest(r.id).cost.status, 'unknown');
  const gzip = await file(f, old), second = f.open('old-gzip.sqlite'); await second.restoreProjectBackupFile(gzip, { mode: 'import' }, f.options);
  assert.equal(second.listBillingRequests().summary.totalRequests, 1);
  const current = f.request(); const stripped = JSON.parse(f.store.exportProjectBackup(f.project.id)); stripped.schema = 12; omitImageTables(stripped); delete stripped.rows.received_model_submissions; for (const table of ['billing_requests', 'billing_observations', 'material_blobs', 'material_versions', 'material_read_scopes', 'material_reads', 'material_extractions', 'material_image_views', 'material_images', 'material_image_deliveries']) delete stripped.rows[table];
  assert.throws(() => f.store.inspectProjectBackup(seal(stripped)), error => error.code === 'INVALID_BACKUP'); assert.ok(current.id);
});

test('rehashed missing request or mismatched observation is rejected before JSON or gzip restore', async t => {
  const f = fixture(t), r = f.request(); f.store.recordModelBillingObservation(f.lease, r.id, cost('0.1'));
  const missing = JSON.parse(f.store.exportProjectBackup(f.project.id)); missing.rows.billing_requests = []; missing.rows.billing_observations = [];
  assert.throws(() => f.store.inspectProjectBackup(seal(missing)), error => error.code === 'INVALID_BACKUP');
  const bad = JSON.parse(f.store.exportProjectBackup(f.project.id)); const observation = JSON.parse(bad.rows.billing_observations[0].payload); observation.cost.amount = '999'; bad.rows.billing_observations[0].payload = JSON.stringify(observation);
  assert.throws(() => f.store.inspectProjectBackup(seal(bad)), error => error.code === 'INVALID_BACKUP');
  const gzip = await file(f, bad); await assert.rejects(() => f.store.inspectProjectBackupFile(gzip, f.options), error => error.code === 'INVALID_BACKUP');
});

test('conflicting imported immutable snapshot rolls back both novel replacement and ledger merge', t => {
  const f = fixture(t), r = f.request(); f.store.finishModelRequest(f.lease, r.id, outcome); f.store.recordModelBillingObservation(f.lease, r.id, cost('0.1'));
  f.store.pauseJob(f.project.id, f.job.id); const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const snapshot = JSON.parse(archive.rows.billing_requests[0].snapshot); snapshot.projectTitle = '不可覆盖的另一份来源快照';
  archive.rows.billing_requests[0].snapshot = JSON.stringify(snapshot); archive.rows.billing_requests[0].snapshot_hash = billingHash(snapshot);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(archive)));
  const before = f.store.getRestoration(f.project.id), bill = f.store.getBillingRequest(r.id);
  assert.throws(() => f.store.restoreProjectBackup(seal(archive), replace(f)), error => error.code === 'BACKUP_ID_CONFLICT');
  assert.deepEqual(f.store.getRestoration(f.project.id), before); assert.deepEqual(f.store.getBillingRequest(r.id), bill); assert.equal(f.store.listRestorePoints(f.project.id).length, 0);
});

test('orphan material planner V10 bills survive all archive formats and cannot masquerade as schema43', async t => {
  const f = fixture(t); f.store.pauseJob(f.project.id, f.job.id);
  const old = f.store.exportProjectBackup(f.project.id);
  const marker = { version: 'material-application-billing-v1', applicationId: 'orphan-application', taskId: 'orphan-material-task',
    applicationHash: 'a'.repeat(64), sourceBasisHash: 'b'.repeat(64), parentPolicyHash: 'c'.repeat(64) };
  const snapshot = createMaterialApplicationPlanBillingSnapshot({ requestId: 'orphan-plan-request', projectId: f.project.id,
    projectTitle: f.project.title, createdAt: 10000, metadata: { ...metadata, billing: { ...metadata.billing, activity: { operation: 'plan' } } },
    subject: { kind: 'material-application-plan', applicationId: marker.applicationId, taskId: marker.taskId,
      scopeId: 'plan-scope', scopeHash: 'd'.repeat(64), bindingHash: 'e'.repeat(64), evidenceHash: 'f'.repeat(64), stage: 'plan', materialApplication: marker } });
  // This is independent accounting, not fabricated adopted planner work.
  const db = new DatabaseSync(join(f.dir, 'source.sqlite'));
  try {
    const billing = new BillingPersistence(db); db.exec('BEGIN'); billing.reserve(snapshot);
    billing.observe(snapshot.id, { source: 'response-usage', usage: outcome.usage, cost: { currency: 'USD', amount: '0.02' } }, 10001);
    billing.settle(snapshot.id, outcome, 10002); db.exec('COMMIT');
    assert.deepEqual(materialApplicationUsage(db, f.project.id, marker.taskId), {
      totalRequests: 1, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 12, knownOutputTokens: 3,
    });
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
  f.store.restoreProjectBackup(old, replace(f));
  const bill = f.store.getBillingRequest(snapshot.id), archiveText = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(archiveText);
  assert.equal(archive.schema, 57); assert.equal(bill.subject.kind, 'material-application-plan');
  assert.equal(bill.cost.amount, '0.02'); assert.equal(archive.rows.material_application_plan_requests.length, 0);
  const gzip = await file(f, archive), block = join(f.dir, 'orphan-planner.ncb');
  await f.store.exportProjectBackupFile(f.project.id, block, f.options);
  for (const [index, input] of [archiveText, gzip, block].entries()) {
    const restored = f.open(`planner-${index}.sqlite`);
    if (index === 0) restored.restoreProjectBackup(input, { mode: 'import' });
    else await restored.restoreProjectBackupFile(input, { mode: 'import' }, f.options);
    assert.deepEqual(restored.getBillingRequest(snapshot.id), bill);
    assert.equal(restored.listBillingRequests({ creationUpdateTaskId: marker.taskId }).summary.totalRequests, 1);
  }
  const downgraded = structuredClone(archive); downgraded.schema = 43; omitEmptyMaterialApplicationTables(downgraded);
  assert.throws(() => f.store.inspectProjectBackup(seal(downgraded)), error => error.code === 'INVALID_BACKUP');
});

test('orphan structure planner V11 bills retain usage and cost through replacement and all formats without execution authority', async t => {
  const f = fixture(t); f.store.pauseJob(f.project.id, f.job.id);
  const old = f.store.exportProjectBackup(f.project.id), taskId = 'orphan-structure-task';
  const compatible = JSON.parse(old); compatible.schema = 51; omitEmptyStructureRevisionTables(compatible);
  const legacy = f.open('genuine-structure-free-51.sqlite'); legacy.restoreProjectBackup(seal(compatible), { mode: 'import' });
  assert.equal(legacy.getProject(f.project.id).title, f.project.title);
  assert.equal(legacy.listBillingRequests().summary.totalRequests, 0);
  const snapshot = createStructurePlanBillingSnapshot({ requestId: 'orphan-structure-request', projectId: f.project.id,
    projectTitle: f.project.title, createdAt: 10000, metadata: { ...metadata, billing: { ...metadata.billing, activity: { operation: 'plan' } } },
    subject: { kind: 'structure-plan', taskId, basisHash: 'a'.repeat(64), scopeId: 'structure-scope', scopeHash: 'b'.repeat(64),
      bindingHash: 'c'.repeat(64), policyHash: 'd'.repeat(64), stage: 'plan' } });
  for (const mutate of [s => { s.subject.basisHash = 'not-a-hash'; }, s => { s.subject.kind = 'material-application-plan'; },
    s => { s.subject.materialApplication = {}; }, s => { s.subject.policyHash = ''; }]) {
    const bad = structuredClone(snapshot); mutate(bad); assert.throws(() => validateBillingSnapshot(bad));
  }
  // An independent bill deliberately has no fabricated task, read or adoption.
  const db = new DatabaseSync(join(f.dir, 'source.sqlite'));
  try {
    const billing = new BillingPersistence(db); db.exec('BEGIN'); billing.reserve(snapshot);
    billing.observe(snapshot.id, { source: 'response-usage', usage: outcome.usage, cost: { currency: 'USD', amount: '0.03' } }, 10001);
    billing.settle(snapshot.id, outcome, 10002); db.exec('COMMIT');
    assert.deepEqual(structurePlanUsage(db, f.project.id, taskId), {
      totalRequests: 1, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 12, knownOutputTokens: 3,
    });
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }
  f.store.restoreProjectBackup(old, replace(f));
  const bill = f.store.getBillingRequest(snapshot.id), archiveText = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(archiveText);
  assert.equal(archive.schema, 57); assert.equal(bill.subject.kind, 'structure-plan'); assert.equal(bill.cost.amount, '0.03');
  for (const table of ['structure_plan_tasks', 'structure_plan_requests', 'structure_plan_work', 'structure_plan_received_outputs', 'structure_plan_adoptions'])
    assert.equal(archive.rows[table].length, 0);
  const gzip = await file(f, archive), block = join(f.dir, 'orphan-structure.ncb');
  await f.store.exportProjectBackupFile(f.project.id, block, f.options);
  for (const [index, input] of [archiveText, gzip, block].entries()) {
    const restored = f.open(`structure-planner-${index}.sqlite`);
    if (index === 0) restored.restoreProjectBackup(input, { mode: 'import' });
    else await restored.restoreProjectBackupFile(input, { mode: 'import' }, f.options);
    assert.deepEqual(restored.getBillingRequest(snapshot.id), bill);
    const filtered = restored.listBillingRequests({ structurePlanTaskId: taskId });
    assert.equal(filtered.summary.totalRequests, 1); assert.equal(filtered.summary.actualUSD, '0.03');
    assert.equal(restored.listBillingRequests({ structurePlanTaskId: 'unrelated-task' }).summary.totalRequests, 0);
    restored.restoreProjectBackup(archiveText, { mode: 'replace', expectedProjectFingerprint: restored.getRestoration(f.project.id).fingerprint });
    assert.equal(restored.listBillingRequests({ structurePlanTaskId: taskId }).summary.totalRequests, 1);
  }
  const downgraded = structuredClone(archive); downgraded.schema = 51; omitEmptyStructureRevisionTables(downgraded);
  assert.throws(() => f.store.inspectProjectBackup(seal(downgraded)), error => error.code === 'INVALID_BACKUP');
});
