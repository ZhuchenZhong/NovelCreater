import test from 'node:test';
import assert from 'node:assert/strict';
import { hashText } from '../dist/core/domain.js';
import { hashNarrativeValue as hash } from '../dist/narrative/planning.js';
import { buildClosureInventory } from '../dist/book-closure/inventory.js';
import { fragmentClosureInventory } from '../dist/book-closure/inventory-fragments.js';
import { buildClosureSourceReviewManifest, closureSourceReviewNodeHash, validateClosureSourceReviewCoverage } from '../dist/book-closure/source-review-coverage.js';
import { closureInventoryAssessmentHash, closureInventoryAssessmentsHash, validateClosureInventoryAssessments } from '../dist/book-closure/inventory-assessment.js';
import { applyClosureLedgerRound, createClosureLedger } from '../dist/book-closure/ledger.js';
import { sourceAssessmentsFor } from './helpers/closure-assessment-fixture.mjs';

const basisHash = hash('source-review-fixed-basis'), clone = structuredClone;
const code = expected => error => error?.code === expected;
const domainError = error => typeof error?.code === 'string';
function inventory(brief = '本书必须说明旧信的去向。') {
  return buildClosureInventory({ intent: { projectId: 'source-review-project', title: '旧信', genres: ['现实'], brief },
    design: null, canonRevision: 0, branch: [], history: [], resolveSource: () => null });
}
function reseal(value) { const { hash: _, ...body } = value; value.hash = hash(body); return value; }
function addItem(value, key, kind, content, label = '作者材料') {
  const source = { projectId: value.projectId, domain: 'author-material', key, version: '1:material-version' };
  const item = { id: `closure-source-${hash(source)}`, source, sourceHash: hash('material-version'), origin: 'author-explicit', kind,
    status: 'declared', label, content, contentHash: hash(content), candidateId: null, canonRevision: null, chapter: null,
    evidence: [], previousId: null, supersededBy: null };
  value.items.push(item); reseal(value); return item;
}
function authorTextInventory() {
  const value = inventory(), source = { materialId: 'author-original', version: 1, hash: hash('material-version') };
  const text = '𠮷原始材料前半。结尾必须归还旧信。', points = [...text], textHash = hashText(text);
  const locator = { projectId: value.projectId, domain: 'author-material', key: '/original/source', version: '1:material-version' };
  const headerId = `closure-source-${hash(locator)}`, fragments = [];
  for (let start = 0; start < points.length; start += 10) {
    const end = Math.min(start + 10, points.length), partText = points.slice(start, end).join('');
    const item = addItem(value, `/original/text/${start}:${end}`, 'author-text-fragment', { source, sourceHeaderId: headerId,
      authority: 'author-requirement', textHash, start, end, total: points.length, fragmentHash: hashText(partText), text: partText,
      coverage: 'exact-original-text-fragment', reviewedForClosure: false }, '长材料标题'.repeat(3000));
    fragments.push({ start, end, hash: hashText(partText), itemId: item.id });
  }
  const parent = addItem(value, locator.key, 'author-text-source', { snapshot: { source, textHash, codePoints: points.length },
    coverage: { kind: 'complete-text', reviewedForClosure: false, recipe: 'closure-material-text-v1', fragments } }, '长材料标题'.repeat(3000));
  return { value, parent, fragments };
}
function graphFor(manifest) {
  const graph = { version: 'closure-source-review-graph-v2', basisHash, manifestHash: manifest.hash, roots: [], nodes: [] };
  const built = new Map(), byId = new Map(manifest.items.map(item => [item.itemId, item])); let sequence = 0;
  function node(item, kind, children, part = null) {
    const id = `node-${++sequence}`, body = { id, kind, basisHash, inventoryHash: manifest.inventoryHash,
      physicalInventoryHash: manifest.physicalInventoryHash, itemId: item.itemId, contentHash: item.contentHash, part,
      dependencies: children.map(child => ({ nodeId: child.id, hash: child.hash })), receiptId: `receipt-${id}` };
    const result = { ...body, hash: closureSourceReviewNodeHash(body) }; graph.nodes.push(result); return result;
  }
  function source(item) {
    if (built.has(item.itemId)) return built.get(item.itemId);
    let children = [...item.parts.map(part => node(item, 'leaf', [], { partId: part.partId, contentHash: part.contentHash })),
      ...item.children.map(child => source(byId.get(child.itemId)))];
    while (children.length > 16) { const next = []; for (let i = 0; i < children.length; i += 16) next.push(node(item, 'reduce', children.slice(i, i + 16))); children = next; }
    const result = node(item, 'source', children); built.set(item.itemId, result); return result;
  }
  for (const item of manifest.items) { const root = source(item); graph.roots.push({ itemId: item.itemId, nodeId: root.id, hash: root.hash }); }
  const proofs = graph.nodes.map(node => ({ id: node.receiptId, basisHash, inventoryHash: manifest.inventoryHash,
    physicalInventoryHash: manifest.physicalInventoryHash, kind: 'assessment', status: 'valid', nodeHash: node.hash,
    submissionHash: hash({ raw: node.id }), assessmentId: `adopted-${node.id}`, assessmentHash: hash({ assessment: node.id }) }));
  return { graph, proofs };
}
function sealGraph(graph, proofs) {
  const byId = new Map();
  for (const node of graph.nodes) { for (const dependency of node.dependencies) dependency.hash = byId.get(dependency.nodeId)?.hash ?? dependency.hash;
    const { hash: _, ...body } = node; node.hash = closureSourceReviewNodeHash(body); byId.set(node.id, node);
    const proof = proofs.find(value => value.id === node.receiptId); if (proof) proof.nodeHash = node.hash; }
  for (const root of graph.roots) root.hash = byId.get(root.nodeId)?.hash ?? root.hash;
}
function setup(value = inventory()) {
  const stored = fragmentClosureInventory(value), manifest = buildClosureSourceReviewManifest(stored), { graph, proofs } = graphFor(manifest);
  return { value, stored, manifest, graph, proofs };
}
const validate = f => validateClosureSourceReviewCoverage(f.manifest, basisHash, f.graph, f.proofs);
function authorityFor(f) {
  const coverage = validate(f);
  const authority = { version: 'closure-inventory-assessment-authority-v2', basisHash, inventoryHash: f.manifest.inventoryHash,
    physicalInventoryHash: f.manifest.physicalInventoryHash, sourceReview: { manifest: f.manifest, graph: f.graph, proofs: f.proofs },
    items: f.manifest.items.map(item => ({ id: item.itemId, contentHash: item.contentHash, requiresIssue: false, requiredIssueIds: [] })),
    requiredIssues: [], assessments: f.manifest.items.map(item => ({ id: `classification-${item.itemId}`, basisHash, inventoryHash: f.manifest.inventoryHash,
      itemId: item.itemId, contentHash: item.contentHash, disposition: 'context-only', issueIds: [], rationale: '根据完整来源评述作出的独立分类。' })), receipts: [] };
  sealClassifications(authority, coverage); return authority;
}
function sealClassifications(authority, coverage) {
  authority.assessments = authority.assessments.map(({ hash: _, ...body }) => ({ ...body, hash: closureInventoryAssessmentHash(body) }));
  authority.receipts = [{ version: 'closure-inventory-assessment-receipt-v2', id: 'classification-receipt', basisHash,
    inventoryHash: authority.inventoryHash, physicalInventoryHash: authority.physicalInventoryHash, kind: 'assessment', status: 'valid',
    submissionHash: hash({ raw: authority.assessments }), assessmentHashes: authority.assessments.map(item => item.hash),
    sourceReviews: coverage.items.map(({ pixelsReviewed, ...reference }) => reference) }];
}

