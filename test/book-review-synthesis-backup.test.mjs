import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { decodeBackupBlockFile } from '../dist/backup/block-codec.js';
import { BOOK_REVIEW_SYNTHESIS_TABLES as tables } from '../dist/book-closure/synthesis-schema.js';
import { fixture, code, metadata, budget, outcome, leaf, rawFor, deliver, seal } from './helpers/book-review-execution-fixture.mjs';
import { adoptAll } from './helpers/book-review-synthesis-fixture.mjs';
import { omitBookReviewSynthesisTables } from './helpers/backup-schema.mjs';

function prepared(t) {
  const f = adoptAll(fixture(t, budget, true));
  f.options = { scratchDirectory: join(f.directory, 'scratch') }; mkdirSync(f.options.scratchDirectory);
  f.run = f.store.beginBookReviewSynthesis(f.lease); return f;
}
function importAll(f) {
  let result;
  do { result = f.store.importNextBookReviewLeaf(f.lease, f.run.id); } while (!result.done);
  f.run = result.run; return result;
}
const archive = f => JSON.parse(f.store.exportProjectBackup(f.project.id));
const synthesisRows = value => Object.fromEntries(tables.map(table => [table, value.rows[table]]));
async function gzip(f, value, name) {
  const spool = join(f.directory, `${name}.jsonl`), path = join(f.directory, `${name}.gz`);
  const { schema, backupId, createdAt, projectId, archived } = value;
  const writer = createBackupSpool(spool, { type: 'header', format: 'novelcreater-project-v2', schema, backupId, createdAt, projectId, archived, tables: Object.keys(value.rows) });
  for (const [table, rows] of Object.entries(value.rows)) for (const row of rows) writer.write(table, row);
  writer.finish(); await encodeBackupFile(spool, path); return path;
}

test('partial and complete host imports replay through JSON, gzip and block backups with all six portable tables', async t => {
  const f = prepared(t); f.store.importNextBookReviewLeaf(f.lease, f.run.id);
  for (const complete of [false, true]) {
    if (complete) importAll(f);
    const value = archive(f), expected = synthesisRows(value), progress = f.store.getBookReviewSynthesisProgress(f.project.id, f.run.id);
    assert.equal(value.schema, 57); assert.equal(Object.keys(value.rows).length, 128);
    assert.equal(expected.book_review_work_scopes.length, f.units.length);
    assert.equal(expected.book_review_ledger_rounds.length, complete ? f.units.length : 1);
    assert.equal(expected.book_review_work_results.length, 0); assert.equal(expected.book_review_source_decisions.length, 0);
    assert.equal(progress.hostImportFinished, complete);
    if (complete) assert(value.rows.book_review_ledger_rounds.some(row => JSON.parse(row.payload).operations.length === 0));
    for (const format of ['json', 'gzip', 'block']) {
      const target = f.open();
      if (format === 'json') target.restoreProjectBackup(seal(value), { mode: 'import' });
      else {
        const path = format === 'gzip' ? await gzip(f, value, `host-${complete}`) : join(f.directory, `host-${complete}.novelbackup`);
        if (format === 'block') {
          await f.store.exportProjectBackupFile(f.project.id, path, f.options);
          let header; await decodeBackupBlockFile(path, { onHeader: value => { header = value; } });
          assert.equal(header.schema, 57); assert.equal(header.tables.length, 128);
        }
        await target.inspectProjectBackupFile(path, f.options);
        await target.restoreProjectBackupFile(path, { mode: 'import' }, f.options);
      }
      const restored = JSON.parse(target.exportProjectBackup(f.project.id));
      assert.deepEqual(synthesisRows(restored), expected);
      assert.deepEqual(target.getBookReviewSynthesisProgress(f.project.id, f.run.id), progress);
      assert.equal(target.getBookReviewTask(f.project.id, f.task.id).status, 'paused');
      assert.equal(target.getBookReviewRuntime(f.project.id, f.task.id).connectionId, null);
      assert(target.listBookReviewIssueHeads(f.project.id, f.run.id).items.every(issue => issue.disposition === 'open'));
      assert.equal(target.listBillingRequests().summary.totalRequests, f.units.length);
    }
  }
});

test('rehashed omissions and changed scope, issue, round or source commitments cannot pass synthesis archive replay', async t => {
  const f = prepared(t); importAll(f); const original = archive(f);
  const changes = [
    value => { value.rows.book_review_work_scopes.pop(); },
    value => { value.rows.book_review_ledger_rounds = value.rows.book_review_ledger_rounds.filter(row => JSON.parse(row.payload).operations.length > 0); },
    value => { value.rows.book_review_issue_versions.pop(); },
    value => { value.rows.book_review_closure_runs[0].source_manifest_hash = hash('other-manifest'); },
    value => { const row = value.rows.book_review_work_scopes[0], scope = JSON.parse(row.payload); scope.findingCount++;
      row.payload = JSON.stringify(scope); row.hash = hash(scope); },
    value => { const row = value.rows.book_review_issue_versions[0], issue = JSON.parse(row.payload); issue.disposition = 'resolved';
      const { hash: _, ...body } = issue; issue.hash = hash(body); row.payload = JSON.stringify(issue); row.hash = issue.hash; },
    value => { const row = value.rows.book_review_ledger_rounds[0], provenance = JSON.parse(row.provenance); provenance.assessmentHash = hash('another-adopted-leaf'); row.provenance = JSON.stringify(provenance); },
  ];
  for (const [index, change] of changes.entries()) {
    const changed = structuredClone(original); change(changed);
    assert.throws(() => f.store.inspectProjectBackup(seal(changed)), code('INVALID_BACKUP'));
    const target = f.open(), path = await gzip(f, changed, `tampered-${index}`);
    await assert.rejects(target.restoreProjectBackupFile(path, { mode: 'import' }, f.options), code('INVALID_BACKUP'));
    assert.equal(target.listProjects().length, 0);
  }
});

