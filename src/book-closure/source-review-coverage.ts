import { createHash } from 'node:crypto';
import { DomainError, hashText } from '../core/domain.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { closureInventorySourcePart, restoreClosureInventory } from './inventory-fragments.js';
import type { ClosureInventory, ClosureStoredInventory } from './inventory-types.js';
import type { BookSourceReviewImage } from './source-review-types.js';
import { validateBookSourceReviewImage } from './source-review-image.js';

export const CLOSURE_SOURCE_REVIEW_LIMITS = Object.freeze({ maxItems: 250000, maxParts: 1000000,
  maxNodes: 1000000, maxDependencies: 16, maxDepth: 64 });
export interface ClosureSourceReviewReference { itemId: string; contentHash: string }
export interface ClosureSourceReviewPart { partId: string; contentHash: string; role: 'complete-source' | 'fragment' }
/** Host-built COMPLETE logical universe, including both storage and author-text layers. */
export interface ClosureSourceReviewManifest {
  version: 'closure-source-review-manifest-v2'; inventoryHash: string; physicalInventoryHash: string;
  items: Array<ClosureSourceReviewReference & { parts: ClosureSourceReviewPart[];
    children: ClosureSourceReviewReference[]; requiresPixels: boolean }>;
  hash: string;
}
export interface ClosureSourceReviewDependency { nodeId: string; hash: string }
export interface ClosureSourceReviewNode {
  id: string; kind: 'leaf' | 'reduce' | 'source'; basisHash: string;
  inventoryHash: string; physicalInventoryHash: string;
  itemId: string; contentHash: string; part: { partId: string; contentHash: string } | null;
  dependencies: ClosureSourceReviewDependency[]; receiptId: string; hash: string;
}
/** Host-admitted exact output and input scope, never a proof supplied by a model.
 * A leaf references an actually adopted assessment of its exact physical part.
 * Reduction/source proofs reference the retained model output and exact node
 * input dependencies. Hashes alone do not establish either fact. */
export interface ClosureSourceReviewProof {
  id: string; basisHash: string; inventoryHash: string; physicalInventoryHash: string;
  kind: 'assessment' | 'read'; status: 'valid' | 'unavailable' | 'revoked';
  nodeHash: string; submissionHash: string; assessmentId: string; assessmentHash: string;
  /** Host-admitted actual pixel delivery for this assessed physical part. */
  visual?: { version: 'book-source-image-proof-v1'; image: BookSourceReviewImage; requestId: string };
}
export interface ClosureSourceReviewGraph {
  /** V3 permits the long sequential candidate-page chains produced by source
   * review V2. Historical graph V2 retains its original depth limit of 64. */
  version: 'closure-source-review-graph-v2' | 'closure-source-review-graph-v3' | 'closure-source-review-graph-v4'; basisHash: string; manifestHash: string;
  roots: Array<{ itemId: string; nodeId: string; hash: string }>; nodes: ClosureSourceReviewNode[];
}
export interface ClosureSourceReviewCoverageItem extends ClosureSourceReviewReference {
  rootId: string; rootHash: string; coverageHash: string;
  /** True only in V4 when every own physical part has the same admitted image. */
  pixelsReviewed: boolean;
}
export interface ClosureSourceReviewCoverage {
  basisHash: string; inventoryHash: string; physicalInventoryHash: string; manifestHash: string;
  items: ClosureSourceReviewCoverageItem[];
}
const invalid = 'INVALID_CLOSURE_SOURCE_REVIEW';
function need(value: unknown, code = invalid): asserts value {
  if (!value) throw new DomainError(code, 'Source review requires complete, exact, admitted child assessments.');
}
function object(value: unknown): asserts value is Record<string, unknown> {
  need(value && typeof value === 'object' && !Array.isArray(value)
    && [Object.prototype, null].includes(Object.getPrototypeOf(value)));
}
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  object(value); need(Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}
function text(value: unknown): asserts value is string {
  need(typeof value === 'string' && value.trim().length > 0 && [...value].length <= 256 && !/[\uD800-\uDFFF\u0000]/u.test(value));
}
function hash(value: unknown): asserts value is string { need(typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)); }
function list(value: unknown, maximum: number): asserts value is unknown[] { need(Array.isArray(value) && value.length <= maximum); }
function integer(value: unknown): asserts value is number { need(Number.isSafeInteger(value) && Number(value) >= 0); }
const same = (left: unknown, right: unknown) => hashNarrativeValue(left) === hashNarrativeValue(right);
export function closureSourceReviewNodeHash(node: Omit<ClosureSourceReviewNode, 'hash'>): string { return hashNarrativeValue(node); }

