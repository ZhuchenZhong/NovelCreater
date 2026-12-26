import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';
import { NovelStore } from '../../dist/core/store.js';
import { BookCompletionRunner } from '../../dist/app/book-completion-runner.js';
import { BookReviewRunner } from '../../dist/app/book-review-runner.js';
import { JobRunner } from '../../dist/app/job-runner.js';
import { createChatGptBookReviewSession } from '../../dist/agent/book-review-session.js';
import { createApiConnection } from '../../dist/agent/api-connection.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';
import { completionResponse } from './book-completion-fixture.mjs';
import { creationSubmission } from './creation-fixtures.mjs';
import { intentSubmission } from './book-intent-fixture.mjs';
import { assessment, navigation } from './book-issue-review-fixture.mjs';
import { writingTransport } from './writing-session-transport.mjs';
import { workSubmission } from './book-repair-work-fixture.mjs';

export const materialText = '𠮷女主不能失忆。两位同名者在渡口归还钥匙，允许安静的结尾。';
export const originalChapters = ['𠮷她把两封相同封皮的信放在门边，问邮差是否愿意等末班船。',
  '𠮷邮差放下钥匙，替她合上信封。她没有解释，却先走上了渡板。'];
export const repairedChapter = '𠮷她把钥匙交还邮差，先承认自己认错了信，再问他愿不愿意一起核对门牌。邮差接过钥匙，她才踏上渡板。';

/** All model decisions are hand-authored. The actual sessions, tools, workers,
 * scheduler, raw captures, accounting, publication and final gate execute. */
