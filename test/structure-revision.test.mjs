import assert from 'node:assert/strict';
import test from 'node:test';
import { hashText } from '../dist/core/validation.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { prepareReadSupportedPlanPatch, prepareReadSupportedPlanOperationGroup, prepareStructurePlanOperationGroup,
  validateStructurePlanOperationFragments } from '../dist/narrative/plan-patch.js';
import { prepareStructureRevision, structureRevisionBasisHash, validateStructureRevision } from '../dist/narrative/structure-revision.js';

const code = expected => error => error?.code === expected;
const emptyPatch = () => ({ upsertNodes: [], removeNodes: [], addLinks: [], removeLinks: [] });
const scene = (id, parentId) => ({ id, parentId, kind: 'scene', order: 0, title: '查证', intent: '核对消息', storyTime: 0,
  actors: [], viewpoint: null, intendedChange: '发现矛盾', requiredMemoryIds: [] });
const chapter = (id, number) => ({ id, kind: 'chapter', parentId: 'volume', order: number - 1, title: `第${number}章`,
  intent: '查证', chapter: number, targetCharacters: 2000 });
function fixture(count, planned = count) {
  const originals = [], candidates = new Map(), calls = [];
  const designRef = { revision: 1, hash: hash('design'), inputHash: hash('brief') };
  const nodes = [{ id: 'book', kind: 'book', parentId: null, order: 0, title: '港口', intent: '追查失物' },
    { id: 'volume', kind: 'volume', parentId: 'book', order: 0, title: '第一卷', intent: '调查' }];
  for (let number = 1; number <= planned; number++) nodes.push(chapter(`c${number}`, number), scene(`s${number}`, `c${number}`));
  for (let number = 1; number <= count; number++) {
    const text = `第${number}章。𠮷看见雨停。灯亮了。`, candidateId = `original-${number}`;
    originals.push({ chapter: number, candidateId, textHash: hashText(text), canonRevision: number * 2,
      baseCanonRevision: (number - 1) * 2, codePoints: [...text].length });
    candidates.set(candidateId, { id: candidateId, projectId: 'project', chapter: number, text, textHash: hashText(text), baseCanonRevision: (number - 1) * 2 });
  }
  const plan = { id: 'plan', projectId: 'project', revision: 1, createdAgainstCanonRevision: 0, creationRef: designRef, nodes, links: [] };
  const basis = { projectId: 'project', canonRevision: count * 2, chapterCount: count, policyHash: hash('policy'), designRef,
    publicationId: null, restorationGeneration: 0, plan, originals };
  const authority = { nodeNamespace: 'structure:test:', targetDesignRef: designRef,
    limits: { maxChangedNodes: 96, maxChangedLinks: 128, maxAffectedChapters: 24, maxPatchBatches: 8, maxOutputChapters: 20,
      maxSourceRanges: 40, maxManifestCodePoints: 60000, maxManifestBytes: 240000 }, protection: [],
    planReads: { nodes: structuredClone(nodes), links: [], entries: [], assertions: [], networkRecords: [], windows: [] },
    sourceReads: originals.map(original => ({ revisionId: original.candidateId, textHash: original.textHash,
      start: 0, end: original.codePoints, quote: candidates.get(original.candidateId).text })),
    resolveOriginal(id) { calls.push(id); return candidates.get(id); } };
  const range = (number, start = 0, end = originals[number - 1].codePoints) => ({ revisionId: originals[number - 1].candidateId,
    textHash: originals[number - 1].textHash, start, end });
  const change = (id, values) => { const old = nodes.find(node => node.id === id); return { node: { ...old, ...values }, expectedHash: hash(old) }; };
  const remove = (...ids) => ids.map(id => ({ id, expectedHash: hash(nodes.find(node => node.id === id)) }));
  const proposal = (startChapter, outputs, patch = emptyPatch(), deletedSourceIds = []) => ({ version: 'structure-revision-proposal-v1',
    basisHash: structureRevisionBasisHash(basis), startChapter, patches: [patch], outputs, deletedSourceIds });
  return { basis, authority, candidates, calls, range, change, remove, proposal };
}
const output = (chapter, nodeId, sources, seed = 'draft') => ({ chapter, nodeId, sources, seed });
function roundTrip(f, proposal) {
  const before = JSON.stringify({ basis: f.basis, proposal, reads: f.authority.sourceReads });
  const manifest = prepareStructureRevision(f.basis, proposal, f.authority);
  assert.deepEqual(validateStructureRevision(JSON.parse(JSON.stringify(manifest)), f.basis, f.authority), manifest);
  assert.equal(JSON.stringify({ basis: f.basis, proposal, reads: f.authority.sourceReads }), before);
  assert(!JSON.stringify(manifest).includes('𠮷看见雨停'), 'Manifest binds ranges without embedding original prose');
  return manifest;
}

