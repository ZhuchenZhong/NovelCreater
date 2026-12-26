import assert from 'node:assert/strict';
import { BookReviewWorker } from '../../dist/book-closure/worker.js';
import { ChapterWorker } from '../../dist/agent/chapter-worker.js';
import { FixtureProvider } from '../../dist/agent/fixture-provider.js';
import { buildBookReviewPacket } from '../../dist/book-closure/leaf-domain.js';
import { buildBookSourceReviewPacket } from '../../dist/book-closure/source-review-domain.js';
import { buildBookIssueReviewPacket } from '../../dist/book-closure/issue-review-domain.js';
import { buildBookAggregateReviewPacket } from '../../dist/book-closure/aggregate-review-domain.js';
import { bookRepairPlanningOperationFor } from '../../dist/agent/book-repair-planning-operation.js';
import { hashNarrativeValue as hash } from '../../dist/narrative/planning.js';
import { fixture, metadata, outcome } from './book-review-execution-fixture.mjs';
import { completionResponse } from './book-completion-fixture.mjs';

/** Only learns identifiers, plan nodes and exact source spans from outgoing
 * planner pages. Scripted decisions prove execution, never literary quality. */
export function completionStructureResponder(mode = 'delete') {
  const catalog = new Map(), documents = new Map();
  return input => {
    const scope = input.scope;
    assert.equal(scope.version, 'book-repair-planning-scope-v2');
    const submit = (action, fields = {}) => ({ version: 'book-repair-planning-v2', scopeId: input.scopeId,
      scopeHash: input.scopeHash, summary: '受控整书结构流程：逐页读取并保持目标、来源及费用归属。', action, ...fields });
    const read = query => submit('read', { query });
    if (mode === 'unavailable') return submit('unavailable', { reason: '受控规划无法证明这一结构调整满足作者要求。' });
    for (const item of scope.catalog?.items ?? []) {
      if (catalog.get(item.id)?.hash !== item.hash) documents.delete(item.id);
      catalog.set(item.id, item);
    }
    if (scope.page) {
      const page = scope.page;
      let doc = documents.get(page.id);
      if (doc?.meta.hash !== page.hash) doc = null;
      doc ??= { meta: page, points: [], complete: false };
      if (page.start < doc.points.length) assert.equal(doc.points.slice(page.start, page.end).join(''), page.text);
      else { assert.equal(page.start, doc.points.length); doc.points.push(...page.text); }
      doc.complete = page.end === page.codePoints;
      documents.set(page.id, doc);
      if (!doc.complete) return scope.phase === 'verification' ? submit('acknowledge')
        : read({ kind: 'document', id: page.id, start: page.end });
    }
    if (scope.phase === 'verification') return submit('verify', {
      verificationId: scope.verificationId, documentHash: scope.page.hash, supported: true,
    });
    if (scope.phase === 'finish') return submit('finish');
    const originals = () => [...documents.values()].filter(doc => doc.meta.kind === 'source')
      .sort((a, b) => Number(a.meta.label.match(/第(\d+)章/u)?.[1]) - Number(b.meta.label.match(/第(\d+)章/u)?.[1]));
    if (scope.phase === 'targets') {
      const outputs = [];
      for (let chapter = scope.action.startChapter; chapter < scope.action.startChapter + scope.progress.outputs; chapter++) {
        const id = `proposal:output:${chapter}`, doc = documents.get(id);
        const value = doc?.complete ? JSON.parse(doc.points.join('')) : null;
        if (!value?.manifestHash) return read({ kind: 'document', id, start: 0 });
        assert.equal(value.output.chapter, chapter); assert.equal(typeof value.outputHash, 'string');
        outputs.push({ chapter, nodeId: value.output.nodeId, outputHash: value.outputHash,
          instruction: '使本章承担完整目标并保留原稿的必要事实。', criteria: ['正文明确呈现人物行动及其结果。'] });
      }
      const required = `target:${scope.targetIndex}`;
      if (scope.page?.id !== required) return read({ kind: 'document', id: required, start: 0 });
      return submit('assign-target', { outputs, deletedSourceIds: mode === 'delete'
        ? originals().filter(doc => Number(doc.meta.label.match(/第(\d+)章/u)?.[1]) >= scope.action.startChapter).map(doc => doc.meta.id.slice(7)) : [] });
    }
    if (scope.catalog?.nextOffset !== null && scope.catalog?.nextOffset !== undefined)
      return read({ kind: 'catalog', offset: scope.catalog.nextOffset });
    const unread = [...catalog.values()].find(item => !['proposal', 'verification'].includes(item.kind) && !documents.get(item.id)?.complete);
    if (unread) return read({ kind: 'document', id: unread.id, start: documents.get(unread.id)?.points.length ?? 0 });
    const nodes = [...documents.values()].filter(doc => doc.meta.kind === 'plan-node').map(doc => JSON.parse(doc.points.join('')));
    const links = [...documents.values()].filter(doc => doc.meta.kind === 'plan-link').map(doc => JSON.parse(doc.points.join('')));
    const source = originals(); assert.equal(source.length, scope.chapterCount);
    if (mode === 'delete') {
      const removedChapters = new Set(nodes.filter(node => node.kind === 'chapter' && node.chapter >= scope.action.startChapter).map(node => node.id));
      const removed = new Set(nodes.filter(node => removedChapters.has(node.id) || removedChapters.has(node.parentId)).map(node => node.id));
      if (!scope.progress.patches) return submit('operations', { patch: { upsertNodes: [],
        removeNodes: nodes.filter(node => removed.has(node.id)).map(node => ({ id: node.id, expectedHash: hash(node) })),
        addLinks: [], removeLinks: links.filter(link => removed.has(link.from) || removed.has(link.to)).map(link => ({ link, expectedHash: hash(link) })),
      } });
      const deleted = source.filter(doc => Number(doc.meta.label.match(/第(\d+)章/u)?.[1]) >= scope.action.startChapter);
      if (scope.progress.deletedSources < deleted.length)
        return submit('delete-source', { revisionId: deleted[scope.progress.deletedSources].meta.id.slice(7) });
      return submit('prepare');
    }
    assert.equal(mode, 'split'); assert.equal(scope.chapterCount, 1); assert.equal(scope.action.startChapter, 1);
    const chapter = nodes.find(node => node.kind === 'chapter' && node.chapter === 1);
    assert(chapter);
    if (!scope.progress.patches) return submit('operations', { patch: { upsertNodes: [
      { node: { id: 'split-second', kind: 'chapter', parentId: chapter.parentId, order: 2, chapter: 2,
        title: '离岸', intent: '承接第一章的选择并呈现后果。', targetCharacters: 1000 }, expectedHash: null },
      { node: { id: 'split-second-scene', kind: 'scene', parentId: 'split-second', order: 0,
        title: '船上', intent: '面对旧信的后果。', storyTime: 2, actors: [], viewpoint: null,
        intendedChange: '开始承担后果。', requiredMemoryIds: [] }, expectedHash: null },
    ], removeNodes: [], addLinks: [], removeLinks: [] } });
    if (scope.progress.outputs < 2) {
      const second = scope.progress.outputs === 1, original = source[0], middle = Math.floor(original.points.length / 2);
      return submit('map-output', { output: { chapter: second ? 2 : 1, nodeId: second ? 'split-second' : chapter.id, seed: 'draft',
        sources: [{ revisionId: original.meta.id.slice(7), textHash: original.meta.hash,
          start: second ? middle : 0, end: second ? original.points.length : middle }] } });
    }
    return submit('prepare');
  };
}

