import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import { omitImageTables } from './helpers/backup-schema.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import sharp from 'sharp';
import { NovelStore } from '../dist/core/store.js';
import { materialDigest, materialUnits } from '../dist/materials/parser.js';
import { materialRef } from '../dist/materials/domain.js';
import { prepareImageMaterial } from '../dist/materials/image-admission.js';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';

const code = value => error => error?.code === value;
const ref = state => ({ revision: state.revision, hash: state.hash });
const metadata = { connectionId: 'offline-image-fixture', modelId: 'offline-vision-model', protocol: 'openai-completions' };
const succeeded = { status: 'succeeded', usage: { status: 'known', inputTokens: 19, outputTokens: 7, cachedInputTokens: null, reasoningTokens: null }, errorCode: null };
const sealed = value => { const { hash: _hash, ...body } = value; return { ...body, hash: materialDigest(body) }; };
function fixture(t, { ticking = false } = {}) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'image-creation-backup-')), stores = [];
  let clock = 20000;
  const open = name => { const store = new NovelStore(join(directory, name), { now: () => ticking ? ++clock : clock }); stores.push(store); return store; };
  t.after(() => { for (const store of stores) store.close(); const child = relative(root, directory); assert.ok(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  const store = open('source.sqlite'), project = store.createProject({ title: '雨中的两位沈澄', brief: '参考图只帮助选择衣领，不能合并同名人物。', genres: ['悬疑'] });
  return { directory, options: { scratchDirectory: directory }, open, store, project };
}
async function admit(f, libraryOnly = false, { earlierRequests = 0 } = {}) {
  const raw = await sharp({ create: { width: 17, height: 11, channels: 4, background: { r: 220, g: 30, b: 55, alpha: 0.7 } } }).png().toBuffer();
  const cap = await prepareImageMaterial(f.project.id, 0, raw, 'png');
  const material = f.store.savePreparedImageMaterial(f.project.id, { filename: '医生𠮷参考.png', title: '红衣领参考', sourceNote: '原创机制夹具，不验证模型视觉理解。',
    format: 'png', encoding: 'binary', rawBase64: raw.toString('base64'), purpose: 'requirement', selected: true, hidden: false,
    imageReference: { target: 'character', description: '𠮷的衣领应为红色。', focus: ['衣领'] } }, cap);
  if (libraryOnly) return { material };
  const job = f.store.createJob(f.project.id, 1), lease = f.store.claimJob(f.project.id, job.id);
  const state = f.store.beginMaterialIntake(lease, ref(f.store.getJobCreation(f.project.id, job.id).state)).state;
  const context = f.store.getMaterialIntakeContext(lease);
  assert.equal(state.input.version, 'creation-input-v4'); assert.equal(context.materialScope.version, 'material-read-v2');
  for (let index = 0; index < earlierRequests; index++) {
    const earlier = f.store.beginModelRequest(lease, metadata);
    f.store.finishModelRequest(lease, earlier.id, succeeded);
  }
  // The first response asks for a tool. Its own request cannot attest that it
  // consumed the image which the tool returns afterwards, even at equal clocks.
  const asking = f.store.beginModelRequest(lease, metadata);
  f.store.finishModelRequest(lease, asking.id, succeeded);
  const read = f.store.readCreationMaterial(lease, context.materialScope.id, 'image-read', { kind: 'image', source: materialRef(material) });
  assert.deepEqual(read.requestAnchor, { ordinal: earlierRequests + 1, requestId: asking.id });
  const input = requestId => ({ readId: read.id, requestId, viewHash: read.result.view.hash, wireHash: read.result.view.hash });
  assert.throws(() => f.store.recordMaterialImageDelivery(lease, context.materialScope.id, input(asking.id)), code('MATERIAL_IMAGE_DELIVERY'));
  const receiving = f.store.beginModelRequest(lease, metadata, {image:{scopeId:context.materialScope.id,readId:read.id,viewHash:read.result.view.hash}});
  f.store.finishModelRequest(lease, receiving.id, succeeded);
  const delivery = f.store.recordMaterialImageDelivery(lease, context.materialScope.id, input(receiving.id));
  assert.equal(delivery.requestOrdinal, earlierRequests + 2);
  const evidence = { kind: 'image', readId: read.id, source: read.result.source, artifactHash: read.result.artifactHash, viewHash: read.result.view.hash };
  const submission = { kind: 'image', workItemId: context.creation.workItem.id, disposition: 'use', summary: '采用红色衣领参考，同名人物身份仍需独立设计。', reason: '把视觉观察和用户要求分开。',
    observations: [{ key: 'red', text: '画面主要呈红色。', certainty: 'clear' }], proposals: [],
    requirements: [{ key: 'collar', text: '𠮷的衣领应为红色。' }], uncertainties: [], conflicts: [],
    sourceUses: [{ ...evidence, basis: 'visual', path: '/observations/0/text' },
      { ...evidence, basis: 'user-description', start: 0, end: 10, quote: '𠮷的衣领应为红色。', path: '/requirements/0/text' }] };
  // Count code points independently so a supplementary-plane name is never
  // treated as two characters in the user's exact source quotation.
  submission.sourceUses[1].end = [...submission.sourceUses[1].quote].length;
  return { material, job, lease, state, context, read, delivery, asking, receiving, input, submission };
}
function approve(f, active) {
  f.store.submitMaterialIntake(active.lease, ref(active.state), active.context.materialScope.id, active.submission);
  for (let i = 0; i < 4; i++) {
    const state = f.store.beginCreationAttempt(active.lease, ref(f.store.getJobCreation(f.project.id, active.job.id).state)).state;
    const context = f.store.getCreationContext(f.project.id, active.job.id), submission = creationSubmission(context);
    const path = { direction: '/content/selectionReason', foundation: '/content/characters/0/name', architecture: '/content/book/throughline', review: '/content/summary' }[submission.stage];
    submission.sourceUses = context.creation.intake.map(guide => ({ intake: guide.ref, path, rationale: '引用已整理图像观察及用户衣领要求，不把它当已发生事实。' }));
    f.store.submitCreation(active.lease, ref(state), submission);
  }
}
async function archiveFile(f, archive, name, gzip = true) {
  const path = join(f.directory, `${name}.${gzip ? 'gz' : 'json'}`);
  if (!gzip) { writeFileSync(path, JSON.stringify(sealed(archive))); return path; }
  const spool = join(f.directory, `${name}.jsonl`);
  const writer = createBackupSpool(spool, { type: 'header', format: 'novelcreater-project-v2', schema: archive.schema, backupId: archive.backupId,
    createdAt: archive.createdAt, projectId: archive.projectId, archived: archive.archived, tables: Object.keys(archive.rows) });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) writer.write(table, row);
  writer.finish(); await encodeBackupFile(spool, path); return path;
}
function changeDelivery(archive, change) {
  const row = archive.rows.material_image_deliveries[0], value = JSON.parse(row.payload); change(value);
  const updated = sealed(value); Object.assign(row, { request_id: updated.requestId, payload: JSON.stringify(updated), hash: updated.hash });
}
function changeReadAnchor(archive, read, anchor, updateEvent) {
  const row = archive.rows.material_reads.find(item => item.id === read.id), receipt = { ...read, requestAnchor: anchor };
  // Recompute the whole receipt, including the units field, so rejection must
  // come from chronology rather than a stale checksum or length declaration.
  for (let attempt = 0; attempt < 8 && receipt.units !== materialUnits(receipt); attempt++) receipt.units = materialUnits(receipt);
  assert.equal(receipt.units, materialUnits(receipt));
  row.request_anchor = JSON.stringify(anchor); row.result_units = receipt.units;
  if (updateEvent) {
    const event = archive.rows.events.find(item => item.type === 'material.image-read' && JSON.parse(item.data).readId === read.id);
    assert.ok(event, 'the real read must have its own durable position in the job event history');
    event.data = JSON.stringify({ ...JSON.parse(event.data), requestAnchor: anchor });
  }
}

test('image intake and four-stage design restore with exact delivery and Unicode description after event renumbering', async t => {
  const f = fixture(t), active = await admit(f); approve(f, active);
  const creation = f.store.getJobCreation(f.project.id, active.job.id), manifest = f.store.getMaterialReadManifest(f.project.id, active.context.materialScope.id);
  assert.equal(creation.state.status, 'ready'); assert.equal(manifest.imageDeliveries.length, 1);
  const pending = f.store.beginModelRequest(active.lease, metadata);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  assert.throws(() => f.store.inspectProjectBackup(JSON.stringify(archive)), code('BACKUP_FILE_REQUIRED'));
  for (const gzip of [true, false]) {
    const target = f.open(`restored-${gzip}.sqlite`), foreign = target.createProject({ title: '另一部书', brief: '事件编号占位', genres: ['悬疑'] });
    for (let i = 0; i < 4; i++) { const job = target.createJob(foreign.id, 1); target.cancelJob(foreign.id, job.id); }
    await target.restoreProjectBackupFile(await archiveFile(f, archive, `approved-${gzip}`, gzip), { mode: 'import' }, f.options);
    assert.deepEqual(target.getJobCreation(f.project.id, active.job.id), creation);
    assert.deepEqual(target.getMaterialReadManifest(f.project.id, active.context.materialScope.id), manifest);
    assert.equal(target.listModelRequests(f.project.id, active.job.id).find(r => r.id === pending.id).outcome.status, 'failed');
    assert.equal(target.getMaterialReadManifest(f.project.id, active.context.materialScope.id).imageDeliveries[0].request.outcome.status, 'succeeded');
    const next = JSON.parse(target.exportProjectBackup(f.project.id));
    assert.notEqual(next.rows.events[0].sequence, archive.rows.events[0].sequence);
    assert.deepEqual(next.rows.material_image_deliveries, archive.rows.material_image_deliveries);
    await target.inspectProjectBackupFile(await archiveFile(f, next, `again-${gzip}`, gzip), f.options);
    assert.throws(() => target.recordMaterialImageDelivery(active.lease, active.context.materialScope.id, active.input(active.receiving.id)));
  }
});

test('pending image organization retains an unsealed successful delivery and revokes its old owner on restore', async t => {
  const f = fixture(t), active = await admit(f), archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), target = f.open('unsealed.sqlite');
  const before = f.store.getMaterialReadManifest(f.project.id, active.context.materialScope.id);
  assert.equal(before.scope.sealed, false);
  await target.restoreProjectBackupFile(await archiveFile(f, archive, 'unsealed'), { mode: 'import' }, f.options);
  assert.deepEqual(target.getMaterialReadManifest(f.project.id, active.context.materialScope.id), before);
  assert.throws(() => target.submitMaterialIntake(active.lease, ref(active.state), active.context.materialScope.id, active.submission));
  const job = target.getJob(f.project.id, active.job.id);
  target.configureRestoredJob(f.project.id, job.id, { expectedFence: job.fence, connectionId: metadata.connectionId, mcpBindings: [] });
  target.resumeJob(f.project.id, job.id); const lease = target.claimJob(f.project.id, job.id);
  assert.throws(() => target.recordMaterialImageDelivery(lease, active.context.materialScope.id, active.input(active.receiving.id)));
});

