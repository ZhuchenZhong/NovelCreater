import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { NovelStore } from '../dist/core/store.js';
import { stable } from '../dist/canon/search.js';
import { structureRepairTargetDocument } from '../dist/book-closure/book-structure-repair-context.js';
import { receiveWork } from './helpers/book-repair-work-fixture.mjs';

// Actual 6987a34 run of the loopback split fixture, exported immediately after
// its first paid, unavailable whole-candidate verification (45 billed requests).
const oldText = gunzipSync(readFileSync(new URL('./helpers/book-structure-target-v1-archive56.json.gz', import.meta.url))).toString('utf8');
const old = JSON.parse(oldText);
const oldScopes = old.rows.book_repair_work_scopes.map(row => ({ passId: row.pass_id, scope: JSON.parse(row.payload) }));
const targetScope = oldScopes.find(item => item.scope.assignment.targetIdentity.role === 'repair-target').scope;
const targetDocument = JSON.parse(targetScope.document.page.text);

test('a paid archive56 writer restores its original target pages and retries the same candidate under its frozen recipe', { timeout: 120000 }, t => {
  const store = new NovelStore(':memory:', { now: () => 20000 }); t.after(() => store.close());
  assert.equal(old.schema, 56); assert.equal(old.rows.billing_requests.length, 45);
  const projectId = old.projectId, { jobId, repair } = targetScope.parent;
  assert.equal(repair.structure.targetDocumentVersion, undefined);
  store.restoreProjectBackup(oldText, { mode: 'import' });
  const migrated = JSON.parse(store.exportProjectBackup(projectId)); assert.equal(migrated.schema, 57);
  for (const table of ['book_completion_steps', 'book_completion_anchors', 'book_repair_work_passes', 'book_repair_work_scopes',
    'book_repair_work_results', 'book_repair_work_requests', 'book_repair_work_deliveries', 'book_repair_work_received_outputs', 'billing_requests'])
    assert.deepEqual(migrated.rows[table], old.rows[table], table);
  const metadata = JSON.parse(old.rows.book_repair_work_requests[0].binding).metadata;
  store.configureRestoredJob(projectId, jobId, { expectedFence: store.getJob(projectId, jobId).fence, connectionId: metadata.connectionId, mcpBindings: [] });
  const retry = store.getBookCompletionVerificationRetry(projectId, repair.completionTaskId); assert(retry?.available, retry?.reason);
  store.retryBookCompletionVerification(projectId, repair.completionTaskId, retry.expected);
  assert.equal(store.getBookCompletion(projectId, repair.completionTaskId).usage.totalRequests, 45);
  store.resumeJob(projectId, jobId); const lease = store.claimJob(projectId, jobId);
  const pass = store.getLatestBookRepairWork(projectId, jobId, retry.chapter, 'verify'); assert.equal(pass.attempt, 1);
  const prior = oldScopes.filter(item => item.passId === retry.expected.previousPassId);
  assert(prior.some(item => item.scope.assignment.targetIdentity.role === 'repair-target'));
  for (const { scope } of prior) {
    const input = store.prepareNextBookRepairWork(lease, pass.id);
    assert.equal(input.scope.currentCandidateId, retry.candidateId); assert.deepEqual(input.scope.parent, scope.parent);
    assert.deepEqual(input.scope.document, scope.document);
    const paid = receiveWork({ store, lease, workMetadata: metadata }, input);
    store.saveBookRepairWork(lease, paid.requestId, paid.submission);
  }
  assert.equal(store.prepareNextBookRepairWork(lease, pass.id), null);
  assert.equal(store.getBookRepairWorkProgress(projectId, pass.id).status, 'satisfied');
  assert.equal(store.getBookCompletion(projectId, repair.completionTaskId).usage.totalRequests, 45 + prior.length);
});

test('target input across hundreds of chapters grows with local instructions and retains the real problem and its two neighboring handoffs', t => {
  const { target, disposition } = targetDocument, checkpointHash = targetScope.parent.repair.planning.checkpointHash;
  const sample = n => {
    const outputs = Array.from({ length: n }, (_, i) => ({ ...disposition.outputs[0], chapter: i + 1, nodeId: `node-${i + 1}`,
      instruction: `第${i + 1}章独有的交接要求：𠮷沿河追查旧信。`, criteria: [`第${i + 1}章须保留的独立证据。`] }));
    const planned = { ...disposition, outputs: outputs.toReversed() };
    const sizes = [undefined, 2].map(version => {
      let codePoints = 0, bytes = 0;
      for (const work of outputs) {
        const document = structureRepairTargetDocument(target, work, planned, checkpointHash, version);
        const text = stable(document); codePoints += [...text].length; bytes += Buffer.byteLength(text);
        if (version === 2) {
          assert.deepEqual(document.target, target); assert.deepEqual(document.assignment, work);
          assert.equal(document.plan.checkpointHash, checkpointHash); assert.equal(document.plan.outputCount, n);
          assert.equal(document.plan.previous?.instruction, outputs[work.chapter - 2]?.instruction);
          assert.equal(document.plan.next?.instruction, outputs[work.chapter]?.instruction);
          assert.equal(document.disposition, undefined);
        }
      }
      return { codePoints, bytes };
    });
    return { chapters: n, legacy: sizes[0], local: sizes[1] };
  };
  const small = sample(50), large = sample(400);
  assert(large.local.bytes < large.legacy.bytes / 5);
  assert(large.local.bytes < small.local.bytes * 10 && large.legacy.bytes > small.legacy.bytes * 25);
  t.diagnostic(JSON.stringify({ canonicalTargetDocumentsPerPass: [small, large] }));
});
