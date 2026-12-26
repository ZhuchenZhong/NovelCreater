import test from 'node:test';
import assert from 'node:assert/strict';
import { fixture, prepare, save } from './helpers/planning-fixtures.mjs';
import { DomainError } from '../dist/core/domain.js';
import { hashText } from '../dist/core/domain.js';
import { Value } from 'typebox/value';
import { materialApplicationPlanSubmissionSchema } from '../dist/agent/material-application-plan-schema.js';
import { materialPlanStructureAuthority } from '../dist/creation/material-application-plan-structure.js';
import { validateStructureRevision } from '../dist/narrative/structure-revision.js';
import { hashNarrativeValue } from '../dist/narrative/planning.js';
import { makeFuturePlanAmendmentRequest, prepareFuturePlanAmendment } from '../dist/narrative/future-planning-domain.js';
import { makeMaterialUpdatePlanRequest, prepareMaterialUpdatePlan } from '../dist/creation/material-update-plan.js';
import { makeMaterialPlanOperationGroup, appendMaterialPlanOperationBatch, prepareMaterialPlanOperationProposal,
  compileMaterialPlanAffectedChapterDocument, appendMaterialPlanCoverageBatch, sealMaterialPlanOperationGroup }
  from '../dist/creation/material-plan-operation-group.js';
import { MaterialApplicationPlanWorkflow } from '../dist/creation/material-application-plan-workflow.js';
import { materialPlanDocument } from '../dist/creation/material-application-plan-catalog.js';
import { compileMaterialApplicationPlanScope, materialApplicationPlanPreviousHash,
  materialApplicationPlanResult, materialApplicationPlanWorkHash, buildMaterialApplicationPlanPacket,
  validateMaterialApplicationPlanBatchInput } from '../dist/creation/material-application-plan-domain.js';

function inputs(t, count = 3) {
  const f = fixture(t); save(f, prepare(f)); save(f, prepare(f, 'needs-replan'));
  const state = f.store.getPlanningAmendmentState(f.lease), source = f.store.getActivePlan(f.project.id), design = f.store.getRunCreativeDesign(f.project.id, f.job.id);
  for (let chapter = 4; chapter <= count; chapter++) source.nodes.push(
    { ...source.nodes.find(n => n.id === 'chapter-3'), id: `chapter-${chapter}`, chapter, order: chapter },
    { ...source.nodes.find(n => n.id === 'scene-3'), id: `scene-${chapter}`, parentId: `chapter-${chapter}`, storyTime: chapter });
  state.sourcePlanHash = hashNarrativeValue(source);
  const request = makeFuturePlanAmendmentRequest(state, design, source);
  const submission = { status: 'applied', rationale: '复核未来安排。', patch: { upsertNodes: [], removeNodes: [], addLinks: [], removeLinks: [] }, observationRetractions: [],
    coverage: { ...structuredClone(state.originReceipt.decision), action: 'keep', stopReason: 'coverage-ready', pending: [] } };
  const authority = { nodes: source.nodes, links: source.links, entries: [], assertions: [], networkRecords: [], windows: [] };
  return { f, state, source, design, request, submission, authority, run(value = submission) { return prepareFuturePlanAmendment(request, value, source, design, authority, state.protection); } };
}
test('malformed coverage and patches are domain failures, never unchecked property errors', t => {
  const x = inputs(t), mutate = [
    s => { s.coverage = null; }, s => { delete s.coverage.observations; }, s => { s.coverage.observations = [null]; },
    s => { s.coverage.phases = null; }, s => { s.coverage.setups = {}; }, s => { s.coverage.phases[0].sceneIds = null; },
    s => { s.coverage.phases = [null]; }, s => { s.coverage.review = null; }, s => { s.patch.upsertNodes = [null]; },
    s => { s.patch.removeLinks = [{ link: null, expectedHash: '0'.repeat(64) }]; }, s => { s.observationRetractions = [null]; },
  ];
  for (const change of mutate) { const value = structuredClone(x.submission); change(value); assert.throws(() => x.run(value), error => error instanceof DomainError); }
});
test('link-only edits count both endpoint chapters against the 24-chapter amendment bound', t => {
  const x = inputs(t, 25);
  x.submission.patch.addLinks = Array.from({ length: 24 }, (_, i) => ({ from: `scene-${i + 1}`, to: 'scene-25', relation: 'causes' }));
  assert.throws(() => x.run(), error => error.code === 'FUTURE_PLAN_RESPONSE_BUDGET');
  x.submission.patch.addLinks.pop(); assert.equal(x.run().plan.links.length, 23);
});
test('no-op correction keeps the immutable plan, while implicit recursive deletion cannot drop descendants', t => {
  const x = inputs(t); assert.equal(x.run().changed, false);
  const chapter = x.source.nodes.find(n => n.id === 'chapter-3');
  x.submission.patch.removeNodes.push({ id: chapter.id, expectedHash: hashNarrativeValue(chapter) });
  assert.throws(() => x.run(), error => error instanceof DomainError);
  assert.equal(x.source.nodes.length, 8);
});
test('source hashes, source reads, and book immutability prevent broad replacement', t => {
  const x = inputs(t), node = x.source.nodes.find(n => n.id === 'scene-3');
  x.submission.patch.upsertNodes.push({ node: { ...node, intent: '改动。' }, expectedHash: hashNarrativeValue(node) });
  x.authority.nodes = []; assert.throws(() => x.run(), error => error.code === 'FUTURE_PLAN_NOT_READ');
  x.authority.nodes = x.source.nodes; assert.equal(x.run().changed, true);
  const book = x.source.nodes.find(n => n.kind === 'book'); x.submission.patch.upsertNodes = [{ node: { ...book, intent: '改变全书。' }, expectedHash: hashNarrativeValue(book) }];
  assert.throws(() => x.run(), error => error instanceof DomainError);
  x.request.sourcePlanHash = '0'.repeat(64); assert.throws(() => x.run(), error => error.code === 'FUTURE_PLAN_BASIS_CHANGED');
});

