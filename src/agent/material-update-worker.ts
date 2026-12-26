import { DomainError } from '../core/domain.js';
import { validateModelMetadata, type ModelRequestMetadata } from '../core/model-usage.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import { prepareMaterialUpdateDelivery } from '../creation/material-update-admission.js';
import type { MaterialUpdateStoreApi } from '../creation/material-update-store-api.js';
import type { MaterialUpdateExpectation, MaterialUpdateProgress, MaterialUpdateRequestBinding,
  MaterialUpdateRequestTicket, MaterialUpdateScope, MaterialUpdateTask } from '../creation/material-update-task-types.js';
import type { MaterialUpdateProviderHooks, MaterialUpdateSubmissionValidator } from './material-update-provider.js';

export interface MaterialUpdateProvider {
  assess(scope: MaterialUpdateScope, signal: AbortSignal): Promise<{ requestId: string; submission: unknown }>;
  drain(): Promise<void>;
}
export interface MaterialUpdateWorkerOptions {
  metadata: ModelRequestMetadata;
  createProvider(scope: MaterialUpdateScope, hooks: MaterialUpdateProviderHooks,
    validateSubmission: MaterialUpdateSubmissionValidator,
    preparation?: { supportsVision: boolean }): MaterialUpdateProvider | Promise<MaterialUpdateProvider>;
  /** New-request eligibility only; never used for saved-result recovery. */
  prepareRequest?(signal: AbortSignal): Promise<{ supportsVision: boolean }>;
  /** Local snapshot/lifecycle checks only; must not look up accounts or secrets. */
  assertConnectionCurrent?(): void | Promise<void>;
  leaseMs?: number;
}
export interface MaterialUpdateWorkerResult { task: MaterialUpdateTask; progress: MaterialUpdateProgress }
const code = (error: unknown): string => error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
const ownershipErrors = new Set(['MATERIAL_UPDATE_LEASE_LOST', 'MATERIAL_UPDATE_SOURCE_CHANGED', 'MATERIAL_UPDATE_RESTORED',
  'MATERIAL_UPDATE_TERMINAL', 'PROJECT_ARCHIVED']);
export function materialUpdateCleanupFailed(error: unknown): boolean {
  return ['PERSISTENCE_ERROR', 'SESSION_DRAIN_FAILED'].includes(code(error));
}

