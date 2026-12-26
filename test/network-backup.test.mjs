import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import { omitImageTables } from './helpers/backup-schema.mjs';
import { decodeBackupBlockFile } from '../dist/backup/block-codec.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { networkRecordHash } from '../dist/network/domain.js';
import { createBackupSpool, encodeBackupFile, decodeBackupFile } from '../dist/backup/file-codec.js';

const root = resolve('.test-runs');
const frame = { worldId: 'harbor', axisId: 'handoffs', coordinateSystem: '正文交接锚点，不推断日历。' };
const span = c => ({ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text });
const target = r => ({ id: r.id, version: r.version, hash: r.hash });
const stable = value => Array.isArray(value) ? `[${value.map(stable).join(',')}]` : value && typeof value === 'object'
  ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}` : JSON.stringify(value);
const seal = archive => { const { hash: _hash, ...data } = archive; return JSON.stringify({ ...data, hash: hashText(stable(data)) }); };
const invalid = error => error.code === 'INVALID_BACKUP';
function fixture(t) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'network-backup-')), stores = [];
  const f = { dir, options: { scratchDirectory: dir } };
  f.open = name => { const store = new NovelStore(join(dir, name), { now: () => 10000 }); stores.push(store); return store; };
  f.store = f.open('source.sqlite');
  t.after(() => { for (const store of stores) store.close(); const inside = relative(root, dir);
    assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  return f;
}
function setup(store, count = 2) {
  const p = store.createProject({ title: '渡口交接网络', genres: ['悬疑'], brief: '确定性接受与存储夹具，不调用模型，不评价文学。' });
  const job = store.createJob(p.id, count, { planningMode: 'legacy' }), lease = store.claimJob(p.id, job.id);
  return { store, p, job, lease };
}
function draft(f, text) {
  const run = f.store.getRunSnapshot(f.p.id, f.job.id);
  const context = run.job.planningMode === 'required' ? f.store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } }) : undefined;
  return f.store.saveCandidate(f.lease, { text, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash, ...(context ? { contextId: context.id } : {}) });
}
function accept(f, c, delta) {
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.p.id, candidateId: c.id, kind, status: 'pass', textHash: c.textHash,
    baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, issues: [], summary: '研究 Agent 手工构造的机制报告，未由人类审读。', ...(kind === 'state' ? { proposedDelta: delta } : {}) });
  return f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: c.id });
}
const entity = (name, entityType = 'person') => ({ kind: 'entity', entityType, name, aliases: [], description: '原文交接参与者或物品。', identity: 'established' });
function declaration(c) {
  const evidence = [span(c)];
  return { version: 2, operations: [{ op: 'assert', key: 'handoff', activate: false, evidence,
    content: { entry: { id: 'handoff-event', subject: '铜钥匙', layer: 'fact', value: c.text, evidence }, nature: 'event',
      time: { kind: 'point', frame, at: 1, expression: '首次交接锚点', evidence } } }] };
}
function firstDelta(c) {
  const evidence = [span(c)], ref = key => ({ kind: 'new', key }), support = { kind: 'operation-result', index: 0 };
  return { version: 3, state: declaration(c), network: { operations: [
    { op: 'create', key: 'amy', content: entity('阿弥'), evidence },
    { op: 'create', key: 'key', content: entity('铜钥匙', 'item'), evidence },
    { op: 'create', key: 'handoff-event', content: entity('渡口交接', 'event'), evidence },
    { op: 'create', key: 'thread', content: { kind: 'storyline', storylineType: 'mystery', name: '钥匙去向', summary: '跟踪交接。', participants: [ref('amy')] }, evidence },
    { op: 'create', key: 'relation', content: { kind: 'relation', from: ref('amy'), to: ref('key'), predicate: '交接', support }, evidence },
    { op: 'create', key: 'progress', content: { kind: 'progress', storyline: ref('thread'), events: [ref('handoff-event')], activity: 'seed', summary: '交接首次出现。', support }, evidence },
  ] } };
}
function history(f, count = 2) {
  const h = setup(f.store, count), first = draft(h, '阿弥在渡口把铜钥匙交给船夫，去向成为疑问。');
  accept(h, first, firstDelta(first));
  const original = f.store.getStoryNetwork(h.p.id, 1), amy = original.records.find(r => r.content.kind === 'entity' && r.content.name === '阿弥');
  const second = draft(h, '船夫确认交接人的完整称呼是阿弥·渡口。');
  accept(h, second, { version: 3, state: { upsert: [], remove: [] }, network: { operations: [
    { op: 'amend', target: target(amy), content: entity('阿弥·渡口'), reason: '当前正文补充完整称呼。', evidence: [span(second)] },
  ] } });
  if (count === 3) { const third = draft(h, '夜色笼罩渡口。'); accept(h, third, { upsert: [], remove: [] }); }
  return { ...h, first, second, original, amy };
}
async function file(f, archive, name) {
  const spool = join(f.dir, `${name}.jsonl`), path = join(f.dir, `${name}.gz`);
  const { schema, backupId, createdAt, projectId, archived } = archive;
  const writer = createBackupSpool(spool, { type: 'header', format: 'novelcreater-project-v2', schema, backupId, createdAt, projectId, archived, tables: Object.keys(archive.rows) });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) writer.write(table, row);
  writer.finish(); await encodeBackupFile(spool, path); return path;
}
const authority = archive => Object.fromEntries(['candidates', 'reports', 'snapshots', 'chapter_versions', 'temporal_interpretations', 'temporal_bindings', 'network_changes'].map(name => [name, archive.rows[name]]));

test('schema 20 JSON and gzip retain network deltas, exact history and temporal support without full graph snapshots', async t => {
  const f = fixture(t), h = history(f), before = JSON.parse(f.store.exportProjectBackup(h.p.id));
  assert.equal(before.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(before.rows.network_changes.length, 7);
  assert.equal(f.store.getCanon(h.p.id).entries.length, 0, 'Graph-only support is not copied into every active canon snapshot');
  const gzip = join(f.dir, 'current.gz'); await f.store.exportProjectBackupFile(h.p.id, gzip, f.options);
  let header; await decodeBackupBlockFile(gzip, { onHeader: value => { header = value; } }); assert.equal(header.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  for (const format of ['json', 'gzip']) {
    const restored = f.open(`${format}.sqlite`);
    if (format === 'json') restored.restoreProjectBackup(JSON.stringify(before), { mode: 'import' });
    else await restored.restoreProjectBackupFile(gzip, { mode: 'import' }, f.options);
    assert.deepEqual(authority(JSON.parse(restored.exportProjectBackup(h.p.id))), authority(before));
    assert.deepEqual(restored.getStoryNetwork(h.p.id, 1), h.original);
    assert.deepEqual(restored.getStoryNetwork(h.p.id), f.store.getStoryNetwork(h.p.id));
  }
});

test('rehashed network row changes cannot override winning reports and failed replacements remain atomic', async t => {
  const f = fixture(t), h = history(f), archive = JSON.parse(f.store.exportProjectBackup(h.p.id)), before = f.store.getRestoration(h.p.id).fingerprint;
  const mutations = [
    a => { a.rows.network_changes.pop(); },
    a => { a.rows.network_changes.at(-1).object_version++; },
    a => { const row = a.rows.network_changes.at(-1), record = JSON.parse(row.payload); record.content.name = '篡改显示名'; const { hash: _hash, ...body } = record; record.hash = networkRecordHash(body); row.payload = JSON.stringify(record); },
    a => { const row = a.rows.network_changes.find(row => JSON.parse(row.payload).content.kind === 'relation'), record = JSON.parse(row.payload); record.content.to = h.amy.id; const { hash: _hash, ...body } = record; record.hash = networkRecordHash(body); row.payload = JSON.stringify(record); },
    a => { a.rows.network_changes.at(-1).canon_revision = 1; },
  ];
  for (const [i, change] of mutations.entries()) {
    const bad = structuredClone(archive); change(bad);
    assert.throws(() => f.store.restoreProjectBackup(seal(bad), { mode: 'replace', expectedProjectFingerprint: before }), invalid);
    const path = await file(f, bad, `bad-${i}`);
    await assert.rejects(f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: before }, f.options), invalid);
    assert.equal(f.store.getRestoration(h.p.id).fingerprint, before); assert.equal(f.store.listRestorePoints(h.p.id).length, 0);
  }
});

test('old schema 10 archives retain original temporal/report bytes and acquire only an empty network table', async t => {
  const f = fixture(t), h = setup(f.store, 1), c = draft(h, '阿弥在渡口交接铜钥匙。'); accept(h, c, declaration(c));
  const current = JSON.parse(f.store.exportProjectBackup(h.p.id)), old = structuredClone(current); old.schema = 10; omitImageTables(old); delete old.rows.received_model_submissions; delete old.rows.network_changes; for (const table of ['creation_projects', 'creation_versions', 'creation_jobs', 'billing_requests', 'billing_observations', 'material_blobs', 'material_versions', 'material_read_scopes', 'material_reads', 'material_extractions', 'material_image_views', 'material_images', 'material_image_deliveries']) delete old.rows[table];
  const gzip = await file(f, old, 'schema10');
  for (const format of ['json', 'gzip']) {
    const restored = f.open(`legacy-${format}.sqlite`);
    if (format === 'json') restored.restoreProjectBackup(seal(old), { mode: 'import' }); else await restored.restoreProjectBackupFile(gzip, { mode: 'import' }, f.options);
    const result = JSON.parse(restored.exportProjectBackup(h.p.id)); assert.equal(result.schema, PROJECT_BACKUP_SCHEMA_VERSION);
    assert.deepEqual(authority(result), authority(current)); assert.deepEqual(restored.getStoryNetwork(h.p.id), { records: [] });
  }
  const bad = JSON.parse(seal(old)); bad.rows.candidates[0].payload += ' ';
  assert.throws(() => f.store.inspectProjectBackup(JSON.stringify(bad)), invalid);
});

test('schema downgrade or missing table cannot hide a version 3 acceptance even with valid outer hashes', async t => {
  const f = fixture(t), h = history(f), archive = JSON.parse(f.store.exportProjectBackup(h.p.id));
  for (const schema of [10, 11]) {
    const old = structuredClone(archive); old.schema = schema; omitImageTables(old); delete old.rows.received_model_submissions; delete old.rows.network_changes; for (const table of ['creation_projects', 'creation_versions', 'creation_jobs', 'billing_requests', 'billing_observations', 'material_blobs', 'material_versions', 'material_read_scopes', 'material_reads', 'material_extractions', 'material_image_views', 'material_images', 'material_image_deliveries']) delete old.rows[table];
    assert.throws(() => f.store.inspectProjectBackup(seal(old)), invalid);
    const path = await file(f, old, `stripped-${schema}`); await assert.rejects(f.store.inspectProjectBackupFile(path, f.options), invalid);
  }
});

test('private suffix graph versions survive backup without becoming the official graph', async t => {
  const f = fixture(t), h = history(f, 3), before = f.store.getStoryNetwork(h.p.id), original = f.store.getAcceptedChapter(h.p.id, 2);
  h.job = f.store.createRevisionJob(h.p.id, { chapter: 2, expectedCandidateId: original.candidateId, instruction: '只测试私有分支的称呼修订。' });
  h.lease = f.store.claimJob(h.p.id, h.job.id);
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '书', intent: '机制' }, { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '卷', intent: '机制' }];
  for (const chapter of [2, 3]) nodes.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, targetCharacters: 100, title: '章', intent: '机制' },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '场景', intent: '机制', storyTime: chapter, timeFrame: frame, actors: [], viewpoint: null, intendedChange: '说明称呼', requiredMemoryIds: [] });
  f.store.savePlan(h.lease, { nodes, links: [], expectedRevision: null, baseCanonRevision: 1 });
  const plan = f.store.getRunPlan(h.p.id, h.job.id), revisedNodes = structuredClone(plan.nodes);
  revisedNodes.find(node => node.id === 'scene-2').intent = '按修订要求校正交接人称呼';
  f.store.saveRevisionChapterPlan(h.lease, { nodes: revisedNodes, links: plan.links, expectedRevision: plan.revision, baseCanonRevision: 1 });
  const c = draft(h, '更正：交接人称作阿弥·私稿。');
  const accepted = accept(h, c, { version: 3, state: { upsert: [], remove: [] }, network: { operations: [
    { op: 'amend', target: target(h.amy), content: entity('阿弥·私稿'), reason: '本分支修订解释。', evidence: [span(c)] },
  ] } });
  const branchRevision = accepted.chapter.canonRevision, branch = f.store.getStoryNetwork(h.p.id, branchRevision);
  assert.deepEqual(f.store.getStoryNetwork(h.p.id), before);
  assert.equal(branch.records.find(r => r.id === h.amy.id).version, before.records.find(r => r.id === h.amy.id).version);
  assert.notEqual(branch.records.find(r => r.id === h.amy.id).hash, before.records.find(r => r.id === h.amy.id).hash);
  const archive = f.store.exportProjectBackup(h.p.id), restored = f.open('private.sqlite'); restored.restoreProjectBackup(archive, { mode: 'import' });
  assert.deepEqual(restored.getStoryNetwork(h.p.id), before); assert.deepEqual(restored.getStoryNetwork(h.p.id, branchRevision), branch);
  const forged = JSON.parse(archive), row = forged.rows.network_changes.find(r => r.canon_revision === branchRevision), record = JSON.parse(row.payload);
  record.previous = target(before.records.find(r => r.id === h.amy.id)); record.version = record.previous.version + 1;
  const { hash: _hash, ...body } = record; record.hash = networkRecordHash(body); row.payload = JSON.stringify(record); row.object_version = record.version;
  assert.throws(() => restored.inspectProjectBackup(seal(forged)), invalid);
});
