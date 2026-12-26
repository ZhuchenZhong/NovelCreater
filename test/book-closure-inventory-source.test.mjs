import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { NovelStore } from '../dist/core/store.js';
import { TemporalPersistence } from '../dist/temporal/persistence.js';
import { buildStoredClosureInventory } from '../dist/book-closure/inventory-source.js';
import { prepareFixtureActors, saveFixturePlan } from './helpers/actor-preparation.mjs';
import { hashText } from '../dist/core/domain.js';
import { buildClosureInventory, closureInventoryPage, CLOSURE_MATERIAL_FRAGMENT_LIMITS } from '../dist/book-closure/inventory.js';
import { storedMaterialVersion, storedMaterialText } from '../dist/materials/persistence.js';
import { materialRef } from '../dist/materials/domain.js';
import { prepareImageMaterial } from '../dist/materials/image-admission.js';
import { prepareDocumentMaterial, preparedDocumentPreview } from '../dist/materials/document-admission.js';
import { makeDocx } from './helpers/docx-fixtures.mjs';
import { expected, sourceDesign, imageIntake, imageRead, acknowledgeRead } from './helpers/image-creation-fixtures.mjs';
import { loadMaterialUpdateDesignEvidence } from '../dist/creation/material-update-design.js';
import { loadCreativeDesign } from '../dist/creation/persistence.js';
import { prepareMaterialUpdateDelivery } from '../dist/creation/material-update-admission.js';
import { ModelInvocationObserver } from '../dist/agent/model-invocation-observer.js';
import sharp from 'sharp';

