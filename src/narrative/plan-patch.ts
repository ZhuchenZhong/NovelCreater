import { DomainError } from '../core/domain.js';
import type { CanonEntry } from '../core/types.js';
import type { CanonSourceWindow } from '../canon/types.js';
import type { TemporalInterpretation } from '../temporal/types.js';
import type { NetworkRecord } from '../network/types.js';
import type { NarrativePlan, PlanLink, PlanNode, ScenePlan } from './types.js';
import type { FuturePlanPatch, PlanProtection } from './future-planning-types.js';
import { hashNarrativeValue, validateNarrativePlan, validatePlanLinkShape, validatePlanNodeShape } from './planning.js';
import { validatePlanActorBindings } from './actor-identity.js';

export interface PlanPatchAuthority {
  nodes: PlanNode[]; links: PlanLink[]; entries: CanonEntry[]; assertions: TemporalInterpretation[];
  networkRecords: NetworkRecord[]; windows: CanonSourceWindow[];
}
export interface PlanPatchLimits { maxChangedNodes: number; maxChangedLinks: number; maxAffectedChapters: number }
export interface PlanPatchOptions {
  projectId: string; chapter: number; nodeNamespace: string; protection: PlanProtection[]; limits: PlanPatchLimits;
  /** Host-only permission for an explicitly empty official manuscript. */
  allowBookChanges?: boolean;
  /** Structural minimum; the editing/protection cutoff stays chapter. */
  minimumPlannedChapters?: number;
}
export interface PreparedReadSupportedPlanPatch {
  plan: Pick<NarrativePlan, 'nodes' | 'links'>; renamedNodes: Map<string, string>; changed: boolean;
}
export interface PreparedReadSupportedPlanOperations extends PreparedReadSupportedPlanPatch {
  /** Exact final effects, including descendants indirectly affected by a volume. */
  affectedChapters: number[];
}
function check(value: unknown, code = 'INVALID_FUTURE_PLAN_PATCH'): asserts value {
  if (!value) throw new DomainError(code, 'The plan patch must preserve its exact reads, protected prefix and dependency boundaries.');
}
const same = (a: unknown, b: unknown) => hashNarrativeValue(a) === hashNarrativeValue(b);
const linkKey = (link: PlanLink) => JSON.stringify([link.from, link.to]);
function exact(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key)));
}
function text(value: unknown, max: number): asserts value is string {
  check(typeof value === 'string' && value.trim() && [...value].length <= max && !/[\uD800-\uDFFF\u0000]/u.test(value));
}
function list(value: unknown, max: number): asserts value is unknown[] { check(Array.isArray(value) && value.length <= max); }
export function planNodeChapter(nodes: Map<string, PlanNode>, node: PlanNode | undefined): number | null {
  if (node?.kind === 'chapter') return node.chapter;
  if (node?.kind === 'scene') { const parent = nodes.get(node.parentId!); return parent?.kind === 'chapter' ? parent.chapter : null; }
  return null;
}
/** Per-response envelope only. Incomplete graph fragments are not plans and
 * receive no authority until the complete operation group is checked. */
export function validatePlanPatchOperationBounds(patch: FuturePlanPatch, limits: Pick<PlanPatchLimits, 'maxChangedNodes' | 'maxChangedLinks'>): void {
  exact(patch, ['upsertNodes', 'removeNodes', 'addLinks', 'removeLinks']);
  for (const value of [patch.upsertNodes, patch.removeNodes]) list(value, limits.maxChangedNodes);
  for (const value of [patch.addLinks, patch.removeLinks]) list(value, limits.maxChangedLinks);
  check(patch.upsertNodes.length + patch.removeNodes.length <= limits.maxChangedNodes
    && patch.addLinks.length + patch.removeLinks.length <= limits.maxChangedLinks);
}
/** Apply the existing bounded patch contract. Reads and protection are supplied
 * by the host from its exact snapshot; this pure result grants no write authority.
 * A null source is genuinely unplanned and permits creation of its first root.
 * The temporary header below exists only for structural validation and is never
 * returned or persisted as an authored plan or read receipt. */
