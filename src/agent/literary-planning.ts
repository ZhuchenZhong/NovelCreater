import type { TemporalInterpretation, TemporalTarget } from '../temporal/types.js';
import { timeFrameSchema, temporalTargetSchema } from '../temporal/schema.js';
import { networkTargetSchema } from '../network/schema.js';
import type { NetworkRecord } from '../network/types.js';
import { validatePlanActorBindings } from '../narrative/actor-identity.js';
import { Type } from 'typebox';
import { Value } from 'typebox/value';
import { randomUUID } from 'node:crypto';
import { DomainError } from '../core/domain.js';
import type { CanonEntry, CanonSnapshot, Project, AcceptedChapter, RevisionRunInput } from '../core/types.js';
import { validateNarrativePlan, hashNarrativeValue } from '../narrative/planning.js';
import type { NarrativePlan, PlanNode, PlanLink } from '../narrative/types.js';
import type { AdaptivePlanningRequest, PlanningCoverageDecision } from '../narrative/planning-coverage-types.js';
import { SUBMISSION_LIMITS } from '../submissions/types.js';
import { spanInWindows, type CanonSourceWindow } from '../canon/types.js';
import { boundedCanonSeed, type CanonRetrievalContext } from './canon-seed.js';
import type { CreativeRunContext } from './creative-context.js';
import type { WritingRepairContext, BookWritingContext } from '../book-closure/completion-types.js';

