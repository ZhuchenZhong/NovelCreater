import { isStructureRevision } from './structure-source-tools.js';
import type { NovelStoreApi } from '../core/store-api.js';
import { setImmediate as yieldToEventLoop } from 'node:timers/promises';
import type { AcceptedChapter, Candidate, CanonSnapshot, CheckKind, CheckReport, Lease, NovelJob, Project, SourceSpan } from '../core/types.js';
import { DomainError, evaluateGate, hashText } from '../core/domain.js';
import { CANON_READ_LIMITS, spanInWindows, type CanonAudience, type CanonOperation } from '../canon/types.js';
import { boundedCanonSeed, retrievalContext, type CanonRetrievalContext } from './canon-seed.js';
import { validateNetworkReadAuthority } from '../canon/network-authority.js';
import { isStoryStateDelta } from '../network/domain.js';
import type { CreationContext, CreationSubmission, MaterialIntakeContext, MaterialIntakeSubmission } from '../creation/types.js';
import { creativeRunContext, type CreativeRunContext } from './creative-context.js';
import { mergePlanExpansion, mergeAdaptivePlanSubmission, planningContext, mergeChapterReplan, revisionPlanningContext, chapterPreparationContext,
  type PlanningContext, type PlanExpansion, type RevisionPlanningContext, type ChapterReplan, type RevisionEditingContext } from './literary-planning.js';
import { evaluatePlanningCoverage, makeAdaptivePlanningRequest } from '../narrative/planning-coverage-domain.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import type { FuturePlanningContext } from './future-planning.js';
import { networkRevisionAuthorContext } from './network-revision-context.js';
import type { FuturePlanAmendmentSubmission } from '../narrative/future-planning-types.js';
import { makeFuturePlanAmendmentRequest } from '../narrative/future-planning-domain.js';
import type { WritingRepairContext, BookWritingContext } from '../book-closure/completion-types.js';
import type { BookIntentContext, BookIntentSubmission } from '../book-closure/intent-types.js';

const isPagedRepair = (version: string | undefined) => version === 'book-completion-repair-v2' || version === 'book-completion-repair-v3'
  || version === 'material-application-repair-v1' || version === 'material-application-repair-v2';

/** Deliberately small context contract. The model never receives the database or lease. */
export interface LiteraryContext {
  selection?: import('../core/selection.js').SelectionEdit;
  structureSource?: import('../narrative/structure-writing-types.js').StructureSourceDescriptor;
  /** Supplied only to plan/replan/review, not draft/revise. */
  networkRevision?: import('./network-revision-context.js').NetworkRevisionAuthorContext;
  creative?: CreativeRunContext;
  /** Complete host-bound review repair requirements; historical evidence is not current canon. */
  bookRepair?: WritingRepairContext;
  bookWriting?: BookWritingContext;
  project: Project;
  canon: CanonSnapshot;
  chapter: number;
  previousChapters: AcceptedChapter[];
  /** Fixed host read scope. Query tools can supplement this deliberately partial seed. */
  retrieval?: CanonRetrievalContext;
  /** Bounded, source-checked package. This is author intent and selected memory, not canon writes. */
  narrative?: { contextId: string; planRevision: number; text: string; evidence: SourceSpan[] };
  /** Superseded prose and the requested edit; never eligible as current canon evidence. */
  revision?: RevisionEditingContext;
  /** Current source chapter only; later unreviewed source chapters are never context. */
  import?: { sourceId: string; sourceOrder: number; title: string; allowRewrite: boolean };
}
export interface ReviewResult {
  status: CheckReport['status'];
  issues: CheckReport['issues'];
  proposedDelta?: CheckReport['proposedDelta'];
  summary: string;
}
/** A provider may use Pi, another model SDK, or an explicitly labelled fixture. */
export interface LiteraryProvider {
  repairWork?(input: import('../book-closure/repair-work-types.js').BookRepairWorkInput, signal: AbortSignal): Promise<{
    requestId: string; submission: import('../book-closure/repair-work-types.js').BookRepairWorkSubmission;
  }>;
  intent?(context: BookIntentContext, signal: AbortSignal): Promise<BookIntentSubmission>;
  organize?(context: MaterialIntakeContext, signal: AbortSignal): Promise<MaterialIntakeSubmission>;
  design?(context: CreationContext, signal: AbortSignal): Promise<CreationSubmission>;
  plan?(context: PlanningContext, signal: AbortSignal): Promise<PlanExpansion>;
  replan?(context: RevisionPlanningContext, signal: AbortSignal): Promise<ChapterReplan>;
  futureReplan?(context: FuturePlanningContext, signal: AbortSignal): Promise<FuturePlanAmendmentSubmission>;
  draft(context: LiteraryContext, signal: AbortSignal): Promise<string>;
  review(context: LiteraryContext, candidate: Candidate, kind: CheckKind, signal: AbortSignal): Promise<ReviewResult>;
  revise(context: LiteraryContext, candidate: Candidate, reports: CheckReport[], signal: AbortSignal): Promise<string>;
}
/** Host-only factory: the lease is never placed in LiteraryContext or model tools. */
export type LiteraryProviderFactory = (lease: Lease) => LiteraryProvider;
export interface WorkerOptions {
  signal?: AbortSignal;
  leaseMs?: number;
  heartbeatMs?: number;
  providerTimeoutMs?: number;
  /** One-shot checkpoint for an ordinary append run after the next accepted chapter. */
  pauseAfterChapter?: boolean;
  pauseAfterDesign?: boolean;
}