const root = resolve('.test-runs');
const empty = { upsert: [], remove: [] };
const evidence = c => [{ revisionId: c.id, start: 0, end: 1, quote: [...c.text][0] }];
const target = value => ({ id: value.id, version: value.version, hash: value.hash });
const temporalTarget = value => ({ assertionId: value.assertionId, interpretationVersion: value.interpretationVersion, interpretationHash: value.interpretationHash });
const entity = description => ({ kind: 'entity', entityType: 'person', name: '沈澄', aliases: [], description, identity: 'established' });
function fixture(t) {
  mkdirSync(root, { recursive: true }); const directory = mkdtempSync(join(root, 'closure-inventory-source-'));
  const path = join(directory, 'novel.sqlite'), store = new NovelStore(path, { now: () => 20000 });
  const db = new DatabaseSync(path), project = store.createProject({ title: '渡口的约定', genres: ['关系'], brief: '来源全集与正式分支测试，不是文学评估。' });
  const f = { store, db, project, job: store.createJob(project.id, 3, { inceptionMode: 'legacy' }) };
  f.lease = store.claimJob(project.id, f.job.id);
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '渡口', intent: '保留原始依据。' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '约定', intent: '追踪约定。' }];
  for (let chapter = 1; chapter <= 3; chapter++) nodes.push(
    { id: `chapter-${chapter}`, kind: 'chapter', parentId: 'volume', order: chapter, chapter, title: `章${chapter}`, intent: '记录约定。', targetCharacters: 1000 },
    { id: `scene-${chapter}`, kind: 'scene', parentId: `chapter-${chapter}`, order: 0, title: '等船', intent: '核对约定。', storyTime: chapter,
      timeFrame: { worldId: 'ferry', axisId: 'waiting-sequence', coordinateSystem: '渡口已声明的等待次序；只比较本轴锚点。' },
      actors: [], viewpoint: null, intendedChange: '说明承诺。', requiredMemoryIds: [] });
  saveFixturePlan(store, f.lease, { nodes, links: [], expectedRevision: null, baseCanonRevision: 0 });
  f.transaction = callback => { db.exec('BEGIN'); try { const result = callback(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } };
  f.capture = () => f.transaction(() => { const p = store.getProject(project.id); return buildStoredClosureInventory(db, { projectId: p.id, title: p.title, genres: p.genres, brief: p.brief }, null); });
  t.after(() => { db.close(); store.close(); const child = relative(root, directory); assert.ok(child && !child.startsWith('..') && !isAbsolute(child)); rmSync(directory, { recursive: true, force: true }); });
  return f;
}
function accept(f, text, makeDelta = () => empty) {
  const run = f.store.getRunSnapshot(f.project.id, f.job.id);
  if (run.job.kind === 'revision') {
    const plan = f.store.getRunPlan(f.project.id, f.job.id), nodes = structuredClone(plan.nodes);
    nodes.find(value => value.id === `scene-${run.job.startChapter + run.job.completedChapters}`).intent = '按修订要求重新核对约定。';
    prepareFixtureActors(f.store, f.lease, { nodes, links: plan.links, expectedRevision: plan.revision, baseCanonRevision: run.canon.revision });
  } else prepareFixtureActors(f.store, f.lease);
  const context = f.store.compileChapterContext(f.lease, { budget: { maxUnits: 20000, reservedUnits: 1000 } }); assert.equal(context.ready, true);
  const c = f.store.saveCandidate(f.lease, { text, contextId: context.id, baseCanonRevision: run.canon.revision, policyHash: run.project.policyHash });
  const delta = makeDelta(c);
  for (const kind of ['continuity', 'state']) f.store.recordCheck(f.lease, { projectId: f.project.id, candidateId: c.id, kind, status: 'pass',
    textHash: c.textHash, baseCanonRevision: c.baseCanonRevision, policyHash: c.policyHash, issues: [], summary: '确定性来源机制夹具。', ...(kind === 'state' ? { proposedDelta: delta } : {}) });
  f.store.commitCandidate(f.lease, { candidateId: c.id, operationId: `closure-accept:${c.id}` }); return c;
}
function seed(f) {
  const first = accept(f, '𠮷沈澄向同名的邮差沈澄承诺，次日交还旧信。', c => ({ version: 3,
    state: { version: 2, operations: [{ op: 'assert', key: 'promise', activate: true, evidence: evidence(c), content: {
      entry: { id: 'return-letter', layer: 'promise', subject: '交还旧信', value: '次日完整交还。', evidence: evidence(c) }, nature: 'intention', time: { kind: 'unannotated' },
    } }] }, network: { operations: [{ op: 'create', key: 'doctor', content: entity('渡口医生。'), evidence: evidence(c) },
      { op: 'create', key: 'courier', content: entity('同名的邮差。'), evidence: evidence(c) }] } }));
  const actor = f.store.getStoryNetwork(f.project.id).records[0];
  const promise = new TemporalPersistence(f.db).load(f.project.id, 1).assertions[0];
  const second = accept(f, '𠮷沈澄承认承诺记录有误，撤回该条记录。', c => ({ version: 3,
    state: { version: 2, operations: [{ op: 'retract', target: temporalTarget(promise), reason: '正文明确更正原认定。', evidence: evidence(c) }] },
    network: { operations: [{ op: 'retract', target: target(actor), reason: '原身份认定撤回。', evidence: evidence(c) }] } }));
  const third = accept(f, '𠮷沈澄重新约定，等下一班船再交还。', c => ({ upsert: [{ id: 'wait-for-boat', layer: 'promise', subject: '等船', value: '下一班船到后交还。', evidence: evidence(c) }], remove: [] }));
  return { first, second, third };
}

test('stored adapter replays actual accepted deltas and includes retracted network and promise history', t => {
  const f = fixture(t); seed(f); const inventory = f.capture();
  assert.equal(inventory.chapterCount, 3); assert.equal(inventory.designRef, null);
  assert.equal(inventory.items.filter(item => item.source.domain === 'network').length, 3);
  assert.equal(inventory.items.filter(item => item.source.domain === 'temporal-promise').length, 2);
  assert.equal(inventory.items.filter(item => item.source.domain === 'legacy-promise').length, 1);
  assert.equal(inventory.items.filter(item => item.status === 'retracted').length, 2);
  assert.deepEqual(f.capture(), inventory);
  const p = f.store.getProject(f.project.id);
  assert.throws(() => buildStoredClosureInventory(f.db, { projectId: p.id, title: p.title, genres: p.genres, brief: p.brief }, null), e => e.code === 'CLOSURE_INVENTORY_TRANSACTION_REQUIRED');
});