export interface PlanExpansion { nodes: PlanNode[]; links: PlanLink[]; coverage?: PlanningCoverageDecision }
/** Old prose is editing material only; it is never a source in the working canon. */
export type RevisionEditingContext = RevisionRunInput;
export interface ChapterReplan {
  chapter: Pick<Extract<PlanNode, { kind: 'chapter' }>, 'id' | 'title' | 'intent' | 'targetCharacters'>;
  scenes: Pick<Extract<PlanNode, { kind: 'scene' }>, 'id' | 'title' | 'intent' | 'storyTime' | 'actors' | 'viewpoint' | 'intendedChange' | 'requiredMemoryIds' | 'timeFrame' | 'requiredAssertions'>[];
}
interface ChapterPlanningBase {
  structureSource?: import('../narrative/structure-writing-types.js').StructureSourceDescriptor;
  networkRevision?: import('./network-revision-context.js').NetworkRevisionAuthorContext;
  creative?: CreativeRunContext;
  bookRepair?: WritingRepairContext;
  bookWriting?: BookWritingContext;
  project: Project;
  chapter: number;
  canon: CanonSnapshot;
  previousChapters: AcceptedChapter[];
  retrieval?: CanonRetrievalContext;
  replanning: { mode: 'fixed-topology-v1'; current: ChapterReplan; omittedMemoryCount: number };
}
export type RevisionPlanningContext = ChapterPlanningBase & (
  { revision: RevisionEditingContext; recovery?: never } |
  { revision?: never; recovery: { reason: 'temporal-frame-required'; missingSceneIds: string[] } |
    { reason: 'scene-preparation-required'; missingTimeSceneIds: string[]; identitySceneIds: string[]; identitySlots: { sceneId: string; actorIds: string[] }[] } }
);
export const TEMPORAL_RECOVERY_INSTRUCTIONS = '如有recovery，本次是补全尚未起稿章节的资料，不是修改已写正文。temporal-frame-required只修改missingSceneIds中场景的storyTime、timeFrame、requiredMemoryIds、requiredAssertions。scene-preparation-required只有missingTimeSceneIds可改时间，identitySlots列出的场景/actorIds可补identity；两类场景可调整requiredMemoryIds、requiredAssertions，其他场景、已有有效绑定与全部演员槽位id/desire、viewpoint、标题和创作意图保持原样。先查作者history确认时间参照与声明版本，search_network确认已有身份。已有正确时间不能改写，不能因缺身份编造时间轴，时间场景的requiredMemoryIds须为空。不得伪造revision或旧稿，不能把旧数值当自然日；无法合理定位时报告无法完成，不编造已发生事实。';
export const PLAN_ACTOR_IDENTITY_INSTRUCTIONS = 'actor.id是场景计划槽位，viewpoint仍引用这个槽位，不能替换成network ID。canon-read-v5、canon-read-v6或canon-read-v7的新增/修改场景和当前章replan中每位actor须明确identity：{kind:"entity",target:{id,version,hash}}或{kind:"unbound",reason:"new"|"unresolved"}。已有身份只能绑定search_network实际返回的active entity，下一模型轮收到后再提交；名称、别名、端点编号和猜测不算读取。不按同名合并人物。未登场可new，身份未明可unresolved，未绑定没有人物认知权限；不能为通过校验机械选择未绑定决定。既有同一场景同一槽位的完全相同绑定可继承，由宿主核验真实祖先和当前有效性；角色后来改名无需为了刷新名字重新绑定。规划未来章节不能替各章起稿前提前确认未绑定决定。作者查到的别名/描述/身份依据不可作为人物在该场景已经知道的事情。';
export const ADAPTIVE_PLANNING_INSTRUCTIONS = 'planning.mode为adaptive-append-v1时，planning.coverage是宿主固定的覆盖请求。requiredChapters仅供定位，不要求固定八章或恰好覆盖整个允许范围。结合实际已接受篇幅、剩余规划篇幅、本书阶段出口、跨线铺垫与creative约定，自行选择从append.fromChapter开始的1至maxAddedChapters个连续完整新章；targetCharacters统一表示预计Unicode码点，不能与汉字数混算。extend交新增nodes/links和coverage；keep、needs-replan交空nodes/links，当前章无计划时不得keep。keep须实际核对现有计划，不得把previous评估中的ID当作已读取权限。existingOutline只是前两章与必要祖先；远章或未写尾部须用search_plan实际读取，再在下一模型轮引用。禁止编辑旧章、旧场景或其入边；需要调整旧计划时用needs-replan说明。coverage.phases和setups只表示创作安排，不证明正文已经发生；每项sceneIds必须指向本次新场景或实际提供的既有场景。observations声称阶段进入、退出或铺垫发生时，必须引用实际读取的已接受正文revisionId、textHash和Unicode码点start/end/quote；不能用计划、作者秘密、研究资料或猜测作证。requirements.phaseKeys与setupKeys中的每个key必须在对应阶段/铺垫映射、对应observation或pending.key中明确交代，不能省略。保留pending及复核条件。previous.usable时应原样保留仍成立的历史observations，不能因本次只延伸后续章就静默遗忘已退出阶段或已出现铺垫。每个旧kind+key须保留；更改statement或evidence后必须重新用本次已读原文支持，不能只沿用旧引文。若确需挑战旧观察，只可选择needs-replan并在pending.key明确列出被挑战key、原因与复核条件，暂停起稿。observations最多64项，整次响应仍受50k码点/200k字节预算限制。response-budget和needs-replan均须明确非空pending；响应容量不足时stopReason=response-budget并明确pending，不得因到达节点上限宣称覆盖完成；整次提交须在limits和运行预算内。review.afterAcceptedCodePoints为1至20000，minRemainingPlannedCodePoints为1000至20000；宿主可更早复核。不要为了凑章数制造冲突、悬念或提前收尾，安静场景、关系与认识变化可以承担本书目标；批次结束不是全书完结。';
export interface PlanningContext {
  networkRevision?: import('./network-revision-context.js').NetworkRevisionAuthorContext;
  creative?: CreativeRunContext;
  bookRepair?: WritingRepairContext;
  bookWriting?: BookWritingContext;
  project: Project;
  chapter: number;
  canon: CanonSnapshot;
  previousChapters: AcceptedChapter[];
  retrieval?: CanonRetrievalContext;
  planning: {
    mode: 'append-only-v1' | 'adaptive-append-v1';
    coverage?: AdaptivePlanningRequest;
    requiredChapters: number[];
    existingOutline: PlanExpansion;
    /** A partial memory view, never evidence that an omitted fact does not exist. */
    omittedMemoryCount: number;
    /** The recent outline omits older scenes; lookup returns intent, never facts. */
    omittedPlanNodeCount?: number;
    planRevision?: number | null;
    scope: 'long-form-open-ended';
    /** Host-reserved namespace for new IDs; the model submits local symbols. */
    nodeNamespace: string;
  };
}
const strict = { additionalProperties: false };
const text = () => Type.String({ minLength: 1, maxLength: 4000, pattern: '\\S' });
const id = (maxLength = 256) => Type.String({ minLength: 1, maxLength, pattern: '^[^\\s\\u0000-\\u001f\\u007f]+$' });
const actorSchema = Type.Object({ id: id(), desire: text(), identity: Type.Optional(Type.Union([
  Type.Object({ kind: Type.Literal('entity'), target: networkTargetSchema }, strict),
  Type.Object({ kind: Type.Literal('unbound'), reason: Type.Union([Type.Literal('new'), Type.Literal('unresolved')]) }, strict),
])) }, strict);
const base = { id: id(160), parentId: Type.Union([id(), Type.Null()]), order: Type.Integer({ minimum: 0 }), title: text(), intent: text() };
export const planExpansionSchema = Type.Object({
  nodes: Type.Array(Type.Union([
    Type.Object({ ...base, kind: Type.Union([Type.Literal('book'), Type.Literal('volume')]) }, strict),
    Type.Object({ ...base, kind: Type.Literal('chapter'), chapter: Type.Integer({ minimum: 1 }), targetCharacters: Type.Integer({ minimum: 1, maximum: 20000 }) }, strict),
    Type.Object({ ...base, kind: Type.Literal('scene'), storyTime: Type.Number(), actors: Type.Array(actorSchema, { maxItems: 24 }),
      viewpoint: Type.Union([id(), Type.Null()]), intendedChange: text(), requiredMemoryIds: Type.Array(id(), { maxItems: 64 }), timeFrame: Type.Optional(timeFrameSchema), requiredAssertions: Type.Optional(Type.Array(temporalTargetSchema, { maxItems: 64 })) }, strict),
  ]), { minItems: 1, maxItems: 96 }),
  links: Type.Array(Type.Object({ from: id(), to: id(), relation: Type.Union(['causes', 'enables', 'setup-payoff'].map(value => Type.Literal(value))) }, strict), { maxItems: 128 }),
}, strict);
const coverageText = () => Type.String({ minLength: 1, maxLength: 1600, pattern: '\\S' });
const sceneIds = () => Type.Array(id(), { maxItems: 64, uniqueItems: true });
const evidenceSchema = Type.Object({ revisionId: id(), textHash: Type.String({ pattern: '^[a-f0-9]{64}$' }),
  start: Type.Integer({ minimum: 0 }), end: Type.Integer({ minimum: 1 }), quote: Type.String({ minLength: 1, maxLength: 4000 }) }, strict);
