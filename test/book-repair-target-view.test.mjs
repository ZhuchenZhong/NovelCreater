import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NovelStore } from '../dist/core/store.js';
import { ChapterWorker } from '../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { completionFixture, completionResponse } from './helpers/book-completion-fixture.mjs';
import { createWorkFixture, runControlledWriter } from './helpers/book-repair-work-fixture.mjs';
import { metadata, outcome, deliver, code } from './helpers/book-review-execution-fixture.mjs';
import { ConnectionStore } from '../dist/app/connection-store.js';
import { startWorkbench } from '../dist/app/server.js';

const bindingOf = snapshot => ({ runId: snapshot.runId, finalResultId: snapshot.finalResultId, targetSetHash: snapshot.targetSetHash });
function receivePlan(f, input, unavailable = false) {
  const started = f.store.beginBookRepairPlanningRequest(f.lease, { scopeId: input.scopeId, metadata });
  const { submission } = completionResponse(input);
  if (unavailable) { submission.status = 'unavailable'; submission.actions = []; }
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, { protocol: 'openai-completions', terminal: 'tool_calls', text: '',
    toolCalls: [{ id: 'target-view-plan', name: 'submit_book_synthesis', arguments: JSON.stringify(submission) }] });
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  f.store.saveBookRepairPlanning(f.lease, started.request.id, submission);
}
function resumeReview(f) {
  const current = f.store.getBookReviewTask(f.project.id, f.reviewId);
  f.store.configureBookReviewExecution(f.project.id, f.reviewId, { connectionId: metadata.connectionId, budget: f.budget,
    expectedFence: current.fence, restorationGeneration: current.restorationGeneration });
  f.store.resumeBookReviewTask(f.project.id, f.reviewId); f.lease = f.store.claimBookReviewTask(f.project.id, f.reviewId);
}

