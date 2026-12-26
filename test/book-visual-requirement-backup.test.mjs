import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import { omitEmptyMaterialUpdateTables } from './helpers/backup-schema.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { NovelStore } from '../dist/core/store.js';
import { prepareBookReviewDelivery } from '../dist/book-closure/execution-admission.js';
import { decodeBackupBlockFile } from '../dist/backup/block-codec.js';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { bookSourceImageFixture } from './helpers/book-source-image-fixture.mjs';
import { metadata, outcome, seal as sealBackup } from './helpers/book-review-execution-fixture.mjs';
import { sourceSubmission, rawSource, registerSourceCandidates } from './helpers/book-source-review-fixture.mjs';
const seal = value => { const copy = structuredClone(value); omitEmptyMaterialUpdateTables(copy); return sealBackup(copy); };

const code = expected => error => error?.code === expected;
const requirement = '正文人物外套必须采用参考图中可见的蓝色衣领。';
async function inspect(f, archive, name) {
  const path = join(f.directory, `${name}.json`); writeFileSync(path, seal(archive));
  return f.store.inspectProjectBackupFile(path, f.backupOptions);
}

test('real schema39 image requirement resumes its unchanged pending scope without gaining new visual authority', async t => {
  const provenance = JSON.parse(readFileSync(new URL('./helpers/book-visual-requirement-schema39-golden-provenance.json', import.meta.url), 'utf8'));
  const compressed = readFileSync(new URL(`./helpers/${provenance.compressedArchiveFile}`, import.meta.url));
  assert.equal(createHash('sha256').update(compressed).digest('hex'), provenance.compressedArchiveFileSha256);
  const original = gunzipSync(compressed), archive = JSON.parse(original);
  assert.equal(createHash('sha256').update(original).digest('hex'), provenance.archiveFileSha256);
  assert.equal(provenance.sourceCommit, 'c2b8927054754481bcdac92bb04218fd95dc0147');
  assert.equal(archive.schema, 39); assert.equal(archive.hash, provenance.archiveHash);
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'visual-requirement-legacy-'));
  t.after(() => { const child = relative(root, directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  const store = new NovelStore(':memory:'); t.after(() => store.close());
  const path = join(directory, 'original.json'), options = { scratchDirectory: directory }; writeFileSync(path, original);
  await store.inspectProjectBackupFile(path, options); await store.restoreProjectBackupFile(path, { mode: 'import' }, options);
  const { projectId, taskId, runId } = provenance, task = store.getBookReviewTask(projectId, taskId);
  const { policy } = store.getBookReviewRuntime(projectId, taskId);
  store.configureBookReviewExecution(projectId, taskId, { connectionId: metadata.connectionId, budget: policy.budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  store.resumeBookReviewTask(projectId, taskId); const lease = store.claimBookReviewTask(projectId, taskId);
  registerSourceCandidates({ store, lease, run: { id: runId } });
  const pending = store.prepareNextBookSourceReview(lease, runId);
  assert.equal(pending.scopeId, provenance.pendingScopeId); assert.equal(pending.scopeHash, provenance.pendingScopeHash);
  assert.deepEqual(pending.scope, JSON.parse(archive.rows.book_review_work_scopes.find(row => row.id === provenance.pendingScopeId).payload));
  assert(pending.scope.visual); assert.equal(Object.hasOwn(pending.scope, 'visualRequirement'), false);
  const current = JSON.parse(store.exportProjectBackup(projectId)); assert.equal(current.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  for (const table of ['book_review_work_scopes', 'book_review_work_results', 'book_review_requests', 'book_review_received_outputs', 'book_review_deliveries', 'billing_requests']) {
    const key = ['book_review_received_outputs', 'book_review_deliveries', 'billing_requests'].includes(table) ? 'request_id' : 'id';
    for (const row of archive.rows[table]) assert.deepEqual(current.rows[table].find(value => value[key] === row[key]), row);
  }
});

test('new frozen visual requirement rejects schema39 downgrade before any request is made', async t => {
  const f = await bookSourceImageFixture(t, { requirement });
  const input = f.store.prepareNextBookSourceReview(f.lease, f.run.id); assert(input.scope.visualRequirement);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  await inspect(f, archive, 'current');
  await assert.rejects(inspect(f, { ...archive, schema: 39 }, 'downgrade'), code('INVALID_BACKUP'));
  const block = join(f.directory, 'current.ncb'), gzip = join(f.directory, 'current.jsonl.gz'), spoolPath = join(f.directory, 'spool');
  await f.store.exportProjectBackupFile(f.project.id, block, f.backupOptions);
  let header; await decodeBackupBlockFile(block, { onHeader: value => { header = value; } });
  assert.equal(header.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(header.tables.length, 128);
  const spool = createBackupSpool(spoolPath, { type: 'header', format: 'novelcreater-project-v2', schema: archive.schema,
    backupId: archive.backupId, createdAt: archive.createdAt, projectId: archive.projectId, archived: archive.archived, tables: Object.keys(archive.rows) });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) spool.write(table, row);
  spool.finish(); await encodeBackupFile(spoolPath, gzip);
  for (const file of [block, gzip]) {
    const target = f.open(); await target.restoreProjectBackupFile(file, { mode: 'import' }, f.backupOptions);
    const restored = JSON.parse(target.exportProjectBackup(f.project.id));
    assert.deepEqual(restored.rows.book_review_work_scopes, archive.rows.book_review_work_scopes);
    assert.deepEqual(restored.rows.book_review_received_outputs, archive.rows.book_review_received_outputs);
  }
});

test('restore retains a failed visual request billing and raw binding without granting old archive compatibility', async t => {
  const f = await bookSourceImageFixture(t, { requirement }), before = join(f.directory, 'before-request.json');
  writeFileSync(before, f.store.exportProjectBackup(f.project.id));
  const input = f.store.prepareNextBookSourceReview(f.lease, f.run.id), started = f.store.beginBookSourceReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
  const image = input.scope.visualRequirement.image, bytes = f.store.getMaterialImageBytes(f.project.id, image.source);
  const wire = { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: [
    { type: 'text', text: started.packet.text }, { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}` } },
  ] }] }) };
  f.store.recordBookReviewDelivery(started.ticket, prepareBookReviewDelivery(started.request.binding, started.packet, wire));
  f.store.pauseBookReviewLease(f.lease, 'restore-before-visual-request');
  await f.store.restoreProjectBackupFile(before, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint }, f.backupOptions);
  f.store.recordReceivedBookReviewOutput(started.ticket, rawSource(sourceSubmission(input)));
  f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', usage: outcome.usage, cost: { currency: 'USD', amount: '0.0001' } });
  f.store.settleBookReviewRequest(started.ticket, { ...outcome, status: 'failed', errorCode: 'TIMEOUT' }); f.store.closeBookReviewRequest(started.ticket);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(archive.rows.book_review_work_scopes.some(row => row.id === input.scopeId), false);
  assert.equal(archive.rows.book_review_requests.some(row => row.id === started.request.id), false);
  assert.equal(archive.rows.book_review_deliveries.some(row => row.request_id === started.request.id), false);
  assert.equal(archive.rows.book_review_received_outputs.filter(row => row.request_id === started.request.id).length, 1);
  await assert.rejects(inspect(f, { ...archive, schema: 39 }, 'retained-binding-downgrade'), code('INVALID_BACKUP'));
  const path = join(f.directory, 'retained-binding.json'); writeFileSync(path, seal(archive));
  const target = f.open(); await target.restoreProjectBackupFile(path, { mode: 'import' }, f.backupOptions);
  const bill = target.getBillingRequest(started.request.id);
  assert.equal(bill.outcome.status, 'failed'); assert.equal(bill.outcome.errorCode, 'TIMEOUT');
  assert.deepEqual(bill.outcome.usage, outcome.usage); assert.equal(bill.cost.amount, '0.0001');
  assert.deepEqual(target.getReceivedBookReviewOutput(f.project.id, started.request.id).binding.input.scope.visualRequirement, input.scope.visualRequirement);
  assert.throws(() => target.saveBookSourceReview(f.lease, started.request.id, sourceSubmission(input)), code('BOOK_REVIEW_LEASE_LOST'));
});
