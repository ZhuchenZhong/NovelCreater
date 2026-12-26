import assert from 'node:assert/strict';
import test from 'node:test';
import { hashText } from '../dist/core/validation.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { materialImpactReviewContext, validateMaterialImpactReviewContext, MATERIAL_IMPACT_REVIEW_INSTRUCTIONS } from '../dist/creation/material-impact-context.js';
import { compileBookSourceCandidateCommitment } from '../dist/book-closure/source-candidate-domain.js';
import { buildBookSourceReviewV2Input, validateBookSourceReviewInput, validateBookSourceReviewSubmission } from '../dist/book-closure/source-review-domain.js';
import { bookSourceReviewOperationFor, bookSourceReviewOperation, bookSourceReviewV2Operation, bookSourceReviewImageOperation } from '../dist/agent/book-source-review-operation.js';
import { compileBookIssueOriginals, buildBookIssueReviewV2Input } from '../dist/book-closure/issue-review-v2-domain.js';
import { bookIssueReviewOperationFor, bookIssueReviewV2Operation } from '../dist/agent/book-issue-review-operation.js';
import { closureIssueHash } from '../dist/book-closure/ledger.js';
import { bookReviewOperationPacket, assertBookReviewOperation, leafBookReviewOperation } from '../dist/agent/book-review-operation.js';
import { buildBookReviewPacket } from '../dist/book-closure/leaf-domain.js';
import { validateBookReviewWire } from '../dist/agent/book-review-wire.js';
import { BookReviewWorker } from '../dist/book-closure/worker.js';
import { sourceInput as legacySourceInput } from './helpers/book-source-review-domain-fixture.mjs';

function context() {
  return { version: 'material-impact-context-v1', applicationId: 'application', applicationHash: hash('application'), taskId: 'material-update',
    candidateRef: { version: 'creation-updated-design-ref-v1', taskId: 'material-update', hash: hash('candidate'), inputHash: hash('effective-input') },
    parentRef: { revision: 8, hash: hash('parent-design'), inputHash: hash('parent-input') }, scope: { kind: 'rewrite-from', chapter: 2 },
    sourceBasis: { projectId: 'project', designHash: hash('parent-design'), inputHash: hash('parent-input'),
      canonHash: hash('old-canon'), manuscriptHash: hash('old-manuscript'), planHash: hash('old-plan') } };
}
const candidateBasis = { projectId: 'project', taskId: 'review', runId: 'run', basisHash: hash('review-basis'), inventoryHash: hash('inventory'),
  physicalInventoryHash: hash('physical'), manifestHash: hash('manifest'), sourceId: 'source', sourceHash: hash('source') };
function source(extra = {}) {
  const { sourceId, sourceHash, ...basis } = candidateBasis;
  return buildBookSourceReviewV2Input({ version: 'book-source-review-scope-v2', ...basis, inputLedgerHash: hash('ledger'), purpose: 'source-part',
    source: { itemId: sourceId, contentHash: sourceHash, kind: 'project-brief', status: 'declared', origin: 'author-explicit', requiresIssue: false, requiresPixels: false },
    part: { partId: 'part', contentHash: hash('part') },
    grants: [{ id: 'grant', basisHash: basis.basisHash, kind: 'author-explicit', sourceId, textHash: sourceHash, start: 0, end: 2, text: '原件' }],
    dependencies: [], candidateSet: compileBookSourceCandidateCommitment(candidateBasis, []), candidatePage: null, ...extra });
}
function image() {
  return { version: 'book-source-image-v1', source: { materialId: 'image', version: 1, hash: hash('image-material') }, artifactHash: hash('image-original'),
    view: { hash: hash('prepared-png'), mimeType: 'image/png', bytes: 100, width: 4, height: 4, colourSpace: 'srgb', bitDepth: 8 } };
}
function issue(extra = {}) {
  const basis = { projectId: 'project', taskId: 'review', runId: 'run', basisHash: hash('review-basis'), inputLedgerHash: hash('ledger') };
  const grant = { id: 'prose-grant', basisHash: basis.basisHash, kind: 'prose', sourceId: 'old-chapter', textHash: hashText('旧稿中衣服是红色。'), start: 0, end: 9, text: '旧稿中衣服是红色。' };
  const body = { issueId: 'issue', version: 1, previousHash: null, roundRevision: 1, origin: 'author-explicit', mandatory: true,
    inventoryItemIds: ['source'], title: '新要求对旧稿的影响', question: '旧稿是否需修改？', disposition: 'open', rationale: '作者明确提出变更。',
    evidence: [{ grantId: grant.id, sourceId: grant.sourceId, textHash: grant.textHash, kind: grant.kind, start: grant.start, end: grant.end, quote: grant.text }], supersededBy: null };
  const original = { ...body, hash: closureIssueHash(body) }, compiled = compileBookIssueOriginals(basis, original, [grant]), first = compiled.pages[0];
  return buildBookIssueReviewV2Input({ version: 'book-issue-review-scope-v2', ...basis, issue: compiled.commitment.issue, originals: compiled.commitment,
    phase: 'original-page', page: first.page, grants: first.grants, previousResult: null, evidenceResult: null,
    coverage: { version: 'book-issue-review-coverage-v1', originalsHash: compiled.commitment.hash, originalPageCount: compiled.commitment.pageCount,
      adoptedOriginalPages: 0, originalResultSetHash: hash([]), pendingCount: 0, pendingHash: hash([]), unavailableCount: 0,
      navigationPageCount: 0, adoptedNavigationPages: 0, navigationResultSetHash: hash([]) }, focus: null, navigation: null, navigationRound: 0, ...extra });
}

