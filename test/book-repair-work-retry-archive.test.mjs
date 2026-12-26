import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import { omitEmptyMaterialUpdateTables } from './helpers/backup-schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { validateBillingSnapshot } from '../dist/billing/domain.js';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { createBackupBlockWriter, BACKUP_BLOCK_FORMAT } from '../dist/backup/block-codec.js';
import { receiveWork } from './helpers/book-repair-work-fixture.mjs';
import { seal as sealBackup, code, outcome } from './helpers/book-review-execution-fixture.mjs';
const seal = value => { const copy = structuredClone(value); omitEmptyMaterialUpdateTables(copy); return sealBackup(copy); };

const oldText = readFileSync(new URL('./helpers/book-repair-work-v1-unavailable-golden.json', import.meta.url), 'utf8');
const provenance = JSON.parse(readFileSync(new URL('./helpers/book-repair-work-v1-unavailable-golden-provenance.json', import.meta.url), 'utf8'));
const original = JSON.parse(oldText);
const workTables = ['book_repair_work_passes', 'book_repair_work_scopes', 'book_repair_work_results', 'book_repair_work_materializations',
  'book_repair_work_requests', 'book_repair_work_deliveries', 'book_repair_work_received_outputs', 'billing_requests', 'billing_observations'];
const retained = value => Object.fromEntries(workTables.map(table => [table, value.rows[table]]));
function oldFormat(value) {
  const copy = structuredClone(value); copy.schema = 35;
  for (const row of copy.rows.book_repair_work_passes) delete row.attempt;
  return seal(copy);
}
function fixture(t) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'repair-retry-archive-')), stores = [];
  const open = () => { const store = new NovelStore(':memory:', { now: () => 20000 }); stores.push(store); return store; };
  t.after(() => { stores.forEach(store => store.close()); const child = relative(root, directory);
    assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  const store = open(); store.restoreProjectBackup(oldText, { mode: 'import' });
  const workMetadata = JSON.parse(original.rows.book_repair_work_requests[0].binding).metadata;
  return { store, open, directory, project: { id: provenance.projectId }, child: { id: provenance.jobId }, workMetadata };
}
function startRetry(f) {
  f.store.configureRestoredJob(f.project.id, f.child.id, { expectedFence: f.store.getJob(f.project.id, f.child.id).fence,
    connectionId: f.workMetadata.connectionId, mcpBindings: [] });
  const state = f.store.getBookCompletionVerificationRetry(f.project.id, provenance.completionTaskId);
  assert(state?.available, state?.reason); assert.equal(state.attempt, 0);
  f.store.retryBookCompletionVerification(f.project.id, provenance.completionTaskId, state.expected);
  f.store.resumeJob(f.project.id, f.child.id); f.lease = f.store.claimJob(f.project.id, f.child.id);
  f.pass = f.store.getLatestBookRepairWork(f.project.id, f.child.id, state.chapter, 'verify');
  assert.equal(f.pass.attempt, 1); assert.equal(f.pass.start.version, 'book-repair-work-start-v2');
  f.input = f.store.prepareNextBookRepairWork(f.lease, f.pass.id);
  assert.equal(f.input.scope.version, 'book-repair-work-scope-v2');
  return state;
}
async function writeFiles(f, archive) {
  const { schema, backupId, createdAt, projectId, archived } = archive;
  const header = { type: 'header', schema, backupId, createdAt, projectId, archived, tables: Object.keys(archive.rows) };
  const spool = join(f.directory, 'backup.jsonl'), gzip = join(f.directory, 'backup.gz'), block = join(f.directory, 'backup.novelbackup');
  const a = createBackupSpool(spool, { ...header, format: 'novelcreater-project-v2' });
  const b = createBackupBlockWriter(block, { ...header, format: BACKUP_BLOCK_FORMAT });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) { a.write(table, row); b.write(table, row); }
  a.finish(); b.finish(); await encodeBackupFile(spool, gzip); return [gzip, block];
}

test('genuine archive35 V1 unavailable verification retains all paid history and gains only attempt zero', t => {
  assert.equal(createHash('sha256').update(oldText).digest('hex'), provenance.archiveSha256); assert.equal(original.schema, 35);
  assert(original.rows.book_repair_work_passes.every(row => !Object.hasOwn(row, 'attempt') && JSON.parse(row.payload).version === 'book-repair-work-start-v1'));
  const f = fixture(t), archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  const expected = structuredClone(original);
  expected.rows.book_repair_work_passes.forEach(row => { row.attempt = 0; });
  assert.deepEqual(retained(archive), retained(expected));
  assert.doesNotThrow(() => f.store.inspectProjectBackup(oldFormat(archive)), 'restoring old history does not grant retry semantics');
  assert.deepEqual(f.store.getModelUsage(f.project.id, f.child.id), provenance.usage);
});