test('4 to 5 splits Unicode source ranges, reorders chapters and keeps future plan outside official outputs', () => {
  const f = fixture(4, 5), patch = emptyPatch();
  patch.upsertNodes = [f.change('c4', { chapter: 5, order: 4 }), f.change('c5', { chapter: 6, order: 5 }),
    { node: chapter('split', 4), expectedHash: null }, { node: scene('split-scene', 'split'), expectedHash: null }];
  // The non-BMP character occupies one position. Contiguous actual deliveries
  // can jointly cover a range; no byte/UTF-16 offset is accepted instead.
  const old = f.authority.sourceReads[1], points = [...old.quote];
  f.authority.sourceReads.splice(1, 1, { ...old, end: 5, quote: points.slice(0, 5).join('') },
    { ...old, start: 5, quote: points.slice(5).join('') });
  const proposal = f.proposal(2, [output(2, 'c2', [f.range(2, 0, 6)]), output(3, 'c3', [f.range(3)], 'reuse'),
    output(4, 'split', [f.range(2, 6)]), output(5, 'c4', [f.range(4)], 'reuse')], patch);
  const manifest = roundTrip(f, proposal);
  assert.equal(manifest.finalChapterCount, 5); assert.equal(manifest.outputs[2].nodeId, 'structure:test:split');
  assert.deepEqual(manifest.futureChapters, [{ chapter: 6, nodeId: 'c5' }]);
  assert.deepEqual(manifest.planAffectedChapters, [4, 5, 6]);
  assert.deepEqual(manifest.manuscriptRange, { startChapter: 2, endChapter: 5 });
  assert.equal(manifest.outputs[0].seed, 'draft'); assert.equal(manifest.outputs[1].seed, 'reuse');
});

test('5 to 3 explicitly merges two originals and deletes the unassigned old chapter', () => {
  const f = fixture(5), patch = emptyPatch(); patch.upsertNodes = [f.change('c4', { chapter: 3, order: 2 })];
  patch.removeNodes = f.remove('c3', 's3', 'c5', 's5');
  const proposal = f.proposal(2, [output(2, 'c2', [f.range(2), f.range(3)]), output(3, 'c4', [f.range(4)], 'reuse')], patch, ['original-5']);
  const manifest = roundTrip(f, proposal); assert.equal(manifest.finalChapterCount, 3);
  assert.equal(manifest.outputs[0].sources.length, 2); assert.deepEqual(manifest.manuscriptRange, { startChapter: 2, endChapter: 5 });
  const missing = structuredClone(proposal); missing.deletedSourceIds = [];
  assert.throws(() => prepareStructureRevision(f.basis, missing, f.authority), code('STRUCTURE_REVISION_UNASSIGNED'));
});

test('N+1 insertion has no old target candidate or implicit literal seed', () => {
  const f = fixture(2), patch = emptyPatch();
  patch.upsertNodes = [{ node: chapter('inserted', 3), expectedHash: null }, { node: scene('inserted-scene', 'inserted'), expectedHash: null }];
  const proposal = f.proposal(3, [output(3, 'inserted', [])], patch), manifest = roundTrip(f, proposal);
  assert.equal(manifest.finalChapterCount, 3); assert.deepEqual(manifest.outputs[0].sources, []);
  assert.equal(manifest.outputs[0].seed, 'draft'); assert.deepEqual(manifest.proposal.deletedSourceIds, []);
  const reuse = structuredClone(proposal); reuse.outputs[0].seed = 'reuse';
  assert.throws(() => prepareStructureRevision(f.basis, reuse, f.authority), code('STRUCTURE_REVISION_REUSE'));
});

