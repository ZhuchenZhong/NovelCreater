import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import { omitImageTables } from './helpers/backup-schema.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { materialDigest, materialHash } from '../dist/materials/parser.js';
import { materialRef, materialVersionHash } from '../dist/materials/domain.js';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';

const materialTables = ['material_blobs', 'material_versions', 'material_read_scopes', 'material_reads', 'material_extractions', 'material_image_views', 'material_images', 'material_image_deliveries'];
const invalid = error => error.code === 'INVALID_BACKUP';
const seal = archive => { const { hash: _hash, ...body } = archive; return JSON.stringify({ ...body, hash: materialDigest(body) }); };
const sourceText = '𠮷说：两个沈澄不是同一个人。\n医生只看见红信，邮差只看见蓝信。\n';
const sourceBytes = Buffer.from(`\ufeff${sourceText.replaceAll('\n', '\r\n')}`, 'utf8');
const materialInput = (raw = sourceBytes, extra = {}) => ({ filename: '人物设定.txt', title: '两位同名者', sourceNote: '手写机制夹具，不代表模型整理质量。',
  format: 'txt', encoding: 'utf-8', purpose: 'requirement', selected: true, hidden: false, rawBase64: raw.toString('base64'), ...extra });
function fixture(t) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true }); const directory = mkdtempSync(join(root, 'material-backup-')), stores = [];
  const open = name => { const store = new NovelStore(join(directory, name), { now: () => 20000 }); stores.push(store); return store; };
  t.after(() => { for (const store of stores) store.close(); const child = relative(root, directory); assert.ok(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  const store = open('source.sqlite'), project = store.createProject({ title: '材料可携带备份', brief: '从原创材料整理两位同名者的不同认知。', genres: ['关系', '悬疑'] });
  return { directory, options: { scratchDirectory: directory }, open, store, project };
}
async function archiveFile(f, archive, name) {
  const spool = join(f.directory, `${name}.jsonl`), path = join(f.directory, `${name}.gz`);
  const { schema, backupId, createdAt, projectId, archived } = archive;
  const writer = createBackupSpool(spool, { type: 'header', format: 'novelcreater-project-v2', schema, backupId, createdAt, projectId, archived, tables: Object.keys(archive.rows) });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) writer.write(table, row);
  writer.finish(); await encodeBackupFile(spool, path); return path;
}
function rewriteVersion(archive, row, change) {
  const value = JSON.parse(row.payload); change(value);
  const { hash: _hash, ...body } = value; value.hash = materialVersionHash(body);
  Object.assign(row, { hash: value.hash, previous_hash: value.previous?.hash ?? null, raw_hash: value.rawHash,
    text_hash: value.extraction.status === 'ready' ? value.extraction.textHash : null, payload: JSON.stringify(value) });
  return value;
}
const expected = state => ({ revision: state.revision, hash: state.hash });
function admit(f, raw = sourceBytes) {
  const source = f.store.saveMaterial(f.project.id, materialInput(raw));
  const job = f.store.createJob(f.project.id, 1), lease = f.store.claimJob(f.project.id, job.id);
  const before = f.store.getJobCreation(f.project.id, job.id).state;
  const state = f.store.beginMaterialIntake(lease, expected(before)).state;
  const context = f.store.getMaterialIntakeContext(lease);
  assert.equal(state.input.version, 'creation-input-v2');
  return { source, job, lease, state, context };
}
function readAndSubmit(f, active) {
  const { context, lease, state } = active;
  const reads = context.creation.workItem.spans.map((span, index) => f.store.readCreationMaterial(lease, context.materialScope.id, `whole-${index}`,
    { kind: 'text', source: span.source, offset: span.start, limit: span.end - span.start }));
  const submission = { workItemId: context.creation.workItem.id, disposition: 'use', summary: '两位同名者保留独立身份和各自认知。', reason: '这些是用户设定。',
    facts: [{ key: 'separate', text: '医生与邮差虽同名，仍是两人。', authority: 'requirement' }], conflicts: [],
    sourceUses: reads.map(read => ({ readId: read.id, source: read.result.source, textHash: read.result.textHash,
      start: read.result.start, end: read.result.start + 1, quote: [...read.result.text][0], path: '/facts/0/text' })) };
  f.store.submitMaterialIntake(lease, expected(state), context.materialScope.id, submission);
  return { reads, submission };
}
function approve(f, active) {
  readAndSubmit(f, active);
  for (let stage = 0; stage < 4; stage++) {
    const before = f.store.getJobCreation(f.project.id, active.job.id).state;
    const state = f.store.beginCreationAttempt(active.lease, expected(before)).state;
    const context = f.store.getCreationContext(f.project.id, active.job.id), submission = creationSubmission(context);
    const path = { direction: '/content/selectionReason', foundation: '/content/characters/0/name', architecture: '/content/book/throughline', review: '/content/summary' }[submission.stage];
    submission.sourceUses = context.creation.intake.map(guide => ({ intake: guide.ref, path, rationale: '按确切已整理材料设计，未把计划视作发生事实。' }));
    f.store.submitCreation(active.lease, expected(state), submission);
  }
}
function updateReadUnits(row) {
  const read = { id: row.id, scopeId: row.scope_id, toolCallId: row.call_id, query: JSON.parse(row.query), result: JSON.parse(row.result),
    resultHash: row.result_hash, units: row.result_units, createdAt: row.created_at };
  for (;;) { const units = [...JSON.stringify(read)].length; if (units === read.units) break; read.units = units; }
  row.result_units = read.units;
}

test('JSON and gzip carry exact raw bytes, normalized Unicode text, independent same-name identities and every version', async t => {
  const f = fixture(t), first = f.store.saveMaterial(f.project.id, materialInput());
  const second = f.store.saveMaterial(f.project.id, materialInput(Buffer.from('另一位沈澄住在桥南。'), { title: '同名的另一份材料', purpose: 'idea' }));
  const updated = f.store.saveMaterial(f.project.id, { ...materialInput(undefined, { title: '停用但保留出处', selected: false, hidden: true }), materialId: first.materialId, expected: materialRef(first) });
  const failed = f.store.saveMaterial(f.project.id, materialInput(Buffer.from([0xff, 0xfe, 0x00]), { filename: '损坏输入.txt', selected: false }));
  assert.notEqual(first.materialId, second.materialId); assert.equal(updated.version, 2); assert.equal(failed.extraction.status, 'failed');
  assert.equal(f.store.readMaterialText(f.project.id, materialRef(first), 0).text, sourceText);
  const archive = f.store.exportProjectBackup(f.project.id); assert.equal(JSON.parse(archive).schema, PROJECT_BACKUP_SCHEMA_VERSION);
  const path = join(f.directory, 'roundtrip.gz'); await f.store.exportProjectBackupFile(f.project.id, path, f.options);
  for (const format of ['json', 'gzip']) {
    const target = f.open(`${format}.sqlite`);
    if (format === 'json') target.restoreProjectBackup(archive, { mode: 'import' }); else await target.restoreProjectBackupFile(path, { mode: 'import' }, f.options);
    for (const version of [first, second, updated, failed]) assert.deepEqual(target.getMaterialVersion(f.project.id, materialRef(version)), version);
    assert.deepEqual(Buffer.from(target.getMaterialBytes(f.project.id, materialRef(first))), sourceBytes);
    assert.equal(target.readMaterialText(f.project.id, materialRef(first), 0, 1).text, '𠮷');
    assert.equal(target.listMaterials(f.project.id, { includeHidden: true }).total, 3);
    assert.deepEqual(target.getSelectedMaterials(f.project.id), [second]);
    target.inspectProjectBackup(target.exportProjectBackup(f.project.id));
  }
});

test('rehashed raw, extraction, predecessor, or missing referenced blobs cannot replace a project', async t => {
  const f = fixture(t), first = f.store.saveMaterial(f.project.id, materialInput());
  f.store.saveMaterial(f.project.id, { ...materialInput(), materialId: first.materialId, expected: materialRef(first), title: '同一来源第二版' });
  const original = JSON.parse(f.store.exportProjectBackup(f.project.id)), target = f.open('unchanged.sqlite');
  target.restoreProjectBackup(JSON.stringify(original), { mode: 'import' }); const before = target.getRestoration(f.project.id);
  const changes = [
    archive => { archive.rows.material_blobs.find(row => row.kind === 'raw').payload = Buffer.from('篡改原件').toString('base64'); },
    archive => {
      const blob = archive.rows.material_blobs.find(row => row.kind === 'text');
      blob.payload = sourceText.replaceAll('\n', '\r\n'); blob.bytes = Buffer.byteLength(blob.payload); blob.hash = materialHash(blob.payload);
      for (const row of archive.rows.material_versions) rewriteVersion(archive, row, v => { v.extraction.textHash = blob.hash; v.extraction.textBytes = blob.bytes; v.extraction.codePoints = [...blob.payload].length; });
      const [a, b] = archive.rows.material_versions; rewriteVersion(archive, b, v => { v.previous.hash = a.hash; });
    },
    archive => { rewriteVersion(archive, archive.rows.material_versions.find(row => row.version === 2), v => { v.previous.hash = '0'.repeat(64); }); },
    archive => { archive.rows.material_versions = archive.rows.material_versions.filter(row => row.version !== 1); },
    archive => { archive.rows.material_blobs = []; },
  ];
  for (const change of changes) {
    const mutated = structuredClone(original); change(mutated); const text = seal(mutated);
    assert.throws(() => target.inspectProjectBackup(text), invalid);
    assert.throws(() => target.restoreProjectBackup(text, { mode: 'replace', expectedProjectFingerprint: before.fingerprint }), invalid);
    assert.deepEqual(target.getRestoration(f.project.id), before);
  }
  const changed = structuredClone(original); changes[1](changed); const path = await archiveFile(f, changed, 'bad-normalization');
  await assert.rejects(target.inspectProjectBackupFile(path, f.options), invalid);
});

test('genuine archive 13 retains the original v1 opening input and history hashes through JSON and gzip import', async t => {
  const f = fixture(t), job = f.store.createJob(f.project.id, 1), before = f.store.getJobCreation(f.project.id, job.id);
  assert.equal(before.state.input.version, 'creation-input-v1');
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id)), rawInput = archive.rows.creation_projects[0].input;
  archive.schema = 13; omitImageTables(archive); delete archive.rows.received_model_submissions; for (const table of materialTables) { assert.equal(archive.rows[table].length, 0); delete archive.rows[table]; }
  const historical = seal(archive), path = await archiveFile(f, archive, 'v13');
  for (const format of ['json', 'gzip']) {
    const target = f.open(`old-${format}.sqlite`);
    if (format === 'json') target.restoreProjectBackup(historical, { mode: 'import' }); else await target.restoreProjectBackupFile(path, { mode: 'import' }, f.options);
    assert.deepEqual(target.getJobCreation(f.project.id, job.id), before);
    const current = JSON.parse(target.exportProjectBackup(f.project.id)); assert.equal(current.schema, PROJECT_BACKUP_SCHEMA_VERSION);
    assert.equal(current.rows.creation_projects[0].input, rawInput); assert.equal(current.rows.creation_projects[0].hash, archive.rows.creation_projects[0].hash);
    for (const table of materialTables) assert.deepEqual(current.rows[table], []);
  }
  const corrupt = JSON.parse(historical); corrupt.rows.projects[0].brief = '未经原归档摘要验证的修改';
  assert.throws(() => f.store.inspectProjectBackup(JSON.stringify(corrupt)), invalid);
  assert.equal(hashText(rawInput), hashText(archive.rows.creation_projects[0].input));
});