test('read-only target HTTP preserves final-new producers, long fields, evidence, partial planning and immutable pagination through restore', { timeout: 120000 }, async t => {
  let early = false, finding = false;
  const detail = `共同问题：${'\n'.repeat(3500)}完整意见末尾𠮷。`, question = `完整问题：${'问'.repeat(1600)}QUESTION-END𠮷。`;
  const concern = { title: '同文不同来源', detail, repair: 'revise', evidence: [] };
  const f = await completionFixture(t, { planning: false, advance: false,
    makeFindings(input) {
      const range = input.payload.ranges?.[0]; if (finding || !range) return []; finding = true;
      return [{ kind: 'reader-promise', severity: 'concern', statement: question,
        evidence: [{ sourceId: range.candidateId, sourceHash: range.textHash, start: range.start, end: range.start + 2, quote: [...range.text].slice(0, 2).join('') }] }];
    },
    changeSubmission(value, input) {
      if (!early && input.scope.documentPage) { early = true; value.verdict = 'needs-revision'; value.concerns = [structuredClone(concern)]; }
      if (input.scope.purpose === 'book-final') value.concerns = [structuredClone(concern)];
    } });
  assert(early);
  const owner = { kind: 'review', id: f.reviewId }, first = f.store.listBookRepairTargets(f.project.id, owner, { limit: 1 });
  const binding = bindingOf(first.snapshot), all = [...first.items]; let offset = first.nextOffset;
  while (offset !== null) { const page = f.store.listBookRepairTargets(f.project.id, owner, { binding, offset, limit: 1 }); all.push(...page.items); offset = page.nextOffset; }
  assert.equal(all.length, first.total); assert.equal(first.issueCount, 1); assert.equal(first.concernCount, 2);
  const concerns = all.filter(item => item.kind === 'concern');
  assert.equal(concerns[0].identity.hash, concerns[1].identity.hash); assert.notEqual(concerns[0].identity.resultId, concerns[1].identity.resultId);
  assert(concerns.some(item => item.identity.resultId === binding.finalResultId), 'the final response new concern belongs to the complete catalog');
  const issue = all.find(item => item.kind === 'issue');
  for (const [target, field, expected] of [[concerns.at(-1), 'detail', detail], [issue, 'question', question]]) {
    let text = '', at = 0;
    do { const part = f.store.readBookRepairTargetField(f.project.id, owner, target.targetIndex, { binding, field, offset: at, limit: 1000 }); text += part.text; at = part.nextOffset; } while (at !== null);
    assert.equal(text, expected);
  }
  const issueDetail = f.store.getBookRepairTarget(f.project.id, owner, issue.targetIndex, binding);
  for (const field of ['issueId', 'version', 'previousHash', 'roundRevision', 'supersededBy', 'hash'])
    assert(issueDetail.fields.some(item => item.field === field), `complete issue field ${field}`);
  const quote = issueDetail.fields.find(item => item.field === 'evidence.0.quote'); assert.equal(quote.evidence.chapter, 1);
  assert.equal(f.store.readBookRepairTargetField(f.project.id, owner, issue.targetIndex, { binding, field: quote.field }).text, '𠮷她');
  resumeReview(f);
  let input;
  for (;;) {
    input = f.store.prepareNextBookRepairPlanning(f.lease, f.run.id); assert(input);
    if (input.scope.targetIdentity.kind === 'concern') break;
    receivePlan(f, input);
  }
  assert(input.scope.document.manifest.pageCount > 1); const targetIndex = input.scope.targetIndex;
  receivePlan(f, input);
  assert.equal(f.store.getBookRepairTarget(f.project.id, owner, targetIndex, binding).target.planning.status, 'partial');
  const next = f.store.prepareNextBookRepairPlanning(f.lease, f.run.id); receivePlan(f, next, true);
  f.store.pauseBookReviewLease(f.lease, 'target-view-partial');
  const planned = f.store.listBookRepairTargetPlanning(f.project.id, owner, targetIndex, { binding });
  assert.equal(planned.items[0].status, 'assessed'); assert.equal(planned.items[1].status, 'unavailable');
  assert.equal(f.store.getBookRepairTarget(f.project.id, owner, targetIndex, binding).target.planning.status, 'unavailable');

  const other = f.store.createProject({ title: '另一部小说', genres: ['现实'], brief: '独立项目' });
  const connections = new ConnectionStore(':memory:', { vault: { async protect() { assert.fail('No credentials'); }, async unprotect() { assert.fail('No credentials'); } } });
  const app = await startWorkbench({ store: f.store, connections, port: 0 });
  t.after(async () => { await app.close(); connections.close(); });
  const token = (await (await fetch(app.url + '/api/session')).json()).token;
  const get = async (path, method = 'GET') => { const response = await fetch(app.url + '/api' + path, { method, headers: { 'x-novel-session': token } }); return { status: response.status, value: await response.json() }; };
  const base = `/projects/${f.project.id}/book-reviews/${f.reviewId}/repair-targets`, fixed = new URLSearchParams(binding);
  const before = JSON.parse(f.store.exportProjectBackup(f.project.id)).rows;
  for (const path of ['', `/${targetIndex}?${fixed}`, `/${targetIndex}/planning?${fixed}`, `/${targetIndex}/work?${fixed}`, `/${targetIndex}/field?${fixed}&field=detail&offset=3000&limit=1000`]) {
    const response = await get(base + path); assert.equal(response.status, 200, JSON.stringify(response.value));
    const json = JSON.stringify(response.value); assert(!json.includes('initialScratch')); assert(!json.includes('toolCalls')); assert(!json.includes('ownerFence'));
  }
  for (const suffix of ['?limit=0', '?limit=51', '?offset=-1', '?offset=1', '?limit=1&limit=2', '?unexpected=1', `/${targetIndex}`, `/${targetIndex}?${fixed}&targetSetHash=bad`])
    assert.equal((await get(base + suffix)).status, 400, suffix);
  assert.equal((await get(base, 'POST')).status, 404);
  assert.equal((await get(`/projects/${other.id}/book-reviews/${f.reviewId}/repair-targets`)).status, 404);
  assert.throws(() => f.store.getBookRepairTarget(f.project.id, owner, targetIndex, { ...binding, targetSetHash: '0'.repeat(64) }), code('BOOK_REPAIR_TARGET_CHANGED'));
  assert.deepEqual(JSON.parse(f.store.exportProjectBackup(f.project.id)).rows, before, 'GET never writes requests, fees, scopes, results or any project rows');
  const restored = f.open(); restored.restoreProjectBackup(f.store.exportProjectBackup(f.project.id), { mode: 'import' });
  assert.deepEqual(restored.listBookRepairTargetPlanning(f.project.id, owner, targetIndex, { binding }), planned);
});

