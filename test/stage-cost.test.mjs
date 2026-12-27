import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync, constants } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { BACKUP_TABLES } from '../dist/backup/projection.js';
import { STAGE_SCHEMA_STATEMENTS } from '../dist/capacity/stage-schema.js';
import { createStageCostModel, initializeCanonicalStageSchema, sqliteRecordUpper, sqliteOverflowUpper } from '../dist/capacity/stage-cost.js';
import { ProjectCapacityMeter } from '../dist/capacity/meter.js';

const code = expected => error => error?.code === expected;
const q = name => '"' + name.replaceAll('"', '""') + '"';
const pages = db => Number(db.prepare('PRAGMA page_count').get().page_count);
function fixture(t) {
  const db = new DatabaseSync(':memory:'); initializeCanonicalStageSchema(db);
  const model = createStageCostModel(db); t.after(() => { model.close(); db.close(); });
  return { db, model };
}
function syntheticRow(db, table, n = 1, length = 30) {
  // Physical-storage fixtures, not valid novel-domain submissions. FK/CHECK
  // gates are disabled ONLY in the test that inserts these artificial rows.
  return Object.fromEntries(db.prepare(`PRAGMA table_xinfo(${q(table)})`).all().map(column => [column.name,
    column.type === 'INTEGER' ? n : column.name === 'payload' && table === 'billing_observations'
      ? JSON.stringify({ generationId: `g${n}` + '雨𠮷'.repeat(length), observedAt: Number.MAX_SAFE_INTEGER })
      : `${table}:${column.name}:${n}:` + '雨𠮷\\"\n'.repeat(length)]));
}
function insert(db, table, row) {
  const fields = Object.keys(row);
  db.prepare(`INSERT INTO ${q(table)}(${fields.map(q).join(',')}) VALUES (${fields.map(() => '?').join(',')})`).run(...Object.values(row));
}

