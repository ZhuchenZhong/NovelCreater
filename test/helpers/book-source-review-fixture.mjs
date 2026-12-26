import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { NovelStore } from '../../dist/core/store.js';
import { synthesisFixture } from './book-review-synthesis-fixture.mjs';
import { metadata, outcome, deliver } from './book-review-execution-fixture.mjs';

/** Controlled responses still cross the actual Store request, delivery, raw,
 * billing and adoption boundaries. No adopted rows are manufactured. */
export function sourceFixture(t, options = {}) {
  const configuredBudget = options.executionBudget ?? { maxRequests: 200, unknownUsagePolicy: 'allow-with-request-cap' };
  const f = synthesisFixture(t, { makeFindings: () => [], ...options, executionBudget: configuredBudget });
  f.budget = configuredBudget;
  f.run = f.store.beginBookReviewSynthesis(f.lease);
  while (!f.store.importNextBookReviewLeaf(f.lease, f.run.id).done) {}
  f.prepareSource = () => {
    registerSourceCandidates(f);
    return f.store.prepareNextBookSourceReview(f.lease, f.run.id);
  };
  f.beginSource = input => f.store.beginBookSourceReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
  return f;
}

/** Resume the immutable pre-V2 source archive. Tests of older downstream
 * contracts must begin here, not relabel a newly generated V2 source run. */
export function sourceV1Fixture(t) {
  const original = readFileSync(new URL('./book-source-v1-partial-golden.json', import.meta.url), 'utf8');
  const provenance = JSON.parse(readFileSync(new URL('./book-source-v1-partial-golden-provenance.json', import.meta.url), 'utf8'));
  assert.equal(provenance.sourceCommit, 'a50cc796b82a5d190227c5969c2e06fed112523f');
  assert.equal(createHash('sha256').update(original).digest('hex'), provenance.archiveFileSha256);
  const originalArchive = JSON.parse(original);
  assert.equal(originalArchive.schema, 33); assert.equal(originalArchive.hash, provenance.archiveHash);
  const open = () => { const store = new NovelStore(':memory:', { now: () => 10000 }); t.after(() => store.close()); return store; };
  const store = open(), { projectId, taskId, runId } = provenance;
  store.restoreProjectBackup(original, { mode: 'import' });
  assert.deepEqual(store.getBookSourceReviewProgress(projectId, runId), provenance.restoredProgress);
  const task = store.getBookReviewTask(projectId, taskId), budget = store.getBookReviewRuntime(projectId, taskId).policy.budget;
  store.configureBookReviewExecution(projectId, taskId, { connectionId: metadata.connectionId, budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  store.resumeBookReviewTask(projectId, taskId);
  const lease = store.claimBookReviewTask(projectId, taskId);
  const f = { store, open, lease, project: { id: projectId }, task, run: { id: runId }, budget, provenance, originalArchive };
  f.prepareSource = () => {
    registerSourceCandidates(f);
    const input = store.prepareNextBookSourceReview(lease, runId);
    if (input) assert.equal(input.scope.version, 'book-source-review-scope-v1');
    return input;
  };
  f.beginSource = input => store.beginBookSourceReviewRequest(lease, { scopeId: input.scopeId, metadata });
  const pending = f.prepareSource();
  assert.equal(pending.scopeId, provenance.pendingScopeId); assert.equal(pending.scopeHash, provenance.pendingScopeHash);
  f.assertOriginalHistory = () => {
    const current = JSON.parse(store.exportProjectBackup(projectId));
    for (const table of ['book_review_work_scopes', 'book_review_work_results', 'book_review_requests',
      'book_review_deliveries', 'book_review_received_outputs', 'billing_requests']) {
      const key = ['billing_requests', 'book_review_deliveries', 'book_review_received_outputs'].includes(table) ? 'request_id' : 'id';
      for (const row of originalArchive.rows[table]) assert.deepEqual(current.rows[table].find(value => value[key] === row[key]), row);
    }
    assert.equal(current.rows.book_review_work_scopes.filter(row => row.purpose === 'source-register').length, 0);
    assert(current.rows.book_review_work_scopes.filter(row => row.purpose.startsWith('source-'))
      .every(row => JSON.parse(row.payload).version === 'book-source-review-scope-v1'));
    return current;
  };
  f.assertOriginalHistory();
  return f;
}

export function sourceSubmission(input, options = {}) {
  const v2 = input.scope.version === 'book-source-review-scope-v2';
  const retainedCandidateHashes = v2 ? null : [...new Set(input.scope.dependencies.flatMap(dependency => dependency.candidates.map(candidate => candidate.hash)))];
  const inheritedCandidateCount = v2 ? input.scope.candidateSet.count : retainedCandidateHashes.length;
  let unavailable = input.scope.source.requiresPixels || input.scope.dependencies.some(dependency => dependency.status === 'unavailable');
  const candidates = [];
  if (!unavailable && input.scope.purpose === 'source-part' && (options.propose ?? input.scope.source.requiresIssue)) {
    const grant = input.scope.grants.find(grant => /\S/u.test(grant.text));
    if (grant) {
      const points = [...grant.text], offset = points.findIndex(point => /\S/u.test(point)), quote = points.slice(offset, offset + 2).join('');
      candidates.push({ title: '原始来源中的待复核要求', question: '正文如何回应这段来源中的要求？', rationale: '保留实际原文引用，交给后续议题复核。', criterion: 'narrative',
        evidence: [{ grantId: grant.id, start: grant.start + offset, end: grant.start + offset + [...quote].length, quote }] });
    } else unavailable = true;
  }
  if (input.scope.purpose === 'source-classify' && input.scope.source.requiresIssue && !inheritedCandidateCount) unavailable = true;
  return { version: v2 ? 'book-source-review-v2' : 'book-source-review-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, purpose: input.scope.purpose,
    status: unavailable ? 'unavailable' : 'assessed', summary: unavailable ? '来源仍缺少可完成判定的证据。' : '本轮真实来源及依赖已按夹具读取。',
    classification: input.scope.purpose !== 'source-classify' ? null : unavailable ? 'unavailable' : inheritedCandidateCount ? 'issues-linked' : 'context-only',
    ...(v2 ? { candidateSet: input.scope.candidateSet } : { retainedCandidateHashes }), candidates };
}

export const rawSource = submission => ({ protocol: 'openai-completions', terminal: 'tool_calls', text: '',
  toolCalls: [{ id: 'source-call', name: 'submit_book_synthesis', arguments: JSON.stringify(submission) }] });
export function finishSource(f, started, submission) {
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, rawSource(submission));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  return f.store.saveBookSourceReview(f.lease, started.request.id, submission);
}

/** Host registration is separate durable work, never an extra model result or
 * an implicit side effect of preparing the next source request. V1 is a no-op. */
export function registerSourceCandidates(f) {
  let progress;
  do { progress = f.store.registerNextBookSourceCandidates(f.lease, f.run.id); } while (!progress.done);
  return progress;
}

export function drainSources(f, options = {}) {
  let requests = 0;
  for (;;) {
    registerSourceCandidates(f);
    const input = f.store.prepareNextBookSourceReview(f.lease, f.run.id); if (!input) return requests;
    const started = f.store.beginBookSourceReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
    finishSource(f, started, sourceSubmission(input, options)); requests++;
  }
}