/** Executes one independent candidate task; no writing job or formal design is created here. */
export class MaterialUpdateWorker {
  private active = false;
  private readonly metadata: ModelRequestMetadata;
  constructor(private readonly store: MaterialUpdateStoreApi, private readonly options: MaterialUpdateWorkerOptions) {
    validateModelMetadata(options.metadata); this.metadata = structuredClone(options.metadata);
    const leaseMs = options.leaseMs ?? 60_000;
    if (!this.metadata.billing || typeof options.createProvider !== 'function' || !Number.isSafeInteger(leaseMs)
      || leaseMs < 1000 || leaseMs > 3_600_000) throw new DomainError('INVALID_INPUT', 'Provide a bounded lease and a billed material-update provider.');
  }
  async run(projectId: string, taskId: string, caller: AbortSignal, expected?: MaterialUpdateExpectation,
    assertConnectionCurrent?: () => void | Promise<void>): Promise<MaterialUpdateWorkerResult> {
    if (this.active) throw new DomainError('MATERIAL_UPDATE_BUSY', 'This worker already owns a task.');
    caller.throwIfAborted();
    const task = this.store.getMaterialUpdateTask(projectId, taskId);
    if (task.connectionId !== this.metadata.connectionId) throw new DomainError('MATERIAL_UPDATE_CONNECTION_REQUIRED', 'The selected task connection differs.');
    const leaseMs = this.options.leaseMs ?? 60_000;
    const lease = this.store.claimMaterialUpdateTask(projectId, taskId, leaseMs, expected);
    this.active = true;
    const stop = new AbortController(), signal = AbortSignal.any([caller, stop.signal]);
    let lost: unknown, admissionFailure: unknown, durabilityFailure: Error | undefined;
    const checkConnection = async () => { await assertConnectionCurrent?.(); await this.options.assertConnectionCurrent?.(); };
    const persist = <T>(operation: () => T): T => {
      try { return operation(); }
      catch (error) {
        durabilityFailure ??= new DomainError('PERSISTENCE_ERROR', 'Material-update output or accounting persistence is unconfirmed.');
        stop.abort(); throw error;
      }
    };
    const beat = () => {
      if (signal.aborted) return;
      try { this.store.heartbeatMaterialUpdateTask(lease, leaseMs); }
      catch (error) { lost = error; stop.abort(); }
    };
    const timer = setInterval(beat, Math.max(100, Math.floor(leaseMs / 3))); timer.unref?.();
    const snapshot = (): MaterialUpdateWorkerResult => ({ task: this.store.getMaterialUpdateTask(projectId, taskId),
      progress: this.store.getMaterialUpdateProgress(projectId, taskId) });
    const pause = (reason: string) => {
      try { this.store.pauseOwnedMaterialUpdateTask(lease, reason); }
      catch (error) { if (!ownershipErrors.has(code(error))) throw new DomainError('PERSISTENCE_ERROR', 'Material-update pause could not be confirmed.'); }
    };
    try {
      for (;;) {
        signal.throwIfAborted(); await checkConnection(); signal.throwIfAborted(); beat(); if (lost) throw lost;
        const scope = this.store.prepareMaterialUpdateWork(lease);
        if (!scope) return snapshot();
        const recovered = this.store.getRecoverableMaterialUpdateRequest(lease, scope.id);
        if (recovered) {
          this.store.adoptMaterialUpdateResult(lease, recovered.request.id, recovered.submission);
          await new Promise<void>(resolve => setImmediate(resolve)); continue;
        }
        // No login/runtime is needed merely to discover an exhausted durable budget.
        const progress = this.store.getMaterialUpdateProgress(projectId, taskId), usage = progress.usage, budget = task.policy.budget;
        if (usage.pendingRequests) throw new DomainError('MATERIAL_UPDATE_PREVIOUS_REQUEST_UNRESOLVED', 'A prior request is still unresolved.');
        if (budget.unknownUsagePolicy === 'stop' && usage.unknownRequests) throw new DomainError('MODEL_USAGE_UNKNOWN', 'Prior usage must be resolved first.');
        if (usage.totalRequests >= budget.maxRequests || budget.maxTotalTokens !== undefined
          && usage.knownInputTokens + usage.knownOutputTokens >= budget.maxTotalTokens)
          throw new DomainError('MODEL_BUDGET_EXCEEDED', 'The fixed task budget is exhausted.');
        await checkConnection(); signal.throwIfAborted();
        const preparation = await this.options.prepareRequest?.(signal);
        await checkConnection(); signal.throwIfAborted();
        const requests = new Map<string, { ticket: MaterialUpdateRequestTicket; binding: MaterialUpdateRequestBinding;
          accountingClosed: boolean; outputClosed: boolean; closeAttempted: boolean; closed: boolean }>();
        const request = (id: string) => {
          const value = requests.get(id);
          if (!value) throw new DomainError('MATERIAL_UPDATE_REQUEST_MISMATCH', 'The callback belongs to another scope.');
          return value;
        };
        const close = (id: string) => {
          const current = request(id);
          if (!current.closed && current.accountingClosed && current.outputClosed) {
            if (current.closeAttempted) throw durabilityFailure ?? new DomainError('PERSISTENCE_ERROR', 'Request closure was already attempted.');
            current.closeAttempted = true;
            persist(() => this.store.closeMaterialUpdateRequest(current.ticket)); current.closed = true;
          }
        };
        const hooks: MaterialUpdateProviderHooks = {
          beforeRequest: async () => {
            try {
              signal.throwIfAborted(); await checkConnection(); signal.throwIfAborted();
              const admitted = this.store.beginMaterialUpdateRequest(lease, { scopeId: scope.id, metadata: this.metadata });
              requests.set(admitted.request.id, { ticket: admitted.ticket, binding: admitted.request.binding,
                accountingClosed: false, outputClosed: false, closeAttempted: false, closed: false });
              return admitted.request.id;
            } catch (error) { admissionFailure = error; throw error; }
          },
          recordDelivery: async (id, packet, actual) => {
            const current = request(id);
            if (hashNarrativeValue(packet) !== hashNarrativeValue(current.binding.packet))
              throw new DomainError('MATERIAL_UPDATE_DELIVERY_INVALID', 'The packet belongs to another request.');
            const capability = prepareMaterialUpdateDelivery(current.binding, actual);
            persist(() => this.store.recordMaterialUpdateDelivery(current.ticket, capability));
          },
          receiveRaw: async (id, raw) => { persist(() => this.store.recordReceivedMaterialUpdateOutput(request(id).ticket, raw)); },
          afterRequest: async (id, outcome) => { persist(() => this.store.settleMaterialUpdateRequest(request(id).ticket, outcome)); },
          observeBilling: async (id, observation) => { persist(() => this.store.observeMaterialUpdateRequest(request(id).ticket, observation)); },
          closeRequestAccounting: async id => { request(id).accountingClosed = true; close(id); },
          closeRequestOutput: async id => { request(id).outputClosed = true; close(id); },
        };
        const validateSubmission: MaterialUpdateSubmissionValidator = (bound, value) => {
          if (hashNarrativeValue(bound) !== hashNarrativeValue(scope)) throw new DomainError('MATERIAL_UPDATE_WORK_CHANGED', 'The provider changed its fixed scope.');
          return this.store.validateMaterialUpdateSubmission(lease, scope.id, value);
        };
        const current = await this.options.createProvider(scope, hooks, validateSubmission, preparation);
        let result: { requestId: string; submission: unknown };
        try { result = await current.assess(scope, signal); }
        finally {
          try { await current.drain(); }
          catch { throw new DomainError('SESSION_DRAIN_FAILED', 'Material-update transport cleanup is unconfirmed.'); }
          if ([...requests.values()].some(value => !value.closed)) throw new DomainError('SESSION_DRAIN_FAILED', 'Material-update request closure is unconfirmed.');
        }
        if (durabilityFailure) throw durabilityFailure;
        signal.throwIfAborted(); if (lost) throw lost;
        request(result.requestId);
        this.store.adoptMaterialUpdateResult(lease, result.requestId, result.submission);
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    } catch (error) {
      const drainFailed = materialUpdateCleanupFailed(error);
      const failure = durabilityFailure ?? lost ?? admissionFailure ?? error;
      pause(durabilityFailure || drainFailed ? 'material-update-accounting-unavailable'
        : caller.aborted ? 'material-update-interrupted' : code(failure) || 'material-update-provider-failed');
      if (durabilityFailure) throw durabilityFailure;
      if (drainFailed) throw new DomainError('SESSION_DRAIN_FAILED', 'Material-update cleanup or accounting is unconfirmed.');
      if (lost && !ownershipErrors.has(code(lost))) throw new DomainError('PERSISTENCE_ERROR', 'Material-update lease renewal failed.');
      return snapshot();
    } finally { clearInterval(timer); stop.abort(); this.active = false; }
  }
}