test('canonical profile contains all portable tables, indexes and FK targets, independent of extra live caches', t => {
  const { db, model } = fixture(t), profile = model.profile;
  assert.equal(profile.tables, 128); assert.equal(profile.pageSize, 4096); assert.equal(profile.encoding, 'UTF-8');
  assert.equal(profile.autoVacuum, 0); assert.equal(profile.sqliteVersion, '3.53.4');
  assert.equal(profile.baselinePages, pages(db)); assert.equal(profile.transient.status, 'source-reviewed'); assert.equal(profile.transient.candidatePages, 102);
  assert.equal(profile.transient.scope, 'fresh-canonical-insert-only'); assert.equal(profile.transient.evidence, 'stage-highwater-v23');
  assert.equal(profile.insertPathHash, 'e077dafc14f60d67f036fea63f1290aed595693a8eff2f96d8d303affa153eff');
  assert.equal(profile.baselinePages, 428); assert.equal(profile.indexes, 277);
  for (const table of ['structure_revision_preparations', 'structure_revision_publications', 'structure_revision_writers']) assert.ok(BACKUP_TABLES.includes(table));
  assert.deepEqual(db.prepare('PRAGMA table_xinfo(structure_revision_preparations)').all().map(column => column.name),
    ['id', 'project_id', 'status', 'generation', 'created_at', 'updated_at', 'payload', 'hash']);
  assert.deepEqual(db.prepare('PRAGMA table_xinfo(structure_revision_publications)').all().map(column => column.name),
    ['id', 'project_id', 'preparation_id', 'sequence', 'payload', 'hash', 'created_at']);
  assert.deepEqual(db.prepare('PRAGMA table_xinfo(structure_revision_writers)').all().map(column => column.name),
    ['job_id', 'project_id', 'preparation_id', 'manifest_hash', 'initial_plan_ref', 'created_at']);
  for (const [table, columns] of Object.entries({
    structure_plan_tasks: ['id', 'project_id', 'request_id', 'input', 'input_hash', 'status', 'reason', 'fence', 'generation', 'lease_token', 'lease_until', 'created_at', 'updated_at'],
    structure_plan_work: ['id', 'project_id', 'task_id', 'ordinal', 'payload', 'hash', 'result', 'result_hash', 'request_id', 'work_hash', 'created_at'],
    structure_plan_requests: ['id', 'project_id', 'task_id', 'scope_id', 'binding', 'delivery', 'delivery_hash', 'created_at', 'outcome', 'finished_at'],
    structure_plan_received_outputs: ['id', 'project_id', 'request_id', 'binding', 'payload', 'payload_hash', 'code_points', 'bytes', 'created_at'],
    structure_plan_adoptions: ['task_id', 'project_id', 'preparation_id', 'writer_job_id', 'payload', 'hash', 'created_at'],
    structure_writing_scopes: ['id', 'project_id', 'job_id', 'chapter', 'operation', 'owner_token', 'owner_fence', 'generation', 'payload', 'hash', 'created_at'],
    structure_writing_reads: ['id', 'project_id', 'job_id', 'scope_id', 'call_id', 'payload', 'hash', 'created_at'],
    structure_writing_deliveries: ['request_id', 'project_id', 'job_id', 'scope_id', 'payload', 'hash', 'created_at'],
    structure_writing_adoptions: ['request_id', 'project_id', 'job_id', 'scope_id', 'candidate_id', 'created_at'],
  })) {
    assert.ok(BACKUP_TABLES.includes(table));
    assert.deepEqual(db.prepare(`PRAGMA table_xinfo(${q(table)})`).all().map(column => column.name), columns);
  }
  assert.equal(BACKUP_TABLES.includes('structure_plan_request_authorities'), false);
  for (const table of ['structure_plan_received_outputs', 'structure_plan_adoptions'])
    assert.equal(db.prepare(`PRAGMA foreign_key_list(${q(table)})`).all().length, 0, 'paid originals and writer attribution survive task replacement');
  assert.deepEqual(db.prepare('PRAGMA index_info(structure_plan_requests_by_owner)').all().map(column => column.name),
    ['project_id', 'task_id', 'created_at', 'id']);
  assert.deepEqual(db.prepare('PRAGMA table_xinfo(material_applications)').all().slice(-2)
    .map(column => [column.name, column.type, column.notnull, column.dflt_value]),
  [['lease_token', 'TEXT', 0, null], ['lease_until', 'INTEGER', 0, null]]);
  for (const table of ['material_application_plan_work', 'material_application_plan_requests', 'material_application_plan_received_outputs'])
    assert.ok(BACKUP_TABLES.includes(table));
  assert.deepEqual(db.prepare('PRAGMA table_xinfo(creation_jobs)').all().slice(-1)
    .map(column => [column.name, column.type, column.notnull, column.dflt_value]), [['design_ref', 'TEXT', 0, null]]);
  for (const table of ['material_application_adoptions', 'material_application_publications']) assert.ok(BACKUP_TABLES.includes(table));
  for (const table of ['book_reader_scopes', 'book_reader_results']) assert.ok(BACKUP_TABLES.includes(table));
  assert.deepEqual(db.prepare('PRAGMA index_info(book_reader_results_by_unit)').all().map(column => column.name),
    ['project_id', 'task_id', 'unit_id', 'created_at', 'id']);
  assert.deepEqual(db.prepare('PRAGMA table_xinfo(book_reader_results)').all().map(column => column.name),
    ['id', 'project_id', 'task_id', 'unit_id', 'scope_id', 'request_id', 'payload', 'hash', 'created_at']);
  assert.equal(BACKUP_TABLES.includes('material_application_plan_request_authorities'), false);
  assert.equal(db.prepare('PRAGMA foreign_key_list(material_application_plan_received_outputs)').all().length, 0);
  assert.deepEqual(db.prepare('PRAGMA index_info(material_application_plan_requests_by_owner)').all().map(column => column.name),
    ['project_id', 'application_id', 'created_at', 'id']);
  const evidenceColumns = db.prepare('PRAGMA table_xinfo(material_application_evidence)').all();
  assert.deepEqual(evidenceColumns.map(column => column.name), ['application_id', 'project_id', 'payload', 'hash', 'created_at']);
  assert.equal(evidenceColumns[0].pk, 1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_list(material_application_evidence)').all().map(row => [row.table, row.from, row.to]),
    [['material_applications', 'application_id', 'id'], ['material_applications', 'project_id', 'project_id']]);
  assert.match(db.prepare("SELECT sql FROM sqlite_schema WHERE name='material_application_evidence'").get().sql,
    /length\(CAST\(payload AS BLOB\)\)<=65536/u);
  const networkSource = db.prepare('PRAGMA table_xinfo(revision_jobs)').all().at(-1);
  assert.equal(networkSource.name, 'network_source_hash'); assert.equal(networkSource.type, 'TEXT');
  assert.equal(networkSource.notnull, 0); assert.equal(networkSource.dflt_value, null);
  const attempt = db.prepare('PRAGMA table_xinfo(book_repair_work_passes)').all().find(column => column.name === 'attempt');
  assert.equal(attempt.type, 'INTEGER'); assert.equal(attempt.notnull, 1); assert.equal(attempt.dflt_value, '0');
  assert.deepEqual(db.prepare('PRAGMA index_info(book_repair_work_passes_by_job)').all().map(column => column.name),
    ['project_id', 'job_id', 'chapter', 'revision_pass', 'stage', 'attempt']);
  const names = db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map(row => row.name).sort();
  assert.deepEqual(names, [...BACKUP_TABLES].sort());
  let indexes = 0;
  for (const table of BACKUP_TABLES) {
    indexes += db.prepare(`PRAGMA index_list(${q(table)})`).all().length;
    for (const fk of db.prepare(`PRAGMA foreign_key_list(${q(table)})`).all()) assert(BACKUP_TABLES.includes(fk.table));
  }
  assert.equal(profile.indexes, indexes); assert(indexes > 58, 'automatic PK/UNIQUE indexes are included');
  const originalBaseline = profile.baselinePages;
  profile.baselinePages = 0; profile.transient.status = 'proved'; assert.notEqual(model.profile.baselinePages, 0); assert.equal(model.profile.transient.status, 'source-reviewed');
  assert(Object.isFrozen(model.schemaStatements));
  db.exec('CREATE TABLE unrelated_capacity_cache(key TEXT PRIMARY KEY,value TEXT) STRICT;');
  model.assertCompatibleSchema(); assert.equal(model.profile.id, profile.id); assert.equal(model.profile.baselinePages, originalBaseline); assert(pages(db) > originalBaseline);
});

