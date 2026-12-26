import { DomainError } from '../core/domain.js';
import { validateModelMetadata, type ModelRequestMetadata } from '../core/model-usage.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { prepareStructurePlanDelivery } from './structure-plan-wire.js';
import type { StructurePlanStoreApi } from '../narrative/structure-plan-store-api.js';
import type { StructurePlanExpectation, StructurePlanProgress, StructurePlanRequestBinding,
  StructurePlanRequestTicket, StructurePlanScope, StructurePlanTask } from '../narrative/structure-plan-types.js';
import type { StructurePlanProviderHooks, StructurePlanSubmissionValidator } from './structure-plan-provider.js';

export interface StructurePlanProvider {
  assess(scope: StructurePlanScope, signal: AbortSignal): Promise<{ requestId: string; submission: unknown }>;
  drain(): Promise<void>;
}
export interface StructurePlanWorkerOptions {
  metadata: ModelRequestMetadata;
  createProvider(scope: StructurePlanScope, hooks: StructurePlanProviderHooks,
    validateSubmission: StructurePlanSubmissionValidator,
    assertConnectionCurrent: () => void | Promise<void>,
    preparation?: { supportsVision: boolean }): StructurePlanProvider | Promise<StructurePlanProvider>;
  /** New-request eligibility only; never used for saved-result recovery. */
  prepareRequest?(signal: AbortSignal): Promise<{ supportsVision: boolean }>;
  /** Local snapshot/lifecycle checks only; must not look up accounts or secrets. */
  assertConnectionCurrent?(): void | Promise<void>;
  leaseMs?: number;
}
export interface StructurePlanWorkerResult { task: StructurePlanTask; progress: StructurePlanProgress }
export interface StructurePlanWorkerControl {
  signal: AbortSignal;
  expected?: StructurePlanExpectation;
  /** Synchronous ownership handoff before work starts; never exposes the lease token. */
  onClaim?(owner: StructurePlanExpectation): void;
}
const code = (error: unknown): string => error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
const ownershipErrors = new Set(['STRUCTURE_PLAN_LEASE_LOST', 'STRUCTURE_PLAN_SOURCE_CHANGED', 'STRUCTURE_PLAN_RESTORED',
  'STRUCTURE_PLAN_NOT_RUNNING', 'STRUCTURE_PLAN_OWNER_CHANGED', 'STRUCTURE_PLAN_NOT_READY', 'PROJECT_ARCHIVED']);
export function structurePlanCleanupFailed(error: unknown): boolean {
  return ['PERSISTENCE_ERROR', 'SESSION_DRAIN_FAILED'].includes(code(error));
}

/** Runs durable structural planning scopes. A ready checkpoint does not itself
 * launch a writer or publish manuscript changes; the parent runner owns handoff. */
