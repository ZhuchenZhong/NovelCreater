import { omitImageTables, omitEmptyBookReaderTables } from './helpers/backup-schema.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { creationContext, loadCreationState } from '../dist/creation/persistence.js';
import { creationSubmission } from './helpers/creation-fixtures.mjs';
import { saveFixturePlan } from './helpers/actor-preparation.mjs';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { createBackupBlockWriter } from '../dist/backup/block-codec.js';
const root = resolve('.test-runs'), invalid = error => error.code === 'INVALID_BACKUP';
const stable = v => Array.isArray(v) ? `[${v.map(stable).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${stable(v[k])}`).join(',')}}` : JSON.stringify(v);
const seal = archive => { const { hash: _, ...body } = archive; return JSON.stringify({ ...body, hash: hashText(stable(body)) }); };
const expected = s => ({ revision: s.revision, hash: s.hash });
function fixture(t, { legacy = false, ready = true, materials = [], completion = false } = {}) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'creation-backup-')), stores = [];
  const f = { dir, options: { scratchDirectory: dir } };
  f.open = name => { const store = new NovelStore(join(dir, name), { now: () => 20000 }); stores.push(store); return store; };
  f.store = f.open('source.sqlite'); f.project = f.store.createProject({ title: '归档中的开书设计', genres: ['关系'], brief: 'BRIEF_SECRET_架构草案不能成为人物已知事实。' });
  for (const text of materials) saveSource(f, text);
  if (completion) {
    f.completion = f.store.createBookCompletion(f.project.id, { requestId: 'opening-restart-backup', connectionId: 'offline',
      budget: { maxRequests: 19, unknownUsagePolicy: 'stop' }, maxRepairRounds: 3, maxNoProgressRounds: 2,
      goal: { kind: 'write-to-book', initialChapters: 1, maxWritingBatches: 4, maxBatchChapters: 2 } });
    f.job = f.store.getJob(f.project.id, f.completion.step.childId);
  } else f.job = f.store.createJob(f.project.id, 1, legacy ? { inceptionMode: 'legacy' } : {});
  f.lease = f.store.claimJob(f.project.id, f.job.id);
  if (!legacy && ready !== null) {
    for (let i = 0; i < (ready ? 4 : 1); i++) {
      const state = f.store.getJobCreation(f.project.id, f.job.id).state;
      const admitted = f.store.beginCreationAttempt(f.lease, expected(state)).state;
      if (!ready) break;
      f.store.submitCreation(f.lease, expected(admitted), creationSubmission(creationContext(admitted, f.project)));
    }
  }
  t.after(() => { for (const store of stores) store.close(); const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  return f;
}
function compile(f, saveContext = true) {
  const plan = saveFixturePlan(f.store, f.lease, { baseCanonRevision: 0, expectedRevision: null, links: [], nodes: [
    { id: 'b', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '学会倾听' },
    { id: 'v', kind: 'volume', parentId: 'b', order: 0, title: '船前', intent: '停留' },
    { id: 'c', kind: 'chapter', parentId: 'v', order: 0, title: '门口', intent: '等到一句话', chapter: 1, targetCharacters: 1000 },
    { id: 's', kind: 'scene', parentId: 'c', order: 0, title: '钥匙', intent: '放下钥匙', storyTime: 0, actors: [], viewpoint: null, intendedChange: '停止催促', requiredMemoryIds: [] },
  ] });
  if (!saveContext) return { plan };
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } });
  assert.equal(context.ready, true); return { plan, context };
}
async function file(f, archive, name) {
  const spool = join(f.dir, `${name}.jsonl`), path = join(f.dir, `${name}.gz`);
  const writer = createBackupSpool(spool, { type: 'header', format: 'novelcreater-project-v2', schema: archive.schema, backupId: archive.backupId,
    createdAt: archive.createdAt, projectId: archive.projectId, archived: archive.archived, tables: Object.keys(archive.rows) });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) writer.write(table, row);
  writer.finish(); await encodeBackupFile(spool, path); return path;
}

test('JSON and gzip backups replay approved opening design and exact writer-only context', async t => {
  const f = fixture(t), { plan, context } = compile(f), archive = f.store.exportProjectBackup(f.project.id);
  assert.equal(JSON.parse(archive).schema, 57); f.store.inspectProjectBackup(archive);
  const target = f.open('json.sqlite'); target.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(target.getRunCreativeDesign(f.project.id, f.job.id), f.store.getRunCreativeDesign(f.project.id, f.job.id));
  assert.deepEqual(target.getPlan(f.project.id, plan.revision), plan); assert.deepEqual(target.getNarrativeContext(f.project.id, context.id), context);
  const path = join(f.dir, 'roundtrip.gz'); await f.store.exportProjectBackupFile(f.project.id, path, f.options);
  const streamed = f.open('stream.sqlite'); await streamed.inspectProjectBackupFile(path, f.options); await streamed.restoreProjectBackupFile(path, { mode: 'import' }, f.options);
  assert.deepEqual(streamed.getJobCreation(f.project.id, f.job.id), target.getJobCreation(f.project.id, f.job.id));
  assert.doesNotMatch(streamed.getNarrativeContext(f.project.id, context.id).text, /AUTHOR_SECRET_|FUTURE_ENDING_|BRIEF_SECRET_/);
});

function startApprovedOpening(f) {
  f.store.cancelJob(f.project.id, f.job.id); f.job = f.store.createJob(f.project.id, 1); f.lease = f.store.claimJob(f.project.id, f.job.id);
  for (let i = 0; i < 4; i++) {
    let state = f.store.getJobCreation(f.project.id, f.job.id).state;
    state = f.store.beginCreationAttempt(f.lease, expected(state)).state;
    f.store.submitCreation(f.lease, expected(state), creationSubmission(creationContext(state, f.project)));
  }
}
function replacement(plan) {
  const nodes = structuredClone(plan.nodes); nodes.find(n => n.kind === 'book').intent = '根据新批准设计重新安排关系变化';
  return { nodes, links: structuredClone(plan.links), baseCanonRevision: 0, expectedRevision: plan.revision };
}
test('a ready opening design survives job replacement while its legacy plan remains unused', t => {
  const f = fixture(t, { legacy: true }), { plan: old } = compile(f, false); startApprovedOpening(f);
  const approved = f.store.getRunCreativeDesign(f.project.id, f.job.id);
  f.store.cancelJob(f.project.id, f.job.id);
  f.job = f.store.createJob(f.project.id, 1); f.lease = f.store.claimJob(f.project.id, f.job.id);
  assert.deepEqual(f.store.getRunCreativeDesign(f.project.id, f.job.id), approved);
  assert.deepEqual(f.store.getActivePlan(f.project.id), old);
  const next = saveFixturePlan(f.store, f.lease, replacement(old));
  assert.deepEqual(next.creationRef, approved.ref);
  const archive = f.store.exportProjectBackup(f.project.id), target = f.open('restarted-opening.sqlite');
  target.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(target.getRunCreativeDesign(f.project.id, f.job.id), approved);
});

test('an unused legacy opening plan can be replaced once, then its new formal chapter and original plan round-trip', t => {
  const f = fixture(t, { legacy: true }), { plan: old } = compile(f, false); startApprovedOpening(f);
  const next = saveFixturePlan(f.store, f.lease, replacement(old));
  assert.ok(next.creationRef); assert.equal(f.store.getPlan(f.project.id, old.revision).creationRef, undefined);
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } });
  const candidate = f.store.saveCandidate(f.lease, { text: '她把钥匙留在门边。', baseCanonRevision: 0, policyHash: f.project.policyHash, contextId: context.id });
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: candidate.id, kind, status: 'pass', issues: [], summary: '确定性存储验证。',
    textHash: candidate.textHash, baseCanonRevision: 0, policyHash: candidate.policyHash, ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: candidate.id });
  const archive = f.store.exportProjectBackup(f.project.id); f.store.inspectProjectBackup(archive);
  const target = f.open('initialized.sqlite'); target.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(target.getPlan(f.project.id, old.revision), old); assert.deepEqual(target.getActivePlan(f.project.id), next);
  assert.deepEqual(target.getNarrativeContext(f.project.id, context.id), context); assert.equal(target.listAccepted(f.project.id).length, 1);
});

test('the opening replacement exception refuses a legacy plan already read by a frozen context', t => {
  const f = fixture(t, { legacy: true }), { plan: old, context } = compile(f);
  f.store.cancelJob(f.project.id, f.job.id); f.job = f.store.createJob(f.project.id, 1); f.lease = f.store.claimJob(f.project.id, f.job.id);
  assert.deepEqual(f.store.getJobCreation(f.project.id, f.job.id), { mode: 'legacy' });
  assert.throws(() => saveFixturePlan(f.store, f.lease, replacement(old)), e => e.code === 'CANON_PLAN_NOT_PROVIDED');
  assert.deepEqual(f.store.getActivePlan(f.project.id), old); assert.deepEqual(f.store.getNarrativeContext(f.project.id, context.id), context);
  const archive = f.store.exportProjectBackup(f.project.id); f.store.inspectProjectBackup(archive);
  const target = f.open('used-legacy.sqlite'); target.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(target.getActivePlan(f.project.id), old); assert.deepEqual(target.getNarrativeContext(f.project.id, context.id), context);
});

test('an incomplete admitted stage survives restore but its old settlement capability is invalid', t => {
  const f = fixture(t, { ready: false }), state = f.store.getJobCreation(f.project.id, f.job.id).state;
  const serialized = f.store.exportProjectBackup(f.project.id); assert.ok(!serialized.includes(f.lease.token));
  const target = f.open('pending.sqlite'); target.restoreProjectBackup(serialized, { mode: 'import' });
  assert.deepEqual(target.getProjectCreation(f.project.id), state);
  const job = target.getJob(f.project.id, f.job.id);
  target.configureRestoredJob(f.project.id, job.id, { expectedFence: job.fence, connectionId: 'fixture-only-no-call', mcpBindings: [] });
  target.resumeJob(f.project.id, job.id); const lease = target.claimJob(f.project.id, job.id);
  assert.throws(() => target.submitCreation(lease, expected(state), creationSubmission(creationContext(state, f.project))), e => e.code === 'CREATION_ATTEMPT_REQUIRED');
  const next = target.beginCreationAttempt(lease, expected(state)).state; assert.equal(next.attempts[0].count, 2);
  target.submitCreation(lease, expected(next), creationSubmission(creationContext(next, f.project)));
  assert.equal(target.getProjectCreation(f.project.id).stage, 'foundation');
});

test('rehashed design transitions, pointers, references and whole-table downgrade cannot restore or mutate a target', async t => {
  const f = fixture(t), { context } = compile(f), original = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const target = f.open('target.sqlite'); target.restoreProjectBackup(JSON.stringify(original), { mode: 'import' });
  const before = target.getRestoration(f.project.id);
  const changes = [
    a => { const row = a.rows.creation_versions.find(row => JSON.parse(row.payload).submission?.stage === 'direction'); const p = JSON.parse(row.payload); p.submission.content.selectedKey = 'investigation'; row.payload = JSON.stringify(p); },
    a => { a.rows.creation_projects[0].hash = '0'.repeat(64); },
    a => { a.rows.creation_jobs[0].design_revision = 2; },
    a => { const row = a.rows.narrative_contexts.find(r => r.id === context.id), p = JSON.parse(row.payload); delete p.manifest.creationRef; row.payload = JSON.stringify(p); },
    a => { a.schema = 11; omitImageTables(a); delete a.rows.received_model_submissions; for (const key of ['creation_projects', 'creation_versions', 'creation_jobs', 'billing_requests', 'billing_observations', 'material_blobs', 'material_versions', 'material_read_scopes', 'material_reads', 'material_extractions', 'material_image_views', 'material_images', 'material_image_deliveries']) delete a.rows[key]; },
  ];
  for (const change of changes) {
    const archive = structuredClone(original); change(archive);
    assert.throws(() => target.inspectProjectBackup(seal(archive)), invalid);
    assert.throws(() => target.restoreProjectBackup(seal(archive), { mode: 'replace', expectedProjectFingerprint: before.fingerprint }), invalid);
    assert.deepEqual(target.getRestoration(f.project.id), before);
  }
  const archive = structuredClone(original); changes[0](archive);
  const path = await file(f, archive, 'tampered'); await assert.rejects(target.inspectProjectBackupFile(path, f.options), invalid);
  assert.deepEqual(target.getRestoration(f.project.id), before);
});

test('archive cannot launder full author design into writer instructions even after rehashing context text', t => {
  const f = fixture(t), { context } = compile(f), archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const row = archive.rows.narrative_contexts.find(r => r.id === context.id), value = JSON.parse(row.payload), text = JSON.parse(value.text);
  text.writerGuidance.materials = f.store.getRunCreativeDesign(f.project.id, f.job.id).materials;
  value.text = JSON.stringify(text); value.manifest.textHash = hashText(value.text); value.manifest.budget.usedUnits = [...value.text].length; row.payload = JSON.stringify(value);
  assert.throws(() => f.store.inspectProjectBackup(seal(archive)), invalid);
});

test('genuine schema 11 JSON and gzip archives acquire explicit legacy bindings only after original digest validation', async t => {
  const f = fixture(t, { legacy: true }), archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  archive.schema = 11; omitImageTables(archive); delete archive.rows.received_model_submissions; for (const key of ['creation_projects', 'creation_versions', 'creation_jobs', 'billing_requests', 'billing_observations', 'material_blobs', 'material_versions', 'material_read_scopes', 'material_reads', 'material_extractions', 'material_image_views', 'material_images', 'material_image_deliveries']) delete archive.rows[key];
  const legacy = seal(archive), target = f.open('legacy-json.sqlite'); target.restoreProjectBackup(legacy, { mode: 'import' });
  assert.deepEqual(target.getJobCreation(f.project.id, f.job.id), { mode: 'legacy' });
  target.inspectProjectBackup(target.exportProjectBackup(f.project.id));
  const path = await file(f, archive, 'legacy'), streamed = f.open('legacy-stream.sqlite');
  await streamed.restoreProjectBackupFile(path, { mode: 'import' }, f.options); assert.deepEqual(streamed.getJobCreation(f.project.id, f.job.id), { mode: 'legacy' });
  const bad = JSON.parse(legacy); bad.rows.projects[0].brief = '被修改的输入'; assert.throws(() => target.inspectProjectBackup(JSON.stringify(bad)), invalid);
});

test('schema 12 local databases migrate existing jobs as legacy without inventing opening materials', t => {
  const f = fixture(t, { legacy: true });
  // A separate old database is made from a legacy archive; remove the newer
  // creation and billing tables to reproduce the previous schema.
  const path = join(f.dir, 'old.sqlite'), old = new NovelStore(path); old.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' }); old.close();
  const db = new DatabaseSync(path); db.exec('PRAGMA foreign_keys=OFF; DROP TABLE billing_observations; DROP TABLE billing_requests; DROP TABLE creation_jobs; DROP TABLE creation_versions; DROP TABLE creation_projects; PRAGMA user_version=12;'); db.close();
  const migrated = f.open('old.sqlite'); assert.deepEqual(migrated.getJobCreation(f.project.id, f.job.id), { mode: 'legacy' }); assert.equal(migrated.getProjectCreation(f.project.id), null);
  migrated.inspectProjectBackup(migrated.exportProjectBackup(f.project.id));
});

function saveSource(f, text) {
  return f.store.saveMaterial(f.project.id, { filename: '设定.txt', title: '重新设计的来源', sourceNote: '本地机制夹具',
    format: 'txt', encoding: 'utf-8', purpose: 'requirement', selected: true, hidden: false, rawBase64: Buffer.from(text).toString('base64') });
}
const sourceRef = value => ({ materialId: value.materialId, version: value.version, hash: value.hash });
const creationState = f => f.store.getJobCreation(f.project.id, f.job.id).state;
function organizeRound(f) {
  f.store.beginMaterialIntake(f.lease, expected(creationState(f)));
  const context = f.store.getMaterialIntakeContext(f.lease);
  const sourceUses = context.creation.workItem.spans.map((span, index) => {
    const read = f.store.readCreationMaterial(f.lease, context.materialScope.id, `whole-${index}`,
      { kind: 'text', source: span.source, offset: span.start, limit: span.end - span.start });
    return { readId: read.id, source: span.source, textHash: span.textHash, start: span.start, end: span.start + 1,
      quote: [...read.result.text][0], path: '/summary' };
  });
  f.store.submitMaterialIntake(f.lease, expected(creationState(f)), context.materialScope.id, {
    workItemId: context.creation.workItem.id, disposition: 'use', summary: '保留本轮来源。', reason: '用于本轮重新设计。', facts: [], conflicts: [], sourceUses });
  return context.materialScope.id;
}
function exhaustRound(f, retainOutput = false) {
  const admitted = f.store.beginCreationAttempt(f.lease, expected(creationState(f))).state;
  let receipt;
  if (retainOutput) {
    const request = f.store.beginModelRequest(f.lease, { connectionId: 'offline', modelId: 'fixture', protocol: 'openai-completions' },
      { output: { operation: 'design', contextHash: hashText('local malformed design response'), chapter: 1, canonRevision: 0,
        policyHash: f.project.policyHash, creationRevision: admitted.revision, creationHash: admitted.hash } });
    receipt = f.store.recordReceivedModelSubmission(f.lease, request.id,
      [{ toolCallId: 'invalid-design', toolName: 'submit_design', payload: { wrongField: '保留已收到但未采用的旧结果。' } }]);
    f.store.finishModelRequest(f.lease, request.id, { status: 'succeeded', usage: { status: 'known', inputTokens: 11, outputTokens: 7, cachedInputTokens: null, reasoningTokens: null }, errorCode: null });
    f.store.closeModelRequestOutput(f.lease, request.id); f.store.closeModelRequestAccounting(f.lease, request.id);
  }
  for (let index = 0; index < 3; index++) f.store.beginCreationAttempt(f.lease, expected(creationState(f)));
  assert.equal(creationState(f).status, 'blocked');
  f.store.blockJob(f.lease, 'creation-attempt-limit'); return receipt;
}
function restartRound(f, sources) {
  const view = f.store.getCreationRestart(f.project.id, f.job.id); assert.equal(view.allowed, true);
  const result = f.store.restartCreation(f.project.id, f.job.id, { requestId: randomUUID(), expected: view.expected,
    project: { title: '新一轮的开书设计', genres: ['关系', '悬疑'], brief: `本轮说明 ${view.round + 1}：保留历史，重新组织叙事。` }, sources });
  assert.equal(result.replayed, false); assert.equal(result.job.status, 'paused');
  f.project = f.store.getProject(f.project.id); f.store.resumeJob(f.project.id, f.job.id); f.lease = f.store.claimJob(f.project.id, f.job.id);
  return creationState(f);
}
function approveRound(f) {
  for (let index = 0; index < 4; index++) {
    const admitted = f.store.beginCreationAttempt(f.lease, expected(creationState(f))).state;
    const context = f.store.getCreationContext(f.project.id, f.job.id), submission = creationSubmission(context);
    if (context.creation.intake) {
      const path = { direction: '/content/selectionReason', foundation: '/content/characters/0/role', architecture: '/content/book/throughline', review: '/content/summary' }[submission.stage];
      submission.sourceUses = context.creation.intake.map(guide => ({ intake: guide.ref, path, rationale: '只采用本轮核对的材料。' }));
    }
    f.store.submitCreation(f.lease, expected(admitted), submission);
  }
}
function blocks(f, archive, name) {
  const path = join(f.dir, `${name}.ncbk`), writer = createBackupBlockWriter(path, { type: 'header', format: 'novelcreater-project-v3',
    schema: archive.schema, backupId: archive.backupId, createdAt: archive.createdAt, projectId: archive.projectId, archived: archive.archived, tables: Object.keys(archive.rows) });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) writer.write(table, row);
  writer.finish(); return path;
}

test('redesign round archive 48 preserves old inputs, intake, received output and budget through JSON v2 v3', async t => {
  const f = fixture(t, { ready: null, materials: ['旧材料：人物保留记忆。'] }), originalInput = creationState(f).input;
  const oldScope = organizeRound(f), oldReceipt = exhaustRound(f, true), oldState = creationState(f);
  const before = JSON.parse(f.store.exportProjectBackup(f.project.id)), budget = f.store.getModelBudget(f.project.id, f.job.id), usage = f.store.getModelUsage(f.project.id, f.job.id);
  f.store.cancelJob(f.project.id, f.job.id);
  const historicalJob = f.store.createJob(f.project.id, 1); f.store.cancelJob(f.project.id, historicalJob.id);
  const source = saveSource(f, '新材料：两个人各自核对来信。'); restartRound(f, [sourceRef(source)]);
  assert.equal(f.store.getMaterialIntake(f.project.id, f.job.id).results.length, 0);
  assert.equal(f.store.getMaterialIntake(f.project.id, historicalJob.id).results.length, 1);
  assert.deepEqual(f.store.getProjectMaterialIntake(f.project.id), []);
  const newScope = organizeRound(f); approveRound(f);
  const state = creationState(f), serialized = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(serialized);
  assert.equal(archive.schema, 57); assert.equal(state.round.number, 2); assert.equal(state.status, 'ready');
  assert.deepEqual(JSON.parse(archive.rows.creation_projects[0].input), originalInput);
  assert.deepEqual(archive.rows.creation_versions.slice(0, before.rows.creation_versions.length), before.rows.creation_versions);
  assert.equal(archive.rows.material_read_scopes.length, 2);
  for (const table of ['billing_requests', 'billing_observations', 'received_model_submissions', 'model_requests']) assert.deepEqual(archive.rows[table], before.rows[table], table);
  const db = new DatabaseSync(join(f.dir, 'source.sqlite'), { readOnly: true });
  try { assert.deepEqual(loadCreationState(db, f.project, oldState.revision), oldState); } finally { db.close(); }
  const files = { v2: await file(f, archive, 'redesign-v2'), v3: blocks(f, archive, 'redesign-v3') };
  for (const format of ['json', 'v2', 'v3']) {
    const target = f.open(`redesign-${format}.sqlite`);
    if (format === 'json') { target.inspectProjectBackup(serialized); target.restoreProjectBackup(serialized, { mode: 'import' }); }
    else { await target.inspectProjectBackupFile(files[format], f.options); await target.restoreProjectBackupFile(files[format], { mode: 'import' }, f.options); }
    assert.deepEqual(target.getProjectCreation(f.project.id), state);
    assert.deepEqual(target.getModelBudget(f.project.id, f.job.id), budget); assert.deepEqual(target.getModelUsage(f.project.id, f.job.id), usage);
    assert.deepEqual(target.getReceivedModelSubmission(f.project.id, oldReceipt.id), oldReceipt);
    for (const id of [oldScope, newScope]) assert.deepEqual(target.getMaterialReadManifest(f.project.id, id), f.store.getMaterialReadManifest(f.project.id, id));
    assert.deepEqual(target.getMaterialIntake(f.project.id, f.job.id).results, f.store.getMaterialIntake(f.project.id, f.job.id).results);
  }
  const target = f.open('redesign-invalid.sqlite'); target.restoreProjectBackup(serialized, { mode: 'import' });
  const unchanged = target.getRestoration(f.project.id);
  for (const change of [
    value => { value.schema = 46; },
    value => { value.rows.projects[0].brief = originalInput.project.brief; },
    value => { const row = value.rows.creation_versions.find(row => JSON.parse(row.payload).kind === 'restart'); const payload = JSON.parse(row.payload); payload.restart.expected.hash = '0'.repeat(64); row.payload = JSON.stringify(payload); },
    value => { const row = value.rows.creation_versions.find(row => JSON.parse(row.payload).kind === 'restart'); const payload = JSON.parse(row.payload); payload.restart.input.sources[0].source = originalInput.sources[0].source; row.payload = JSON.stringify(payload); },
    value => { const row = value.rows.material_read_scopes.find(row => row.id === oldScope); const payload = JSON.parse(row.payload); payload.sources = [sourceRef(source)]; row.payload = JSON.stringify(payload); },
  ]) {
    const bad = structuredClone(archive); change(bad);
    assert.throws(() => target.inspectProjectBackup(seal(bad)), invalid);
    assert.throws(() => target.restoreProjectBackup(seal(bad), { mode: 'replace', expectedProjectFingerprint: unchanged.fingerprint }), invalid);
    assert.deepEqual(target.getRestoration(f.project.id), unchanged);
  }
  const downcast = structuredClone(archive); downcast.schema = 46;
  for (const path of [await file(f, downcast, 'redesign-down-v2'), blocks(f, downcast, 'redesign-down-v3')]) {
    await assert.rejects(target.inspectProjectBackupFile(path, f.options), invalid);
    await assert.rejects(target.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: unchanged.fingerprint }, f.options), invalid);
    assert.deepEqual(target.getRestoration(f.project.id), unchanged);
  }
  // A second real, required opening job is a valid archive member, but cannot
  // retroactively own the explicit restart of the first job's exhausted round.
  f.store.cancelJob(f.project.id, f.job.id);
  const foreign = f.store.createJob(f.project.id, 1); f.store.cancelJob(f.project.id, foreign.id);
  const twoJobs = JSON.parse(f.store.exportProjectBackup(f.project.id)); f.store.inspectProjectBackup(JSON.stringify(twoJobs));
  for (const kind of ['restart', 'design-pair']) {
    const exchanged = structuredClone(twoJobs), versions = exchanged.rows.creation_versions;
    const index = versions.findIndex(row => { const value = JSON.parse(row.payload); return value.version === 'creation-transition-v3' && value.kind === (kind === 'restart' ? 'restart' : 'attempt'); });
    assert.ok(index >= 0);
    const rows = kind === 'restart' ? [versions[index]] : [versions[index], versions[index + 1]];
    if (kind === 'design-pair') assert.equal(JSON.parse(rows[1].payload).kind, 'submission');
    for (const row of rows) { const payload = JSON.parse(row.payload); row.job_id = foreign.id; payload.jobId = foreign.id; row.payload = JSON.stringify(payload); }
    assert.throws(() => target.inspectProjectBackup(seal(exchanged)), invalid, kind);
    assert.throws(() => target.restoreProjectBackup(seal(exchanged), { mode: 'replace', expectedProjectFingerprint: unchanged.fingerprint }), invalid, kind);
    assert.deepEqual(target.getRestoration(f.project.id), unchanged);
  }
});

test('redesign round archive gates material scopes by their own input when rounds add and remove materials', t => {
  const f = fixture(t, { ready: null }); exhaustRound(f);
  const legacy = JSON.parse(f.store.exportProjectBackup(f.project.id)); legacy.schema = 46;
  omitEmptyBookReaderTables(legacy);
  f.open('legacy-46.sqlite').restoreProjectBackup(seal(legacy), { mode: 'import' });
  const source = saveSource(f, '第二轮的唯一材料。'); restartRound(f, [sourceRef(source)]);
  const scope = organizeRound(f); exhaustRound(f); restartRound(f, []); approveRound(f);
  assert.equal(creationState(f).round.number, 3); assert.equal(creationState(f).input.version, 'creation-input-v1');
  const archive = f.store.exportProjectBackup(f.project.id), target = f.open('three-rounds.sqlite');
  target.inspectProjectBackup(archive); target.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(target.getProjectCreation(f.project.id), creationState(f));
  assert.deepEqual(target.getMaterialReadManifest(f.project.id, scope), f.store.getMaterialReadManifest(f.project.id, scope));
  assert.equal(target.getMaterialIntake(f.project.id, f.job.id).results.length, 0);
});

test('parent-owned opening restart archive 48 preserves its authorization and paid history through JSON v2 v3', async t => {
  const f = fixture(t, { ready: null, completion: true, materials: ['第一轮材料：保留寄信人的记忆。'] });
  const oldScope = organizeRound(f), receipt = exhaustRound(f, true), oldState = creationState(f);
  f.store.cancelBookCompletion(f.project.id, f.completion.id);
  const before = JSON.parse(f.store.exportProjectBackup(f.project.id)), cancelled = f.store.getBookCompletion(f.project.id, f.completion.id);
  const source = saveSource(f, '第二轮材料：两位收信人当面核对旧信。');
  const view = f.store.getBookCompletionCreationRestart(f.project.id, f.completion.id); assert.equal(view.restart.allowed, true);
  const request = { expected: view.expected, restart: { requestId: randomUUID(), expected: view.restart.expected,
    project: { title: '父任务重新设计', genres: ['关系'], brief: '两位收信人当面决定怎样处理旧信。' }, sources: [sourceRef(source)] } };
  const result = f.store.restartBookCompletionCreation(f.project.id, f.completion.id, request);
  assert.equal(result.task.status, 'paused'); assert.equal(result.task.fence, cancelled.fence + 1); assert.equal(result.job.id, f.job.id);
  const state = creationState(f), serialized = f.store.exportProjectBackup(f.project.id), archive = JSON.parse(serialized);
  assert.equal(archive.schema, 57); assert.equal(state.round.number, 2);
  for (const table of ['book_completion_steps', 'book_completion_anchors', 'model_budgets', 'billing_requests', 'billing_observations', 'model_requests', 'received_model_submissions'])
    assert.deepEqual(archive.rows[table], before.rows[table], table);
  assert.deepEqual(archive.rows.creation_versions.slice(0, before.rows.creation_versions.length), before.rows.creation_versions);
  const authorization = archive.rows.book_completion_events.at(-1); assert.equal(authorization.type, 'completion.creation-restarted');
  assert.deepEqual(JSON.parse(authorization.data), { version: 'book-completion-creation-restart-v1', expected: request.expected,
    requestId: request.restart.requestId, creation: { revision: state.revision, hash: state.hash }, fence: cancelled.fence + 1, generation: cancelled.generation });
  const files = { v2: await file(f, archive, 'parent-redesign-v2'), v3: blocks(f, archive, 'parent-redesign-v3') };
  for (const format of ['json', 'v2', 'v3']) {
    const target = f.open(`parent-redesign-${format}.sqlite`);
    if (format === 'json') target.restoreProjectBackup(serialized, { mode: 'import' });
    else await target.restoreProjectBackupFile(files[format], { mode: 'import' }, f.options);
    const task = target.getBookCompletion(f.project.id, f.completion.id);
    assert.equal(task.status, 'paused'); assert.equal(task.generation, 1); assert.equal(task.step.childId, f.job.id);
    assert.deepEqual(task.settings, cancelled.settings); assert.deepEqual(task.usage, cancelled.usage);
    assert.deepEqual(target.getProjectCreation(f.project.id), state); assert.deepEqual(target.getCreationRound(f.project.id, oldState.revision).state, oldState);
    assert.deepEqual(target.getMaterialReadManifest(f.project.id, oldScope), f.store.getMaterialReadManifest(f.project.id, oldScope));
    assert.deepEqual(target.getReceivedModelSubmission(f.project.id, receipt.id), receipt);
    const unchanged = target.getRestoration(f.project.id);
    assert.throws(() => target.restartBookCompletionCreation(f.project.id, task.id, request), error => error.code === 'BOOK_COMPLETION_RESTORED');
    assert.deepEqual(target.getRestoration(f.project.id), unchanged);
    target.inspectProjectBackup(target.exportProjectBackup(f.project.id));
  }
  const target = f.open('parent-redesign-invalid.sqlite'); target.restoreProjectBackup(serialized, { mode: 'import' });
  const unchanged = target.getRestoration(f.project.id);
  const mutateRecord = (value, change) => { const row = value.rows.book_completion_events.at(-1), data = JSON.parse(row.data); change(data); row.data = JSON.stringify(data); };
  const stripAuthorization = value => {
    value.rows.book_completion_events.pop();
    Object.assign(value.rows.book_completion_tasks[0], { status: cancelled.status, reason: cancelled.reason, fence: cancelled.fence });
  };
  for (const change of [
    value => { value.schema = 47; },
    stripAuthorization,
    value => { stripAuthorization(value); value.schema = 47; },
    value => mutateRecord(value, data => { data.creation.hash = '0'.repeat(64); }),
    value => mutateRecord(value, data => { data.requestId = randomUUID(); }),
    value => mutateRecord(value, data => { data.expected.stepHash = '0'.repeat(64); }),
    value => mutateRecord(value, data => { data.expected.generation++; data.generation++; }),
    value => {
      value.rows.creation_versions.pop(); value.rows.creation_projects[0].revision = oldState.revision; value.rows.creation_projects[0].hash = oldState.hash;
      Object.assign(value.rows.projects[0], { title: oldState.input.project.title, brief: oldState.input.project.brief, genres: JSON.stringify(oldState.input.project.genres) });
    },
  ]) {
    const bad = structuredClone(archive); change(bad);
    assert.throws(() => target.inspectProjectBackup(seal(bad)), invalid);
    assert.throws(() => target.restoreProjectBackup(seal(bad), { mode: 'replace', expectedProjectFingerprint: unchanged.fingerprint }), invalid);
    assert.deepEqual(target.getRestoration(f.project.id), unchanged);
  }
  const downgrade = structuredClone(archive); stripAuthorization(downgrade); downgrade.schema = 47;
  for (const path of [await file(f, downgrade, 'parent-redesign-down-v2'), blocks(f, downgrade, 'parent-redesign-down-v3')]) {
    await assert.rejects(target.inspectProjectBackupFile(path, f.options), invalid);
    await assert.rejects(target.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: unchanged.fingerprint }, f.options), invalid);
    assert.deepEqual(target.getRestoration(f.project.id), unchanged);
  }
});