test('the real current Store schema matches canonical structural profile without copying its nonportable tables', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'NovelCreater-stage-cost-'));
  t.after(async () => { const child = relative(tmpdir(), directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); await rm(directory, { recursive: true, force: true }); });
  const path = join(directory, 'fixture.sqlite'), store = new NovelStore(path); store.close();
  const db = new DatabaseSync(path, { readOnly: true }); const model = createStageCostModel(db);
  try {
    assert(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='table'").get().n > BACKUP_TABLES.length);
    assert.equal(model.profile.tables, BACKUP_TABLES.length);
  } finally { model.close(); db.close(); }
});

test('genuine DB35 and archive41 keep adopted material-update originals when adding application schema', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'NovelCreater-application-migration-'));
  t.after(async () => { const child = relative(tmpdir(), directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); await rm(directory, { recursive: true, force: true }); });
  const provenance = JSON.parse(await readFile(new URL('./helpers/material-update-schema41-golden-provenance.json', import.meta.url), 'utf8'));
  const archiveBytes = await readFile(new URL('./helpers/material-update-schema41-golden.json', import.meta.url));
  const databaseGzip = await readFile(new URL('./helpers/material-update-database35-golden.sqlite.gz', import.meta.url));
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  assert.equal(sha(archiveBytes), provenance.archiveSha256); assert.equal(sha(databaseGzip), provenance.databaseGzipSha256);
  const database = gunzipSync(databaseGzip); assert.equal(sha(database), provenance.databaseSha256);
  const original = JSON.parse(archiveBytes); assert.equal(original.schema, 41);
  assert.equal(original.rows.material_update_work.filter(row => row.result !== null).length, 1);
  assert.equal(original.rows.material_update_work.filter(row => row.result === null).length, 1);
  const path = join(directory, 'original35.sqlite'); await writeFile(path, database);
  const legacy = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(legacy.prepare('PRAGMA user_version').get().user_version, 35);
    assert.equal(legacy.prepare("SELECT COUNT(*) n FROM sqlite_schema WHERE name='material_applications'").get().n, 0);
  } finally { legacy.close(); }
  const migrated = new NovelStore(path), restored = new NovelStore(join(directory, 'restored.sqlite'));
  try {
    const current = new DatabaseSync(path, { readOnly: true });
    try {
      assert.equal(current.prepare('PRAGMA user_version').get().user_version, 50);
      const model = createStageCostModel(current); try { assert.equal(model.profile.tables, 128); } finally { model.close(); }
    } finally { current.close(); }
    restored.inspectProjectBackup(archiveBytes.toString('utf8'));
    restored.restoreProjectBackup(archiveBytes.toString('utf8'), { mode: 'import' });
    for (const store of [migrated, restored]) {
      const exported = JSON.parse(store.exportProjectBackup(provenance.projectId)); assert.equal(exported.schema, 57);
      for (const table of ['material_update_work', 'material_update_requests', 'material_update_received_outputs', 'billing_requests', 'billing_observations'])
        assert.deepEqual(exported.rows[table], original.rows[table], table);
      for (const table of ['material_applications', 'material_application_steps', 'material_application_anchors', 'material_application_evidence']) assert.deepEqual(exported.rows[table], []);
      assert.equal(store.getMaterialUpdateProgress(provenance.projectId, provenance.taskId).usage.totalRequests, 1);
    }
  } finally { restored.close(); migrated.close(); }
});