/** Does not take caller-selected fragments: reconstructs all logical items first.
 * Historical-source re-extraction remains the host adapter's responsibility. */
export function buildClosureSourceReviewManifest(inventory: ClosureInventory | ClosureStoredInventory): ClosureSourceReviewManifest {
  const logical = restoreClosureInventory(inventory), originals = new Map(logical.items.map(item => [item.id, item]));
  const items: ClosureSourceReviewManifest['items'] = logical.items.map(item => ({ itemId: item.id, contentHash: item.contentHash,
    parts: [], children: [], requiresPixels: item.kind === 'author-image-source' }));
  const byId = new Map(items.map(item => [item.itemId, item]));
  for (const physical of inventory.items) {
    const part = closureInventorySourcePart(physical);
    if (part.role !== 'header') byId.get(part.itemId)!.parts.push({ partId: part.partId, contentHash: part.partContentHash, role: part.role });
  }
  const assignedTextFragments = new Set<string>();
  for (const original of logical.items) {
    if (original.kind !== 'author-text-source') continue;
    object(original.content); const { coverage, snapshot } = original.content; object(coverage); object(snapshot);
    need(['complete-text', 'complete-extracted-text-only'].includes(String(coverage.kind)) && coverage.recipe === 'closure-material-text-v1');
    list(coverage.fragments, CLOSURE_SOURCE_REVIEW_LIMITS.maxItems); hash(snapshot.textHash); integer(snapshot.codePoints);
    const digest = createHash('sha256'); let end = 0;
    for (const reference of coverage.fragments) {
      exact(reference, ['start', 'end', 'hash', 'itemId']); integer(reference.start); integer(reference.end); hash(reference.hash); text(reference.itemId);
      need(reference.start === end && reference.end > end, 'CLOSURE_SOURCE_REVIEW_INCOMPLETE');
      const fragment = originals.get(reference.itemId);
      need(fragment?.kind === 'author-text-fragment' && !assignedTextFragments.has(fragment.id), 'CLOSURE_SOURCE_REVIEW_INCOMPLETE');
      object(fragment.content); const content = fragment.content;
      need(content.sourceHeaderId === original.id && content.textHash === snapshot.textHash && content.total === snapshot.codePoints
        && content.start === reference.start && content.end === reference.end && content.fragmentHash === reference.hash
        && content.coverage === 'exact-original-text-fragment' && same(content.source, snapshot.source)
        && fragment.sourceHash === original.sourceHash && typeof content.text === 'string'
        && !/[\uD800-\uDFFF\u0000]/u.test(content.text) && [...content.text].length === reference.end - reference.start
        && hashText(content.text) === reference.hash, 'CLOSURE_SOURCE_REVIEW_INCOMPLETE');
      digest.update(content.text); end = reference.end; assignedTextFragments.add(fragment.id);
      byId.get(original.id)!.children.push({ itemId: fragment.id, contentHash: fragment.contentHash });
    }
    need(end === snapshot.codePoints && digest.digest('hex') === snapshot.textHash, 'CLOSURE_SOURCE_REVIEW_INCOMPLETE');
  }
  need(logical.items.filter(item => item.kind === 'author-text-fragment').every(item => assignedTextFragments.has(item.id)), 'CLOSURE_SOURCE_REVIEW_INCOMPLETE');
  const body = { version: 'closure-source-review-manifest-v2' as const, inventoryHash: logical.hash,
    physicalInventoryHash: inventory.hash, items };
  const manifest = { ...body, hash: hashNarrativeValue(body) }; validateManifest(manifest); return manifest;
}

