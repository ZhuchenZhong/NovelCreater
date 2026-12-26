import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { CoverRecipe } from '../images/cover-types.js';
import { prepareCoverComposition } from '../images/cover-admission.js';

type SourceSelection = Parameters<NovelStoreApi['prepareCoverSource']>[1];
interface ActiveComposition { projectId: string; stop: AbortController; done: Promise<void> }

/** Local rendering has no provider or credential path. Hold the operation until
 * the native child has closed, including cancellation and application shutdown. */
export class CoverManager {
  readonly #active = new Set<ActiveComposition>();
  #closed = false;
  constructor(private readonly store: NovelStoreApi,
    private readonly prepare: typeof prepareCoverComposition = prepareCoverComposition) {}

  assertProjectIdle(projectId: string): void {
    if ([...this.#active].some(item => item.projectId === projectId))
      throw new DomainError('COVER_BUSY', 'Wait for local cover composition to finish.');
  }

  async compose(projectId: string, selection: SourceSelection, recipe: CoverRecipe, signal: AbortSignal) {
    if (this.#closed) throw new DomainError('APP_CLOSING', 'Application is closing.');
    this.assertProjectIdle(projectId);
    if (this.#active.size >= 2) throw new DomainError('COVER_BUSY', 'Two covers are already being composed.');
    const stop = new AbortController(), relay = () => stop.abort(signal.reason);
    signal.addEventListener('abort', relay, { once: true }); if (signal.aborted) relay();
    let finish!: () => void;
    const active: ActiveComposition = { projectId, stop, done: new Promise<void>(resolve => { finish = resolve; }) };
    this.#active.add(active);
    try {
      stop.signal.throwIfAborted();
      const source = this.store.prepareCoverSource(projectId, selection);
      const prepared = await this.prepare(source, recipe, { signal: stop.signal });
      if (stop.signal.aborted || this.#closed) throw new DomainError('COVER_CANCELLED', 'Cover composition was stopped before saving.');
      return this.store.savePreparedCover(projectId, prepared);
    } catch (error) {
      if (stop.signal.aborted) throw new DomainError('COVER_CANCELLED', 'Local cover composition was cancelled.');
      throw error;
    } finally {
      signal.removeEventListener('abort', relay); this.#active.delete(active); finish();
    }
  }

  async stopProjectRuns(projectId: string): Promise<void> {
    const active = [...this.#active].filter(item => item.projectId === projectId);
    for (const item of active) item.stop.abort();
    await Promise.all(active.map(item => item.done));
  }

  async close(): Promise<void> {
    this.#closed = true;
    const active = [...this.#active]; for (const item of active) item.stop.abort();
    await Promise.all(active.map(item => item.done));
  }
}