test('material-backed opening restores exact input, actual read windows, sealed intake and approved source uses', async t => {
  const f = fixture(t), active = admit(f); approve(f, active);
  const before = f.store.getJobCreation(f.project.id, active.job.id), originalReads = f.store.getMaterialReadManifest(f.project.id, active.context.materialScope.id);
  assert.equal(before.state.status, 'ready'); assert.equal(originalReads.scope.sealed, true);
  const archive = f.store.exportProjectBackup(f.project.id); assert.ok(!archive.includes(active.lease.token));
  const path = join(f.directory, 'with-design.gz'); await f.store.exportProjectBackupFile(f.project.id, path, f.options);
  for (const format of ['json', 'gzip']) {
    const target = f.open(`design-${format}.sqlite`);
    if (format === 'json') target.restoreProjectBackup(archive, { mode: 'import' }); else await target.restoreProjectBackupFile(path, { mode: 'import' }, f.options);
    assert.deepEqual(target.getJobCreation(f.project.id, active.job.id), before);
    assert.deepEqual(target.getMaterialReadManifest(f.project.id, active.context.materialScope.id), originalReads);
    assert.deepEqual(target.getRunCreativeDesign(f.project.id, active.job.id), f.store.getRunCreativeDesign(f.project.id, active.job.id));
    assert.deepEqual(target.getMaterialIntake(f.project.id, active.job.id).results, f.store.getMaterialIntake(f.project.id, active.job.id).results);
    target.inspectProjectBackup(target.exportProjectBackup(f.project.id));
  }
});

