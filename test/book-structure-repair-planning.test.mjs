import test from 'node:test';
import assert from 'node:assert/strict';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { structureRevisionBasisHash } from '../dist/narrative/structure-revision.js';
import { BookStructureRepairWorkflow } from '../dist/book-closure/structure-repair-planning-workflow.js';
import { BOOK_STRUCTURE_REPAIR_LIMITS, BOOK_STRUCTURE_REVISION_LIMITS, validateBookStructureRepairPlanningInput } from '../dist/book-closure/structure-repair-planning-domain.js';
import { structureRepairDocument, structureRepairReadComplete } from '../dist/book-closure/structure-repair-planning-catalog.js';
import { compileBookRepairTargetDocument, compileBookRepairTargetUniverse } from '../dist/book-closure/repair-target-domain.js';
import { bookRepairPlanningOperation, bookRepairPlanningOperationFor } from '../dist/agent/book-repair-planning-operation.js';
import { storedConcern } from './helpers/book-aggregate-review-domain-fixture.mjs';

// Pure planning contracts only. Actual model delivery, billing and publication
// are exercised separately by the completion integration tests.
const code = expected => error => error?.code === expected;
const emptyPatch = () => ({ upsertNodes: [], removeNodes: [], addLinks: [], removeLinks: [] });
const chapter = (id, number) => ({ id, kind: 'chapter', parentId: 'volume', order: number - 1, title: `第${number}章`, intent: '查证', chapter: number, targetCharacters: 2000 });
const scene = (id, parentId) => ({ id, parentId, kind: 'scene', order: 0, title: '查证', intent: '查证消息', storyTime: 0,
  actors: [], viewpoint: null, intendedChange: '得到线索', requiredMemoryIds: [] });
const bind = scope => ({ scopeId: `repair-planning-scope-${hash(scope)}`, scopeHash: hash(scope), scope });
const submission = (input, action, fields = {}) => ({ version: 'book-repair-planning-v2', scopeId: input.scopeId,
  scopeHash: input.scopeHash, summary: '本步骤只提供结构规划机制证据。', action, ...fields });