class ProviderTimeoutError extends Error {
  constructor() { super('Provider operation timed out'); this.name = 'ProviderTimeoutError'; }
}
function budgetFailure(error: unknown): string | undefined {
  // Provider-specific final packets include catalogs/transcripts that the worker
  // cannot size. Persist only this known code, never a raw provider message.
  if (error instanceof Error && 'code' in error && (error.code === 'INPUT_LIMIT' || error.code === 'CONTEXT_LIMIT')) return 'model-input-over-budget';
  if (!(error instanceof DomainError)) return undefined;
  switch (error.code) {
    case 'STAGE_CONNECTION_UNAVAILABLE': return 'connection-unavailable';
    case 'LOCAL_ACCOUNT_CHANGED': return 'local-account-changed';
    case 'BOOK_COMPLETION_REQUEST_LIMIT':
    case 'MODEL_REQUEST_LIMIT': return 'model-request-limit';
    case 'BOOK_COMPLETION_TOKEN_LIMIT':
    case 'MODEL_TOKEN_LIMIT': return 'model-token-limit';
    case 'BOOK_COMPLETION_USAGE_UNKNOWN':
    case 'MODEL_USAGE_UNKNOWN': return 'model-usage-unknown';
    case 'PROJECT_CAPACITY_EXCEEDED': return 'project-capacity-exceeded';
    case 'CAPACITY_PROFILE_CHANGED':
    case 'CAPACITY_PROFILE_UNSUPPORTED': return 'project-capacity-profile';
    case 'RUNTIME_CONTEXT_OVER_BUDGET':
    case 'RUNTIME_REQUEST_OVER_BUDGET': return error.message;
    case 'BOOK_INTENT_INPUT_LIMIT': return 'model-input-over-budget';
    case 'BOOK_REPAIR_WORK_INPUT_LIMIT':
    case 'BOOK_REPAIR_WORK_OUTPUT_LIMIT':
    case 'BOOK_REPAIR_WORK_STORAGE_LIMIT': return 'model-input-over-budget';
    case 'BOOK_REPAIR_WORK_INCOMPLETE': return 'book-repair-work-incomplete';
    case 'BOOK_REPAIR_WORK_UNAVAILABLE': return 'book-repair-work-unavailable';
    case 'BOOK_REPAIR_WORK_RECOVERY_UNAVAILABLE': return 'book-repair-work-recovery-unavailable';
    case 'BOOK_REPAIR_WORK_ADOPTION_REQUIRED': return 'book-repair-work-adoption-required';
    case 'BOOK_REPAIR_WORK_REQUEST_UNSETTLED': return 'book-repair-work-request-unsettled';
    default: return undefined;
  }
}

const CREATIVE_BASIS_POINTER = '本次绑定设计为创作依据，见 creative.writing；作者操作另见 creative.author。';
const CONTEXT_UNITS = 60_000;
const REQUEST_UNITS = 120_000;
type RunContext = LiteraryContext | PlanningContext | RevisionPlanningContext | FuturePlanningContext;
function units(value: unknown): number { return [...JSON.stringify(value)].length; }

/** Keep mandatory scene/revision/book-repair material intact; optional prose and seed entries can be retrieved later. */
function boundedRunContext<T extends RunContext>(context: T, totalEntries: number, operation: CanonOperation,
  planRevision: number | null, candidate?: Candidate, kind?: CheckKind, reports?: CheckReport[]): T {
  let bounded = { ...context, previousChapters: [...context.previousChapters], canon: { ...context.canon, entries: [...context.canon.entries] } };
  const required = new Set('replanning' in context && 'revision' in context && context.revision
    ? context.replanning.current.scenes.flatMap(scene => scene.requiredMemoryIds) : []);
  const updateCounts = () => {
    const omittedMemoryCount = totalEntries - bounded.canon.entries.length;
    if ('planning' in bounded && bounded.planning.mode !== 'future-amend-v1') bounded = { ...bounded, planning: { ...bounded.planning, omittedMemoryCount } };
    if ('replanning' in bounded) bounded = { ...bounded, replanning: { ...bounded.replanning, omittedMemoryCount } };
  };
  const measured = () => {
    // This is a size-only upper bound, never an authorization receipt. Both supported
    // live recipes have equal length; UUID/hash widths and host limits are fixed.
    // Include the author descriptor even for scene writers to reserve its larger size.
    const retrieval: CanonRetrievalContext = { scopeId: '0'.repeat(36), basisHash: '0'.repeat(64), recipeVersion: 'canon-read-v5',
      planRevision, totalEntries, seedEntries: bounded.canon.entries.length, omittedEntries: totalEntries - bounded.canon.entries.length,
      network: { initialRecords: 0, audience: 'author', stateReviewFormat: 'v3' }, limits: { ...CANON_READ_LIMITS } };
    const input = { ...bounded, retrieval };
    return { context: units(input), request: units({ operation, context: input, candidate, kind, reports }) };
  };
  updateCounts();
  for (;;) {
    const size = measured();
    if (size.context <= CONTEXT_UNITS && size.request <= REQUEST_UNITS) return bounded;
    if (bounded.previousChapters.length) {
      const oldest = bounded.previousChapters.reduce((a, item, index, all) => item.chapter < all[a]!.chapter ? index : a, 0);
      bounded.previousChapters.splice(oldest, 1);
      continue;
    }
    const optional = bounded.canon.entries.findLastIndex(entry => !required.has(entry.id));
    if (optional >= 0) { bounded.canon.entries.splice(optional, 1); updateCounts(); continue; }
    const phase = operation === 'plan' ? 'planning' : operation === 'replan' ? 'replanning' : operation;
    const contextOver = size.context > CONTEXT_UNITS;
    throw new DomainError(contextOver ? 'RUNTIME_CONTEXT_OVER_BUDGET' : 'RUNTIME_REQUEST_OVER_BUDGET', `${phase}-${contextOver ? 'context' : 'request'}-over-budget`);
  }
}
function revisionFailure(error: unknown): string | undefined {
  if (!(error instanceof DomainError)) return undefined;
  if (['STRUCTURE_WRITING_RECOVERY_REQUIRED', 'STRUCTURE_WRITING_RECOVERY_UNAVAILABLE', 'STRUCTURE_WRITING_SCOPE_MISSING', 'STRUCTURE_WRITING_RESTORED'].includes(error.code)) return 'structure-writing-recovery-required';
  if (error.code === 'STRUCTURE_SOURCE_NOT_DELIVERED') return 'structure-source-incomplete';
  if (error.code === 'STRUCTURE_WRITING_LIMIT') return 'structure-writing-over-budget';
  if (error.code === 'REVISION_PREFIX_AFFECTED') return 'revision-prefix-affected';
  if (error.code === 'REVISION_CONFLICT') return 'revision-basis-changed';
  if (error.code === 'REPLANNING_CONTEXT_OVER_BUDGET') return 'replanning-context-over-budget';
  if (error.code === 'TEMPORAL_PLAN_PREFIX_AFFECTED') return 'temporal-plan-prefix-affected';
  if (error.code === 'TEMPORAL_PLAN_RECOVERY_LIMIT') return 'temporal-plan-recovery-limit';
  return undefined;
}

/**
 * Persist one chapter at a time: draft -> all required checks -> bounded revision -> commit.
 * Canon acceptance remains a store transaction, never a model decision. This worker is not
 * itself a Pi agent; a real model adapter must implement LiteraryProvider separately.
 */
export class ChapterWorker {
  constructor(private readonly store: NovelStoreApi, private readonly provider: LiteraryProvider | LiteraryProviderFactory) {}

  providerFor(lease: Lease): LiteraryProvider {
    return typeof this.provider === 'function' ? this.provider(lease) : this.provider;
  }