test('rehashed read output, future admission, seal, and material-table downgrade cannot launder source authority', async t => {
  const f = fixture(t), active = admit(f); approve(f, active);
  const original = JSON.parse(f.store.exportProjectBackup(f.project.id)), target = f.open('proof-target.sqlite');
  target.restoreProjectBackup(JSON.stringify(original), { mode: 'import' }); const before = target.getRestoration(f.project.id);
  const changes = [
    archive => {
      const row = archive.rows.material_reads[0], result = JSON.parse(row.result);
      result.text = '被改写' + result.text.slice(3); row.result = JSON.stringify(result); row.result_hash = materialDigest(result); updateReadUnits(row);
    },
    archive => {
      const row = archive.rows.material_read_scopes[0], scope = JSON.parse(row.payload);
      scope.binding.creationRevision = archive.rows.creation_projects[0].revision + 1;
      row.payload = JSON.stringify(scope); row.binding_key = materialDigest(scope.binding);
    },
    archive => { const row = archive.rows.material_read_scopes[0]; row.sealed = 0; row.seal_revision = null; row.seal_hash = null; },
    archive => { const row = archive.rows.material_read_scopes[0]; row.seal_hash = archive.rows.creation_projects[0].hash; row.seal_revision = archive.rows.creation_projects[0].revision; },
    archive => { archive.rows.material_reads = []; },
    archive => { for (const table of materialTables) archive.rows[table] = []; },
    archive => { archive.schema = 13; omitImageTables(archive); delete archive.rows.received_model_submissions; for (const table of materialTables) delete archive.rows[table]; },
  ];
  for (const change of changes) {
    const archive = structuredClone(original); change(archive); const text = seal(archive);
    assert.throws(() => target.inspectProjectBackup(text), invalid);
    assert.throws(() => target.restoreProjectBackup(text, { mode: 'replace', expectedProjectFingerprint: before.fingerprint }), invalid);
    assert.deepEqual(target.getRestoration(f.project.id), before);
  }
  const archive = structuredClone(original); changes[0](archive); const path = await archiveFile(f, archive, 'false-read');
  await assert.rejects(target.inspectProjectBackupFile(path, f.options), invalid);
});