function validateManifest(manifest: ClosureSourceReviewManifest) {
  exact(manifest, ['version', 'inventoryHash', 'physicalInventoryHash', 'items', 'hash']);
  need(manifest.version === 'closure-source-review-manifest-v2'); hash(manifest.inventoryHash); hash(manifest.physicalInventoryHash); hash(manifest.hash);
  const { hash: _hash, ...body } = manifest; need(hashNarrativeValue(body) === manifest.hash, 'CLOSURE_SOURCE_REVIEW_CHANGED');
  list(manifest.items, CLOSURE_SOURCE_REVIEW_LIMITS.maxItems);
  const items = new Map<string, ClosureSourceReviewManifest['items'][number]>(), allParts = new Set<string>();
  for (const item of manifest.items) {
    exact(item, ['itemId', 'contentHash', 'parts', 'children', 'requiresPixels']); text(item.itemId); hash(item.contentHash);
    need(typeof item.requiresPixels === 'boolean' && !items.has(item.itemId));
    list(item.parts, CLOSURE_SOURCE_REVIEW_LIMITS.maxParts); list(item.children, CLOSURE_SOURCE_REVIEW_LIMITS.maxItems); need(item.parts.length > 0);
    for (const part of item.parts) {
      exact(part, ['partId', 'contentHash', 'role']); text(part.partId); hash(part.contentHash);
      need(['complete-source', 'fragment'].includes(part.role) && !allParts.has(part.partId)); allParts.add(part.partId);
    }
    need(allParts.size <= CLOSURE_SOURCE_REVIEW_LIMITS.maxParts);
    need(item.parts.every(part => part.role === 'fragment') || item.parts.length === 1 && item.parts[0]!.role === 'complete-source');
    const childIds = new Set<string>();
    for (const child of item.children) { exact(child, ['itemId', 'contentHash']); text(child.itemId); hash(child.contentHash);
      need(!childIds.has(child.itemId) && child.itemId !== item.itemId); childIds.add(child.itemId); }
    items.set(item.itemId, item);
  }
  const visited = new Set<string>(), active = new Set<string>();
  function visit(id: string, depth: number) {
    need(depth <= CLOSURE_SOURCE_REVIEW_LIMITS.maxDepth && !active.has(id), 'CLOSURE_SOURCE_REVIEW_CYCLE');
    if (visited.has(id)) return;
    active.add(id);
    for (const child of items.get(id)!.children) {
      need(items.get(child.itemId)?.contentHash === child.contentHash, 'CLOSURE_SOURCE_REVIEW_CHANGED'); visit(child.itemId, depth + 1);
    }
    active.delete(id); visited.add(id);
  }
  for (const id of items.keys()) visit(id, 1); return items;
}

/** Roots may select a bounded subset for a classification batch. Each selected
 * root must cover ALL of that source's physical parts and logical children.
 * This returns eligibility only, never a source classification or resolution. */
