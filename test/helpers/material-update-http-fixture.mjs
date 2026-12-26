import assert from 'node:assert/strict';
import { hashNarrativeValue as hash } from '../../dist/narrative/planning.js';
import { creationSubmission } from './creation-fixtures.mjs';
import { saveFixturePlan } from './actor-preparation.mjs';
import { sourceSubmission } from './book-source-review-fixture.mjs';
import { issuePageResponse } from './book-issue-review-page-response.mjs';

// A deliberately small but complete normal opening design. It retains all six
// writing dimensions and every source that this two-chapter example creates.
export function smallCreationSubmission(context) {
  const value = creationSubmission(context), content = value.content;
  if (value.stage === 'direction') {
    content.writerGuidance.forEach(item => { item.instruction = '用具体动作推进关系。'; });
    content.length = { unit: 'han-characters', min: 100, max: 2000 };
  } else if (value.stage === 'foundation') {
    content.characters = [content.characters[0]];
    content.relationships = []; content.world = []; content.secrets = []; content.samples = [];
  } else if (value.stage === 'architecture') {
    content.book.deliberatelyOpen = []; content.setups = [];
    content.storylines[0].characterKeys = ['doctor'];
    content.currentArc.beats[0].characterKeys = ['doctor']; content.currentArc.reviewTriggers = [];
  }
  return value;
}

export function seedMaterialManuscript(store) {
  const project = store.createProject({ title: '两章材料修订', genres: ['关系'], brief: '医生核对渡口两封来信。' });
  const job = store.createJob(project.id, 2), lease = store.claimJob(project.id, job.id, 300000);
  for (let n = 0; n < 4; n++) {
    const prior = store.getJobCreation(project.id, job.id).state;
    const state = store.beginCreationAttempt(lease, { revision: prior.revision, hash: prior.hash }).state;
    store.submitCreation(lease, { revision: state.revision, hash: state.hash }, smallCreationSubmission(store.getCreationContext(project.id, job.id)));
  }
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '来信', intent: '核对来信。' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '渡口', intent: '说明经过。' }];
  for (let chapter = 1; chapter <= 2; chapter++) nodes.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: `第${chapter}封信`, intent: '核对来信。', targetCharacters: 1000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '诊室', intent: '解释来信。', storyTime: chapter,
      actors: [], viewpoint: null, intendedChange: '确认投递日期。', requiredMemoryIds: [] });
  saveFixturePlan(store, lease, { nodes, links: [], expectedRevision: null, baseCanonRevision: 0 });
  for (const text of ['医生把第一封信收进抽屉，记下邮差离开的时刻。', '第二封信送到了。医生迟疑着说，她已经忘记昨晚的投递经过。']) {
    const run = store.getRunSnapshot(project.id, job.id), context = store.compileChapterContext(lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } });
    assert.equal(context.ready, true);
    const candidate = store.saveCandidate(lease, { text, contextId: context.id, baseCanonRevision: run.canon.revision, policyHash: project.policyHash });
    for (const kind of ['continuity', 'state']) store.recordCheck(lease, { projectId: project.id, candidateId: candidate.id, kind, status: 'pass', issues: [],
      textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash,
      summary: '手工原稿基线，只验证机制，不代表模型文学评审。', ...(kind === 'state' ? { proposedDelta: { upsert: [], remove: [] } } : {}) });
    store.commitCandidate(lease, { candidateId: candidate.id, operationId: candidate.id });
  }
  return { project, job, design: store.getRunCreativeDesign(project.id, job.id) };
}

export function candidateSubmission(scope, { small = false } = {}) {
  if (scope.phase !== 'intake') {
    const value = (small ? smallCreationSubmission : creationSubmission)({ creation: scope.input.binding });
    if (small && value.stage === 'foundation') value.content.characters[0].role = '完整记得两次投递的渡口医生';
    const path = value.stage === 'direction' ? '/content/selectionReason' : value.stage === 'foundation' ? '/content/characters/0/role'
      : value.stage === 'architecture' ? '/content/book/throughline' : '/content/summary';
    value.sourceUses = scope.input.binding.sources.guides.map(guide => ({ intake: guide.ref, path, rationale: '保留作者提供的原始要求。' }));
    return value;
  }
  const input = scope.input;
  return { version: 'material-update-intake-submission-v1', scopeId: input.scopeId, disposition: 'use', summary: '医生保留记忆。',
    reason: '完整材料原文的明确约束。', facts: [], conflicts: [], sourceUses: input.scope.segments.map(segment => ({ scopeId: input.scopeId,
      source: segment.source, textHash: segment.textHash, start: segment.start, end: segment.start + 1, quote: [...segment.text][0], path: '/summary' })) };
}

