import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCompletionFixture, completionFixture, completionReviewWorker } from './helpers/book-completion-fixture.mjs';
import { code, seal, metadata, outcome, deliver, rawFor, leaf } from './helpers/book-review-execution-fixture.mjs';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { decodeBackupBlockFile } from '../dist/backup/block-codec.js';
import { omitBookCompletionTables } from './helpers/backup-schema.mjs';
import { aggregateSubmission, finishAggregate } from './helpers/book-aggregate-review-fixture.mjs';
import { NovelStore } from '../dist/core/store.js';
import { DatabaseSync } from 'node:sqlite';
import { BOOK_COMPLETION_SCHEMA, migrateBookCompletionPublications } from '../dist/book-closure/completion-schema.js';
import { validateStructureRevisionArchive } from '../dist/narrative/structure-revision-persistence.js';
import { createStructureCompletionFixture, runStructurePlanning } from './helpers/book-completion-structure-fixture.mjs';

const exportValue = f => JSON.parse(f.store.exportProjectBackup(f.project.id));
const replace = (f, serialized) => f.store.restoreProjectBackup(serialized, { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });

test('completion publication migration preserves old rows, dependent proofs and rollback atomically', t => {
  // Schema-only fixtures exercise DDL migration; these JSON objects are not
  // invented model results or novel-domain adoption authority.
  const make = () => {
    const db = new DatabaseSync(':memory:'); t.after(() => db.close());
    db.exec('CREATE TABLE projects(id TEXT PRIMARY KEY) STRICT; INSERT INTO projects VALUES (\'project\');');
    db.exec(BOOK_COMPLETION_SCHEMA.replaceAll("kind IN ('review','write','publication')", "kind IN ('review','write')"));
    db.exec("INSERT INTO book_completion_tasks VALUES('task','project','request','hash','{}','paused',NULL,3,2,1,2);");
    const payload = JSON.stringify({ original: '𠮷旧原件\\"', version: 'schema-test-only' });
    db.prepare('INSERT INTO book_completion_steps(rowid,id,project_id,task_id,ordinal,kind,child_id,payload,hash,created_at) VALUES(17,?,?,?,?,?,?,?,?,?)')
      .run('step', 'project', 'task', 0, 'review', 'review-child', payload, 'unchanged-step-hash', 10);
    db.prepare('INSERT INTO book_completion_anchors(rowid,id,project_id,task_id,ordinal,kind,child_id,payload,hash,created_at) VALUES(29,?,?,?,?,?,?,?,?,?)')
      .run('step', 'project', 'task', 0, 'review', 'review-child', payload, 'unchanged-step-hash', 10);
    db.exec(`CREATE TABLE dependent_proofs(id TEXT PRIMARY KEY,step_id TEXT REFERENCES book_completion_steps(id)) STRICT;
      INSERT INTO dependent_proofs VALUES('proof','step');
      CREATE INDEX completion_fixture_child ON book_completion_steps(child_id);
      CREATE VIEW completion_fixture_view AS SELECT id,payload FROM book_completion_steps;
      CREATE TABLE completion_fixture_audit(id TEXT) STRICT;
      CREATE TRIGGER completion_fixture_trigger AFTER INSERT ON book_completion_steps BEGIN INSERT INTO completion_fixture_audit VALUES(NEW.id); END;
      PRAGMA user_version=48; PRAGMA foreign_keys=ON;`);
    return db;
  };
  const rows = db => Object.fromEntries(['book_completion_tasks','book_completion_steps','book_completion_anchors','dependent_proofs']
    .map(table => [table, db.prepare(`SELECT rowid,* FROM ${table} ORDER BY rowid`).all()]));
  const db = make(), before = rows(db), dependent = db.prepare("SELECT name,sql FROM sqlite_schema WHERE name LIKE 'completion_fixture_%' ORDER BY name").all();
  assert.deepEqual(migrateBookCompletionPublications(db), { migrated: true, tables: ['book_completion_steps','book_completion_anchors'] });
  assert.deepEqual(rows(db), before);
  assert.deepEqual(db.prepare("SELECT name,sql FROM sqlite_schema WHERE name LIKE 'completion_fixture_%' ORDER BY name").all(), dependent);
  assert.deepEqual(db.prepare('SELECT * FROM completion_fixture_audit').all(), [], 'migration copying cannot fire the user trigger');
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 48, 'Store advances the version separately');
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
  assert.equal(db.prepare('PRAGMA foreign_key_list(dependent_proofs)').get().table, 'book_completion_steps');
  assert.deepEqual(migrateBookCompletionPublications(db), { migrated: false, tables: [] });
  for (const table of ['book_completion_steps','book_completion_anchors'])
    db.prepare(`INSERT INTO ${table} VALUES(?,?,?,?,?,?,?,?,?)`).run('publication', 'project', 'task', 1, 'publication', 'receipt', '{}', 'receipt-hash', 11);
  assert.deepEqual(db.prepare('SELECT id FROM completion_fixture_audit').all().map(row => row.id), ['publication']);
  assert.throws(() => db.prepare("UPDATE book_completion_steps SET kind='anything' WHERE id='publication'").run());
  const broken = make(); broken.exec("PRAGMA foreign_keys=OFF; INSERT INTO dependent_proofs VALUES('orphan','missing'); PRAGMA foreign_keys=ON;");
  const oldRows = rows(broken), oldDdl = broken.prepare('SELECT name,sql FROM sqlite_schema ORDER BY rowid').all();
  assert.throws(() => migrateBookCompletionPublications(broken), code('BOOK_COMPLETION_PUBLICATION_MIGRATION_FAILED'));
  assert.equal(broken.isTransaction, false); assert.equal(broken.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
  assert.deepEqual(rows(broken), oldRows); assert.deepEqual(broken.prepare('SELECT name,sql FROM sqlite_schema ORDER BY rowid').all(), oldDdl);
});

