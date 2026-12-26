import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import { omitImageTables } from './helpers/backup-schema.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { materialDigest, materialHash } from '../dist/materials/parser.js';
import { materialRef, materialVersionHash } from '../dist/materials/domain.js';
import { prepareDocumentMaterial, preparedDocumentPreview } from '../dist/materials/document-admission.js';
import { documentMaterialExtraction } from '../dist/materials/document-artifact.js';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { makeDocx } from './helpers/docx-fixtures.mjs';
import { textPdf, unicodePdf } from './helpers/pdf-fixtures.mjs';

const code = expected => error => error?.code === expected;
const invalid = code('INVALID_BACKUP');
const seal = archive => { const { hash: _hash, ...body } = archive; return JSON.stringify({ ...body, hash: materialDigest(body) }); };
const expected = state => ({ revision: state.revision, hash: state.hash });
function fixture(t) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'document-backup-')), stores = [];
  const open = name => { const store = new NovelStore(join(directory, name), { now: () => 20_000 }); stores.push(store); return store; };
  t.after(() => { for (const store of stores) store.close(); const child = relative(root, directory); assert.ok(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  const store = open('source.sqlite'), project = store.createProject({ title: '文档原件与设计证据', brief: '医生沈澄和邮差沈澄是不同的人，不把同名当作相同认知。', genres: ['悬疑'] });
  return { directory, options: { scratchDirectory: directory }, store, project, open };
}
const metadata = (format, extra = {}) => ({ filename: `两位同名者.${format}`, title: '创作资料', sourceNote: '本机原创测试原件', format, encoding: 'binary', purpose: 'requirement', selected: false, hidden: false, ...extra });
async function saveDocument(f, raw, format, extra = {}) {
  const prepared = await prepareDocumentMaterial(f.project.id, f.store.getRestorationState(f.project.id).generation, raw, format);
  const preview = preparedDocumentPreview(prepared), input = metadata(format, { rawBase64: Buffer.from(raw).toString('base64'), ...extra });
  if (input.selected) input.acceptedTextOnly = { artifactHash: preview.extraction.artifactHash };
  return f.store.savePreparedMaterial(f.project.id, input, prepared);
}
async function archiveFile(f, archive, name, gzip = true) {
  const path = join(f.directory, name + (gzip ? '.gz' : '.json'));
  if (!gzip) { writeFileSync(path, seal(archive)); return path; }
  const spool = join(f.directory, name + '.jsonl');
  const { schema, backupId, createdAt, projectId, archived } = archive;
  const writer = createBackupSpool(spool, { type: 'header', format: 'novelcreater-project-v2', schema, backupId, createdAt, projectId, archived, tables: Object.keys(archive.rows) });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) writer.write(table, row);
  writer.finish(); await encodeBackupFile(spool, path); return path;
}
function rewriteVersion(row, change) {
  const value = JSON.parse(row.payload); change(value);
  const { hash: _hash, ...body } = value; value.hash = materialVersionHash(body);
  Object.assign(row, { hash: value.hash, previous_hash: value.previous?.hash ?? null, raw_hash: value.rawHash,
    text_hash: value.extraction.status === 'ready' ? value.extraction.textHash : null, payload: JSON.stringify(value) });
  return value;
}
function rewriteArtifact(archive, change) {
  const row = archive.rows.material_extractions[0], artifact = JSON.parse(row.payload); change(artifact);
  const { hash: _hash, ...body } = artifact; artifact.hash = materialDigest(body);
  Object.assign(row, { hash: artifact.hash, raw_hash: artifact.rawHash, text_hash: artifact.status === 'extracted' ? artifact.textHash : null, payload: JSON.stringify(artifact) });
  for (const version of archive.rows.material_versions) rewriteVersion(version, value => {
    value.extraction = documentMaterialExtraction(artifact);
    if (value.acceptedTextOnly) value.acceptedTextOnly.artifactHash = artifact.hash;
  });
  return artifact;
}
const stageFiles = f => readdirSync(f.directory).filter(name => name.startsWith('novel-backup-'));

test('document originals and immutable extraction provenance survive JSON-file and gzip restore, while sync import directs callers to the file API', async t => {
  const f = fixture(t), rawDocx = await makeDocx(), rawPdf = unicodePdf();
  const docx = await saveDocument(f, rawDocx, 'docx', { selected: true });
  const pdf = await saveDocument(f, rawPdf, 'pdf');
  const second = f.store.saveMaterial(f.project.id, { ...metadata('docx', { selected: true, title: '仅改标题，仍沿用确切原件' }), materialId: docx.materialId, expected: materialRef(docx) });
  const serialized = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(serialized);
  assert.equal(archive.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(archive.rows.material_extractions.length, 2);
  assert.equal(second.extraction.artifactHash, docx.extraction.artifactHash);
  assert.throws(() => f.store.inspectProjectBackup(serialized), code('BACKUP_FILE_REQUIRED'));
  const untouched = f.open('sync-target.sqlite');
  assert.throws(() => untouched.restoreProjectBackup(serialized, { mode: 'import' }), code('BACKUP_FILE_REQUIRED'));
  assert.equal(untouched.listProjects().length, 0);
  for (const gzip of [false, true]) {
    const path = await archiveFile(f, archive, `roundtrip-${gzip}`, gzip), target = f.open(`target-${gzip}.sqlite`);
    const preview = await target.inspectProjectBackupFile(path, f.options); assert.equal(preview.project.id, f.project.id);
    await target.restoreProjectBackupFile(path, { mode: 'import' }, f.options);
    for (const version of [docx, pdf, second]) assert.deepEqual(target.getMaterialVersion(f.project.id, materialRef(version)), version);
    assert.deepEqual(Buffer.from(target.getMaterialBytes(f.project.id, materialRef(docx))), rawDocx);
    assert.deepEqual(Buffer.from(target.getMaterialBytes(f.project.id, materialRef(pdf))), rawPdf);
    const page = target.readMaterialText(f.project.id, materialRef(docx), 1, 1);
    assert.equal(page.text, '𠮷'); assert.equal(page.start, 1); assert.equal(page.end, 2);
    assert.equal(page.document.artifactHash, docx.extraction.artifactHash); assert.equal(page.document.segments[0].kind, 'extracted-paragraph');
    assert.deepEqual(target.readMaterialText(f.project.id, materialRef(pdf), 0).document.segments, [{ kind: 'pdf-page', index: 1, start: 0, end: 7, issues: [] }]);
    await target.inspectProjectBackupFile(path, f.options);
  }
  assert.deepEqual(stageFiles(f), []);
});

test('rehashing a forged document text, page segmentation or omission count cannot turn stored derivations into provenance', async t => {
  const f = fixture(t); await saveDocument(f, textPdf([{ text: 'Doctor holds red letter.' }, { text: 'Courier holds blue letter.' }]), 'pdf', { selected: true });
  const original = JSON.parse(f.store.exportProjectBackup(f.project.id)), target = f.open('unchanged.sqlite');
  const good = await archiveFile(f, original, 'valid'); await target.restoreProjectBackupFile(good, { mode: 'import' }, f.options);
  const before = target.getRestoration(f.project.id);
  const changes = [
    archive => {
      const blob = archive.rows.material_blobs.find(row => row.kind === 'text');
      blob.payload = blob.payload.replace('Doctor', 'Sailor'); blob.hash = materialHash(blob.payload); blob.bytes = Buffer.byteLength(blob.payload);
      rewriteArtifact(archive, value => { value.textHash = blob.hash; value.textBytes = blob.bytes; });
    },
    archive => rewriteArtifact(archive, value => { value.segments = [{ kind: 'pdf-page', index: 1, start: 0, end: value.codePoints, issues: [] }]; }),
    archive => rewriteArtifact(archive, value => { value.issues[0].count++; }),
    archive => { archive.rows.material_extractions = []; },
  ];
  for (let index = 0; index < changes.length; index++) {
    const altered = structuredClone(original); changes[index](altered);
    const path = await archiveFile(f, altered, `forged-${index}`, index % 2 === 0);
    await assert.rejects(target.inspectProjectBackupFile(path, f.options), invalid);
    await assert.rejects(target.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: before.fingerprint }, f.options), invalid);
    assert.deepEqual(target.getRestoration(f.project.id), before);
    assert.deepEqual(stageFiles(f), []);
  }
});

