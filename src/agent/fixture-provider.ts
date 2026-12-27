import { isStructureRevision } from './structure-source-tools.js';
import type { Candidate, CheckKind, CheckReport } from '../core/types.js';
import type { LiteraryContext, LiteraryProvider, ReviewResult } from './chapter-worker.js';
import type { PlanningContext, PlanExpansion, RevisionPlanningContext, ChapterReplan } from './literary-planning.js';
import type { CreationContext, CreationSubmission } from '../creation/types.js';
import { fixtureCreationSubmission } from './fixture-creation.js';
import type { FuturePlanningContext } from './future-planning.js';
import type { FuturePlanAmendmentSubmission } from '../narrative/future-planning-types.js';

/** Scripted fixture ONLY: demonstrates persistence/revision, not model or literary quality. */
export class FixtureProvider implements LiteraryProvider {
  private interrupted = false;
  constructor(private readonly unavailableOnce = false) {}

  async design(context: CreationContext, signal: AbortSignal): Promise<CreationSubmission> {
    signal.throwIfAborted();
    return fixtureCreationSubmission(context);
  }

  async futureReplan(context: FuturePlanningContext, signal: AbortSignal): Promise<FuturePlanAmendmentSubmission> {
    signal.throwIfAborted();
    // This basic fixture has no host read capability. Positive amendment fixtures
    // supply their own scripted reader; guessing IDs here would bypass that proof.
    const request = context.planning.request, keys = [...new Set([
      ...request.coverage.requirements.phaseKeys,
    ])];
    return { status: 'unavailable', rationale: '基础离线夹具没有读取旧计划与判断修改的能力；需使用带实际读取的改纲夹具验证成功流程。',
      patch: { upsertNodes: [], removeNodes: [], addLinks: [], removeLinks: [] }, observationRetractions: [],
      coverage: { action: 'needs-replan', stopReason: 'needs-replan', rationale: '保持待改纲状态，不把未执行的修改当作成功。',
        phases: [], setups: request.coverage.requirements.setupKeys.map(setupKey => ({ setupKey, disposition: 'pending', sceneIds: [], reason: '须实际读取再调整未来安排。' })), observations: structuredClone(request.inheritedObservations),
        pending: (keys.length ? keys : ['fixture-amendment']).map(key => ({ key, reason: '需实际读取并调整旧计划。', reviewWhen: '由支持旧计划读取的模型完成有界改纲后。' })),
        review: { afterAcceptedCodePoints: 4000, minRemainingPlannedCodePoints: 5000, conditions: ['改纲通过后复核。'] } } };
  }

  async plan(context: PlanningContext, signal: AbortSignal): Promise<PlanExpansion> {
    signal.throwIfAborted();
    const nodes: PlanExpansion['nodes'] = [];
    let book = context.planning.existingOutline.nodes.find(node => node.kind === 'book');
    if (!book) { book = { id: 'fixture-book', parentId: null, order: 0, kind: 'book', title: '夹具全书', intent: '验证规划和正文绑定，不代表小说质量。' }; nodes.push(book); }
    let volume = context.planning.existingOutline.nodes.find(node => node.kind === 'volume');
    if (!volume) { volume = { id: 'fixture-volume', parentId: book.id, order: 0, kind: 'volume', title: '夹具卷', intent: '账本位置连续性。' }; nodes.push(volume); }
    const request = context.planning.coverage;
    const desiredCodePoints = request ? Math.min(20000, Math.max(5000, request.previous?.decision.review.minRemainingPlannedCodePoints ?? 5000) * 2) : 0;
    const gap = request ? Math.max(1, desiredCodePoints - request.progress.remainingPlannedCodePoints) : 0;
    const count = request ? Math.min(request.append.maxAddedChapters, Math.max(1, Math.ceil(gap / 2500)), Math.floor((request.limits.maxNodes - nodes.length) / 2)) : 0;
    if (request && count < 1) throw new Error('The offline fixture cannot fit a complete chapter in this planning request.');
    const chapters = request ? Array.from({ length: count }, (_, index) => request.append.fromChapter + index) : context.planning.requiredChapters;
    for (const chapter of chapters) {
      nodes.push({ id: `fixture-chapter-${chapter}`, parentId: volume.id, order: chapter, kind: 'chapter', chapter, targetCharacters: 2500, title: `第${chapter}章`, intent: '林青在码头想起账本。' },
        { id: `fixture-scene-${chapter}`, parentId: `fixture-chapter-${chapter}`, order: 0, kind: 'scene', title: '取回账本', intent: '根据物品位置作出行动。', storyTime: chapter,
          actors: [{ id: '林青', desire: '查阅账本', ...(['canon-read-v5', 'canon-read-v6'].includes(context.retrieval?.recipeVersion ?? '') ? { identity: { kind: 'unbound' as const, reason: 'new' as const } } : {}) }], viewpoint: '林青', intendedChange: '回书房取账本', requiredMemoryIds: [] });
    }
    if (!request) return { nodes, links: [] };
    const sceneIds = chapters.map(chapter => `fixture-scene-${chapter}`), partial = count * 2500 < gap;
    return { nodes, links: [], coverage: { action: 'extend', stopReason: partial ? 'response-budget' : 'coverage-ready',
      rationale: '离线夹具按剩余预计Unicode篇幅选择完整新章，不代表真实模型规划质量。',
      phases: request.requirements.phaseKeys.map(phaseKey => ({ phaseKey, coverage: partial ? 'partial' : 'covered', sceneIds, reason: '本批静态场景承担机制演示中的阶段安排，不表示正文已发生。' })),
      setups: request.requirements.setupKeys.map(setupKey => ({ setupKey, disposition: 'planned', sceneIds: sceneIds.slice(0, 1), reason: '安排在首个新增场景中；未声明正文兑现。' })),
      observations: request.previous?.usable ? structuredClone(request.previous.decision.observations) : [],
      pending: partial ? [{ key: request.requirements.phaseKeys[0] ?? 'fixture-window', reason: '本批完整章节尚未覆盖夹具预计篇幅。', reviewWhen: '下一次有界补纲时继续。' }] : [],
      review: { afterAcceptedCodePoints: 4000, minRemainingPlannedCodePoints: 5000, conditions: ['正文与阶段意图不符时复核。'] } } };
  }