export async function bookWritingChainFixture(t, options = {}) {
  const store = new NovelStore(options.filename ?? ':memory:'), stores = [store];
  const cleanup = { runner: null, writing: null, reviews: null };
  t.after(async () => {
    // Timeout cleanup must stop owners and settle transports before closing DBs.
    try { await cleanup.runner?.close(); }
    finally { try { await cleanup.writing?.close(); }
      finally { try { await cleanup.reviews?.close(); } finally { stores.forEach(value => value.close()); } } }
  });
  const project = store.createProject({ title: '同名者归舟', brief: '以用户设定开书，关系转变通过具体行动完成。', genres: ['现实', '悬疑'] });
  const material = store.saveMaterial(project.id, { filename: '设定.txt', title: '用户的构思', sourceNote: '原创机制测试材料', format: 'txt',
    encoding: 'utf-8', purpose: 'requirement', selected: true, hidden: false, rawBase64: Buffer.from(materialText).toString('base64') });
  const connectionId = `chatgpt-${randomUUID()}`, failures = [], reviewInputs = [], writingRemotes = [], operations = [], firstReviewSnapshots = [];
  const budget = { maxRequests: 1000, unknownUsagePolicy: 'allow-with-request-cap' };
  let parentId, firstReviewId;
  const current = () => store.getBookCompletion(project.id, parentId);
  const auth = { async useAccessToken(_id, operation, signal) { return operation('synthetic-writing-chain-token', signal ?? new AbortController().signal); } };
  const server = createServer((request, response) => { void (async () => {
    try {
      const chunks = []; for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()), user = body.input.find(item => item.role === 'user');
      const content = typeof user.content === 'string' ? user.content : user.content.find(part => part.type === 'input_text' || part.type === 'text').text;
      const input = JSON.parse(content.replace(/^<current_datetime>[^<]+<\/current_datetime>\n\n/u, ''));
      const taskId = input.taskId ?? input.scope.taskId;
      firstReviewId ??= taskId;
      assert.equal(current().step.kind, 'review'); assert.equal(current().status, 'running');
      const first = taskId === firstReviewId;
      if (first) {
        assert.deepEqual(store.listAccepted(project.id).map(row => row.text), originalChapters);
        if (!firstReviewSnapshots.length) firstReviewSnapshots.push(store.listAccepted(project.id));
      } else {
        const revision = store.listJobs(project.id).find(job => job.kind === 'revision');
        assert.equal(revision.status, 'completed'); assert.equal(revision.revision.status, 'published');
        assert.deepEqual(store.listAccepted(project.id).map(row => row.text), [originalChapters[0], repairedChapter]);
        assert.notEqual(store.getAcceptedChapter(project.id, 2).candidateId, firstReviewSnapshots[0][1].candidateId);
      }
      const responseValue = completionResponse(input, { action: 'revision', startChapter: 2, createConcern: first });
      if (!first && input.scope?.version === 'book-issue-review-scope-v2' && input.scope.phase === 'decision') {
        const quote = '把钥匙交还邮差';
        if (input.scope.navigationRound === 0) responseValue.submission = navigation(input, 'search', { query: { query: quote } });
        else {
          const reference = input.scope.evidenceResult;
          const page = reviewInputs.find(value => value.scopeId === reference?.scopeId); assert(page);
          const grant = page.scope.grants.find(value => value.text.includes(quote)); assert(grant);
          assert.equal(page.scope.page.locations.find(value => value.grantId === grant.id)?.chapter, 2);
          assert.equal(grant.sourceId, store.getAcceptedChapter(project.id, 2).candidateId);
          assert.match(grant.text, /先承认自己认错了信/u);
          const start = grant.start + [...grant.text.slice(0, grant.text.indexOf(quote))].length;
          responseValue.submission = assessment(input, { disposition: 'resolved', rationale: '受控测试引用修订后的实际交还行动；仅验证闭环机制，不作文学或全部设定履行的质量结论。',
            evidence: [{ grantId: grant.id, start, end: start + [...quote].length, quote }] });
        }
      }
      if (!first && input.scope?.version === 'book-issue-review-scope-v1') {
        if (input.scope.navigationRound === 0) responseValue.submission = navigation(input, 'search', { query: { query: '把钥匙交还邮差' } });
        else {
          const match = input.scope.navigation.matches[0];
          assert.equal(match.chapter, 2); assert.equal(match.range.candidateId, store.getAcceptedChapter(project.id, 2).candidateId);
          assert.match(match.context.grant.text, /先承认自己认错了信/u);
          responseValue.submission = assessment(input, { disposition: 'resolved', rationale: '受控测试引用修订后的实际交还行动；仅验证闭环机制，不作文学或全部设定履行的质量结论。',
            evidence: [{ grantId: match.context.grant.id, start: match.range.start, end: match.range.end, quote: match.quote }] });
        }
      }
      const { toolName, submission } = responseValue;
      reviewInputs.push(input);
      options.onProgress?.({ phase: 'review', requests: reviewInputs.length, taskId, first,
        scope: input.scope?.version ?? 'book-review-leaf-v1', purpose: input.scope?.purpose,
        units: store.listBookReviewUnits(project.id, taskId, { limit: 1 }).total });
      await options.beforeReviewResponse?.({ input, submission, first, store, project, parent: current() });
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      const emit = value => response.write(`data: ${JSON.stringify(value)}\n\n`), args = JSON.stringify(submission);
      const item = { id: 'fc-review', call_id: 'call-review', type: 'function_call', name: toolName, namespace: 'novel', arguments: '', status: 'in_progress' };
      emit({ type: 'response.created', response: { id: 'review', status: 'in_progress', output: [] } });
      emit({ type: 'response.output_item.added', output_index: 0, item });
      emit({ type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: args });
      emit({ type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: args });
      const final = { ...item, arguments: args, status: 'completed' };
      emit({ type: 'response.output_item.done', output_index: 0, item: final });
      emit({ type: 'response.completed', response: { id: 'review', status: 'completed', output: [final], usage: { input_tokens: 100, output_tokens: 30 } } }); response.end();
    } catch (error) { failures.push(error); if (!response.headersSent) response.writeHead(500); response.end(); }
  })(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  const connections = { get() { assert.fail('Only injected production subscription sessions are used'); } };
  const reviews = new BookReviewRunner(store, connections, { get(id) { assert.equal(id, connectionId); }, async createSession(id) {
    try {
      const session = createChatGptBookReviewSession(store, { id, registrationId: 'oaiapp_writing_chain', modelId: 'fixture-model' }, auth,
        { displayName: '本机空书到成书机制测试', timeoutMs: 10000, createTransport: (profile, key, settings) => createApiConnection({ ...profile, baseUrl }, key, settings) });
      const run = session.worker.run.bind(session.worker);
      session.worker.run = async (...args) => { try { return await run(...args); } catch (error) { failures.push(error); throw error; } };
      return session;
    } catch (error) { failures.push(error); throw error; }
  } });
  cleanup.reviews = reviews;
  const scripted = new FixtureProvider();
  const writing = new JobRunner(store, connections, false, { get(id) { assert.equal(id, connectionId); }, async createSession(id) {
    let intakeContext;
    const remote = await writingTransport(t, 'chatgpt', store, async payload => {
      const parent = current(), job = store.getJob(project.id, parent.step.childId);
      assert.equal(parent.step.kind, 'write'); assert.equal(parent.status, 'running');
      if (!payload.operation) {
        // The next actual model request has received the read_material result.
        assert(intakeContext); assert.equal(payload.result.kind, 'text'); assert.equal(payload.result.text, materialText);
        const span = intakeContext.creation.workItem.spans[0];
        return { name: 'submit_material_intake', args: { workItemId: intakeContext.creation.workItem.id, disposition: 'use', summary: '女主不能失忆，允许安静结尾。',
          reason: '采用用户明确设定。', facts: [{ key: 'memory', text: '女主不能失忆。', authority: 'requirement' }], conflicts: [],
          sourceUses: ['/summary', '/facts/0/text'].map(path => ({ readId: payload.id, source: span.source, textHash: span.textHash,
            start: span.start, end: span.end, quote: materialText, path })) } };
      }
      const { operation, context } = payload;
      operations.push({ operation, stage: context.creation?.stage, jobId: job.id, purpose: parent.step.payload.purpose, context });
      options.onProgress?.({ phase: 'writing', operation, stage: context.creation?.stage, jobId: job.id, purpose: parent.step.payload.purpose });
      await options.beforeWritingResponse?.({ payload, parent, job, store, project });
      if (operation === 'organize') {
        intakeContext = context; const span = context.creation.workItem.spans[0];
        assert.equal(context.creation.workItem.spans.length, 1);
        return { name: 'read_material', args: { source: span.source, offset: span.start, limit: span.end - span.start } };
      }
      if (operation === 'design') {
        assert.equal(store.listAccepted(project.id).length, 0);
        const submission = creationSubmission(context);
        const path = submission.stage === 'direction' ? '/content/selectionReason' : submission.stage === 'foundation' ? '/content/characters/0/role'
          : submission.stage === 'architecture' ? '/content/book/throughline' : '/content/summary';
        submission.sourceUses = context.creation.intake.map(guide => ({ intake: guide.ref, path, rationale: '采用实际已读用户设定。' }));
        return { name: 'submit_design', args: submission };
      }
      if (operation === 'book-intent') {
        assert.equal(job.phase, 'intent'); assert.equal(job.completedChapters, job.targetChapters);
        assert.equal(job.kind, 'append'); assert.equal(context.intent.batch, parent.writingBatches);
        assert.equal(parent.repairRounds, 0);
        assert.equal(store.listAccepted(project.id).length, context.intent.batch);
        return { name: 'submit_book_intent', args: intentSubmission(context, context.intent.batch === 1
          ? { action: 'continue-writing', chapters: 1, instruction: '续写第二章：归还钥匙并交代误认后的选择。' }
          : { action: 'begin-review', chapters: null, instruction: '' }) };
      }
      if (job.kind === 'revision') {
        assert.deepEqual(store.listAccepted(project.id), firstReviewSnapshots[0], 'Staged repair cannot become official review input');
        assert.deepEqual(context.bookRepair, store.getJobRepairContext(project.id, job.id));
        assert.equal(context.bookRepair.round, 1); assert.equal(context.bookRepair.source.taskId, firstReviewId);
        assert.equal(context.bookWriting, undefined);
      } else {
        assert.equal(context.bookRepair, undefined);
        assert.equal(context.bookWriting.batch, parent.writingBatches);
        if (context.bookWriting.batch === 2) assert.equal(context.bookWriting.instruction, '续写第二章：归还钥匙并交代误认后的选择。');
      }
      if (operation === 'plan') return { name: 'submit_plan', args: await scripted.plan(context, new AbortController().signal) };
      if (operation === 'replan') return { name: 'submit_replan', args: await scripted.replan(context, new AbortController().signal) };
      if (operation === 'draft') return { name: 'submit_text', args: { text: job.kind === 'revision' ? repairedChapter : originalChapters[context.chapter - 1] } };
      assert.equal(operation, 'review');
      return { name: 'submit_review', args: { status: 'pass', issues: [], summary: '本机机制复核，不代表文学质量结论。',
        ...(payload.kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) } };
    }, { connectionId: id, async repairWork(input) {
      const parent = current(), job = store.getJob(project.id, parent.step.childId), scope = input.scope;
      assert.equal(parent.step.kind, 'write'); assert.equal(parent.status, 'running');
      assert.equal(job.kind, 'revision'); assert.equal(job.revision.status, 'staging');
      assert.equal(scope.projectId, project.id); assert.equal(scope.jobId, job.id); assert.equal(scope.chapter, 2);
      assert.deepEqual(scope.authorizedRange, { startChapter: 2, endChapter: 2 });
      assert.deepEqual(scope.parent, store.getJobRepairContext(project.id, job.id));
      assert.equal(scope.parent.version, 'book-completion-repair-v2');
      assert.equal(scope.parent.source.taskId, firstReviewId); assert.equal(scope.parent.round, 1);
      assert.deepEqual(store.listAccepted(project.id), firstReviewSnapshots[0], 'Paged repair scratch cannot replace the official manuscript before publication');
      options.onProgress?.({ phase: 'writing', operation: 'repair-work', stage: scope.stage, jobId: job.id,
        targetIndex: scope.assignment.targetIndex, page: scope.document.page.index, purpose: parent.step.payload.purpose });
      if (scope.stage === 'verify') {
        assert.equal(scope.scratch.text, repairedChapter);
        const candidate = store.getCandidate(project.id, scope.currentCandidateId);
        assert.equal(candidate.text, repairedChapter); assert.equal(candidate.textHash, scope.scratch.textHash);
        return workSubmission(input);
      }
      // Each required target/page is independently submitted; later pages may
      // already see the corrected scratch and must not invent another change.
      return workSubmission(input, scope.scratch.text === repairedChapter
        ? { status: 'unchanged' } : { status: 'changed', revisedText: repairedChapter });
    } });
    writingRemotes.push(remote); return remote.session;
  } });
  cleanup.writing = writing;
  const runner = new BookCompletionRunner(store, writing, reviews);
  cleanup.runner = runner;
  const parent = store.createBookCompletion(project.id, { requestId: 'material-to-finished-book', connectionId, budget,
    maxRepairRounds: 2, maxNoProgressRounds: 1, goal: { kind: 'write-to-book', initialChapters: 1, maxWritingBatches: 3, maxBatchChapters: 2 } });
  parentId = parent.id;
  return { store, project, material, connectionId, parent, runner, writing, reviews, reviewInputs, writingRemotes, operations, firstReviewSnapshots,
    current, firstReviewId: () => firstReviewId,
    open() { const opened = new NovelStore(':memory:'); stores.push(opened); return opened; },
    verify() { assert.deepEqual(failures, []); for (const remote of writingRemotes) remote.verify(); } };
}
