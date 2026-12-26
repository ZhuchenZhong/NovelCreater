import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { BOOK_REVIEW_SYNTHESIS_PAGE_MAX_BYTES } from '../dist/book-closure/synthesis-persistence-types.js';
import { synthesisFixture } from './helpers/book-review-synthesis-fixture.mjs';
import { assessment, finishIssue } from './helpers/book-issue-review-fixture.mjs';
import { metadata, code } from './helpers/book-review-execution-fixture.mjs';

const size = path => existsSync(path) ? statSync(path).size : 0;
const rounded = value => Math.round(value * 10) / 10;
function allHeads(store, projectId, runId) {
  const items = []; let offset = 0, total = null;
  do {
    const page = store.listBookReviewIssueHeads(projectId, runId, { offset, limit: 100 });
    assert(Buffer.byteLength(JSON.stringify(page)) <= BOOK_REVIEW_SYNTHESIS_PAGE_MAX_BYTES);
    if (total === null) total = page.total; else assert.equal(page.total, total);
    assert(page.nextOffset === null || page.nextOffset > offset);
    items.push(...page.items); offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(items.length, total); assert.equal(new Set(items.map(item => item.issueId)).size, total); return items;
}
function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { meanMs: rounded(values.reduce((sum, value) => sum + value, 0) / values.length),
    p95Ms: rounded(sorted[Math.ceil(sorted.length * 0.95) - 1]), maxMs: rounded(sorted.at(-1)) };
}