export async function createStructureCompletionFixture(t, options = {}) {
  const budget = options.budget ?? { maxRequests: 300, unknownUsagePolicy: 'allow-with-request-cap' };
  const f = fixture(t, budget, true); f.store.cancelBookReviewTask(f.project.id, f.task.id);
  if ((options.chapters ?? 1) > 1) {
    const provider = new FixtureProvider();
    provider.draft = async context => `第${context.chapter}章旧稿。她在船上把旧信交给弟弟，约好到岸后一起处理留下的账目。`;
    provider.review = async (_context, _candidate, kind) => ({ status: 'pass', issues: [], summary: '用于结构执行验收的已接受前缀。',
      ...(kind === 'state' ? { proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } } : {}) });
    const seed = f.store.createJob(f.project.id, options.chapters - 1, { inceptionMode: 'legacy' });
    const seeded = await new ChapterWorker(f.store, provider).run(f.project.id, seed.id);
    assert.equal(seeded.status, 'completed', seeded.reason);
  }
  f.project = f.store.getProject(f.project.id); f.initial = f.store.listAccepted(f.project.id);
  f.budget = budget; f.actual = []; f.errors = []; f.mode = options.mode ?? 'delete'; f.startChapter = options.startChapter ?? 1;
  f.structureResponse = completionStructureResponder(f.mode);
  f.completion = f.store.createBookCompletion(f.project.id, { requestId: 'completion-structure-fixture', connectionId: metadata.connectionId,
    budget, maxRepairRounds: 3, maxNoProgressRounds: 2 });
  f.reviewId = f.completion.step.childId;
  f.refresh = () => (f.completion = f.store.getBookCompletion(f.project.id, f.completion.id));
  f.advance = () => { const before = f.refresh(); f.completion = f.store.advanceBookCompletion(f.project.id, before.id, { fence: before.fence, generation: before.generation });
    if (f.completion.step?.kind === 'write') { f.child = f.store.getJob(f.project.id, f.completion.step.childId); f.repair = f.store.getJobRepairContext(f.project.id, f.child.id); }
    return f.completion; };
  f.billing = () => f.store.listBillingRequests({ bookCompletionTaskId: f.completion.id, limit: 1 }).summary;
  return f;
}

