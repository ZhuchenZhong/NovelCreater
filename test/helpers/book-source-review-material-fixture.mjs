import assert from 'node:assert/strict';
import { NovelStore } from '../../dist/core/store.js';
import { expected, sourceDesign } from './image-creation-fixtures.mjs';
import { saveFixturePlan } from './actor-preparation.mjs';
import { metadata, finish, leaf } from './book-review-execution-fixture.mjs';
const left = '作者明确要求：沈澄最终须亲手交还', right = '旧信，并且当面对弟弟说明迟到原因。';
const defaultAuthorText = '景'.repeat(8000 - [...left].length) + left + right;
const chapterThree = '到岸以后，沈澄亲手把旧信交还弟弟，当面说明迟到原因是救助船上的伤者。';

export function sourceMaterialFixture(t, { text = defaultAuthorText } = {}) {
  const stores = [], open = () => { const store = new NovelStore(':memory:', { now: () => 10000 }); stores.push(store); return store; };
  const f = { store: open(), open }; t.after(() => { for (const store of stores) store.close(); });
  f.project = f.store.createProject({ title: '完整作者要求', genres: ['现实', '关系'], brief: '只验证来源与正文的实际流程。' });
  f.material = f.store.saveMaterial(f.project.id, { filename: '作者要求.txt', title: '跨片段的完整作者要求', sourceNote: '用户直接提供的原件。', format: 'txt',
    encoding: 'utf-8', purpose: 'requirement', selected: true, hidden: false, rawBase64: Buffer.from(text).toString('base64') });
  const job = f.store.createJob(f.project.id, 3), lease = f.store.claimJob(f.project.id, job.id, 300000);
  const state = () => f.store.getJobCreation(f.project.id, job.id).state;
  while (state().intake.completed.length < state().intake.workItems.length) {
    f.store.beginMaterialIntake(lease, expected(state())); const context = f.store.getMaterialIntakeContext(lease), sourceUses = [];
    for (const [index, span] of context.creation.workItem.spans.entries()) {
      let offset = span.start, first;
      while (offset < span.end) {
        const read = f.store.readCreationMaterial(lease, context.materialScope.id, `original-${index}-${offset}`, { kind: 'text', source: span.source, offset, limit: span.end - offset });
        first ??= read; offset = read.result.end;
      }
      sourceUses.push({ readId: first.id, source: span.source, textHash: span.textHash, start: span.start, end: span.start + 1,
        quote: [...first.result.text][0], path: '/summary' });
    }
    // Legitimate original intake evidence with intentionally incomplete model
    // interpretation. Closure must recover the requirement from the real source.
    f.store.submitMaterialIntake(lease, expected(state()), context.materialScope.id, { workItemId: context.creation.workItem.id, disposition: 'use',
      summary: '只记录了普通场景背景。', reason: '机制夹具中的旧摘要故意遗漏作者要求。', facts: [], conflicts: [], sourceUses });
  }
  for (let index = 0; index < 4; index++) {
    f.store.beginCreationAttempt(lease, expected(state())); const context = f.store.getCreationContext(f.project.id, job.id);
    f.store.submitCreation(lease, expected(state()), sourceDesign(context));
  }
  f.design = f.store.getRunCreativeDesign(f.project.id, job.id); assert.equal(state().status, 'ready');
  assert.equal(JSON.stringify(f.design.materials).includes("作者明确要求"), false);
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '归还', intent: '说明自己的选择。' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '上岸', intent: '亲手归还。' }];
  for (let chapter = 1; chapter <= 3; chapter++) nodes.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: '旧信', intent: '承担后果', targetCharacters: 1000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '渡口', intent: '相见', storyTime: chapter,
      actors: [], viewpoint: null, intendedChange: '选择', requiredMemoryIds: [] });
  saveFixturePlan(f.store, lease, { nodes, links: [], expectedRevision: null, baseCanonRevision: 0 });
  for (const text of ['沈澄带着未拆的旧信登船。', '天色渐暗，渡船暂时停靠在江心。', chapterThree]) {
    const run = f.store.getRunSnapshot(f.project.id, job.id), context = f.store.compileChapterContext(lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } });
    assert.equal(context.ready, true);
    const candidate = f.store.saveCandidate(lease, { text, contextId: context.id, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
    for (const kind of ['continuity', 'state']) f.store.recordCheck(lease, { projectId: f.project.id, candidateId: candidate.id, kind, status: 'pass', issues: [],
      textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash, summary: '受控机制输出，非文学质量判断。',
      ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
    f.store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id });
  }
  f.task = f.store.createBookReviewTask(f.project.id, { requestId: 'material-source-first',
    readingLimits: { maxTextCodePoints: 80, maxPayloadCodePoints: 16000, maxPayloadBytes: 64000, maxRanges: 1 } });
  f.store.configureBookReviewExecution(f.project.id, f.task.id, { budget: { maxRequests: 500, unknownUsagePolicy: 'allow-with-request-cap' },
    connectionId: metadata.connectionId, expectedFence: f.task.fence, restorationGeneration: f.task.restorationGeneration });
  f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id);
  f.units = []; let offset = 0, total;
  do {
    const page = f.store.listBookReviewUnits(f.project.id, f.task.id, { limit: 100, offset });
    f.units.push(...page.items); total = page.total; offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(f.units.length, total);
  for (const unit of f.units) {
    const read = f.store.retrieveBookReviewUnit(f.lease, { callId: unit.id, unitId: unit.id });
    const started = f.store.beginBookReviewRequest(f.lease, { readId: read.receipt.id, metadata }), output = leaf(started.request);
    if (started.request.binding.input.payload.items) for (const [i, item] of started.request.binding.input.payload.items.entries())
      if (item.kind === 'closure-fragment-header-v1') output.sourceAssessments[i].disposition = 'unavailable';
    finish(f, started, output);
  }
  f.run = f.store.beginBookReviewSynthesis(f.lease); while (!f.store.importNextBookReviewLeaf(f.lease, f.run.id).done) {}
  assert.equal(f.store.listBookReviewIssueHeads(f.project.id, f.run.id).total, 0);
  assert.equal(f.store.getBookSourceReviewProgress(f.project.id, f.run.id).classifiedSources, 0);
  return f;
}
