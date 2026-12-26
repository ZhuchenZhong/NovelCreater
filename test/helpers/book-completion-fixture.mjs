import assert from 'node:assert/strict';
import { BookReviewWorker } from '../../dist/book-closure/worker.js';
import { buildBookReviewPacket } from '../../dist/book-closure/leaf-domain.js';
import { buildBookSourceReviewPacket } from '../../dist/book-closure/source-review-domain.js';
import { buildBookIssueReviewPacket } from '../../dist/book-closure/issue-review-domain.js';
import { buildBookAggregateReviewPacket } from '../../dist/book-closure/aggregate-review-domain.js';
import { bookRepairPlanningOperation } from '../../dist/agent/book-repair-planning-operation.js';
import { fixture, leaf, metadata, outcome } from './book-review-execution-fixture.mjs';
import { sourceSubmission } from './book-source-review-fixture.mjs';
import { assessment } from './book-issue-review-fixture.mjs';

/** Real project/one-chapter setup. Its unused independent review is cancelled;
 * all completion proof comes exclusively from the new completion step child. */
export function createCompletionFixture(t, options = {}) {
  const budget = options.budget ?? { maxRequests: 200, unknownUsagePolicy: 'allow-with-request-cap' };
  const f = fixture(t, budget, true); f.store.cancelBookReviewTask(f.project.id, f.task.id); f.oldTask = f.task;
  f.budget = budget;
  f.completion = f.store.createBookCompletion(f.project.id, { requestId: options.requestId ?? 'completion-fixture',
    connectionId: options.connectionId ?? metadata.connectionId, budget, maxRepairRounds: options.maxRepairRounds ?? 3, maxNoProgressRounds: options.maxNoProgressRounds ?? 2 });
  assert.equal(f.completion.step.kind, 'review'); f.reviewId = f.completion.step.childId;
  assert.notEqual(f.reviewId, f.oldTask.id); f.task = f.store.getBookReviewTask(f.project.id, f.reviewId);
  f.actual = [];
  f.refresh = () => (f.completion = f.store.getBookCompletion(f.project.id, f.completion.id));
  f.advance = () => {
    const current = f.refresh(); f.completion = f.store.advanceBookCompletion(f.project.id, current.id, { fence: current.fence, generation: current.generation });
    if (f.completion.step?.kind === 'write') { f.child = f.store.getJob(f.project.id, f.completion.step.childId); f.repair = f.store.getJobRepairContext(f.project.id, f.child.id); }
    return f.completion;
  };
  return f;
}
export function completionResponse(input, options = {}) {
  const scope = input.scope;
  if (scope?.version === 'book-reader-scope-v1') return { toolName: 'submit_book_reader', submission: {
    version: 'book-reader-action-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, action: 'assess',
    assessment: { version: 'book-review-leaf-v1', unitId: scope.unitId, unitHash: scope.unitHash, view: 'reader-sequential',
      status: 'assessed', summary: '受控读者只确认本页实际行为，未提前获知未读后文或作者资料。', findings: [], sourceAssessments: [] } } };
  if (!scope) {
    const normalized = input.unit ? input : { unit: { id: input.unitId, hash: input.unitHash, view: input.view }, payload: input.payload };
    const submission = leaf({ binding: { input: normalized } }, { findings: options.makeFindings?.(normalized) ?? [] });
    const headers = new Set((input.sourceParts ?? input.unit?.inventory?.sourceParts ?? []).filter(part => part.role === 'header').map(part => part.partId));
    for (const source of submission.sourceAssessments) if (headers.has(source.itemId)) source.disposition = 'unavailable';
    return { toolName: 'submit_book_assessment', submission };
  }
  if (['book-source-review-scope-v1', 'book-source-review-scope-v2'].includes(scope.version))
    return { toolName: 'submit_book_synthesis', submission: sourceSubmission(input) };
  if (['book-issue-review-scope-v1', 'book-issue-review-scope-v2'].includes(scope.version)) return { toolName: 'submit_book_issue_review', submission: assessment(input,
    scope.reviewMode === 'unsupported' && (scope.version === 'book-issue-review-scope-v1' || scope.phase === 'decision') ? { disposition: 'unavailable' } : {}) };
  if (scope.version === 'book-repair-planning-scope-v1') {
    const last = scope.document.page.index === scope.document.manifest.pageCount - 1;
    const startChapter = scope.action.kind === 'revision' ? scope.action.startChapter : scope.chapterCount + 1;
    const submission = { version: 'book-repair-planning-v1', scopeId: input.scopeId, scopeHash: input.scopeHash,
      status: scope.previous?.status === 'unavailable' ? 'unavailable' : 'assessed', summary: '逐页保留此项修订目标，并将其分配到授权范围内的正文。',
      actions: last && scope.previous?.status !== 'unavailable' ? [{ startChapter, endChapter: startChapter,
        instruction: '补足此项人物动机与前文铺垫，保留已存在的作者约束。', criteria: ['当前稿中有可核对的动机与行为后果。'] }] : [] };
    options.changePlanningSubmission?.(submission, input);
    return { toolName: 'submit_book_synthesis', submission };
  }
  assert(['book-aggregate-review-scope-v1', 'book-aggregate-review-scope-v2', 'book-aggregate-review-scope-v3', 'book-aggregate-review-scope-v4', 'book-aggregate-review-scope-v5'].includes(scope.version), `Unsupported controlled review fixture scope: ${scope.version}`);
  const v3 = ['book-aggregate-review-scope-v3', 'book-aggregate-review-scope-v4', 'book-aggregate-review-scope-v5'].includes(scope.version);
  const heads = scope.issueHeads.filter(head => ['open', 'unavailable'].includes(head.disposition)).map(({ issueId, version, hash }) => ({ issueId, version, hash }));
  const references = scope.version === 'book-aggregate-review-scope-v2' ? scope.dependencies.flatMap(dependency => dependency.findings)
    .filter(finding => finding.ledgerHash === scope.inputLedgerHash).map(({ issueId, version, hash }) => ({ issueId, version, hash })) : [];
  const existingFindings = [...new Map([...heads, ...references].map(value => [value.issueId, value])).values()];
  const inherited = [...new Set(scope.dependencies.flatMap(dependency => dependency.concerns.map(concern => concern.hash)))];
  const final = scope.purpose === 'book-final', createConcern = final && (options.createConcern ?? true);
  const concerns = createConcern ? [{ title: '人物转变需要铺垫', detail: '从已审读的登船行为回看，缺少她愿意承担旧信后果的具体转变；按完整最终评审意见修订。',
    repair: options.action === 'append' ? 'write' : 'revise', evidence: [] }] : [];
  const problems = createConcern || inherited.length || existingFindings.length || (v3 && scope.targets.count);
  const verdict = final ? (options.verdict ?? (problems ? 'needs-revision' : 'complete'))
    : problems ? 'needs-revision' : scope.sourceAssessments.some(source => source.disposition === 'unavailable') ? 'unavailable' : 'complete';
  const submission = { version: scope.version === 'book-aggregate-review-scope-v5' ? 'book-aggregate-review-v3' : v3 ? 'book-aggregate-review-v2' : 'book-aggregate-review-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, purpose: scope.purpose,
    verdict, summary: '受控完整成书机制评审，不代表实际文学质量认证。', existingFindings, concerns };
  if (final && ['needs-writing', 'needs-revision'].includes(verdict) && options.repairPlan !== false) {
    assert(scope.repairContext, 'completion review final must supply real host repair context');
    const action = typeof options.action === 'object' ? options.action : options.action === 'append'
      ? { kind: 'append', chapters: options.chapters ?? 1 } : { kind: 'revision', startChapter: options.startChapter ?? 1 };
    submission.repairPlan = { version: action.kind === 'structure' ? 'book-repair-plan-v3' : v3 ? 'book-repair-plan-v2' : 'book-repair-plan-v1', action, reason: '根据具体问题选择重写或续写，缺写内容不自动等于追加。',
      instruction: '逐项处理完整绑定的问题：补足登船前面对旧信的动机与后果，保留作者约束；修改后从新的完整稿本重新审读。',
      ...(v3 ? { targets: structuredClone(scope.targets) } : { issues: structuredClone(scope.repairContext.issues), concernHashes: inherited }),
      newConcernIndices: concerns.map((_item, index) => index) };
  }
  options.changeSubmission?.(submission, input);
  return { toolName: final ? 'submit_book_final_review' : 'submit_book_synthesis', submission };
}
function packetFor(input) {
  if (!input.scope) return buildBookReviewPacket(input);
  if (['book-source-review-scope-v1', 'book-source-review-scope-v2'].includes(input.scope.version)) return buildBookSourceReviewPacket(input);
  if (['book-issue-review-scope-v1', 'book-issue-review-scope-v2'].includes(input.scope.version)) return buildBookIssueReviewPacket(input);
  if (input.scope.version === 'book-repair-planning-scope-v1') return bookRepairPlanningOperation.buildPacket(input);
  return buildBookAggregateReviewPacket(input);
}
/** This controlled adapter crosses actual worker admission, delivery, raw,
 * accounting and adoption; it is not a provider connectivity/quality test. */