test('restored legacy repair keeps its original context and exposes no invented target universe', { timeout: 120000 }, t => {
  const archive = readFileSync(new URL('./helpers/book-repair-v2-completion-golden.json', import.meta.url), 'utf8');
  const p = JSON.parse(readFileSync(new URL('./helpers/book-repair-v2-completion-golden-provenance.json', import.meta.url), 'utf8'));
  const store = new NovelStore(':memory:', { now: () => 10000 }); t.after(() => store.close());
  store.restoreProjectBackup(archive, { mode: 'import' });
  const running = store.resumeBookCompletion(p.projectId, p.completionId);
  const advanced = store.advanceBookCompletion(p.projectId, p.completionId, { fence: running.fence, generation: running.generation });
  const original = store.getJobRepairContext(p.projectId, advanced.step.childId);
  assert.equal(original.version, 'book-completion-repair-v1');
  const before = JSON.parse(store.exportProjectBackup(p.projectId)).rows;
  for (const owner of [{ kind: 'review', id: p.taskId }, { kind: 'completion', id: p.completionId, round: 1 }]) {
    const directory = store.listBookRepairTargets(p.projectId, owner);
    assert.equal(directory.supported, false); assert.equal(directory.reason, 'legacy-review');
    assert.equal(directory.snapshot, null); assert.equal(directory.total, 0); assert.deepEqual(directory.items, []);
  }
  assert.deepEqual(store.getJobRepairContext(p.projectId, advanced.step.childId), original);
  assert.deepEqual(JSON.parse(store.exportProjectBackup(p.projectId)).rows, before);
});