  async draft(context: LiteraryContext, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    if (context.selection) {
      const { quote, mode } = context.selection;
      return mode === 'shorten' ? [...quote].slice(0, Math.max(1, Math.ceil([...quote].length / 2))).join('')
        : '风声渐远。' + quote + '船尾又传来一声轻响。';
    }
    if (isStructureRevision(context.revision)) return `第${context.chapter}章\n\n【离线结构演示】${context.revision.instruction}\n林青把账本留在书房，空着手走到码头。`;
    if (context.revision) return `${context.revision.original.text}\n【离线演示修订】${context.revision.instruction}`;
    return `第${context.chapter}章\n\n雨停了。林青把账本留在书房，空着手走到码头。\n【待修复】她随手翻开一直拿在手里的账本。`;
  }

  async replan(context: RevisionPlanningContext, signal: AbortSignal): Promise<ChapterReplan> {
    signal.throwIfAborted();
    const result = structuredClone(context.replanning.current);
    if (!context.revision) {
      if (context.recovery.reason !== 'scene-preparation-required' || context.recovery.missingTimeSceneIds.length)
        throw new Error('The basic offline fixture does not infer missing time frames.');
      for (const scene of result.scenes) {
        const editable = new Set(context.recovery.identitySlots.find(item => item.sceneId === scene.id)?.actorIds ?? []);
        for (const actor of scene.actors) if (editable.has(actor.id)) actor.identity = { kind: 'unbound', reason: 'unresolved' };
      }
      return result;
    }
    result.chapter.intent = `离线演示修订：${context.revision.instruction}`;
    const available = new Set(context.canon.entries.map(entry => entry.id));
    for (const scene of result.scenes) {
      scene.intent = `离线演示修订：${context.revision.instruction}`;
      scene.requiredMemoryIds = scene.requiredMemoryIds.filter(id => available.has(id));
      if (['canon-read-v5', 'canon-read-v6'].includes(context.retrieval?.recipeVersion ?? '')) for (const actor of scene.actors) actor.identity ??= { kind: 'unbound', reason: 'unresolved' };
    }
    return result;
  }

  async review(_context: LiteraryContext, candidate: Candidate, kind: CheckKind, signal: AbortSignal): Promise<ReviewResult> {
    signal.throwIfAborted();
    if (kind === 'state' && this.unavailableOnce && !this.interrupted) {
      this.interrupted = true;
      return { status: 'unavailable', issues: [], summary: 'Fixture deliberately interrupts one state review to demonstrate resume.' };
    }
    const codepoints = [...candidate.text];
    if (kind === 'continuity' && candidate.text.includes('【待修复】')) {
      const quote = '她随手翻开一直拿在手里的账本。';
      const start = [...candidate.text.slice(0, candidate.text.indexOf(quote))].length;
      return {
        status: 'fail', summary: 'Fixture object-location contradiction; not a real model review.',
        issues: [{ code: 'FIXTURE_OBJECT_LOCATION', severity: 'critical', message: '账本留在书房，人物在码头不能直接翻开。', evidence: [{ revisionId: candidate.id, start, end: start + [...quote].length, quote }] }],
      };
    }
    if (kind === 'state') {
      const quote = '林青把账本留在书房';
      if (!candidate.text.includes(quote)) return { status: 'pass', issues: [], summary: 'Fixture has no scripted extraction for this text; this is not a real model review.', proposedDelta: { version: 3, state: { upsert: [], remove: [] }, network: { operations: [] } } };
      const start = [...candidate.text.slice(0, candidate.text.indexOf(quote))].length;
      return {
        status: 'pass', issues: [], summary: 'Fixture source-linked fact extraction; not a real model review.',
        proposedDelta: { version: 3, state: { upsert: [{ id: 'fixture-ledger-location', layer: 'fact', subject: '账本', value: '留在书房', evidence: [{ revisionId: candidate.id, start, end: start + [...quote].length, quote: codepoints.slice(start, start + [...quote].length).join('') }] }], remove: [] }, network: { operations: [] } },
      };
    }
    return { status: 'pass', issues: [], summary: 'Fixture check passed; not a real model review.' };
  }

  async revise(_context: LiteraryContext, candidate: Candidate, _reports: CheckReport[], signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    return candidate.text.replace('【待修复】她随手翻开一直拿在手里的账本。', '她摸了摸空着的袖口，只得转身回书房取账本。');
  }
}