export const planningCoverageDecisionSchema = Type.Object({
  action: Type.Union(['extend', 'keep', 'needs-replan'].map(value => Type.Literal(value))),
  stopReason: Type.Union(['coverage-ready', 'phase-boundary', 'response-budget', 'needs-replan'].map(value => Type.Literal(value))),
  rationale: coverageText(),
  phases: Type.Array(Type.Object({ phaseKey: id(), coverage: Type.Union([Type.Literal('partial'), Type.Literal('covered')]), sceneIds: Type.Array(id(), { minItems: 1, maxItems: 64, uniqueItems: true }), reason: coverageText() }, strict), { maxItems: 16 }),
  setups: Type.Array(Type.Object({ setupKey: id(), disposition: Type.Union([Type.Literal('pending'), Type.Literal('planned')]), sceneIds: sceneIds(), reason: coverageText() }, strict), { maxItems: 32 }),
  observations: Type.Array(Type.Object({ kind: Type.Union(['phase-entered', 'phase-exited', 'setup-observed'].map(value => Type.Literal(value))), key: id(), statement: coverageText(), evidence: Type.Array(evidenceSchema, { minItems: 1, maxItems: 4 }) }, strict), { maxItems: 64 }),
  pending: Type.Array(Type.Object({ key: id(), reason: coverageText(), reviewWhen: coverageText() }, strict), { maxItems: 32 }),
  review: Type.Object({ afterAcceptedCodePoints: Type.Integer({ minimum: 1, maximum: 20000 }), minRemainingPlannedCodePoints: Type.Integer({ minimum: 1000, maximum: 20000 }), conditions: Type.Array(coverageText(), { maxItems: 16 }) }, strict),
}, strict);
export const adaptivePlanExpansionSchema = Type.Object({
  nodes: Type.Array(planExpansionSchema.properties.nodes.items, { maxItems: 96 }),
  links: planExpansionSchema.properties.links,
  coverage: planningCoverageDecisionSchema,
}, strict);
export const planExpansionSchemaFor = (context: PlanningContext) => context.planning.mode === 'adaptive-append-v1' ? adaptivePlanExpansionSchema : planExpansionSchema;

/** Provider admission checks the host envelope before any model request. */
export function validPlanningContext(context: PlanningContext): boolean {
  try {
  const planning = context.planning;
  if (!planning || !Array.isArray(planning.requiredChapters)) return false;
  if (planning.mode === 'append-only-v1') return planning.coverage === undefined && planning.requiredChapters.length > 0;
  const request = planning.coverage;
  return planning.mode === 'adaptive-append-v1' && !!request && request.version === 1 &&
    request.basis.projectId === context.project.id && request.basis.chapter === context.chapter && request.basis.canonRevision === context.canon.revision &&
    request.basis.planRevision === (planning.planRevision ?? null) &&
    Number.isSafeInteger(request.append.fromChapter) && request.append.fromChapter >= context.chapter &&
    Number.isSafeInteger(request.append.maxAddedChapters) && request.append.maxAddedChapters >= 1 && request.append.maxAddedChapters <= 24 && request.append.targetUnit === 'unicode-codepoints' &&
    Number.isSafeInteger(request.limits.maxNodes) && request.limits.maxNodes >= 2 && request.limits.maxNodes <= 96 &&
    Number.isSafeInteger(request.limits.maxLinks) && request.limits.maxLinks >= 0 && request.limits.maxLinks <= 128 &&
    Number.isSafeInteger(request.limits.maxResponseCodePoints) && request.limits.maxResponseCodePoints > 0 && request.limits.maxResponseCodePoints <= SUBMISSION_LIMITS.codePoints &&
    Number.isSafeInteger(request.limits.maxResponseBytes) && request.limits.maxResponseBytes > 0 && request.limits.maxResponseBytes <= SUBMISSION_LIMITS.bytes &&
    Array.isArray(request.requirements.phaseKeys) && request.requirements.phaseKeys.length <= 16 &&
    Array.isArray(request.requirements.setupKeys) && request.requirements.setupKeys.length <= 32;
  } catch { return false; }
}
export const chapterReplanSchema = Type.Object({
  chapter: Type.Object({ id: id(), title: text(), intent: text(), targetCharacters: Type.Integer({ minimum: 1, maximum: 20000 }) }, strict),
  scenes: Type.Array(Type.Object({ id: id(), title: text(), intent: text(), storyTime: Type.Number(),
    actors: Type.Array(actorSchema, { maxItems: 24 }), viewpoint: Type.Union([id(), Type.Null()]),
    intendedChange: text(), requiredMemoryIds: Type.Array(id(), { maxItems: 64 }), timeFrame: Type.Optional(timeFrameSchema), requiredAssertions: Type.Optional(Type.Array(temporalTargetSchema, { maxItems: 64 })) }, strict), { minItems: 1, maxItems: 96 }),
}, strict);