// Pure planner fixtures stand in for the host-authenticated candidate. They do
// not create an activated design, paid request or a stored material-update task.
function updateInputs(t, mode = 'empty-book', { count = 3, chapter = 2, accepted = 3, protection = [] } = {}) {
  const x = inputs(t, count), taskId = 'pure-material-update';
  const design = { ...structuredClone(x.design), ref: { version: 'creation-updated-design-ref-v1', taskId,
    hash: hashNarrativeValue({ candidate: 'pure-domain-only' }), inputHash: hashNarrativeValue({ update: 'pure-domain-only' }) } };
  const basis = { projectId: x.source.projectId, taskId, mode, chapter: mode === 'empty-book' ? 1 : mode === 'future-only' ? accepted + 1 : chapter,
    canonRevision: mode === 'empty-book' ? 0 : accepted, prefixCanonRevision: mode === 'empty-book' ? 0 : mode === 'future-only' ? accepted : chapter - 1,
    acceptedChapterCount: mode === 'empty-book' ? 0 : accepted, restorationGeneration: 0, policyHash: x.f.project.policyHash };
  const request = makeMaterialUpdatePlanRequest(basis, design, x.source, protection);
  const submission = { version: 'material-update-plan-submission-v1', requestHash: request.hash, status: 'prepared', rationale: '显式核对新设计与分支计划。',
    patch: { upsertNodes: [], removeNodes: [], addLinks: [], removeLinks: [] } };
  return { ...x, design, basis, protection, request, submission,
    run(value = submission, authority = x.authority) { return prepareMaterialUpdatePlan(request, value, design, x.source, authority, protection, basis); } };
}

test('material update distinguishes a truly unplanned book from explicit approval or editing of an unused plan', t => {
  const x = updateInputs(t);
  const unchanged = x.run(); assert.equal(unchanged.status, 'prepared'); assert.equal(unchanged.changed, true);
  assert.deepEqual(unchanged.creationRef, x.design.ref); assert.deepEqual(unchanged.plan.nodes, x.source.nodes);
  assert.equal(Object.hasOwn(unchanged, 'activated'), false);
  const book = x.source.nodes.find(node => node.kind === 'book');
  x.submission.patch.upsertNodes = [{ node: { ...book, title: '新设计书名', intent: '采用新材料后的全书意图' }, expectedHash: hashNarrativeValue(book) }];
  assert.throws(() => x.run(x.submission, { ...x.authority, nodes: [] }), error => error.code === 'FUTURE_PLAN_NOT_READ');
  assert.equal(x.run().plan.nodes.find(node => node.kind === 'book').title, '新设计书名');
  assert.equal(x.source.nodes.find(node => node.kind === 'book').title, book.title);
  const request = makeMaterialUpdatePlanRequest(x.basis, x.design, null, []);
  const submission = { ...x.submission, requestHash: request.hash, patch: { upsertNodes: x.source.nodes.map(node => ({ node, expectedHash: null })),
    removeNodes: [], addLinks: [], removeLinks: [] } };
  const prepared = prepareMaterialUpdatePlan(request, submission, x.design, null,
    { nodes: [], links: [], entries: [], assertions: [], networkRecords: [], windows: [] }, [], x.basis);
  assert.equal(prepared.plan.nodes.filter(node => node.kind === 'book').length, 1);
  assert(prepared.plan.nodes.every(node => node.id.startsWith(request.nodeNamespace)));
  assert.deepEqual(prepared.creationRef, x.design.ref);
  const unavailable = prepareMaterialUpdatePlan(request, { ...submission, status: 'unavailable',
    patch: { upsertNodes: [], removeNodes: [], addLinks: [], removeLinks: [] } }, x.design, null, x.authority, [], x.basis);
  assert.equal(unavailable.plan, null); assert.equal(unavailable.changed, false);
});

test('future-only material update retains actual prefix dependencies and does not invent a required next chapter', t => {
  const reason = { chapter: 1, candidateId: 'accepted-1', contextId: 'context-1' };
  const x = updateInputs(t, 'future-only', { accepted: 1, protection: [{ nodeId: 'scene-3', reasons: [reason] }] });
  const scene = id => x.source.nodes.find(node => node.id === id);
  const edit = id => { const node = scene(id); return { node: { ...node, intent: '新设计调整' }, expectedHash: hashNarrativeValue(node) }; };
  x.submission.patch.upsertNodes = [edit('scene-1')];
  assert.throws(() => x.run(), error => error.code === 'FUTURE_PLAN_PROTECTED');
  x.submission.patch.upsertNodes = [edit('scene-3')];
  assert.throws(() => x.run(), error => error.code === 'FUTURE_PLAN_PROTECTED');
  x.submission.patch.upsertNodes = [edit('scene-2')]; assert.equal(x.run().changed, true);
  x.submission.patch.upsertNodes = [];
  x.submission.patch.addLinks = [{ from: 'scene-2', to: 'scene-3', relation: 'causes' }];
  assert.throws(() => x.run(), error => error.code === 'FUTURE_PLAN_PROTECTED');
  assert.throws(() => makeMaterialUpdatePlanRequest(x.basis, x.design, null, []), error => error.code === 'INVALID_MATERIAL_UPDATE_PLAN');
  const y = updateInputs(t, 'future-only', { accepted: 3 });
  const endorsed = y.run(); assert.equal(endorsed.status, 'prepared'); assert.equal(endorsed.changed, true);
  assert.equal(endorsed.plan.nodes.filter(node => node.kind === 'chapter').length, 3);
  assert.deepEqual(endorsed.creationRef, y.design.ref);
  const alteredBasis = { ...y.basis, policyHash: 'a'.repeat(64) };
  const resigned = makeMaterialUpdatePlanRequest(alteredBasis, y.design, y.source, []);
  assert.throws(() => prepareMaterialUpdatePlan(resigned, { ...y.submission, requestHash: resigned.hash }, y.design, y.source, y.authority, [], y.basis),
    error => error.code === 'MATERIAL_UPDATE_PLAN_CHANGED');
});