test('real retry scope and billing V8 preserve exact predecessor and paid result across every current archive format', { timeout: 120000 }, async t => {
  const f = fixture(t), state = startRetry(f), before = f.store.getBookCompletion(f.project.id, provenance.completionTaskId).usage;
  const paid = receiveWork(f, f.input); f.store.saveBookRepairWork(f.lease, paid.requestId, paid.submission);
  const billing = f.store.getBillingRequest(paid.requestId).snapshot;
  assert.equal(billing.version, 'billing-request-v8'); assert.deepEqual(billing.repair.retry, f.input.scope.retry);
  assert.equal(billing.repair.retry.previousPassId, state.expected.previousPassId);
  assert.equal(billing.repair.retry.previousResultSetHash, state.expected.previousResultSetHash);
  assert.equal(f.store.getBookRepairWorkProgress(f.project.id, f.pass.id).status, 'satisfied');
  assert.equal(f.store.getBookCompletion(f.project.id, provenance.completionTaskId).usage.totalRequests, before.totalRequests + 1);
  assert.equal(f.store.getModelUsage(f.project.id, f.child.id).totalRequests, provenance.usage.totalRequests + 1);
  f.store.pauseJob(f.project.id, f.child.id, 'Keep the adopted explicit verification retry.');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  assert.throws(() => f.store.inspectProjectBackup(oldFormat(archive)), code('INVALID_BACKUP'));
  assert.doesNotThrow(() => validateBillingSnapshot(billing));
  for (const mutate of [b => { b.version = 'billing-request-v7'; }, b => { b.repair.retry.attempt = 0; },
    b => { b.repair.retry.attempt = 3; }, b => { b.repair.stage = 'apply'; }, b => { delete b.repair.retry.previousResultSetHash; }]) {
    const bad = structuredClone(billing); mutate(bad); assert.throws(() => validateBillingSnapshot(bad));
  }
  const restored = f.open(); restored.restoreProjectBackup(seal(archive), { mode: 'import' });
  assert.deepEqual(retained(JSON.parse(restored.exportProjectBackup(f.project.id))), retained(archive));
  for (const path of await writeFiles(f, archive)) {
    const target = f.open(), options = { scratchDirectory: f.directory };
    await target.inspectProjectBackupFile(path, options); await target.restoreProjectBackupFile(path, { mode: 'import' }, options);
    assert.deepEqual(retained(JSON.parse(target.exportProjectBackup(f.project.id))), retained(archive));
    assert.equal(target.getBookRepairWorkProgress(f.project.id, f.pass.id).status, 'satisfied');
  }
});

test('restoring older V1 history retains orphan V8 raw and late accounting without retry adoption authority or downgrade', { timeout: 120000 }, t => {
  const f = fixture(t); startRetry(f);
  f.workMetadata.billing = { source: 'openrouter', mode: 'api', displayName: 'Retry fixture', revision: 1, activity: { operation: 'review' } };
  const oldLease = f.lease, paid = receiveWork(f, f.input, { settle: false }), parentBefore = f.store.getBookCompletion(f.project.id, provenance.completionTaskId).usage;
  f.store.recordModelBillingObservation(oldLease, paid.requestId, { source: 'response-usage', usage: outcome.usage, cost: { currency: 'USD', amount: '0.25' } });
  f.store.pauseJob(f.project.id, f.child.id, 'Restore the original unavailable pass while the retry is still settling.');
  f.store.restoreProjectBackup(oldText, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  f.store.finishModelRequest(oldLease, paid.requestId, outcome);
  f.store.closeModelRequestAccounting(oldLease, paid.requestId); f.store.closeBookRepairWorkOutput(oldLease, paid.requestId);
  const bill = f.store.getBillingRequest(paid.requestId); assert.equal(bill.snapshot.version, 'billing-request-v8');
  assert.equal(bill.status, 'succeeded'); assert.equal(bill.cost.amount, '0.25');
  assert.equal(f.store.getBookCompletion(f.project.id, provenance.completionTaskId).usage.totalRequests, parentBefore.totalRequests);
  assert.equal(f.store.getModelUsage(f.project.id, f.child.id).totalRequests, provenance.usage.totalRequests + 1);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert(!archive.rows.book_repair_work_passes.some(row => row.id === f.pass.id));
  assert(!archive.rows.book_repair_work_requests.some(row => row.id === paid.requestId));
  assert(!archive.rows.model_requests.some(row => row.id === paid.requestId));
  const raw = archive.rows.book_repair_work_received_outputs.find(row => row.request_id === paid.requestId); assert(raw);
  assert.deepEqual(JSON.parse(raw.payload), paid.raw); assert.equal(JSON.parse(raw.binding).input.scope.version, 'book-repair-work-scope-v2');
  assert.throws(() => f.store.inspectProjectBackup(oldFormat(archive)), code('INVALID_BACKUP'));
  const target = f.open(); target.restoreProjectBackup(seal(archive), { mode: 'import' });
  assert.deepEqual(retained(JSON.parse(target.exportProjectBackup(f.project.id))), retained(archive));
  const billOnly = structuredClone(archive);
  billOnly.rows.book_repair_work_received_outputs = billOnly.rows.book_repair_work_received_outputs.filter(row => row.request_id !== paid.requestId);
  assert.doesNotThrow(() => f.store.inspectProjectBackup(seal(billOnly)), 'independent paid V8 history does not require an execution scope');
  assert.throws(() => f.store.inspectProjectBackup(oldFormat(billOnly)), code('INVALID_BACKUP'), 'a standalone V8 bill still carries retry semantics');
  f.store.configureRestoredJob(f.project.id, f.child.id, { expectedFence: f.store.getJob(f.project.id, f.child.id).fence,
    connectionId: f.workMetadata.connectionId, mcpBindings: [] });
  f.store.resumeBookCompletion(f.project.id, provenance.completionTaskId); f.store.resumeJob(f.project.id, f.child.id);
  f.lease = f.store.claimJob(f.project.id, f.child.id);
  assert.throws(() => f.store.saveBookRepairWork(f.lease, paid.requestId, paid.submission));
});