test('after-affinity types close the real numeric-to-TEXT payload undercount', t => {
  const { db, model } = fixture(t);
  const probe = new DatabaseSync(':memory:');
  try {
    probe.exec('CREATE TABLE t(a TEXT,b TEXT,c TEXT,d TEXT,e TEXT,f TEXT,g TEXT,h TEXT,i TEXT) STRICT;');
    const values = Array(9).fill(Number.MAX_SAFE_INTEGER);
    probe.prepare('INSERT INTO t VALUES (?,?,?,?,?,?,?,?,?)').run(...values);
    const actual = probe.prepare("SELECT mx_payload FROM dbstat WHERE name='t'").get().mx_payload;
    assert.equal(sqliteRecordUpper(values), 162); assert.equal(actual, 172);
    const canonical = Object.values(probe.prepare('SELECT * FROM t').get()); assert.equal(canonical[0], '9007199254740991.0');
    assert(sqliteRecordUpper(canonical) >= actual);
  } finally { probe.close(); }
  const row = syntheticRow(db, 'projects'); row.title = Number.MAX_SAFE_INTEGER;
  assert.throws(() => model.row('projects', row), code('INVALID_STAGE_ROW'));
  db.exec('PRAGMA ignore_check_constraints=ON;'); insert(db, 'projects', row);
  const actual = db.prepare('SELECT * FROM projects').get(); assert.equal(typeof actual.title, 'string'); assert(model.row('projects', actual).stagePages > 0);
  for (const changed of [{ ...actual, chapter_count: '1' }, { ...actual, chapter_count: 1.5 }, { ...actual, chapter_count: Infinity },
    { ...actual, chapter_count: Number.MAX_SAFE_INTEGER + 1 }, { ...actual, title: null }, { ...actual, unknown: 1 }]) {
    assert.throws(() => model.row('projects', changed), code('INVALID_STAGE_ROW'));
  }
});

test('record and overflow envelopes cover threshold and modulo boundaries without charging transient pages per row', t => {
  const { db, model } = fixture(t);
  assert.equal(sqliteRecordUpper([null, 1, '雨𠮷']), 36 + 8 + 7);
  assert.equal(sqliteOverflowUpper(1002, 'index'), 0); assert.equal(sqliteOverflowUpper(1003, 'index'), 1);
  assert.equal(sqliteOverflowUpper(4061, 'table'), 0); assert.equal(sqliteOverflowUpper(4062, 'table'), 1);
  for (const kind of ['table', 'index']) for (const payload of [0, 488, 489, 1002, 1003, 4061, 4062, 4091, 4092, 4581, 4582, 100000]) {
    const threshold = kind === 'table' ? 4061 : 1002;
    const candidate = 489 + (payload - 489) % 4092, local = payload <= threshold ? payload : candidate <= threshold ? candidate : 489;
    const exact = Math.ceil((payload - local) / 4092); assert(sqliteOverflowUpper(payload, kind) >= exact);
  }
  const row = syntheticRow(db, 'narrative_dependency_edges', 1, 0), cost = model.row('narrative_dependency_edges', row);
  assert.equal(cost.stagePages, 2 + cost.tableOverflowPages + cost.indexes.reduce((sum, index) => sum + index.stagePages, 0));
  assert.equal(cost.indexes.length, 2); assert(cost.stagePages < 102);
  for (const invalid of [-1, 1.2, Infinity, 1000000001]) assert.throws(() => sqliteOverflowUpper(invalid, 'table'), code('INVALID_STAGE_ROW'));
});