test('schema24 archives preserve adopted leaves and initialize no synthetic run or issue history', async t => {
  const f = adoptAll(fixture(t, budget, true)); f.options = { scratchDirectory: join(f.directory, 'scratch') }; mkdirSync(f.options.scratchDirectory);
  const old = archive(f); old.schema = 24; omitBookReviewSynthesisTables(old);
  for (const format of ['json', 'gzip']) {
    const target = f.open();
    if (format === 'json') target.restoreProjectBackup(seal(old), { mode: 'import' });
    else await target.restoreProjectBackupFile(await gzip(f, old, 'old24'), { mode: 'import' }, f.options);
    assert.equal(target.getBookReviewSynthesis(f.project.id, f.task.id), null);
    assert.equal(target.listBookReviewAssessments(f.project.id, f.task.id).total, f.units.length);
    const exported = JSON.parse(target.exportProjectBackup(f.project.id));
    assert.equal(exported.schema, 57); for (const table of tables) assert.deepEqual(exported.rows[table], []);
  }
  const extra = structuredClone(old); extra.rows.book_review_closure_runs = [];
  assert.throws(() => f.store.inspectProjectBackup(seal(extra)), code('INVALID_BACKUP'));
  const currentMissing = archive(f); delete currentMissing.rows.book_review_work_results;
  assert.throws(() => f.store.inspectProjectBackup(seal(currentMissing)), code('INVALID_BACKUP'));
});

test('restoring before synthesis removes domain rows but retains original late raw and billing without reviving adoption', t => {
  const f = adoptAll(fixture(t, budget, true)), before = archive(f); before.schema = 24; omitBookReviewSynthesisTables(before);
  f.run = f.store.beginBookReviewSynthesis(f.lease); importAll(f);
  f.store.pauseBookReviewLease(f.lease, 'another review');
  const second = f.store.createBookReviewTask(f.project.id, { requestId: 'late-second-review' });
  f.store.configureBookReviewExecution(f.project.id, second.id, { connectionId: metadata.connectionId, budget,
    expectedFence: second.fence, restorationGeneration: second.restorationGeneration });
  const secondLease = f.store.claimBookReviewTask(f.project.id, second.id), unit = f.store.listBookReviewUnits(f.project.id, second.id).items[0];
  const read = f.store.retrieveBookReviewUnit(secondLease, { callId: 'late-read', unitId: unit.id });
  const started = f.store.beginBookReviewRequest(secondLease, { readId: read.receipt.id, metadata }); deliver(f, started);
  f.store.pauseBookReviewLease(secondLease, 'restore old source');
  f.store.restoreProjectBackup(seal(before), { mode: 'replace', expectedProjectFingerprint: f.store.getRestoration(f.project.id).fingerprint });
  assert.equal(f.store.getBookReviewSynthesis(f.project.id, f.task.id), null);
  for (const table of tables) assert.deepEqual(archive(f).rows[table], []);
  assert.throws(() => f.store.importNextBookReviewLeaf(f.lease, f.run.id), code('BOOK_REVIEW_LEASE_LOST'));
  const raw = rawFor(leaf(started.request)); f.store.recordReceivedBookReviewOutput(started.ticket, raw);
  f.store.observeBookReviewRequest(started.ticket, { source: 'response-usage', usage: outcome.usage, cost: { currency: 'USD', amount: '0.01' } });
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  assert.equal(f.store.getBillingRequest(started.request.id).cost.amount, '0.01');
  assert.deepEqual(f.store.getReceivedBookReviewOutput(f.project.id, started.request.id).raw, raw);
  assert.throws(() => f.store.saveBookReviewAssessment(secondLease, started.request.id, leaf(started.request)));
  assert.doesNotThrow(() => f.store.inspectProjectBackup(f.store.exportProjectBackup(f.project.id)));
  for (const table of tables) assert.deepEqual(archive(f).rows[table], []);
});

test('synthesis restore checks final portable row capacity and rolls back a rejected import', t => {
  const f = prepared(t); importAll(f); const serialized = f.store.exportProjectBackup(f.project.id), roomy = f.open();
  roomy.restoreProjectBackup(serialized, { mode: 'import' });
  const totalRows = roomy.getProjectCapacityUsage(f.project.id).usage.rows - 1;
  const tight = f.open({ capacityLimits: { totalRows } });
  assert.throws(() => tight.restoreProjectBackup(serialized, { mode: 'import' }), code('PROJECT_CAPACITY_EXCEEDED'));
  assert.equal(tight.listProjects().length, 0); assert.equal(tight.listBillingRequests().summary.totalRequests, 0);
});