function chapterPlanningBase(project: Project, canon: CanonSnapshot, previousChapters: AcceptedChapter[], chapter: number, plan: NarrativePlan, requireOldMemory = true): ChapterPlanningBase {
  const node = plan.nodes.find(item => item.kind === 'chapter' && item.chapter === chapter);
  if (!node || node.kind !== 'chapter') throw new DomainError('INVALID_CHAPTER_REPLAN', 'Current chapter plan is missing.');
  const scenes = plan.nodes.filter((item): item is Extract<PlanNode, { kind: 'scene' }> => item.kind === 'scene' && item.parentId === node.id);
  const required = new Set(scenes.flatMap(scene => scene.requiredMemoryIds));
  const seed = boundedCanonSeed(canon, {
    requiredIds: requireOldMemory ? [...required] : [], requiredErrorCode: 'REPLANNING_CONTEXT_OVER_BUDGET',
    query: JSON.stringify(scenes), recentRevisionIds: previousChapters.map(chapter => chapter.candidateId),
  });
  const current: ChapterReplan = { chapter: { id: node.id, title: node.title, intent: node.intent, targetCharacters: node.targetCharacters },
    scenes: scenes.map(({ id, title, intent, storyTime, actors, viewpoint, intendedChange, requiredMemoryIds, timeFrame, requiredAssertions }) => ({ id, title, intent, storyTime, actors, viewpoint, intendedChange, requiredMemoryIds, ...(timeFrame ? { timeFrame } : {}), ...(requiredAssertions ? { requiredAssertions } : {}) })) };
  return structuredClone({ project, chapter, canon: seed, previousChapters,
    replanning: { mode: 'fixed-topology-v1', current, omittedMemoryCount: canon.entries.length - seed.entries.length } });
}

export function revisionPlanningContext(project: Project, canon: CanonSnapshot, previousChapters: AcceptedChapter[], chapter: number, plan: NarrativePlan, revision: RevisionEditingContext): RevisionPlanningContext {
  return { ...chapterPlanningBase(project, canon, previousChapters, chapter, plan), revision: structuredClone(revision) };
}

export function temporalPlanningContext(project: Project, canon: CanonSnapshot, previousChapters: AcceptedChapter[], chapter: number, plan: NarrativePlan): RevisionPlanningContext {
  // Old active-memory dependencies are repair input, not prerequisites for reading history.
  const base = chapterPlanningBase(project, canon, previousChapters, chapter, plan, false);
  const missingSceneIds = base.replanning.current.scenes.filter(scene => !scene.timeFrame).map(scene => scene.id);
  if (!missingSceneIds.length) throw new DomainError('INVALID_CHAPTER_REPLAN', 'Temporal recovery requires a scene without a time frame.');
  return { ...base, recovery: { reason: 'temporal-frame-required', missingSceneIds } };
}

/** Lists are resolved by the host at the current prefix; absent time is not itself a need for a new time axis. */
export function chapterPreparationContext(project: Project, canon: CanonSnapshot, previousChapters: AcceptedChapter[], chapter: number, plan: NarrativePlan,
  preparation: { identitySceneIds: string[]; missingTimeSceneIds: string[]; identitySlots: { sceneId: string; actorIds: string[] }[] }): RevisionPlanningContext {
  const base = chapterPlanningBase(project, canon, previousChapters, chapter, plan, false);
  const context: RevisionPlanningContext = { ...base, recovery: { reason: 'scene-preparation-required',
    identitySceneIds: [...preparation.identitySceneIds], missingTimeSceneIds: [...preparation.missingTimeSceneIds], identitySlots: structuredClone(preparation.identitySlots) } };
  if (!validReplanningReason(context)) throw new DomainError('INVALID_CHAPTER_REPLAN', 'Preparation requires a missing identity or time in this chapter.');
  return context;
}

