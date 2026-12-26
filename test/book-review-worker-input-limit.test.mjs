import test from 'node:test';
import assert from 'node:assert/strict';
import { sourceFixture } from './helpers/book-source-review-fixture.mjs';
import { metadata, outcome } from './helpers/book-review-execution-fixture.mjs';
import { assessment, rawIssue } from './helpers/book-issue-review-fixture.mjs';
import { BookReviewWorker } from '../dist/book-closure/worker.js';
import { validateBookIssueReviewInput, buildBookIssueReviewPacket } from '../dist/book-closure/issue-review-domain.js';
import { validateModelMetadata } from '../dist/core/model-usage.js';

test('paged issue originals keep a formerly oversized complete worker binding within its unchanged admission limit', async t => {
  // Existing leaf-v1 bounds statements by grapheme clusters. This accepted
  // original has one cluster and 38,800 code points; neither import nor review
  // is allowed to truncate it to make the later request envelope fit.
  const question = '汉' + '\uFE0F'.repeat(38799); let seeded = false;
  const f = sourceFixture(t, { makeFindings(request) {
    if (seeded || request.binding.input.payload.version !== 'book-reading-unit-v1') return [];
    seeded = true; const range = request.binding.input.payload.ranges[0], quote = [...range.text].slice(0, 2).join('');
    return [{ kind: 'other', severity: 'note', statement: question,
      evidence: [{ sourceId: range.candidateId, sourceHash: range.textHash, start: range.start, end: range.start + 2, quote }] }];
  } });
  const input = f.store.prepareNextBookIssueReview(f.lease, f.run.id);
  assert.equal(input.scope.version, 'book-issue-review-scope-v2'); assert.doesNotThrow(() => validateBookIssueReviewInput(input));
  const inputBytes = Buffer.byteLength(JSON.stringify(input)); assert(inputBytes < 120000);
  const pricing = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`r${index}`, 'x'.repeat(index === 11 ? 1500 : 2000)]));
  const descriptor = { ...metadata, billing: { ...metadata.billing, pricing: { source: 'openrouter-models', modelId: metadata.modelId, fetchedAt: 1, pricing } } };
  assert.doesNotThrow(() => validateModelMetadata(descriptor));
  const before = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage;
  // This same accepted original plus pricing metadata exceeded the V1 binding
  // limit. V2 must deliver every original page rather than truncate or reject it.
  f.store.pauseBookReviewLease(f.lease, 'retry-large-input'); f.store.resumeBookReviewTask(f.project.id, f.task.id);
  const seen = [];
  const worker = new BookReviewWorker(f.store, { metadata: descriptor,
    createProvider() { throw new Error('All real leaves were already adopted.'); },
    createIssueProvider(current, hooks) {
      if (!seen.length) assert.deepEqual(current, input);
      return { async assess() {
        const requestId = await hooks.beforeRequest(), packet = buildBookIssueReviewPacket(current), submission = assessment(current);
        await hooks.recordDelivery(requestId, packet, { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: packet.text }] }) });
        await hooks.receiveRaw(requestId, rawIssue(submission)); await hooks.afterRequest(requestId, outcome);
        await hooks.closeRequestAccounting(requestId); await hooks.closeRequestOutput(requestId);
        seen.push({ requestId, input: current }); return { requestId, submission };
      }, async drain() {} };
    } });
  const result = await worker.run(f.project.id, f.task.id, new AbortController().signal);
  assert.equal(result.task.status, 'paused'); assert.equal(result.task.reason, 'issue-review-finished');
  assert.equal(result.progress.usage.totalRequests, before.totalRequests + seen.length);
  assert.equal(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).pendingScopeId, null);
  assert.equal(f.store.listBookReviewIssueHeads(f.project.id, f.run.id).items[0].question, question);
  const pages = seen.filter(item => item.input.scope.page?.kind === 'issue-document'); assert(pages.length > 1);
  assert.equal(JSON.parse(pages.map(item => item.input.scope.page.page.text).join('')).question, question);
  const archive = JSON.parse(f.store.exportProjectBackup(f.project.id));
  const bindings = seen.map(item => JSON.parse(archive.rows.book_review_requests.find(row => row.id === item.requestId).binding));
  for (const binding of bindings) assert(Buffer.byteLength(JSON.stringify(binding)) <= 262144);
  for (const item of seen) {
    assert(Buffer.byteLength(JSON.stringify(item.input)) <= 120000);
    assert.equal(f.store.getBillingRequest(item.requestId).status, 'succeeded');
  }
  t.diagnostic(`all ${pages.length} original pages delivered in ${seen.length} paid requests; first input ${inputBytes} bytes; largest immutable binding ${Math.max(...bindings.map(binding => Buffer.byteLength(JSON.stringify(binding))))} bytes`);
});