function fixture({ count = 1, startChapter = 1, long = false } = {}) {
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '港口', intent: '调查' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '第一卷', intent: '查证' }];
  const originals = [], candidates = new Map(), documents = new Map();
  for (let number = 1; number <= count; number++) {
    nodes.push(chapter(`c${number}`, number), scene(`s${number}`, `c${number}`));
    const text = `𠮷第${number}章。` + (long ? '雨'.repeat(8000) : '雨停了。灯亮了。'), candidateId = `original-${number}`;
    const original = { chapter: number, candidateId, textHash: hashText(text), canonRevision: number * 2,
      baseCanonRevision: (number - 1) * 2, codePoints: [...text].length };
    originals.push(original); candidates.set(candidateId, { id: candidateId, projectId: 'project', chapter: number, text, textHash: original.textHash, baseCanonRevision: original.baseCanonRevision });
    documents.set(`source:${candidateId}`, { id: `source:${candidateId}`, kind: 'source', label: `原第${number}章`,
      hash: original.textHash, codePoints: original.codePoints, text: () => text });
  }
  for (const node of nodes) documents.set(`node:${node.id}`, structureRepairDocument(`node:${node.id}`, 'plan-node', node.title, node));
  const plan = { id: 'plan', projectId: 'project', revision: 1, createdAgainstCanonRevision: 0, nodes, links: [] };
  const basis = { projectId: 'project', canonRevision: count * 2, chapterCount: count, policyHash: hash('policy'), designRef: null,
    publicationId: null, restorationGeneration: 0, plan, originals };
  const targetBasis = { projectId: 'project', taskId: 'review-task', runId: 'review-run', basisHash: hash('review-basis'), ledgerHash: hash('review-ledger') };
  const raw = { requestId: 'request', outputId: 'output', outputHash: hash('output'), toolCallId: 'tool', argumentsHash: hash('arguments') };
  const workSources = [{ kind: 'concern', scopeId: 'producer-scope', resultId: 'producer-result', requestId: raw.requestId, index: 0, concern: storedConcern(), raw }];
  const targets = compileBookRepairTargetUniverse(targetBasis, workSources);
  documents.set('target:0', structureRepairDocument('target:0', 'target', '完整目标', targets.targets[0]));
  const { plan: _plan, ...frozenBasis } = basis;
  const catalog = { basis, frozen: { ...frozenBasis, planRef: { id: plan.id, revision: plan.revision, hash: hash(plan) } }, startChapter, documents, targets, workSources,
    source: { structureBasisHash: structureRevisionBasisHash(basis), publicationId: null, restorationGeneration: 0, nodeNamespace: 'structure:test:' },
    authority(reads) { return { nodeNamespace: this.source.nodeNamespace, limits: { ...BOOK_STRUCTURE_REVISION_LIMITS }, protection: [], targetDesignRef: null,
      planReads: { nodes: [...documents.values()].filter(d => d.kind === 'plan-node' && structureRepairReadComplete(d, reads)).map(d => d.value), links: [], entries: [], assertions: [], networkRecords: [], windows: [] },
      sourceReads: reads.filter(r => r.id.startsWith('source:')).map(r => ({ revisionId: r.id.slice(7), textHash: r.hash, start: r.start, end: r.end,
        quote: [...documents.get(r.id).text()].slice(r.start, r.end).join('') })), resolveOriginal: id => candidates.get(id) }; } };
  const fixed = { taskId: targetBasis.taskId, runId: targetBasis.runId, basisHash: targetBasis.basisHash, finalResultId: 'final-result', finalResultHash: hash('final-result') };
  const workflow = new BookStructureRepairWorkflow(catalog, fixed), trace = [];
  const send = (action, fields) => { const input = workflow.input(), output = submission(input, action, fields); workflow.accept(input, output); trace.push({ input, output }); return input; };
  const read = id => { send('read', { query: { kind: 'document', id, start: 0 } }); const pages = [];
    do { const input = workflow.input(); pages.push(input.scope.page.text); send('acknowledge'); if (input.scope.page.end === input.scope.page.codePoints) break; } while (true);
    return JSON.parse(pages.join('')); };
  const readSource = number => { send('read', { query: { kind: 'document', id: `source:original-${number}`, start: 0 } });
    do { const input = workflow.input(); send('acknowledge'); if (input.scope.page.end === input.scope.page.codePoints) break; } while (true); };
  const replay = () => { const copy = new BookStructureRepairWorkflow(catalog, fixed); for (const { input, output } of trace) copy.accept(input, output); return copy; };
  return { workflow, catalog, send, read, readSource, replay, targets, targetBasis, fixed };
}