test('rewrite material plan may change suffix topology but preserves the prefix, original chapter coverage and memory authority', t => {
  const x = updateInputs(t, 'rewrite-from'), old = x.source.nodes.find(node => node.id === 'scene-2');
  x.submission.patch.removeNodes = [{ id: old.id, expectedHash: hashNarrativeValue(old) }];
  x.submission.patch.upsertNodes = [{ node: { ...old, id: 'new-scene', intent: '从第二章完整改写' }, expectedHash: null }];
  x.submission.patch.addLinks = [{ from: 'scene-1', to: 'new-scene', relation: 'setup-payoff' }];
  const next = x.run();
  assert(!next.plan.nodes.some(node => node.id === old.id));
  assert.deepEqual(next.plan.nodes.find(node => node.id === 'scene-1'), x.source.nodes.find(node => node.id === 'scene-1'));
  assert(next.plan.links.some(link => link.to === `${x.request.nodeNamespace}new-scene`));
  x.submission.patch.upsertNodes[0].node.requiredMemoryIds = ['unread-memory'];
  assert.throws(() => x.run(), error => error.code === 'CANON_MEMORY_NOT_PROVIDED');
  x.submission.patch.upsertNodes[0].node.requiredMemoryIds = [];
  x.submission.patch.removeNodes.push(...['chapter-3', 'scene-3'].map(id => ({ id, expectedHash: hashNarrativeValue(x.source.nodes.find(node => node.id === id)) })));
  assert.throws(() => x.run(), error => error.code === 'FUTURE_PLAN_CHAPTER_GAP');
  const large = updateInputs(t, 'empty-book', { count: 25 });
  large.submission.patch.upsertNodes = large.source.nodes.filter(node => node.kind === 'scene').map(node => ({
    node: { ...node, intent: '逐章变更仍受24章上限约束' }, expectedHash: hashNarrativeValue(node) }));
  assert.throws(() => large.run(), error => error.code === 'FUTURE_PLAN_RESPONSE_BUDGET');
});

// These are pure private-draft checks. The authority/documents deliberately
// stand in for host-proven reads; no model delivery or durable planner is claimed.
function operationGroup(x, sourcePlan = x.source) {
  const request = makeMaterialUpdatePlanRequest(x.basis, x.design, sourcePlan, x.protection);
  const group = makeMaterialPlanOperationGroup(hashNarrativeValue({ application: 'pure-only' }),
    hashNarrativeValue({ evidence: 'pure-only' }), request);
  const context = { design: x.design, sourcePlan, protection: x.protection, expectedBasis: x.basis };
  const batches = [], emptyPatch = () => ({ upsertNodes: [], removeNodes: [], addLinks: [], removeLinks: [] });
  const authority = sourcePlan ? x.authority : { nodes: [], links: [], entries: [], assertions: [], networkRecords: [], windows: [] };
  const add = patch => { const batch = appendMaterialPlanOperationBatch(group, batches, { ...emptyPatch(), ...patch }); batches.push(batch); return batch; };
  const propose = () => prepareMaterialPlanOperationProposal(group, batches, context, authority);
  const cover = proposal => {
    const documents = proposal.affectedChapters.map(chapter => compileMaterialPlanAffectedChapterDocument(proposal, sourcePlan, chapter));
    const items = documents.map(document => ({ chapter: document.chapter, documentHash: document.hash,
      disposition: sourcePlan ? 'revise' : 'add', rationale: '逐章检查完整前后安排，尚未改写或解决正文问题。' }));
    const coverage = [];
    for (let i = 0; i < items.length; i += 24) coverage.push(appendMaterialPlanCoverageBatch(proposal, coverage, items.slice(i, i + 24), documents));
    return { documents, items, coverage };
  };
  const seal = (coverage, documents) => sealMaterialPlanOperationGroup(group, batches, coverage, context, authority, documents);
  return { group, context, batches, authority, add, propose, cover, seal, emptyPatch };
}

test('material operation group covers all 400 chapters of a volume without widening ordinary writer limits', t => {
  const x = updateInputs(t, 'empty-book', { count: 400 }), g = operationGroup(x);
  const original = hashNarrativeValue(x.source), volume = x.source.nodes.find(node => node.kind === 'volume');
  const patch = { upsertNodes: [{ node: { ...volume, intent: '整卷的主题与人物变化需要逐章重新核对。' }, expectedHash: hashNarrativeValue(volume) }] };
  assert.throws(() => x.run({ ...x.submission, patch: { ...g.emptyPatch(), ...patch } }), error => error.code === 'FUTURE_PLAN_RESPONSE_BUDGET');
  g.add(patch); const proposal = g.propose();
  assert.deepEqual(proposal.affectedChapters, Array.from({ length: 400 }, (_, i) => i + 1));
  const { coverage, documents, items } = g.cover(proposal);
  assert.equal(coverage.length, 17);
  assert.throws(() => g.seal(coverage.slice(0, -1), documents), error => error instanceof DomainError);
  assert.throws(() => appendMaterialPlanCoverageBatch(proposal, [], items.slice(0, 25), documents), error => error instanceof DomainError);
  assert.throws(() => appendMaterialPlanCoverageBatch(proposal, [], [items[0], items[0]], documents), error => error instanceof DomainError);
  assert.throws(() => g.seal(coverage, documents.slice(0, -1)), error => error instanceof DomainError);
  const forged = structuredClone(documents); forged[399].text = '只有摘要，没有完整原件。';
  assert.throws(() => g.seal(coverage, forged), error => error instanceof DomainError);
  const sealed = g.seal(coverage, documents);
  assert.equal(sealed.plan.nodes.filter(node => node.kind === 'chapter').length, 400);
  assert.equal(sealed.plan.nodes.find(node => node.id === volume.id).intent, patch.upsertNodes[0].node.intent);
  assert.equal(Object.hasOwn(sealed, 'activated'), false);
  assert.equal(hashNarrativeValue(x.source), original);
  assert.deepEqual(sealed.creationRef, x.design.ref);
  const root = x.source.nodes.find(node => node.kind === 'book'), whole = operationGroup(x);
  whole.add({ upsertNodes: [{ node: { ...root, intent: '未落笔的全书意图改变，同样需要所有章节检查。' }, expectedHash: hashNarrativeValue(root) }] });
  assert.equal(whole.propose().affectedChapters.length, 400);
  assert.throws(() => whole.seal([], []), error => error instanceof DomainError);
});