export function completionReviewWorker(f, options = {}) {
  const create = (_input, hooks) => ({ async assess(input) {
    const requestId = await hooks.beforeRequest(), packet = packetFor(input), response = completionResponse(input, options);
    await hooks.recordDelivery(requestId, packet, { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: packet.text }] }) });
    await hooks.receiveRaw(requestId, { protocol: 'openai-completions', terminal: 'tool_calls', text: '',
      toolCalls: [{ id: 'completion-fixture-call', name: response.toolName, arguments: JSON.stringify(response.submission) }] });
    await hooks.afterRequest(requestId, outcome); await hooks.closeRequestAccounting(requestId); await hooks.closeRequestOutput(requestId);
    f.actual.push({ requestId, input, ...response }); return { requestId, submission: response.submission };
  }, async drain() {} });
  return new BookReviewWorker(f.store, { metadata: options.metadata ?? { ...metadata, connectionId: options.connectionId ?? metadata.connectionId },
    createProvider: create, createSourceProvider: create, createIssueProvider: create, createAggregateProvider: create,
    ...(options.planning === false ? {} : { createRepairPlanningProvider: create }) });
}
export async function completionFixture(t, options = {}) {
  const f = createCompletionFixture(t, options), worker = completionReviewWorker(f, options);
  f.reviewResult = await worker.run(f.project.id, f.reviewId, new AbortController().signal);
  assert.equal(f.reviewResult.task.status, 'paused');
  assert.ok(['book-needs-revision', 'book-needs-writing', 'book-review-passed', 'book-review-unavailable',
    'book-repair-planning-incomplete', 'book-repair-planning-unavailable'].includes(f.reviewResult.task.reason), f.reviewResult.task.reason);
  f.run = f.store.getBookReviewSynthesis(f.project.id, f.reviewId); f.aggregate = f.store.getBookAggregateReviewProgress(f.project.id, f.run.id);
  f.refresh(); if (options.advance !== false) f.advance(); return f;
}