test('128 issue decisions and all real page requests preserve every ledger head through pause/reopen and archive replay, with per-round growth measurements', { timeout: 600000 }, t => {
  const startedAt = performance.now(), initialRssBytes = process.memoryUsage().rss, rounds = [], timings = {};
  let sampledPeakRssBytes = initialRssBytes, currentRound = null;
  const sample = () => { sampledPeakRssBytes = Math.max(sampledPeakRssBytes, process.memoryUsage().rss); };
  const executionBudget = { maxRequests: 600, unknownUsagePolicy: 'allow-with-request-cap' };
  const text = [...'𠮷她把信放进口袋，登上最后一班船。'.repeat(100)].slice(0, 17 * 80).join('');
  const f = synthesisFixture(t, { sourceText: text, executionBudget,
    readingLimits: { maxTextCodePoints: 80, maxPayloadCodePoints: 4000, maxPayloadBytes: 16000, maxRanges: 2 },
    makeFindings(request) {
      const input = request.binding.input; if (input.payload.version !== 'book-reading-unit-v1') return [];
      const range = input.payload.ranges[0], count = input.unit.ordinal < 16 ? 8 : 0;
      return Array.from({ length: count }, (_, index) => ({ kind: 'reader-promise', severity: index % 2 ? 'concern' : 'note',
        statement: `第 ${input.unit.ordinal + 1} 段的第 ${index + 1} 个问题：信中的承诺在后文如何变化？`,
        evidence: [{ sourceId: range.candidateId, sourceHash: range.textHash, start: range.start,
          end: range.start + 4, quote: [...range.text].slice(0, 4).join('') }] }));
    } });
  timings.initializationMs = performance.now() - startedAt; sample();
  assert.equal(f.units.filter(unit => unit.kind === 'prose').length, 17);
  assert.equal(f.adopted.reduce((sum, item) => sum + item.assessment.findings.length, 0), 128);
  assert.deepEqual(f.store.getBookReviewRuntime(f.project.id, f.task.id).policy.budget, executionBudget);
  let tick = performance.now(); f.run = f.store.beginBookReviewSynthesis(f.lease);
  while (!f.store.importNextBookReviewLeaf(f.lease, f.run.id).done) {}
  timings.hostImportMs = performance.now() - tick; sample();
  const original = new Map(allHeads(f.store, f.project.id, f.run.id).map(issue => [issue.issueId, issue]));
  assert.equal(original.size, 128);
  let pageRequests = 0;
  const completed = new Map(), requestsBefore = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests;
  // Instrument only the test-facing method; all original Store transactions and
  // delivery/raw/billing operations still execute through finishIssue unchanged.
  const instrumentAdoption = () => {
    const originalSave = f.store.saveBookIssueReview.bind(f.store);
    f.store.saveBookIssueReview = (...args) => {
      const start = performance.now(); const result = originalSave(...args);
      currentRound.adoptMs = performance.now() - start; sample(); return result;
    };
  };
  instrumentAdoption(); tick = performance.now(); const executionStart = tick;
  for (let index = 0; index < 128; index++) {
    currentRound = { ordinal: index + 1 }; tick = performance.now();
    let input = f.store.prepareNextBookIssueReview(f.lease, f.run.id);
    const pagesStarted = performance.now();
    while (input?.scope.version === 'book-issue-review-scope-v2' && input.scope.phase !== 'decision') {
      finishIssue(f, f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata }), assessment(input)); pageRequests++;
      input = f.store.prepareNextBookIssueReview(f.lease, f.run.id);
    }
    currentRound.pagesMs = performance.now() - pagesStarted;
    currentRound.prepareMs = performance.now() - tick; assert(input); sample();
    assert(original.has(input.scope.issue.issueId)); assert(!completed.has(input.scope.issue.issueId));
    assert.equal(input.scope.issue.version, 1); assert.equal(input.scope.issue.hash, original.get(input.scope.issue.issueId).hash);
    tick = performance.now(); const started = f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
    currentRound.beginMs = performance.now() - tick; sample();
    tick = performance.now(); const saved = finishIssue(f, started, assessment(input));
    currentRound.finishMs = performance.now() - tick;
    currentRound.transportAccountingMs = currentRound.finishMs - currentRound.adoptMs;
    currentRound.rssBytes = process.memoryUsage().rss; sample(); rounds.push(currentRound);
    assert.equal(saved.requestId, started.request.id); completed.set(input.scope.issue.issueId, saved);
    assert.equal(f.store.getBookIssueReviewProgress(f.project.id, f.run.id).assessedIssues, index + 1);
    const history = f.store.listBookReviewIssueHistory(f.project.id, f.run.id, input.scope.issue.issueId).items;
    assert.equal(history.length, 2); assert.deepEqual(history[0], original.get(input.scope.issue.issueId)); assert.equal(history[1].version, 2);
    if (index === 63) {
      tick = performance.now(); const previousLease = f.lease, before = allHeads(f.store, f.project.id, f.run.id), runBefore = f.store.getBookReviewSynthesis(f.project.id, f.task.id);
      f.store.pauseBookReviewTask(f.project.id, f.task.id, 'issue-scale-restart'); f.store.close(); f.store = f.open({ filename: f.filename });
      assert.equal(f.store.getBookReviewTask(f.project.id, f.task.id).status, 'paused');
      assert.deepEqual(f.store.getBookReviewSynthesis(f.project.id, f.task.id), runBefore);
      assert.deepEqual(allHeads(f.store, f.project.id, f.run.id), before);
      const resumed = f.store.resumeBookReviewTask(f.project.id, f.task.id);
      f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id, undefined, { fence: resumed.fence, restorationGeneration: resumed.restorationGeneration });
      assert.throws(() => f.store.prepareNextBookIssueReview(previousLease, f.run.id), code('BOOK_REVIEW_LEASE_LOST'));
      instrumentAdoption(); timings.restartMs = performance.now() - tick; sample();
    }
  }
  timings.executionMs = performance.now() - executionStart;
  assert.equal(f.store.prepareNextBookIssueReview(f.lease, f.run.id), null);
  const heads = allHeads(f.store, f.project.id, f.run.id), progress = f.store.getBookIssueReviewProgress(f.project.id, f.run.id);
  assert.equal(heads.length, 128); assert.equal(progress.assessedIssues, 128); assert.equal(progress.navigationRequests, 0); assert.equal(progress.pendingScopeId, null);
  for (const issue of heads) {
    const prior = original.get(issue.issueId); assert(prior); assert.equal(issue.version, 2); assert.equal(issue.previousHash, prior.hash);
    assert.equal(issue.question, prior.question); assert.equal(issue.title, prior.title); assert.equal(issue.origin, prior.origin);
    assert.equal(issue.mandatory, prior.mandatory); assert.equal(issue.disposition, 'open');
  }
  assert.equal(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, requestsBefore + 128 + pageRequests);
  assert.equal(f.store.listBillingRequests({ bookReviewTaskId: f.task.id }).summary.totalRequests, requestsBefore + 128 + pageRequests);
  const ledger = f.store.getBookReviewSynthesisProgress(f.project.id, f.run.id);
  assert.equal(ledger.versionCount, 256); assert.equal(ledger.dispositions.open, 128); assert.equal(ledger.ledgerRevision, f.units.length + 128);
  tick = performance.now(); const archive = f.store.exportProjectBackup(f.project.id);
  timings.exportMs = performance.now() - tick; sample();
  const target = f.open(); tick = performance.now(); target.restoreProjectBackup(archive, { mode: 'import' });
  timings.replayRestoreMs = performance.now() - tick; sample();
  assert.deepEqual(allHeads(target, f.project.id, f.run.id), heads);
  assert.deepEqual(target.getBookIssueReviewProgress(f.project.id, f.run.id), progress);
  assert.deepEqual(target.getBookReviewSynthesisProgress(f.project.id, f.run.id), ledger);
  assert.equal(target.getBookReviewExecutionProgress(f.project.id, f.task.id).usage.totalRequests, requestsBefore + 128 + pageRequests);
  f.store.close(); sample();
  const batches = [];
  for (let offset = 0; offset < rounds.length; offset += 16) {
    const batch = rounds.slice(offset, offset + 16);
    batches.push({ from: offset + 1, to: offset + batch.length, prepare: distribution(batch.map(row => row.prepareMs)),
      begin: distribution(batch.map(row => row.beginMs)), adopt: distribution(batch.map(row => row.adoptMs)),
      transportAccounting: distribution(batch.map(row => row.transportAccountingMs)) });
  }
  const report = { ...Object.fromEntries(Object.entries(timings).map(([key, value]) => [key, rounded(value)])),
    totalMs: rounded(performance.now() - startedAt), proseLeaves: 17, adoptedLeaves: f.adopted.length, issues: 128, issueDecisions: 128, pageRequests, modelRequests: 128 + pageRequests,
    totalTaskRequests: requestsBefore + 128 + pageRequests, initialRssBytes, sampledPeakRssBytes,
    peakRssBytes: Math.max(sampledPeakRssBytes, process.resourceUsage().maxRSS * 1024),
    databaseBytes: size(f.filename), sidecarBytes: size(`${f.filename}-wal`) + size(`${f.filename}-shm`), archiveBytes: Buffer.byteLength(archive),
    batches, rounds: rounds.map(row => Object.fromEntries(Object.entries(row).map(([key, value]) => [key, key.endsWith('Ms') ? rounded(value) : value]))),
    scope: 'Real Store request/delivery/raw/billing/adoption and restore mechanism with controlled local model outputs. No external model, million-character literary quality, or 100k-issue performance claim.' };
  const local = resolve('.local'); mkdirSync(local, { recursive: true });
  writeFileSync(resolve(local, 'book-issue-review-scale-metrics.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  const { rounds: _rounds, ...summary } = report; t.diagnostic(JSON.stringify(summary));
});
