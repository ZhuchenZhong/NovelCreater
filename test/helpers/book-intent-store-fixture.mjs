import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../../dist/core/store.js';
import { ChapterWorker } from '../../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';
import { submissionBinding } from '../../dist/agent/submission-capture.js';

export const intentMetadata = { connectionId: 'book-intent-fixture', modelId: 'fixture-model', protocol: 'openai-completions',
  billing: { source: 'openrouter', mode: 'api', displayName: 'Fixture', revision: 1, activity: { operation: 'book-intent' } } };
export const intentOutcome = { status: 'succeeded', usage: { status: 'known', inputTokens: 100, outputTokens: 50, cachedInputTokens: null, reasoningTokens: null }, errorCode: null };
export function intentSubmission(context, action = 'begin-review') {
  const window = context.intent.windows[0], quote = [...window.text].slice(0, 12).join('');
  return { version: 'book-intent-submission-v1', scopeId: context.intent.scopeId, scopeHash: context.intent.scopeHash, action,
    chapters: action === 'continue-writing' ? 1 : null, instruction: action === 'continue-writing' ? '继续处理信件交还后人物承担的后果。' : '',
    reason: '根据当前已提供正文选择下一项工作，完整审读才能判断成书。',
    evidence: [{ revisionId: window.revisionId, textHash: window.textHash, start: window.start, end: window.start + [...quote].length, quote }],
    limitations: ['有界正文窗口并非全书通读。'] };
}
/** Real Store creation/planning/publication, with a deliberately synthetic
 * writer. Returned owner is in intent phase; no fake database rows are used. */
export async function intentStoreFixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'NovelCreater-intent-store-')), filename = join(directory, 'novel.sqlite'), stores = [];
  const f = { directory, filename, now: 10000, actual: [] };
  f.open = (settings = {}) => { const store = new NovelStore(settings.filename ?? filename, { now: () => f.now, ...settings }); stores.push(store); return store; };
  f.store = f.open(options.storeOptions);
  t.after(() => { for (const store of stores) store.close(); const child = relative(tmpdir(), directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  f.project = f.store.createProject({ title: '从零开始的一本书', genres: ['现实', '悬疑'], brief: '一封错寄的旧信使两位同名者在渡口相见，保留安静的结尾。' });
  f.completion = f.store.createBookCompletion(f.project.id, { requestId: 'zero-to-book', connectionId: intentMetadata.connectionId,
    budget: { maxRequests: 500, unknownUsagePolicy: 'allow-with-request-cap' }, maxRepairRounds: 3, maxNoProgressRounds: 2,
    goal: { kind: 'write-to-book', initialChapters: 1, maxWritingBatches: 5, maxBatchChapters: 3 }, ...options.input });
  f.refresh = () => (f.completion = f.store.getBookCompletion(f.project.id, f.completion.id));
  f.advance = () => { const current = f.refresh(); return (f.completion = f.store.advanceBookCompletion(f.project.id, current.id, { fence: current.fence, generation: current.generation })); };
  f.writeBatch = async () => {
    f.child = f.store.getJob(f.project.id, f.refresh().step.childId);
    const job = await new ChapterWorker(f.store, new FixtureProvider()).run(f.project.id, f.child.id);
    assert.equal(job.phase, 'intent', job.reason); assert.equal(job.status, 'blocked'); assert.equal(job.reason, 'book-intent-provider-unavailable');
    f.store.resumeJob(f.project.id, f.child.id); f.lease = f.store.claimJob(f.project.id, f.child.id);
    f.context = f.store.prepareBookIntent(f.lease); return f.context;
  };
  f.begin = () => f.store.beginModelRequest(f.lease, intentMetadata, { output: submissionBinding('book-intent', [f.context]) });
  f.receive = (request, submission = intentSubmission(f.context)) => {
    f.store.recordReceivedModelSubmission(f.lease, request.id, [{ toolCallId: 'intent-fixture-call', toolName: 'submit_book_intent', payload: submission }]);
    f.store.finishModelRequest(f.lease, request.id, intentOutcome); f.store.closeModelRequestOutput(f.lease, request.id); f.store.closeModelRequestAccounting(f.lease, request.id);
    return submission;
  };
  f.finish = (action = 'begin-review') => { const submission = intentSubmission(f.context, action); f.receive(f.begin(), submission); return f.store.submitBookIntent(f.lease, f.context.intent.scopeId, submission); };
  await f.writeBatch(); return f;
}