export function validateClosureSourceReviewCoverage(manifest: ClosureSourceReviewManifest, basisHash: string,
  graph: ClosureSourceReviewGraph, proofs: ClosureSourceReviewProof[]): ClosureSourceReviewCoverage {
  const items = validateManifest(manifest); hash(basisHash);
  exact(graph, ['version', 'basisHash', 'manifestHash', 'roots', 'nodes']);
  need(['closure-source-review-graph-v2', 'closure-source-review-graph-v3', 'closure-source-review-graph-v4'].includes(graph.version)
    && graph.basisHash === basisHash, 'CLOSURE_BASIS_CHANGED');
  need(graph.manifestHash === manifest.hash, 'CLOSURE_SOURCE_REVIEW_CHANGED');
  list(graph.nodes, CLOSURE_SOURCE_REVIEW_LIMITS.maxNodes); list(graph.roots, CLOSURE_SOURCE_REVIEW_LIMITS.maxItems); list(proofs, CLOSURE_SOURCE_REVIEW_LIMITS.maxNodes);
  const receipts = new Map<string, ClosureSourceReviewProof>(), nodes = new Map<string, ClosureSourceReviewNode>(), usedReceipts = new Set<string>();
  for (const proof of proofs) {
    object(proof);
    const visual = Object.hasOwn(proof, 'visual');
    need(!visual || graph.version === 'closure-source-review-graph-v4');
    exact(proof, ['id', 'basisHash', 'inventoryHash', 'physicalInventoryHash', 'kind', 'status', 'nodeHash', 'submissionHash', 'assessmentId', 'assessmentHash', ...(visual ? ['visual'] : [])]);
    text(proof.id); hash(proof.nodeHash); hash(proof.submissionHash); text(proof.assessmentId); hash(proof.assessmentHash);
    need(proof.basisHash === basisHash && proof.inventoryHash === manifest.inventoryHash
      && proof.physicalInventoryHash === manifest.physicalInventoryHash, 'CLOSURE_BASIS_CHANGED');
    need(proof.kind === 'assessment' && proof.status === 'valid' && !receipts.has(proof.id), 'CLOSURE_SOURCE_ASSESSMENT_REQUIRED'); receipts.set(proof.id, proof);
    if (visual) {
      exact(proof.visual, ['version', 'image', 'requestId']);
      need(proof.visual.version === 'book-source-image-proof-v1'); text(proof.visual.requestId);
      validateBookSourceReviewImage(proof.visual.image);
    }
  }
  for (const node of graph.nodes) {
    exact(node, ['id', 'kind', 'basisHash', 'inventoryHash', 'physicalInventoryHash', 'itemId', 'contentHash', 'part', 'dependencies', 'receiptId', 'hash']);
    text(node.id); text(node.itemId); text(node.receiptId); hash(node.contentHash); hash(node.hash);
    need(!nodes.has(node.id) && ['leaf', 'reduce', 'source'].includes(node.kind));
    need(node.basisHash === basisHash && node.inventoryHash === manifest.inventoryHash && node.physicalInventoryHash === manifest.physicalInventoryHash, 'CLOSURE_BASIS_CHANGED');
    const item = items.get(node.itemId); need(item?.contentHash === node.contentHash, 'CLOSURE_SOURCE_REVIEW_CHANGED');
    list(node.dependencies, CLOSURE_SOURCE_REVIEW_LIMITS.maxDependencies); const seen = new Set<string>();
    for (const dependency of node.dependencies) { exact(dependency, ['nodeId', 'hash']); text(dependency.nodeId); hash(dependency.hash); need(!seen.has(dependency.nodeId)); seen.add(dependency.nodeId); }
    if (node.kind === 'leaf') {
      exact(node.part, ['partId', 'contentHash']); text(node.part.partId); hash(node.part.contentHash); need(!node.dependencies.length);
      need(item.parts.some(part => part.partId === node.part!.partId && part.contentHash === node.part!.contentHash), 'CLOSURE_SOURCE_REVIEW_CHANGED');
    } else need(node.part === null && node.dependencies.length > 0);
    const { hash: _hash, ...body } = node; need(closureSourceReviewNodeHash(body) === node.hash, 'CLOSURE_SOURCE_REVIEW_CHANGED');
    const proof = receipts.get(node.receiptId);
    need(proof?.nodeHash === node.hash && !usedReceipts.has(node.receiptId), 'CLOSURE_SOURCE_ASSESSMENT_REQUIRED');
    need(!proof.visual || node.kind === 'leaf' && item.requiresPixels, 'CLOSURE_SOURCE_PIXELS_NOT_REVIEWED');
    usedReceipts.add(node.receiptId); nodes.set(node.id, node);
  }
  const visited = new Set<string>(), active = new Set<string>(), tokens = new Map<string, Set<string>>(), heights = new Map<string, number>(), proofTrees = new Map<string, string>();
  const depthLimit = graph.version === 'closure-source-review-graph-v2' ? CLOSURE_SOURCE_REVIEW_LIMITS.maxDepth : CLOSURE_SOURCE_REVIEW_LIMITS.maxNodes;
  const visualParts = new Map<string, { imageHash: string | null; count: number }>();
  interface Frame { node: ClosureSourceReviewNode; depth: number; next: number; members: Set<string>; height: number; imageHash: string | null; visualCount: number }
  /** The source hierarchy in the manifest is still bounded at 64. Only a V3+
   * assessment graph may contain a longer sequential page chain. Keeping DFS
   * frames on the heap avoids making the JavaScript call stack a hidden cap. */
  function visit(node: ClosureSourceReviewNode): Set<string> {
    const stack: Frame[] = [];
    const enter = (current: ClosureSourceReviewNode, depth: number) => {
      need(depth <= depthLimit && !active.has(current.id), 'CLOSURE_SOURCE_REVIEW_CYCLE');
      active.add(current.id); const members = new Set<string>(); if (current.part) members.add(`part:${current.part.partId}`);
      const visual = receipts.get(current.receiptId)!.visual;
      stack.push({ node: current, depth, next: 0, members, height: 1,
        imageHash: visual ? hashNarrativeValue(visual.image) : null, visualCount: visual ? 1 : 0 });
    };
    const known = tokens.get(node.id);
    if (known) { need(heights.get(node.id)! <= depthLimit); return known; }
    enter(node, 1);
    while (stack.length) {
      const frame = stack.at(-1)!, current = frame.node;
      const dependency = current.dependencies[frame.next];
      if (dependency) {
        const child = nodes.get(dependency.nodeId); need(child && child.hash === dependency.hash, 'CLOSURE_SOURCE_REVIEW_CHANGED');
        need(frame.depth + 1 <= depthLimit && !active.has(child.id), 'CLOSURE_SOURCE_REVIEW_CYCLE');
        const contents = tokens.get(child.id);
        if (!contents) { enter(child, frame.depth + 1); continue; }
        need(frame.depth + heights.get(child.id)! <= depthLimit);
        frame.height = Math.max(frame.height, 1 + heights.get(child.id)!);
        const incoming = child.kind === 'source' ? [`source:${child.itemId}`] : contents;
        if (child.kind === 'source') need(items.get(current.itemId)!.children.some(item => item.itemId === child.itemId && item.contentHash === child.contentHash), 'CLOSURE_SOURCE_REVIEW_CHANGED');
        else {
          need(child.itemId === current.itemId, 'CLOSURE_SOURCE_REVIEW_CHANGED');
          const visual = visualParts.get(child.id)!;
          if (visual.imageHash) {
            need(frame.imageHash === null || frame.imageHash === visual.imageHash, 'CLOSURE_SOURCE_PIXELS_NOT_REVIEWED');
            frame.imageHash = visual.imageHash; frame.visualCount += visual.count;
          }
        }
        for (const member of incoming) { need(!frame.members.has(member), 'CLOSURE_SOURCE_REVIEW_DUPLICATE'); frame.members.add(member); }
        frame.next++; continue;
      }
      if (current.kind === 'source') {
        const item = items.get(current.itemId)!, expected = new Set([...item.parts.map(part => `part:${part.partId}`), ...item.children.map(child => `source:${child.itemId}`)]);
        need(frame.members.size === expected.size && [...expected].every(member => frame.members.has(member)), 'CLOSURE_SOURCE_REVIEW_INCOMPLETE');
      }
      proofTrees.set(current.id, hashNarrativeValue({ nodeHash: current.hash, proof: receipts.get(current.receiptId),
        children: current.dependencies.map(child => ({ nodeId: child.nodeId, proofTreeHash: proofTrees.get(child.nodeId)! })) }));
      visualParts.set(current.id, { imageHash: frame.imageHash, count: frame.visualCount });
      active.delete(current.id); visited.add(current.id); tokens.set(current.id, frame.members); heights.set(current.id, frame.height); stack.pop();
    }
    return tokens.get(node.id)!;
  }
  const rootItems = new Set<string>(), result: ClosureSourceReviewCoverageItem[] = [];
  for (const root of graph.roots) {
    exact(root, ['itemId', 'nodeId', 'hash']); text(root.itemId); text(root.nodeId); hash(root.hash);
    const node = nodes.get(root.nodeId);
    need(node?.kind === 'source' && node.itemId === root.itemId && node.hash === root.hash && !rootItems.has(root.itemId), 'CLOSURE_SOURCE_REVIEW_CHANGED');
    const members = visit(node); rootItems.add(root.itemId);
    const commitment = { basisHash, manifestHash: manifest.hash, rootId: node.id, rootHash: node.hash,
      proofTreeHash: proofTrees.get(node.id)!, members: [...members].sort() };
    const visual = visualParts.get(node.id)!, item = items.get(node.itemId)!;
    result.push({ itemId: node.itemId, contentHash: node.contentHash, rootId: node.id, rootHash: node.hash,
      coverageHash: hashNarrativeValue(commitment), pixelsReviewed: graph.version === 'closure-source-review-graph-v4'
        && item.requiresPixels && visual.imageHash !== null && visual.count === item.parts.length });
  }
  need(visited.size === nodes.size && usedReceipts.size === receipts.size, 'CLOSURE_SOURCE_REVIEW_DISCONNECTED');
  return { basisHash, inventoryHash: manifest.inventoryHash, physicalInventoryHash: manifest.physicalInventoryHash, manifestHash: manifest.hash, items: result };
}