test('storage fragments preserve logical and physical hashes; admitted hierarchy only authorizes classification', () => {
  const f = setup(inventory('𠮷"\\\n'.repeat(16000))), coverage = validate(f);
  assert.equal(coverage.inventoryHash, f.value.hash); assert.equal(coverage.physicalInventoryHash, f.stored.hash);
  assert.notEqual(coverage.inventoryHash, coverage.physicalInventoryHash);
  assert(f.graph.nodes.some(node => node.kind === 'reduce'));
  const headers = new Set(f.stored.items.filter(item => item.kind === 'closure-fragment-header-v1').map(item => `${item.id}:${item.contentHash}`));
  assert(f.manifest.items.every(item => item.parts.every(part => !headers.has(`${part.partId}:${part.contentHash}`))));
  assert(coverage.items.every(item => item.pixelsReviewed === false && !Object.hasOwn(item, 'disposition')));
  const authority = authorityFor(f); assert(!Object.hasOwn(authority.receipts[0], 'providedItems'));
  assert.equal(validateClosureInventoryAssessments(authority, basisHash, new Map()).itemIds.length, f.value.items.length);
});

test('missing, duplicate, cross-basis, old-hash, cycles and disconnected nodes cannot supply parent coverage', () => {
  const base = setup(inventory('来源'.repeat(16000)));
  const mutations = [
    f => { f.graph.nodes.find(node => node.kind === 'source' && node.dependencies.length > 1).dependencies.pop(); sealGraph(f.graph, f.proofs); },
    f => { const node = f.graph.nodes.find(node => node.kind === 'source'); node.dependencies.push(clone(node.dependencies[0])); sealGraph(f.graph, f.proofs); },
    f => { f.graph.basisHash = hash('foreign'); },
    f => { f.proofs[0].physicalInventoryHash = hash('old-physical'); },
    f => { f.graph.nodes.at(-1).dependencies[0].hash = hash('old-child'); sealGraph(f.graph, []); f.graph.nodes.at(-1).dependencies[0].hash = hash('old-child'); },
    f => { const node = f.graph.nodes.at(-1); node.dependencies = [{ nodeId: node.id, hash: node.hash }]; },
    f => { const original = f.graph.nodes.find(node => node.kind === 'leaf'), node = { ...clone(original), id: 'orphan', receiptId: 'orphan-receipt' };
      f.graph.nodes.push(node); f.proofs.push({ ...clone(f.proofs.find(p => p.id === original.receiptId)), id: node.receiptId }); sealGraph(f.graph, f.proofs); },
    f => { f.graph.roots.pop(); },
  ];
  for (const mutate of mutations) { const f = clone(base); mutate(f); assert.throws(() => validate(f), domainError); }
  for (const mutate of [p => { p.kind = 'read'; }, p => { p.status = 'revoked'; }, p => { p.status = 'unavailable'; }, p => { p.nodeHash = hash('old-review'); }]) {
    const f = clone(base); mutate(f.proofs[0]); assert.throws(() => validate(f), code('CLOSURE_SOURCE_ASSESSMENT_REQUIRED'));
  }
});