test('delivery identity survives real-time separation between request reservation and its started event', async t => {
  const f = fixture(t, { ticking: true }), active = await admit(f); approve(f, active);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const event = archive.rows.events.find(row => row.type === 'model.request-started' && JSON.parse(row.data).requestId === active.receiving.id);
  assert.ok(event.created_at > active.delivery.request.createdAt);
  const target = f.open('ticks.sqlite'); await target.restoreProjectBackupFile(await archiveFile(f, archive, 'ticks'), { mode: 'import' }, f.options);
  assert.deepEqual(target.getMaterialReadManifest(f.project.id, active.context.materialScope.id).imageDeliveries, [active.delivery]);
});

test('a v4 sealed intake cannot lose its delivery table or claim the archive16/scope-v1 contract', async t => {
  const f = fixture(t), active = await admit(f); approve(f, active); const original = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const changes = [a => { a.rows.material_image_deliveries = []; },
    a => { a.schema = 16; omitImageTables(a); delete a.rows.received_model_submissions; delete a.rows.material_image_deliveries; for (const r of a.rows.material_reads) delete r.request_anchor; },
    a => { const row = a.rows.material_read_scopes[0], value = JSON.parse(row.payload); value.version = 'material-read-v1'; row.payload = JSON.stringify(value); },
    a => { a.rows.material_reads = []; }];
  for (let i = 0; i < changes.length; i++) { const a = structuredClone(original); changes[i](a); await assert.rejects(f.store.inspectProjectBackupFile(await archiveFile(f, a, `stripped-${i}`), f.options), code('INVALID_BACKUP')); }
});

