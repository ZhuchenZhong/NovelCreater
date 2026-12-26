import type { ModelRequestOutcome } from '../core/model-usage.js';
import type { BillingObservationInput } from '../billing/types.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { Lease } from '../core/types.js';
import type { BookReviewRequestTicket } from '../book-closure/execution-types.js';
import type { ImageRequestTicket, ImageObservation } from '../images/types.js';

/** Engine-facing accounting. Providers supply observed usage; business code
 * supplies only durable ownership and admission. No prompt or prose is logged. */
export interface ModelInvocationHooks<Preparation = undefined, Observation = BillingObservationInput> {
  beforeRequest(preparation?: Preparation): Promise<string>;
  afterRequest(id: string, outcome: ModelRequestOutcome): Promise<void>;
  observeBilling?(id: string, observation: Observation): Promise<void>;
  closeRequestAccounting?(id: string): Promise<void>;
}

export function bindModelInvocationHooks<Preparation, Observation>(hooks: ModelInvocationHooks<Preparation, Observation>): ModelInvocationHooks<Preparation, Observation> {
  return { beforeRequest: hooks.beforeRequest.bind(hooks), afterRequest: hooks.afterRequest.bind(hooks),
    ...(hooks.observeBilling ? { observeBilling: hooks.observeBilling.bind(hooks) } : {}),
    ...(hooks.closeRequestAccounting ? { closeRequestAccounting: hooks.closeRequestAccounting.bind(hooks) } : {}) };
}

/** One actual provider request, including a failed/cancelled attempt. A retry
 * gets a fresh observer and admission. No turn/message counters are added. */
export class ModelInvocationObserver<Preparation = undefined, Observation = BillingObservationInput> {
  readonly #hooks: ModelInvocationHooks<Preparation, Observation>;
  #id: string | undefined;
  #admission: Promise<string> | undefined;
  #writes = Promise.resolve();
  #settlement: Promise<void> | undefined;
  #closing: Promise<void> | undefined;
  #failed = false;
  #failure: unknown;
  constructor(hooks: ModelInvocationHooks<Preparation, Observation>) {
    this.#hooks = bindModelInvocationHooks(hooks);
  }
  get id() { return this.#id; }
  #remember(error: unknown) { if (!this.#failed) { this.#failed = true; this.#failure = error; } }
  #assertHealthy() { if (this.#failed) throw this.#failure; }
  #requestId() { if (this.#id === undefined) throw new Error('MODEL_OBSERVATION_NOT_ADMITTED'); return this.#id; }
  reserve(preparation?: Preparation): Promise<string> {
    if (this.#admission) return Promise.reject(new Error('MODEL_OBSERVATION_ALREADY_ADMITTED'));
    this.#admission = (async () => {
      const id = await this.#hooks.beforeRequest(preparation);
      if (typeof id !== 'string' || !id.trim() || /[\u0000-\u001f\u007f]/u.test(id)) throw new Error('MODEL_OBSERVATION_INVALID_ID');
      this.#id = id; return id;
    })();
    return this.#admission;
  }
  observe(observation: Observation): Promise<void> {
    const id = this.#requestId();
    if (this.#closing) return Promise.reject(new Error('MODEL_OBSERVATION_CLOSED'));
    // Snapshot before queuing: a reused provider event cannot rewrite evidence.
    const frozen = structuredClone(observation);
    const write = this.#writes.then(() => this.#hooks.observeBilling?.(id, frozen));
    this.#writes = write.catch(error => { this.#remember(error); });
    return write;
  }
  async flush(): Promise<void> { await this.#writes; this.#assertHealthy(); }
  settle(outcome: ModelRequestOutcome): Promise<void> {
    const id = this.#requestId();
    if (this.#settlement) return Promise.reject(new Error('MODEL_OBSERVATION_ALREADY_SETTLED'));
    const frozen = structuredClone(outcome);
    this.#settlement = this.#writes.then(async () => {
      // A failed observation must not erase independently known terminal usage.
      try { await this.#hooks.afterRequest(id, frozen); } catch (error) { this.#remember(error); }
      this.#assertHealthy();
    });
    // A late observation must join after this terminal write, never race an
    // asynchronous owner sink. Keep the queue usable after an ambiguous commit.
    this.#writes = this.#settlement.catch(error => { this.#remember(error); });
    return this.#settlement;
  }
  closeAccounting(): Promise<void> {
    const id = this.#requestId();
    if (this.#closing) return this.#closing;
    if (!this.#settlement) return Promise.reject(new Error('MODEL_OBSERVATION_NOT_SETTLED'));
    // Memoize the attempt before calling the sink. Save-then-throw must never
    // automatically issue another close or imply successful local settlement.
    this.#closing = (async () => {
      await this.#settlement!.catch(() => {}); await this.#writes;
      try { await this.#hooks.closeRequestAccounting?.(id); } catch (error) { this.#remember(error); }
      this.#assertHealthy();
    })();
    return this.#closing;
  }
}

/** Ownership adapters are shared across model backends and business steps.
 * Their durable stores remain the authority for deduplication and recovery. */
export function writingInvocationAccounting(store: Pick<NovelStoreApi, 'finishModelRequest' | 'recordModelBillingObservation' | 'closeModelRequestAccounting'>, lease: Lease, own: (id: string) => void = () => {}) {
  return {
    async afterRequest(id: string, outcome: ModelRequestOutcome) { own(id); store.finishModelRequest(lease, id, outcome); },
    async observeBilling(id: string, observation: BillingObservationInput) { own(id); store.recordModelBillingObservation(lease, id, observation); },
    async closeRequestAccounting(id: string) { own(id); store.closeModelRequestAccounting(lease, id); },
  };
}
export function bookReviewInvocationAccounting(store: Pick<NovelStoreApi, 'settleBookReviewRequest' | 'observeBookReviewRequest'>, ticket: (id: string) => BookReviewRequestTicket) {
  return {
    async afterRequest(id: string, outcome: ModelRequestOutcome) { store.settleBookReviewRequest(ticket(id), outcome); },
    async observeBilling(id: string, observation: BillingObservationInput) { store.observeBookReviewRequest(ticket(id), observation); },
  };
}
export function imageInvocationAccounting(store: Pick<NovelStoreApi, 'settleImageRequest' | 'observeImageRequest'>, ticket: (id: string) => ImageRequestTicket) {
  return {
    async afterRequest(id: string, outcome: ModelRequestOutcome) { store.settleImageRequest(ticket(id), outcome); },
    async observeBilling(id: string, observation: ImageObservation) { store.observeImageRequest(ticket(id), observation); },
  };
}