test('material operation batches permit atomic suffix renumbering but reject incomplete or oversized direct chapter edits', t => {
  const x = updateInputs(t, 'rewrite-from', { count: 50, accepted: 50, chapter: 2 }), g = operationGroup(x);
  const edits = x.source.nodes.filter(node => node.kind === 'chapter' && node.chapter >= 2 && node.chapter !== 26)
    .map(node => ({ node: { ...node, chapter: 52 - node.chapter, order: 52 - node.chapter }, expectedHash: hashNarrativeValue(node) }));
  g.add({ upsertNodes: edits.slice(0, 12) });
  assert.throws(g.propose, error => error instanceof DomainError, 'an incomplete renumbering cannot become a draft');
  for (let i = 12; i < edits.length; i += 12) g.add({ upsertNodes: edits.slice(i, i + 12) });
  const proposal = g.propose(), { coverage, documents } = g.cover(proposal), sealed = g.seal(coverage, documents);
  assert.equal(sealed.plan.nodes.find(node => node.id === 'chapter-2').chapter, 50);
  assert.equal(sealed.plan.nodes.find(node => node.id === 'chapter-50').chapter, 2);
  assert.deepEqual(sealed.plan.nodes.find(node => node.id === 'chapter-1'), x.source.nodes.find(node => node.id === 'chapter-1'));
  const broad = operationGroup(x);
  broad.add({ upsertNodes: x.source.nodes.filter(node => node.kind === 'scene' && Number(node.parentId.split('-')[1]) >= 2).slice(0, 25)
    .map(node => ({ node: { ...node, intent: '单批直接改25章不能冒充分批。' }, expectedHash: hashNarrativeValue(node) })) });
  assert.throws(broad.propose, error => error instanceof DomainError);
});

test('material operation groups preserve prefix dependencies and exact original read authority across batches', t => {
  const reason = { chapter: 1, candidateId: 'accepted-1', contextId: 'context-1' };
  const x = updateInputs(t, 'future-only', { count: 50, accepted: 1, protection: [{ nodeId: 'scene-50', reasons: [reason] }] });
  const volume = x.source.nodes.find(node => node.kind === 'volume'), protectedScene = x.source.nodes.find(node => node.id === 'scene-50');
  for (const patch of [
    { upsertNodes: [{ node: { ...volume, intent: '卷内已有正式前缀，不可修改。' }, expectedHash: hashNarrativeValue(volume) }] },
    { upsertNodes: [{ node: { ...protectedScene, intent: '正文已读到的未来安排。' }, expectedHash: hashNarrativeValue(protectedScene) }] },
    { addLinks: [{ from: 'scene-2', to: 'scene-50', relation: 'causes' }] },
  ]) {
    const g = operationGroup(x); g.add(patch); assert.throws(g.propose, error => error.code === 'FUTURE_PLAN_PROTECTED');
  }
  const g = operationGroup(x), node = x.source.nodes.find(node => node.id === 'scene-2');
  g.add({ upsertNodes: [{ node: { ...node, intent: '合法未来改动。' }, expectedHash: hashNarrativeValue(node) }] });
  g.authority.nodes = x.source.nodes.filter(item => item.id !== node.id);
  assert.throws(g.propose, error => error.code === 'FUTURE_PLAN_NOT_READ');
  g.authority.nodes = x.source.nodes;
  const proposal = g.propose(), { coverage, documents } = g.cover(proposal);
  assert.throws(() => g.seal(coverage, []), error => error instanceof DomainError);
  const differentSource = structuredClone(x.source); differentSource.nodes.find(item => item.id === node.id).intent = '被替换的原版。';
  assert.throws(() => compileMaterialPlanAffectedChapterDocument(proposal, differentSource, 2), error => error instanceof DomainError);
  const altered = structuredClone(coverage); altered[0].items[0].rationale = '篡改已封存批。';
  assert.throws(() => g.seal(altered, documents), error => error instanceof DomainError);
  assert.equal(g.seal(coverage, documents).changed, true);
  const later = x.source.nodes.find(item => item.id === 'scene-3');
  g.add({ upsertNodes: [{ node: { ...later, intent: '处置核对之后又改变草稿。' }, expectedHash: hashNarrativeValue(later) }] });
  assert.throws(() => g.seal(coverage, documents), error => error instanceof DomainError, 'earlier coverage cannot endorse a later draft');
});

test('material operation groups create an unplanned book across batches and reject replay or duplicate edits', t => {
  const x = updateInputs(t, 'empty-book'), g = operationGroup(x, null);
  const bookAndVolume = x.source.nodes.filter(node => node.kind === 'book' || node.kind === 'volume');
  g.add({ upsertNodes: bookAndVolume.map(node => ({ node, expectedHash: null })) });
  assert.throws(g.propose, error => error instanceof DomainError);
  g.add({ upsertNodes: x.source.nodes.filter(node => node.kind === 'chapter' || node.kind === 'scene').map(node => ({ node, expectedHash: null })) });
  const proposal = g.propose(), { coverage, documents } = g.cover(proposal), sealed = g.seal(coverage, documents);
  assert(sealed.plan.nodes.every(node => node.id.startsWith(g.group.request.nodeNamespace)));
  assert.equal(sealed.plan.nodes.filter(node => node.kind === 'book').length, 1);
  const reordered = [...g.batches].reverse();
  assert.throws(() => prepareMaterialPlanOperationProposal(g.group, reordered, g.context, g.authority), error => error instanceof DomainError);
  const different = makeMaterialPlanOperationGroup(hashNarrativeValue({ application: 'another' }), g.group.impactEvidenceHash, g.group.request);
  assert.throws(() => prepareMaterialPlanOperationProposal(different, g.batches, g.context, g.authority), error => error instanceof DomainError);
  const duplicate = operationGroup(x), node = x.source.nodes.find(item => item.id === 'scene-2');
  const patch = { upsertNodes: [{ node: { ...node, intent: '重复选择不可覆盖。' }, expectedHash: hashNarrativeValue(node) }] };
  assert.throws(() => duplicate.add({ upsertNodes: Array.from({ length: 97 }, () => patch.upsertNodes[0]) }), error => error instanceof DomainError);
  assert.throws(() => duplicate.add({ upsertNodes: [{ ...patch.upsertNodes[0], node: { ...node, intent: '字'.repeat(50001) } }] }), error => error instanceof DomainError);
  duplicate.add(patch);
  assert.throws(() => { duplicate.add(patch); duplicate.propose(); }, error => error instanceof DomainError);
});

