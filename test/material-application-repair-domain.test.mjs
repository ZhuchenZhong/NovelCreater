import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { compileMaterialRepairDocument, validateMaterialRepairContext } from '../dist/book-closure/material-application-repair-domain.js';
import { compileBookRepairWorkPass, validateBookRepairWorkInput, verifyBookRepairWorkSource } from '../dist/book-closure/repair-work-domain.js';
import { bookRepairWorkOperation } from '../dist/agent/book-repair-work-operation.js';
import { bookVisualRequirementImageInput } from '../dist/agent/book-source-image-transport.js';

// Pure content contracts only. These trusted originals are deliberately not
// adoption receipts, provider delivery, billing evidence or a completed writer.
function fixture({ image = false, structure = false } = {}) {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jXmQAAAAASUVORK5CYII=', 'base64');
  const visual = { version: 'book-source-image-v1', source: { materialId: 'reference-image', version: 1, hash: hash('source') },
    artifactHash: hash('artifact'), view: { hash: createHash('sha256').update(png).digest('hex'), bytes: png.byteLength,
      mimeType: 'image/png', width: 1, height: 1, colourSpace: 'srgb', bitDepth: 8 } };
  const parent = { version: 'material-application-repair-v1', projectId: 'material-project', jobId: 'actual-writer',
    applicationId: 'material-application', parentTaskId: 'material-update', adoptionHash: hash('adoption'), applicationHash: hash('application'),
    evidenceHash: hash('evidence'), checkpointHash: hash('checkpoint'), workHash: hash('work'), draftHash: hash('draft'),
    candidateRef: { version: 'creation-updated-design-ref-v1', taskId: 'material-update', hash: hash('design'), inputHash: hash('input') },
    parentRef: { revision: 1, hash: hash('old-design'), inputHash: hash('old-input') }, initialPlan: { id: 'adopted-plan', revision: 2, hash: hash('initial-plan') },
    chapterPlan: { chapter: 2, revision: 3, hash: hash('replanned') }, range: { startChapter: 2, endChapter: 3 }, documents: {} };
  if (structure) { parent.version = 'material-application-repair-v2'; parent.structure = {
    preparationId: 'material-preparation', manifestHash: hash('manifest'), outputCount: 2, finalChapterCount: 3, execution: 'writer' }; }
  const sources = [ ['chapter-plan', '新场景必须先发生。𠮷'.repeat(1300) + '末页唯一约束：保留蓝色门。'], ['design', '作者要求本章通过人物实际选择推进，不通过说明代替行动。'],
    ...(image ? [['author-material', '这幅图仅为灵感，不能升级为硬性外貌要求。']] : []) ].map(([role, text]) => ({ kind: 'material-application-document',
      identity: { kind: 'material-application-document', role, chapter: 2, hash: hashText(text) }, text,
      ...(role === 'author-material' ? { visual } : {}) }));
  parent.documents = { count: sources.length, hash: hash(sources.map(source => ({ identity: source.identity, visual: source.visual ?? null, visualRequirement: null }))) };
  const documents = sources.map(source => compileMaterialRepairDocument(parent, source));
  const plans = sources.map((source, targetIndex) => ({ version: 'material-application-work-plan-v1', parentHash: hash(parent), chapterCount: 3,
    targetIndex, targetIdentity: source.identity, manifest: documents[targetIndex].manifest, resultSetHash: parent.workHash,
    actions: [{ startChapter: 2, endChapter: 2, instruction: '按当前新章纲实际修订当前章。', criteria: ['本章正文实际落实新场景。'] }] }));
  const chapter = { projectId: parent.projectId, jobId: parent.jobId, chapter: 2, authorizedRange: parent.range,
    baseCanonRevision: 1, canonHash: hash('prefix'), policyHash: hash('policy'), planRevision: 3, planHash: parent.chapterPlan.hash,
    contextId: 'context', contextHash: hash('context'), revisionPass: 0, sourceCandidateId: null };
  return { parent, sources, documents, plans, chapter, png, context: { parent, plans, workSources: sources } };
}
function pass(f, stage = 'apply') {
  const results = []; let text = '他站在门前，信仍然握在手中。';
  for (const plan of f.plans) for (const page of f.documents[plan.targetIndex].pages) {
    const previous = results.at(-1), source = f.sources[plan.targetIndex];
    const scope = { version: 'book-repair-work-scope-v1', ...f.chapter, parent: f.parent, stage,
      currentCandidateId: stage === 'apply' ? null : 'candidate', ...(source.visual ? { visual: source.visual } : {}),
      assignment: { targetIndex: plan.targetIndex, targetIdentity: plan.targetIdentity, targetPlanHash: hash(plan),
        targetResultSetHash: plan.resultSetHash, actionIndex: 0, actionCount: 1, action: plan.actions[0] },
      document: { manifest: plan.manifest, page }, scratch: { text, textHash: hashText(text) }, feedback: null,
      previousWorkResultId: previous?.id ?? null, previousWorkResultHash: previous?.hash ?? null,
      previousStatus: previous ? stage === 'apply' ? 'ready' : 'satisfied' : null };
    const input = { scopeId: `repair-work-scope-${hash(scope)}`, scopeHash: hash(scope), scope };
    const base = { version: 'book-repair-work-v1', scopeId: input.scopeId, scopeHash: input.scopeHash, stage, summary: '当前原文页的处理结果。' };
    const submission = stage === 'verify' ? { ...base, status: 'satisfied', currentCandidateId: 'candidate', textHash: hashText(text), findings: [] }
      : !previous ? { ...base, status: 'changed', revisedText: text + '他推开蓝色门，把信交给了母亲。' } : { ...base, status: 'unchanged' };
    results.push({ id: `page-${results.length}`, hash: hash(submission), input, submission });
    if (submission.status === 'changed') text = submission.revisedText;
  }
  return results;
}