export class StructurePlanWorker {
  private active = false;
  private readonly metadata: ModelRequestMetadata;
  constructor(private readonly store: StructurePlanStoreApi, private readonly options: StructurePlanWorkerOptions) {
    validateModelMetadata(options.metadata); this.metadata = structuredClone(options.metadata);
    const leaseMs = options.leaseMs ?? 60_000;
    if (!this.metadata.billing || typeof options.createProvider !== 'function' || !Number.isSafeInteger(leaseMs)
      || leaseMs < 1000 || leaseMs > 3_600_000) throw new DomainError('INVALID_INPUT', 'Provide a bounded lease and a billed structure-plan provider.');
  }
  async run(projectId: string, taskId: string, control: StructurePlanWorkerControl): Promise<StructurePlanWorkerResult> {
    if (this.active) throw new DomainError('STRUCTURE_PLAN_BUSY', 'This worker already owns a task.');
    const caller = control.signal; caller.throwIfAborted();
    const task = this.store.getStructurePlan(projectId, taskId);
    if (task.input.connectionId !== this.metadata.connectionId) throw new DomainError('STRUCTURE_PLAN_CONNECTION_REQUIRED', 'The selected task connection differs.');
    const leaseMs = this.options.leaseMs ?? 60_000;
    const lease = this.store.claimStructurePlan(projectId, taskId, leaseMs, control?.expected);
    this.active = true;
    const stop = new AbortController(), signal = AbortSignal.any([caller, stop.signal]);
    let lost: unknown, admissionFailure: unknown, durabilityFailure: Error | undefined;
    const checkConnection = async () => { await this.options.assertConnectionCurrent?.(); };
    const persist = <T>(operation: () => T): T => {
      try { return operation(); }
      catch (error) {
        durabilityFailure ??= new DomainError('PERSISTENCE_ERROR', 'Structure planning output or accounting persistence is unconfirmed.');
        stop.abort(); throw error;
      }
    };
    const beat = () => {
      if (signal.aborted) return;
      try { this.store.heartbeatStructurePlan(lease, leaseMs); }
      catch (error) { lost = error; stop.abort(); }
    };
    const timer = setInterval(beat, Math.max(100, Math.floor(leaseMs / 3))); timer.unref?.();
    const snapshot = (): StructurePlanWorkerResult => ({ task: this.store.getStructurePlan(projectId, taskId),
      progress: this.store.getStructurePlanProgress(projectId, taskId) });
    const pause = (reason: string) => {
      try { this.store.pauseOwnedStructurePlan(lease, reason); }
      catch (error) { if (!ownershipErrors.has(code(error))) throw new DomainError('PERSISTENCE_ERROR', 'Structure planning pause could not be confirmed.'); }
    };
    try {
      control?.onClaim?.({ fence: lease.fence, restorationGeneration: lease.restorationGeneration });
      for (;;) {
        signal.throwIfAborted(); await checkConnection(); signal.throwIfAborted(); beat(); if (lost) throw lost;
        const scope = this.store.prepareStructurePlan(lease);
        if (!scope) return snapshot();
        const recovered = this.store.getStructurePlanRecoverableResult(lease, scope.id);
        if (recovered) {
          this.store.adoptStructurePlan(lease, scope.id, recovered.request.id, recovered.submission);
          await new Promise<void>(resolve => setImmediate(resolve)); continue;
        }
        // No login/runtime is needed merely to discover an exhausted durable budget.
        const progress = this.store.getStructurePlanProgress(projectId, taskId), usage = progress.usage, budget = task.input.budget;
        if (usage.pendingRequests) throw new DomainError('STRUCTURE_PLAN_PREVIOUS_REQUEST_UNRESOLVED', 'A prior request is still unresolved.');
        if (budget.unknownUsagePolicy === 'stop' && usage.unknownRequests) throw new DomainError('MODEL_USAGE_UNKNOWN', 'Prior usage must be resolved first.');
        if (usage.totalRequests >= budget.maxRequests || budget.maxTotalTokens !== undefined
          && usage.knownInputTokens + usage.knownOutputTokens >= budget.maxTotalTokens)
          throw new DomainError('MODEL_BUDGET_EXCEEDED', 'The fixed task budget is exhausted.');
        await checkConnection(); signal.throwIfAborted();
        const preparation = await this.options.prepareRequest?.(signal);
        await checkConnection(); signal.throwIfAborted();
        const requests = new Map<string, { ticket: StructurePlanRequestTicket; binding: StructurePlanRequestBinding;
          accountingClosed: boolean; outputClosed: boolean; closeAttempted: boolean; closed: boolean }>();
        const request = (id: string) => {
          const value = requests.get(id);
          if (!value) throw new DomainError('STRUCTURE_PLAN_REQUEST_MISMATCH', 'The callback belongs to another scope.');
          return value;
        };
        const close = (id: string) => {
          const current = request(id);
          if (!current.closed && current.accountingClosed && current.outputClosed) {
            if (current.closeAttempted) throw durabilityFailure ?? new DomainError('PERSISTENCE_ERROR', 'Request closure was already attempted.');
            current.closeAttempted = true;
            persist(() => this.store.closeStructurePlanRequest(current.ticket)); current.closed = true;
          }
        };
        const hooks: StructurePlanProviderHooks = {
          beforeRequest: async () => {
            try {
              signal.throwIfAborted(); await checkConnection(); signal.throwIfAborted();
              const admitted = this.store.beginStructurePlanRequest(lease, scope.id, this.metadata);
              requests.set(admitted.request.id, { ticket: admitted.ticket, binding: admitted.request.binding,
                accountingClosed: false, outputClosed: false, closeAttempted: false, closed: false });
              return admitted.request.id;
            } catch (error) { admissionFailure = error; throw error; }
          },
          recordDelivery: async (id, packet, actual) => {
            const current = request(id);
            if (hashNarrativeValue(packet) !== hashNarrativeValue(current.binding.packet))
              throw new DomainError('STRUCTURE_PLAN_DELIVERY_INVALID', 'The packet belongs to another request.');
            const capability = prepareStructurePlanDelivery(current.binding, actual);
            persist(() => this.store.recordStructurePlanDelivery(current.ticket, capability));
          },
          receiveRaw: async (id, raw) => { persist(() => this.store.recordStructurePlanReceivedOutput(request(id).ticket, raw)); },
          afterRequest: async (id, outcome) => { persist(() => this.store.settleStructurePlanRequest(request(id).ticket, outcome)); },
          observeBilling: async (id, observation) => { persist(() => this.store.observeStructurePlanRequest(request(id).ticket, observation)); },
          closeRequestAccounting: async id => { request(id).accountingClosed = true; close(id); },
          closeRequestOutput: async id => { request(id).outputClosed = true; close(id); },
        };
        const validateSubmission: StructurePlanSubmissionValidator = (bound, value) => {
          if (hashNarrativeValue(bound) !== hashNarrativeValue(scope)) throw new DomainError('STRUCTURE_PLAN_WORK_CHANGED', 'The provider changed its fixed scope.');
          return this.store.validateStructurePlanSubmission(lease, scope.id, value);
        };
        const current = await this.options.createProvider(scope, hooks, validateSubmission, checkConnection, preparation);
        let result: { requestId: string; submission: unknown };
        try { result = await current.assess(scope, signal); }
        finally {
          try { await current.drain(); }
          catch { throw new DomainError('SESSION_DRAIN_FAILED', 'Structure planning transport cleanup is unconfirmed.'); }
          if ([...requests.values()].some(value => !value.closed)) throw new DomainError('SESSION_DRAIN_FAILED', 'Structure planning request closure is unconfirmed.');
        }
        if (durabilityFailure) throw durabilityFailure;
        signal.throwIfAborted(); if (lost) throw lost;
        request(result.requestId);
        this.store.adoptStructurePlan(lease, scope.id, result.requestId, result.submission);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    } catch (error) {
      const drainFailed = structurePlanCleanupFailed(error);
      const failure = durabilityFailure ?? lost ?? admissionFailure ?? error;
      pause(durabilityFailure || drainFailed ? 'structure-plan-accounting-unavailable'
        : caller.aborted ? 'structure-plan-interrupted' : code(failure) || 'structure-plan-provider-failed');
      if (durabilityFailure) throw durabilityFailure;
      if (drainFailed) throw new DomainError('SESSION_DRAIN_FAILED', 'Structure planning cleanup or accounting is unconfirmed.');
      if (lost && !ownershipErrors.has(code(lost))) throw new DomainError('PERSISTENCE_ERROR', 'Structure planning lease renewal failed.');
      return snapshot();
    } finally { clearInterval(timer); stop.abort(); this.active = false; }
  }
}
