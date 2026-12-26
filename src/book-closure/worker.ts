import { randomUUID } from 'node:crypto';
import { bookReviewInvocationAccounting } from '../agent/model-invocation-observer.js';
import { DomainError } from '../core/domain.js';
import { validateModelMetadata, type ModelRequestMetadata } from '../core/model-usage.js';
import type { BookReviewProviderHooks } from '../agent/book-review-provider.js';
import type { BookReviewExecutionProgress, BookReviewExecutionStoreApi, BookReviewRequestBinding, BookReviewRequestTicket } from './execution-types.js';
import { prepareBookReviewDelivery } from './execution-admission.js';
import type { BookReviewLeafInput, BookReviewProvider } from './leaf-types.js';
import type { BookReviewLease, BookReviewStoreApi, BookReviewTask } from './task-types.js';
import type { BookReviewSynthesisStoreApi } from './synthesis-store-api.js';
import type { BookIssueReviewInput, BookIssueReviewSubmission } from './issue-review-types.js';
import type { BookSourceReviewInput, BookSourceReviewSubmission } from './source-review-types.js';
import type { BookAggregateReviewInput, BookAggregateReviewSubmission } from './aggregate-review-types.js';
import type { BookRepairPlanningInput, BookRepairPlanningSubmission } from './repair-planning-types.js';
import type { BookReviewOperationProvider } from '../agent/book-review-operation.js';
import type { BookReaderInput, BookReaderSubmission } from './reader-types.js';

export interface BookReviewWorkerOptions {
  /** Exact selected connection descriptor; its persisted ID/budget are checked before every request. */
  metadata: ModelRequestMetadata;
  createProvider(input: BookReviewLeafInput, hooks: BookReviewProviderHooks): BookReviewProvider | Promise<BookReviewProvider>;
  createReaderProvider?(input: BookReaderInput, hooks: BookReviewProviderHooks): BookReviewOperationProvider<BookReaderInput, BookReaderSubmission> | Promise<BookReviewOperationProvider<BookReaderInput, BookReaderSubmission>>;
  createIssueProvider?(input: BookIssueReviewInput, hooks: BookReviewProviderHooks): BookReviewOperationProvider<BookIssueReviewInput, BookIssueReviewSubmission> | Promise<BookReviewOperationProvider<BookIssueReviewInput, BookIssueReviewSubmission>>;
  createSourceProvider?(input: BookSourceReviewInput, hooks: BookReviewProviderHooks): BookReviewOperationProvider<BookSourceReviewInput, BookSourceReviewSubmission> | Promise<BookReviewOperationProvider<BookSourceReviewInput, BookSourceReviewSubmission>>;
  createAggregateProvider?(input: BookAggregateReviewInput, hooks: BookReviewProviderHooks): BookReviewOperationProvider<BookAggregateReviewInput, BookAggregateReviewSubmission> | Promise<BookReviewOperationProvider<BookAggregateReviewInput, BookAggregateReviewSubmission>>;
  createRepairPlanningProvider?(input: BookRepairPlanningInput, hooks: BookReviewProviderHooks): BookReviewOperationProvider<BookRepairPlanningInput, BookRepairPlanningSubmission> | Promise<BookReviewOperationProvider<BookRepairPlanningInput, BookRepairPlanningSubmission>>;
  leaseMs?: number;
}
export interface BookReviewWorkerResult { task: BookReviewTask; progress: BookReviewExecutionProgress }
type Store = BookReviewStoreApi & BookReviewExecutionStoreApi & BookReviewSynthesisStoreApi;
/** A presentation milestone after the real source/issue prepare paths have
 * replayed all adopted work. Open impacts are evidence, not whole-book success;
 * this function grants no activation, writing, or result-adoption authority. */