test('zero-output suffix and whole-manuscript deletion create only a manifest and never relax ordinary plan helpers', () => {
  const f = fixture(4), patch = emptyPatch(); patch.removeNodes = f.remove('c3', 's3', 'c4', 's4');
  const tail = roundTrip(f, f.proposal(3, [], patch, ['original-3', 'original-4']));
  assert.equal(tail.finalChapterCount, 2); assert.deepEqual(tail.outputs, []); assert.deepEqual(tail.futureChapters, []);
  assert.equal(f.basis.canonRevision, 8, 'Preparation does not move the official content head');
  const allPatch = emptyPatch(); allPatch.removeNodes = f.remove(...f.basis.plan.nodes.filter(node => ['chapter', 'scene'].includes(node.kind)).map(node => node.id));
  const all = roundTrip(f, f.proposal(1, [], allPatch, f.basis.originals.map(original => original.candidateId)));
  assert.equal(all.finalChapterCount, 0); assert.deepEqual(all.futureChapters, []);
  const options = { projectId: 'project', chapter: 1, nodeNamespace: f.authority.nodeNamespace,
    protection: [], limits: f.authority.limits, minimumPlannedChapters: 0 };
  assert.throws(() => prepareReadSupportedPlanPatch(f.basis.plan, allPatch, f.authority.planReads, options));
  assert.throws(() => prepareReadSupportedPlanOperationGroup(f.basis.plan, [allPatch], f.authority.planReads, options));
  assert.equal(prepareStructurePlanOperationGroup(f.basis.plan, [allPatch], f.authority.planReads, options).plan.nodes.length, 2);
  // A plan may still contain future chapters after prose deletion. Zero output
  // is not inferred from the total number of planned chapters.
  const future = roundTrip(f, f.proposal(3, [], emptyPatch(), ['original-3', 'original-4']));
  assert.deepEqual(future.futureChapters.map(item => item.chapter), [3, 4]); assert.deepEqual(future.planAffectedChapters, []);
  assert.deepEqual(future.manuscriptRange, { startChapter: 3, endChapter: 4 });
});

test('actual source bytes and delivery coverage reject forged, unread, overlapping or partial-reuse origins', () => {
  const f = fixture(2), proposal = f.proposal(2, [output(2, 'c2', [f.range(2)])]);
  const invalid = (mutate, expected) => { const changed = structuredClone(proposal); mutate(changed);
    assert.throws(() => prepareStructureRevision(f.basis, changed, f.authority), code(expected)); };
  invalid(value => { value.outputs[0].sources[0].revisionId = 'foreign'; }, 'STRUCTURE_REVISION_SOURCE');
  assert(!f.calls.includes('foreign'), 'Resolver is never called for a candidate outside frozen originals');
  invalid(value => { value.outputs[0].sources[0].textHash = hash('wrong'); }, 'STRUCTURE_REVISION_SOURCE');
  invalid(value => { value.outputs[0].sources[0].end++; }, 'STRUCTURE_REVISION_INVALID');
  invalid(value => { value.outputs[0].sources[0] = f.range(1); }, 'STRUCTURE_REVISION_SOURCE');
  invalid(value => { value.outputs[0].sources.push(f.range(2)); }, 'STRUCTURE_REVISION_OVERLAP');
  invalid(value => { value.outputs[0].seed = 'reuse'; value.outputs[0].sources[0].start = 1; }, 'STRUCTURE_REVISION_REUSE');
  const withoutRead = { ...f.authority, sourceReads: f.authority.sourceReads.slice(0, 1) };
  assert.throws(() => prepareStructureRevision(f.basis, proposal, withoutRead), code('STRUCTURE_REVISION_NOT_READ'));
  const gap = { ...f.authority, sourceReads: f.authority.sourceReads.map(read => read.revisionId !== 'original-2' ? read
    : { ...read, start: 1, quote: [...read.quote].slice(1).join('') }) };
  assert.throws(() => prepareStructureRevision(f.basis, proposal, gap), code('STRUCTURE_REVISION_NOT_READ'));
  const wrongUnicode = structuredClone(f.authority.sourceReads); wrongUnicode[1].end = wrongUnicode[1].quote.length;
  assert.throws(() => prepareStructureRevision(f.basis, proposal, { ...f.authority, sourceReads: wrongUnicode }), code('INVALID_EVIDENCE'));
  f.candidates.get('original-2').text += '修改';
  assert.throws(() => prepareStructureRevision(f.basis, proposal, f.authority), code('INVALID_EVIDENCE'));
});

