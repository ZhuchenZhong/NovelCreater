import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { FixtureProvider } from '../dist/agent/fixture-provider.js';
import { submissionBinding } from '../dist/agent/submission-capture.js';
import { writingTransport } from './helpers/writing-session-transport.mjs';

function fixture(t, source, unknownUsagePolicy = 'stop') {
  const directory = mkdtempSync(join(tmpdir(), 'NovelCreater-intent-session-'));
  const store = new NovelStore(join(directory, 'novels.sqlite'));
  t.after(() => { store.close(); const child = relative(tmpdir(), directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  const project = store.createProject({ title: '两批之间的意向', brief: '两位同名者在渡口澄清一封信的误会，允许安静结尾。', genres: ['关系', '悬疑'] });
  const connectionId = `${source === 'api' ? 'writing' : source}-intent`;
  const task = store.createBookCompletion(project.id, { requestId: `initial-${source}`, connectionId,
    budget: { maxRequests: 300, unknownUsagePolicy }, maxRepairRounds: 3, maxNoProgressRounds: 2,
    goal: { kind: 'write-to-book', initialChapters: 1, maxWritingBatches: 3, maxBatchChapters: 2 } });
  return { store, project, task, connectionId,
    refresh: () => store.getBookCompletion(project.id, task.id),
    advance() { const current = this.refresh(); return store.advanceBookCompletion(project.id, task.id, { fence: current.fence, generation: current.generation }); } };
}
function intent(context, action) {
  const window = context.intent.windows[0], quote = [...window.text].slice(0, 12).join('');
  return { version: 'book-intent-submission-v1', scopeId: context.intent.scopeId, scopeHash: context.intent.scopeHash,
    action, chapters: action === 'continue-writing' ? 1 : null,
    instruction: action === 'continue-writing' ? '让人物面对前一章选择的后果，不以凑章数收尾。' : '',
    reason: '本地机制夹具只决定下一步工作，不声明文学质量或全书完成。',
    evidence: [{ revisionId: window.revisionId, textHash: window.textHash, start: window.start, end: window.start + [...quote].length, quote }],
    limitations: ['只读取宿主提供的正文窗口，完整审读尚未执行。'] };
}
function answer(f, action, observe = () => {}) {
  const provider = new FixtureProvider(), signal = new AbortController().signal;
  return async payload => {
    await observe(payload);
    const { context, operation, candidate, kind } = payload;
    if (operation === 'book-intent') {
      const child = f.store.getJob(f.project.id, f.refresh().step.childId);
      assert.equal(child.phase, 'intent'); assert.equal(child.status, 'running');
      assert.equal(child.completedChapters, child.targetChapters); assert.equal(child.candidateId, null);
      assert.equal(f.store.listAccepted(f.project.id).length, context.intent.basis.accepted.chapterCount);
      assert.equal(context.bookRepair, undefined); assert.equal(payload.extensions, undefined);
      return { name: 'submit_book_intent', args: intent(context, action) };
    }
    if (operation === 'design') return { name: 'submit_design', args: await provider.design(context, signal) };
    if (operation === 'plan') return { name: 'submit_plan', args: await provider.plan(context, signal) };
    if (operation === 'replan') return { name: 'submit_replan', args: await provider.replan(context, signal) };
    if (operation === 'draft') return { name: 'submit_text', args: { text: `第${context.chapter}章。她将旧信交给渡口的守门人，留下等一句迟来的解释。` } };
    if (operation === 'review') return { name: 'submit_review', args: { status: 'pass', issues: [], summary: '离线机制检查，不代表文学质量。',
      ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) } };
    assert.fail(`Unexpected operation ${operation} for ${candidate?.id}`);
  };
}

for (const source of ['api', 'chatgpt', 'copilot']) test(`${source} keeps the published last chapter active for a bound intent, then continues a second batch and requests full review`, { timeout: 90000 }, async t => {
  const f = fixture(t, source), initial = f.task.step.childId;
  const first = await writingTransport(t, source, f.store, answer(f, 'continue-writing'), { connectionId: f.connectionId });
  const result = await first.session.worker.run(f.project.id, initial); await first.session.drain(); first.verify();
  assert.equal(result.status, 'completed', result.reason);
  const intents = first.payloads.filter(payload => payload.operation === 'book-intent'); assert.equal(intents.length, 1);
  assert.equal(first.payloads.filter(payload => payload.operation === 'design').length, 4);
  assert.equal(first.payloads.filter(payload => payload.operation === 'draft').length, 1);
  const opening = first.payloads.find(payload => payload.operation === 'draft').context.bookWriting;
  assert.equal(opening.source, null); assert.equal(opening.instruction, null); assert.equal(opening.completionTaskId, f.task.id);
  const saved = f.store.getBookIntentResult(f.project.id, initial); assert(saved); assert.equal(saved.submission.action, 'continue-writing');
  const receipt = f.store.getReceivedModelSubmission(f.project.id, saved.receivedSubmissionId);
  assert.equal(receipt.operation, 'book-intent'); assert.deepEqual(receipt.binding, submissionBinding('book-intent', [intents[0].context]));
  assert.deepEqual(receipt.calls[0].payload, saved.submission);
  const intentRequests = f.store.listModelRequests(f.project.id, initial).filter(request => request.phase === 'intent');
  assert.equal(intentRequests.length, 2); assert(intentRequests.every(request => request.candidateId === null && request.billing.activity.operation === 'book-intent'));
  for (const request of intentRequests) assert.equal(f.store.getBillingRequest(request.id).activity.operation, 'book-intent');
  assert.equal(f.refresh().status, 'running');
  const next = f.advance(); assert.equal(next.step.kind, 'write'); assert.equal(next.step.payload.purpose, 'continue-write');
  const second = await writingTransport(t, source, f.store, answer(f, 'begin-review', payload => {
    if (payload.operation === 'book-intent') return;
    const writing = payload.context.bookWriting;
    assert.equal(writing.completionTaskId, f.task.id); assert.equal(writing.stepId, next.step.id);
    assert.equal(writing.instruction, saved.submission.instruction);
    assert.deepEqual(writing.source, { jobId: initial, resultId: saved.id, resultHash: saved.hash,
      scopeId: saved.scopeId, scopeHash: saved.submission.scopeHash });
  }), { connectionId: f.connectionId });
  const written = await second.session.worker.run(f.project.id, next.step.childId); await second.session.drain(); second.verify();
  assert.equal(written.status, 'completed', written.reason);
  assert.equal(second.payloads.filter(payload => payload.operation === 'draft').length, 1);
  assert.equal(second.payloads.some(payload => payload.operation === 'design'), false);
  assert.equal(f.store.listAccepted(f.project.id).length, 2);
  const reviewed = f.advance(); assert.equal(reviewed.step.kind, 'review'); assert.equal(reviewed.status, 'running');
  assert.equal(reviewed.usage.totalRequests, first.requests.length + second.requests.length);
  assert.equal(f.store.getBookReviewTask(f.project.id, reviewed.step.childId).status, 'queued');
});

test('intent cancellation after publication resumes the same child without another draft or reset usage', { timeout: 60000 }, async t => {
  const f = fixture(t, 'api', 'allow-with-request-cap'), childId = f.task.step.childId, stop = new AbortController();
  let entered; const waiting = new Promise(resolve => { entered = resolve; });
  let release; const held = new Promise(resolve => { release = resolve; });
  t.after(() => { stop.abort(); release(); });
  const remote = await writingTransport(t, 'api', f.store, answer(f, 'begin-review', async payload => {
    if (payload.operation === 'book-intent') { entered(); await held; }
  }), { connectionId: f.connectionId });
  const running = remote.session.worker.run(f.project.id, childId, { signal: stop.signal });
  await Promise.race([waiting, running.then(result => assert.fail(`Writing stopped before intent: ${result.reason}`))]);
  const published = f.store.listAccepted(f.project.id); assert.equal(published.length, 1);
  stop.abort(); const stopped = await running; release(); await remote.session.drain();
  assert.equal(stopped.status, 'paused'); assert.equal(stopped.phase, 'intent');
  assert.equal(f.store.getBookIntentResult(f.project.id, childId), null);
  const usage = f.store.getModelUsage(f.project.id, childId).totalRequests;
  f.store.prepareJobResume(f.project.id, childId);
  const resumed = await writingTransport(t, 'api', f.store, answer(f, 'begin-review'), { connectionId: f.connectionId });
  const result = await resumed.session.worker.run(f.project.id, childId); await resumed.session.drain(); resumed.verify();
  assert.equal(result.status, 'completed', result.reason); assert.deepEqual(f.store.listAccepted(f.project.id), published);
  assert.deepEqual(resumed.payloads.map(payload => payload.operation), ['book-intent']);
  assert.equal(f.store.getModelUsage(f.project.id, childId).totalRequests, usage + resumed.requests.length);
  assert.equal(f.advance().step.kind, 'review');
});