test('material planner target requires an existing draft chapter and its canonical read, never removal coverage', t => {
  const x = updateInputs(t, 'future-only', { count: 4, accepted: 2 }), original = hashNarrativeValue(x.source);
  const owner = { projectId: x.source.projectId, applicationId: 'pure-planning-application', taskId: x.basis.taskId,
    applicationHash: hashNarrativeValue({ application: 'target-content-regression' }), evidenceHash: hashNarrativeValue({ evidence: 'trusted-catalog-only' }) };
  // Only the content workflow is exercised. This trusted catalog and in-memory
  // history stand in for the persistence host; no request, bill or DB adoption
  // is manufactured, and no source/evidence authentication is claimed here.
  const application = { id: owner.applicationId, header: { version: 'material-application-header-v1' }, source: { applicationHash: owner.applicationHash }, impactEvidence: { hash: owner.evidenceHash } };
  const documents = new Map(), add = doc => { documents.set(doc.id, doc); return doc.id; };
  const mandatory = [add(materialPlanDocument('design', '允许范围', x.request)),
    add(materialPlanDocument('design', '候选设计', x.design))];
  const nodeIds = x.source.nodes.map(node => add(materialPlanDocument('plan-node', node.title, node)));
  for (const link of x.source.links) add(materialPlanDocument('plan-link', `${link.from} → ${link.to}`, link));
  const targetId = add(materialPlanDocument('target', '新材料的未来安排', { title: '新材料需要落实到仍存在的未来章节。' }));
  const workflow = new MaterialApplicationPlanWorkflow(() => ({ documents, mandatory, targetIds: [targetId], source: {
    application: { hash: owner.applicationHash, planRequest: x.request, design: x.design, sourcePlan: x.source, protection: x.protection },
    evidence: { applicationId: owner.applicationId, hash: owner.evidenceHash },
  } }));
  const prior = [];
  const next = () => {
    const work = workflow.nextWork(application, prior); assert.ok(work);
    return compileMaterialApplicationPlanScope(owner, prior.length, materialApplicationPlanPreviousHash(owner, prior), work);
  };
  const advance = (action, extra = {}) => {
    const scope = next(), submission = { version: 'material-application-plan-submission-v1', scopeHash: scope.hash,
      action, notes: '仅验证规划内容合同。', ...extra };
    assert.deepEqual(workflow.validateSubmission(application, scope, submission, prior), submission);
    const result = materialApplicationPlanResult(scope, `pure-content-step-${prior.length}`, submission, prior.length);
    prior.push({ scope, result, workHash: materialApplicationPlanWorkHash(scope, result), createdAt: prior.length });
    return scope.input;
  };
  const readDocument = id => {
    let start = 0;
    for (;;) {
      advance('read', { query: { kind: 'document', id, start } });
      const page = next().input.page; assert.equal(page.id, id); assert.equal(page.start, start);
      advance('acknowledge');
      if (page.end === page.total) return;
      start = page.end;
    }
  };
  while (next().input.stage === 'sources') advance('acknowledge');
  for (const id of nodeIds) readDocument(id);
  const scene = x.source.nodes.find(node => node.id === 'scene-3');
  advance('operations', { patch: {
    upsertNodes: [{ node: { ...scene, intent: '新材料落实到保留的第三章。' }, expectedHash: hashNarrativeValue(scene) }],
    removeNodes: ['chapter-4', 'scene-4'].map(id => ({ id, expectedHash: hashNarrativeValue(x.source.nodes.find(node => node.id === id)) })),
    addLinks: [], removeLinks: [],
  } });
  advance('prepare');
  const covered = [];
  while (next().input.stage === 'coverage') {
    const input = next().input;
    if (input.page && input.page.end < input.page.total) { advance('acknowledge'); continue; }
    advance('cover', { item: { chapter: input.required.chapter, documentHash: input.required.hash,
      disposition: input.required.chapter === 4 ? 'remove' : 'revise', rationale: '完整核对本章旧计划与新草稿。' } });
    covered.push(input.required.chapter);
  }
  assert.deepEqual(covered, [3, 4]);
  while (next().input.page) advance('acknowledge');
  const targetHash = next().input.required.hash;
  const disposition = chapter => ({ item: { targetHash, scopeEffect: 'future-only', chapters: [chapter], rationale: '在该章落实目标。' } });
  assert.throws(() => advance('target', disposition(4)), error => error.code === 'MATERIAL_APPLICATION_PLAN_TARGET_NOT_READ',
    'a fully read removal document cannot make deleted chapter 4 a target');
  assert.throws(() => advance('target', disposition(3)), error => error.code === 'MATERIAL_APPLICATION_PLAN_TARGET_NOT_READ',
    'existing chapter 3 also needs its canonical draft, not just before/after coverage');
  advance('read', { query: { kind: 'catalog', category: 'draft-chapter', offset: 0 } });
  const draft = next().input.catalog.items.find(item => item.label === '草稿第3章'); assert.ok(draft);
  assert.ok(draft.id.startsWith('draft-chapter:')); readDocument(draft.id);
  advance('target', disposition(3)); advance('finish');
  const checkpoint = workflow.checkpoint(application, prior);
  assert.equal(checkpoint.status, 'prepared'); assert.deepEqual(checkpoint.targets.map(item => item.chapters), [[3]]);
  assert.equal(checkpoint.draft.plan.nodes.some(node => node.kind === 'chapter' && node.chapter === 4), false);
  assert.equal(hashNarrativeValue(x.source), original);
});

/** Pure workflow replay only. The production paid delivery/adoption chain is
 * covered by material-application-structure.test; this fixture is not a bill. */