  async run(projectId: string, jobId: string, options: WorkerOptions = {}): Promise<NovelJob> {
    const leaseMs = options.leaseMs ?? 30_000;
    const heartbeatMs = options.heartbeatMs ?? Math.max(1, Math.floor(leaseMs / 3));
    const timeoutMs = options.providerTimeoutMs ?? 180_000;
    if (![leaseMs, heartbeatMs, timeoutMs].every(v => Number.isSafeInteger(v) && v > 0) || heartbeatMs >= leaseMs) {
      throw new RangeError('Worker timeouts must be positive integers; heartbeat must be shorter than lease');
    }
    let job = this.store.getJob(projectId, jobId);
    if (['completed', 'cancelled', 'paused', 'blocked'].includes(job.status)) return job;
    // A pre-cancelled invocation has never owned this job and must not stop another worker.
    if (options.signal?.aborted) return job;
    const lease = this.store.claimJob(projectId, jobId, leaseMs);
    const stop = new AbortController();
    const relayAbort = () => stop.abort(options.signal?.reason);
    options.signal?.addEventListener('abort', relayAbort, { once: true });
    // Adding the listener and checking again also covers an already-aborted signal.
    if (options.signal?.aborted) relayAbort();
    const assertActive = () => {
      stop.signal.throwIfAborted();
      this.store.heartbeat(lease, leaseMs);
    };
    // A chain of synchronous preparation transactions cannot service the timer.
    // Yield only after each transaction has finished, then renew the still-live
    // claim. An individual operation that outlasts the lease remains rejected.
    const progress = async () => {
      await yieldToEventLoop(undefined, { signal: stop.signal });
      assertActive();
    };
    const heartbeat = setInterval(() => {
      try { assertActive(); } catch (error) { stop.abort(error); }
    }, heartbeatMs);
    // A blocked/ignored provider is still bounded by call timeout; this timer need not keep Node alive.
    heartbeat.unref();
    try {
      const provider = this.providerFor(lease);
      for (;;) {
        assertActive();
        job = this.store.getJob(projectId, jobId);
        if (job.revision?.selection) {
          const selection = this.store.selectionProposal(projectId, jobId);
          const original = this.store.getAcceptedChapter(projectId, selection.chapter);
          if (original.candidateId !== selection.source) return this.store.blockJob(lease, 'selection-stale');
          const { project, canon } = this.store.getRunSnapshot(projectId, jobId, { acceptedLimit: 0 });
          try {
            const replacement = await this.call(signal => provider.draft({
              project, canon: { ...canon, entries: [] }, chapter: selection.chapter, previousChapters: [], selection,
            }, signal), stop.signal, timeoutMs);
            assertActive();
            return this.store.finishSelection(lease, replacement);
          } catch (error) { return this.providerFailure(lease, stop.signal, error, 'draft'); }
        }
        if (job.phase === 'intent') {
          if (!provider.intent) return this.store.blockJob(lease, 'book-intent-provider-unavailable');
          try {
            const context = this.store.prepareBookIntent(lease);
            await progress();
            const submission = await this.call(signal => provider.intent!(structuredClone(context), signal), stop.signal, timeoutMs);
            assertActive();
            return this.store.submitBookIntent(lease, context.intent.scopeId, submission);
          } catch (error) { return this.providerFailure(lease, stop.signal, error, 'book-intent'); }
        }
        const snapshot = this.store.getRunSnapshot(projectId, jobId, { acceptedLimit: 2 });
        await progress();
        job = snapshot.job;
        if (isStructureRevision(snapshot.revision) && !job.candidateId) {
          // A paid structure draft for paged repair is only an apply seed.
          // Recover it before recompiling context, without materializing an
          // unchecked candidate or spending the draft request a second time.
          const repair = this.store.getBookRepairWritingContext(lease);
          await progress();
          if (isPagedRepair(repair?.version)) {
            this.store.recoverStructureDraftRepair(lease);
            await progress();
          } else {
            const recovered = this.store.recoverStructureDraft(lease);
            await progress();
            if (recovered) continue;
          }
        }
        const { project, canon, accepted } = snapshot;
        const creation = this.store.getJobCreation(projectId, jobId);
        await progress();
        if (creation.mode === 'required' && !creation.design) {
          let state = creation.state;
          if (!state) return this.store.blockJob(lease, 'creation-state-missing');
          if (state.status === 'blocked') return this.store.blockJob(lease, `creation-${state.blockReason ?? 'revision-limit'}`);
          if (state.intake && state.intake.completed.length < state.intake.workItems.length) {
            if (!provider.organize) return this.store.blockJob(lease, 'material-organizer-unavailable');
            this.store.setPhase(lease, 'draft');
            await progress();
            const admission = this.store.beginMaterialIntake(lease,{revision:state.revision,hash:state.hash});
            await progress();
            state = admission.state;
            if (!state || state.status === 'blocked') return this.store.blockJob(lease,'creation-intake-attempt-limit');
            try {
              const input = this.store.getMaterialIntakeContext(lease);
              await progress();
              const submission = await this.call(signal => provider.organize!(structuredClone(input),signal),stop.signal,timeoutMs);
              assertActive();
              this.store.submitMaterialIntake(lease,{revision:state.revision,hash:state.hash},input.materialScope.id,submission);
            } catch (error) { return this.providerFailure(lease,stop.signal,error,'organize'); }
            continue;
          }
          if (state.intake?.conflicts.some(x => !x.resolution)) return this.store.blockJob(lease,'material-conflict-unresolved');
          if (!provider.design) return this.store.blockJob(lease, 'designer-unavailable');
          if (job.candidateId || job.completedChapters || project.acceptedChapterCount || canon.revision) return this.store.blockJob(lease, 'creation-basis-changed');
          this.store.setPhase(lease, 'draft');
          await progress();
          const admission = this.store.beginCreationAttempt(lease, { revision: state.revision, hash: state.hash });
          await progress();
          state = admission.state;
          if (!state || state.status === 'blocked') return this.store.blockJob(lease, 'creation-attempt-limit');
          const designInput = this.store.getCreationContext(projectId,jobId);
          await progress();
          try {
            const submission = await this.call(signal => provider.design!(structuredClone(designInput), signal), stop.signal, timeoutMs);
            assertActive();
            this.store.submitCreation(lease, { revision: state.revision, hash: state.hash }, submission);
            if (options.pauseAfterDesign && job.kind === 'append' && this.store.getJobCreation(projectId, jobId).design)
              return this.store.pauseOwnedJob(lease, 'design-checkpoint');
            if (submission.stage === 'review' && submission.content.status === 'unavailable') return this.store.blockJob(lease, 'creation-review-unavailable');
          } catch (error) { return this.providerFailure(lease, stop.signal, error, 'design'); }
          continue;
        }
        const imported = job.kind === 'import' ? this.store.getImportChapter(lease) : undefined;
        if (imported) await progress();
        // Planning factories also receive this projection, so a large original brief
        // cannot fail a preflight before the approved design replaces it.
        const runtimeProject = creation.design ? { ...project, brief: CREATIVE_BASIS_POINTER } : project;
        const context: LiteraryContext = {
          project: runtimeProject, canon: boundedCanonSeed(canon, {
            query: imported?.text ?? snapshot.revision?.instruction ?? '',
            recentRevisionIds: accepted.map(chapter => chapter.candidateId),
          }),
          chapter: job.startChapter + job.completedChapters,
          previousChapters: accepted.filter(chapter => [...chapter.text].length <= 12000),
          ...(snapshot.revision ? { revision: snapshot.revision } : {}),
          ...(imported ? { import: { sourceId: imported.sourceId, sourceOrder: imported.sourceOrder, title: imported.title, allowRewrite: imported.allowRewrite } } : {}),
        };
        // The seed is partial and declared as such. The actual source chapter still
        // has to fit; retrieval does not waive the bound on individual manuscripts.
        if (imported && [...JSON.stringify({ context, source: imported.text })].length > 60_000)
          return this.store.blockJob(lease, 'import-context-over-budget');
        let contextId: string | undefined;
        if (job.kind !== 'import' && (job.planningMode === 'required' || snapshot.revision || creation.design)) {
          let plan = this.store.getRunPlan(projectId, jobId);
          await progress();
          const replaceUnboundPlan = !!creation.design && !!plan
            && hashNarrativeValue(plan.creationRef ?? null) !== hashNarrativeValue(creation.design);
          // A cancelled pre-design job may have saved an unused opening plan. Rebuild
          // that plan against the approved design, keeping its old revision as history.
          if (replaceUnboundPlan && (project.acceptedChapterCount || job.candidateId || snapshot.revision))
            return this.store.blockJob(lease, 'creation-plan-binding-changed');
          const adaptive = !!creation.design && job.kind === 'append' && !job.candidateId;
          // Only the unused pre-design compatibility plan takes the legacy
          // replacement path. Ordinary designed novels always assess coverage
          // before drafting, including when the current chapter is already planned.
          if (replaceUnboundPlan || !adaptive && !plan?.nodes.some(node => node.kind === 'chapter' && node.chapter === context.chapter)) {
            if (!provider.plan) return this.store.blockJob(lease, 'planner-unavailable');
            this.store.setPhase(lease, 'draft');
            await progress();
            const basePlan = replaceUnboundPlan ? null : plan;
            const baseInput = planningContext(runtimeProject, canon, context.previousChapters, context.chapter, basePlan);
            try {
              const input = await this.withRetrieval(lease, baseInput, canon.entries.length, 'plan', progress);
              const expansion = await this.call(signal => provider.plan!(structuredClone(input), signal), stop.signal, timeoutMs);
              assertActive();
              const provided = this.store.getCanonReadManifest(projectId, input.retrieval.scopeId);
              const merged = mergePlanExpansion(input, expansion, basePlan, provided.entries, provided.assertions, provided.planNodes, provided.networkRecords);
              plan = this.store.savePlan(lease, { ...merged, baseCanonRevision: canon.revision, expectedRevision: plan?.revision ?? null }, input.retrieval.scopeId);
              await progress();
            } catch (error) { return this.providerFailure(lease, stop.signal, error, 'plan'); }
          }
          if (adaptive) {
            const design = this.store.getRunCreativeDesign(projectId, jobId)!;
            await progress();
            let state = this.store.getPlanningCoverageState(lease);
            await progress();
            // A saved unresolved assessment survives restart. Re-assessing it
            // would discard the reason for amending and could reset its budget.
            if (!(state.previousUsable && state.previous?.decision.action === 'needs-replan') && evaluatePlanningCoverage(state, design, plan).length) {
              if (!provider.plan) return this.store.blockJob(lease, 'planner-unavailable');
              this.store.setPhase(lease, 'draft');
              await progress();
              const request = makeAdaptivePlanningRequest(state, design, plan);
              const baseInput = planningContext(runtimeProject, canon, context.previousChapters, context.chapter, plan, request);
              try {
                const input = await this.withRetrieval(lease, baseInput, canon.entries.length, 'plan', progress);
                const submission = await this.call(signal => provider.plan!(structuredClone(input), signal), stop.signal, timeoutMs);
                assertActive();
                const provided = this.store.getCanonReadManifest(projectId, input.retrieval.scopeId);
                const merged = mergeAdaptivePlanSubmission(input, submission, plan, provided.entries, provided.assertions, provided.planNodes, provided.networkRecords, provided.windows);
                const saved = this.store.savePlanningCoverage(lease, input.retrieval.scopeId, { request, decision: merged.decision, ...(merged.plan ? { plan: merged.plan } : {}) });
                await progress();
                plan = saved.plan;
                state = this.store.getPlanningCoverageState(lease);
                await progress();
              } catch (error) { return this.providerFailure(lease, stop.signal, error, 'plan'); }
            }
            if (state.previousUsable && state.previous?.decision.action === 'needs-replan') {
              // With no saved outline there is no future plan to amend. The
              // opening-design workflow must resolve that initial assessment.
              if (!plan) return this.store.blockJob(lease, 'planning-needs-replan');
              if (!provider.futureReplan) return this.store.blockJob(lease, 'future-replanner-unavailable');
              try {
                const amendment = this.store.getPlanningAmendmentState(lease);
                await progress();
                if (amendment.attemptsUsed >= 2) return this.store.blockJob(lease, 'planning-amendment-attempt-limit');
                if (!plan) return this.store.blockJob(lease, 'planning-amendment-basis-changed');
                this.store.setPhase(lease, 'draft');
                await progress();
                const request = makeFuturePlanAmendmentRequest(amendment, design, plan);
                const baseInput: FuturePlanningContext = { project: runtimeProject, canon: context.canon, chapter: context.chapter,
                  previousChapters: context.previousChapters, planning: { mode: 'future-amend-v1', planRevision: plan.revision, request } };
                const input = await this.withRetrieval(lease, baseInput, canon.entries.length, 'plan', progress);
                const submission = await this.call(signal => provider.futureReplan!(structuredClone(input), signal), stop.signal, timeoutMs);
                assertActive();
                const saved = this.store.savePlanningAmendment(lease, input.retrieval.scopeId, { request, submission });
                await progress();
                plan = saved.plan;
                if (submission.status === 'unavailable') return this.store.blockJob(lease, 'planning-amendment-unavailable');
              } catch (error) {
                stop.signal.throwIfAborted();
                const code = error instanceof DomainError ? error.code : undefined;
                const reason = budgetFailure(error)
                  ?? (code === 'FUTURE_PLAN_PROTECTED' ? 'planning-amendment-protected'
                    : code === 'FUTURE_PLAN_ATTEMPT_LIMIT' || code === 'PLANNING_AMENDMENT_ATTEMPT_LIMIT' ? 'planning-amendment-attempt-limit'
                    : ['FUTURE_PLAN_BASIS_CHANGED', 'PLANNING_AMENDMENT_CHANGED', 'PLANNING_AMENDMENT_UNAVAILABLE', 'CANON_SCOPE_CHANGED'].includes(code ?? '') ? 'planning-amendment-basis-changed'
                    : code ? 'planning-amendment-invalid' : error instanceof ProviderTimeoutError ? 'plan-timeout' : 'plan-provider-unavailable');
                return this.store.blockJob(lease, reason);
              }
            }
          }
          if (!plan?.nodes.some(node => node.kind === 'chapter' && node.chapter === context.chapter)) return this.store.blockJob(lease, 'planning-coverage-unavailable');
          if (snapshot.revision && !this.store.hasChapterReplan(projectId, jobId, context.chapter, plan.revision)) {
            if (job.candidateId) return this.store.blockJob(lease, 'candidate-context-changed');
            if (!provider.replan) return this.store.blockJob(lease, 'replanner-unavailable');
            this.store.setPhase(lease, 'draft');
            await progress();
            const baseInput = revisionPlanningContext(runtimeProject, canon, context.previousChapters, context.chapter, plan, snapshot.revision);
            try {
              const input = await this.withRetrieval(lease, baseInput, canon.entries.length, 'replan', progress);
              const result = await this.call(signal => provider.replan!(structuredClone(input), signal), stop.signal, timeoutMs);
              assertActive();
              const provided = this.store.getCanonReadManifest(projectId, input.retrieval.scopeId);
              const merged = mergeChapterReplan(input, result, plan, provided.entries, provided.assertions, provided.networkRecords);
              plan = this.store.saveRevisionChapterPlan(lease, { ...merged, baseCanonRevision: canon.revision, expectedRevision: plan.revision }, input.retrieval.scopeId);
              await progress();
            } catch (error) { return this.providerFailure(lease, stop.signal, error, 'replan'); }
          }
          let compiled;
          // An existing candidate owns its immutable context. New identity or
          // time information never recompiles that candidate during resume.
          if (job.candidateId) compiled = this.store.getCandidateContext(projectId, job.candidateId);
          else {
            // A pre-candidate repair pass already owns its narrative package.
            // Recompiling on resume would give its eventual candidate a different
            // context from the one used to apply the adopted problem pages.
            const repair = this.store.getBookRepairWritingContext(lease);
            await progress();
            const savedWork = isPagedRepair(repair?.version)
              ? this.store.getLatestBookRepairWork(projectId, jobId, context.chapter, 'apply') : null;
            if (isPagedRepair(repair?.version)) await progress();
            if (savedWork?.start.chapter.contextId) compiled = this.store.getNarrativeContext(projectId, savedWork.start.chapter.contextId);
            else {
              const preparation = this.store.getChapterPreparation(projectId, jobId, context.chapter);
              await progress();
              if (!preparation.ready) {
                if (job.kind !== 'append') throw new DomainError('ACTOR_IDENTITY_REQUIRED', 'The revision plan is not ready for this chapter.');
                if (!provider.replan) return this.store.blockJob(lease, 'replanner-unavailable');
                if (this.store.countTemporalPlanRecoveryAttempts(projectId, jobId, context.chapter) >= 2)
                  return this.store.blockJob(lease, 'temporal-plan-recovery-limit');
                this.store.setPhase(lease, 'draft');
                await progress();
                const baseInput = chapterPreparationContext(runtimeProject, canon, context.previousChapters, context.chapter, plan, preparation);
                try {
                  const input = await this.withRetrieval(lease, baseInput, canon.entries.length, 'replan', progress);
                  const result = await this.call(signal => provider.replan!(structuredClone(input), signal), stop.signal, timeoutMs);
                  assertActive();
                  const provided = this.store.getCanonReadManifest(projectId, input.retrieval.scopeId);
                  const merged = mergeChapterReplan(input, result, plan, provided.entries, provided.assertions, provided.networkRecords);
                  plan = this.store.saveTemporalChapterPlan(lease, { ...merged, baseCanonRevision: canon.revision, expectedRevision: plan.revision }, input.retrieval.scopeId);
                  await progress();
                } catch (recoveryError) { return this.providerFailure(lease, stop.signal, recoveryError, 'replan'); }
              }
              compiled = this.store.compileChapterContext(lease, { budget: { maxUnits: 28000, reservedUnits: 4000 } });
            }
          }
          await progress();
          if (!compiled?.ready || !compiled.text) return this.store.blockJob(lease, 'narrative-context-unavailable');
          if (compiled.planRevision !== plan.revision || compiled.canonRevision !== canon.revision || compiled.policyHash !== project.policyHash) {
            return this.store.blockJob(lease, 'candidate-context-changed');
          }
          contextId = compiled.id;
          const selected = new Set(compiled.manifest.sceneManifests.filter(scene => scene.version === 'scene-context-v1' || scene.version === 'scene-context-v3' && !scene.point).flatMap(scene => scene.selected.map(item => item.id)));
          context.canon = boundedCanonSeed({ revision: canon.revision, entries: canon.entries.filter(entry => selected.has(entry.id)) }, {
            recentRevisionIds: accepted.map(chapter => chapter.candidateId),
          });
          context.narrative = { contextId, planRevision: plan.revision, text: compiled.text,
            evidence: compiled.manifest.sceneManifests.flatMap(scene => scene.selected.flatMap(item => item.evidence)) };
          // The actual operation adds its creative projection and bounded receipt below.
          // Budget that complete context before opening a read scope.
        }
        const sourceExists = (span: SourceSpan, current: Candidate): boolean => {
          const prior = span.revisionId === current.id ? undefined : this.store.getRunAcceptedRevision(projectId, jobId, span.revisionId);
          const text = span.revisionId === current.id ? current.text : prior && prior.chapter < current.chapter ? prior.text : undefined;
          return text !== undefined && [...text].slice(span.start, span.end).join('') === span.quote;
        };
        const repairVersion = this.store.getBookRepairWritingContext(lease)?.version;
        await progress();
        const pagedRepair = isPagedRepair(repairVersion);
        if (pagedRepair && !provider.repairWork) return this.store.blockJob(lease, 'book-repair-work-unavailable');
        let candidate: Candidate;
        if (job.candidateId) {
          candidate = this.store.getCandidate(projectId, job.candidateId);
          if (candidate.baseCanonRevision !== context.canon.revision || candidate.policyHash !== project.policyHash) {
            return this.store.blockJob(lease, 'candidate-context-changed');
          }
        } else {
          this.store.setPhase(lease, 'draft');
          await progress();
          const resumedRepair = pagedRepair ? this.store.getLatestBookRepairWork(projectId, jobId, context.chapter, 'apply') : null;
          if (pagedRepair) await progress();
          if (resumedRepair) {
            await this.runRepairPass(lease, provider, resumedRepair.id, stop.signal, timeoutMs, assertActive);
            candidate = this.store.materializeBookRepairWork(lease, resumedRepair.id);
          } else {
            let text: string;
            let readScopeId: string | undefined;
            let structureScopeId: string | undefined;
            try {
              // Replayed suffix prose is a fresh candidate, never a cached acceptance or delta.
              // A literal user replacement still passes exactly the same checks and rewrite cap.
              const revision = context.revision;
              const literal = isStructureRevision(revision) ? this.store.getStructureRevisionSeed(lease) ?? undefined
                : imported ? imported.text : pagedRepair && revision ? revision.original.text
                : revision && context.chapter > revision.targetChapter ? revision.original.text : revision?.replacementText;
              if (isStructureRevision(revision)) await progress();
              if (literal !== undefined) text = literal;
              else {
                const input = await this.withRetrieval(lease, context, canon.entries.length, 'draft', progress);
                readScopeId = input.retrieval.scopeId;
                structureScopeId = input.structureSource?.id;
                text = await this.call(signal => provider.draft(structuredClone(input), signal), stop.signal, timeoutMs);
              }
            }
            catch (error) { return this.providerFailure(lease, stop.signal, error, 'draft'); }
            assertActive();
            if (pagedRepair) {
              const pass = structureScopeId ? this.store.adoptStructureDraftRepair(lease, structureScopeId)
                : this.store.startBookRepairWork(lease, { stage: 'apply', initialText: text, ...(contextId ? { contextId } : {}) });
              await this.runRepairPass(lease, provider, pass.id, stop.signal, timeoutMs, assertActive);
              candidate = this.store.materializeBookRepairWork(lease, pass.id);
            } else candidate = structureScopeId ? this.store.adoptStructureDraft(lease, structureScopeId)
              : this.store.saveCandidate(lease, { text, baseCanonRevision: context.canon.revision, policyHash: project.policyHash, contextId, readScopeId });
          }
        }

        for (;;) {
          assertActive();
          // An interruption after an ordinary rewrite's seed was saved must
          // resume that exact pass instead of paying to rewrite the seed again.
          if (pagedRepair) {
            const pending = this.store.getLatestBookRepairWork(projectId, jobId, context.chapter, 'apply');
            if (pending?.start.chapter.sourceCandidateId === candidate.id) {
              this.store.setPhase(lease, 'revise');
              await progress();
              await this.runRepairPass(lease, provider, pending.id, stop.signal, timeoutMs, assertActive);
              candidate = this.store.materializeBookRepairWork(lease, pending.id);
            }
          }
          this.store.setPhase(lease, 'check');
          await progress();
          for (const kind of project.policy.requiredChecks) {
            const saved = this.latestReport(candidate, kind);
            // Recheck unavailable reports after explicit resume. Stable pass/fail reports
            // are reusable only for this immutable candidate/context/policy tuple.
            if (saved && saved.status !== 'unavailable') {
              if (this.validStateTargets(saved, lease, candidate.id)) continue;
              // A previously cached pass may predate target validation. Retire its
              // head before retrying only the extraction; the manuscript stays valid.
              this.store.recordCheck(lease, {
                projectId, candidateId: candidate.id, kind, status: 'unavailable', issues: [],
                textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision,
                policyHash: candidate.policyHash, summary: 'review-invalid-state-targets',
              });
            }
            let result: ReviewResult;
            const input = await this.withRetrieval(lease, context, canon.entries.length, 'review', progress, candidate, kind);
            try {
              result = await this.call(signal => provider.review(structuredClone(input), structuredClone(candidate), kind, signal), stop.signal, timeoutMs);
            } catch (error) {
              assertActive();
              const refusal = budgetFailure(error);
              if (refusal && ['model-input-over-budget', 'project-capacity-exceeded', 'project-capacity-profile', 'connection-unavailable', 'local-account-changed'].includes(refusal)) return this.store.blockJob(lease, refusal);
              result = { status: 'unavailable', issues: [], summary: budgetFailure(error) ?? (error instanceof ProviderTimeoutError ? 'review-timeout' : 'review-provider-unavailable') };
            }
            assertActive();
            const preview: CheckReport = {
              ...result, id: `preview-${candidate.id}-${kind}`, createdAt: candidate.createdAt,
              projectId, candidateId: candidate.id, kind,
              textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash,
            };
            const readManifest = this.store.getCanonReadManifest(projectId, input.retrieval.scopeId);
            const previewGate = evaluateGate(candidate, [preview], project.policy, context.canon.revision, project.policyHash, span =>
              sourceExists(span, candidate) && (span.revisionId === candidate.id || spanInWindows(span, readManifest.windows)));
            // This preflight sees only one report, so missing other checks is expected.
            // Invalid observations are unavailable; semantic fail/critical issues still
            // reach the bounded rewrite loop. The store repeats the full gate at commit.
            const invalidObservation = new Set(['INVALID_REPORT', 'INVALID_EVIDENCE', 'INVALID_DELTA', 'MISSING_STATE_DELTA', 'DELTA_MISSING_CANDIDATE_EVIDENCE']);
            if (previewGate.reasons.some(reason => invalidObservation.has(reason))) {
              result = { status: 'unavailable', issues: [], summary: 'review-invalid-report' };
            } else if (!this.validStateTargets({ ...result, kind }, lease, candidate.id)) {
              result = { status: 'unavailable', issues: [], summary: 'review-invalid-state-targets' };
            } else {
              try {
                if (['canon-read-v4', 'canon-read-v5'].includes(readManifest.scope.recipeVersion) && kind === 'state' && result.status === 'pass' && !isStoryStateDelta(result.proposedDelta)) {
                  throw new DomainError('NETWORK_V3_REQUIRED', 'A state review must explicitly report its story network changes.');
                }
                if (result.proposedDelta) validateNetworkReadAuthority(result.proposedDelta, readManifest.networkRecords ?? [], readManifest.assertions ?? []);
              } catch {
                result = { status: 'unavailable', issues: [], summary: 'review-invalid-network-authority' };
              }
            }
            this.store.recordCheck(lease, {
              ...result,
              projectId, candidateId: candidate.id, kind,
              textHash: candidate.textHash, baseCanonRevision: candidate.baseCanonRevision, policyHash: candidate.policyHash,
            }, input.retrieval.scopeId);
          }
          const reports = project.policy.requiredChecks.map(kind => this.latestReport(candidate, kind)).filter((report): report is CheckReport => report !== undefined);
          const unavailable = project.policy.requiredChecks.some(kind => this.latestReport(candidate, kind)?.status === 'unavailable');
          if (unavailable) return this.store.blockJob(lease, 'required-check-unavailable');
          const gate = evaluateGate(candidate, reports, project.policy, context.canon.revision, project.policyHash, span => sourceExists(span, candidate));
          let repairSatisfied = !pagedRepair;
          if (gate.allowed && pagedRepair) {
            const pass = this.store.startBookRepairWork(lease, { stage: 'verify', ...(contextId ? { contextId } : {}) });
            const progress = await this.runRepairPass(lease, provider, pass.id, stop.signal, timeoutMs, assertActive);
            repairSatisfied = progress.status === 'satisfied';
          }
          if (gate.allowed && repairSatisfied) {
            assertActive();
            this.store.setPhase(lease, 'commit');
            await progress();
            this.store.commitCandidate(lease, { candidateId: candidate.id, operationId: `commit:${candidate.id}` });
            job = this.store.getJob(projectId, jobId);
            if (job.status === 'completed') return job;
            if (options.pauseAfterChapter && job.kind === 'append' && job.status === 'running')
              return this.store.pauseOwnedJob(lease, 'chapter-checkpoint');
            break;
          }
          if (imported && !imported.allowRewrite) return this.store.blockJob(lease, 'import-review-failed');
          if (candidate.attempt >= project.policy.maxRevisions) return this.store.blockJob(lease, 'revision-limit-reached');
          this.store.setPhase(lease, 'revise');
          await progress();
          let revised: string;
          // State proposals belong to the author review. Passing their full entity
          // descriptions/aliases to a viewpoint writer bypasses its scene scope.
          const revisionFeedback = reports.map(({ proposedDelta: _proposal, ...feedback }) => feedback);
          const input = await this.withRetrieval(lease, context, canon.entries.length, 'revise', progress, candidate, undefined, revisionFeedback);
          try { revised = await this.call(signal => provider.revise(structuredClone(input), structuredClone(candidate), structuredClone(revisionFeedback), signal), stop.signal, timeoutMs); }
          catch (error) { return this.providerFailure(lease, stop.signal, error, 'revise'); }
          assertActive();
          if (pagedRepair) {
            const pass = this.store.startBookRepairWork(lease, { stage: 'apply', initialText: revised, ...(contextId ? { contextId } : {}) });
            await this.runRepairPass(lease, provider, pass.id, stop.signal, timeoutMs, assertActive);
            candidate = this.store.materializeBookRepairWork(lease, pass.id);
          } else candidate = this.store.saveCandidate(lease, {
            text: revised, parentId: candidate.id, baseCanonRevision: context.canon.revision, policyHash: project.policyHash, contextId, readScopeId: input.retrieval.scopeId,
          });
        }
      }
    } catch (error) {
      // Ownership checks and stop writes share one store transaction. A separate
      // heartbeat followed by pauseJob could stop a new owner in another process.
      try {
        if (options.signal?.aborted) return this.store.pauseOwnedJob(lease, 'worker-stop-requested');
        if (stop.signal.aborted) return this.store.pauseExpiredOwnedJob(lease);
        // Never persist raw provider errors, which may contain credentials.
        return this.store.blockJob(lease, error instanceof DomainError && error.code === 'TEMPORAL_FRAME_REQUIRED' ? 'temporal-frame-required' : revisionFailure(error) ?? budgetFailure(error) ?? 'worker-validation-failed');
      } catch {
        // A synchronous store operation can outlast the lease before timers
        // run. Only its still-identical expired claim may be paused here.
        // A newer owner, restore, archive or user stop remains authoritative.
        try { return this.store.pauseExpiredOwnedJob(lease); }
        catch { return this.store.getJob(projectId, jobId); }
      }
    } finally {
      clearInterval(heartbeat);
      options.signal?.removeEventListener('abort', relayAbort);
    }
  }