test('all portable tables and every real index cross-check against fresh insert-only dbstat after each row', t => {
  const { db, model } = fixture(t); db.exec('PRAGMA ignore_check_constraints=ON; PRAGMA foreign_keys=OFF; BEGIN;');
  let credits = model.profile.baselinePages, rows = 0; const touchedIndexes = new Set();
  // Reverse keys, long composite PKs, escaped/non-BMP text and multiple payload
  // thresholds. No adaptive production cache or admission shortcut participates.
  for (const n of [8, 1, 6, 3, 7, 2, 5, 4]) for (const table of BACKUP_TABLES) {
    const row = syntheticRow(db, table, n, [0, 1, 48, 100, 130, 480, 512, 1024][n - 1]);
    const cost = model.row(table, row); insert(db, table, row); credits += cost.stagePages; rows++;
    for (const index of cost.indexes) touchedIndexes.add(index.name);
    const occupied = Number(db.prepare('SELECT count(*) n FROM dbstat').get().n);
    assert(occupied <= credits, `${table}/${n}: occupied ${occupied} > credits ${credits}`);
    assert(pages(db) <= credits + 102, `${table}/${n}: sampled high water exceeded reviewed main-file bound`);
    const tablePayload = Number(db.prepare('SELECT max(mx_payload) n FROM dbstat WHERE name=?').get(table).n);
    // Other previously inserted rows may be larger; the envelope below covers
    // every row tested so far instead of falsely comparing only the latest row.
    const tableMax = Math.max(...db.prepare(`SELECT * FROM ${q(table)}`).all().map(stored => model.row(table, stored).tablePayloadUpper));
    assert(tablePayload <= tableMax);
  }
  db.exec('COMMIT'); assert.equal(rows, BACKUP_TABLES.length * 8); assert.equal(touchedIndexes.size, model.profile.indexes);
  assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(row => row.integrity_check), ['ok']);
});

test('billing expressions use real SQLite projection and include auxiliary rowid plus all automatic indexes', t => {
  const { db, model } = fixture(t); db.exec('PRAGMA ignore_check_constraints=ON; PRAGMA foreign_keys=OFF;');
  const row = syntheticRow(db, 'billing_observations', 1, 1000), cost = model.row('billing_observations', row); insert(db, 'billing_observations', row);
  assert.equal(cost.indexes.length, 4);
  const exact = db.prepare("SELECT json_extract(payload,'$.generationId') generation,json_extract(payload,'$.observedAt') observed FROM billing_observations").get();
  const gen = cost.indexes.find(index => index.name === 'billing_observations_by_generation');
  assert.equal(gen.payloadUpper, sqliteRecordUpper([exact.generation, Number.MAX_SAFE_INTEGER])); assert(gen.overflowPages > 0);
  const time = cost.indexes.find(index => index.name === 'billing_observations_in_time');
  assert.equal(time.payloadUpper, sqliteRecordUpper([row.request_id, exact.observed, row.id, Number.MAX_SAFE_INTEGER]));
  for (const index of cost.indexes) {
    const actual = db.prepare('SELECT max(mx_payload) n FROM dbstat WHERE name=?').get(index.name).n;
    assert(actual <= index.payloadUpper, index.name);
  }
  assert.throws(() => model.row('billing_observations', { ...row, payload: '{broken' }), code('INVALID_STAGE_ROW'));
});

test('unknown schema/index/expression/type cannot silently receive zero credits, including cached-model drift', t => {
  const changes = [
    'CREATE INDEX unexpected_index ON projects(brief);',
    "CREATE INDEX unknown_expression ON projects(substr(brief,1,20));",
    'DROP INDEX billing_observations_by_generation;',
    "DROP INDEX billing_observations_by_generation; CREATE INDEX billing_observations_by_generation ON billing_observations(json_extract(payload,'$.other'));",
    'ALTER TABLE projects ADD COLUMN extra TEXT;',
    'DROP TABLE projects; CREATE TABLE projects(id TEXT PRIMARY KEY) WITHOUT ROWID, STRICT;',
  ];
  for (const sql of changes) {
    const db = new DatabaseSync(':memory:'); initializeCanonicalStageSchema(db); const model = createStageCostModel(db);
    try {
      const row = syntheticRow(db, 'projects'); db.exec(sql);
      assert.throws(() => model.row('projects', row), code('STAGE_PROFILE_UNSUPPORTED'), sql);
      assert.throws(() => createStageCostModel(db), code('STAGE_PROFILE_UNSUPPORTED'), sql);
    } finally { model.close(); db.close(); }
  }
});

