import { dependencyClosure, hashText } from '../core/domain.js';
import type { DependencyNode } from '../core/types.js';
import { validateTemporalPoint } from '../temporal/domain.js';
import type { ContextDependencies, ContextManifest, NarrativePlan, PlanLink, PlanNode, SceneSelection } from './types.js';
import { array, fail, fields, finite, id, ids, integer, object, text } from './validation.js';
import { validateActorIdentity } from './actor-identity.js';
import { validateCreationDesignRef } from '../creation/design-ref.js';

const PLAN = 'INVALID_NARRATIVE_PLAN';
const parentKind = { volume: 'book', chapter: 'volume', scene: 'chapter' } as const;

/** Local shape only. Passing this check does not establish a usable plan. */
export function validatePlanNodeShape(node: PlanNode): void {
  object(node, PLAN);
  const extra = node.kind === 'chapter' ? ['chapter', 'targetCharacters'] : node.kind === 'scene'
    ? ['storyTime', 'actors', 'viewpoint', 'intendedChange', 'requiredMemoryIds'] : [];
  fields(node, ['id', 'parentId', 'order', 'title', 'intent', 'kind', ...extra], node.kind === 'scene' ? ['timeFrame', 'requiredAssertions'] : [], PLAN);
  id(node.id, PLAN); text(node.title, PLAN); text(node.intent, PLAN); integer(node.order, 0, PLAN);
  if (!['book', 'volume', 'chapter', 'scene'].includes(node.kind)) fail(PLAN, 'Unknown plan level.');
  if (node.kind === 'book') {
    if (node.parentId !== null) fail(PLAN, 'The book cannot have a parent.');
  } else id(node.parentId, PLAN);
  if (node.kind === 'chapter') {
    integer(node.chapter, 1, PLAN); integer(node.targetCharacters, 1, PLAN);
  }
  if (node.kind !== 'scene') return;
  finite(node.storyTime, PLAN); text(node.intendedChange, PLAN); ids(node.requiredMemoryIds, PLAN);
  if (Object.hasOwn(node, 'timeFrame')) {
    try { validateTemporalPoint({ frame: node.timeFrame!, at: node.storyTime }); }
    catch { fail(PLAN, 'A temporal scene requires a complete time frame and a safe coordinate.'); }
    if (node.requiredMemoryIds.length) fail(PLAN, 'Temporal scenes require exact assertion targets instead of active memory IDs.');
  }
  if (Object.hasOwn(node, 'requiredAssertions')) {
    array(node.requiredAssertions, PLAN);
    if (node.requiredAssertions.length && !node.timeFrame) fail(PLAN, 'Assertion requirements need a temporal frame.');
    const targets = new Set<string>();
    for (const target of node.requiredAssertions) {
      object(target, PLAN); fields(target, ['assertionId', 'interpretationVersion', 'interpretationHash'], [], PLAN);
      id(target.assertionId, PLAN); integer(target.interpretationVersion, 1, PLAN);
      if (typeof target.interpretationHash !== 'string' || !/^[a-f0-9]{64}$/u.test(target.interpretationHash)
        || targets.has(target.assertionId)) fail(PLAN, 'Assertion targets must be unique and carry an exact hash.');
      targets.add(target.assertionId);
    }
  }
  array(node.actors, PLAN);
  const actors = new Set<string>();
  for (const actor of node.actors) {
    object(actor, PLAN); fields(actor, ['id', 'desire'], ['identity'], PLAN); id(actor.id, PLAN); text(actor.desire, PLAN);
    if (Object.hasOwn(actor, 'identity')) validateActorIdentity(actor.identity!);
    if (actors.has(actor.id)) fail(PLAN, 'Scene actors must be unique.'); actors.add(actor.id);
  }
  if (node.viewpoint !== null && !actors.has(node.viewpoint)) fail(PLAN, 'Viewpoint must identify a scene actor, or be null for an external narrator.');
}

/** Endpoints, ordering and cycles are checked only against the complete graph. */
export function validatePlanLinkShape(link: PlanLink): void {
  object(link, PLAN); fields(link, ['from', 'to', 'relation'], [], PLAN);
  id(link.from, PLAN); id(link.to, PLAN);
  if (!['causes', 'enables', 'setup-payoff'].includes(link.relation)) fail(PLAN, 'Unknown planned relationship.');
}

