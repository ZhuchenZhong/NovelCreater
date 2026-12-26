import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { ModelBudget } from '../core/model-usage.js';
import type { BookReviewTask, CreateBookReviewTask } from '../book-closure/task-types.js';
import { createApiBookReviewSession, type BookReviewSession } from '../agent/book-review-session.js';
import type { ConnectionStore } from './connection-store.js';
import { isChatGptConnection } from './chatgpt-connections.js';
import { isCopilotConnection } from './copilot-connections.js';

export interface BookReviewSubscriptionRunner { get(id: string): unknown; createSession(id: string, signal: AbortSignal): Promise<BookReviewSession> }
export interface BookReviewRunSettings { connectionId: string; budget: ModelBudget }
interface Run { projectId: string; taskId: string; connectionId: string; fence: number; generation: number; stop: AbortController; done: Promise<void>; drainFailure?: Error }
function fail(code: string): never { throw new DomainError(code, code); }

/** Owns local in-flight work; neither credentials nor execution tickets enter UI data. */
export class BookReviewRunner {
  readonly #active = new Map<string, Run>();
  #closing = false;
  constructor(readonly store: NovelStoreApi, readonly connections: ConnectionStore,
    readonly chatgpt?: BookReviewSubscriptionRunner, readonly copilot?: BookReviewSubscriptionRunner) {}
  isActive(taskId: string) { return this.#active.has(taskId); }
  assertProjectIdle(projectId: string) { if ([...this.#active.values()].some(run => run.projectId === projectId)) fail('BOOK_REVIEW_BUSY'); }
  connectionInUse(id: string) { return [...this.#active.values()].some(run => run.connectionId === id); }
  private checkConnection(id: string) {
    if (this.#closing) fail('APP_CLOSING');
    if (isChatGptConnection(id)) { if (!this.chatgpt) fail('BOOK_REVIEW_CONNECTION_REQUIRED'); this.chatgpt.get(id); }
    else if (isCopilotConnection(id)) { if (!this.copilot) fail('BOOK_REVIEW_CONNECTION_REQUIRED'); this.copilot.get(id); }
    else this.connections.get(id);
  }
  start(projectId: string, input: CreateBookReviewTask & BookReviewRunSettings): BookReviewTask {
    this.checkConnection(input.connectionId);
    const task = this.store.createBookReviewTask(projectId, { requestId: input.requestId,
      ...(input.readingLimits ? { readingLimits: input.readingLimits } : {}), ...(input.inventoryLimits ? { inventoryLimits: input.inventoryLimits } : {}) });
    if (this.isActive(task.id)) return this.store.getBookReviewTask(projectId, task.id);
    return this.resume(projectId, task.id, input);
  }
  resume(projectId: string, taskId: string, settings: BookReviewRunSettings): BookReviewTask {
    if (this.isActive(taskId)) fail('BOOK_REVIEW_BUSY'); this.checkConnection(settings.connectionId);
    let task = this.store.getBookReviewTask(projectId, taskId);
    this.store.configureBookReviewExecution(projectId, taskId, { connectionId: settings.connectionId, budget: settings.budget,
      expectedFence: task.fence, restorationGeneration: task.restorationGeneration });
    if (['paused', 'blocked'].includes(task.status)) task = this.store.resumeBookReviewTask(projectId, taskId);
    // A crashed process leaves a running row behind. Only the atomic claim may
    // decide whether its lease has expired; a live owner's row is never paused
    // or reset just because this process has no matching local Run.
    if (!['queued', 'running'].includes(task.status)) fail('BOOK_REVIEW_BUSY');
    const run: Run = { projectId, taskId, connectionId: settings.connectionId, fence: task.fence, generation: task.restorationGeneration,
      stop: new AbortController(), done: Promise.resolve() };
    this.#active.set(taskId, run);
    run.done = this.launch(run).finally(() => { if (!run.drainFailure && this.#active.get(taskId) === run) this.#active.delete(taskId); });
    // UI starts are asynchronous; wait/close still observe failures, while a
    // persistence failure must not become an unhandled process rejection.
    void run.done.catch(() => {});
    return this.store.getBookReviewTask(projectId, taskId);
  }
  private async launch(run: Run) {
    let session: BookReviewSession | undefined;
    try {
      if (isChatGptConnection(run.connectionId)) session = await this.chatgpt!.createSession(run.connectionId, run.stop.signal);
      else if (isCopilotConnection(run.connectionId)) session = await this.copilot!.createSession(run.connectionId, run.stop.signal);
      else {
        const resolved = await this.connections.getResolved(run.connectionId);
        run.stop.signal.throwIfAborted();
        session = createApiBookReviewSession(this.store, resolved.profile, resolved.apiKey,
          { displayName: resolved.connection.displayName, connectionRevision: resolved.connection.revision });
      }
      run.stop.signal.throwIfAborted();
      await session.worker.run(run.projectId, run.taskId, run.stop.signal, { fence: run.fence, restorationGeneration: run.generation });
    } catch {
      this.store.pauseQueuedBookReviewTask(run.projectId, run.taskId, run.fence, run.generation, 'review-connection-unavailable');
    } finally {
      try { await session?.drain(); }
      catch {
        // Retain the local run and connection ownership. A failed join cannot
        // become a successful wait, logout, project replacement or app close.
        run.drainFailure = new DomainError('SESSION_DRAIN_FAILED', 'Book-review transport cleanup or accounting is unconfirmed.');
        this.store.pauseQueuedBookReviewTask(run.projectId, run.taskId, run.fence, run.generation, 'review-accounting-unavailable');
        throw run.drainFailure;
      }
    }
  }
  pause(projectId: string, taskId: string) { const task = this.store.pauseBookReviewTask(projectId, taskId); this.#active.get(taskId)?.stop.abort(); return task; }
  cancel(projectId: string, taskId: string) { const task = this.store.cancelBookReviewTask(projectId, taskId); this.#active.get(taskId)?.stop.abort(); return task; }
  async wait(taskId: string) { await this.#active.get(taskId)?.done; }
  private async stop(runs: Run[], reason: string) {
    for (const run of runs) {
      run.stop.abort();
      this.store.pauseQueuedBookReviewTask(run.projectId, run.taskId, run.fence, run.generation, reason);
    }
    const results = await Promise.allSettled(runs.map(run => run.done));
    if (results.some(result => result.status === 'rejected')) fail('SESSION_DRAIN_FAILED');
  }
  async stopProjectRuns(projectId: string) { await this.stop([...this.#active.values()].filter(run => run.projectId === projectId), 'review-interrupted'); }
  async pauseConnections(ids: string[]) { const selected = new Set(ids); await this.stop([...this.#active.values()].filter(run => selected.has(run.connectionId)), 'review-connection-paused'); }
  async close() { this.#closing = true; await this.stop([...this.#active.values()], 'application-closed'); }
}