test('logical author-text headers require every full child source review on top of JSON storage fragment coverage', () => {
  const authored = authorTextInventory(), f = setup(authored.value), parent = f.manifest.items.find(item => item.itemId === authored.parent.id);
  assert.equal(parent.children.length, authored.fragments.length); assert(parent.parts.length > 1);
  assert(parent.children.every(child => f.manifest.items.find(item => item.itemId === child.itemId).parts.length > 1));
  assert.doesNotThrow(() => validate(f));
  const root = f.graph.nodes.find(node => node.kind === 'source' && node.itemId === parent.itemId);
  const childId = f.graph.nodes.find(node => node.kind === 'source' && node.itemId === parent.children[0].itemId).id;
  root.dependencies = root.dependencies.filter(child => child.nodeId !== childId); sealGraph(f.graph, f.proofs);
  assert.throws(() => validate(f), code('CLOSURE_SOURCE_REVIEW_INCOMPLETE'));
  for (const mutate of [
    value => { value.items = value.items.filter(item => item.id !== authored.fragments[0].itemId); },
    value => { const item = value.items.find(item => item.id === authored.parent.id); item.content.coverage.fragments.pop(); item.contentHash = hash(item.content); },
    value => { const item = value.items.find(item => item.id === authored.fragments[0].itemId); item.content.text = '替换'; item.contentHash = hash(item.content); },
  ]) { const changed = clone(authored.value); mutate(changed); reseal(changed); assert.throws(() => buildClosureSourceReviewManifest(fragmentClosureInventory(changed)), domainError); }
});

test('V2 rejects forged providedItems, stale reviewed roots and swapped admitted leaf commitments', () => {
  const f = setup(), initial = authorityFor(f), before = closureInventoryAssessmentsHash(initial);
  const fake = clone(initial); fake.receipts[0].providedItems = fake.items;
  assert.throws(() => validateClosureInventoryAssessments(fake, basisHash, new Map()), code('INVALID_CLOSURE_INVENTORY_ASSESSMENT'));
  const old = clone(initial); old.receipts[0].sourceReviews[0].rootHash = hash('old-root');
  assert.throws(() => validateClosureInventoryAssessments(old, basisHash, new Map()), code('CLOSURE_INVENTORY_SOURCE_NOT_PROVIDED'));
  const swapped = clone(initial); swapped.sourceReview.proofs[0].assessmentHash = hash('another-assessment');
  assert.notEqual(closureInventoryAssessmentsHash(swapped), before);
  assert.throws(() => validateClosureInventoryAssessments(swapped, basisHash, new Map()), code('CLOSURE_INVENTORY_SOURCE_NOT_PROVIDED'));
  const partial = clone(initial); partial.items.pop();
  assert.throws(() => validateClosureInventoryAssessments(partial, basisHash, new Map()), domainError);
});