test('material repair requires every complete chapter-plan and design page even with no old issues', () => {
  const f = fixture(); validateMaterialRepairContext(f.context);
  assert(f.documents[0].pages.length > 1); assert.equal(Object.hasOwn(f.parent, 'issues'), false);
  const results = pass(f);
  for (const item of results) verifyBookRepairWorkSource(item.input, f.sources[item.input.scope.assignment.targetIndex], f.plans[item.input.scope.assignment.targetIndex]);
  const completed = compileBookRepairWorkPass(f.parent, f.chapter, f.plans, results);
  assert.equal(completed.status, 'ready'); assert.notEqual(completed.initialScratchHash, completed.finalScratchHash);
  for (const omitted of [[], results.slice(1), results.slice(0, -1)]) assert.throws(() => compileBookRepairWorkPass(f.parent, f.chapter, f.plans, omitted));
  assert.throws(() => validateMaterialRepairContext({ ...f.context, workSources: f.sources.slice(1), plans: f.plans.slice(1) }));
});

test('material repair freezes exact historical chapter plan and rejects another chapter or substituted original', () => {
  const f = fixture(), item = pass(f)[0];
  for (const mutation of [scope => { scope.chapter = 3; }, scope => { scope.planRevision++; }, scope => { scope.planHash = hash('new-head'); },
    scope => { scope.parent = { ...scope.parent, version: 'book-completion-repair-v2' }; }]) {
    const scope = structuredClone(item.input.scope); mutation(scope);
    assert.throws(() => validateBookRepairWorkInput({ scopeId: `repair-work-scope-${hash(scope)}`, scopeHash: hash(scope), scope }));
  }
  assert.throws(() => verifyBookRepairWorkSource(item.input, { ...f.sources[0], text: '用摘要冒充完整章纲' }, f.plans[0]));
});

test('material reference image has exact PNG transport without impersonating a mandatory visual requirement', () => {
  const f = fixture({ image: true }), item = pass(f, 'verify').at(-1), input = item.input;
  const operation = bookRepairWorkOperation('verify', false, true), packet = operation.packet(input);
  const initial = bookVisualRequirementImageInput({ getMaterialImageBytes: () => f.png }, input, true);
  assert.equal(initial.content.data, f.png.toString('base64'));
  assert.deepEqual(operation.validateSubmission(item.submission, input), item.submission);
  assert.throws(() => operation.validateSubmission({ ...item.submission, visualAssessment: { relation: 'matches' } }, input));
  const body = image => JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: packet.text },
    { type: 'image_url', image_url: { url: `data:image/png;base64,${image}` } }] }] });
  assert.doesNotThrow(() => operation.validateWire({ protocol: 'openai-completions', body: body(f.png.toString('base64')) }, packet));
  assert.throws(() => operation.validateWire({ protocol: 'openai-completions', body: body(Buffer.from('substituted').toString('base64')) }, packet));
  assert.throws(() => bookVisualRequirementImageInput({ getMaterialImageBytes: () => f.png }, input, false));
});

test('structural material repair binds new output range and cannot downgrade or impersonate zero-output writing', () => {
  const f = fixture({ structure: true }); validateMaterialRepairContext(f.context);
  const results = pass(f), completed = compileBookRepairWorkPass(f.parent, f.chapter, f.plans, results);
  assert.equal(completed.status, 'ready');
  for (const item of results) verifyBookRepairWorkSource(item.input, f.sources[item.input.scope.assignment.targetIndex], f.plans[item.input.scope.assignment.targetIndex]);
  for (const mutate of [p => { p.version = 'material-application-repair-v1'; }, p => { delete p.structure; },
    p => { p.structure.outputCount = 1; }, p => { p.structure.finalChapterCount = 6; },
    p => { p.structure.execution = 'direct-publication'; p.structure.outputCount = 0; }]) {
    const parent = structuredClone(f.parent); mutate(parent);
    assert.throws(() => compileMaterialRepairDocument(parent, f.sources[0]));
  }
});