test('restored pending intake preserves history while revoking the old read and settlement capability', t => {
  const f = fixture(t), active = admit(f), span = active.context.creation.workItem.spans[0];
  const read = f.store.readCreationMaterial(active.lease, active.context.materialScope.id, 'before-restart', { kind: 'text', source: span.source, offset: span.start, limit: span.end - span.start });
  const before = f.store.getProjectCreation(f.project.id), archive = f.store.exportProjectBackup(f.project.id);
  f.store.pauseJob(f.project.id, active.job.id);
  f.store.restoreProjectBackup(archive, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  assert.deepEqual(f.store.getProjectCreation(f.project.id), before);
  assert.deepEqual(f.store.getMaterialReadManifest(f.project.id, active.context.materialScope.id).reads, [read]);
  assert.throws(() => f.store.readCreationMaterial(active.lease, active.context.materialScope.id, 'stale-owner', { kind: 'list' }));
  const restored = f.store.getJob(f.project.id, active.job.id);
  f.store.configureRestoredJob(f.project.id, active.job.id, { expectedFence: restored.fence, connectionId: 'synthetic-no-model', mcpBindings: [] });
  f.store.resumeJob(f.project.id, active.job.id); const lease = f.store.claimJob(f.project.id, active.job.id);
  assert.throws(() => f.store.readCreationMaterial(lease, active.context.materialScope.id, 'new-owner-old-scope', { kind: 'list' }), error => error.code === 'MATERIAL_SCOPE_OWNER');
  const state = f.store.beginMaterialIntake(lease, expected(before)).state, context = f.store.getMaterialIntakeContext(lease);
  assert.notEqual(context.materialScope.id, active.context.materialScope.id); assert.equal(state.intake.attempts[0].count, 2);
  readAndSubmit(f, { ...active, lease, state, context });
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('receipt units remain self-consistent when complete serialized reads cross a decimal digit boundary', t => {
  const f = fixture(t), active = admit(f, Buffer.from('𠮷'.repeat(1600)));
  const scopeId = active.context.materialScope.id, source = materialRef(active.source);
  const first = f.store.readCreationMaterial(active.lease, scopeId, 'unit-000', { kind: 'text', source, offset: 0, limit: 1 });
  const approximate = 1000 - first.units;
  const reads = [first];
  for (let offset = -12; offset <= 12; offset++) reads.push(f.store.readCreationMaterial(active.lease, scopeId, `unit-${String(offset + 13).padStart(3, '0')}`,
    { kind: 'text', source, offset: 0, limit: Math.max(1, approximate + offset) }));
  assert.ok(reads.some(read => read.units < 1000) && reads.some(read => read.units >= 1000));
  for (const read of reads) assert.equal(read.units, [...JSON.stringify(read)].length);
  const archive = f.store.exportProjectBackup(f.project.id); f.store.inspectProjectBackup(archive);
  const target = f.open('units.sqlite'); target.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(target.getMaterialReadManifest(f.project.id, scopeId).reads, reads);
});

test('an unsealed read scope cannot claim an intake admission beyond the archived creation head', t => {
  const f = fixture(t), active = admit(f), archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const row = archive.rows.material_read_scopes[0], scope = JSON.parse(row.payload);
  assert.equal(row.sealed, 0); assert.equal(archive.rows.creation_versions.length, 1);
  scope.binding.creationRevision = active.state.revision + 1;
  row.payload = JSON.stringify(scope); row.binding_key = materialDigest(scope.binding);
  assert.throws(() => f.store.inspectProjectBackup(seal(archive)), invalid);
});

test('restoring old material organization does not erase later request costs from the independent ledger', t => {
  const f = fixture(t), active = admit(f), archive = f.store.exportProjectBackup(f.project.id);
  const request = f.store.beginModelRequest(active.lease, { connectionId: 'fixture-only', modelId: 'fixture/model', protocol: 'openai-completions',
    billing: { source: 'openrouter', mode: 'api', displayName: '手工成本夹具', revision: 1, activity: { operation: 'design', creationStage: 'direction' } } });
  f.store.finishModelRequest(active.lease, request.id, { status: 'succeeded', errorCode: null, usage: { status: 'known', inputTokens: 10, outputTokens: 4, cachedInputTokens: 0, reasoningTokens: 0 } });
  f.store.recordModelBillingObservation(active.lease, request.id, { source: 'response-usage', generationId: 'gen-fixture', cost: { currency: 'USD', amount: '0.0000001' } });
  const bill = f.store.getBillingRequest(request.id);
  f.store.pauseJob(f.project.id, active.job.id);
  f.store.restoreProjectBackup(archive, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  assert.deepEqual(f.store.getProjectCreation(f.project.id), active.state);
  assert.deepEqual(f.store.getBillingRequest(request.id), bill);
  assert.equal(f.store.listBillingRequests().summary.actualUSD, '0.0000001');
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});