const inputPages = input => input.pages ?? (input.page ? [input.page] : []);
function structuralWorkflow(t, withTarget = false, options = {}) {
  const x = updateInputs(t, 'rewrite-from'), owner = { projectId: x.source.projectId, applicationId: 'pure-structural-material',
    taskId: x.basis.taskId, applicationHash: hashNarrativeValue('structural-application'), evidenceHash: hashNarrativeValue('structural-evidence') };
  const application = { id: owner.applicationId, projectId: owner.projectId, parentTaskId: owner.taskId,
    header: { version: 'material-application-header-v2', ...(options.v3 ? { plannerInputVersion: 'material-application-plan-input-v3' } : {}) },
    source: { version: 'material-application-source-v2', applicationHash: owner.applicationHash }, impactEvidence: { hash: owner.evidenceHash } };
  const documents = new Map(), add = doc => { documents.set(doc.id, doc); return doc.id; };
  const mandatory = (options.mandatory ?? [materialPlanDocument('design', '作者要求', { intent: '保留记忆并重新安排后缀。' })]).map(add);
  const nodes = x.source.nodes.map(node => add(materialPlanDocument('plan-node', node.title, node)));
  const originals = new Map(), identities = [], manuscripts = new Map();
  for (let chapter = 1; chapter <= 3; chapter++) {
    const text = chapter === 2 ? '𠮷\\"甲'.repeat(2200) : `第${chapter}章，医生记得。`, id = `original-${chapter}`, textHash = hashText(text);
    originals.set(id, { id, projectId: owner.projectId, chapter, baseCanonRevision: chapter - 1, text, textHash });
    identities.push({ chapter, candidateId: id, canonRevision: chapter, baseCanonRevision: chapter - 1, textHash, codePoints: [...text].length });
    manuscripts.set(chapter, add(materialPlanDocument('manuscript', `旧第${chapter}章`, { chapter, candidateId: id, canonRevision: chapter, textHash, text })));
  }
  const materials = (options.materials ?? [materialPlanDocument('material', '完整作者材料', { requirement: '保留记忆。'.repeat(2000) })]).map(add);
  const material = materials[0];
  const targetIds = withTarget ? [add(materialPlanDocument('target', '记忆要求', { title: '医生不能忘记投递。' }))] : [];
  const catalog = { documents, mandatory, targetIds, originals,
    structureBasis: { projectId: owner.projectId, canonRevision: 3, chapterCount: 3, policyHash: x.basis.policyHash,
      designRef: x.source.creationRef, publicationId: null, restorationGeneration: 0, plan: x.source, originals: identities },
    source: { application: { hash: owner.applicationHash, planRequest: x.request, design: x.design, sourcePlan: x.source,
      protection: x.protection, creationRef: x.design.ref, scope: { kind: 'rewrite-from', chapter: 2 },
      intent: '保留记忆并重新安排后缀。', changeSet: [] }, evidence: { applicationId: owner.applicationId, hash: owner.evidenceHash } } };
  const workflow = new MaterialApplicationPlanWorkflow(() => catalog), prior = [];
  const next = () => { const spec = workflow.nextWork(application, prior); assert.ok(spec);
    return compileMaterialApplicationPlanScope(owner, prior.length, materialApplicationPlanPreviousHash(owner, prior), spec); };
  const submission = (scope, action, more = {}) => ({ version: 'material-application-plan-submission-v2', scopeHash: scope.hash, action, notes: '纯内容验证。', ...more });
  const advance = (action, more = {}) => { const scope = next(), value = submission(scope, action, more);
    assert.equal(Value.Check(materialApplicationPlanSubmissionSchema(scope), value), true);
    workflow.validateSubmission(application, scope, value, prior);
    const result = materialApplicationPlanResult(scope, `content-${prior.length}`, value, prior.length);
    prior.push({ scope, result, workHash: materialApplicationPlanWorkHash(scope, result), createdAt: prior.length }); return scope.input; };
  const read = id => { let start = 0; do {
    advance('read', { query: { kind: 'document', id, start } }); const [page] = inputPages(next().input); assert.equal(page.start, start);
    advance('acknowledge'); start = page.end; if (start === page.total) break;
  } while (true); };
  const cover = () => { while (next().input.stage === 'coverage') {
    const input = next().input;
    if (inputPages(input)[0]?.end < inputPages(input)[0]?.total) advance('acknowledge');
    else advance('cover', { item: { chapter: input.required.chapter, documentHash: input.required.hash,
      disposition: 'remove', rationale: '完整核对删除的计划章节。' } });
  } };
  const fail = (action, more = {}) => { const scope = next(); assert.throws(() => workflow.validateSubmission(application, scope, submission(scope, action, more), prior), error => error instanceof DomainError); };
  if (options.autoSources !== false) while (next().input.stage === 'sources') advance('acknowledge');
  const emptyPatch = () => ({ upsertNodes: [], removeNodes: [], addLinks: [], removeLinks: [] });
  const remove = (...ids) => ids.map(id => ({ id, expectedHash: hashNarrativeValue(x.source.nodes.find(node => node.id === id)) }));
  const range = chapter => { const original = identities[chapter - 1]; return { revisionId: original.candidateId,
    textHash: original.textHash, start: 0, end: original.codePoints }; };
  return { x, application, owner, catalog, workflow, prior, nodes, manuscripts, material, materials, next, advance, read, cover, fail, emptyPatch, remove, range,
    checkpoint: () => workflow.checkpoint(application, prior) };
}

for (const v3 of [false, true]) test(`structural material deletion requires complete real pages and a global verification even with no targets (${v3 ? 'v3' : 'v2'})`, t => {
  const f = structuralWorkflow(t, false, { v3, ...(v3 ? { materials: Array.from({ length: 5 }, (_, index) => materialPlanDocument('material', `要求${index}`, { index, text: '记忆。'.repeat(200) })) } : {}) }), before = hashNarrativeValue(f.x.source);
  for (const id of f.nodes) f.read(id);
  f.advance('read', { query: { kind: 'document', id: f.manuscripts.get(2), start: 0 } });
  assert.ok(inputPages(f.next().input)[0].end < inputPages(f.next().input)[0].total);
  f.fail('delete-source', { candidateId: 'original-2' });
  f.fail('map-output', { output: { chapter: 2, nodeId: 'chapter-2', seed: 'draft', sources: [f.range(2)] } });
  f.advance('acknowledge'); f.read(f.manuscripts.get(2)); f.read(f.manuscripts.get(3));
  f.advance('delete-source', { candidateId: 'original-2' }); f.advance('delete-source', { candidateId: 'original-2', deleted: false });
  assert.equal(f.next().input.progress.deleted, 0);
  for (const candidateId of ['original-2','original-3']) f.advance('delete-source', { candidateId });
  f.advance('operations', { patch: { ...f.emptyPatch(), removeNodes: f.remove('chapter-2','scene-2','chapter-3','scene-3') } });
  f.advance('prepare'); f.cover();
  assert.equal(f.next().input.stage, 'deletion-sources'); f.fail('finish');
  const sourcePages = [];
  while (f.next().input.stage === 'deletion-sources') { sourcePages.push(...inputPages(f.next().input).map(page => page.id)); f.advance('acknowledge'); }
  assert.ok(sourcePages.includes(f.manuscripts.get(1)), 'zero output rereads the entire retained prefix too');
  for (const id of f.materials) assert.ok(sourcePages.includes(id));
  assert.equal(f.next().input.required.verificationId, 'manifest');
  f.fail('finish');
  while (inputPages(f.next().input)[0]?.end < inputPages(f.next().input)[0]?.total) {
    const input = f.next().input;
    f.fail('verify-deletion', { item: { verificationId: 'manifest', documentHash: input.required.hash, status: 'supported', rationale: '不可只看部分。' } });
    f.advance('acknowledge');
  }
  const input = f.next().input;
  f.advance('verify-deletion', { item: { verificationId: 'manifest', documentHash: input.required.hash, status: 'supported', rationale: '完整核对材料、保留前缀和全部删除。' } });
  f.advance('finish'); const checkpoint = f.checkpoint();
  assert.equal(checkpoint.status, 'prepared'); assert.equal(checkpoint.version, 'material-application-plan-checkpoint-v2');
  assert.equal(checkpoint.structure.manifest.finalChapterCount, 1); assert.deepEqual(checkpoint.structure.manifest.outputs, []);
  assert.deepEqual(checkpoint.targets, []); assert.deepEqual(checkpoint.deletionVerifications.map(item => item.verificationId), ['manifest']);
  assert.equal(checkpoint.structure.reads.some(item => item.id === f.material || item.id === f.manuscripts.get(1)), false,
    'later verification reads do not mutate the already prepared manifest read commitment');
  const authority = materialPlanStructureAuthority(f.catalog, checkpoint.structure.reads);
  validateStructureRevision(checkpoint.structure.manifest, authority.basis, authority.authority);
  assert.deepEqual(new MaterialApplicationPlanWorkflow(() => f.catalog).checkpoint(f.application, f.prior), checkpoint);
  assert.equal(hashNarrativeValue(f.x.source), before);
});