test('a deterministic unreadable original is replayed; an arbitrary failed label cannot hide readable text', async t => {
  const f = fixture(t), scanned = await saveDocument(f, textPdf([{ image: true }]), 'pdf');
  assert.equal(scanned.extraction.status, 'failed'); assert.equal(scanned.extraction.error, 'empty-text');
  const original = JSON.parse(f.store.exportProjectBackup(f.project.id)), path = await archiveFile(f, original, 'scanned');
  const target = f.open('scan-target.sqlite'); await target.restoreProjectBackupFile(path, { mode: 'import' }, f.options);
  assert.deepEqual(target.getMaterialVersion(f.project.id, materialRef(scanned)), scanned);
  const altered = structuredClone(original); rewriteArtifact(altered, value => { value.reason = 'encrypted-document'; });
  await assert.rejects(target.inspectProjectBackupFile(await archiveFile(f, altered, 'false-encrypted'), f.options), invalid);
  const g = fixture(t); await saveDocument(g, textPdf(), 'pdf'); const hidden = JSON.parse(g.store.exportProjectBackup(g.project.id));
  rewriteArtifact(hidden, value => { value.status = 'unreadable'; value.reason = 'invalid-document'; for (const key of ['textHash', 'textBytes', 'codePoints', 'segments']) delete value[key]; });
  hidden.rows.material_blobs = hidden.rows.material_blobs.filter(row => row.kind !== 'text');
  await assert.rejects(g.store.inspectProjectBackupFile(await archiveFile(g, hidden, 'false-failed'), g.options), invalid);
});