test('rehashing a delivery cannot change image bytes, consuming request, request order or original successful accounting', async t => {
  const f = fixture(t), active = await admit(f); approve(f, active); const original = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const changes = [a => changeDelivery(a, d => { d.wireHash = '0'.repeat(64); }),
    a => changeDelivery(a, d => { d.requestOrdinal = d.requestAnchor.ordinal; }),
    a => changeDelivery(a, d => { d.request.modelId = 'another-model'; }),
    a => changeDelivery(a, d => { d.request.outcome.usage.inputTokens++; }),
    a => { const r = a.rows.events.find(r => r.type === 'model.request-started' && JSON.parse(r.data).requestId === active.receiving.id); const d = JSON.parse(r.data); delete d.requestOrdinal; r.data = JSON.stringify(d); },
    a => { a.rows.billing_requests.find(r => r.request_id === active.receiving.id).outcome = null; a.rows.billing_requests.find(r => r.request_id === active.receiving.id).finished_at = null; }];
  for (let i = 0; i < changes.length; i++) { const a = structuredClone(original); changes[i](a); await assert.rejects(f.store.inspectProjectBackupFile(await archiveFile(f, a, `forged-${i}`, i % 2 === 0), f.options), code('INVALID_BACKUP')); }
});

test('equal-millisecond image receipts cannot launder a genuine pre-read request by rehashing their anchor and delivery', async t => {
  const f = fixture(t), active = await admit(f, false, { earlierRequests: 1 }); approve(f, active);
  const original = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const beforeRead = f.store.listModelRequests(f.project.id, active.job.id).filter(request => request.id !== active.receiving.id);
  const started = original.rows.events.filter(event => event.type === 'model.request-started').map(event => JSON.parse(event.data).requestId);
  const first = beforeRead.find(request => request.id === started[0]), second = beforeRead.find(request => request.id === started[1]);
  assert.ok(first && second); assert.equal(second.id, active.asking.id);
  assert.equal(first.createdAt, active.read.createdAt); assert.equal(second.finishedAt, active.read.createdAt);
  assert.deepEqual(active.read.requestAnchor, { ordinal: 2, requestId: second.id });
  const variants = [
    { anchor: { ordinal: 0, requestId: null }, request: first, ordinal: 1 },
    { anchor: { ordinal: 1, requestId: first.id }, request: second, ordinal: 2 },
  ];
  for (const [index, variant] of variants.entries()) for (const updateEvent of [false, true]) {
    const archive = structuredClone(original);
    changeReadAnchor(archive, active.read, variant.anchor, updateEvent);
    changeDelivery(archive, delivery => Object.assign(delivery, { requestAnchor: variant.anchor,
      requestOrdinal: variant.ordinal, requestId: variant.request.id, request: variant.request }));
    await assert.rejects(f.store.inspectProjectBackupFile(await archiveFile(f, archive, `anchor-${index}-${updateEvent}`, updateEvent), f.options),
      code('INVALID_BACKUP'), `anchor ${variant.anchor.ordinal}, matching read event rewritten: ${updateEvent}`);
  }
});