  private async withRetrieval<T extends RunContext>(
    lease: Lease, context: T, totalEntries: number, operation: CanonOperation,
    progress: () => Promise<void>,
    candidate?: Candidate, checkKind?: CheckKind, reports?: CheckReport[],
  ): Promise<T & { retrieval: CanonRetrievalContext }> {
    // Resolve for every operation under its current lease. In particular append
    // jobs need the same repair requirements as a staged revision. Never take
    // this authority from a provider, previous candidate, or a UI history read.
    const bookRepair = this.store.getBookRepairWritingContext(lease);
    await progress();
    // V2 is a directory, not a claim that this operation read every target.
    // Its separate apply/verify passes and the store commit gate enforce that.
    if (bookRepair) context = { ...context, bookRepair: structuredClone(bookRepair) };
    const bookWriting = this.store.getBookWritingContext(lease);
    await progress();
    if (bookWriting) context = { ...context, bookWriting: structuredClone(bookWriting) };
    const authorOperation = operation === 'plan' || operation === 'replan' || operation === 'review';
    // Always project afresh. In particular no author-only source may survive a
    // reused common context into draft/revise or grant providedSources authority.
    const { networkRevision: _oldReference, ...withoutNetworkReference } = context;
    context = withoutNetworkReference as T;
    if (authorOperation) {
      const source = this.store.getNetworkRevisionSourceForLease(lease);
      await progress();
      if (source) context = { ...context, networkRevision: networkRevisionAuthorContext(source) };
    }
    const design = this.store.getRunCreativeDesign(lease.projectId, lease.jobId);
    await progress();
    if (design) {
      const author = operation === 'plan' || operation === 'replan' || operation === 'review';
      const creative = creativeRunContext(design, author);
      context = { ...context, creative, project: { ...context.project, brief: CREATIVE_BASIS_POINTER } };
    }
    const plan = this.store.getRunPlan(lease.projectId, lease.jobId);
    await progress();
    let audience: CanonAudience = { kind: 'author' };
    const narrative = 'narrative' in context ? context.narrative : undefined;
    if ((operation === 'draft' || operation === 'revise') && narrative && plan) {
      const chapterId = plan.nodes.find(node => node.kind === 'chapter' && node.chapter === context.chapter)?.id;
      audience = { kind: 'scenes', sceneIds: plan.nodes.filter(node => node.kind === 'scene' && node.parentId === chapterId).map(node => node.id).sort() };
      if (plan.nodes.some(node => node.kind === 'scene' && node.parentId === chapterId && node.timeFrame)) {
        // Temporal writing receives compiled evidence instead of unfiltered recent prose.
        context = { ...context, previousChapters: [] };
      }
    }
    // All host-visible fields, including candidate/reports and the provider wrapper,
    // are checked before persisting admission. Provider-only extension catalogs retain
    // their own final 120k check; these are code points, not model token guarantees.
    context = boundedRunContext(context, totalEntries, operation, plan?.revision ?? null, candidate, checkKind, reports);
    const sources: SourceSpan[] = context.previousChapters.map(chapter => ({
      revisionId: chapter.candidateId, start: 0, end: [...chapter.text].length, quote: chapter.text,
    }));
    sources.push(...(narrative?.evidence ?? []));
    const scope = this.store.beginCanonReadScope(lease, {
      operation, checkKind, chapter: context.chapter, canonRevision: context.canon.revision,
      policyHash: context.project.policyHash, planRevision: plan?.revision ?? null,
      candidateId: candidate?.id, candidateTextHash: candidate?.textHash, contextId: narrative?.contextId,
      seed: context.canon.entries, providedSources: sources, audience,
      ...('planning' in context && context.planning.mode === 'adaptive-append-v1'
        ? { planningFrontier: 'future-tail-v1' as const, planningRequestHash: hashNarrativeValue(context.planning.coverage) } : {}),
      ...('planning' in context && context.planning.mode === 'future-amend-v1'
        ? { planningFrontier: 'future-amend-v1' as const, planningRequestHash: hashNarrativeValue(context.planning.request),
          planningAmendment: { originReceiptId: context.planning.request.originReceiptId, attempt: context.planning.request.attempt } } : {}),
      inputHash: hashText(JSON.stringify({ operation, context, candidate, checkKind, reports })),
    });
    await progress();
    const scoped = { ...context, retrieval: retrievalContext(scope, totalEntries) };
    if ('revision' in context && isStructureRevision(context.revision)) {
      if (!['draft', 'replan', 'review', 'revise'].includes(operation)) throw new DomainError('STRUCTURE_WRITING_CHANGED', 'Unsupported structural operation.');
      const writing = this.store.prepareStructureWriting(lease, {
        operation: operation as import('../narrative/structure-writing-types.js').StructureWritingOperation,
        context: scoped as unknown as Record<string, unknown>, ...(candidate ? { candidate } : {}),
        ...(checkKind ? { kind: checkKind } : {}), ...(reports ? { reports } : {}),
      });
      await progress();
      return writing.input.context as unknown as T & { retrieval: CanonRetrievalContext };
    }
    return scoped;
  }