test('standalone schema28 final history restores without inventing a parent or repair authority', t => {
  // Continue a real pre-V2 pending scope through the preserved V1 scheduler.
  // Generating current V3 history and relabelling its schema is not compatibility.
  const golden = readFileSync(new URL('./helpers/book-review-document-v1-golden.json', import.meta.url), 'utf8');
  const provenance = JSON.parse(readFileSync(new URL('./helpers/book-review-document-v1-golden-provenance.json', import.meta.url), 'utf8'));
  assert.equal(createHash('sha256').update(golden).digest('hex'), provenance.archiveFileSha256);
  assert.equal(JSON.parse(golden).hash, provenance.archiveHash);
  const stores = [], open = () => { const store = new NovelStore(':memory:', { now: () => 10000 }); stores.push(store); return store; };
  t.after(() => stores.forEach(store => store.close()));
  const f = { store: open(), open, project: { id: provenance.projectId }, task: { id: provenance.taskId }, run: { id: provenance.runId } };
  f.store.restoreProjectBackup(golden, { mode: 'import' });
  const task = f.store.getBookReviewTask(f.project.id, f.task.id), runtime = f.store.getBookReviewRuntime(f.project.id, f.task.id);
  f.store.configureBookReviewExecution(f.project.id, f.task.id, { connectionId: metadata.connectionId, budget: runtime.policy.budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  f.store.resumeBookReviewTask(f.project.id, f.task.id); f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  let continued = 0;
  for (;;) {
    const input = f.store.prepareNextBookAggregateReview(f.lease, f.run.id); if (!input) break;
    assert.equal(input.scope.version, 'book-aggregate-review-scope-v1'); assert.equal(Object.hasOwn(input.scope, 'documentPage'), false);
    if (continued === 0) { assert.equal(input.scopeId, provenance.pendingScopeId); assert.equal(input.scopeHash, provenance.pendingScopeHash); }
    const started = f.store.beginBookAggregateReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
    finishAggregate(f, started, aggregateSubmission(input)); continued++;
  }
  assert(continued > 0);
  assert.equal(f.store.getBookAggregateReviewProgress(f.project.id, f.run.id).finalVerdict, 'complete');
  const original = exportValue(f), old = structuredClone(original); old.schema = 28; omitBookCompletionTables(old);
  const target = f.open(); target.restoreProjectBackup(seal(old), { mode: 'import' });
  const result = JSON.parse(target.exportProjectBackup(f.project.id)); assert.equal(result.schema, 57);
  for (const name of ['tasks', 'steps', 'events', 'anchors']) assert.deepEqual(result.rows[`book_completion_${name}`], []);
  assert.deepEqual(target.getBookAggregateReviewProgress(f.project.id, f.run.id), f.store.getBookAggregateReviewProgress(f.project.id, f.run.id));
});

test('actual repair child and exact retained anchors round-trip JSON, gzip and block as schema57', async t => {
  const f = await completionFixture(t), serialized = f.store.exportProjectBackup(f.project.id), original = JSON.parse(serialized);
  assert.equal(original.schema, 57); assert.equal(f.completion.step.kind, 'write');
  assert(original.rows.book_review_requests.some(row => JSON.parse(row.binding).input?.scope?.version === 'book-aggregate-review-scope-v5'));
  const mislabeled = structuredClone(original); mislabeled.schema = 55;
  assert.throws(() => f.store.inspectProjectBackup(seal(mislabeled)), code('INVALID_BACKUP'),
    'a fixed-topology repair still retains the new aggregate contract and cannot masquerade as schema55');
  const gzip = join(f.directory, 'completion.jsonl.gz'), spoolPath = join(f.directory, 'completion-spool');
  const spool = createBackupSpool(spoolPath, { type: 'header', format: 'novelcreater-project-v2', schema: original.schema, backupId: original.backupId,
    createdAt: original.createdAt, projectId: original.projectId, archived: original.archived, tables: Object.keys(original.rows) });
  for (const [table, rows] of Object.entries(original.rows)) for (const row of rows) spool.write(table, row);
  spool.finish(); await encodeBackupFile(spoolPath, gzip);
  const block = join(f.directory, 'completion.ncb'), scratchDirectory = join(f.directory, 'block-work'); mkdirSync(scratchDirectory);
  await f.store.exportProjectBackupFile(f.project.id, block, { scratchDirectory });
  let header; await decodeBackupBlockFile(block, { onHeader: value => { header = value; } }); assert.equal(header.schema, 57); assert.equal(header.tables.length, 128);
  for (const [index, file] of [null, gzip, block].entries()) {
    const target = f.open(), scratch = join(f.directory, `restore-${index}`); mkdirSync(scratch);
    if (file) await target.restoreProjectBackupFile(file, { mode: 'import' }, { scratchDirectory: scratch }); else target.restoreProjectBackup(serialized, { mode: 'import' });
    const value = JSON.parse(target.exportProjectBackup(f.project.id)), task = target.getBookCompletion(f.project.id, f.completion.id);
    assert.equal(task.status, 'paused'); assert.equal(task.reason, 'book-completion-restored'); assert.equal(task.generation, 1);
    assert.deepEqual(value.rows.book_completion_steps, original.rows.book_completion_steps); assert.deepEqual(value.rows.book_completion_anchors, original.rows.book_completion_anchors);
    assert.deepEqual(target.getJobRepairContext(f.project.id, task.step.childId), f.repair); assert.deepEqual(task.usage, f.completion.usage);
  }
});

test('older restore retains later child anchors and refuses history-gap resume instead of duplicating a child', async t => {
  const f = createCompletionFixture(t), before = f.store.exportProjectBackup(f.project.id);
  await completionReviewWorker(f).run(f.project.id, f.reviewId, new AbortController().signal); f.advance();
  const child = f.completion.step.childId, retained = exportValue(f).rows.book_completion_anchors;
  f.store.pauseBookCompletion(f.project.id, f.completion.id); replace(f, before);
  const value = exportValue(f); assert.equal(value.rows.book_completion_steps.length, 1); assert.deepEqual(value.rows.book_completion_anchors, retained);
  assert(!value.rows.jobs.some(job => job.id === child));
  assert.throws(() => f.store.resumeBookCompletion(f.project.id, f.completion.id), code('BOOK_COMPLETION_HISTORY_MISSING'));
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('restore cannot reset a parent request cap and late billed raw preserves cost without old adoption authority', t => {
  const f = createCompletionFixture(t, { budget: { maxRequests: 1, unknownUsagePolicy: 'allow-with-request-cap' } });
  const task = f.store.getBookReviewTask(f.project.id, f.reviewId);
  f.store.configureBookReviewExecution(f.project.id, task.id, { connectionId: metadata.connectionId, budget: f.budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  const before = f.store.exportProjectBackup(f.project.id); f.lease = f.store.claimBookReviewTask(f.project.id, task.id);
  const unit = f.store.listBookReviewUnits(f.project.id, task.id, { limit: 1 }).items[0];
  const read = f.store.retrieveBookReviewUnit(f.lease, { callId: 'first', unitId: unit.id });
  const started = f.store.beginBookReviewRequest(f.lease, { readId: read.receipt.id, metadata }); deliver(f, started);
  f.store.pauseBookCompletion(f.project.id, f.completion.id); replace(f, before);
  assert.equal(f.refresh().usage.totalRequests, 1); assert.throws(() => f.store.resumeBookCompletion(f.project.id, f.completion.id), code('BOOK_COMPLETION_REQUEST_LIMIT'));
  const submission = leaf(started.request); f.store.recordReceivedBookReviewOutput(started.ticket, rawFor(submission));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.equal(f.refresh().usage.knownInputTokens, 100); assert.equal(f.refresh().usage.totalRequests, 1);
  assert.throws(() => f.store.saveBookReviewAssessment(f.lease, started.request.id, submission), code('BOOK_REVIEW_LEASE_LOST'));
  f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id));
});

test('retained anchor collisions compare all columns, and downgraded repair authority is rejected', async t => {
  const f = await completionFixture(t), original = exportValue(f), changed = structuredClone(original);
  for (const table of ['book_completion_steps', 'book_completion_anchors']) changed.rows[table][0].created_at++;
  // The hash is a payload hash, not permission to overwrite other immutable columns.
  f.store.inspectProjectBackup(seal(changed)); f.store.pauseBookCompletion(f.project.id, f.completion.id);
  assert.throws(() => replace(f, seal(changed)), code('BACKUP_ID_CONFLICT'));
  const old = structuredClone(original); old.schema = 28; omitBookCompletionTables(old);
  assert.throws(() => f.store.inspectProjectBackup(seal(old)), code('INVALID_BACKUP'));
});

test('schema56 structural publication requires its unique owning completion transition after restore', { timeout: 120000 }, async t => {
  const f = await createStructureCompletionFixture(t);
  await runStructurePlanning(f); f.advance();
  assert.equal(f.completion.step.kind, 'publication');
  const execution = f.completion.step, serialized = f.store.exportProjectBackup(f.project.id), original = JSON.parse(serialized);
  assert.equal(original.schema, 57);
  assert.equal(original.rows.structure_revision_preparations.length, 1);
  const mislabeled = structuredClone(original); mislabeled.schema = 55;
  assert.throws(() => f.store.inspectProjectBackup(seal(mislabeled)), code('INVALID_BACKUP'));

  // This is a real paid/replayed preparation and actual local publication.
  // Remove only its reverse ownership proof inside a rolled-back transaction;
  // its source review, manifest, writer/publication and hashes remain intact.
  const db = new DatabaseSync(f.filename);
  try {
    db.exec('BEGIN'); validateStructureRevisionArchive(db, f.project.id);
    db.prepare('DELETE FROM book_completion_steps WHERE id=?').run(execution.id);
    db.prepare('DELETE FROM book_completion_anchors WHERE id=?').run(execution.id);
    assert.throws(() => validateStructureRevisionArchive(db, f.project.id), code('BOOK_COMPLETION_HISTORY_MISSING'));
  } finally { if (db.isTransaction) db.exec('ROLLBACK'); db.close(); }

  const restored = f.open(); restored.restoreProjectBackup(serialized, { mode: 'import' });
  const after = JSON.parse(restored.exportProjectBackup(f.project.id));
  for (const table of ['book_completion_steps', 'book_completion_anchors', 'structure_revision_preparations', 'structure_revision_publications', 'billing_requests'])
    assert.deepEqual(after.rows[table], original.rows[table]);
  assert.equal(restored.getBookCompletion(f.project.id, f.completion.id).status, 'paused');
  assert.equal(restored.listAccepted(f.project.id).length, 0);
});