test('deleting a whole source identity or altering an index/snapshot cannot shrink an otherwise valid inventory', t => {
  const f = fixture(t); seed(f);
  for (const mutation of [
    () => f.db.prepare('DELETE FROM network_changes WHERE object_id IN (SELECT object_id FROM network_changes WHERE project_id=? GROUP BY object_id HAVING COUNT(*)=1)').run(f.project.id),
    () => f.db.prepare('DELETE FROM temporal_interpretations WHERE project_id=?').run(f.project.id),
    () => f.db.prepare('DELETE FROM temporal_bindings WHERE project_id=? AND canon_revision=2').run(f.project.id),
    () => f.db.prepare("UPDATE snapshots SET entries='[]' WHERE project_id=? AND revision=3").run(f.project.id),
    () => f.db.prepare("UPDATE network_changes SET object_version=7 WHERE project_id=? AND canon_revision=1").run(f.project.id),
  ]) {
    f.db.exec('BEGIN');
    try { mutation(); const p = f.store.getProject(f.project.id); assert.throws(() => buildStoredClosureInventory(f.db, { projectId: p.id, title: p.title, genres: p.genres, brief: p.brief }, null), e => e.code === 'CLOSURE_INVENTORY_SOURCE_MISMATCH'); }
    finally { f.db.exec('ROLLBACK'); }
  }
  assert.equal(f.capture().chapterCount, 3);
});

test('private revision history is excluded, then publication replaces only the official ancestry', t => {
  const f = fixture(t), original = seed(f), before = f.capture();
  f.job = f.store.createRevisionJob(f.project.id, { chapter: 2, expectedCandidateId: original.second.id, instruction: '保留第一章承诺，重新写后两章。' });
  f.lease = f.store.claimJob(f.project.id, f.job.id);
  const privateChapter = accept(f, '𠮷沈澄仍在等待，并未撤回约定。');
  assert.deepEqual(f.capture(), before, 'unpublished prefix cannot enter the official inventory');
  const replacement = accept(f, '𠮷沈澄等到了下一班船，旧信仍未拆开。');
  const after = f.capture(); assert.notEqual(after.hash, before.hash);
  assert.equal(after.items.filter(item => item.status === 'retracted').length, 0);
  assert.ok(after.items.every(item => item.candidateId !== original.second.id && item.candidateId !== original.third.id));
  assert.equal(after.canonRevision, f.store.getAcceptedChapter(f.project.id, 3).canonRevision);
  assert.notEqual(privateChapter.id, replacement.id);
});

test('missing legacy extraction has an explicit coverage error instead of inventing withdrawal evidence', t => {
  const f = fixture(t); seed(f);
  f.db.exec('BEGIN');
  try {
    f.db.prepare('UPDATE chapter_versions SET delta=NULL WHERE project_id=? AND chapter=3').run(f.project.id);
    const p = f.store.getProject(f.project.id);
    assert.throws(() => buildStoredClosureInventory(f.db, { projectId: p.id, title: p.title, genres: p.genres, brief: p.brief }, null), e => e.code === 'CLOSURE_INVENTORY_HISTORY_UNAVAILABLE');
  } finally { f.db.exec('ROLLBACK'); }
});

