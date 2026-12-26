import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../../dist/core/store.js';
import { imageCreationFixture, imageRead, acknowledgeRead, imageIntake, expected, sourceDesign } from './image-creation-fixtures.mjs';
import { saveFixturePlan } from './actor-preparation.mjs';
import { metadata, finish, leaf } from './book-review-execution-fixture.mjs';

/** One fixed image version enters a real approved design and official chapter.
 * Image-source review itself is deliberately left untouched for each test. */
export async function bookSourceImageFixture(t, options = {}) {
  const root = resolve('.test-runs'); mkdirSync(root, { recursive: true });
  const directory = mkdtempSync(join(root, 'book-source-image-'));
  t.after(() => { const child = relative(root, directory); assert(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  const { requirement, proseText, completion, ...creationOptions } = options;
  const f = await imageCreationFixture(t, { purpose: 'idea', description: '只借鉴参考图中的蓝色衣领，不据此认定人物身份。', ...creationOptions,
    ...(requirement === undefined ? {} : { purpose: 'requirement', description: requirement }) });
  f.directory = directory; f.backupOptions = { scratchDirectory: directory };
  f.open = () => { const store = new NovelStore(':memory:'); t.after(() => store.close()); return store; };
  const read = imageRead(f); await acknowledgeRead(f, read);
  const intake = imageIntake(f);
  if (requirement !== undefined) {
    assert.equal(typeof requirement, 'string'); assert(requirement.trim());
    intake.requirements = [{ key: 'author-image-requirement', text: requirement }];
    intake.sourceUses.push({ ...intake.sourceUses[0], basis: 'user-description', start: 0,
      end: [...requirement].length, quote: requirement, path: '/requirements/0/text' });
  }
  f.store.submitMaterialIntake(f.lease, expected(f.state()), f.ctx.materialScope.id, intake);
  for (let index = 0; index < 4; index++) {
    f.store.beginCreationAttempt(f.lease, expected(f.state()));
    const context = f.store.getCreationContext(f.project.id, f.job.id);
    f.store.submitCreation(f.lease, expected(f.state()), sourceDesign(context));
  }
  assert.equal(f.state().status, 'ready');
  saveFixturePlan(f.store, f.lease, { expectedRevision: null, baseCanonRevision: 0, links: [], nodes: [
    { id: 'book', kind: 'book', parentId: null, order: 0, title: '归舟', intent: '面对旧信。' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '渡口', intent: '交还旧信。' },
    { id: 'chapter', kind: 'chapter', parentId: 'volume', order: 1, chapter: 1, title: '蓝衣领', intent: '承担后果。', targetCharacters: 1000 },
    { id: 'scene', kind: 'scene', parentId: 'chapter', order: 0, title: '归还', intent: '当面说明。', storyTime: 1,
      actors: [], viewpoint: null, intendedChange: '归还旧信。', requiredMemoryIds: [] },
  ] });
  const run = f.store.getRunSnapshot(f.project.id, f.job.id);
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } });
  assert.equal(context.ready, true);
  const candidate = f.store.saveCandidate(f.lease, { text: proseText ?? '她穿着蓝色衣领的外套，在渡口将旧信交还弟弟，当面说明迟到是为了救助伤者。弟弟收下信，两人登船离开。',
    contextId: context.id, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: candidate.id,
    kind, status: 'pass', issues: [], textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision,
    policyHash: candidate.policyHash, summary: '受控图片来源机制夹具，不认证文学质量。',
    ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
  f.store.commitCandidate(f.lease, { candidateId: candidate.id, operationId: candidate.id });
  f.creationLease = f.lease; f.originalCandidate = candidate;
  if (completion) {
    f.budget = completion.budget ?? { maxRequests: 300, unknownUsagePolicy: 'allow-with-request-cap' };
    f.completion = f.store.createBookCompletion(f.project.id, { requestId: 'source-image-completion',
      connectionId: metadata.connectionId, maxRepairRounds: 2, maxNoProgressRounds: 2, ...completion, budget: f.budget });
    assert.equal(f.completion.step.kind, 'review'); f.reviewId = f.completion.step.childId;
    f.task = f.store.getBookReviewTask(f.project.id, f.reviewId);
    f.refresh = () => (f.completion = f.store.getBookCompletion(f.project.id, f.completion.id));
    return f;
  }
  f.task = f.store.createBookReviewTask(f.project.id, { requestId: 'source-image-review',
    readingLimits: { maxTextCodePoints: 1000, maxPayloadCodePoints: 16000, maxPayloadBytes: 64000, maxRanges: 1 } });
  f.budget = { maxRequests: 300, unknownUsagePolicy: 'allow-with-request-cap' };
  f.store.configureBookReviewExecution(f.project.id, f.task.id, { connectionId: metadata.connectionId, budget: f.budget,
    expectedFence: f.task.fence, restorationGeneration: f.task.restorationGeneration });
  f.lease = f.store.claimBookReviewTask(f.project.id, f.task.id, 300000);
  f.units = []; let offset = 0, total;
  do {
    const page = f.store.listBookReviewUnits(f.project.id, f.task.id, { limit: 100, offset });
    f.units.push(...page.items); total = page.total; offset = page.nextOffset;
  } while (offset !== null);
  assert.equal(f.units.length, total);
  for (const unit of f.units) {
    const read = f.store.retrieveBookReviewUnit(f.lease, { callId: unit.id, unitId: unit.id });
    const started = f.store.beginBookReviewRequest(f.lease, { readId: read.receipt.id, metadata }), output = leaf(started.request);
    if (started.request.binding.input.payload.items) for (const [index, item] of started.request.binding.input.payload.items.entries())
      if (item.kind === 'closure-fragment-header-v1') output.sourceAssessments[index].disposition = 'unavailable';
    finish(f, started, output);
  }
  f.run = f.store.beginBookReviewSynthesis(f.lease);
  while (!f.store.importNextBookReviewLeaf(f.lease, f.run.id).done) {}
  return f;
}
