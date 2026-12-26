import { fixture, metadata, outcome, deliver, finish, leaf } from './book-review-execution-fixture.mjs';
import { startAuthorPlanRead } from './plan-read-fixture.mjs';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { NovelStore } from '../../dist/core/store.js';

/** Genuine pre-page issue history for legacy compatibility checks. */
export function issueV1Fixture(t, state = 'completed') {
  const provenance = JSON.parse(readFileSync(new URL('./book-issue-review-v1-golden-provenance.json', import.meta.url), 'utf8'));
  const entry = provenance.archives.find(value => value.state === state); assert(entry);
  const original = readFileSync(new URL(`../../${entry.file}`, import.meta.url), 'utf8');
  assert.equal(createHash('sha256').update(original).digest('hex'), entry.archiveFileSha256);
  const open = () => { const store = new NovelStore(':memory:', { now: () => 10000 }); t.after(() => store.close()); return store; };
  const store = open(), { projectId, taskId, runId } = provenance;
  store.restoreProjectBackup(original, { mode: 'import' });
  const task = store.getBookReviewTask(projectId, taskId), budget = store.getBookReviewRuntime(projectId, taskId).policy.budget;
  store.configureBookReviewExecution(projectId, taskId, { connectionId: metadata.connectionId, budget,
    expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
  store.resumeBookReviewTask(projectId, taskId);
  const lease = store.claimBookReviewTask(projectId, taskId);
  return { store, open, lease, project: { id: projectId }, task, run: { id: runId }, budget, original, provenance };
}

// Test-provider memory contains actual page inputs only. The final citation's
// result identity comes from the next immutable host scope, never this cache.
const pageInputs = new Map();
export function issuePageInput(input) {
  if (input.scope.version === 'book-issue-review-scope-v1') return input;
  const evidence = input.scope.evidenceResult, page = evidence && pageInputs.get(evidence.scopeId);
  assert(page, 'the host evidenceResult must refer to an actual observed issue page'); return page;
}
export function issueGrants(input) { return issuePageInput(input).scope.grants; }

export function prepareIssueDecision(f) {
  for (;;) {
    const input = f.store.prepareNextBookIssueReview(f.lease, f.run.id);
    if (!input || input.scope.version === 'book-issue-review-scope-v1' || input.scope.phase === 'decision') return input;
    finishIssue(f, f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata }), assessment(input));
  }
}

