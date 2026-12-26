import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, statSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { BOOK_REVIEW_SYNTHESIS_PAGE_MAX_BYTES } from '../dist/book-closure/synthesis-persistence-types.js';
import { synthesisFixture } from './helpers/book-review-synthesis-fixture.mjs';
import { code } from './helpers/book-review-execution-fixture.mjs';

function heads(store, projectId, runId) {
  const result = []; let offset = 0, pageCount = 0, total = null;
  do {
    const page = store.listBookReviewIssueHeads(projectId, runId, { offset, limit: 100 });
    assert(Buffer.byteLength(JSON.stringify(page)) <= BOOK_REVIEW_SYNTHESIS_PAGE_MAX_BYTES);
    if (total === null) total = page.total; else assert.equal(page.total, total);
    assert(page.nextOffset === null || page.nextOffset > offset);
    result.push(...page.items); offset = page.nextOffset; pageCount++;
  } while (offset !== null);
  assert.equal(result.length, total); assert.equal(new Set(result.map(issue => issue.issueId)).size, total);
  return { items: result, pageCount };
}
const size = path => existsSync(path) ? statSync(path).size : 0;

test('17 real prose leaves retain 257 stable issues through each bounded import, pause/reopen/resume and archive replay', { timeout: 20000 }, t => {
  const started = performance.now(), timings = {};
  const text = [...'𠮷她把信放进口袋，登上最后一班船。'.repeat(100)].slice(0, 17 * 80).join('');
  const f = synthesisFixture(t, { sourceText: text,
    readingLimits: { maxTextCodePoints: 80, maxPayloadCodePoints: 4000, maxPayloadBytes: 16000, maxRanges: 2 },
    makeFindings(request) {
      const input = request.binding.input; if (input.payload.version !== 'book-reading-unit-v1') return [];
      const range = input.payload.ranges[0], count = input.unit.ordinal === 16 ? 1 : 16;
      return Array.from({ length: count }, (_, index) => ({ kind: 'reader-promise', severity: index % 2 ? 'concern' : 'note',
        statement: `第 ${input.unit.ordinal + 1} 段的第 ${index + 1} 个问题：信中的承诺在后文如何变化？`,
        evidence: [{ sourceId: range.candidateId, sourceHash: range.textHash, start: range.start,
          end: range.start + 4, quote: [...range.text].slice(0, 4).join('') }] }));
    } });
  timings.initializationMs = performance.now() - started;
  assert.equal(f.units.filter(unit => unit.kind === 'prose').length, 17);
  assert.equal(f.adopted.reduce((sum, leaf) => sum + leaf.assessment.findings.length, 0), 257);
  const expectedQuestions = new Set(f.adopted.flatMap(leaf => leaf.assessment.findings.map(finding => finding.statement)));
  assert.equal(expectedQuestions.size, 257);
  const usageBefore = f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage;
  let tick = performance.now(), run = f.store.beginBookReviewSynthesis(f.lease);
  timings.freezeMs = performance.now() - tick; timings.importMs = 0; timings.restartMs = 0;
  assert.equal(run.findingCount, 257);
  const stable = new Map(); let importedFindings = 0, finalHeads;
  for (let index = 0; index < f.units.length; index++) {
    tick = performance.now(); const imported = f.store.importNextBookReviewLeaf(f.lease, run.id);
    timings.importMs += performance.now() - tick; run = imported.run;
    importedFindings += f.adopted[index].assessment.findings.length;
    assert.equal(imported.issueIds.length, f.adopted[index].assessment.findings.length);
    assert.equal(run.importedLeafCount, index + 1);
    finalHeads = heads(f.store, f.project.id, run.id);
    assert.equal(finalHeads.items.length, importedFindings);
    for (const issue of finalHeads.items) {
      assert(expectedQuestions.has(issue.question)); assert.equal(issue.disposition, 'open'); assert.equal(issue.version, 1);
      if (stable.has(issue.question)) assert.deepEqual(issue, stable.get(issue.question)); else stable.set(issue.question, issue);
    }
    if (index === 7) {
      tick = performance.now(); const priorLease = f.lease, before = structuredClone(finalHeads.items);
      f.store.pauseBookReviewTask(f.project.id, f.task.id, 'scale-restart-check'); f.store.close();
      f.store = f.open({ filename: f.filename });
      assert.equal(f.store.getBookReviewTask(f.project.id, f.task.id).status, 'paused');
      assert.deepEqual(f.store.getBookReviewSynthesis(f.project.id, f.task.id), run);
      assert.deepEqual(heads(f.store, f.project.id, run.id).items, before);
      const resumed = f.store.resumeBookReviewTask(f.project.id, f.task.id);
      f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id, undefined, { fence: resumed.fence, restorationGeneration: resumed.restorationGeneration });
      assert.throws(() => f.store.importNextBookReviewLeaf(priorLease, run.id), code('BOOK_REVIEW_LEASE_LOST'));
      assert.deepEqual(f.store.beginBookReviewSynthesis(f.lease), run);
      timings.restartMs = performance.now() - tick;
    }
  }
  assert.equal(finalHeads.items.length, 257); assert.equal(finalHeads.pageCount, 3); assert.equal(stable.size, 257);
  assert.deepEqual(f.store.getBookReviewExecutionProgress(f.project.id, f.task.id).usage, usageBefore);
  const final = f.store.getBookReviewSynthesisProgress(f.project.id, run.id);
  assert.equal(final.hostImportFinished, true); assert.equal(final.issueCount, 257); assert.equal(final.versionCount, 257);
  assert.equal(final.ledgerRevision, f.units.length);
  assert.deepEqual(f.store.importNextBookReviewLeaf(f.lease, run.id), { run, importedScopeId: null, issueIds: [], done: true });
  tick = performance.now(); const archive = f.store.exportProjectBackup(f.project.id);
  timings.exportMs = performance.now() - tick;
  const target = f.open(); tick = performance.now(); target.restoreProjectBackup(archive, { mode: 'import' });
  timings.replayRestoreMs = performance.now() - tick;
  assert.deepEqual(heads(target, f.project.id, run.id).items, finalHeads.items);
  assert.deepEqual(target.getBookReviewSynthesisProgress(f.project.id, run.id), final);
  f.store.close();
  const databaseBytes = size(f.filename), sidecarBytes = size(`${f.filename}-wal`) + size(`${f.filename}-shm`);
  const report = { ...Object.fromEntries(Object.entries(timings).map(([key, value]) => [key, Math.round(value)])),
    totalMs: Math.round(performance.now() - started), proseLeaves: 17, adoptedLeaves: f.adopted.length, findings: 257,
    headPages: finalHeads.pageCount, databaseBytes, sidecarBytes, archiveBytes: Buffer.byteLength(archive),
    scope: 'Real local persistence/proof mechanism at moderate issue count; no external model call, million-character literature, or 100k-issue performance claim.' };
  t.diagnostic(JSON.stringify(report));
});