test('raw-only runtime history remains unselected and supplies no artifact or claim that its original is unreadable', async t => {
  const f = fixture(t); await saveDocument(f, textPdf(), 'pdf');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  archive.rows.material_extractions = []; archive.rows.material_blobs = archive.rows.material_blobs.filter(row => row.kind === 'raw');
  const version = rewriteVersion(archive.rows.material_versions[0], value => { value.extraction = { recipe: value.extraction.recipe, status: 'unprocessed', error: 'DOCUMENT_TIMEOUT' }; value.selected = false; delete value.acceptedTextOnly; });
  assert.throws(() => f.store.inspectProjectBackup(seal(archive)), code('BACKUP_FILE_REQUIRED'));
  const target = f.open('raw-only.sqlite'); await target.restoreProjectBackupFile(await archiveFile(f, archive, 'raw-only'), { mode: 'import' }, f.options);
  assert.deepEqual(target.getMaterialVersion(f.project.id, materialRef(version)), version);
  assert.deepEqual(target.getSelectedMaterials(f.project.id), []);
  assert.throws(() => target.readMaterialText(f.project.id, materialRef(version), 0), code('MATERIAL_EXTRACTION_FAILED'));
  const selected = structuredClone(archive); rewriteVersion(selected.rows.material_versions[0], value => { value.selected = true; });
  await assert.rejects(target.inspectProjectBackupFile(await archiveFile(f, selected, 'false-selected'), f.options), invalid);
});

test('dropping the extraction table or lowering a retained document to archive 14 fails, while genuine text-only archive 14 hashes stay unchanged', async t => {
  const f = fixture(t); await saveDocument(f, await makeDocx(), 'docx');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)); archive.schema = 14; omitImageTables(archive); delete archive.rows.received_model_submissions; delete archive.rows.material_extractions; delete archive.rows.material_image_views; delete archive.rows.material_images; delete archive.rows.material_image_deliveries;
  assert.throws(() => f.store.inspectProjectBackup(seal(archive)), invalid);
  await assert.rejects(f.store.inspectProjectBackupFile(await archiveFile(f, archive, 'downgraded'), f.options), invalid);
  const g = fixture(t), version = g.store.saveMaterial(g.project.id, { filename: '想法.md', title: '旧格式材料', sourceNote: '', format: 'md', encoding: 'utf-8', purpose: 'idea', selected: true, hidden: false, rawBase64: Buffer.from('\ufeff甲𠮷\r\n乙').toString('base64') });
  const old = JSON.parse(g.store.exportProjectBackup(g.project.id)); old.schema = 14; omitImageTables(old); delete old.rows.received_model_submissions; delete old.rows.material_extractions; delete old.rows.material_image_views; delete old.rows.material_images; delete old.rows.material_image_deliveries;
  const historical = seal(old), target = g.open('archive14.sqlite'); target.restoreProjectBackup(historical, { mode: 'import' });
  assert.deepEqual(target.getMaterialVersion(g.project.id, materialRef(version)), version);
  assert.equal(JSON.parse(target.exportProjectBackup(g.project.id)).rows.material_versions[0].payload, old.rows.material_versions[0].payload);
});

test('document validation deadline and cancellation leave the live project, recovery points and temporary stage unchanged', async t => {
  const f = fixture(t); await saveDocument(f, textPdf(), 'pdf');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), path = await archiveFile(f, archive, 'deadline');
  const before = f.store.getRestoration(f.project.id), points = f.store.listRestorePoints(f.project.id);
  await assert.rejects(f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: before.fingerprint }, { ...f.options, documentValidationTimeoutMs: 1 }), code('BACKUP_DOCUMENT_TIMEOUT'));
  assert.deepEqual(f.store.getRestoration(f.project.id), before); assert.deepEqual(f.store.listRestorePoints(f.project.id), points); assert.deepEqual(stageFiles(f), []);
  const controller = new AbortController(), pending = f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: before.fingerprint }, { ...f.options, signal: controller.signal });
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(pending, code('BACKUP_CANCELLED'));
  assert.deepEqual(f.store.getRestoration(f.project.id), before); assert.deepEqual(stageFiles(f), []);
  for (const timeout of [0, 300_001, 2.5]) await assert.rejects(f.store.inspectProjectBackupFile(path, { ...f.options, documentValidationTimeoutMs: timeout }), invalid);
  await f.store.inspectProjectBackupFile(path, f.options);
});