/** The same source/issue protocol used by material-update-task.test, with every
 * identity and evidence quote learned only from actual model packets. */
export function impactResponder() {
  const readerRanges = [], pages = [];
  return input => {
    if (input.scope?.version === 'book-reader-scope-v1') {
      readerRanges.push(...input.scope.current.ranges);
      return { name: 'submit_book_reader', submission: { version: 'book-reader-action-v1', scopeId: input.scopeId,
        scopeHash: input.scopeHash, action: 'assess', assessment: { version: 'book-review-leaf-v1',
          unitId: input.scope.unitId, unitHash: input.scope.unitHash, view: 'reader-sequential', status: 'assessed',
          summary: '完整读取当前单元，后续按作者新要求逐项核对。', findings: [], sourceAssessments: [] } } };
    }
    if (!input.scope?.version) {
      readerRanges.push(...(input.payload.ranges ?? []));
      return { name: 'submit_book_assessment', submission: { version: 'book-review-leaf-v1', unitId: input.unitId, unitHash: input.unitHash, view: input.view,
        status: 'assessed', summary: '完整读取当前单元，后续按作者新要求逐项核对。', findings: [],
        sourceAssessments: input.view === 'reader-sequential' ? [] : input.payload.items.map(item => ({ itemId: item.id,
          itemHash: item.contentHash, disposition: input.sourceParts?.find(part => part.partId === item.id)?.role === 'header' ? 'unavailable' : 'context',
          reason: '只记录本单元来源；后续核对完整来源。' })) } };
    }
    if (input.scope.version === 'book-source-review-scope-v2') return { name: 'submit_book_synthesis', submission: sourceSubmission(input) };
    assert.equal(input.scope.version, 'book-issue-review-scope-v2', 'Material impact must not dispatch book-final or repair planning');
    let submission;
    if (input.scope.phase === 'decision' && input.scope.navigationRound === 0) {
      const range = readerRanges.find(item => item.chapter === 2); assert(range);
      submission = { version: 'book-issue-review-v2', scopeId: input.scopeId, scopeHash: input.scopeHash, action: 'read',
        ranges: [{ candidateId: range.candidateId, textHash: range.textHash, start: range.start, end: range.end }] };
    } else submission = issuePageResponse(input, pages, { resolve: false });
    if (input.scope.phase !== 'decision') pages.push(input);
    return { name: 'submit_book_issue_review', submission };
  };
}

/** All source IDs, page offsets, hashes and content come from actual wire
 * input. This is shared by the empty-book and the existing-manuscript tests. */