test('prepared output documents expose host-renamed node IDs and exact hashes for target assignment and reset on amendment', () => {
  const f = fixture({ long: true }); f.readSource(1);
  for (const id of ['book', 'volume', 'c1', 's1']) f.read(`node:${id}`);
  f.send('operations', { patch: { ...emptyPatch(), upsertNodes: [{ node: chapter('split', 2), expectedHash: null }, { node: scene('split-scene', 'split'), expectedHash: null }] } });
  const original = f.catalog.basis.originals[0], source = { revisionId: original.candidateId, textHash: original.textHash };
  f.send('map-output', { output: { chapter: 1, nodeId: 'c1', seed: 'draft', sources: [{ ...source, start: 0, end: 4 }] } });
  f.send('map-output', { output: { chapter: 2, nodeId: 'split', seed: 'draft', sources: [{ ...source, start: 4, end: original.codePoints }] } });
  const before = f.read('proposal:output:2'); assert.equal(before.manifestHash, null); assert.equal(before.output.nodeId, 'split');
  f.send('prepare'); const after = f.read('proposal:output:2');
  assert.equal(after.output.nodeId, 'structure:test:split'); assert.equal(after.outputHash, hash(after.output));
  assert.equal(after.manifestHash, f.workflow.projection().manifestHash); assert.notEqual(after.outputHash, before.outputHash);
  const work = { chapter: after.output.chapter, nodeId: after.output.nodeId, outputHash: after.outputHash, instruction: '在新第二章补足因果。', criteria: ['明确可见的因果行为。'] };
  for (const wrong of [{ ...work, nodeId: before.output.nodeId }, { ...work, outputHash: before.outputHash }]) {
    const copy = f.replay(), input = copy.input();
    assert.throws(() => copy.accept(input, submission(input, 'assign-target', { outputs: [wrong], deletedSourceIds: [] })), code('BOOK_REPAIR_ACTION_INVALID'));
  }
  const amended = f.replay(), amendment = amended.input(); amended.accept(amendment, submission(amendment, 'amend'));
  const query = amended.input(); amended.accept(query, submission(query, 'read', { query: { kind: 'document', id: 'proposal:output:2', start: 0 } }));
  assert.deepEqual(JSON.parse(amended.input().scope.page.text), before, 'Amendment invalidates prepared identities, not original proposal nodes');
  f.send('assign-target', { outputs: [work], deletedSourceIds: [] });
  while (f.workflow.input().scope.page.end < f.workflow.input().scope.page.codePoints) f.send('acknowledge');
  const verify = f.workflow.input(); f.send('verify', { verificationId: verify.scope.verificationId, documentHash: verify.scope.page.hash, supported: true });
  f.send('finish'); const checkpoint = f.workflow.checkpoint();
  assert.equal(checkpoint.manifest.finalChapterCount, 2); assert.deepEqual(checkpoint.targets[0].outputs, [work]);
  assert.equal(checkpoint.reads.filter(r => r.id === 'source:original-1').length, 2, 'Non-BMP source is read in actual bounded code-point pages');
  assert.equal(f.workflow.input(), null);
});

test('zero-output suffix requires prefix reading and both global and per-deletion verification; unsupported stops without checkpoint', () => {
  const f = fixture({ count: 2, startChapter: 2 }); f.readSource(2);
  f.send('operations', { patch: emptyPatch() }); f.send('delete-source', { revisionId: 'original-2' });
  const unread = f.replay(), input = unread.input();
  assert.throws(() => unread.accept(input, submission(input, 'prepare')), code('STRUCTURE_REVISION_NOT_READ'));
  f.readSource(1); f.send('prepare'); f.send('assign-target', { outputs: [], deletedSourceIds: ['original-2'] });
  const global = f.workflow.input(); assert.equal(global.scope.verificationId, 'manifest');
  f.send('verify', { verificationId: 'manifest', documentHash: global.scope.page.hash, supported: true });
  const deletion = f.workflow.input(); assert.notEqual(deletion.scope.verificationId, 'manifest');
  assert.equal(JSON.parse(deletion.scope.page.text).deletedSources[0].candidateId, 'original-2');
  const rejected = f.replay(), rejectedInput = rejected.input();
  rejected.accept(rejectedInput, submission(rejectedInput, 'verify', { verificationId: rejectedInput.scope.verificationId, documentHash: rejectedInput.scope.page.hash, supported: false }));
  assert.equal(rejected.status().unavailable, true); assert.equal(rejected.input(), null); assert.equal(rejected.checkpoint(), null);
  f.send('verify', { verificationId: deletion.scope.verificationId, documentHash: deletion.scope.page.hash, supported: true }); f.send('finish');
  assert.equal(f.workflow.checkpoint().manifest.finalChapterCount, 1); assert.equal(f.workflow.checkpoint().verifications.length, 2);
});