export function validReplanningReason(context: { revision?: unknown; recovery?: unknown; replanning: ChapterPlanningBase['replanning'] }): boolean {
  if (context.revision) return context.recovery === undefined;
  const recovery = context.recovery as Extract<RevisionPlanningContext, { recovery: unknown }>['recovery'] | undefined;
  const missing = context.replanning.current.scenes.filter(scene => !scene.timeFrame).map(scene => scene.id).sort();
  if (recovery?.reason === 'scene-preparation-required') {
    const ids = new Set(context.replanning.current.scenes.map(scene => scene.id));
    const valid = (values: unknown): values is string[] => Array.isArray(values) && new Set(values).size === values.length && values.every(id => typeof id === 'string' && ids.has(id));
    if (!valid(recovery.identitySceneIds) || !valid(recovery.missingTimeSceneIds) || recovery.identitySceneIds.length + recovery.missingTimeSceneIds.length === 0 ||
      !recovery.missingTimeSceneIds.every(id => missing.includes(id)) || !Array.isArray(recovery.identitySlots) || recovery.identitySlots.length !== recovery.identitySceneIds.length ||
      new Set(recovery.identitySlots.map(item => item?.sceneId)).size !== recovery.identitySceneIds.length) return false;
    return recovery.identitySlots.every(item => {
      const scene = context.replanning.current.scenes.find(scene => scene.id === item?.sceneId);
      return !!scene && recovery.identitySceneIds.includes(scene.id) && Array.isArray(item.actorIds) && item.actorIds.length > 0 &&
        new Set(item.actorIds).size === item.actorIds.length && item.actorIds.every(id => scene.actors.some(actor => actor.id === id));
    });
  }
  return !!recovery && recovery.reason === 'temporal-frame-required' && Array.isArray(recovery.missingSceneIds) && missing.length > 0
    && hashNarrativeValue([...recovery.missingSceneIds].sort()) === hashNarrativeValue(missing);
}

/** Only the current chapter's content changes. IDs, hierarchy, order and all DAG links are host-owned. */
export function mergeChapterReplan(context: RevisionPlanningContext, result: ChapterReplan, existing?: NarrativePlan, providedEntries: CanonEntry[] = [], providedAssertions: TemporalInterpretation[] = [], providedNetworkRecords: NetworkRecord[] = []): PlanExpansion {
  const fail = (): never => { throw new DomainError('INVALID_CHAPTER_REPLAN', 'Chapter replan changes the wrong scope or omits a scene.'); };
  if (!Value.Check(chapterReplanSchema, result) || result.chapter.id !== context.replanning.current.chapter.id) fail();
  const ids = new Set(context.replanning.current.scenes.map(scene => scene.id));
  if (result.scenes.length !== ids.size || new Set(result.scenes.map(scene => scene.id)).size !== ids.size || result.scenes.some(scene => !ids.has(scene.id))) fail();
  const memory = new Set([...context.canon.entries, ...providedEntries].map(entry => entry.id));
  if (result.scenes.some(scene => scene.requiredMemoryIds.some(id => !memory.has(id)))) fail();
  if (result.scenes.some(scene => (scene.requiredAssertions ?? []).some(target => !assertionProvided(target, providedAssertions)))) fail();
  if (context.recovery) {
    if (!validReplanningReason(context) || hashNarrativeValue(result.chapter) !== hashNarrativeValue(context.replanning.current.chapter)) fail();
    const old = new Map(context.replanning.current.scenes.map(scene => [scene.id, scene]));
    for (const scene of result.scenes) {
      const before = old.get(scene.id)!;
      const timeEditable = context.recovery.reason === 'temporal-frame-required' ? context.recovery.missingSceneIds.includes(scene.id) : context.recovery.missingTimeSceneIds.includes(scene.id);
      const identityEditable = context.recovery.reason === 'scene-preparation-required' && context.recovery.identitySceneIds.includes(scene.id);
      const actorIds = new Set(context.recovery.reason === 'scene-preparation-required' ? context.recovery.identitySlots.find(item => item.sceneId === scene.id)?.actorIds ?? [] : []);
      const fixed = (value: ChapterReplan['scenes'][number]) => {
        const copy = structuredClone(value) as Partial<ChapterReplan['scenes'][number]>;
        if (timeEditable) { delete copy.storyTime; delete copy.timeFrame; }
        if (timeEditable || identityEditable) { delete copy.requiredMemoryIds; delete copy.requiredAssertions; }
        if (identityEditable) copy.actors = copy.actors!.map(actor => {
          if (!actorIds.has(actor.id)) return actor;
          const { identity: _identity, ...fixed } = actor; return fixed;
        });
        return copy;
      };
      if (timeEditable && !scene.timeFrame || hashNarrativeValue(fixed(scene)) !== hashNarrativeValue(fixed(before))) fail();
    }
  }
  const sceneUpdates = new Map(result.scenes.map(scene => [scene.id, scene]));
  const used = new Set([context.replanning.current.chapter.id, ...ids]);
  const previewId = () => { let id: string; do { id = randomUUID(); } while (used.has(id)); used.add(id); return id; };
  const bookId = previewId(), volumeId = previewId();
  // A provider can validate only the local projection; the worker repeats this with the full plan.
  const nodes: PlanNode[] = existing?.nodes ?? [
    { id: bookId, kind: 'book', parentId: null, order: 0, title: 'preview', intent: 'preview' },
    { id: volumeId, kind: 'volume', parentId: bookId, order: 0, title: 'preview', intent: 'preview' },
    { ...context.replanning.current.chapter, kind: 'chapter', parentId: volumeId, order: 0, chapter: context.chapter },
    ...context.replanning.current.scenes.map((scene, order) => ({ ...scene, kind: 'scene' as const, parentId: context.replanning.current.chapter.id, order })),
  ];
  const merged = { nodes: nodes.map(node => node.id === result.chapter.id ? { ...node, ...result.chapter } : sceneUpdates.has(node.id) ? { ...node, ...sceneUpdates.get(node.id)! } : node), links: existing?.links ?? [] };
  if (['canon-read-v5', 'canon-read-v6'].includes(context.retrieval?.recipeVersion ?? '')) validatePlanActorBindings(existing ?? {
    id: 'host-replan-preview', projectId: context.project.id, revision: 1, createdAgainstCanonRevision: context.canon.revision, nodes, links: [],
  }, merged, providedNetworkRecords, [...ids]);
  validateNarrativePlan({ id: 'host-replan-preview', projectId: context.project.id, revision: 1, createdAgainstCanonRevision: context.canon.revision, ...merged }, context.project.id);
  return structuredClone(merged);
}