test('V2 complete source review cannot exempt mandatory requirements or resolve unsupported criteria', () => {
  const f = setup(), authority = authorityFor(f), target = authority.items.find(item => f.value.items.find(source => source.id === item.id)?.source.key === '/brief');
  const sourceText = f.value.items.find(item => item.id === target.id).content;
  const grant = { id: 'author', basisHash, kind: 'author-explicit', sourceId: target.id, textHash: hashText(sourceText), start: 0, end: [...sourceText].length, text: sourceText };
  const state = createClosureLedger(basisHash), next = applyClosureLedgerRound(state, { roundId: 'register', basisHash, expectedLedgerHash: state.hash,
    operations: [{ kind: 'add', localKey: 'hard', title: '完整作者要求', question: '是否满足原要求？', disposition: 'unavailable', rationale: '尚缺核查依据。',
      evidence: [{ grantId: grant.id, start: 0, end: grant.end, quote: sourceText }], supersededBy: null }] },
  { basisHash, grants: [grant], allocations: [{ localKey: 'hard', issueId: 'hard', origin: 'author-explicit', mandatory: true,
    inventoryItemIds: [target.id], sourceGrantIds: [grant.id] }] }).state;
  target.requiresIssue = true; target.requiredIssueIds = ['hard']; authority.requiredIssues = [{ issueId: 'hard', origin: 'author-explicit', reviewMode: 'unsupported' }];
  const heads = new Map(next.issues.map(issue => [issue.issueId, issue]));
  assert.throws(() => validateClosureInventoryAssessments(authority, basisHash, heads), code('CLOSURE_AUTHOR_REQUIREMENT'));
  const assessment = authority.assessments.find(item => item.itemId === target.id); assessment.disposition = 'issues-linked'; assessment.issueIds = ['hard']; sealClassifications(authority, validate(f));
  assert.doesNotThrow(() => validateClosureInventoryAssessments(authority, basisHash, heads));
  heads.set('hard', { ...heads.get('hard'), disposition: 'resolved' });
  assert.throws(() => validateClosureInventoryAssessments(authority, basisHash, heads), code('CLOSURE_REVIEW_PROOF_UNSUPPORTED'));
});

test('image metadata and description never grant pixel review or completed image-source classification', () => {
  const value = inventory(), image = addItem(value, '/image/source', 'author-image-source', { userDescription: '桥上的人物。',
    coverage: { kind: 'image-reference', visualReading: 'required', reviewedForClosure: false } });
  const f = setup(value), authority = authorityFor(f); assert.equal(f.manifest.items.find(item => item.itemId === image.id).requiresPixels, true);
  assert.throws(() => validateClosureInventoryAssessments(authority, basisHash, new Map()), code('CLOSURE_SOURCE_PIXELS_NOT_REVIEWED'));
  authority.assessments.find(item => item.itemId === image.id).disposition = 'unavailable'; sealClassifications(authority, validate(f));
  assert.throws(() => validateClosureInventoryAssessments(authority, basisHash, new Map()), code('CLOSURE_INVENTORY_UNAVAILABLE'));
});

function visualCoverageFixture() {
  const value = inventory(), image = addItem(value, '/image/source', 'author-image-source', {
    userDescription: '只参考桥上人物的配色。'.repeat(6000),
    coverage: { kind: 'image-reference', visualReading: 'required', reviewedForClosure: false } });
  const f = setup(value), descriptor = { version: 'book-source-image-v1',
    source: { materialId: 'frozen-image-material', version: 1, hash: hash('frozen-image-version') },
    artifactHash: hash('frozen-image-artifact'), view: { hash: hash('frozen-png-bytes'), bytes: 100,
      mimeType: 'image/png', width: 10, height: 10, colourSpace: 'srgb', bitDepth: 8 } };
  const leaves = f.graph.nodes.filter(node => node.kind === 'leaf' && node.itemId === image.id);
  assert(leaves.length > 1, 'exercise every physical part rather than a single metadata record');
  f.graph.version = 'closure-source-review-graph-v4';
  for (const leaf of leaves) f.proofs.find(proof => proof.id === leaf.receiptId).visual = {
    version: 'book-source-image-proof-v1', image: clone(descriptor), requestId: `request-${leaf.id}` };
  return { ...f, imageId: image.id, leaves };
}