/** Validate hierarchy and declared dependencies, not prose quality or truth. */
export function validateNarrativePlan(plan: NarrativePlan, projectId: string): void {
  id(projectId, PLAN); object(plan, PLAN);
  fields(plan, ['id', 'projectId', 'revision', 'createdAgainstCanonRevision', 'nodes', 'links'], ['creationRef', 'structureRevision'], PLAN);
  if (plan.creationRef !== undefined) {
    validateCreationDesignRef(plan.creationRef, PLAN);
  }
  if (plan.structureRevision !== undefined) {
    object(plan.structureRevision, PLAN); fields(plan.structureRevision, ['preparationId', 'manifestHash'], [], PLAN);
    id(plan.structureRevision.preparationId, PLAN);
    if (typeof plan.structureRevision.manifestHash !== 'string' || !/^[a-f0-9]{64}$/u.test(plan.structureRevision.manifestHash))
      fail(PLAN, 'Structural origins require the exact sealed manifest hash.');
  }
  id(plan.id, PLAN); id(plan.projectId, PLAN);
  if (plan.projectId !== projectId) fail('NARRATIVE_SCOPE_MISMATCH', 'Plan belongs to a different project.');
  integer(plan.revision, 1, PLAN); integer(plan.createdAgainstCanonRevision, 0, PLAN);
  array(plan.nodes, PLAN); array(plan.links, PLAN);
  const nodes = new Map<string, PlanNode>();
  const siblingOrders = new Set<string>();
  const chapterNumbers = new Set<number>();
  let books = 0;
  for (const node of plan.nodes) {
    validatePlanNodeShape(node);
    if (nodes.has(node.id)) fail(PLAN, 'Plan node IDs must be unique.');
    if (node.kind === 'book') books++;
    const siblingKey = JSON.stringify([node.parentId, node.order]);
    if (siblingOrders.has(siblingKey)) fail(PLAN, 'Sibling order must be unique.');
    siblingOrders.add(siblingKey);
    if (node.kind === 'chapter') {
      if (chapterNumbers.has(node.chapter)) fail(PLAN, 'Chapter numbers must be unique.');
      chapterNumbers.add(node.chapter);
    }
    nodes.set(node.id, node);
  }
  if (books !== 1) fail(PLAN, 'A plan requires exactly one book root.');
  for (const node of nodes.values()) {
    if (node.kind !== 'book' && nodes.get(node.parentId!)?.kind !== parentKind[node.kind]) fail(PLAN, 'Each node must belong to the immediately preceding level.');
  }
  const linkKeys = new Set<string>();
  for (const link of plan.links) {
    validatePlanLinkShape(link);
    const from = nodes.get(link.from), to = nodes.get(link.to);
    if (from?.kind !== 'scene' || to?.kind !== 'scene' || from.id === to.id) fail(PLAN, 'Links must join distinct scenes.');
    const key = JSON.stringify([link.from, link.to]);
    if (linkKeys.has(key)) fail(PLAN, 'Only one dependency per pair is supported.'); linkKeys.add(key);
    const comparable = (!from.timeFrame && !to.timeFrame)
      || (!!from.timeFrame && !!to.timeFrame && hashNarrativeValue(from.timeFrame) === hashNarrativeValue(to.timeFrame));
    if (link.relation !== 'setup-payoff' && comparable && from.storyTime > to.storyTime) fail(PLAN, 'A causal prerequisite cannot occur after its consequence in story time.');
    if (link.relation === 'setup-payoff') {
      const fromChapter = nodes.get(from.parentId!), toChapter = nodes.get(to.parentId!);
      if (fromChapter?.kind !== 'chapter' || toChapter?.kind !== 'chapter'
        || fromChapter.chapter > toChapter.chapter || (fromChapter.chapter === toChapter.chapter && from.order >= to.order)) {
        fail(PLAN, 'A setup must precede its payoff in reading order.');
      }
    }
  }
  // Reuse the core DAG validator. Hierarchy links and causal links are both prerequisites.
  dependencyClosure(plan.nodes.map(node => ({ id: node.id, projectId, kind: 'plan' })), [
    ...plan.nodes.filter(node => node.parentId !== null).map(node => ({ from: node.parentId!, to: node.id })),
    ...plan.links.map(link => ({ from: link.from, to: link.to })),
  ], [], projectId);
}

