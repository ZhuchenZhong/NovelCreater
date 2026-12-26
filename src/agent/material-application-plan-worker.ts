import { DomainError } from '../core/domain.js';
import { validateModelMetadata, type ModelRequestMetadata } from '../core/model-usage.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { prepareMaterialApplicationPlanDelivery } from './material-application-plan-wire.js';
import type { MaterialApplicationPlanStoreApi } from '../creation/material-application-plan-store-api.js';
import type { MaterialApplication } from '../creation/material-application-types.js';
import type { MaterialApplicationPlanExpectation, MaterialApplicationPlanProgress, MaterialApplicationPlanRequestBinding,
  MaterialApplicationPlanRequestTicket, MaterialApplicationPlanScope } from '../creation/material-application-plan-types.js';
import type { MaterialApplicationPlanProviderHooks, MaterialApplicationPlanSubmissionValidator } from './material-application-plan-provider.js';

export interface MaterialApplicationPlanProvider {
  assess(scope: MaterialApplicationPlanScope, signal: AbortSignal): Promise<{ requestId: string; submission: unknown }>;
  drain(): Promise<void>;
}
export interface MaterialApplicationPlanWorkerOptions {
  metadata: ModelRequestMetadata;
  createProvider(scope: MaterialApplicationPlanScope, hooks: MaterialApplicationPlanProviderHooks,
    validateSubmission: MaterialApplicationPlanSubmissionValidator,
    assertConnectionCurrent: () => void | Promise<void>,
    preparation?: { supportsVision: boolean }): MaterialApplicationPlanProvider | Promise<MaterialApplicationPlanProvider>;
  /** New-request eligibility only; never used for saved-result recovery. */
  prepareRequest?(signal: AbortSignal): Promise<{ supportsVision: boolean }>;
  /** Local snapshot/lifecycle checks only; must not look up accounts or secrets. */
  assertConnectionCurrent?(): void | Promise<void>;
  leaseMs?: number;
}
export interface MaterialApplicationPlanWorkerResult { application: MaterialApplication; progress: MaterialApplicationPlanProgress }
export interface MaterialApplicationPlanWorkerControl {
  expected: MaterialApplicationPlanExpectation;
  /** Synchronous ownership handoff before work starts; never exposes the lease token. */
  onClaim?(owner: MaterialApplicationPlanExpectation): void;
}
const code = (error: unknown): string => error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
const ownershipErrors = new Set(['MATERIAL_APPLICATION_PLAN_LEASE_LOST', 'MATERIAL_APPLICATION_SOURCE_CHANGED', 'MATERIAL_APPLICATION_RESTORED',
  'MATERIAL_APPLICATION_NOT_RUNNING', 'MATERIAL_APPLICATION_OWNER_CHANGED', 'MATERIAL_APPLICATION_PARENT_NOT_READY', 'PROJECT_ARCHIVED']);
export function materialApplicationPlanCleanupFailed(error: unknown): boolean {
  return ['PERSISTENCE_ERROR', 'SESSION_DRAIN_FAILED'].includes(code(error));
}

/** Runs the application's durable planning scopes. A private planning checkpoint
 * does not activate the candidate design, publish prose or resolve review issues. */