function authorMaterials(f) {
  f.store.cancelJob(f.project.id, f.job.id);
  f.textMaterial = (text, purpose = 'requirement', title = '作者原件') => f.store.saveMaterial(f.project.id, {
    filename: `${title}.txt`, title, sourceNote: '用户提供的完整来源，不是模型摘要。', format: 'txt', encoding: 'utf-8', purpose, selected: true, hidden: false,
    rawBase64: Buffer.from(text).toString('base64'),
  });
  f.start = async () => {
    f.job = f.store.createJob(f.project.id, 1); f.lease = f.store.claimJob(f.project.id, f.job.id, 300000);
    f.state = () => f.store.getJobCreation(f.project.id, f.job.id).state;
    while (f.state().intake.completed.length < f.state().intake.workItems.length) {
      f.store.beginMaterialIntake(f.lease, expected(f.state())); f.ctx = f.store.getMaterialIntakeContext(f.lease);
      let submission;
      if (f.ctx.creation.workItem.kind === 'image') { const read = imageRead(f); await acknowledgeRead(f, read); submission = imageIntake(f); }
      else {
        const sourceUses = [];
        for (const [index, span] of f.ctx.creation.workItem.spans.entries()) {
          let offset = span.start, first;
          while (offset < span.end) {
            const read = f.store.readCreationMaterial(f.lease, f.ctx.materialScope.id, `source-${index}-${offset}`, { kind: 'text', source: span.source, offset, limit: span.end - offset });
            first ??= read; offset = read.result.end;
          }
          sourceUses.push({ readId: first.id, source: span.source, textHash: span.textHash, start: span.start, end: span.start + 1,
            quote: [...first.result.text][0], path: '/summary' });
        }
        // This intentional semantic omission is valid evidence bookkeeping: it
        // proves closure must retain the full original rather than trust facts[].
        submission = { workItemId: f.ctx.creation.workItem.id, disposition: 'use', summary: '仅整理最显眼的归还主题。', reason: '模型归纳可能漏掉原文要求。', facts: [], conflicts: [], sourceUses };
      }
      f.store.submitMaterialIntake(f.lease, expected(f.state()), f.ctx.materialScope.id, submission);
    }
    for (let index = 0; index < 4; index++) {
      f.store.beginCreationAttempt(f.lease, expected(f.state())); const ctx = f.store.getCreationContext(f.project.id, f.job.id);
      f.store.submitCreation(f.lease, expected(f.state()), sourceDesign(ctx));
    }
    f.design = f.store.getRunCreativeDesign(f.project.id, f.job.id);
    f.captureMaterials = () => f.transaction(() => buildStoredClosureInventory(f.db,
      { projectId: f.project.id, title: f.project.title, genres: f.project.genres, brief: f.project.brief }, f.design));
  };
  return f;
}
function textFragments(inventory, materialId) {
  return inventory.items.filter(item => item.kind === 'author-text-fragment' && item.content.source.materialId === materialId).sort((a, b) => a.content.start - b.content.start);
}

test('all frozen author text survives model omission and later library heads; intake remains a model interpretation', async t => {
  const f = authorMaterials(fixture(t));
  const a = f.textMaterial('归还旧信。', 'requirement', '明确要求'), omittedText = '不可让女主失忆。这个约束未出现在模型设计里。';
  const b = f.textMaterial(omittedText, 'requirement', '易遗漏的要求'), reference = f.textMaterial('仅研究旧渡口习俗，不要求照搬。', 'research', '研究资料');
  await f.start();
  assert.equal(JSON.stringify(f.design.materials).includes('不可让女主失忆'), false);
  f.store.saveMaterial(f.project.id, { materialId: b.materialId, expected: materialRef(b), filename: '改后的要求.txt', title: '后来修改', sourceNote: '',
    format: 'txt', encoding: 'utf-8', purpose: 'idea', selected: false, hidden: true, rawBase64: Buffer.from('新的内容，不能替换冻结原件。').toString('base64') });
  const inventory = f.captureMaterials();
  assert.equal(inventory.items.filter(item => item.kind === 'author-text-source').length, 3);
  assert.equal(textFragments(inventory, b.materialId).map(item => item.content.text).join(''), omittedText);
  const header = inventory.items.find(item => item.kind === 'author-text-source' && item.content.material.materialId === b.materialId);
  assert.equal(header.content.material.hash, b.hash); assert.equal(header.content.authority, 'author-requirement');
  assert.equal(inventory.items.find(item => item.kind === 'author-text-source' && item.content.material.materialId === reference.materialId).content.authority, 'author-supplied-reference');
  const intakes = inventory.items.filter(item => item.kind === 'material-intake-disposition');
  assert.equal(intakes.length, f.state().intake.completed.length);
  assert.ok(intakes.every(item => item.origin === 'agent-artistic-choice' && item.content.authority === 'model-interpretation'));
  const data = { intent: { projectId: f.project.id, title: f.project.title, genres: f.project.genres, brief: f.project.brief }, design: f.design,
    canonRevision: 0, branch: [], history: [], resolveSource: () => null };
  assert.throws(() => buildClosureInventory(data), e => e.code === 'CLOSURE_INVENTORY_MATERIAL_REQUIRED');
  data.materialIntake = { results: f.store.getMaterialIntake(f.project.id, f.job.id).results, conflicts: f.state().intake.conflicts };
  data.resolveMaterial = ref => ref.materialId === b.materialId ? null : { version: storedMaterialVersion(f.db, f.project.id, ref), text: storedMaterialText(f.db, storedMaterialVersion(f.db, f.project.id, ref)) };
  assert.throws(() => buildClosureInventory(data), e => e.name === 'DomainError');
  assert.notEqual(a.materialId, b.materialId);
});