/** Select a local path plus the transitive predecessor read set, without unrelated branches. */
export function selectScenePlan(plan: NarrativePlan, sceneId: string, projectId = plan.projectId): SceneSelection {
  validateNarrativePlan(plan, projectId); id(sceneId, PLAN);
  const byId = new Map(plan.nodes.map(node => [node.id, node]));
  const scene = byId.get(sceneId);
  if (!scene || scene.kind !== 'scene') fail('UNKNOWN_SCENE', 'Requested scene is not in this plan.');
  const path: PlanNode[] = [];
  let node: PlanNode | undefined = scene;
  while (node) { path.unshift(node); node = node.parentId === null ? undefined : byId.get(node.parentId); }
  const chapter = path.find(item => item.kind === 'chapter');
  if (!chapter || chapter.kind !== 'chapter') fail(PLAN, 'Scene has no chapter.');
  const incoming = new Map<string, string[]>();
  for (const link of plan.links) {
    const prerequisites = incoming.get(link.to) ?? [];
    prerequisites.push(link.from); incoming.set(link.to, prerequisites);
  }
  const visited = new Set<string>(), queue = [sceneId];
  for (let index = 0; index < queue.length; index++) {
    const nodeId = queue[index]!;
    if (visited.has(nodeId)) continue;
    visited.add(nodeId);
    const current = byId.get(nodeId)!;
    if (current.parentId !== null) queue.push(current.parentId);
    queue.push(...incoming.get(nodeId) ?? []);
  }
  const readNodes = [...visited].sort().map(nodeId => byId.get(nodeId)!);
  const links = plan.links.filter(link => visited.has(link.from) && visited.has(link.to))
    .sort((a, b) => a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0);
  return structuredClone({ path, scene, chapter: chapter.chapter, readNodes, links });
}

/** Namespacing prevents canon IDs and revision IDs from accidentally becoming the same node. */
export function narrativeDependencyId(kind: 'memory' | 'source' | 'plan', value: string, planId?: string): string {
  id(value, 'INVALID_CONTEXT_DEPENDENCY');
  if (kind === 'plan') id(planId, 'INVALID_CONTEXT_DEPENDENCY');
  return `narrative:${kind}:${kind === 'plan' ? `${encodeURIComponent(planId!)}:` : ''}${encodeURIComponent(value)}`;
}

/** A read set becomes invalidation edges to a host-owned artifact (chapter, summary, export…). */
export function contextDependencies(manifest: ContextManifest, consumer: DependencyNode): ContextDependencies {
  if (manifest.textHash === null || manifest.blockers.length > 0) fail('CONTEXT_NOT_READY', 'Blocked packages cannot become dependency records.');
  if (consumer.projectId !== manifest.projectId) fail('NARRATIVE_SCOPE_MISMATCH', 'Consumer belongs to another project.');
  const reads = [
    ...manifest.planReads.map(read => ({ id: narrativeDependencyId('plan', read.id, manifest.planId), kind: 'plan' as const })),
    ...manifest.selected.map(read => ({ id: narrativeDependencyId('memory', read.id), kind: 'state' as const })),
    ...manifest.sourceReads.map(read => ({ id: narrativeDependencyId('source', read.revisionId), kind: 'chapter' as const })),
  ];
  const nodes: DependencyNode[] = [...reads.map(read => ({ ...read, projectId: manifest.projectId })), structuredClone(consumer)];
  const allEdges = [
    ...manifest.planDependencies.map(edge => ({ from: narrativeDependencyId('plan', edge.from, manifest.planId), to: narrativeDependencyId('plan', edge.to, manifest.planId) })),
    ...reads.map(read => ({ from: read.id, to: consumer.id })),
    ...manifest.selected.flatMap(read => [
      ...read.evidence.map(span => ({ from: narrativeDependencyId('source', span.revisionId), to: narrativeDependencyId('memory', read.id) })),
      ...read.dependsOn.map(from => ({ from: narrativeDependencyId('memory', from), to: narrativeDependencyId('memory', read.id) })),
    ]),
  ];
  const edges = [...new Map(allEdges.map(edge => [JSON.stringify([edge.from, edge.to]), edge])).values()];
  dependencyClosure(nodes, edges, [], manifest.projectId);
  return { nodes, edges };
}

/** Hash canonicalized object keys, preserving array order (narrative order may matter). */
export function hashNarrativeValue(value: unknown): string {
  const canonical = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonical);
    if (input && typeof input === 'object') return Object.fromEntries(Object.keys(input).sort().map(key => [key, canonical((input as Record<string, unknown>)[key])]));
    return input;
  };
  return hashText(JSON.stringify(canonical(value)));
}