export class MaterialApplicationPlanWorker {
  private active = false;
  private readonly metadata: ModelRequestMetadata;
  constructor(private readonly store: MaterialApplicationPlanStoreApi, private readonly options: MaterialApplicationPlanWorkerOptions) {
    validateModelMetadata(options.metadata); this.metadata = structuredClone(options.metadata);
    const leaseMs = options.leaseMs ?? 60_000;
    if (!this.metadata.billing || typeof options.createProvider !== 'function' || !Number.isSafeInteger(leaseMs)
      || leaseMs < 1000 || leaseMs > 3_600_000) throw new DomainError('INVALID_INPUT', 'Provide a bounded lease and a billed material-application-plan provider.');
  }
  async run(projectId: string, applicationId: string, caller: AbortSignal,
    assertConnectionCurrent?: () => void | Promise<void>, control?: MaterialApplicationPlanWorkerControl): Promise<MaterialApplicationPlanWorkerResult> {
    if (this.active) throw new DomainError('MATERIAL_APPLICATION_PLAN_BUSY', 'This worker already owns a task.');
    caller.throwIfAborted();
    const application = this.store.getMaterialApplication(projectId, applicationId);
    if (application.header.parent.connectionId !== this.metadata.connectionId) throw new DomainError('MATERIAL_APPLICATION_PLAN_CONNECTION_REQUIRED', 'The selected task connection differs.');
    const leaseMs = this.options.leaseMs ?? 60_000;
    const lease = this.store.claimMaterialApplicationPlan(projectId, applicationId, leaseMs, control?.expected);
    this.active = true;
    const stop = new AbortController(), signal = AbortSignal.any([caller, stop.signal]);
    let lost: unknown, admissionFailure: unknown, durabilityFailure: Error | undefined;
    const checkConnection = async () => { await assertConnectionCurrent?.(); await this.options.assertConnectionCurrent?.(); };
    const persist = <T>(operation: () => T): T => {
      try { return operation(); }
      catch (error) {
        durabilityFailure ??= new DomainError('PERSISTENCE_ERROR', 'Application planning output or accounting persistence is unconfirmed.');
        stop.abort(); throw error;
      }
    };
    const beat = () => {
      if (signal.aborted) return;
      try { this.store.heartbeatMaterialApplicationPlan(lease, leaseMs); }
      catch (error) { lost = error; stop.abort(); }
    };
    const timer = setInterval(beat, Math.max(100, Math.floor(leaseMs / 3))); timer.unref?.();
    const snapshot = (): MaterialApplicationPlanWorkerResult => ({ application: this.store.getMaterialApplication(projectId, applicationId),
      progress: this.store.getMaterialApplicationPlanProgress(projectId, applicationId) });
    const pause = (reason: string) => {
      try { this.store.pauseOwnedMaterialApplicationPlan(lease, reason); }
      catch (error) { if (!ownershipErrors.has(code(error))) throw new DomainError('PERSISTENCE_ERROR', 'Application planning pause could not be confirmed.'); }
    };
    try {
      control?.onClaim?.({ fence: lease.fence, restorationGeneration: lease.restorationGeneration });
      for (;;) {
        signal.throwIfAborted(); await checkConnection(); signal.throwIfAborted(); beat(); if (lost) throw lost;
        const scope = this.store.prepareMaterialApplicationPlan(lease);
        if (!scope) return snapshot();
        const recovered = this.store.getMaterialApplicationPlanRecoverableResult(lease, scope.id);
        if (recovered) {
          this.store.adoptMaterialApplicationPlan(lease, scope.id, recovered.request.id, recovered.submission);
          await new Promise<void>(resolve => setImmediate(resolve)); continue;
        }
        // No login/runtime is needed merely to discover an exhausted durable budget.
        const progress = this.store.getMaterialApplicationPlanProgress(projectId, applicationId), usage = progress.usage, budget = application.header.parent.policy.budget;
        if (usage.pendingRequests) throw new DomainError('MATERIAL_APPLICATION_PLAN_PREVIOUS_REQUEST_UNRESOLVED', 'A prior request is still unresolved.');
        if (budget.unknownUsagePolicy === 'stop' && usage.unknownRequests) throw new DomainError('MODEL_USAGE_UNKNOWN', 'Prior usage must be resolved first.');
        if (usage.totalRequests >= budget.maxRequests || budget.maxTotalTokens !== undefined
          && usage.knownInputTokens + usage.knownOutputTokens >= budget.maxTotalTokens)
          throw new DomainError('MODEL_BUDGET_EXCEEDED', 'The fixed task budget is exhausted.');
        await checkConnection(); signal.throwIfAborted();
        const preparation = await this.options.prepareRequest?.(signal);
        await checkConnection(); signal.throwIfAborted();
        const requests = new Map<string, { ticket: MaterialApplicationPlanRequestTicket; binding: MaterialApplicationPlanRequestBinding;
          accountingClosed: boolean; outputClosed: boolean; closeAttempted: boolean; closed: boolean }>();
        const request = (id: string) => {
          const value = requests.get(id);
          if (!value) throw new DomainError('MATERIAL_APPLICATION_PLAN_REQUEST_MISMATCH', 'The callback belongs to another scope.');
          return value;
        };
        const close = (id: string) => {
          const current = request(id);
          if (!current.closed && current.accountingClosed && current.outputClosed) {
            if (current.closeAttempted) throw durabilityFailure ?? new DomainError('PERSISTENCE_ERROR', 'Request closure was already attempted.');
            current.closeAttempted = true;
            persist(() => this.store.closeMaterialApplicationPlanRequest(current.ticket)); current.closed = true;
          }
        };
        const hooks: MaterialApplicationPlanProviderHooks = {
          beforeRequest: async () => {
            try {
              signal.throwIfAborted(); await checkConnection(); signal.throwIfAborted();
              const admitted = this.store.beginMaterialApplicationPlanRequest(lease, scope.id, this.metadata);
              requests.set(admitted.request.id, { ticket: admitted.ticket, binding: admitted.request.binding,
                accountingClosed: false, outputClosed: false, closeAttempted: false, closed: false });
              return admitted.request.id;
            } catch (error) { admissionFailure = error; throw error; }
          },
          recordDelivery: async (id, packet, actual) => {
            const current = request(id);
            if (hashNarrativeValue(packet) !== hashNarrativeValue(current.binding.packet))
              throw new DomainError('MATERIAL_APPLICATION_PLAN_DELIVERY_INVALID', 'The packet belongs to another request.');
            const capability = prepareMaterialApplicationPlanDelivery(current.binding, actual);
            persist(() => this.store.recordMaterialApplicationPlanDelivery(current.ticket, capability));
          },
          receiveRaw: async (id, raw) => { persist(() => this.store.recordMaterialApplicationPlanReceivedOutput(request(id).ticket, raw)); },
          afterRequest: async (id, outcome) => { persist(() => this.store.settleMaterialApplicationPlanRequest(request(id).ticket, outcome)); },
          observeBilling: async (id, observation) => { persist(() => this.store.observeMaterialApplicationPlanRequest(request(id).ticket, observation)); },
          closeRequestAccounting: async id => { request(id).accountingClosed = true; close(id); },
          closeRequestOutput: async id => { request(id).outputClosed = true; close(id); },
        };
        const validateSubmission: MaterialApplicationPlanSubmissionValidator = (bound, value) => {
          if (hashNarrativeValue(bound) !== hashNarrativeValue(scope)) throw new DomainError('MATERIAL_APPLICATION_PLAN_WORK_CHANGED', 'The provider changed its fixed scope.');
          return this.store.validateMaterialApplicationPlanSubmission(lease, scope.id, value);
        };
        const current = await this.options.createProvider(scope, hooks, validateSubmission, checkConnection, preparation);
        let result: { requestId: string; submission: unknown };
        try { result = await current.assess(scope, signal); }
        finally {
          try { await current.drain(); }
          catch { throw new DomainError('SESSION_DRAIN_FAILED', 'Application planning transport cleanup is unconfirmed.'); }
          if ([...requests.values()].some(value => !value.closed)) throw new DomainError('SESSION_DRAIN_FAILED', 'Application planning request closure is unconfirmed.');
        }
        if (durabilityFailure) throw durabilityFailure;
        signal.throwIfAborted(); if (lost) throw lost;
        request(result.requestId);
        this.store.adoptMaterialApplicationPlan(lease, scope.id, result.requestId, result.submission);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    } catch (error) {
      const drainFailed = materialApplicationPlanCleanupFailed(error);
      const failure = durabilityFailure ?? lost ?? admissionFailure ?? error;
      pause(durabilityFailure || drainFailed ? 'material-application-plan-accounting-unavailable'
        : caller.aborted ? 'material-application-plan-interrupted' : code(failure) || 'material-application-plan-provider-failed');
      if (durabilityFailure) throw durabilityFailure;
      if (drainFailed) throw new DomainError('SESSION_DRAIN_FAILED', 'Application planning cleanup or accounting is unconfirmed.');
      if (lost && !ownershipErrors.has(code(lost))) throw new DomainError('PERSISTENCE_ERROR', 'Application planning lease renewal failed.');
      return snapshot();
    } finally { clearInterval(timer); stop.abort(); this.active = false; }
  }
}