export function prepareReadSupportedPlanPatch(source: NarrativePlan | null, patch: FuturePlanPatch,
  authority: PlanPatchAuthority, options: PlanPatchOptions): PreparedReadSupportedPlanPatch {
  const { affectedChapters: _affected, ...prepared } = preparePlanOperations(source, [patch], authority, options, false);
  return prepared;
}
/** Application-only building block. Each response retains its original limits;
 * only indirect volume effects may exceed them, and the caller must separately
 * require complete per-chapter read/disposition coverage before sealing a draft.
 * All fragments share the original source, so duplicate edits never overwrite
 * one another and intermediate chapter-number collisions are not published. */
export function prepareReadSupportedPlanOperationGroup(source: NarrativePlan | null, patches: readonly FuturePlanPatch[],
  authority: PlanPatchAuthority, options: PlanPatchOptions): PreparedReadSupportedPlanOperations {
  return prepareOperationGroup(source, patches, authority, options, false);
}
/** Structural-revision replay only. Unlike ordinary future/material planning,
 * a fully removed manuscript may have no planned chapters. This grants no
 * publication authority and preserves every other read/protection check. */
export function prepareStructurePlanOperationGroup(source: NarrativePlan, patches: readonly FuturePlanPatch[],
  authority: PlanPatchAuthority, options: PlanPatchOptions): PreparedReadSupportedPlanOperations {
  return prepareOperationGroup(source, patches, authority, options, true);
}

/** Validate a saved structural proposal fragment, never an executable plan.
 * Chapter/order collisions, dangling old references and unfinished dependency
 * graphs may span responses. Reads, prefix protection and per-response limits
 * apply immediately; the strict prepare helper must still seal the whole group.
 * Newly introduced parents must precede their children in the operation group. */
export function validateStructurePlanOperationFragments(source: NarrativePlan, patches: readonly FuturePlanPatch[],
  authority: PlanPatchAuthority, options: PlanPatchOptions): void {
  validateNarrativePlan(source, options.projectId);
  validateOperationGroup(patches, options);
  preparePlanOperations(source, patches, authority, options, true, true, true);
}

function validateOperationGroup(patches: readonly FuturePlanPatch[], options: PlanPatchOptions): void {
  check(Array.isArray(patches) && patches.length > 0 && patches.length <= 10000);
  const edgeBatches = new Map<string, number>();
  const checked: readonly FuturePlanPatch[] = patches;
  for (const [index, patch] of checked.entries()) {
    validatePlanPatchOperationBounds(patch, options.limits);
    for (const edge of [...patch.addLinks, ...patch.removeLinks.map(item => { exact(item, ['link', 'expectedHash']); return item.link; })]) {
      exact(edge, ['from', 'to', 'relation']); const key = linkKey(edge);
      // A replacement may explicitly remove/add an edge in one packet. Two
      // different packets cannot contend for that same original edge.
      check(!edgeBatches.has(key) || edgeBatches.get(key) === index); edgeBatches.set(key, index);
    }
  }
}
function prepareOperationGroup(source: NarrativePlan | null, patches: readonly FuturePlanPatch[],
  authority: PlanPatchAuthority, options: PlanPatchOptions, allowEmpty: boolean): PreparedReadSupportedPlanOperations {
  validateOperationGroup(patches, options);
  return preparePlanOperations(source, patches, authority, options, true, allowEmpty);
}
function preparePlanOperations(source: NarrativePlan | null, patches: readonly FuturePlanPatch[],
  authority: PlanPatchAuthority, options: PlanPatchOptions, grouped: boolean, allowEmpty: boolean, fragments: true): void;
function preparePlanOperations(source: NarrativePlan | null, patches: readonly FuturePlanPatch[],
  authority: PlanPatchAuthority, options: PlanPatchOptions, grouped: boolean, allowEmpty?: boolean, fragments?: false): PreparedReadSupportedPlanOperations;