test('material impact context binds exact parent/candidate/scope without upgrading legacy basis', () => {
  const value = context(); validateMaterialImpactReviewContext(value, 'project');
  const basis = { version: 'book-review-basis-v3', projectId: 'project', materialImpact: { ...value, version: 'material-impact-source-v1',
    inputHash: value.candidateRef.inputHash, restorationGeneration: 0 } };
  assert.deepEqual(materialImpactReviewContext(basis), value);
  const copy = materialImpactReviewContext(basis); copy.scope.chapter = 99; assert.equal(basis.materialImpact.scope.chapter, 2);
  assert.equal(materialImpactReviewContext({ version: 'book-review-basis-v1' }), undefined);
  assert.equal(materialImpactReviewContext({ version: 'book-review-basis-v2', materialImpact: basis.materialImpact }), undefined);
  for (const mutate of [x => { x.taskId = 'other'; }, x => { x.candidateRef.hash = 'bad'; }, x => { x.sourceBasis.projectId = 'other'; },
    x => { x.sourceBasis.designHash = hash('other-parent'); }, x => { x.sourceBasis.inputHash = hash('other-input'); },
    x => { x.scope.chapter = 0; }, x => { x.scope = { kind: 'future-only', chapter: 2 }; }, x => { x.authorIntent = '不可混入紧凑身份'; }]) {
    const bad = structuredClone(value); mutate(bad); assert.throws(() => validateMaterialImpactReviewContext(bad, 'project'));
  }
});

test('material impact source operation binds context in packet and keeps ordinary/legacy descriptors unchanged', () => {
  const ordinary = source(), input = source({ materialImpact: context() }), operation = bookSourceReviewOperationFor(input);
  assert.equal(bookSourceReviewOperationFor(ordinary), bookSourceReviewV2Operation);
  assert.equal(bookSourceReviewOperationFor(legacySourceInput()), bookSourceReviewOperation);
  assert.notEqual(operation, bookSourceReviewV2Operation); assertBookReviewOperation(operation);
  assert.equal(operation.toolName, 'submit_book_synthesis'); assert.equal(operation.stage, 'synthesis');
  assert.equal(operation.instructions, bookSourceReviewV2Operation.instructions + MATERIAL_IMPACT_REVIEW_INSTRUCTIONS);
  assert.deepEqual(operation.schema, bookSourceReviewV2Operation.schema);
  const packet = bookReviewOperationPacket(operation, input);
  assert.deepEqual(JSON.parse(packet.text), input); assert.notEqual(input.scopeHash, ordinary.scopeHash);
  validateBookReviewWire({ protocol: 'openai-completions', body: JSON.stringify({ messages: [{ role: 'user', content: packet.text }] }) }, packet);
  const changed = structuredClone(input); changed.scope.materialImpact.applicationHash = hash('substituted-application');
  assert.throws(() => validateBookSourceReviewInput(changed));
  const rebound = buildBookSourceReviewV2Input(changed.scope);
  const submission = { version: 'book-source-review-v2', scopeId: input.scopeId, scopeHash: input.scopeHash, purpose: 'source-part',
    status: 'assessed', summary: '只审当前来源。', classification: null, candidateSet: input.scope.candidateSet, candidates: [] };
  validateBookSourceReviewSubmission(submission, input);
  assert.throws(() => validateBookSourceReviewSubmission(submission, rebound));
  const legacy = legacySourceInput(); legacy.scope.materialImpact = context(); assert.throws(() => bookSourceReviewOperationFor(legacy));
});