test('V4 image coverage requires every physical part with one exact image and commits admitted request identities', () => {
  // These are host proof projections for the pure coverage contract. Actual
  // outbound image delivery is exercised separately by the transport/Store tests.
  const f = visualCoverageFixture(), coverage = validate(f), image = coverage.items.find(item => item.itemId === f.imageId);
  assert.equal(image.pixelsReviewed, true);
  assert(coverage.items.filter(item => item.itemId !== f.imageId).every(item => !item.pixelsReviewed));
  const noPixels = clone(f); for (const proof of noPixels.proofs) delete proof.visual;
  const old = clone(noPixels); old.graph.version = 'closure-source-review-graph-v3';
  assert.deepEqual(validate(noPixels), validate(old), 'old proof trees retain their exact coverage commitments');
  assert.notEqual(image.coverageHash, validate(noPixels).items.find(item => item.itemId === f.imageId).coverageHash);
  const missing = clone(f); delete missing.proofs.find(proof => proof.id === f.leaves.at(-1).receiptId).visual;
  assert.equal(validate(missing).items.find(item => item.itemId === f.imageId).pixelsReviewed, false);
  const swapped = clone(f); swapped.proofs.find(proof => proof.id === f.leaves.at(-1).receiptId).visual.image.view.hash = hash('different-pixels');
  assert.throws(() => validate(swapped), code('CLOSURE_SOURCE_PIXELS_NOT_REVIEWED'));
  const anotherRequest = clone(f); anotherRequest.proofs.find(proof => proof.visual).visual.requestId = 'another-admitted-request';
  assert.notEqual(validate(anotherRequest).items.find(item => item.itemId === f.imageId).coverageHash, image.coverageHash);
  const anotherImage = clone(f); for (const proof of anotherImage.proofs) if (proof.visual) proof.visual.image.view.hash = hash('other-frozen-pixels');
  assert.notEqual(validate(anotherImage).items.find(item => item.itemId === f.imageId).coverageHash, image.coverageHash);
});

test('legacy graphs reject visual proof fields and image proof cannot be attached to a reduction or text source', () => {
  const f = visualCoverageFixture(), visual = clone(f.proofs.find(proof => proof.visual).visual);
  for (const version of ['closure-source-review-graph-v2', 'closure-source-review-graph-v3']) {
    const legacy = clone(f); legacy.graph.version = version;
    assert.throws(() => validate(legacy), code('INVALID_CLOSURE_SOURCE_REVIEW'));
  }
  const source = clone(f), sourceNode = source.graph.nodes.find(node => node.kind === 'source' && node.itemId === f.imageId);
  source.proofs.find(proof => proof.id === sourceNode.receiptId).visual = clone(visual);
  assert.throws(() => validate(source), code('CLOSURE_SOURCE_PIXELS_NOT_REVIEWED'));
  const text = clone(f), textLeaf = text.graph.nodes.find(node => node.kind === 'leaf' && node.itemId !== f.imageId);
  text.proofs.find(proof => proof.id === textLeaf.receiptId).visual = clone(visual);
  assert.throws(() => validate(text), code('CLOSURE_SOURCE_PIXELS_NOT_REVIEWED'));
  const malformed = clone(f); malformed.proofs.find(proof => proof.visual).visual.image.view.bytes = 1_048_577;
  assert.throws(() => validate(malformed), code('BOOK_SOURCE_IMAGE_INVALID'));
  // The old V2 inventory authority retains its original text-only rule even
  // when a newer graph can independently prove the image source was viewed.
  assert.throws(() => validateClosureInventoryAssessments(authorityFor(f), basisHash, new Map()), code('CLOSURE_SOURCE_PIXELS_NOT_REVIEWED'));
});