test('structural material targets bind exact normalized output and amend invalidates all old coverage', t => {
  const f = structuralWorkflow(t, true); for (const id of f.nodes) f.read(id);
  for (const chapter of [2,3]) f.read(f.manuscripts.get(chapter));
  const output = { chapter: 2, nodeId: 'chapter-2', seed: 'draft', sources: [f.range(2),f.range(3)] };
  f.advance('map-output', { output }); f.advance('truncate-outputs', { count: 0 }); f.advance('map-output', { output });
  f.advance('operations', { patch: { ...f.emptyPatch(), removeNodes: f.remove('chapter-3','scene-3') } });
  f.advance('prepare'); f.cover();
  while (f.next().input.page) f.advance('acknowledge');
  const targetHash = f.next().input.required.hash;
  const item = { targetHash, scopeEffect: 'rewrite-required', chapters: [2], outputs: [{ chapter: 2, nodeId: 'chapter-2', outputHash: hashNarrativeValue(output) }],
    deletedSourceIds: [], rationale: '合并后的第二章落实原始记忆要求。' };
  f.fail('target', { item });
  f.advance('read', { query: { kind: 'catalog', category: 'draft-chapter', offset: 0 } });
  const draft = f.next().input.catalog.items.find(item => item.label === '草稿第2章'); assert.ok(draft); f.read(draft.id);
  f.fail('target', { item: { ...item, outputs: [{ ...item.outputs[0], outputHash: hashNarrativeValue('old numeric chapter is not an output') }] } });
  f.advance('target', { item });
  assert.equal(f.next().input.stage, 'finish'); f.advance('amend');
  assert.equal(f.next().input.stage, 'edit'); assert.equal(f.next().input.progress.addressed, 0); assert.equal(f.next().input.progress.covered, 0);
  f.advance('prepare'); assert.equal(f.next().input.stage, 'coverage'); f.fail('finish'); f.cover();
  while (f.next().input.page) f.advance('acknowledge');
  f.fail('target', { item }); f.read(draft.id); f.advance('target', { item }); f.advance('finish');
  const checkpoint = f.checkpoint(); assert.deepEqual(checkpoint.targets, [item]); assert.equal(checkpoint.structure.manifest.outputs.length, 1);
  assert.deepEqual(checkpoint.deletionVerifications, []); assert.deepEqual(checkpoint.draft.creationRef, f.x.design.ref);
});

test('material tool versions stay closed and old v1 cannot submit structural actions', t => {
  const f = structuralWorkflow(t), scope = f.next(), schema = materialApplicationPlanSubmissionSchema(scope);
  const base = { version: 'material-application-plan-submission-v2', scopeHash: scope.hash, notes: '' };
  assert.equal(Value.Check(schema, { ...base, action: 'truncate-outputs', count: 0 }), true);
  assert.equal(Value.Check(schema, { ...base, action: 'delete-source', candidateId: 'old', deleted: false }), true);
  assert.equal(Value.Check(schema, { ...base, action: 'finish', deleted: false }), false);
  assert.equal(Value.Check(schema, { ...base, action: 'target', item: { targetHash: hashNarrativeValue('target'), scopeEffect: 'deleted-source',
    chapters: [], outputs: [], deletedSourceIds: ['old'], rationale: '删除原文处置。' } }), true);
  const old = compileMaterialApplicationPlanScope(f.owner, 0, materialApplicationPlanPreviousHash(f.owner, []),
    { input: { version: 'material-application-plan-input-v1' } });
  const oldSchema = materialApplicationPlanSubmissionSchema(old);
  assert.equal(Value.Check(oldSchema, { ...base, version: 'material-application-plan-submission-v1', scopeHash: old.hash, action: 'finish' }), true);
  assert.equal(Value.Check(oldSchema, { ...base, version: 'material-application-plan-submission-v1', scopeHash: old.hash, action: 'truncate-outputs', count: 0 }), false);
  assert.throws(() => materialPlanStructureAuthority(f.catalog, [{ id: f.manuscripts.get(2), hash: hashNarrativeValue('forged') }]));
});