test('material impact image source retains its visual instructions and exact frozen image descriptor', () => {
  const base = source().scope.source, visual = image();
  const input = source({ materialImpact: context(), visual, source: { ...base, kind: 'author-image-source', requiresPixels: true } });
  const operation = bookSourceReviewOperationFor(input);
  assert.equal(operation.instructions, bookSourceReviewImageOperation.instructions + MATERIAL_IMPACT_REVIEW_INSTRUCTIONS);
  assert.deepEqual(JSON.parse(bookReviewOperationPacket(operation, input).text).scope.visual, visual);
  assert.equal(operation.toolName, 'submit_book_synthesis');
  const mismatched = structuredClone(input.scope); mismatched.materialImpact.sourceBasis.projectId = 'other-project';
  assert.throws(() => buildBookSourceReviewV2Input(mismatched));
});

test('material impact issue operations bind both text and visual contexts while retaining original page grants', () => {
  const ordinary = issue(), input = issue({ materialImpact: context() }), operation = bookIssueReviewOperationFor(input);
  assert.equal(bookIssueReviewOperationFor(ordinary), bookIssueReviewV2Operation);
  assert.equal(operation.instructions, bookIssueReviewV2Operation.instructions + MATERIAL_IMPACT_REVIEW_INSTRUCTIONS);
  assert.equal(operation.toolName, 'submit_book_issue_review'); assert.equal(operation.stage, 'issue-review');
  assert.deepEqual(input.scope.page, ordinary.scope.page); assert.deepEqual(input.scope.grants, ordinary.scope.grants);
  assert.notEqual(input.scopeHash, ordinary.scopeHash); assert.deepEqual(JSON.parse(bookReviewOperationPacket(operation, input).text), input);
  const requirementBody = { version: 'book-visual-requirement-v1', sourceId: 'source', sourceHash: candidateBasis.sourceHash, image: image(),
    author: { purpose: 'requirement', reference: { target: 'character', description: '改为蓝色衣服。', focus: ['衣服'] } } };
  const visualRequirement = { ...requirementBody, hash: hash(requirementBody) };
  const oldVisual = issue({ visualRequirement }), impactVisual = issue({ materialImpact: context(), visualRequirement });
  assert.equal(bookIssueReviewOperationFor(impactVisual).instructions, bookIssueReviewOperationFor(oldVisual).instructions + MATERIAL_IMPACT_REVIEW_INSTRUCTIONS);
  assert.deepEqual(bookIssueReviewOperationFor(impactVisual).schema, bookIssueReviewOperationFor(oldVisual).schema);
  assert.deepEqual(JSON.parse(bookReviewOperationPacket(bookIssueReviewOperationFor(impactVisual), impactVisual).text).scope.visualRequirement, visualRequirement);
  const changed = structuredClone(input.scope); changed.materialImpact.sourceBasis.designHash = hash('wrong-parent');
  assert.throws(() => buildBookIssueReviewV2Input(changed));
});

test('reader sequential leaf excludes proposed material context and full author sources', () => {
  const prose = '她推开木门。', range = { chapter: 1, candidateId: 'old-prose', canonRevision: 1, textHash: hashText(prose), start: 0,
    end: [...prose].length, rangeHash: hashText(prose), text: prose };
  const payload = { version: 'book-reading-unit-v1', projectId: 'project', canonRevision: 1, manifestHash: hash('manifest'), unitId: 'prose-unit', ranges: [range] };
  const unit = { id: 'prose-unit', ordinal: 0, kind: 'prose', hash: hash('prose-unit'), view: 'reader-sequential',
    readerPrefix: { chapter: 1, candidateId: range.candidateId, end: range.end }, prose: null, inventory: null };
  const input = { taskId: 'review', basisHash: hash('review-basis'), unit, payload, read: { id: 'read', projectId: 'project', taskId: 'review',
    callId: 'call', unitId: unit.id, unitHash: unit.hash, basisHash: hash('review-basis'), kind: 'host-retrieval', payloadHash: hash(payload),
    payloadCodePoints: [...JSON.stringify(payload)].length, payloadBytes: Buffer.byteLength(JSON.stringify(payload)), ownerFence: 1, restorationGeneration: 0, claimSequence: 1, createdAt: 1 } };
  const original = buildBookReviewPacket(input), injected = { ...input, materialImpact: context(), authorIntent: '只供作者审查的秘密变更',
    parentDesign: { secret: '旧设定' }, candidateDesign: { secret: '未激活设定' } };
  assert.deepEqual(bookReviewOperationPacket(leafBookReviewOperation, injected), original);
  assert.equal(original.text.includes('materialImpact'), false); assert.equal(original.text.includes('秘密变更'), false);
  assert.equal(leafBookReviewOperation.instructions.includes(MATERIAL_IMPACT_REVIEW_INSTRUCTIONS), false);
});