test('image read event identity and job position remain necessary when all timestamps are equal', async t => {
  const f = fixture(t), active = await admit(f); approve(f, active);
  const original = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const event = original.rows.events.find(item => item.type === 'material.image-read'); assert.ok(event);
  assert.equal(event.created_at, active.read.createdAt);
  assert.deepEqual(JSON.parse(event.data), { scopeId: active.context.materialScope.id, readId: active.read.id,
    toolCallId: active.read.toolCallId, resultHash: active.read.resultHash, requestAnchor: active.read.requestAnchor });
  const changes = [
    archive => { archive.rows.events = archive.rows.events.filter(item => item.type !== 'material.image-read'); },
    archive => {
      // Preserve every event and timestamp, but claim the read occurred after
      // the receiving request started. Its old anchor must no longer qualify.
      const readEvent = archive.rows.events.find(item => item.type === 'material.image-read');
      const receiving = archive.rows.events.find(item => item.type === 'model.request-started' && JSON.parse(item.data).requestId === active.receiving.id);
      [readEvent.sequence, receiving.sequence] = [receiving.sequence, readEvent.sequence];
      archive.rows.events.sort((a, b) => a.sequence - b.sequence);
    },
    archive => {
      const readEvent = archive.rows.events.find(item => item.type === 'material.image-read');
      readEvent.data = JSON.stringify({ ...JSON.parse(readEvent.data), toolCallId: 'not-the-returned-call' });
    },
  ];
  for (const [index, change] of changes.entries()) {
    const archive = structuredClone(original); change(archive);
    await assert.rejects(f.store.inspectProjectBackupFile(await archiveFile(f, archive, `read-event-${index}`), f.options), code('INVALID_BACKUP'));
  }
});