export function materialImpactEvidenceReason(store: Store, projectId: string, taskId: string, runId: string):
  'material-impact-evidence-ready' | 'material-impact-unavailable' {
  const task = store.getBookReviewTask(projectId, taskId);
  if (task.basis.version !== 'book-review-basis-v3' || !task.current
    || store.getBookReviewSynthesis(projectId, taskId)?.id !== runId) return 'material-impact-unavailable';
  const leaves = store.getBookReviewExecutionProgress(projectId, taskId), sources = store.getBookSourceReviewProgress(projectId, runId),
    issues = store.getBookIssueReviewProgress(projectId, runId), ledger = store.getBookReviewSynthesisProgress(projectId, runId);
  return leaves.nextUnitId === null && leaves.assessedUnits === leaves.totalUnits && leaves.unavailableUnits === 0
    && ledger.hostImportFinished && ledger.dispositions.unavailable === 0
    && sources.classifiedSources === sources.sourceCount && sources.pendingScopeId === null && sources.unavailableSources === 0
    && issues.assessedIssues === issues.issueCount && issues.issueCount === ledger.issueCount && issues.pendingScopeId === null
    && !issues.activeIssueId && !issues.needsEvidencePages && !issues.unavailableIssues
    ? 'material-impact-evidence-ready' : 'material-impact-unavailable';
}
const errorCode = (error: unknown): string => error && typeof error === 'object' && 'code' in error && typeof error.code === 'string' ? error.code : '';
function pauseReason(error: unknown, cancelled: boolean, hostRequestRejected: boolean): string {
  if (cancelled) return 'review-interrupted';
  const code = errorCode(error);
  // Providers can use the same codes for their per-call correction limits.
  // Only the host's request admission establishes that the task budget ended.
  if (hostRequestRejected && ['BOOK_COMPLETION_REQUEST_LIMIT', 'BOOK_COMPLETION_TOKEN_LIMIT', 'MATERIAL_APPLICATION_REQUEST_LIMIT',
    'MATERIAL_APPLICATION_TOKEN_LIMIT', 'MODEL_REQUEST_LIMIT', 'MODEL_TOKEN_LIMIT', 'MODEL_BUDGET_EXCEEDED', 'BUDGET_EXCEEDED'].includes(code)) return 'review-budget-reached';
  if (['BOOK_COMPLETION_USAGE_UNKNOWN', 'MATERIAL_APPLICATION_USAGE_UNKNOWN', 'MODEL_USAGE_UNKNOWN'].includes(code)) return 'review-usage-unknown';
  if (['PROJECT_CAPACITY_EXCEEDED', 'CAPACITY_PROFILE_CHANGED', 'CAPACITY_PROFILE_UNSUPPORTED'].includes(code)) return 'review-capacity';
  if (['BOOK_REVIEW_PAYLOAD_TOO_LARGE', 'BOOK_REVIEW_INPUT_LIMIT', 'BOOK_ISSUE_REVIEW_NAVIGATION_LIMIT',
    'BOOK_READER_PAYLOAD_TOO_LARGE', 'BOOK_READER_INPUT_LIMIT', 'BOOK_READER_OUTPUT_LIMIT'].includes(code)) return 'review-context-limit';
  if (['BOOK_REVIEW_LEAF_UNICODE', 'BOOK_REVIEW_DOCUMENT_INVALID'].includes(code)) return 'review-original-invalid';
  if (code === 'BOOK_REVIEW_RECOVERY_UNAVAILABLE') return 'review-recovery-unavailable';
  if (['BOOK_REVIEW_PENDING_WORK', 'BOOK_REVIEW_REQUEST_BUSY', 'BOOK_REVIEW_ACCOUNTING_OPEN', 'BOOK_REVIEW_ADOPTION_REQUIRED', 'MATERIAL_APPLICATION_SETTLEMENT_PENDING'].includes(code)) return 'review-work-pending';
  return 'review-provider-failed';
}