test('long escaped author sources split into bounded exact fragments and every character remains pageable', async t => {
  const f = authorMaterials(fixture(t)), text = '𠮷"\\\n'.repeat(25000), material = f.textMaterial(text, 'requirement', '十万字原始设定');
  await f.start(); const inventory = f.captureMaterials(), fragments = textFragments(inventory, material.materialId);
  assert.ok(fragments.length > 12); assert.equal(fragments.map(item => item.content.text).join(''), text);
  let position = 0;
  for (const item of fragments) {
    assert.equal(item.content.start, position); position = item.content.end;
    assert.equal(item.content.textHash, material.extraction.textHash); assert.equal(item.content.fragmentHash, hashText(item.content.text));
    assert.ok(item.content.end - item.content.start <= CLOSURE_MATERIAL_FRAGMENT_LIMITS.textCodePoints);
    assert.ok([...JSON.stringify(item)].length <= CLOSURE_MATERIAL_FRAGMENT_LIMITS.itemCodePoints);
    assert.ok(Buffer.byteLength(JSON.stringify(item)) <= CLOSURE_MATERIAL_FRAGMENT_LIMITS.itemBytes);
  }
  assert.equal(position, [...text].length);
  let cursor, ids = [];
  do {
    const page = closureInventoryPage(inventory, { maxItems: 6, maxCodePoints: 24000, maxBytes: 64000, ...(cursor ? { cursor } : {}) });
    ids.push(...page.items.map(item => item.id)); cursor = page.next;
  } while (cursor);
  assert.deepEqual(ids, inventory.items.map(item => item.id));
});

test('document originals preserve extracted text and explicit text-only omissions', async t => {
  const f = authorMaterials(fixture(t)), raw = await makeDocx();
  const prepared = await prepareDocumentMaterial(f.project.id, 0, raw, 'docx'), preview = preparedDocumentPreview(prepared);
  const material = f.store.savePreparedMaterial(f.project.id, { filename: '作者文档.docx', title: '作者文档', sourceNote: '含提取限制的文档。', format: 'docx', encoding: 'binary',
    purpose: 'requirement', selected: true, hidden: false, rawBase64: raw.toString('base64'), acceptedTextOnly: { artifactHash: preview.extraction.artifactHash } }, prepared);
  await f.start(); assert.equal(f.design.input.version, 'creation-input-v3');
  const inventory = f.captureMaterials(), header = inventory.items.find(item => item.kind === 'author-text-source');
  assert.equal(header.content.coverage.kind, 'complete-extracted-text-only'); assert.equal(header.content.coverage.reviewedForClosure, false);
  assert.deepEqual(header.content.snapshot.document.issues, material.extraction.issues);
  assert.equal(textFragments(inventory, material.materialId).map(item => item.content.text).join(''), storedMaterialText(f.db, material));
});