test('trusted planning operations retain their exact old/new scope versions and structure cannot start after the last chapter', () => {
  const f = fixture(), structural = f.workflow.input(), structuralOperation = bookRepairPlanningOperationFor(structural);
  const document = compileBookRepairTargetDocument(f.targetBasis, f.catalog.workSources[0]);
  const old = bind({ version: 'book-repair-planning-scope-v1', purpose: 'book-repair-plan', ...f.fixed, chapterCount: 1,
    action: { kind: 'revision', startChapter: 1 }, targetSet: f.targets.commitment, targetIndex: 0, targetIdentity: f.targets.targets[0].identity,
    document: { manifest: document.manifest, page: document.pages[0] }, previous: null });
  const oldSubmission = { version: 'book-repair-planning-v1', scopeId: old.scopeId, scopeHash: old.scopeHash, status: 'unavailable', summary: '旧规划保持原协议。', actions: [] };
  assert.deepEqual(JSON.parse(bookRepairPlanningOperation.buildPacket(old).text), old);
  assert.deepEqual(bookRepairPlanningOperation.validateSubmission(oldSubmission, old), oldSubmission);
  assert.deepEqual(JSON.parse(structuralOperation.buildPacket(structural).text), structural);
  for (const [operation, wrong, output] of [[bookRepairPlanningOperation, structural, submission(structural, 'unavailable', { reason: '停止' })], [structuralOperation, old, oldSubmission]]) {
    assert.throws(() => operation.buildPacket(wrong), code('BOOK_REPAIR_PLANNING_SCOPE_CHANGED'));
    assert.throws(() => operation.validateSubmission(output, wrong), code('BOOK_REPAIR_PLANNING_SCOPE_CHANGED'));
  }
  const next = structuredClone(structural.scope); next.action.startChapter = 2;
  assert.throws(() => validateBookStructureRepairPlanningInput(bind(next)), code('BOOK_REPAIR_PLANNING_INVALID'));
});

function preparedManyOutputs(count, deletedCount = 0) {
  const f = fixture({ count: count + deletedCount });
  for (let number = 1; number <= count + deletedCount; number++) f.readSource(number);
  f.send('operations', { patch: emptyPatch() });
  for (const original of f.catalog.basis.originals.slice(0, count)) f.send('map-output', { output: { chapter: original.chapter, nodeId: `c${original.chapter}`, seed: 'draft',
    sources: [{ revisionId: original.candidateId, textHash: original.textHash, start: 0, end: original.codePoints }] } });
  for (const original of f.catalog.basis.originals.slice(count)) f.send('delete-source', { revisionId: original.candidateId });
  f.send('prepare'); return f;
}
const workFor = document => ({ chapter: document.output.chapter, nodeId: document.output.nodeId, outputHash: document.outputHash,
  instruction: '在此输出章落实同一完整目标。', criteria: ['目标与此章的因果行为一致。'] });