test('material v3 batches 80 sources with exact legacy coverage, Unicode offsets and a 64-page ceiling', t => {
  const docs = Array.from({ length: 80 }, (_, index) => materialPlanDocument('material', `材料${index}`, { index, text: '𠮷甲'.repeat(390) }));
  const consume = f => {
    const batches = [], text = new Map();
    while (f.next().input.stage === 'sources') {
      const scope = f.next(), pages = inputPages(scope.input);
      assert.equal(JSON.stringify(f.next()), JSON.stringify(scope), 'preparing again does not advance source coverage');
      if (scope.input.version.endsWith('v3')) validateMaterialApplicationPlanBatchInput(scope.input);
      buildMaterialApplicationPlanPacket(scope); batches.push(pages.length);
      assert.ok(pages.length <= 64); assert.ok(pages.reduce((n, page) => n + [...page.text].length, 0) <= 8000);
      for (const page of pages) {
        const points = text.get(page.id) ?? []; assert.equal(page.start, points.length);
        points.push(...page.text); assert.equal(page.end, points.length); text.set(page.id, points);
      }
      f.advance('acknowledge');
    }
    return { batches, text: new Map([...text].map(([id, points]) => [id, points.join('')])) };
  };
  const old = structuralWorkflow(t, false, { mandatory: docs, autoSources: false }), legacy = consume(old);
  assert.equal(legacy.batches.length, 80); assert.ok(legacy.batches.every(n => n === 1));
  for (const work of old.prior) {
    assert.equal(work.scope.input.version, 'material-application-plan-input-v2');
    assert.equal(Object.hasOwn(work.scope.input, 'pages'), false);
  }
  const oldNext = JSON.stringify(old.next().input);
  assert.equal(JSON.stringify(new MaterialApplicationPlanWorkflow(() => old.catalog).nextWork(old.application, old.prior).input), oldNext);
  const fresh = structuralWorkflow(t, false, { v3: true, mandatory: docs, autoSources: false }), batch = consume(fresh);
  assert.ok(batch.batches.length >= 8 && batch.batches.length <= 10, `expected about 10 requests, got ${batch.batches.length}`);
  assert.deepEqual(batch.text, legacy.text); assert.deepEqual(batch.text, new Map(docs.map(doc => [doc.id, doc.text])));
  // Changing the recipe cannot reuse cached v3 coverage as legacy v2 history.
  delete fresh.application.header.plannerInputVersion;
  assert.throws(() => fresh.next(), error => error instanceof DomainError);
  const tinyDocs = Array.from({ length: 80 }, (_, index) => materialPlanDocument('material', '短材料', { index }));
  assert.deepEqual(consume(structuralWorkflow(t, false, { v3: true, mandatory: tinyDocs, autoSources: false })).batches, [64, 16]);
  t.diagnostic(`80 source documents: legacy ${legacy.batches.length} requests, batch ${batch.batches.length}; identical full text coverage`);
});

test('material v3 rejects forged batch pages atomically and isolates image metadata from adjacent sources', t => {
  const visual = { version: 'book-source-image-v1', source: { materialId: 'fixture-image', version: 1, hash: hashText('source') },
    artifactHash: hashText('artifact'), view: { hash: hashText('pixels'), bytes: 1, mimeType: 'image/png', width: 1, height: 1, colourSpace: 'srgb', bitDepth: 8 } };
  // This pure fixture tests batching only; actual pixels and transport delivery are tested by the provider suite.
  const docs = [materialPlanDocument('material', '前文', { text: '前文' }),
    materialPlanDocument('material', '图像', { text: '场景参考' }, visual),
    materialPlanDocument('material', '后文', { text: '后文' })];
  const f = structuralWorkflow(t, false, { v3: true, mandatory: docs, autoSources: false });
  assert.deepEqual(f.next().input.pages.map(page => page.id), [docs[0].id]); f.advance('acknowledge');
  assert.deepEqual(f.next().input.pages.map(page => page.id), [docs[1].id]); assert.deepEqual(f.next().input.visual, visual);
  f.advance('acknowledge'); assert.deepEqual(f.next().input.pages.map(page => page.id), [docs[2].id]); f.advance('acknowledge');
  const plain = structuralWorkflow(t, false, { v3: true, mandatory: [docs[0], docs[2]], autoSources: false });
  const scope = plain.next(), before = JSON.stringify(scope);
  for (const mutate of [input => { input.pages[1].text = '伪造'; }, input => { input.pages[1].hash = hashText('wrong'); },
    input => { input.pages.reverse(); }, input => { input.pages.pop(); }]) {
    const input = structuredClone(scope.input); mutate(input);
    assert.throws(() => {
      const forged = compileMaterialApplicationPlanScope(plain.owner, 0, scope.previousWorkHash, { input });
      plain.workflow.validateSubmission(plain.application, forged,
        { version: 'material-application-plan-submission-v2', scopeHash: forged.hash, action: 'acknowledge', notes: '' }, plain.prior);
    }, error => error instanceof DomainError);
    assert.equal(JSON.stringify(plain.next()), before); assert.equal(plain.prior.length, 0);
  }
  plain.advance('acknowledge'); assert.equal(plain.next().input.stage, 'edit');
  assert.throws(() => validateMaterialApplicationPlanBatchInput({ ...scope.input, stage: 'coverage' }));
  assert.throws(() => validateMaterialApplicationPlanBatchInput({ ...scope.input, visual }));
});

test('material v3 applies body and complete escaped-envelope limits independently', t => {
  const doc = materialPlanDocument('material', '大材料', { text: '𠮷\\"'.repeat(4000) });
  const f = structuralWorkflow(t, false, { v3: true, mandatory: [doc], autoSources: false });
  const chunks = [];
  while (f.next().input.stage === 'sources') {
    const { input } = f.next(); assert.equal(input.pages.length, 1);
    const page = input.pages[0]; assert.equal(page.end - page.start, [...page.text].length);
    chunks.push(page.text); f.advance('acknowledge');
  }
  assert.equal(chunks.join(''), doc.text); assert.ok(chunks.length > 1);
  const scope = f.prior[0].scope, bad = structuredClone(scope.input);
  bad.pages[0].text += '𠮷'; bad.pages[0].end++; bad.pages[0].total = Math.max(bad.pages[0].end, bad.pages[0].total);
  assert.throws(() => validateMaterialApplicationPlanBatchInput(bad), { code: 'MATERIAL_APPLICATION_PLAN_INPUT_LIMIT' });
  const tiny = structuredClone(scope.input); tiny.pages[0] = { ...tiny.pages[0], text: '甲', start: 0, end: 1, total: 1 };
  const oversized = { ...tiny, notes: '甲'.repeat(120000) };
  assert.throws(() => compileMaterialApplicationPlanScope(f.owner, 0, scope.previousWorkHash, { input: oversized }), { code: 'MATERIAL_APPLICATION_PLAN_INPUT_LIMIT' });
  const escaped = { ...tiny, notes: '"'.repeat(30000) };
  const fitsScope = compileMaterialApplicationPlanScope(f.owner, 0, scope.previousWorkHash, { input: escaped });
  assert.ok([...JSON.stringify(fitsScope)].length < 120000);
  assert.throws(() => buildMaterialApplicationPlanPacket(fitsScope), { code: 'MATERIAL_APPLICATION_PLAN_INPUT_LIMIT' });
});