function packetFor(input) {
  if (!input.scope) return buildBookReviewPacket(input);
  if (input.scope.version.startsWith('book-source-review-scope-')) return buildBookSourceReviewPacket(input);
  if (input.scope.version.startsWith('book-issue-review-scope-')) return buildBookIssueReviewPacket(input);
  if (input.scope.version.startsWith('book-repair-planning-scope-')) return bookRepairPlanningOperationFor(input).buildPacket(input);
  return buildBookAggregateReviewPacket(input);
}

export async function runStructurePlanning(f, options = {}) {
  const taskId = options.taskId ?? f.reviewId;
  if (f.store.getBookReviewTask(f.project.id, taskId).status === 'paused') f.store.resumeBookReviewTask(f.project.id, taskId);
  const create = (_input, hooks) => ({ async assess(input) {
    try {
      const requestId = await hooks.beforeRequest(), packet = packetFor(input);
      const response = input.scope?.version === 'book-repair-planning-scope-v2'
        ? { toolName: 'submit_book_synthesis', submission: f.structureResponse(input) }
        : completionResponse(input, { action: { kind: 'structure', startChapter: f.startChapter }, createConcern: taskId === f.reviewId });
      await hooks.recordDelivery(requestId, packet, { protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: packet.text }] }) });
      await hooks.receiveRaw(requestId, { protocol: 'openai-completions', terminal: 'tool_calls', text: '',
        toolCalls: [{ id: 'completion-structure-fixture-call', name: response.toolName, arguments: JSON.stringify(response.submission) }] });
      await hooks.afterRequest(requestId, outcome); await hooks.closeRequestAccounting(requestId); await hooks.closeRequestOutput(requestId);
      f.actual.push({ requestId, input, ...response }); await options.afterPaid?.(input, response.submission);
      return { requestId, submission: response.submission };
    } catch (error) { f.errors.push(error); throw error; }
  }, async drain() {} });
  const worker = new BookReviewWorker(f.store, { metadata, leaseMs: 300000, createProvider: create, createSourceProvider: create,
    createIssueProvider: create, createAggregateProvider: create, createRepairPlanningProvider: create });
  const result = await worker.run(f.project.id, taskId, options.signal ?? new AbortController().signal);
  assert.deepEqual(f.errors, []);
  f.run = f.store.getBookReviewSynthesis(f.project.id, taskId); f.reviewResult = result; f.refresh();
  return result;
}