test('document-backed intake restores exact v3 coverage, actual Unicode reads and seals while revoking the prior owner', async t => {
  const f = fixture(t), material = await saveDocument(f, await makeDocx(), 'docx', { selected: true });
  const job = f.store.createJob(f.project.id, 1), lease = f.store.claimJob(f.project.id, job.id);
  const before = f.store.getJobCreation(f.project.id, job.id).state;
  assert.equal(before.input.version, 'creation-input-v3');
  const state = f.store.beginMaterialIntake(lease, expected(before)).state, context = f.store.getMaterialIntakeContext(lease);
  const reads = context.creation.workItem.spans.map((span, i) => f.store.readCreationMaterial(lease, context.materialScope.id, `document-read-${i}`, { kind: 'text', source: span.source, offset: span.start, limit: span.end - span.start }));
  assert.equal(reads[0].result.document.artifactHash, material.extraction.artifactHash);
  f.store.submitMaterialIntake(lease, expected(state), context.materialScope.id, { workItemId: context.creation.workItem.id, disposition: 'use', summary: '按实际文档文字整理。', reason: '用户明确选择只依据文字部分。', facts: [{ key: 'read', text: '甲𠮷乙。', authority: 'requirement' }], conflicts: [],
    sourceUses: reads.map(read => ({ readId: read.id, source: read.result.source, textHash: read.result.textHash, start: read.result.start + 1, end: read.result.start + 2, quote: '𠮷', path: '/facts/0/text' })) });
  const creation = f.store.getProjectCreation(f.project.id), manifest = f.store.getMaterialReadManifest(f.project.id, context.materialScope.id);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), path = await archiveFile(f, archive, 'intake');
  const request = f.store.beginModelRequest(lease, { connectionId: 'fixture-only', modelId: 'fixture/model', protocol: 'openai-completions',
    billing: { source: 'openrouter', mode: 'api', displayName: '独立成本夹具', revision: 1, activity: { operation: 'design', creationStage: 'direction' } } });
  f.store.finishModelRequest(lease, request.id, { status: 'succeeded', errorCode: null, usage: { status: 'known', inputTokens: 10, outputTokens: 4, cachedInputTokens: 0, reasoningTokens: 0 } });
  f.store.recordModelBillingObservation(lease, request.id, { source: 'response-usage', generationId: 'gen-document-fixture', cost: { currency: 'USD', amount: '0.0000001' } });
  const bill = f.store.getBillingRequest(request.id);
  assert.equal(manifest.scope.sealed, true); f.store.pauseJob(f.project.id, job.id);
  await f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint }, f.options);
  assert.deepEqual(f.store.getProjectCreation(f.project.id), creation); assert.deepEqual(f.store.getMaterialReadManifest(f.project.id, context.materialScope.id), manifest);
  assert.deepEqual(f.store.getBillingRequest(request.id), bill);
  assert.throws(() => f.store.readCreationMaterial(lease, context.materialScope.id, 'old-owner', { kind: 'list' }));
  const altered = structuredClone(archive); altered.schema = 14; omitImageTables(altered); delete altered.rows.received_model_submissions; delete altered.rows.material_extractions; delete altered.rows.material_image_views; delete altered.rows.material_images; delete altered.rows.material_image_deliveries;
  await assert.rejects(f.store.inspectProjectBackupFile(await archiveFile(f, altered, 'intake-downgrade'), f.options), invalid);
  const stripped = structuredClone(archive); stripped.schema = 13; omitImageTables(stripped); delete stripped.rows.received_model_submissions;
  for (const table of ['material_blobs', 'material_versions', 'material_read_scopes', 'material_reads', 'material_extractions', 'material_image_views', 'material_images', 'material_image_deliveries']) delete stripped.rows[table];
  await assert.rejects(f.store.inspectProjectBackupFile(await archiveFile(f, stripped, 'intake-stripped'), f.options), invalid);
  const falsePage = structuredClone(archive), row = falsePage.rows.material_reads[0], result = JSON.parse(row.result);
  result.document.segments[0].index = 2; row.result = JSON.stringify(result); row.result_hash = materialDigest(result);
  const receipt = { id: row.id, scopeId: row.scope_id, toolCallId: row.call_id, query: JSON.parse(row.query), result,
    resultHash: row.result_hash, units: row.result_units, createdAt: row.created_at };
  for (let n = 0; n < 5; n++) receipt.units = [...JSON.stringify(receipt)].length;
  row.result_units = receipt.units;
  await assert.rejects(f.store.inspectProjectBackupFile(await archiveFile(f, falsePage, 'intake-false-page'), f.options), invalid);
});