test('an orphan image-read event cannot survive current archives or masquerade as an archive16 library', async t => {
  const f = fixture(t); await admit(f, true);
  const job = f.store.createJob(f.project.id, 1, { planningMode: 'legacy' });
  const original = JSON.parse(f.store.exportProjectBackup(f.project.id));
  assert.equal(original.rows.creation_projects.length, 0); assert.equal(original.rows.material_read_scopes.length, 0);
  const template = original.rows.events.find(event => event.job_id === job.id); assert.ok(template);
  original.rows.events.push({ ...template, sequence: Math.max(...original.rows.events.map(event => event.sequence)) + 1, type: 'material.image-read',
    data: JSON.stringify({ scopeId: 'missing-scope', readId: 'missing-read', toolCallId: 'orphan-image', resultHash: 'a'.repeat(64), requestAnchor: { ordinal: 0, requestId: null } }) });
  for (const schema of [17, 16]) {
    const archive = structuredClone(original); archive.schema = schema; omitImageTables(archive); delete archive.rows.received_model_submissions;
    if (schema === 16) delete archive.rows.material_image_deliveries;
    await assert.rejects(f.store.inspectProjectBackupFile(await archiveFile(f, archive, `orphan-read-${schema}`), f.options), code('INVALID_BACKUP'));
  }
});

test('genuine archive16 image library and database17 migrate without inventing image-read evidence', async t => {
  const f = fixture(t), active = await admit(f, true);
  // This is a genuine old image-library shape: no creation or job was ever
  // part of this fixture; retain every project and material row unchanged.
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  archive.schema = 16; omitImageTables(archive); delete archive.rows.received_model_submissions; delete archive.rows.material_image_deliveries;
  for (const gzip of [true, false]) {
    const target = f.open(`old16-${gzip}.sqlite`); await target.restoreProjectBackupFile(await archiveFile(f, archive, `old16-${gzip}`, gzip), { mode: 'import' }, f.options);
    assert.deepEqual(target.getMaterialVersion(f.project.id, materialRef(active.material)), active.material);
    assert.deepEqual(JSON.parse(target.exportProjectBackup(f.project.id)).rows.material_image_deliveries, []);
  }
  const source = f.open('old17.sqlite'), p = source.createProject({ title: '旧库', brief: '保留原来的文本材料读取。', genres: ['悬疑'] });
  const text = '𠮷的旧信保留在医生手中。';
  const material = source.saveMaterial(p.id, { filename: '旧信.txt', title: '旧材料', sourceNote: '原创迁移夹具', format: 'txt', encoding: 'utf-8',
    purpose: 'requirement', selected: true, hidden: false, rawBase64: Buffer.from(text).toString('base64') });
  const job = source.createJob(p.id, 1), lease = source.claimJob(p.id, job.id);
  source.beginMaterialIntake(lease, ref(source.getJobCreation(p.id, job.id).state));
  const context = source.getMaterialIntakeContext(lease);
  const query = { kind: 'text', source: materialRef(material), offset: 0, limit: [...text].length };
  const oldRead = source.readCreationMaterial(lease, context.materialScope.id, 'before-migration', query);
  assert.equal(oldRead.result.text, text); assert.equal(Object.hasOwn(oldRead, 'requestAnchor'), false); source.close();
  const db = new DatabaseSync(join(f.directory, 'old17.sqlite'));
  try { db.exec('DROP TABLE material_image_deliveries; ALTER TABLE material_reads DROP COLUMN request_anchor; PRAGMA user_version=17;'); } finally { db.close(); }
  const migrated = f.open('old17.sqlite'), probe = new DatabaseSync(join(f.directory, 'old17.sqlite'), { readOnly: true });
  try {
    assert.equal(probe.prepare('PRAGMA user_version').get().user_version, 50);
    assert.ok(probe.prepare('PRAGMA table_info(material_reads)').all().some(column => column.name === 'request_anchor'));
    assert.equal(probe.prepare('SELECT request_anchor FROM material_reads WHERE id=?').get(oldRead.id).request_anchor, null);
  } finally { probe.close(); }
  assert.equal(migrated.getProject(p.id).title, '旧库');
  assert.deepEqual(migrated.getMaterialReadManifest(p.id, context.materialScope.id).reads, [oldRead]);
  assert.equal(migrated.readCreationMaterial(lease, context.materialScope.id, 'after-migration', query).result.text, text);
  const current = JSON.parse(migrated.exportProjectBackup(p.id)); assert.deepEqual(current.rows.material_image_deliveries, []);
  assert.equal(current.rows.events.some(event => event.type === 'material.image-read'), false);
  assert.doesNotThrow(() => migrated.inspectProjectBackup(JSON.stringify(current)));
});
