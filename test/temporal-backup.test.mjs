import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import { omitImageTables } from './helpers/backup-schema.mjs';
import { decodeBackupBlockFile } from '../dist/backup/block-codec.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { hashText } from '../dist/core/domain.js';
import { interpretationHash } from '../dist/temporal/domain.js';
import { TemporalPersistence } from '../dist/temporal/persistence.js';
import { createBackupSpool, encodeBackupFile, decodeBackupFile } from '../dist/backup/file-codec.js';

const root = resolve('.test-runs');
const frame = { worldId: 'harbor', axisId: 'handoffs', coordinateSystem: '正文交接锚点的顺序坐标，不推断公历时间。' };
const span = c => ({ revisionId: c.id, start: 0, end: [...c.text].length, quote: c.text });
const stable = value => Array.isArray(value) ? `[${value.map(stable).join(',')}]` : value && typeof value === 'object'
  ? `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${stable(value[k])}`).join(',')}}` : JSON.stringify(value);
const seal = archive => { const { hash, ...data } = archive; return JSON.stringify({ ...data, hash: hashText(stable(data)) }); };
function fixture(t) {
  mkdirSync(root, { recursive: true }); const dir = mkdtempSync(join(root, 'temporal-backup-')), stores = [], readers = [];
  const f = { dir, options: { scratchDirectory: dir } };
  f.open = name => { const store = new NovelStore(join(dir, name), { now: () => 10000 }); stores.push(store); return store; };
  f.state = (store, id, revision) => { const db = new DatabaseSync(store.databasePath, { readOnly: true }); readers.push(db); return new TemporalPersistence(db).load(id, revision); };
  f.store = f.open('source.sqlite');
  t.after(() => { for (const db of readers) db.close(); for (const store of stores) store.close();
    const inside = relative(root, dir); assert.ok(inside && !inside.startsWith('..') && !isAbsolute(inside)); rmSync(dir, { recursive: true, force: true }); });
  return f;
}
function setup(store, count = 2) {
  const p = store.createProject({ title: '钥匙的旧主人', genres: ['悬疑'], brief: '确定性领域夹具，不调用应用模型。' });
  const job = store.createJob(p.id, count, { planningMode: 'legacy' }), lease = store.claimJob(p.id, job.id);
  return { store, p, job, lease };
}
function draft(f, text) {
  const run = f.store.getRunSnapshot(f.p.id, f.job.id);
  return f.store.saveCandidate(f.lease, { text, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
}
function accept(f, c, delta) {
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.p.id, candidateId: c.id, kind, status: 'pass', textHash: c.textHash,
    baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, issues: [], summary: '研究 Agent 构造的确定性报告。', ...(kind === 'state' ? { proposedDelta: delta } : {}) });
  return f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: c.id });
}
function assertion(c, key, value, from, through) {
  const evidence = [span(c)]; return { op: 'assert', key, activate: true, evidence, content: {
    entry: { id: 'key-holder', layer: 'fact', subject: '铜钥匙', value, evidence }, nature: 'state',
    time: { kind: 'ongoing', frame, from, through, expression: c.text, evidence },
  } };
}
function history(f, count = 2) {
  const h = setup(f.store, count), first = draft(h, '阿弥在第三日交接时开始保管铜钥匙，一直保管到第四日查看。');
  accept(h, first, { version: 2, operations: [assertion(first, 'amy', '阿弥保管', 3, 4)] });
  const a = f.state(f.store, h.p.id, 1).assertions[0], second = draft(h, '阿弥一直保管到第五日交接时交给辛午；辛午一直保管到第六日查看。');
  accept(h, second, { version: 2, operations: [
    { op: 'end', target: { assertionId: a.assertionId, interpretationVersion: a.interpretationVersion, interpretationHash: a.interpretationHash }, until: 5, reason: '连续保管与明确交接', evidence: [span(second)] },
    assertion(second, 'xinwu', '辛午保管', 5, 6),
  ] });
  return { ...h, first, second };
}
async function file(f, archive, name) {
  const spool = join(f.dir, `${name}.jsonl`), path = join(f.dir, `${name}.gz`);
  const { schema, backupId, createdAt, projectId, archived } = archive;
  const writer = createBackupSpool(spool, { type: 'header', format: 'novelcreater-project-v2', schema, backupId, createdAt, projectId, archived, tables: Object.keys(archive.rows) });
  for (const [table, rows] of Object.entries(archive.rows)) for (const row of rows) writer.write(table, row);
  writer.finish(); await encodeBackupFile(spool, path); return path;
}
const authority = a => Object.fromEntries(['candidates', 'reports', 'snapshots', 'chapter_versions', 'temporal_interpretations', 'temporal_bindings'].map(t => [t, a.rows[t]]));

test('schema 20 JSON and gzip restore exact temporal authority and old-prefix interpretations', async t => {
  const f = fixture(t), h = history(f), before = JSON.parse(f.store.exportProjectBackup(h.p.id)), old = f.state(f.store, h.p.id, 1), current = f.state(f.store, h.p.id, 2);
  assert.equal(before.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(before.rows.temporal_interpretations.length, 3); assert.equal(before.rows.temporal_bindings.length, 2);
  const gzip = join(f.dir, 'current.gz'); await f.store.exportProjectBackupFile(h.p.id, gzip, f.options);
  let header; await decodeBackupBlockFile(gzip, { onHeader: value => { header = value; } }); assert.equal(header.schema, PROJECT_BACKUP_SCHEMA_VERSION);
  for (const format of ['json', 'gzip']) {
    const target = f.open(`${format}.sqlite`);
    if (format === 'json') target.restoreProjectBackup(JSON.stringify(before), { mode: 'import' });
    else await target.restoreProjectBackupFile(gzip, { mode: 'import' }, f.options);
    assert.deepEqual(authority(JSON.parse(target.exportProjectBackup(h.p.id))), authority(before));
    assert.deepEqual(f.state(target, h.p.id, 1), old); assert.deepEqual(f.state(target, h.p.id, 2), current);
    assert.equal(old.assertions[0].content.time.kind, 'ongoing'); assert.equal(current.assertions.find(x => x.assertionId === old.assertions[0].assertionId).content.time.kind, 'interval');
  }
});

test('rehashed temporal indexes cannot override accepted deltas, including failed replace atomicity', async t => {
  const f = fixture(t), h = history(f), archive = JSON.parse(f.store.exportProjectBackup(h.p.id)), before = f.store.getRestoration(h.p.id).fingerprint;
  const mutate = [
    a => { a.rows.temporal_interpretations.pop(); },
    a => { a.rows.temporal_bindings[1].assertion_id = null; },
    a => { const row = a.rows.temporal_interpretations.find(r => r.canon_revision === 2 && r.interpretation_version === 2), value = JSON.parse(row.payload); value.content.time.until = 4.5;
      const { interpretationHash: ignored, ...body } = value; value.interpretationHash = interpretationHash(body); row.payload = JSON.stringify(value); },
    a => { const row = a.rows.temporal_interpretations[0], value = JSON.parse(row.payload); value.evidence[0].quote = '伪'.repeat([...value.evidence[0].quote].length);
      const { interpretationHash: ignored, ...body } = value; value.interpretationHash = interpretationHash(body); row.payload = JSON.stringify(value); },
  ];
  for (const [i, change] of mutate.entries()) {
    const bad = structuredClone(archive); change(bad);
    assert.throws(() => f.store.restoreProjectBackup(seal(bad), { mode: 'replace', expectedProjectFingerprint: before }), error => error.code === 'INVALID_BACKUP');
    const path = await file(f, bad, `bad-${i}`);
    await assert.rejects(f.store.restoreProjectBackupFile(path, { mode: 'replace', expectedProjectFingerprint: before }, f.options), error => error.code === 'INVALID_BACKUP');
    assert.equal(f.store.getRestoration(h.p.id).fingerprint, before); assert.equal(f.store.listRestorePoints(h.p.id).length, 0);
  }
});

test('old schema 9 JSON and gzip retain exact legacy bytes and acquire empty temporal tables', async t => {
  const f = fixture(t), h = setup(f.store, 1), c = draft(h, '旧稿记录阿弥保管铜钥匙，没有时间解释。');
  accept(h, c, { upsert: [{ id: 'key-holder', layer: 'fact', subject: '铜钥匙', value: '阿弥保管', evidence: [span(c)] }], remove: [] });
  const current = JSON.parse(f.store.exportProjectBackup(h.p.id)), old = structuredClone(current); old.schema = 9; omitImageTables(old); delete old.rows.received_model_submissions;
  delete old.rows.temporal_interpretations; delete old.rows.temporal_bindings; delete old.rows.network_changes; for (const table of ['creation_projects', 'creation_versions', 'creation_jobs', 'billing_requests', 'billing_observations', 'material_blobs', 'material_versions', 'material_read_scopes', 'material_reads', 'material_extractions', 'material_image_views', 'material_images', 'material_image_deliveries']) delete old.rows[table];
  const gzip = await file(f, old, 'schema9');
  for (const format of ['json', 'gzip']) {
    const target = f.open(`old-${format}.sqlite`);
    if (format === 'json') target.restoreProjectBackup(seal(old), { mode: 'import' }); else await target.restoreProjectBackupFile(gzip, { mode: 'import' }, f.options);
    const restored = JSON.parse(target.exportProjectBackup(h.p.id)); assert.equal(restored.schema, PROJECT_BACKUP_SCHEMA_VERSION);
    assert.deepEqual(authority(restored), authority(current)); assert.deepEqual(f.state(target, h.p.id, 1), { assertions: [], bindings: [], axes: [] });
  }
  // The original schema-9 checksum must be checked before missing tables are padded.
  const altered = JSON.parse(seal(old)); altered.rows.candidates[0].payload += ' ';
  assert.throws(() => f.store.inspectProjectBackup(JSON.stringify(altered)), error => error.code === 'INVALID_BACKUP');
});

test('schema downgrade cannot discard temporal authority and current schema requires both temporal index tables', async t => {
  const f = fixture(t), h = history(f), archive = JSON.parse(f.store.exportProjectBackup(h.p.id));
  const old = structuredClone(archive); old.schema = 9; omitImageTables(old); delete old.rows.received_model_submissions; delete old.rows.temporal_interpretations; delete old.rows.temporal_bindings; delete old.rows.network_changes; for (const table of ['creation_projects', 'creation_versions', 'creation_jobs', 'billing_requests', 'billing_observations', 'material_blobs', 'material_versions', 'material_read_scopes', 'material_reads', 'material_extractions', 'material_image_views', 'material_images', 'material_image_deliveries']) delete old.rows[table];
  assert.throws(() => f.store.inspectProjectBackup(seal(old)), error => error.code === 'INVALID_BACKUP');
  const gzip = await file(f, old, 'false-schema9'); await assert.rejects(f.store.inspectProjectBackupFile(gzip, f.options), error => error.code === 'INVALID_BACKUP');
  const incomplete = structuredClone(archive); delete incomplete.rows.temporal_bindings;
  assert.throws(() => f.store.inspectProjectBackup(seal(incomplete)), error => error.code === 'INVALID_BACKUP');
  const incompleteFile = await file(f, incomplete, 'incomplete-schema10'); await assert.rejects(f.store.inspectProjectBackupFile(incompleteFile, f.options), error => error.code === 'INVALID_BACKUP');
});

test('legacy detach after temporal history replays null binding without ending historical validity', async t => {
  const f = fixture(t), h = history(f, 3), c = draft(h, '旧合同只移出活动清单，不解释保管何时结束。');
  accept(h, c, { upsert: [], remove: [{ id: 'key-holder', reason: '移出活动清单', evidence: [span(c)] }] });
  const archive = JSON.parse(f.store.exportProjectBackup(h.p.id)); assert.equal(archive.rows.temporal_bindings.at(-1).assertion_id, null);
  const target = f.open('detached.sqlite'); target.restoreProjectBackup(JSON.stringify(archive), { mode: 'import' });
  const actual = f.state(target, h.p.id, 3); assert.equal(actual.assertions.length, 2); assert.deepEqual(actual.bindings, []);
  assert.ok(actual.assertions.some(a => a.content.time.kind === 'ongoing')); assert.deepEqual(target.getCanon(h.p.id).entries, []);
});