test('live meter triggers remain compatible but canonical staging never copies them', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'NovelCreater-stage-trigger-'));
  t.after(async () => { const child = relative(tmpdir(), directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); await rm(directory, { recursive: true, force: true }); });
  const path = join(directory, 'fixture.sqlite'), store = new NovelStore(path);
  const project = store.createProject({ title: '触发器边界', brief: '测试规范恢复库与本地追踪独立。', genres: ['测试'] }); store.close();
  const db = new DatabaseSync(path), model = createStageCostModel(db);
  const meter = new ProjectCapacityMeter(db, { jobExtensions() { throw new Error('No jobs exist in this fixture'); } });
  try {
    db.exec('BEGIN'); meter.initialize();
    assert(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='capacity_projects_i'").get());
    model.assertCompatibleSchema();
    const row = db.prepare('SELECT * FROM projects WHERE id=?').get(project.id), expected = model.row('projects', row);
    assert(expected.stagePages > 0); assert.equal(meter.measure(project.id).tableRows.projects, 1); db.exec('COMMIT');
    const stage = new DatabaseSync(':memory:');
    try {
      initializeCanonicalStageSchema(stage);
      assert.equal(stage.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='trigger'").get().n, 0);
      const separate = createStageCostModel(stage); try { assert.deepEqual(separate.row('projects', row), expected); } finally { separate.close(); }
    } finally { stage.close(); }
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); meter.close(); model.close(); db.close(); }
});

test('real ALTER-added column layout remains compatible while initializer refuses reused databases', t => {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  db.exec("PRAGMA page_size=4096; PRAGMA encoding='UTF-8'; PRAGMA auto_vacuum=NONE;");
  for (const sql of STAGE_SCHEMA_STATEMENTS) db.exec(sql.startsWith('CREATE TABLE material_reads (') ? sql.replace(', request_anchor TEXT', '') : sql);
  db.exec('ALTER TABLE material_reads ADD COLUMN request_anchor TEXT;');
  const model = createStageCostModel(db); try { assert.equal(model.profile.tables, 128); } finally { model.close(); model.close(); }
  assert.throws(() => initializeCanonicalStageSchema(db), code('STAGE_PROFILE_UNSUPPORTED'));
  assert.throws(() => model.row('projects', {}), code('STAGE_PROFILE_UNSUPPORTED'));
  const unsupported = { prepare() { return { get() { return { version: '99.0.0', source: 'unknown' }; } }; } };
  assert.throws(() => createStageCostModel(unsupported), code('STAGE_PROFILE_UNSUPPORTED'));
});

test('same SQLite version and source with unknown compilation options cannot inherit the reviewed bound', t => {
  const { db } = fixture(t);
  const changedRuntime = { prepare(sql) {
    if (sql === 'PRAGMA compile_options') return { all() { return [{ compile_options: 'UNKNOWN_RUNTIME' }]; } };
    return db.prepare(sql);
  } };
  assert.throws(() => createStageCostModel(changedRuntime), code('STAGE_PROFILE_UNSUPPORTED'));
  assert.throws(() => initializeCanonicalStageSchema(changedRuntime), code('STAGE_PROFILE_UNSUPPORTED'));
});

test('a failed stage schema build rolls back all tables and permits a clean retry', () => {
  const db = new DatabaseSync(':memory:');
  try {
    let created = 0;
    db.setAuthorizer(action => action === constants.SQLITE_CREATE_TABLE && ++created === 2
      ? constants.SQLITE_DENY : constants.SQLITE_OK);
    assert.throws(() => initializeCanonicalStageSchema(db), code('ERR_SQLITE_ERROR'));
    assert.equal(created, 2);
    assert.equal(db.isTransaction, false);
    db.setAuthorizer(null);
    assert.equal(db.prepare('SELECT COUNT(*) n FROM sqlite_schema').get().n, 0);
    initializeCanonicalStageSchema(db);
    assert.equal(pages(db), 428);
  } finally { db.close(); }
});

test('fresh file initialization fixes usable page size and rejects an already active transaction', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'NovelCreater-stage-header-'));
  t.after(async () => { const child = relative(tmpdir(), directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); await rm(directory, { recursive: true, force: true }); });
  const path = join(directory, 'stage.sqlite'), db = new DatabaseSync(path);
  try {
    db.exec('BEGIN'); assert.throws(() => initializeCanonicalStageSchema(db), code('STAGE_PROFILE_UNSUPPORTED')); db.exec('ROLLBACK');
    initializeCanonicalStageSchema(db);
    const bytes = await readFile(path); assert.equal(bytes.readUInt16BE(16), 4096); assert.equal(bytes[20], 0);
    assert.equal(db.prepare('PRAGMA auto_vacuum').get().auto_vacuum, 0);
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE type='trigger'").get().n, 0);
    assert.equal(pages(db), 428);
  } finally { db.close(); }
});