  private async runRepairPass(lease: Lease, provider: LiteraryProvider, passId: string, signal: AbortSignal, timeoutMs: number, assertActive: () => void) {
    if (!provider.repairWork) throw new DomainError('BOOK_REPAIR_WORK_UNAVAILABLE', 'This provider has no scoped repair-work operation.');
    for (;;) {
      // A fulfilled provider promise only yields microtasks. Service timers and
      // cancellation between pages, then renew only a still-live lease.
      await yieldToEventLoop(undefined, { signal }); assertActive();
      const input = this.store.prepareNextBookRepairWork(lease, passId);
      assertActive();
      if (!input) break;
      const recovered = this.store.getBookRepairWorkRecoverableResult(lease, input.scopeId);
      assertActive();
      if (recovered) {
        this.store.adoptRecoveredBookRepairWork(lease, input.scopeId, recovered.requestId); assertActive(); continue;
      }
      const result = await this.call(inner => provider.repairWork!(structuredClone(input), inner), signal, timeoutMs);
      assertActive(); this.store.saveBookRepairWork(lease, result.requestId, result.submission); assertActive();
    }
    const progress = this.store.getBookRepairWorkProgress(lease.projectId, passId);
    assertActive();
    if (!progress.complete) throw new DomainError('BOOK_REPAIR_WORK_INCOMPLETE', 'The current repair pass still has required pages.');
    if (progress.status === 'unavailable') throw new DomainError('BOOK_REPAIR_WORK_UNAVAILABLE', 'A required repair target could not be handled.');
    return progress;
  }
  private latestReport(candidate: Candidate, kind: CheckKind): CheckReport | undefined {
    return this.store.getChecks(candidate.projectId, candidate.id).filter(report =>
      report.kind === kind && report.textHash === candidate.textHash &&
      report.baseCanonRevision === candidate.baseCanonRevision && report.policyHash === candidate.policyHash,
    ).at(-1);
  }

