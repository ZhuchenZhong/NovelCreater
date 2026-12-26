import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { DomainError } from '../core/domain.js';
import type { AcceptedChapter, CanonSnapshot, Project } from '../core/types.js';
import { spanInWindows, type CanonReadManifest } from '../canon/types.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { validatePlanActorBindings } from '../narrative/actor-identity.js';
import type { PlanNode } from '../narrative/types.js';
import type { FuturePlanAmendmentRequest, FuturePlanAmendmentSubmission } from '../narrative/future-planning-types.js';
import type { CanonRetrievalContext } from './canon-seed.js';
import type { CreativeRunContext } from './creative-context.js';
import type { WritingRepairContext, BookWritingContext } from '../book-closure/completion-types.js';
import { planExpansionSchema, planningCoverageDecisionSchema, validPlanningContext } from './literary-planning.js';

export interface FuturePlanningContext {
  networkRevision?: import('./network-revision-context.js').NetworkRevisionAuthorContext;
  project: Project; canon: CanonSnapshot; chapter: number; previousChapters: AcceptedChapter[];
  retrieval?: CanonRetrievalContext; creative?: CreativeRunContext;
  bookRepair?: WritingRepairContext;
  bookWriting?: BookWritingContext;
  planning: { mode: 'future-amend-v1'; planRevision: number; request: FuturePlanAmendmentRequest };
}
export const isFuturePlanningContext = (value: unknown): value is FuturePlanningContext =>
  !!value && typeof value === 'object' && 'planning' in value &&
  (value as FuturePlanningContext).planning?.mode === 'future-amend-v1';