/** The host keeps the full immutable plan; the model receives a small append window. */
export function planningContext(project: Project, canon: CanonSnapshot, previousChapters: AcceptedChapter[], chapter: number, plan: NarrativePlan | null, request?: AdaptivePlanningRequest): PlanningContext {
  const planned = new Set(plan?.nodes.filter(node => node.kind === 'chapter').map(node => node.chapter) ?? []);
  const requiredChapters = request ? [request.append.fromChapter] : Array.from({ length: 8 }, (_, index) => chapter + index).filter(value => !planned.has(value));
  const chapterIds = new Set(plan?.nodes.filter(node => node.kind === 'chapter' && node.chapter >= chapter - 2 && node.chapter < chapter).map(node => node.id) ?? []);
  const volumeIds = new Set(plan?.nodes.filter(node => node.kind === 'chapter' && chapterIds.has(node.id)).map(node => node.parentId) ?? []);
  // Containers grant no authority over their omitted future scenes. Keep the
  // last container only when this prefix has no recent chapter path at all.
  if (!volumeIds.size) { const last = plan?.nodes.filter(node => node.kind === 'volume').sort((a, b) => a.order - b.order).at(-1); if (last) volumeIds.add(last.id); }
  const nodes = plan?.nodes.filter(node => node.kind === 'book' || volumeIds.has(node.id) || chapterIds.has(node.id) || (node.parentId !== null && chapterIds.has(node.parentId))) ?? [];
  const ids = new Set(nodes.map(node => node.id));
  const seed = boundedCanonSeed(canon, {
    query: JSON.stringify(nodes), recentRevisionIds: previousChapters.map(chapter => chapter.candidateId),
  });
  let nodeNamespace: string;
  do { nodeNamespace = `${randomUUID()}:`; } while (plan?.nodes.some(node => node.id.startsWith(nodeNamespace)));
  return structuredClone({ project, chapter, canon: seed, previousChapters,
    planning: { mode: request ? 'adaptive-append-v1' : 'append-only-v1', ...(request ? { coverage: request } : {}), requiredChapters, existingOutline: { nodes, links: plan?.links.filter(link => ids.has(link.from) && ids.has(link.to)) ?? [] },
      omittedMemoryCount: canon.entries.length - seed.entries.length, omittedPlanNodeCount: (plan?.nodes.length ?? 0) - nodes.length,
      planRevision: plan?.revision ?? null, scope: 'long-form-open-ended', nodeNamespace } });
}