function preparePlanOperations(source: NarrativePlan | null, patches: readonly FuturePlanPatch[],
  authority: PlanPatchAuthority, options: PlanPatchOptions, grouped: boolean, allowEmpty = false, fragments = false): PreparedReadSupportedPlanOperations | void {
  check(Number.isSafeInteger(options.chapter) && options.chapter >= 1 && (!source || source.projectId === options.projectId));
  check(source !== null || options.chapter === 1 && options.protection.length === 0);
  const minimumPlannedChapters = options.minimumPlannedChapters ?? options.chapter;
  check(Number.isSafeInteger(minimumPlannedChapters) && minimumPlannedChapters >= (allowEmpty ? 0 : 1));
  check(options.allowBookChanges !== true || options.chapter === 1 && options.protection.length === 0);
  for (const batch of patches) validatePlanPatchOperationBounds(batch, options.limits);
  const patch: FuturePlanPatch = grouped ? { upsertNodes: patches.flatMap(batch => batch.upsertNodes),
    removeNodes: patches.flatMap(batch => batch.removeNodes), addLinks: patches.flatMap(batch => batch.addLinks),
    removeLinks: patches.flatMap(batch => batch.removeLinks) } : patches[0]!;
  const previous: NarrativePlan = source ?? { id: 'unpersisted-plan', projectId: options.projectId, revision: 1,
    createdAgainstCanonRevision: 0, nodes: [], links: [] };
  const before = new Map(previous.nodes.map(node => [node.id, node])), oldLinks = new Map(previous.links.map(link => [linkKey(link), link]));
  const read = new Set<string>(), readLinks = new Set<string>();
  for (const node of authority.nodes) { check(before.has(node.id) && same(before.get(node.id), node), 'FUTURE_PLAN_NOT_READ'); read.add(node.id); }
  for (const link of authority.links) { check(oldLinks.has(linkKey(link)) && same(oldLinks.get(linkKey(link)), link), 'FUTURE_PLAN_NOT_READ'); readLinks.add(hashNarrativeValue(link)); }
  const selected = new Set<string>(), names = new Map<string, string>();
  for (const item of patch.upsertNodes) {
    exact(item, ['node', 'expectedHash']); check(item.node && typeof item.node === 'object'); text(item.node.id, 256);
    if (fragments) {
      validatePlanNodeShape(item.node);
      check(item.node.kind !== 'chapter' || item.node.targetCharacters <= 20000, 'FUTURE_PLAN_CHAPTER_GAP');
    }
    check(!selected.has(item.node.id)); selected.add(item.node.id);
    if (item.expectedHash === null) {
      text(item.node.id, 128); check(!before.has(item.node.id)); names.set(item.node.id, `${options.nodeNamespace}${item.node.id}`);
      check(!before.has(names.get(item.node.id)!));
    } else check(before.has(item.node.id) && read.has(item.node.id) && hashNarrativeValue(before.get(item.node.id)) === item.expectedHash, 'FUTURE_PLAN_NOT_READ');
  }
  const next = new Map(previous.nodes.map(node => [node.id, structuredClone(node)]));
  const reference = (id: string): string => names.get(id) ?? id;
  for (const item of patch.removeNodes) {
    exact(item, ['id', 'expectedHash']); text(item.id, 256);
    check(!selected.has(item.id)); selected.add(item.id);
    check(before.has(item.id) && read.has(item.id) && hashNarrativeValue(before.get(item.id)) === item.expectedHash, 'FUTURE_PLAN_NOT_READ');
    next.delete(item.id);
  }
  for (const item of patch.upsertNodes) {
    const node = structuredClone(item.node), old = before.get(node.id);
    check((node.kind !== 'book' || source === null || options.allowBookChanges === true) && (!old || old.kind === node.kind));
    if (node.parentId !== null) check(names.has(node.parentId) || read.has(node.parentId), 'FUTURE_PLAN_NOT_READ');
    node.id = reference(node.id); node.parentId = node.parentId === null ? null : reference(node.parentId);
    if (fragments && node.kind !== 'book') {
      // An original parent may be temporarily removed by an unfinished group;
      // a new parent must already have a known, valid level at this point.
      const parent = next.get(node.parentId!) ?? before.get(node.parentId!);
      check(parent?.kind === ({ volume: 'book', chapter: 'volume', scene: 'chapter' } as const)[node.kind], 'INVALID_NARRATIVE_PLAN');
    }
    next.set(node.id, node);
  }
  const links = new Map(previous.links.map(link => [linkKey(link), structuredClone(link)])), removedLinks = new Set<string>();
  for (const item of patch.removeLinks) {
    exact(item, ['link', 'expectedHash']); exact(item.link, ['from', 'to', 'relation']);
    if (fragments) validatePlanLinkShape(item.link);
    const key = linkKey(item.link);
    check(!removedLinks.has(key)); removedLinks.add(key);
    check(oldLinks.has(key) && same(oldLinks.get(key), item.link) && hashNarrativeValue(item.link) === item.expectedHash && readLinks.has(item.expectedHash), 'FUTURE_PLAN_NOT_READ');
    check(read.has(item.link.from) && read.has(item.link.to), 'FUTURE_PLAN_NOT_READ'); links.delete(key);
  }
  const added = new Set<string>();
  for (const item of patch.addLinks) {
    exact(item, ['from', 'to', 'relation']);
    if (fragments) validatePlanLinkShape(item);
    check((names.has(item.from) || read.has(item.from)) && (names.has(item.to) || read.has(item.to)), 'FUTURE_PLAN_NOT_READ');
    const link = { ...item, from: reference(item.from), to: reference(item.to) }, key = linkKey(link);
    if (fragments) check(link.from !== link.to && [link.from, link.to].every(id => (next.get(id) ?? before.get(id))?.kind === 'scene'), 'INVALID_NARRATIVE_PLAN');
    check(!links.has(key) && !added.has(key)); added.add(key); links.set(key, link);
  }
  const result = { ...previous, nodes: [...next.values()], links: [...links.values()] };
  if (!fragments) validateNarrativePlan(result, options.projectId);
  const currentChapter = options.chapter, protectedIds = new Set(options.protection.map(item => item.nodeId));
  const nodeChapter = (map: Map<string, PlanNode>, node: PlanNode | undefined) => {
    const chapter = planNodeChapter(map, node);
    // Temporarily removing an original parent must not hide a scene's cutoff
    // or per-response chapter cost while its reassignment is still unfinished.
    return fragments && chapter === null && node?.kind === 'scene' ? planNodeChapter(before, node) : chapter;
  };
  const inbound = (plan: NarrativePlan, id: string) => plan.links.filter(link => link.to === id).sort((a, b) => linkKey(a).localeCompare(linkKey(b)));
  const affected = new Set<number>();
  const addAffected = (map: Map<string, PlanNode>, node: PlanNode | undefined) => {
    const chapter = nodeChapter(map, node); if (chapter !== null) affected.add(chapter);
    if (node?.kind === 'volume') for (const child of map.values()) if (child.kind === 'chapter' && child.parentId === node.id) affected.add(child.chapter);
    if (grouped && node?.kind === 'book') for (const child of map.values()) if (child.kind === 'chapter') affected.add(child.chapter);
  };
  for (const node of previous.nodes) {
    const after = next.get(node.id), changed = !after || !same(node, after) || !same(inbound(previous, node.id), inbound(result, node.id));
    if (!changed) continue;
    const chapter = nodeChapter(before, node);
    const earlierVolume = node.kind === 'volume' && previous.nodes.some(child => child.kind === 'chapter' && child.parentId === node.id && child.chapter < currentChapter);
    check((node.kind !== 'book' || options.allowBookChanges === true) && !earlierVolume
      && (chapter === null || chapter >= currentChapter) && !protectedIds.has(node.id), 'FUTURE_PLAN_PROTECTED');
    addAffected(before, node); addAffected(next, after);
  }
  for (const node of result.nodes) {
    const chapter = nodeChapter(next, node), old = before.get(node.id);
    if (!old || !same(old, node)) { check(chapter === null || chapter >= currentChapter, 'FUTURE_PLAN_PROTECTED'); addAffected(next, node); }
  }
  // A relation changes the scheduling dependencies of both endpoints, even
  // when their node bodies stay identical.
  for (const link of [...previous.links.filter(item => !links.has(linkKey(item)) || !same(links.get(linkKey(item)), item)),
    ...result.links.filter(item => !oldLinks.has(linkKey(item)) || !same(oldLinks.get(linkKey(item)), item))]) {
    for (const id of [link.from, link.to]) { addAffected(before, before.get(id)); addAffected(next, next.get(id)); }
  }
  if (!fragments) {
    const chapters = result.nodes.filter(node => node.kind === 'chapter').sort((a, b) => a.chapter - b.chapter);
    check(chapters.length >= minimumPlannedChapters && chapters.every((node, i) => node.chapter === i + 1 && node.targetCharacters <= 20000
      && result.nodes.some(scene => scene.kind === 'scene' && scene.parentId === node.id)), 'FUTURE_PLAN_CHAPTER_GAP');
  }
  if (!grouped) check(affected.size <= options.limits.maxAffectedChapters, 'FUTURE_PLAN_RESPONSE_BUDGET');
  else for (const batch of patches) {
    // Direct chapter/scene edits still fit one ordinary response. A volume's
    // unchanged descendants are handled by the separate full affected-set gate.
    const direct = new Set<number>();
    const add = (map: Map<string, PlanNode>, node: PlanNode | undefined) => {
      const chapter = nodeChapter(map, node); if (chapter !== null) direct.add(chapter);
    };
    const endpoints = (from: string, to: string) => { for (const id of [from, to]) {
      add(before, before.get(id)); add(next, next.get(reference(id)));
    } };
    for (const item of batch.upsertNodes) { add(before, before.get(item.node.id)); add(next, next.get(reference(item.node.id))); }
    for (const item of batch.removeNodes) add(before, before.get(item.id));
    for (const item of batch.removeLinks) endpoints(item.link.from, item.link.to);
    for (const item of batch.addLinks) endpoints(item.from, item.to);
    check(direct.size <= options.limits.maxAffectedChapters, 'FUTURE_PLAN_RESPONSE_BUDGET');
  }
  // Unchanged requirements may be inherited; added memory, assertion or identity targets require actual reads.
  const editedScenes = result.nodes.filter((node): node is ScenePlan => node.kind === 'scene' && (!before.has(node.id) || !same(before.get(node.id), node)));
  validatePlanActorBindings(source, result, authority.networkRecords, editedScenes.map(node => node.id));
  for (const node of editedScenes) {
    const old = before.get(node.id) as ScenePlan | undefined;
    check(node.requiredMemoryIds.every(id => old?.requiredMemoryIds.includes(id) || authority.entries.some(entry => entry.id === id)), 'CANON_MEMORY_NOT_PROVIDED');
    check((node.requiredAssertions ?? []).every(target => old?.requiredAssertions?.some(prior => same(prior, target)) || authority.assertions.some(item =>
      item.status === 'asserted' && item.assertionId === target.assertionId && item.interpretationVersion === target.interpretationVersion && item.interpretationHash === target.interpretationHash)), 'CANON_MEMORY_NOT_PROVIDED');
  }
  if (fragments) return;
  return { plan: { nodes: result.nodes, links: result.links }, renamedNodes: names,
    changed: !same(previous.nodes, result.nodes) || !same(previous.links, result.links), affectedChapters: [...affected].sort((a, b) => a - b) };
}