export function issueFixture(t, options = {}) {
  const f = fixture(t, { maxRequests: 100, unknownUsagePolicy: 'allow-with-request-cap' }, true);
  f.project = f.store.createProject({ title: '三封信', genres: ['现实'], brief: '确切跨章回读机制夹具。' });
  const texts = options.texts ?? ['𠮷她答应到岸以后把信交给弟弟。', '风停了，她在船舷旁一直没有说话。', '到了岸上，她终于把旧信交给弟弟。'];
  const job = f.store.createJob(f.project.id, texts.length, { inceptionMode: 'legacy' }), lease = f.store.claimJob(f.project.id, job.id);
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '三封信', intent: '兑现选择。' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '归岸', intent: '归还。' }];
  texts.forEach((_, index) => { const chapter = index + 1; nodes.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: '信', intent: '作出选择', targetCharacters: 1000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '船', intent: '继续', storyTime: chapter,
      actors: [], viewpoint: null, intendedChange: '变化', requiredMemoryIds: [] }); });
  const plan = { nodes, links: [], expectedRevision: null, baseCanonRevision: 0 };
  f.store.savePlan(lease, plan, startAuthorPlanRead(f.store, lease, plan).id);
  for (const text of texts) {
    const run = f.store.getRunSnapshot(f.project.id, job.id), context = f.store.compileChapterContext(lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } });
    const candidate = f.store.saveCandidate(lease, { text, contextId: context.id, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
    for (const kind of ['continuity', 'state']) f.store.recordCheck(lease, { projectId: f.project.id, candidateId: candidate.id, kind, status: 'pass', issues: [],
      textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash, summary: '机制夹具',
      ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
    f.store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id });
  }
  f.task = f.store.createBookReviewTask(f.project.id, { requestId: 'issues', readingLimits: options.readingLimits ?? { maxTextCodePoints: 80, maxPayloadCodePoints: 4000, maxPayloadBytes: 16000, maxRanges: 1 } });
  f.budget = options.budget ?? { maxRequests: 100, unknownUsagePolicy: 'allow-with-request-cap' };
  f.store.configureBookReviewExecution(f.project.id, f.task.id, { budget: f.budget, connectionId: metadata.connectionId, expectedFence: f.task.fence, restorationGeneration: f.task.restorationGeneration });
  f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  f.units = f.store.listBookReviewUnits(f.project.id, f.task.id, { limit: 100 }).items;
  for (const unit of f.units) {
    const read = f.store.retrieveBookReviewUnit(f.lease, { callId: unit.id, unitId: unit.id });
    const started = f.store.beginBookReviewRequest(f.lease, { readId: read.receipt.id, metadata });
    const first = started.request.binding.input.payload.ranges?.[0], findings = first?.chapter === 1 ? [{ kind: 'reader-promise', severity: 'concern',
      statement: '到岸后，她是否把信交给弟弟？', evidence: [{ sourceId: first.candidateId, sourceHash: first.textHash, start: first.start, end: first.end, quote: first.text }] }] : [];
    finish(f, started, leaf(started.request, { findings }));
  }
  f.run = f.store.beginBookReviewSynthesis(f.lease);
  while (!f.store.importNextBookReviewLeaf(f.lease, f.run.id).done) {}
  f.beginIssue = input => f.store.beginBookIssueReviewRequest(f.lease, { scopeId: input.scopeId, metadata });
  f.preparePage = () => f.store.prepareNextBookIssueReview(f.lease, f.run.id);
  f.prepare = () => prepareIssueDecision(f);
  t.after(() => { for (const [key, input] of pageInputs) if (input.scope.taskId === f.task.id) pageInputs.delete(key); });
  return f;
}
export function assessment(input, extra = {}) {
  const v2 = input.scope.version === 'book-issue-review-scope-v2';
  if (v2 && input.scope.phase !== 'decision') {
    pageInputs.set(input.scopeId, structuredClone(input));
    return { version: 'book-issue-review-v2', scopeId: input.scopeId, scopeHash: input.scopeHash, action: 'page', status: 'ready', summary: '本页完整内容已按受控夹具检查。', ...extra };
  }
  const grant = issueGrants(input)[0]; assert(grant);
  const value = { version: v2 ? 'book-issue-review-v2' : 'book-issue-review-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, action: 'assess', disposition: 'open',
    rationale: '现有引用不足以认定履行。', evidence: [{ grantId: grant.id, start: grant.start, end: grant.start + 2, quote: [...grant.text].slice(0, 2).join('') }], ...extra };
  if (v2) {
    const evidence = input.scope.evidenceResult;
    value.evidence = value.evidence.map(item => ({ scopeId: evidence.scopeId, resultId: evidence.resultId, resultHash: evidence.resultHash, ...item }));
  }
  return value;
}
export const navigation = (input, action, payload) => ({ version: input.scope.version === 'book-issue-review-scope-v2' ? 'book-issue-review-v2' : 'book-issue-review-v1',
  scopeId: input.scopeId, scopeHash: input.scopeHash, action, ...payload });
export const rawIssue = submission => ({ protocol: 'openai-completions', terminal: 'tool_calls', text: '',
  toolCalls: [{ id: 'issue-call', name: 'submit_book_issue_review', arguments: JSON.stringify(submission) }] });
export function finishIssue(f, started, submission) {
  deliver(f, started); f.store.recordReceivedBookReviewOutput(started.ticket, rawIssue(submission));
  f.store.settleBookReviewRequest(started.ticket, outcome); f.store.closeBookReviewRequest(started.ticket);
  const result = f.store.saveBookIssueReview(f.lease, started.request.id, submission);
  if (submission.version === 'book-issue-review-v2' && submission.action === 'page')
    pageInputs.set(started.request.binding.input.scopeId, structuredClone(started.request.binding.input));
  return result;
}