test('historical V1 authority shape and commitment remain unchanged', () => {
  const state = createClosureLedger(basisHash), authority = sourceAssessmentsFor(state, ['old-source']);
  assert(!Object.hasOwn(authority, 'version')); assert(Object.hasOwn(authority.receipts[0], 'providedItems'));
  const expected = hash({ basisHash: authority.basisHash, inventoryHash: authority.inventoryHash, items: authority.items,
    requiredIssues: authority.requiredIssues, assessments: authority.assessments.map(item => item.hash) });
  assert.equal(closureInventoryAssessmentsHash(authority), expected);
  assert.doesNotThrow(() => validateClosureInventoryAssessments(authority, basisHash, new Map()));
});

function sequentialSourceChain(reductions, version = 'closure-source-review-graph-v3') {
  const f = setup(), root = f.graph.nodes.find(node => node.kind === 'source' && node.dependencies.length === 1);
  assert(root); const original = f.graph.nodes.find(node => node.id === root.dependencies[0].nodeId);
  assert.equal(original.kind, 'leaf'); let previous = original; const chain = [];
  for (let index = 0; index < reductions; index++) {
    const body = { ...original, id: `candidate-page-${index}`, kind: 'reduce', part: null,
      dependencies: [{ nodeId: previous.id, hash: previous.hash }], receiptId: `candidate-page-proof-${index}` };
    delete body.hash; const node = { ...body, hash: closureSourceReviewNodeHash(body) }; chain.push(node); previous = node;
    f.proofs.push({ id: node.receiptId, basisHash, inventoryHash: f.manifest.inventoryHash,
      physicalInventoryHash: f.manifest.physicalInventoryHash, kind: 'assessment', status: 'valid', nodeHash: node.hash,
      submissionHash: hash({ actualSubmission: index }), assessmentId: `page-result-${index}`, assessmentHash: hash({ actualResult: index }) });
  }
  root.dependencies = [{ nodeId: previous.id, hash: previous.hash }];
  f.graph.nodes.splice(f.graph.nodes.indexOf(root), 0, ...chain); f.graph.version = version; sealGraph(f.graph, f.proofs);
  return { ...f, rootId: root.id, originalId: original.id };
}

test('graph V3 validates long sequential candidate-page chains without weakening V2 depth, coverage or proof admission', () => {
  const boundary = sequentialSourceChain(62, 'closure-source-review-graph-v2');
  assert.doesNotThrow(() => validate(boundary));
  const tooDeepV2 = sequentialSourceChain(63, 'closure-source-review-graph-v2');
  assert.throws(() => validate(tooDeepV2), code('CLOSURE_SOURCE_REVIEW_CYCLE'));
  // More than 128 structurally valid dependency nodes, each with its own
  // host proof projection. This exercises graph validation, not model delivery.
  const long = sequentialSourceChain(8192), coverage = validate(long);
  assert.equal(coverage.items.length, long.manifest.items.length);
  assert.equal(long.graph.nodes.filter(node => node.kind === 'reduce').length, 8192);
  const legacy = clone(long); legacy.graph.version = 'closure-source-review-graph-v2';
  assert.throws(() => validate(legacy), code('CLOSURE_SOURCE_REVIEW_CYCLE'));
  const shallowV3 = clone(boundary); shallowV3.graph.version = 'closure-source-review-graph-v3';
  assert.deepEqual(validate(shallowV3), validate(boundary), 'identical node/proof trees retain identical coverage commitments');
  const cyclic = sequentialSourceChain(129), first = cyclic.graph.nodes.find(node => node.id === 'candidate-page-0');
  const last = cyclic.graph.nodes.find(node => node.id === 'candidate-page-128');
  first.dependencies = [{ nodeId: last.id, hash: last.hash }]; sealGraph(cyclic.graph, cyclic.proofs);
  assert.throws(() => validate(cyclic), domainError);
  const duplicate = sequentialSourceChain(129), duplicateRoot = duplicate.graph.nodes.find(node => node.id === duplicate.rootId);
  const original = duplicate.graph.nodes.find(node => node.id === duplicate.originalId);
  duplicateRoot.dependencies.push({ nodeId: original.id, hash: original.hash }); sealGraph(duplicate.graph, duplicate.proofs);
  assert.throws(() => validate(duplicate), code('CLOSURE_SOURCE_REVIEW_DUPLICATE'));
  const missingProof = sequentialSourceChain(129); missingProof.proofs = missingProof.proofs.filter(proof => proof.id !== 'candidate-page-proof-128');
  assert.throws(() => validate(missingProof), code('CLOSURE_SOURCE_ASSESSMENT_REQUIRED'));
});