test('replay rechecks patch reads, protected-prefix edges, all source bindings and manifest budgets', () => {
  const f = fixture(2), patch = emptyPatch(); patch.upsertNodes = [f.change('s2', { intent: '等待真实证据' })];
  const proposal = f.proposal(2, [output(2, 'c2', [f.range(2)])], patch), manifest = roundTrip(f, proposal);
  assert.throws(() => validateStructureRevision(manifest, f.basis, { ...f.authority,
    planReads: { ...f.authority.planReads, nodes: f.authority.planReads.nodes.filter(node => node.id !== 's2') } }), code('FUTURE_PLAN_NOT_READ'));
  const protection = [{ nodeId: 's2', reasons: [{ chapter: 1, candidateId: 'original-1', contextId: 'prefix-context' }] }];
  assert.throws(() => prepareStructureRevision(f.basis, proposal, { ...f.authority, protection }), code('FUTURE_PLAN_PROTECTED'));
  const link = f.proposal(2, [output(2, 'c2', [f.range(2)])]); link.patches[0].addLinks.push({ from: 's1', to: 's2', relation: 'causes' });
  const linked = roundTrip(f, link);
  assert.deepEqual(linked.planAffectedChapters, [1, 2], 'Scheduling mentions both endpoints without changing the old node or its inbound dependencies');
  assert.deepEqual(linked.manuscriptRange, { startChapter: 2, endChapter: 2 });
  assert.throws(() => prepareStructureRevision(f.basis, link, { ...f.authority, protection }), code('FUTURE_PLAN_PROTECTED'));
  link.patches[0].addLinks[0] = { from: 's2', to: 's1', relation: 'causes' };
  assert.throws(() => prepareStructureRevision(f.basis, link, f.authority), code('FUTURE_PLAN_PROTECTED'));
  for (const change of [value => { value.policyHash = hash('new'); }, value => { value.restorationGeneration++; },
    value => { value.plan.revision++; }, value => { value.publicationId = 'new-publication'; }]) {
    const changed = structuredClone(f.basis); change(changed);
    assert.throws(() => validateStructureRevision(manifest, changed, f.authority), code('STRUCTURE_REVISION_BASIS_CHANGED'));
  }
  const tampered = structuredClone(manifest); tampered.outputs[0].seed = 'reuse';
  const { hash: _hash, ...body } = tampered; tampered.hash = hash(body);
  assert.throws(() => validateStructureRevision(tampered, f.basis, f.authority), code('STRUCTURE_REVISION_CHANGED'));
  assert.throws(() => prepareStructureRevision(f.basis, proposal, { ...f.authority,
    limits: { ...f.authority.limits, maxManifestBytes: 100 } }), code('STRUCTURE_REVISION_LIMIT'));
  for (const removed of [['c2', 's2'], ['s2']]) {
    const incomplete = structuredClone(f.basis); incomplete.plan.nodes = incomplete.plan.nodes.filter(node => !removed.includes(node.id));
    assert.throws(() => structureRevisionBasisHash(incomplete), code('STRUCTURE_REVISION_SOURCE'));
  }
  // Same source identity after a prior successful replay does not cache bytes.
  f.candidates.get('original-2').text = '另一份正文';
  assert.throws(() => validateStructureRevision(manifest, f.basis, f.authority), code('INVALID_EVIDENCE'));
});