test('image originals retain user description separately from inferred observations and still require actual closure vision', async t => {
  const f = authorMaterials(fixture(t)), raw = await sharp({ create: { width: 4, height: 3, channels: 3, background: '#23587a' } }).png().toBuffer();
  const cap = await prepareImageMaterial(f.project.id, 0, raw, 'png');
  const image = f.store.savePreparedImageMaterial(f.project.id, { filename: '参考.png', title: '人物参考', sourceNote: '用户原始说明。', format: 'png', encoding: 'binary', purpose: 'idea',
    selected: true, hidden: false, rawBase64: raw.toString('base64'), imageReference: { target: 'character', description: '参考配色，不指定人物身份。', focus: ['配色'] } }, cap);
  f.textMaterial('两位同名人物不能合并。'); await f.start(); assert.equal(f.design.input.version, 'creation-input-v4');
  const inventory = f.captureMaterials(), header = inventory.items.find(item => item.kind === 'author-image-source');
  assert.equal(header.content.material.hash, image.hash); assert.equal(header.content.userDescription.description, image.imageReference.description);
  assert.equal(header.content.coverage.visualReading, 'required'); assert.equal(header.content.coverage.reviewedForClosure, false);
  assert.equal(header.content.authority, 'author-supplied-reference'); assert.equal(Object.hasOwn(header.content, 'text'), false);
  const intake = inventory.items.find(item => item.kind === 'material-intake-disposition' && item.content.submission.kind === 'image');
  assert.equal(intake.origin, 'agent-artistic-choice'); assert.equal(intake.content.submission.observations[0].text, '蓝色块面。');
  assert.equal(intake.content.closureReview, 'pending');
});