const strict = { additionalProperties: false };
const id = () => Type.String({ minLength: 1, maxLength: 256, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' });
const hash = () => Type.String({ pattern: '^[a-f0-9]{64}$' });
const text = () => Type.String({ minLength: 1, maxLength: 1600, pattern: '\\S' });
const observation = planningCoverageDecisionSchema.properties.observations.items;
// Stored IDs include the host namespace; the append schema's local 160-character
// limit must not prevent editing a valid longer existing ID.
const amendmentNodeSchema = Type.Union(planExpansionSchema.properties.nodes.items.anyOf.map(node => Type.Object({
  ...node.properties, id: id(), parentId: id(),
  ...('anyOf' in node.properties.kind ? { kind: Type.Literal('volume') } : {}),
}, strict)));
export const futurePlanAmendmentSchema = Type.Object({
  status: Type.Union([Type.Literal('applied'), Type.Literal('unavailable')]), rationale: text(),
  patch: Type.Object({
    upsertNodes: Type.Array(Type.Object({ node: amendmentNodeSchema, expectedHash: Type.Union([hash(), Type.Null()]) }, strict), { maxItems: 96 }),
    removeNodes: Type.Array(Type.Object({ id: id(), expectedHash: hash() }, strict), { maxItems: 96 }),
    addLinks: Type.Array(planExpansionSchema.properties.links.items, { maxItems: 128 }),
    removeLinks: Type.Array(Type.Object({ link: planExpansionSchema.properties.links.items, expectedHash: hash() }, strict), { maxItems: 128 }),
  }, strict),
  coverage: planningCoverageDecisionSchema,
  observationRetractions: Type.Array(Type.Object({ kind: observation.properties.kind, key: id(), expectedHash: hash(), reason: text(), evidence: observation.properties.evidence }, strict), { maxItems: 64 }),
}, strict);

/** Validate the bound host envelope before starting an upstream request. */
export function validFuturePlanningContext(context: FuturePlanningContext): boolean {
  try {
    const { request, planRevision } = context.planning, { coverage, limits } = request;
    return context.planning.mode === 'future-amend-v1' && request.version === 1 && Number.isSafeInteger(planRevision) && planRevision > 0
      && /^[a-f0-9]{64}$/u.test(request.sourcePlanHash) && /^[a-f0-9]{64}$/u.test(request.protection.hash)
      && Number.isSafeInteger(request.protection.nodeCount) && request.protection.nodeCount >= 0
      && typeof request.originReceiptId === 'string' && !!request.originReceiptId.trim()
      && typeof request.nodeNamespace === 'string' && !!request.nodeNamespace.trim()
      && Number.isSafeInteger(request.attempt) && request.attempt >= 1 && request.attempt <= limits.maxAttempts
      && limits.maxAttempts === 2 && limits.maxChangedNodes === 96 && limits.maxChangedLinks === 128 && limits.maxAffectedChapters === 24
      && limits.maxResponseCodePoints === 50000 && limits.maxResponseBytes === 200000
      && Value.Check(Type.Array(observation, { maxItems: 64 }), request.inheritedObservations)
      && Value.Check(Type.Array(Type.String({ minLength: 1, maxLength: 320 }), { maxItems: 64, uniqueItems: true }), request.challengedObservationKeys)
      && context.retrieval?.recipeVersion === 'canon-read-v7' && context.retrieval.planRevision === planRevision
      && validPlanningContext({ ...context, planning: { mode: 'adaptive-append-v1', coverage, planRevision,
        requiredChapters: [coverage.append.fromChapter], existingOutline: { nodes: [], links: [] }, omittedMemoryCount: 0,
        scope: 'long-form-open-ended', nodeNamespace: request.nodeNamespace } });
  } catch { return false; }
}
const fail = (code = 'INVALID_FUTURE_PLAN_AMENDMENT'): never => { throw new DomainError(code, 'Future changes require the exact bounded request and actually read plan records.'); };
export function validateFuturePlanningScope(context: FuturePlanningContext, manifest?: CanonReadManifest): void {
  if (!validFuturePlanningContext(context) || !manifest) return fail('CANON_SCOPE_CHANGED');
  const { scope } = manifest, basis = context.planning.request.coverage.basis;
  if (scope.recipeVersion !== 'canon-read-v7' || scope.operation !== 'plan' || scope.audience.kind !== 'author' || scope.sealed
    || scope.projectId !== context.project.id || scope.jobId !== basis.jobId || scope.chapter !== context.chapter
    || scope.canonRevision !== context.canon.revision || scope.planRevision !== context.planning.planRevision
    || scope.id !== context.retrieval!.scopeId || scope.basisHash !== context.retrieval!.basisHash
    || scope.policyHash !== context.project.policyHash || scope.candidateId !== null || scope.checkKind !== null
    || scope.planningAmendment?.originReceiptId !== context.planning.request.originReceiptId || scope.planningAmendment.attempt !== context.planning.request.attempt
    || scope.planningRequestHash !== hashNarrativeValue(context.planning.request)) return fail('CANON_SCOPE_CHANGED');
}

/** Model-side recoverable precheck; the host still validates full topology, protection and CAS. */
export function validateFuturePlanSubmission(context: FuturePlanningContext, value: FuturePlanAmendmentSubmission, manifest?: CanonReadManifest): void {
  validateFuturePlanningScope(context, manifest);
  // Dynamic reuse of the three node variants is a runtime schema check, not a
  // TypeScript type derivation for the host's discriminated submission union.
  if (!Value.Check(futurePlanAmendmentSchema, value as unknown)) return fail();
  const request = context.planning.request, { patch, coverage } = value, encoded = JSON.stringify(value);
  if ([...encoded].length > request.limits.maxResponseCodePoints || Buffer.byteLength(encoded) > request.limits.maxResponseBytes
    || patch.upsertNodes.length + patch.removeNodes.length > request.limits.maxChangedNodes
    || patch.addLinks.length + patch.removeLinks.length > request.limits.maxChangedLinks) return fail('PLANNING_RESPONSE_BUDGET');
  if (value.status === 'applied' ? coverage.action !== 'keep' || coverage.stopReason === 'needs-replan'
    : coverage.action !== 'needs-replan' || coverage.stopReason !== 'needs-replan' || !coverage.pending.length
      || patch.upsertNodes.length + patch.removeNodes.length + patch.addLinks.length + patch.removeLinks.length + value.observationRetractions.length > 0) return fail();
  if (coverage.stopReason === 'response-budget' && !coverage.pending.length) return fail();
  if (new Set(coverage.phases.map(item => item.phaseKey)).size !== coverage.phases.length
    || new Set(coverage.setups.map(item => item.setupKey)).size !== coverage.setups.length
    || new Set(coverage.pending.map(item => item.key)).size !== coverage.pending.length
    || coverage.setups.some(item => item.disposition === 'planned' ? !item.sceneIds.length : item.sceneIds.length > 0)) return fail('INVALID_PLANNING_COVERAGE');
  for (const key of request.coverage.requirements.phaseKeys) if (!coverage.phases.some(item => item.phaseKey === key)
    && !coverage.observations.some(item => item.kind === 'phase-exited' && item.key === key)
    && !coverage.pending.some(item => item.key === key)) return fail('INVALID_PLANNING_COVERAGE');
  for (const key of request.coverage.requirements.setupKeys) if (!coverage.setups.some(item => item.setupKey === key)
    && !coverage.observations.some(item => item.kind === 'setup-observed' && item.key === key)
    && !coverage.pending.some(item => item.key === key)) return fail('INVALID_PLANNING_COVERAGE');
  const ids = [...patch.upsertNodes.map(item => item.node.id), ...patch.removeNodes.map(item => item.id)];
  if (new Set(ids).size !== ids.length) return fail();
  const read = new Map((manifest!.planNodes ?? []).map(node => [node.id, node]));
  const removed = new Set(patch.removeNodes.map(item => item.id));
  const additions = new Map(patch.upsertNodes.filter(item => item.expectedHash === null).map(item => [item.node.id, item.node]));
  const after = new Map([...read, ...patch.upsertNodes.map(item => [item.node.id, item.node] as const)]);
  const requireOld = (nodeId: string, expectedHash: string): PlanNode => {
    const node = read.get(nodeId);
    if (!node || hashNarrativeValue(node) !== expectedHash) return fail('CANON_PLAN_NOT_PROVIDED');
    if (node.kind === 'book') return fail();
    return node;
  };
  const requireNode = (nodeId: string): PlanNode => {
    const node = after.get(nodeId);
    if (!node || removed.has(nodeId) || !read.has(nodeId) && !additions.has(nodeId)) return fail('CANON_PLAN_NOT_PROVIDED');
    return node;
  };
  for (const item of patch.removeNodes) requireOld(item.id, item.expectedHash);
  for (const { node, expectedHash } of patch.upsertNodes) {
    if (node.kind === 'book' || node.parentId === null) return fail();
    if (expectedHash === null && [...node.id].length > 128) return fail();
    if (expectedHash === null ? read.has(node.id) : requireOld(node.id, expectedHash).kind !== node.kind) return fail();
    requireNode(node.parentId);
    if (node.kind === 'chapter' && node.chapter < context.chapter) return fail();
    if (node.kind === 'scene') {
      const parent = requireNode(node.parentId);
      if (parent.kind !== 'chapter' || parent.chapter < context.chapter) return fail();
      const old = read.get(node.id), prior = old?.kind === 'scene' ? old : undefined;
      if (node.requiredMemoryIds.some(id => !prior?.requiredMemoryIds.includes(id) && !manifest!.entries.some(entry => entry.id === id)) || (node.requiredAssertions ?? []).some(target =>
        !prior?.requiredAssertions?.some(item => hashNarrativeValue(item) === hashNarrativeValue(target))
        && !manifest!.assertions?.some(item => item.status === 'asserted' && item.assertionId === target.assertionId && item.interpretationVersion === target.interpretationVersion && item.interpretationHash === target.interpretationHash))) return fail('CANON_MEMORY_NOT_PROVIDED');
    }
  }
  for (const item of patch.removeLinks) if (hashNarrativeValue(item.link) !== item.expectedHash
    || !manifest!.planLinks?.some(link => hashNarrativeValue(link) === item.expectedHash)
    || !read.has(item.link.from) || !read.has(item.link.to)) return fail('CANON_PLAN_NOT_PROVIDED');
  for (const link of patch.addLinks) if (requireNode(link.from).kind !== 'scene' || requireNode(link.to).kind !== 'scene') return fail();
  const scenes = patch.upsertNodes.map(item => item.node).filter(node => node.kind === 'scene');
  validatePlanActorBindings({ id: 'read-plan', projectId: context.project.id, revision: context.planning.planRevision,
    createdAgainstCanonRevision: context.canon.revision, nodes: [...read.values()], links: [] }, { nodes: scenes }, manifest!.networkRecords ?? [], scenes.map(node => node.id));
  for (const item of [...coverage.phases, ...coverage.setups]) for (const id of item.sceneIds) if (requireNode(id).kind !== 'scene') return fail();
  const windows = [...manifest!.windows, ...context.previousChapters.map(item => ({ revisionId: item.candidateId, chapter: item.chapter,
    textHash: item.textHash, start: 0, end: [...item.text].length, text: item.text }))];
  const evidenceRead = (evidence: typeof coverage.observations[number]['evidence']) => evidence.every(span =>
    spanInWindows(span, windows.filter(window => window.chapter < context.chapter && window.textHash === span.textHash)));
  const key = (item: { kind: string; key: string }) => `${item.kind}:${item.key}`;
  if (new Set(value.observationRetractions.map(key)).size !== value.observationRetractions.length || new Set(coverage.observations.map(key)).size !== coverage.observations.length) return fail();
  for (const item of value.observationRetractions) {
    const prior = request.inheritedObservations.find(prior => key(prior) === key(item));
    if (!prior || hashNarrativeValue(prior) !== item.expectedHash || coverage.observations.some(observation => key(observation) === key(item)) || !evidenceRead(item.evidence)) return fail('INVALID_PLANNING_EVIDENCE');
  }
  for (const item of coverage.observations) if (!request.inheritedObservations.some(prior => hashNarrativeValue(prior) === hashNarrativeValue(item)) && !evidenceRead(item.evidence)) return fail('INVALID_PLANNING_EVIDENCE');
  for (const prior of request.inheritedObservations) if (!coverage.observations.some(item => key(item) === key(prior)) && !value.observationRetractions.some(item => key(item) === key(prior))
    && !(value.status === 'unavailable' && coverage.pending.some(item => item.key === prior.key))) return fail();
}

export const FUTURE_PLANNING_INSTRUCTIONS = 'planning.mode=future-amend-v1是独立的未来改纲任务，使用submit_plan提交status、rationale、patch、coverage、observationRetractions。先read_context，再用inspect_plan实际读受影响旧节点、祖先与依赖边，下一模型轮收到后才提交。part=nodes或links真分页；node-source按Unicode码点读取大节点JSON，每段最多4000，必须完整读完同一节点才能引用其hash；省略、端点ID和片段都不授予完整读取权限。旧目标expectedHash必须取实际结果；新节点expectedHash=null且使用局部ID，host分配永久命名空间。支持未写章增删改号、场景移动和仅属未来的卷，但不能改book、已接受章节或被正式上下文依赖的未来节点及受保护入边。每项删除和顺序调整必须显式列出，不能假设递归删除或自动重排；最终章号1..last连续、每章有场景、依赖无环无悬空。不要回传全书。上限24受影响章、96节点、128边，整份回复50k码点/200k字节。applied交实际局部patch与coverage.action=keep；若重读证据后确认仅需纠正原评估，可交空patch，但仍交完整覆盖与历史观察处理。coverage描述修改后的安排，绝非已发生事实；确实不能在允许范围内解决时unavailable、空patch和needs-replan coverage，并明确pending。优先实际解决，不因初次不清楚就放弃。已有角色绑定仅精确不变时继承，新建或改变entity绑定须先search_network；时间/记忆依据也须实际读取。inheritedObservations是历史评估；每条历史观察必须原值保留、用本次证据替换或显式撤销，不能静默遗忘；challengedObservationKeys以kind:key标识。原样保留仍成立的观察，改判断必须引用本次实际已读正式正文。撤销须给旧观察expectedHash、原因和当前正式正文精确证据，不能因改了计划就删除已发生历史。所有正文证据使用revisionId、textHash及Unicode start/end/quote。保护范围由host最终核验，模型不能自授豁免；写作批次结束不代表全书完成。';