test('sixty suffix chapters rotate across bounded fragments without exposing an intermediate plan', () => {
  const f = fixture(61), patches = [];
  f.authority.limits.maxOutputChapters = 60; f.authority.limits.maxSourceRanges = 60;
  const destination = number => number === 61 ? 2 : number + 1;
  for (let start = 2; start <= 61; start += 20) {
    const patch = emptyPatch();
    patch.upsertNodes = Array.from({ length: 20 }, (_, i) => {
      const number = start + i, next = destination(number);
      return f.change(`c${number}`, { chapter: next, order: next - 1 });
    });
    patches.push(patch);
  }
  const options = { projectId: 'project', chapter: 2, nodeNamespace: f.authority.nodeNamespace,
    protection: [], limits: f.authority.limits, minimumPlannedChapters: 61 };
  const outputs = Array.from({ length: 60 }, (_, i) => i + 2)
    .map(number => output(destination(number), `c${number}`, [f.range(number)], 'reuse')).sort((a, b) => a.chapter - b.chapter);
  const proposal = { ...f.proposal(2, outputs), patches };
  const before = JSON.stringify({ basis: f.basis, authority: f.authority, proposal });
  const sealedBefore = JSON.stringify(prepareStructureRevision(f.basis, proposal, f.authority));
  for (let count = 1; count <= patches.length; count++) {
    const fragments = patches.slice(0, count);
    assert.equal(validateStructurePlanOperationFragments(f.basis.plan, fragments, f.authority.planReads, options), undefined);
    if (count < patches.length) {
      assert.throws(() => prepareStructurePlanOperationGroup(f.basis.plan, fragments, f.authority.planReads, options), code('INVALID_NARRATIVE_PLAN'));
      assert.throws(() => prepareReadSupportedPlanOperationGroup(f.basis.plan, fragments, f.authority.planReads, options), code('INVALID_NARRATIVE_PLAN'));
    }
  }
  assert.throws(() => prepareReadSupportedPlanPatch(f.basis.plan, patches[0], f.authority.planReads, options), code('INVALID_NARRATIVE_PLAN'));
  const prepared = prepareStructurePlanOperationGroup(f.basis.plan, patches, f.authority.planReads, options);
  assert.deepEqual(prepared.affectedChapters, Array.from({ length: 60 }, (_, i) => i + 2));
  assert.deepEqual(prepared.plan.nodes.find(node => node.id === 'c1'), f.basis.plan.nodes.find(node => node.id === 'c1'));
  const manifest = roundTrip(f, proposal);
  assert.equal(manifest.finalChapterCount, 61); assert.equal(manifest.outputs.length, 60);
  assert.equal(manifest.outputs[0].nodeId, 'c61'); assert.equal(manifest.outputs[59].nodeId, 'c60');
  assert.equal(JSON.stringify(manifest), sealedBefore, 'Fragment admission cannot change sealed manifest bytes');
  assert.equal(JSON.stringify({ basis: f.basis, authority: f.authority, proposal }), before);
});

test('unfinished deletion and dependency cycles remain fragments until strict sealing succeeds', () => {
  const f = fixture(3), edge = { from: 's2', to: 's3', relation: 'causes' };
  f.basis.plan.links.push(edge); f.authority.planReads.links.push(structuredClone(edge));
  const options = { projectId: 'project', chapter: 2, nodeNamespace: f.authority.nodeNamespace,
    protection: [], limits: f.authority.limits, minimumPlannedChapters: 3 };
  const removed = { ...emptyPatch(), removeNodes: f.remove('s2') };
  assert.equal(validateStructurePlanOperationFragments(f.basis.plan, [removed], f.authority.planReads, options), undefined);
  assert.throws(() => prepareStructurePlanOperationGroup(f.basis.plan, [removed], f.authority.planReads, options), code('INVALID_NARRATIVE_PLAN'));
  const repaired = { ...emptyPatch(), removeLinks: [{ link: edge, expectedHash: hash(edge) }],
    upsertNodes: [{ node: scene('replacement', 'c2'), expectedHash: null }] };
  assert.equal(validateStructurePlanOperationFragments(f.basis.plan, [removed, repaired], f.authority.planReads, options), undefined);
  assert.equal(prepareStructurePlanOperationGroup(f.basis.plan, [removed, repaired], f.authority.planReads, options).plan.links.length, 0);
  const cycle = { ...emptyPatch(), addLinks: [{ from: 's3', to: 's2', relation: 'causes' }] };
  assert.equal(validateStructurePlanOperationFragments(f.basis.plan, [cycle], f.authority.planReads, options), undefined);
  assert.throws(() => prepareStructurePlanOperationGroup(f.basis.plan, [cycle], f.authority.planReads, options), code('INVALID_DEPENDENCY_GRAPH'));
  const orphan = { ...emptyPatch(), removeNodes: f.remove('c3') };
  assert.equal(validateStructurePlanOperationFragments(f.basis.plan, [orphan], f.authority.planReads, options), undefined);
  assert.throws(() => prepareStructurePlanOperationGroup(f.basis.plan, [orphan], f.authority.planReads, options), code('INVALID_NARRATIVE_PLAN'));
});

