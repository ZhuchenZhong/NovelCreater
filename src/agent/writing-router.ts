import { ChapterWorker, type LiteraryProvider } from './chapter-worker.js';
import type { NovelStoreApi } from '../core/store-api.js';
import { DomainError } from '../core/domain.js';

export interface WritingRoute { connectionId: string; planningId: string; reviewId: string }
type Session = { worker: ChapterWorker; drain(): Promise<void> };

/** A single lease and request ledger span all stages. Launch a local CLI or
 * subscribe to a transport only when the stage actually needs to run. */
export function routedSession(store: NovelStoreApi, route: WritingRoute, open: (id: string) => Promise<Session>, signal: AbortSignal): Session {
  const sessions = new Map<string, Promise<Session>>();
  let closing = false;
  const worker = new ChapterWorker(store, lease => {
    const providers = new Map<string, LiteraryProvider>();
    const provider = async (id: string, call: AbortSignal) => {
      signal.throwIfAborted(); call.throwIfAborted();
      if (closing) throw new DomainError('STAGE_CONNECTION_UNAVAILABLE', 'Writing has stopped.');
      if (!providers.has(id)) {
        try {
          let opening = sessions.get(id);
          if (!opening) sessions.set(id, opening = open(id));
          const session = await opening;
          signal.throwIfAborted(); call.throwIfAborted();
          if (closing) throw new DomainError('STAGE_CONNECTION_UNAVAILABLE', 'Writing has stopped.');
          providers.set(id, session.worker.providerFor(lease));
        } catch (error) {
          if (error instanceof DomainError && error.code === 'LOCAL_ACCOUNT_CHANGED') throw error;
          throw new DomainError('STAGE_CONNECTION_UNAVAILABLE', 'The selected stage model is unavailable.');
        }
      }
      return providers.get(id)!;
    };
    const { planningId, connectionId, reviewId } = route;
    return {
      async intent(input, s) { return (await provider(planningId, s)).intent!(input, s); },
      async organize(input, s) { return (await provider(planningId, s)).organize!(input, s); },
      async design(input, s) { return (await provider(planningId, s)).design!(input, s); },
      async plan(input, s) { return (await provider(planningId, s)).plan!(input, s); },
      async replan(input, s) { return (await provider(planningId, s)).replan!(input, s); },
      async futureReplan(input, s) { return (await provider(planningId, s)).futureReplan!(input, s); },
      async draft(input, s) { return (await provider(connectionId, s)).draft(input, s); },
      async revise(input, candidate, reports, s) { return (await provider(connectionId, s)).revise(input, candidate, reports, s); },
      async review(input, candidate, kind, s) { return (await provider(reviewId, s)).review(input, candidate, kind, s); },
    };
  });
  return { worker, async drain() {
    closing = true;
    const opened = await Promise.allSettled(sessions.values());
    const results = await Promise.allSettled(opened.map(async result => {
      if (result.status === 'fulfilled') await result.value.drain();
    }));
    if (results.some(result => result.status === 'rejected')) throw new DomainError('SESSION_DRAIN_FAILED', 'Stage accounting is unconfirmed.');
  } };
}