/** Durable standalone leaf execution. Reading all leaves is not whole-book completion. */
export class BookReviewWorker {
  private active = false;
  constructor(private readonly store: Store, private readonly options: BookReviewWorkerOptions) {
    validateModelMetadata(options.metadata);
    if (typeof options.createProvider !== 'function' || !Number.isSafeInteger(options.leaseMs ?? 30_000) || (options.leaseMs ?? 30_000) < 30 || (options.leaseMs ?? 30_000) > 300_000) {
      throw new DomainError('INVALID_INPUT', 'Provide a bounded book-review lease and an explicit provider factory.');
    }
  }
  async run(projectId: string, taskId: string, caller: AbortSignal, expected?: { fence: number; restorationGeneration: number }): Promise<BookReviewWorkerResult> {
    if (this.active) throw new DomainError('BOOK_REVIEW_BUSY', 'This worker already owns a running book review.');
    caller.throwIfAborted();
    const runtime = this.store.getBookReviewRuntime(projectId, taskId);
    if (!runtime || runtime.connectionId !== this.options.metadata.connectionId) throw new DomainError('BOOK_REVIEW_EXECUTION_REQUIRED', 'Configure the selected connection and fixed review budget first.');
    const leaseMs = this.options.leaseMs ?? 30_000;
    const lease = this.store.claimBookReviewTask(projectId, taskId, leaseMs, expected);
    const materialImpact = this.store.getBookReviewTask(projectId, taskId).basis.version === 'book-review-basis-v3';
    this.active = true;
    const stop = new AbortController(), signal = AbortSignal.any([caller, stop.signal]);
    let lost: unknown, hostFailure: unknown, provider: { drain?(): Promise<void> } | undefined;
    const beat = () => {
      if (stop.signal.aborted) return;
      try { this.store.heartbeatBookReviewTask(lease, leaseMs); }
      catch (error) { lost = error; stop.abort(); }
    };
    const timer = setInterval(beat, Math.max(10, Math.floor(leaseMs / 3))); timer.unref?.();
    const snapshot = (): BookReviewWorkerResult => ({ task: this.store.getBookReviewTask(projectId, taskId), progress: this.store.getBookReviewExecutionProgress(projectId, taskId) });
    const pauseOwned = (reason: string) => {
      try { this.store.pauseBookReviewLease(lease, reason); }
      catch (error) {
        // Never pause a successor after expiry, restoration, source change, or an explicit external stop.
        if (!['BOOK_REVIEW_LEASE_LOST', 'BOOK_REVIEW_SOURCE_CHANGED', 'BOOK_REVIEW_RESTORED', 'BOOK_REVIEW_TERMINAL', 'PROJECT_ARCHIVED'].includes(errorCode(error))) throw error;
      }
    };
    try {
      let synthesisRunId: string | undefined;
      for (;;) {
        signal.throwIfAborted(); beat(); if (lost) throw lost;
        const progress = this.store.getBookReviewExecutionProgress(projectId, taskId);
        if (progress.unavailableUnits > 0) { pauseOwned(materialImpact ? 'material-impact-unavailable' : 'review-unit-unavailable'); return snapshot(); }
        let leafInput: BookReviewLeafInput | undefined, issueInput: BookIssueReviewInput | undefined, sourceInput: BookSourceReviewInput | undefined,
          aggregateInput: BookAggregateReviewInput | undefined, planningInput: BookRepairPlanningInput | undefined, readerInput: BookReaderInput | undefined;
        if (progress.nextUnitId === null) {
          if (!synthesisRunId) {
            const run = this.store.beginBookReviewSynthesis(lease);
            for (;;) {
              signal.throwIfAborted(); beat(); if (lost) throw lost;
              if (this.store.importNextBookReviewLeaf(lease, run.id).done) break;
              // Host registration is resumable and does not consume another
              // model request. Yield so cancellation and lease renewal can run.
              await new Promise<void>(resolve => setImmediate(resolve));
            }
            synthesisRunId = run.id;
          }
          const savedPlanning = materialImpact ? null : this.store.getBookRepairPlanningProgress(projectId, synthesisRunId);
          if (savedPlanning?.pendingScopeId) {
            if (!this.options.createRepairPlanningProvider) { pauseOwned('book-repair-planning-incomplete'); return snapshot(); }
            planningInput = this.store.prepareNextBookRepairPlanning(lease, synthesisRunId) ?? undefined;
          }
          // A scope already sent before this stage was introduced retains its
          // ledger epoch. Finish it before source classification can add issues.
          if (!materialImpact && !planningInput && this.options.createAggregateProvider && this.store.getBookAggregateReviewProgress(projectId, synthesisRunId).pendingScopeId) {
            aggregateInput = this.store.prepareNextBookAggregateReview(lease, synthesisRunId) ?? undefined;
          }
          if (!planningInput && !aggregateInput && this.options.createIssueProvider) {
            const issueProgress = this.store.getBookIssueReviewProgress(projectId, synthesisRunId);
            // An adopted page still belongs to the same unfinished pass. Its
            // frozen ledger must survive the gap before the next page exists.
            if (issueProgress.pendingScopeId || issueProgress.activeIssueId) {
              issueInput = this.store.prepareNextBookIssueReview(lease, synthesisRunId) ?? undefined;
            }
          }
          if (!planningInput && !aggregateInput && !issueInput && this.options.createSourceProvider) {
            for (;;) {
              signal.throwIfAborted(); beat(); if (lost) throw lost;
              if (this.store.registerNextBookSourceCandidates(lease, synthesisRunId).done) break;
              // The already paid classification stays adopted when a later
              // registration batch pauses. Each batch has its own transaction.
              await new Promise<void>(resolve => setImmediate(resolve));
            }
            sourceInput = this.store.prepareNextBookSourceReview(lease, synthesisRunId) ?? undefined;
          }
          if (!planningInput && !aggregateInput && !issueInput && !sourceInput) {
            if (materialImpact && (!this.options.createSourceProvider || !this.options.createIssueProvider)) {
              pauseOwned('material-impact-unavailable'); return snapshot();
            }
            if (!this.options.createIssueProvider) { pauseOwned('leaf-review-finished'); return snapshot(); }
            issueInput = this.store.prepareNextBookIssueReview(lease, synthesisRunId) ?? undefined;
            if (!issueInput) {
              if (materialImpact) {
                pauseOwned(materialImpactEvidenceReason(this.store, projectId, taskId, synthesisRunId)); return snapshot();
              }
              if (!this.options.createAggregateProvider) { pauseOwned('issue-review-finished'); return snapshot(); }
              aggregateInput = this.store.prepareNextBookAggregateReview(lease, synthesisRunId) ?? undefined;
              if (!aggregateInput) {
                const final = this.store.getBookAggregateReviewProgress(projectId, synthesisRunId);
                if (final.finalResultId && this.options.createRepairPlanningProvider) {
                  planningInput = this.store.prepareNextBookRepairPlanning(lease, synthesisRunId) ?? undefined;
                }
                if (!planningInput) {
                const planning = final.finalResultId ? this.store.getBookRepairPlanningProgress(projectId, synthesisRunId) : null;
                if (planning?.required && !planning.ready) {
                  pauseOwned(planning.unavailableTargets ? 'book-repair-planning-unavailable' : 'book-repair-planning-incomplete'); return snapshot();
                }
                const reason = final.finalResultId && final.finalVerdict === 'complete' && final.gateAllowed === true ? 'book-review-passed'
                  : final.finalResultId && final.finalVerdict === 'needs-writing' ? 'book-needs-writing'
                  : final.finalResultId && final.finalVerdict === 'needs-revision' ? 'book-needs-revision' : 'book-review-unavailable';
                pauseOwned(reason); return snapshot();
                }
              }
            }
          }
        } else {
          if (this.store.adoptRecoveredBookReviewResult(lease, { unitId: progress.nextUnitId })) continue;
          const retrieval = this.store.retrieveBookReviewUnit(lease, { callId: randomUUID(), unitId: progress.nextUnitId });
          leafInput = this.store.prepareBookReviewLeaf(lease, retrieval.receipt.id);
          if (leafInput.unit.view === 'reader-sequential' && this.options.createReaderProvider) {
            readerInput = this.store.prepareBookReader(lease, retrieval.receipt.id);
            if (this.store.adoptRecoveredBookReviewResult(lease, { readerScopeId: readerInput.scopeId })) continue;
          }
        }
        const scope = planningInput ?? aggregateInput ?? sourceInput ?? issueInput;
        if (scope && this.store.adoptRecoveredBookReviewResult(lease, { scopeId: scope.scopeId })) continue;
        const requests = new Map<string, { ticket: BookReviewRequestTicket; binding: BookReviewRequestBinding; accountingClosed: boolean; outputClosed: boolean; closed: boolean }>();
        const request = (id: string) => { const value = requests.get(id); if (!value) throw new DomainError('BOOK_REVIEW_REQUEST_UNKNOWN', 'The callback belongs to another unit.'); return value; };
        const close = (id: string) => {
          const state = request(id);
          if (!state.closed && state.accountingClosed && state.outputClosed) { state.closed = true; this.store.closeBookReviewRequest(state.ticket); }
        };
        const hooks: BookReviewProviderHooks = {
          beforeRequest: async () => {
            signal.throwIfAborted();
            try {
              const admitted = readerInput
                ? this.store.beginBookReaderRequest(lease, { scopeId: readerInput.scopeId, metadata: this.options.metadata }) : planningInput
                ? this.store.beginBookRepairPlanningRequest(lease, { scopeId: planningInput.scopeId, metadata: this.options.metadata }) : aggregateInput
                ? this.store.beginBookAggregateReviewRequest(lease, { scopeId: aggregateInput.scopeId, metadata: this.options.metadata }) : sourceInput
                ? this.store.beginBookSourceReviewRequest(lease, { scopeId: sourceInput.scopeId, metadata: this.options.metadata }) : issueInput
                ? this.store.beginBookIssueReviewRequest(lease, { scopeId: issueInput.scopeId, metadata: this.options.metadata })
                : this.store.beginBookReviewRequest(lease, { readId: leafInput!.read.id, metadata: this.options.metadata });
              requests.set(admitted.request.id, { ticket: admitted.ticket, binding: admitted.request.binding, accountingClosed: false, outputClosed: false, closed: false });
              return admitted.request.id;
            } catch (error) { hostFailure = error; throw error; }
          },
          recordDelivery: async (id, packet, wire) => {
            const state = request(id); this.store.recordBookReviewDelivery(state.ticket, prepareBookReviewDelivery(state.binding, packet, wire));
          },
          receiveRaw: async (id, raw) => { this.store.recordReceivedBookReviewOutput(request(id).ticket, raw); },
          ...bookReviewInvocationAccounting(this.store, id => request(id).ticket),
          closeRequestAccounting: async id => { request(id).accountingClosed = true; close(id); },
          closeRequestOutput: async id => { request(id).outputClosed = true; close(id); },
        };
        if (readerInput) {
          const current = await this.options.createReaderProvider!(readerInput, hooks); provider = current;
          let result;
          try { result = await current.assess(readerInput, signal); }
          finally { await current.drain(); provider = undefined; }
          signal.throwIfAborted(); if (lost) throw lost; request(result.requestId);
          const saved = this.store.saveBookReaderResult(lease, result.requestId, result.submission);
          if (saved.submission.action === 'assess' && saved.submission.assessment.status === 'unavailable') {
            pauseOwned(materialImpact ? 'material-impact-unavailable' : 'review-unit-unavailable'); return snapshot();
          }
        } else if (planningInput) {
          const current = await this.options.createRepairPlanningProvider!(planningInput, hooks); provider = current;
          let result;
          try { result = await current.assess(planningInput, signal); }
          finally { await current.drain(); provider = undefined; }
          signal.throwIfAborted(); if (lost) throw lost; request(result.requestId);
          this.store.saveBookRepairPlanning(lease, result.requestId, result.submission);
        } else if (aggregateInput) {
          const current = await this.options.createAggregateProvider!(aggregateInput, hooks); provider = current;
          let result;
          try { result = await current.assess(aggregateInput, signal); }
          finally { await current.drain(); provider = undefined; }
          signal.throwIfAborted(); if (lost) throw lost; request(result.requestId);
          this.store.saveBookAggregateReview(lease, result.requestId, result.submission);
        } else if (sourceInput) {
          const current = await this.options.createSourceProvider!(sourceInput, hooks); provider = current;
          let result;
          try { result = await current.assess(sourceInput, signal); }
          finally { await current.drain(); provider = undefined; }
          signal.throwIfAborted(); if (lost) throw lost; request(result.requestId);
          this.store.saveBookSourceReview(lease, result.requestId, result.submission);
        } else if (issueInput) {
          const current = await this.options.createIssueProvider!(issueInput, hooks); provider = current;
          let result;
          try { result = await current.assess(issueInput, signal); }
          finally { await current.drain(); provider = undefined; }
          signal.throwIfAborted(); if (lost) throw lost; request(result.requestId);
          this.store.saveBookIssueReview(lease, result.requestId, result.submission);
        } else {
          const current = await this.options.createProvider(leafInput!, hooks); provider = current;
          let result;
          try { result = await current.assess(leafInput!, signal); }
          finally { await current.drain?.(); provider = undefined; }
          signal.throwIfAborted(); if (lost) throw lost;
          // The provider cannot select another request, past raw output, or a different source unit.
          request(result.requestId);
          const saved = this.store.saveBookReviewAssessment(lease, result.requestId, result.submission);
          if (saved.assessment.status === 'unavailable') { pauseOwned(materialImpact ? 'material-impact-unavailable' : 'review-unit-unavailable'); return snapshot(); }
        }
      }
    } catch (error) {
      await provider?.drain?.(); provider = undefined;
      const failure = lost ?? hostFailure ?? error;
      pauseOwned(pauseReason(failure, caller.aborted, hostFailure !== undefined && failure === hostFailure));
      return snapshot();
    } finally { clearInterval(timer); stop.abort(); this.active = false; }
  }
}
