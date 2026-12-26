import assert from 'node:assert/strict';
import { fixture, metadata, outcome } from './book-review-execution-fixture.mjs';
import { ChapterWorker } from '../../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';
import { submissionBinding } from '../../dist/agent/submission-capture.js';
import { intentSubmission } from './book-intent-fixture.mjs';

/** Actual seeded project/parent. Only the model choices below are scripted. */
export function writingFixture(t, options = {}) {
  const budget = options.budget ?? { maxRequests: 200, unknownUsagePolicy: 'allow-with-request-cap' };
  const f = fixture(t, budget, true); f.store.cancelBookReviewTask(f.project.id, f.task.id); f.actual = [];
  f.parent = f.store.createBookCompletion(f.project.id, { requestId: options.requestId ?? 'write-to-book', connectionId: metadata.connectionId,
    budget, maxRepairRounds: 2, maxNoProgressRounds: 1,
    goal: { kind: 'write-to-book', initialChapters: 1, maxWritingBatches: 3, maxBatchChapters: 2, ...options.goal } });
  f.refresh = () => (f.parent = f.store.getBookCompletion(f.project.id, f.parent.id));
  f.advance = () => { const parent = f.refresh(); return f.parent = f.store.advanceBookCompletion(f.project.id, parent.id, { fence: parent.fence, generation: parent.generation }); };
  f.write = (action = 'continue-writing', options = {}) => {
    const jobId = f.refresh().step.childId;
    const worker = new ChapterWorker(f.store, lease => {
      const provider = new FixtureProvider();
      provider.draft = async context => `第${context.chapter}章。她𠮷在岸边归还钥匙，又把旧信念给弟弟听。`;
      provider.intent = async context => {
        const submission = intentSubmission(context, { action, chapters: action === 'continue-writing' ? options.chapters ?? 1 : null,
          instruction: action === 'continue-writing' ? '写归还钥匙之后的选择；不重复制造新钩子。' : '', ...options.submission });
        const binding = submissionBinding('book-intent', [context]);
        const request = f.store.beginModelRequest(lease, { ...metadata, billing: { ...metadata.billing, activity: { operation: 'book-intent' } } }, { output: binding });
        f.store.recordReceivedModelSubmission(lease, request.id, [{ toolCallId: 'intent-call', toolName: 'submit_book_intent', payload: submission }]);
        f.store.finishModelRequest(lease, request.id, outcome); f.store.closeModelRequestAccounting(lease, request.id); f.store.closeModelRequestOutput(lease, request.id);
        f.actual.push({ context, submission, requestId: request.id }); return submission;
      };
      return provider;
    });
    return worker.run(f.project.id, jobId);
  };
  assert.equal(f.parent.settings.version, 'book-completion-settings-v2');
  return f;
}
