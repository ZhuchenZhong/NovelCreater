import { PROJECT_BACKUP_SCHEMA_VERSION } from '../dist/backup/format-version.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { issueFixture, assessment, navigation, finishIssue } from './helpers/book-issue-review-fixture.mjs';
import { createBackupSpool, encodeBackupFile } from '../dist/backup/file-codec.js';
import { decodeBackupBlockFile } from '../dist/backup/block-codec.js';
import { BOOK_REVIEW_SYNTHESIS_TABLES } from '../dist/book-closure/synthesis-schema.js';

test('completed issue navigation and assessment survive actual gzip and block files with V2 requests and V4 billing', async t => {
  const f = issueFixture(t), first = f.prepare();
  finishIssue(f, f.beginIssue(first), navigation(first, 'search', { query: { query: '终于' } }));
  const second = f.prepare(); finishIssue(f, f.beginIssue(second), assessment(second));
  const serialized = f.store.exportProjectBackup(f.project.id), value = JSON.parse(serialized);
  const rows = value => Object.fromEntries(BOOK_REVIEW_SYNTHESIS_TABLES.map(table => [table, value.rows[table]]));
  const expected = rows(value), options = { scratchDirectory: join(f.directory, 'scratch-issue') };
  mkdirSync(options.scratchDirectory);
  const spool = join(f.directory, 'issue.jsonl'), gzip = join(f.directory, 'issue.gz'), block = join(f.directory, 'issue.novelbackup');
  const { schema, backupId, createdAt, projectId, archived } = value;
  const writer = createBackupSpool(spool, { type: 'header', format: 'novelcreater-project-v2', schema, backupId, createdAt, projectId, archived, tables: Object.keys(value.rows) });
  for (const [table, records] of Object.entries(value.rows)) for (const row of records) writer.write(table, row);
  writer.finish(); await encodeBackupFile(spool, gzip);
  await f.store.exportProjectBackupFile(f.project.id, block, options);
  let header; await decodeBackupBlockFile(block, { onHeader: value => { header = value; } });
  assert.equal(header.schema, PROJECT_BACKUP_SCHEMA_VERSION); assert.equal(header.tables.length, 128);
  const issueRequests = value.rows.book_review_requests.filter(row => JSON.parse(row.binding).stage === 'issue-review').length;
  assert.equal(issueRequests, 5);
  for (const path of [gzip, block]) {
    const target = f.open(); await target.inspectProjectBackupFile(path, options);
    await target.restoreProjectBackupFile(path, { mode: 'import' }, options);
    const restored = JSON.parse(target.exportProjectBackup(f.project.id));
    assert.deepEqual(rows(restored), expected);
    assert.equal(target.getBookIssueReviewProgress(f.project.id, f.run.id).assessedIssues, 1);
    assert.equal(target.getBookIssueReviewProgress(f.project.id, f.run.id).navigationRequests, 1);
    assert.equal(target.listBookReviewRequests(f.project.id, f.task.id, { limit: 100 }).items.filter(row => row.binding.version === 'book-review-request-v2').length, issueRequests);
    assert.equal(target.listBillingRequests({ bookReviewTaskId: f.task.id }).rows.filter(row => row.subject.stage === 'issue-review').length, issueRequests);
    assert.equal(target.getBookReviewTask(f.project.id, f.task.id).status, 'paused');
    assert.equal(target.getBookReviewRuntime(f.project.id, f.task.id).connectionId, null);
    const finalResult = value.rows.book_review_work_results.find(row => row.scope_id === second.scopeId);
    assert.throws(() => target.saveBookIssueReview(f.lease, finalResult.request_id, assessment(second)));
  }
});