export function plannerResponder() {
  const documents = new Map(), nodeIds = new Set(), manuscriptIds = new Set(); let nodesComplete = false, manuscriptsComplete = false, draft;
  return scope => {
    const input = scope.input, pages = input.pages ?? (input.page ? [input.page] : []), page = pages[0];
    const v2 = input.version !== 'material-application-plan-input-v1';
    const submit = (action, more = {}) => ({ version: v2 ? 'material-application-plan-submission-v2' : 'material-application-plan-submission-v1', scopeHash: scope.hash,
      action, notes: '依据完整原文保留医生的记忆。', ...more });
    const read = query => submit('read', { query });
    for (const page of pages) {
      const current = documents.get(page.id) ?? { points: [], value: null };
      assert.equal(page.start, current.points.length); current.points.push(...page.text);
      if (page.end === page.total) current.value = JSON.parse(current.points.join(''));
      documents.set(page.id, current);
    }
    if (input.stage === 'sources') return submit('acknowledge');
    if (page && page.end < page.total) return read({ kind: 'document', id: page.id, start: page.end });
    if (input.stage === 'edit') {
      if (input.request.basis.mode === 'empty-book') {
        if (input.progress.operations) return submit('prepare');
        const nodes = [
          { id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '共同核对来信。' },
          { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '等待', intent: '允许对方解释。' },
          { id: 'chapter', kind: 'chapter', parentId: 'volume', order: 0, chapter: 1, title: '医生记得', intent: '记忆完整地核对门牌。', targetCharacters: 1200 },
          { id: 'scene', kind: 'scene', parentId: 'chapter', order: 0, title: '门口', intent: '将信交回本人。', storyTime: 0,
            actors: [], viewpoint: null, intendedChange: '两人共同核对门牌。', requiredMemoryIds: [] },
        ];
        return submit('operations', { patch: { upsertNodes: nodes.map(node => ({ node, expectedHash: null })), removeNodes: [], addLinks: [], removeLinks: [] } });
      }
      assert.equal(input.request.basis.mode, 'rewrite-from');
      if (input.catalog?.query.category === 'plan-node') {
        for (const item of input.catalog.items) nodeIds.add(item.id);
        if (input.catalog.nextOffset !== null) return read({ kind: 'catalog', category: 'plan-node', offset: input.catalog.nextOffset });
        nodesComplete = true;
      }
      if (!nodesComplete) return read({ kind: 'catalog', category: 'plan-node', offset: 0 });
      const unread = [...nodeIds].find(id => !documents.get(id)?.value);
      if (unread) return read({ kind: 'document', id: unread, start: documents.get(unread)?.points.length ?? 0 });
      const nodes = [...nodeIds].map(id => documents.get(id).value), chapter = nodes.find(node => node.kind === 'chapter' && node.chapter === 2);
      if (v2 && input.structure) {
        if (input.catalog?.query.category === 'manuscript') {
          for (const item of input.catalog.items) manuscriptIds.add(item.id);
          if (input.catalog.nextOffset !== null) return read({ kind: 'catalog', category: 'manuscript', offset: input.catalog.nextOffset });
          manuscriptsComplete = true;
        }
        if (!manuscriptsComplete) return read({ kind: 'catalog', category: 'manuscript', offset: 0 });
        const unread = [...manuscriptIds].find(id => !documents.get(id)?.value);
        if (unread) return read({ kind: 'document', id: unread, start: documents.get(unread)?.points.length ?? 0 });
        if (input.progress.operations && input.progress.outputs < input.structure.originalChapterCount - input.structure.startChapter + 1) {
          const number = input.structure.startChapter + input.progress.outputs;
          const source = [...manuscriptIds].map(id => documents.get(id).value).find(value => value.chapter === number);
          const node = nodes.find(node => node.kind === 'chapter' && node.chapter === number); assert(source && node);
          return submit('map-output', { output: { chapter: number, nodeId: node.id, seed: 'draft', sources: [{ revisionId: source.candidateId,
            textHash: source.textHash, start: 0, end: [...source.text].length }] } });
        }
      }
      if (input.progress.operations) return submit('prepare');
      const scene = nodes.find(node => node.kind === 'scene' && node.parentId === chapter.id); assert(scene);
      return submit('operations', { patch: { upsertNodes: [{ node: { ...scene, intent: '医生保持完整记忆，准确说明两次投递经过。' }, expectedHash: hash(scene) }],
        removeNodes: [], addLinks: [], removeLinks: [] } });
    }
    if (input.stage === 'coverage') return submit('cover', { item: { chapter: input.required.chapter, documentHash: input.required.hash,
      disposition: input.request.basis.mode === 'empty-book' ? 'add' : 'revise', rationale: '已完整核对本章前后节点与依赖。' } });
    if (input.stage === 'targets') {
      if (input.catalog?.query.category === 'draft-chapter') {
        draft ??= input.catalog.items.find(item => item.label === '草稿第2章');
        if (!draft && input.catalog.nextOffset !== null) return read({ kind: 'catalog', category: 'draft-chapter', offset: input.catalog.nextOffset });
      }
      if (!draft) return read({ kind: 'catalog', category: 'draft-chapter', offset: 0 });
      if (!documents.get(draft.id)?.value) return read({ kind: 'document', id: draft.id, start: documents.get(draft.id)?.points.length ?? 0 });
      const output = documents.get(draft.id).value.output;
      return submit('target', { item: { targetHash: input.required.hash, scopeEffect: 'rewrite-required', chapters: [2],
        ...(v2 ? { outputs: output ? [{ chapter: output.chapter, nodeId: output.nodeId, outputHash: hash(output) }] : [], deletedSourceIds: [] } : {}),
        rationale: '第二章回应完整记忆要求，正文仍需真实重写和核验。' } });
    }
    assert.equal(input.stage, 'finish'); return submit('finish');
  };
}