/** Validate suggestions before storage. Existing nodes cannot be silently rewritten. */
export function mergePlanExpansion(context: PlanningContext, expansion: PlanExpansion, existing: NarrativePlan | null, providedEntries: CanonEntry[] = [], providedAssertions: TemporalInterpretation[] = [], providedPlanNodes: PlanNode[] = [], providedNetworkRecords: NetworkRecord[] = []): PlanExpansion {
  const fail = (): never => { throw new DomainError('INVALID_PLAN_EXPANSION', 'Plan expansion does not cover the requested window.'); };
  if (!Value.Check(planExpansionSchemaFor(context), expansion)) fail();
  if (existing && context.planning.planRevision !== undefined && existing.revision !== context.planning.planRevision) fail();
  const provided = new Map<string, PlanNode>();
  for (const node of [...context.planning.existingOutline.nodes, ...providedPlanNodes]) {
    const prior = provided.get(node.id), stored = existing?.nodes.find(item => item.id === node.id);
    if (prior && hashNarrativeValue(prior) !== hashNarrativeValue(node) || existing && (!stored || hashNarrativeValue(stored) !== hashNarrativeValue(node))) fail();
    provided.set(node.id, node);
  }
  const oldIds = new Set(existing?.nodes.map(node => node.id) ?? provided.keys());
  const visibleOldIds = new Set(provided.keys());
  if (expansion.nodes.some(node => visibleOldIds.has(node.id))) fail();
  const siblingOrders = new Set<string>();
  for (const node of expansion.nodes) {
    const key = JSON.stringify([node.parentId, node.order]);
    if (siblingOrders.has(key)) fail();
    siblingOrders.add(key);
  }
  const required = new Set(context.planning.requiredChapters);
  const chapters = expansion.nodes.filter(node => node.kind === 'chapter');
  if (context.planning.mode === 'adaptive-append-v1') {
    if (!validPlanningContext(context) || expansion.coverage?.action !== 'extend') fail();
    const request = context.planning.coverage!;
    const numbers = chapters.map(node => node.chapter).sort((a, b) => a - b);
    if (!numbers.length || numbers.length > request.append.maxAddedChapters || numbers.some((value, index) => value !== request.append.fromChapter + index)) fail();
    if (existing?.nodes.some(node => node.kind === 'chapter' && numbers.includes(node.chapter))) fail();
  } else if (chapters.length !== required.size || chapters.some(node => !required.has(node.chapter))) fail();
  const visibleMemory = new Set([...context.canon.entries, ...providedEntries].map(entry => entry.id));
  const visibleNodes = new Set([...provided.keys(), ...expansion.nodes.map(node => node.id)]);
  const newScenes = new Set(expansion.nodes.filter(node => node.kind === 'scene').map(node => node.id));
  if (['canon-read-v5', 'canon-read-v6'].includes(context.retrieval?.recipeVersion ?? '')) validatePlanActorBindings(null, expansion, providedNetworkRecords, [...newScenes]);
  const newChapters = new Set(chapters.map(node => node.id));
  for (const node of expansion.nodes) {
    if (node.parentId !== null && !visibleNodes.has(node.parentId)) fail();
    // Reading an old scene grants a dependency source, not permission to add
    // scenes to already planned chapters or edit their existing hierarchy.
    if (node.kind === 'scene' && !newChapters.has(node.parentId!)) fail();
    if (node.kind === 'scene' && (node.requiredMemoryIds.some(id => !visibleMemory.has(id)) || (node.requiredAssertions ?? []).some(target => !assertionProvided(target, providedAssertions)))) fail();
  }
  // Incoming edges are part of a scene's intent. Appending a chapter must never
  // rewrite an old scene or close a cycle through omitted historic predecessors.
  if (expansion.links.some(link => !(visibleNodes.has(link.from) || provided.has(link.from)) || !newScenes.has(link.to))) fail();
  const original = existing?.nodes ?? [...provided.values()];
  const renamed = new Map(expansion.nodes.map(node => [node.id, `${context.planning.nodeNamespace}${node.id}`]));
  if (renamed.size !== expansion.nodes.length || [...renamed.values()].some(id => oldIds.has(id))) fail();
  const nextOrders = new Map<string | null, number>();
  for (const node of original) nextOrders.set(node.parentId, Math.max(nextOrders.get(node.parentId) ?? 0, node.order + 1));
  const additions = structuredClone(expansion.nodes).sort((a, b) => a.kind === 'chapter' && b.kind === 'chapter' ? a.chapter - b.chapter : a.order - b.order);
  // Order is local to a sibling group in model output. Allocate actual positions at
  // the host so unseen historic sibling orders cannot collide with a rolling window.
  for (const node of additions) {
    node.id = renamed.get(node.id)!;
    node.parentId = node.parentId === null ? null : renamed.get(node.parentId) ?? node.parentId;
    const order = nextOrders.get(node.parentId) ?? 0;
    node.order = order; nextOrders.set(node.parentId, order + 1);
  }
  const merged = { nodes: [...original, ...additions],
    links: [...(existing?.links ?? context.planning.existingOutline.links), ...expansion.links.map(link => ({ ...link, from: renamed.get(link.from) ?? link.from, to: renamed.get(link.to) ?? link.to }))] };
  validateNarrativePlan({ id: 'host-plan-preview', projectId: context.project.id, revision: 1, createdAgainstCanonRevision: context.canon.revision, ...merged }, context.project.id);
  for (const node of chapters) if (!expansion.nodes.some(scene => scene.kind === 'scene' && scene.parentId === node.id)) fail();
  return structuredClone(merged);
}