test('one target spans seventeen output chapters across bounded batches, replays partial work and unions deletions without duplicate assignments', () => {
  const f = preparedManyOutputs(17, 2), work = [];
  for (let chapter = 1; chapter <= 17; chapter++) work.push(workFor(f.read(`proposal:output:${chapter}`)));
  f.send('assign-target', { outputs: work.slice(0, 16), deletedSourceIds: ['original-18', 'original-18'], complete: false });
  assert.equal(f.workflow.input().scope.targetIndex, 0); assert.equal(f.workflow.input().scope.progress.assignedTargets, 0);
  assert.equal(f.workflow.input().scope.progress.targetOutputs, 16); assert.equal(f.workflow.input().scope.progress.targetDeletedSources, 1);
  assert.equal(f.workflow.checkpoint(), null);
  const partial = f.read('proposal:target:0'); assert.equal(partial.complete, false); assert.deepEqual(partial.disposition.outputs, work.slice(0, 16));
  assert.deepEqual(f.replay().input(), f.workflow.input(), 'Retained bounded actions reconstruct the exact next scope');
  const beforeRejected = f.workflow.input(), conflict = { ...work[0], instruction: '冲突替换已有处置。' };
  assert.throws(() => f.workflow.accept(beforeRejected, submission(beforeRejected, 'assign-target', { outputs: [conflict], deletedSourceIds: [], complete: false })), code('BOOK_REPAIR_ACTION_INVALID'));
  assert.deepEqual(f.workflow.input(), beforeRejected, 'A rejected batch changes neither the prior assignments nor the next input');
  const duplicateCriteria = { ...work[16], criteria: [work[16].criteria[0], work[16].criteria[0]] }, retained = f.workflow.projection();
  assert.throws(() => f.workflow.accept(beforeRejected, submission(beforeRejected, 'assign-target', { outputs: [duplicateCriteria], deletedSourceIds: [], complete: false })), code('BOOK_REPAIR_PLANNING_INVALID'));
  assert.deepEqual(f.workflow.input(), beforeRejected, 'Writer-invalid duplicate criteria are rejected before the next input changes');
  assert.deepEqual(f.workflow.projection(), retained, 'Rejected duplicate criteria preserve every adopted assignment');
  f.send('assign-target', { outputs: [work[15], work[16]], deletedSourceIds: ['original-18', 'original-19', 'original-19'], complete: false });
  assert.equal(f.workflow.input().scope.progress.targetOutputs, 17); assert.equal(f.workflow.input().scope.progress.targetDeletedSources, 2);
  const completeSet = f.read('proposal:target:0'); assert.deepEqual(completeSet.disposition.outputs, work);
  assert.deepEqual(completeSet.disposition.deletedSourceIds, ['original-18', 'original-19']);
  const amended = f.replay(), amendment = amended.input(); amended.accept(amendment, submission(amendment, 'amend'));
  assert.equal(amended.projection().pendingTarget, null); assert.equal(amended.input().scope.progress.targetOutputs, 0);
  f.send('assign-target', { outputs: [], deletedSourceIds: [], complete: true });
  assert.equal(f.workflow.input().scope.progress.assignedTargets, 1); assert.equal(f.workflow.input().scope.phase, 'verification');
  const sealed = f.read('proposal:target:0'); assert.equal(sealed.complete, true); assert.deepEqual(sealed.disposition.outputs, work);
  while (f.workflow.input().scope.phase === 'verification') {
    const input = f.workflow.input();
    if (input.scope.page.end < input.scope.page.codePoints) f.send('acknowledge');
    else f.send('verify', { verificationId: input.scope.verificationId, documentHash: input.scope.page.hash, supported: true });
  }
  f.send('finish'); const checkpoint = f.workflow.checkpoint();
  assert.equal(checkpoint.targets[0].outputs.length, 17); assert.equal(checkpoint.targets[0].deletedSourceIds.length, 2);
  assert.equal(checkpoint.verifications.length, 2); assert.equal(checkpoint.manifest.finalChapterCount, 17);
});

test('cumulative target byte limit rejects the next legal-sized batch while preserving all previously adopted work', { timeout: 60000 }, () => {
  const f = preparedManyOutputs(60); let adopted = 0, refused = false;
  for (let chapter = 1; chapter <= 60; chapter++) {
    const work = { ...workFor(f.read(`proposal:output:${chapter}`)), instruction: '改'.repeat(4000), criteria: Array.from({ length: 8 }, (_, i) => `${i}${'核'.repeat(999)}`) };
    const input = f.workflow.input(), output = submission(input, 'assign-target', { outputs: [work], deletedSourceIds: [], complete: false });
    assert([...JSON.stringify(output)].length <= 16000); assert(Buffer.byteLength(JSON.stringify(output)) <= 64000);
    try { f.send('assign-target', { outputs: [work], deletedSourceIds: [], complete: false }); adopted++; }
    catch (error) {
      assert.equal(error.code, 'BOOK_REPAIR_PLANNING_LIMIT'); assert(adopted > 16);
      assert.deepEqual(f.workflow.input(), input); assert.equal(f.workflow.input().scope.progress.targetOutputs, adopted);
      assert(Buffer.byteLength(JSON.stringify(f.workflow.projection().pendingTarget)) <= BOOK_STRUCTURE_REPAIR_LIMITS.targetAssignmentBytes);
      refused = true; break;
    }
  }
  assert.equal(refused, true); assert.equal(f.workflow.checkpoint(), null);
});