test('fragment admission immediately rejects malformed bodies, unread edits, protected changes and per-batch overflow', () => {
  const f = fixture(3), options = { projectId: 'project', chapter: 2, nodeNamespace: f.authority.nodeNamespace,
    protection: [], limits: f.authority.limits, minimumPlannedChapters: 3 };
  const validate = (patches, reads = f.authority.planReads, settings = options) => validateStructurePlanOperationFragments(f.basis.plan, patches, reads, settings);
  const edit = { ...emptyPatch(), upsertNodes: [f.change('c2', { chapter: 3, order: 2 })] };
  assert.equal(validate([edit]), undefined, 'A duplicate intermediate chapter is permitted');
  for (const values of [{ surprise: true }, { title: '' }, { order: -1 }, { kind: 'unknown' }]) {
    assert.throws(() => validate([{ ...emptyPatch(), upsertNodes: [f.change('c2', values)] }]), code('INVALID_NARRATIVE_PLAN'));
  }
  assert.throws(() => validate([{ ...emptyPatch(), upsertNodes: [f.change('c2', { targetCharacters: 20001 })] }]), code('FUTURE_PLAN_CHAPTER_GAP'));
  const stale = structuredClone(edit); stale.upsertNodes[0].expectedHash = hash('unread version');
  assert.throws(() => validate([stale]), code('FUTURE_PLAN_NOT_READ'));
  assert.throws(() => validate([edit], { ...f.authority.planReads, nodes: f.authority.planReads.nodes.filter(node => node.id !== 'c2') }), code('FUTURE_PLAN_NOT_READ'));
  assert.throws(() => validate([{ ...emptyPatch(), upsertNodes: [f.change('c1', { intent: '改动正式前缀' })] }]), code('FUTURE_PLAN_PROTECTED'));
  assert.throws(() => validate([edit], f.authority.planReads, { ...options,
    protection: [{ nodeId: 'c2', reasons: [{ chapter: 1, candidateId: 'original-1', contextId: 'prefix-context' }] }] }), code('FUTURE_PLAN_PROTECTED'));
  assert.throws(() => validate([{ ...emptyPatch(), addLinks: [{ from: 's2', to: 's1', relation: 'causes' }] }]), code('FUTURE_PLAN_PROTECTED'));
  assert.throws(() => validate([edit], f.authority.planReads, { ...options, limits: { ...options.limits, maxChangedNodes: 0 } }), code('INVALID_FUTURE_PLAN_PATCH'));
  assert.throws(() => validate([edit], f.authority.planReads, { ...options, limits: { ...options.limits, maxAffectedChapters: 1 } }), code('FUTURE_PLAN_RESPONSE_BUDGET'));
  assert.throws(() => validate([edit, edit]), code('INVALID_FUTURE_PLAN_PATCH'));
  for (const edge of [{ from: 's2', to: 's3', relation: 'invented' }, { from: 's2', to: 's2', relation: 'causes' }, { from: 'c2', to: 's3', relation: 'causes' }])
    assert.throws(() => validate([{ ...emptyPatch(), addLinks: [edge] }]), code('INVALID_NARRATIVE_PLAN'));
  const unseen = { ...emptyPatch(), upsertNodes: [f.change('s2', { requiredMemoryIds: ['unread-memory'] })] };
  assert.throws(() => validate([unseen]), code('CANON_MEMORY_NOT_PROVIDED'));
  const actor = { id: 'actor', desire: '找到证据', identity: { kind: 'entity', target: { id: 'unread-entity', version: 1, hash: hash('entity') } } };
  assert.throws(() => validate([{ ...emptyPatch(), upsertNodes: [f.change('s2', { actors: [actor] })] }]), code('CANON_IDENTITY_NOT_PROVIDED'));
  const parentFirst = { ...emptyPatch(), upsertNodes: [{ node: chapter('added', 4), expectedHash: null }, { node: scene('added-scene', 'added'), expectedHash: null }] };
  assert.equal(validate([parentFirst]), undefined);
  assert.throws(() => validate([{ ...parentFirst, upsertNodes: [...parentFirst.upsertNodes].reverse() }]), code('INVALID_NARRATIVE_PLAN'));
  const dangling = ['c2', 'c3'].map(id => ({ ...emptyPatch(), removeNodes: f.remove(id) })), newChildren = { ...emptyPatch(),
    upsertNodes: [{ node: scene('child2', 'c2'), expectedHash: null }, { node: scene('child3', 'c3'), expectedHash: null }] };
  assert.throws(() => validate([...dangling, newChildren], f.authority.planReads,
    { ...options, limits: { ...options.limits, maxAffectedChapters: 1 } }), code('FUTURE_PLAN_RESPONSE_BUDGET'));
});