/** Keeps model-local references out of persisted coverage and plan namespaces. */
export function mergeAdaptivePlanSubmission(context: PlanningContext, submission: PlanExpansion, existing: NarrativePlan | null,
  providedEntries: CanonEntry[] = [], providedAssertions: TemporalInterpretation[] = [], providedPlanNodes: PlanNode[] = [],
  providedNetworkRecords: NetworkRecord[] = [], providedWindows: CanonSourceWindow[] = []): { plan?: { nodes: PlanNode[]; links: PlanLink[] }; decision: PlanningCoverageDecision } {
  const fail = (code = 'INVALID_PLANNING_COVERAGE'): never => { throw new DomainError(code, 'Adaptive planning requires a bounded, read-supported coverage decision.'); };
  if (context.planning.mode !== 'adaptive-append-v1' || !validPlanningContext(context) || !Value.Check(adaptivePlanExpansionSchema, submission)) return fail();
  const request = context.planning.coverage!, decision = structuredClone(submission.coverage!);
  const serialized = JSON.stringify(submission);
  if ([...serialized].length > request.limits.maxResponseCodePoints || Buffer.byteLength(serialized) > request.limits.maxResponseBytes ||
    submission.nodes.length > request.limits.maxNodes || submission.links.length > request.limits.maxLinks) return fail('PLANNING_RESPONSE_BUDGET');
  if (existing && existing.revision !== request.basis.planRevision) return fail();
  if ((decision.action === 'needs-replan') !== (decision.stopReason === 'needs-replan') || ['response-budget', 'needs-replan'].includes(decision.stopReason) && !decision.pending.length) return fail();
  if (new Set(decision.phases.map(item => item.phaseKey)).size !== decision.phases.length || new Set(decision.setups.map(item => item.setupKey)).size !== decision.setups.length ||
    new Set(decision.observations.map(item => `${item.kind}:${item.key}`)).size !== decision.observations.length || new Set(decision.pending.map(item => item.key)).size !== decision.pending.length) return fail();
  if (decision.setups.some(item => item.disposition === 'planned' ? !item.sceneIds.length : item.sceneIds.length > 0)) return fail();
  if (request.previous?.usable) for (const prior of request.previous.decision.observations) {
    if (!decision.observations.some(item => item.kind === prior.kind && item.key === prior.key)
      && !(decision.action === 'needs-replan' && decision.pending.some(item => item.key === prior.key))) return fail();
  }
  for (const key of request.requirements.phaseKeys) if (!decision.phases.some(item => item.phaseKey === key) && !decision.observations.some(item => item.kind === 'phase-exited' && item.key === key) && !decision.pending.some(item => item.key === key)) return fail();
  for (const key of request.requirements.setupKeys) if (!decision.setups.some(item => item.setupKey === key) && !decision.observations.some(item => item.kind === 'setup-observed' && item.key === key) && !decision.pending.some(item => item.key === key)) return fail();
  const supplied = new Map<string, PlanNode>();
  for (const node of [...context.planning.existingOutline.nodes, ...providedPlanNodes]) {
    const duplicate = supplied.get(node.id), stored = existing?.nodes.find(item => item.id === node.id);
    if (duplicate && hashNarrativeValue(duplicate) !== hashNarrativeValue(node) || existing && (!stored || hashNarrativeValue(stored) !== hashNarrativeValue(node))) return fail();
    supplied.set(node.id, node);
  }
  const newScenes = new Set(submission.nodes.filter(node => node.kind === 'scene').map(node => node.id));
  const reference = (id: string): string => {
    if (newScenes.has(id)) return `${context.planning.nodeNamespace}${id}`;
    if (supplied.get(id)?.kind !== 'scene') return fail('CANON_PLAN_NOT_PROVIDED');
    return id;
  };
  const windows = [...providedWindows, ...context.previousChapters.map(chapter => ({ revisionId: chapter.candidateId, chapter: chapter.chapter,
    textHash: chapter.textHash, start: 0, end: [...chapter.text].length, text: chapter.text }))];
  for (const observation of decision.observations) {
    if (request.previous?.usable && request.previous.decision.observations.some(prior => hashNarrativeValue(prior) === hashNarrativeValue(observation))) continue;
    for (const evidence of observation.evidence) if (!spanInWindows(evidence, windows.filter(window => window.textHash === evidence.textHash && window.chapter < context.chapter))) return fail('INVALID_PLANNING_EVIDENCE');
  }
  for (const phase of decision.phases) phase.sceneIds = phase.sceneIds.map(reference);
  for (const setup of decision.setups) setup.sceneIds = setup.sceneIds.map(reference);
  if (decision.action !== 'extend') {
    if (submission.nodes.length || submission.links.length) return fail();
    if (decision.action === 'keep' && !(existing?.nodes ?? [...supplied.values()]).some(node => node.kind === 'chapter' && node.chapter === context.chapter)) return fail();
    return { decision };
  }
  const plan = mergePlanExpansion(context, submission, existing, providedEntries, providedAssertions, providedPlanNodes, providedNetworkRecords);
  return { plan: { nodes: plan.nodes, links: plan.links }, decision };
}

function assertionProvided(target: TemporalTarget, assertions: TemporalInterpretation[]): boolean {
  return assertions.some(item => item.status === 'asserted' && item.assertionId === target.assertionId && item.interpretationVersion === target.interpretationVersion && item.interpretationHash === target.interpretationHash);
}