test('updated candidate inventory replays actual intake proofs without replacing the active opening design', async t => {
  const f = authorMaterials(fixture(t)), oldMaterial = f.textMaterial('正文必须归还旧信。', 'requirement', '原始要求');
  await f.start();
  const originalDesign = structuredClone(f.design), originalInventory = f.captureMaterials();
  f.store.cancelJob(f.project.id, f.job.id);
  const added = f.textMaterial('不可让女主失忆。此句故意不写入模型的facts。', 'requirement', '新增完整要求');
  const input = f.store.prepareMaterialUpdateInput(f.project.id, { changes: [{ kind: 'add', source: materialRef(added) }],
    intent: '纳入新增要求，保留已有归还旧信的方向。', scope: { kind: 'future-only' } });
  const metadata = { connectionId: 'inventory-update-api', modelId: 'fixture', protocol: 'openai-completions',
    billing: { source: 'custom-api', mode: 'api', displayName: 'Inventory proof fixture', revision: 1 } };
  const task = f.store.createMaterialUpdateTask(f.project.id, { requestId: 'inventory-update', input, connectionId: metadata.connectionId,
    budget: { maxRequests: 12, unknownUsagePolicy: 'stop' } });
  const lease = f.store.claimMaterialUpdateTask(f.project.id, task.id, 300000), paid = [];
  for (let scope; (scope = f.store.prepareMaterialUpdateWork(lease));) {
    let submission;
    if (scope.phase === 'intake') {
      submission = { version: 'material-update-intake-submission-v1', scopeId: scope.input.scopeId,
        disposition: 'use', summary: '模型只摘录归还旧信这一主题。', reason: '保留全部原件用于独立终审核对。', facts: [], conflicts: [],
        sourceUses: scope.input.scope.segments.map(segment => ({ scopeId: scope.input.scopeId, source: segment.source,
          textHash: segment.textHash, start: segment.start, end: segment.start + 1, quote: [...segment.text][0], path: '/summary' })) };
    } else submission = sourceDesign({ creation: { ...scope.input.binding, intake: scope.input.binding.sources?.guides ?? [] } });
    let started;
    const observer = new ModelInvocationObserver({
      beforeRequest: async () => { started = f.store.beginMaterialUpdateRequest(lease, { scopeId: scope.id, metadata }); return started.request.id; },
      afterRequest: async (_id, outcome) => { f.store.settleMaterialUpdateRequest(started.ticket, outcome); },
      observeBilling: async (_id, observation) => { f.store.observeMaterialUpdateRequest(started.ticket, observation); },
      closeRequestAccounting: async () => { f.store.closeMaterialUpdateRequest(started.ticket); },
    });
    await observer.reserve();
    f.store.recordMaterialUpdateDelivery(started.ticket, prepareMaterialUpdateDelivery(started.request.binding, {
      protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: started.packet.text }] }),
    }));
    f.store.recordReceivedMaterialUpdateOutput(started.ticket, { protocol: 'openai-completions', terminal: 'tool_calls', text: '',
      toolCalls: [{ id: `call-${started.request.id}`, name: scope.toolName, arguments: JSON.stringify(submission) }] });
    const usage = { status: 'known', inputTokens: 120, outputTokens: 30, cachedInputTokens: null, reasoningTokens: null };
    await observer.observe({ source: 'response-usage', usage }); await observer.settle({ status: 'succeeded', usage, errorCode: null }); await observer.closeAccounting();
    const result = f.store.adoptMaterialUpdateResult(lease, started.request.id, submission); paid.push({ scope, result, requestId: started.request.id });
  }
  assert.equal(f.store.getMaterialUpdateTask(f.project.id, task.id).status, 'ready');
  const candidate = f.store.getMaterialUpdateCandidate(f.project.id, task.id);
  const ref = { version: 'creation-updated-design-ref-v1', taskId: task.id, hash: candidate.hash, inputHash: input.inputHash };
  const mutableEvidence = f.transaction(() => loadMaterialUpdateDesignEvidence(f.db, f.store.getProject(f.project.id), ref));
  const evidence = structuredClone(mutableEvidence);
  assert.deepEqual(f.store.getMaterialUpdateDesignEvidence(f.project.id, ref), evidence);
  mutableEvidence.design.input.project.title = '调用方改写的标题';
  mutableEvidence.design.materials.length = 0;
  mutableEvidence.intake.results.length = 0;
  assert.deepEqual(f.transaction(() => loadMaterialUpdateDesignEvidence(f.db, f.store.getProject(f.project.id), ref)), evidence,
    'mutating returned evidence cannot change a later complete source replay');
  f.db.exec('BEGIN');
  try {
    assert.deepEqual(loadMaterialUpdateDesignEvidence(f.db, f.store.getProject(f.project.id), ref), evidence);
    const row = f.db.prepare('SELECT payload FROM creation_versions WHERE project_id=? AND revision=?')
      .get(f.project.id, originalDesign.ref.revision);
    assert(row);
    const transition = JSON.parse(row.payload); transition.hash = '0'.repeat(64);
    f.db.prepare('UPDATE creation_versions SET payload=? WHERE project_id=? AND revision=?')
      .run(JSON.stringify(transition), f.project.id, originalDesign.ref.revision);
    assert.throws(() => loadMaterialUpdateDesignEvidence(f.db, f.store.getProject(f.project.id), ref),
      error => error.code === 'CREATION_CORRUPT', 'a second top-level read in the same transaction must revalidate the actual C0 parent');
  } finally { f.db.exec('ROLLBACK'); }
  assert.deepEqual(f.transaction(() => loadMaterialUpdateDesignEvidence(f.db, f.store.getProject(f.project.id), ref)), evidence);
  assert.throws(() => f.transaction(() => loadCreativeDesign(f.db, f.store.getProject(f.project.id), ref)),
    error => error.code === 'CREATION_UPDATE_NOT_ACTIVATED');
  for (const change of [{ hash: '0'.repeat(64) }, { inputHash: '0'.repeat(64) }, { taskId: 'absent-task' }])
    assert.throws(() => f.store.getMaterialUpdateDesignEvidence(f.project.id, { ...ref, ...change }));
  assert.deepEqual(evidence.design.ref, ref); assert.equal(evidence.intake.version, 'material-update-intake-history-v1');
  const intent = { projectId: f.project.id, title: f.project.title, genres: f.project.genres, brief: f.project.brief };
  const inventory = f.transaction(() => buildStoredClosureInventory(f.db, intent, evidence.design));
  assert.deepEqual(inventory.designRef, ref);
  assert.equal(textFragments(inventory, added.materialId).map(item => item.content.text).join(''), storedMaterialText(f.db, added));
  assert.equal(textFragments(inventory, oldMaterial.materialId).map(item => item.content.text).join(''), storedMaterialText(f.db, oldMaterial));
  const intakeItems = inventory.items.filter(item => item.kind === 'material-intake-disposition');
  assert.equal(intakeItems.length, evidence.intake.results.length);
  for (const item of intakeItems) {
    assert.equal(item.content.version, 'material-update-intake-inventory-v1');
    const result = evidence.intake.results.find(result => result.hash === item.content.result.hash);
    assert.deepEqual(item.content.result, result); assert.equal(item.sourceHash, result.hash);
    assert.equal(item.origin, 'agent-artistic-choice'); assert.equal(item.content.authority, 'model-interpretation');
    assert(result.submission.sourceUses.every(use => use.scopeId === result.scopeId && !Object.hasOwn(use, 'readId')));
    assert(paid.some(work => work.scope.phase === 'intake' && work.scope.input.scopeId === result.scopeId
      && work.scope.input.scopeHash === result.scopeHash && work.result.submission.scopeId === result.scopeId));
  }
  assert(inventory.items.filter(item => item.source.domain === 'design').every(item => item.source.version.startsWith(`updated:${task.id}:${candidate.hash}:`)));
  assert.deepEqual(f.store.getRunCreativeDesign(f.project.id, f.job.id), originalDesign);
  assert.deepEqual(f.captureMaterials(), originalInventory);
  assert.equal(f.store.getMaterialUpdateProgress(f.project.id, task.id).usage.totalRequests, paid.length);
  const pure = { intent, design: evidence.design, canonRevision: 0, branch: [], history: [], resolveSource: () => null,
    materialIntake: evidence.intake, resolveMaterial: ref => { const version = storedMaterialVersion(f.db, f.project.id, ref); return { version, text: storedMaterialText(f.db, version) }; } };
  for (const mutate of [
    value => { value.taskId = 'different-task'; },
    value => { value.results.pop(); },
    value => { value.results[0].scopeId = 'fabricated-scope'; },
    value => { delete value.version; delete value.taskId; delete value.inputHash; },
  ]) { const materialIntake = structuredClone(evidence.intake); mutate(materialIntake); assert.throws(() => buildClosureInventory({ ...pure, materialIntake })); }
  f.db.exec('BEGIN');
  try {
    f.db.prepare('UPDATE material_update_requests SET delivery=NULL,delivery_hash=NULL WHERE id=?').run(paid[0].requestId);
    assert.throws(() => buildStoredClosureInventory(f.db, intent, evidence.design));
  } finally { f.db.exec('ROLLBACK'); }
  for (const sql of [
    'DELETE FROM material_update_requests WHERE id=?',
    'DELETE FROM material_update_received_outputs WHERE request_id=?',
    'UPDATE billing_requests SET outcome=NULL WHERE request_id=?',
  ]) {
    f.db.exec('BEGIN');
    try {
      f.db.prepare(sql).run(paid[0].requestId);
      assert.throws(() => loadMaterialUpdateDesignEvidence(f.db, f.store.getProject(f.project.id), ref));
    } finally { f.db.exec('ROLLBACK'); }
  }
  const otherProject = f.store.createProject({ title: '另一本书', genres: ['悬疑'], brief: '不得借用另一项目的候选设计。' });
  assert.throws(() => f.store.getMaterialUpdateDesignEvidence(otherProject.id, ref), error => error.code === 'MATERIAL_UPDATE_NOT_FOUND');
});