test('material impact worker stops after source/issue evidence and distinguishes open from unavailable without final-stage calls', async () => {
  // This is a control-flow test, not a replacement for Store admission proofs.
  // In particular an unavailable final assess need not have an unavailable page.
  for (const scenario of [
    { name: 'open impact', reason: 'material-impact-evidence-ready' },
    { name: 'unavailable final assess', unavailableHeads: 1, reason: 'material-impact-unavailable' },
    { name: 'open with unread evidence', needsEvidencePages: 1, reason: 'material-impact-unavailable' },
    { name: 'unavailable source', unavailableSources: 1, reason: 'material-impact-unavailable' },
  ]) {
    const task = { id: 'review', projectId: 'project', basis: { version: 'book-review-basis-v3' }, status: 'running', current: true, reason: null };
    const usage = { totalRequests: 12, pendingRequests: 0, unknownRequests: 0, knownInputTokens: 100, knownOutputTokens: 20 };
    const progress = { totalUnits: 2, assessedUnits: 2, unavailableUnits: 0, nextUnitId: null, usage };
    const calls = [], forbidden = name => () => { calls.push(name); throw new Error(`Impact must not call ${name}`); };
    const store = {
      getBookReviewRuntime: () => ({ connectionId: 'connection' }),
      claimBookReviewTask: () => ({ projectId: 'project', taskId: 'review', token: 'local', fence: 1, restorationGeneration: 0 }),
      heartbeatBookReviewTask() {}, getBookReviewTask: () => structuredClone(task), getBookReviewExecutionProgress: () => structuredClone(progress),
      beginBookReviewSynthesis: () => ({ id: 'run' }), importNextBookReviewLeaf: () => ({ done: true }),
      getBookReviewSynthesis: () => ({ id: 'run' }),
      getBookReviewSynthesisProgress: () => ({ runId: 'run', hostImportFinished: true, issueCount: 1,
        dispositions: { open: scenario.unavailableHeads ? 0 : 1, unavailable: scenario.unavailableHeads ?? 0 } }),
      getBookIssueReviewProgress: () => ({ runId: 'run', issueCount: 1, assessedIssues: 1, navigationRequests: 0, pendingScopeId: null,
        activeIssueId: null, unavailableIssues: 0, needsEvidencePages: scenario.needsEvidencePages ?? 0 }),
      getBookSourceReviewProgress: () => ({ runId: 'run', sourceCount: 2, classifiedSources: 2, pendingScopeId: null,
        unavailableSources: scenario.unavailableSources ?? 0 }),
      registerNextBookSourceCandidates: () => ({ done: true }),
      prepareNextBookSourceReview: () => { calls.push('source-complete'); return null; },
      prepareNextBookIssueReview: () => { calls.push('issue-complete'); return null; },
      getBookAggregateReviewProgress: forbidden('aggregate-progress'), prepareNextBookAggregateReview: forbidden('aggregate-prepare'),
      getBookRepairPlanningProgress: forbidden('planning-progress'), prepareNextBookRepairPlanning: forbidden('planning-prepare'),
      pauseBookReviewLease(_lease, reason) { task.status = 'paused'; task.reason = reason; return structuredClone(task); },
    };
    const worker = new BookReviewWorker(store, { metadata: { connectionId: 'connection', modelId: 'model', protocol: 'openai-completions' },
      createProvider: forbidden('leaf-model'), createSourceProvider: forbidden('source-model'), createIssueProvider: forbidden('issue-model'),
      createAggregateProvider: forbidden('aggregate-model'), createRepairPlanningProvider: forbidden('planning-model') });
    const result = await worker.run('project', 'review', new AbortController().signal);
    assert.equal(result.task.reason, scenario.reason, scenario.name); assert.equal(result.task.status, 'paused');
    assert.deepEqual(calls, ['source-complete', 'issue-complete'], scenario.name);
    assert.deepEqual(result.progress.usage, usage, 'finishing evidence consumes no extra request');
  }
});