test('fixed repair round shows candidate-specific failed and new successful verification without exposing drafts or confusing publication with final review', { timeout: 120000 }, async t => {
  const f = await createWorkFixture(t, { multiPage: false });
  const owner = { kind: 'completion', id: f.completion.id, round: f.repair.round }, directory = f.store.listBookRepairTargets(f.project.id, owner);
  const binding = bindingOf(directory.snapshot), targetIndex = directory.items[0].targetIndex;
  const pending = f.store.listBookRepairTargetWork(f.project.id, owner, targetIndex, { binding });
  assert.equal(pending.items[0].status, 'pending'); assert.equal(pending.items[0].candidateRole, 'draft');
  assert.equal(pending.selection.round, 1); assert.equal(pending.selection.manuscriptReview, 'not-started');
  const { result, sent } = await runControlledWriter(f, { overrides(input) {
    if (input.scope.stage === 'verify' && input.scope.revisionPass === 0) return { status: 'unresolved', findings: ['必须补足旧信的具体后果。'] };
    if (input.scope.stage === 'apply' && input.scope.revisionPass > 0) return { status: 'changed', revisedText: input.scope.scratch.text + '她把旧信交到弟弟手中，确认他接稳后才松开。' };
    return {};
  } });
  assert.equal(result.status, 'completed', result.reason);
  const initial = sent.find(item => item.input.scope.stage === 'verify' && item.input.scope.revisionPass === 0);
  const latest = sent.find(item => item.input.scope.stage === 'verify' && item.input.scope.revisionPass === 1); assert(initial && latest);
  const view = f.store.listBookRepairTargetWork(f.project.id, owner, targetIndex, { binding });
  const old = view.items.find(item => item.stage === 'verify' && item.revisionPass === 0), current = view.items.find(item => item.stage === 'verify' && item.revisionPass === 1);
  assert.equal(old.candidateId, initial.input.scope.currentCandidateId); assert.equal(old.textHash, initial.input.scope.scratch.textHash);
  assert.equal(old.status, 'unresolved'); assert.deepEqual(old.findings, ['必须补足旧信的具体后果。']); assert.equal(old.isCurrentCandidate, false); assert.equal(old.candidateRole, 'historical');
  assert.equal(current.candidateId, latest.input.scope.currentCandidateId); assert.equal(current.textHash, latest.input.scope.scratch.textHash);
  assert.equal(current.status, 'satisfied'); assert.equal(current.candidateRole, 'published');
  assert.equal(view.selection.sourceCurrent, false); assert.equal(view.selection.manuscriptReview, 'not-started', 'publication alone is not a new whole-book verdict');
  assert.throws(() => f.store.listBookRepairTargets(f.project.id, { ...owner, round: 2 }), code('BOOK_REPAIR_TARGET_NOT_FOUND'));
  const archive = f.store.exportProjectBackup(f.project.id), restored = f.open(); restored.restoreProjectBackup(archive, { mode: 'import' });
  const after = restored.listBookRepairTargetWork(f.project.id, owner, targetIndex, { binding });
  assert.deepEqual(after.items, view.items);
  const published = restored.getAcceptedChapter(f.project.id, 1);
  const laterJob = restored.createRevisionJob(f.project.id, { chapter: 1, expectedCandidateId: published.candidateId,
    instruction: '保留人物选择，将已发布稿件再次修订。', replacementText: published.text + '她从此不再回避这封信。' });
  const later = await new ChapterWorker(restored, new FixtureProvider()).run(f.project.id, laterJob.id);
  assert.equal(later.status, 'completed', later.reason);
  const historical = restored.listBookRepairTargetWork(f.project.id, owner, targetIndex, { binding }).items
    .find(item => item.stage === 'verify' && item.revisionPass === 1);
  assert.equal(historical.candidateRole, 'historical', 'a replaced published revision must not become an unpublished staged draft');
});

test('a legal large unavailable verification remains fully readable inside the independent human response budget', { timeout: 120000 }, async t => {
  const f = await createWorkFixture(t, { multiPage: false });
  const summary = '𠮷'.repeat(3900), findings = Array.from({ length: 16 }, (_, index) => `${index}:${'𠮷'.repeat(1900)}尾`);
  const { result } = await runControlledWriter(f, { overrides(input) {
    return input.scope.stage === 'verify' ? { status: 'unavailable', summary, findings } : {};
  } });
  assert.equal(result.status, 'blocked'); assert.equal(result.reason, 'book-repair-work-unavailable');
  const owner = { kind: 'completion', id: f.completion.id, round: f.repair.round };
  const directory = f.store.listBookRepairTargets(f.project.id, owner), binding = bindingOf(directory.snapshot);
  const before = JSON.parse(f.store.exportProjectBackup(f.project.id)).rows;
  let rows = f.store.listBookRepairTargetWork(f.project.id, owner, 0, { binding });
  const items = [...rows.items];
  while (rows.nextOffset !== null) { rows = f.store.listBookRepairTargetWork(f.project.id, owner, 0, { binding, offset: rows.nextOffset }); items.push(...rows.items); }
  const verification = items.find(item => item.stage === 'verify'); assert(verification);
  assert.equal(verification.summary, summary); assert.deepEqual(verification.findings, findings);
  assert(Buffer.byteLength(JSON.stringify(verification)) > 120000);
  assert(Buffer.byteLength(JSON.stringify(rows)) <= 262144);
  assert.deepEqual(JSON.parse(f.store.exportProjectBackup(f.project.id)).rows, before);
});