  private validStateTargets(report: Pick<CheckReport, 'kind' | 'status' | 'proposedDelta'>, lease: Lease, candidateId: string): boolean {
    if (report.kind !== 'state' || report.status !== 'pass') return true;
    if (report.proposedDelta === undefined) return false;
    try { this.store.validateStateProposal(lease, candidateId, report.proposedDelta); return true; }
    catch { return false; }
  }

  private providerFailure(lease: Lease, signal: AbortSignal, error: unknown, phase: 'organize' | 'design' | 'plan' | 'replan' | 'draft' | 'revise' | 'book-intent'): NovelJob {
    signal.throwIfAborted();
    const revisionReason = revisionFailure(error);
    if (revisionReason) return this.store.blockJob(lease, revisionReason);
    if (error && typeof error === 'object' && 'code' in error && ['MATERIAL_IMAGE_UNSUPPORTED', 'MATERIAL_IMAGE_COPILOT_SIZE', 'MATERIAL_IMAGE_READ_LIMIT', 'MATERIAL_IMAGE_TRANSPORT', 'MATERIAL_IMAGE_DELIVERY'].includes(String(error.code)))
      return this.store.blockJob(lease, String(error.code).toLowerCase().replaceAll('_', '-'));
    if ((phase === 'organize' || phase === 'design' || phase === 'plan' || phase === 'replan' || phase === 'book-intent') && error instanceof DomainError && !budgetFailure(error)) return this.store.blockJob(lease, `${phase}-validation-failed`);
    return this.store.blockJob(lease, budgetFailure(error) ?? `${phase}-${error instanceof ProviderTimeoutError ? 'timeout' : 'provider-unavailable'}`);
  }

  private async call<T>(invoke: (signal: AbortSignal) => Promise<T>, workerSignal: AbortSignal, timeoutMs: number): Promise<T> {
    workerSignal.throwIfAborted();
    const callAbort = new AbortController();
    const relay = () => callAbort.abort(workerSignal.reason);
    workerSignal.addEventListener('abort', relay, { once: true });
    const timeout = setTimeout(() => callAbort.abort(new ProviderTimeoutError()), timeoutMs);
    let onAbort: () => void = () => {};
    try {
      const cancelled = new Promise<never>((_, reject) => {
        onAbort = () => reject(callAbort.signal.reason ?? new Error('Worker stopped'));
        callAbort.signal.addEventListener('abort', onAbort, { once: true });
        if (workerSignal.aborted) relay();
      });
      // Promise.race installs handlers on both branches, including providers which reject
      // after cancellation. Providers which ignore abort can never reach persistence.
      return await Promise.race([Promise.resolve().then(() => { callAbort.signal.throwIfAborted(); return invoke(callAbort.signal); }), cancelled]);
    } finally {
      clearTimeout(timeout);
      workerSignal.removeEventListener('abort', relay);
      callAbort.signal.removeEventListener('abort', onAbort);
    }
  }
}
