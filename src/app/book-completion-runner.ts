import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { BookCompletionTask, BookCompletionExpectation, CreateBookCompletion, BookCompletionVerificationRetry, BookCompletionCreationRestartInput } from '../book-closure/completion-types.js';
import type { JobRunner } from './job-runner.js';
import type { BookReviewRunner } from './book-review-runner.js';

interface Run { projectId: string; taskId: string; connectionId: string; expected: BookCompletionExpectation; done: Promise<void>; stopping: boolean; drainFailure: boolean }
function fail(code: string): never { throw new DomainError(code, code); }
/** Thin local scheduler over durable parent/child transitions. Neither loop
 * counters nor connection cleanup in this process authorize completion. */
export class BookCompletionRunner {
  readonly #active = new Map<string, Run>();
  #closing = false;
  constructor(readonly store: NovelStoreApi, readonly writing: JobRunner, readonly reviews: BookReviewRunner) {}
  isActive(taskId: string) { return this.#active.has(taskId); }
  assertProjectIdle(projectId: string) { if ([...this.#active.values()].some(r => r.projectId === projectId)) fail('BOOK_COMPLETION_BUSY'); }
  connectionInUse(id: string) { return [...this.#active.values()].some(r => r.connectionId === id); }
  start(projectId: string, input: CreateBookCompletion) {
    if (this.#closing) fail('APP_CLOSING');
    const active = [...this.#active.values()].find(run => run.projectId === projectId);
    if (active && this.store.getBookCompletion(projectId, active.taskId).requestId === input.requestId) {
      // A lost HTTP response must not turn retry into BUSY or launch another
      // child. The store still validates the complete immutable request hash.
      return this.store.createBookCompletion(projectId, input);
    }
    this.assertProjectIdle(projectId); this.writing.assertProjectIdle(projectId); this.reviews.assertProjectIdle(projectId);
    const task = this.store.createBookCompletion(projectId, input);
    if (task.status === 'running') this.launch(task); return task;
  }
  resume(projectId: string, taskId: string) {
    if (this.#closing) fail('APP_CLOSING'); this.assertProjectIdle(projectId); this.writing.assertProjectIdle(projectId); this.reviews.assertProjectIdle(projectId);
    let task = this.store.getBookCompletion(projectId, taskId);
    if (task.status === 'paused') task = this.store.resumeBookCompletion(projectId, taskId);
    if (task.status !== 'running') fail('BOOK_COMPLETION_NOT_RESUMABLE'); this.launch(task); return task;
  }
  restartCreation(projectId: string, taskId: string, input: BookCompletionCreationRestartInput) {
    if (this.#closing) fail('APP_CLOSING');
    this.assertProjectIdle(projectId); this.writing.assertProjectIdle(projectId); this.reviews.assertProjectIdle(projectId);
    // Preparing new author requirements is a paused transaction. Only the
    // separate ordinary resume action may dispatch against the original budget.
    return this.store.restartBookCompletionCreation(projectId, taskId, input);
  }
  retryVerification(projectId: string, taskId: string, expected: BookCompletionVerificationRetry) {
    if (this.#closing) fail('APP_CLOSING');
    const existing = this.store.findBookCompletionVerificationRetry(projectId, taskId, expected);
    if (existing) {
      // A lost HTTP response reuses the same authorization; it never advances
      // to the next retry or restarts an attempt which has paused again.
      if (existing.status === 'running' && !this.isActive(taskId)) return this.resume(projectId, taskId);
      return existing;
    }
    this.assertProjectIdle(projectId); this.writing.assertProjectIdle(projectId); this.reviews.assertProjectIdle(projectId);
    const task = this.store.retryBookCompletionVerification(projectId, taskId, expected);
    if (task.status === 'running') this.launch(task); return task;
  }
  private launch(task: BookCompletionTask) {
    const run: Run = { projectId: task.projectId, taskId: task.id, connectionId: task.settings.connectionId,
      expected: { fence: task.fence, generation: task.generation }, done: Promise.resolve(), stopping: false, drainFailure: false };
    this.#active.set(task.id, run);
    run.done = this.drive(run).catch(error => {
      const code = error instanceof DomainError ? error.code : 'BOOK_COMPLETION_EXECUTION_FAILED';
      if (code === 'SESSION_DRAIN_FAILED') {
        run.drainFailure = true;
        try { this.store.pauseBookCompletion(run.projectId, run.taskId, code, run.expected); }
        catch (pauseError) {
          // A newer owner, restore or archive is authoritative. Preserve that
          // state while this process keeps its failed join and connection claim.
          if (!(pauseError instanceof DomainError) || !['BOOK_COMPLETION_OWNER_CHANGED', 'BOOK_COMPLETION_RESTORED', 'PROJECT_ARCHIVED'].includes(pauseError.code)) throw pauseError;
        }
        throw error;
      }
      if (!run.stopping && !['BOOK_COMPLETION_OWNER_CHANGED', 'BOOK_COMPLETION_RESTORED', 'BOOK_COMPLETION_CHILD_BUSY', 'JOB_BUSY', 'BOOK_REVIEW_BUSY'].includes(code)) {
        try { this.store.pauseBookCompletion(run.projectId, run.taskId, code, run.expected); }
        catch (pauseError) { if (!(pauseError instanceof DomainError) || !['BOOK_COMPLETION_OWNER_CHANGED', 'BOOK_COMPLETION_RESTORED'].includes(pauseError.code)) throw pauseError; }
      }
    }).finally(() => { if (!run.drainFailure && this.#active.get(run.taskId) === run) this.#active.delete(run.taskId); });
    void run.done.catch(() => {});
  }
  private async drive(run: Run) {
    for (;;) {
      const task = this.store.getBookCompletion(run.projectId, run.taskId);
      if (run.stopping || task.status !== 'running' || task.fence !== run.expected.fence || task.generation !== run.expected.generation) return;
      const step = task.step; if (!step) fail('BOOK_COMPLETION_HISTORY_MISSING');
      if (step.kind === 'review') {
        if (this.reviews.isActive(step.childId)) await this.reviews.wait(step.childId);
        else {
          const review = this.store.getBookReviewTask(run.projectId, step.childId);
          if (!review.current || review.status === 'stale') { this.store.pauseBookCompletion(run.projectId, run.taskId, 'book-review-source-changed', run.expected); return; }
          if (review.status === 'cancelled') { this.store.pauseBookCompletion(run.projectId, run.taskId, review.reason ?? 'book-review-cancelled', run.expected); return; }
          const synthesis = this.store.getBookReviewSynthesis(run.projectId, step.childId);
          const final = synthesis && this.store.getBookAggregateReviewProgress(run.projectId, synthesis.id);
          const planning = synthesis && final?.finalResultId && (final.finalVerdict === 'needs-writing' || final.finalVerdict === 'needs-revision')
            ? this.store.getBookRepairPlanningProgress(run.projectId, synthesis.id) : null;
          // The final verdict precedes paged repair planning. A gap between
          // adopted pages may have no pending scope; a complete unavailable
          // plan has a result hash and must not become an implicit retry.
          // A process can also stop after the final page is adopted but before
          // the worker releases its lease. Re-enter through the ordinary claim
          // path so only an expired owner can be replaced and finish locally.
          if (review.status === 'queued' || review.status === 'running' || !final?.finalResultId || planning?.required && planning.resultSetHash === null) {
            this.reviews.resume(run.projectId, step.childId, { connectionId: task.settings.connectionId, budget: task.settings.budget });
            await this.reviews.wait(step.childId);
          }
        }
      } else if (step.kind === 'write' && this.store.getJob(run.projectId, step.childId).status !== 'completed') {
        if (!this.writing.isActive(step.childId)) this.writing.resume(run.projectId, step.childId);
        await this.writing.wait(step.childId);
      } else if (step.kind === 'write' && this.writing.isActive(step.childId)) await this.writing.wait(step.childId);
      if (run.stopping) return;
      const next = this.store.advanceBookCompletion(run.projectId, run.taskId, run.expected);
      if (next.status !== 'running') return;
      if (next.step?.id === step.id) fail('BOOK_COMPLETION_CHILD_BUSY');
      run.expected = { fence: next.fence, generation: next.generation };
    }
  }
  private async interrupt(projectId: string, taskId: string, cancel: boolean) {
    const run = this.#active.get(taskId); if (run) run.stopping = true;
    const current = this.store.getBookCompletion(projectId, taskId);
    // Archival has already atomically paused/fenced the parent and child. It
    // must still be possible to join transports after ordinary writes are barred.
    const task = cancel ? this.store.cancelBookCompletion(projectId, taskId)
      : current.status === 'running' ? this.store.pauseBookCompletion(projectId, taskId) : current;
    const step = task.step;
    if (step && step.kind === 'review' && this.reviews.isActive(step.childId)) {
      await this.reviews.stopProjectRuns(projectId);
    }
    if (step && step.kind === 'write' && this.writing.isActive(step.childId)) {
      await this.writing.stopProjectRuns(projectId);
    }
    await run?.done; return this.store.getBookCompletion(projectId, taskId);
  }
  pause(projectId: string, taskId: string) { return this.interrupt(projectId, taskId, false); }
  cancel(projectId: string, taskId: string) { return this.interrupt(projectId, taskId, true); }
  async wait(taskId: string) { await this.#active.get(taskId)?.done; }
  private async stop(runs: Run[]) {
    const results = await Promise.allSettled(runs.map(run => this.pause(run.projectId, run.taskId)));
    if (results.some(r => r.status === 'rejected')) fail('SESSION_DRAIN_FAILED');
  }
  async stopProjectRuns(projectId: string) { await this.stop([...this.#active.values()].filter(r => r.projectId === projectId)); }
  async pauseConnections(ids: string[]) { await this.stop([...this.#active.values()].filter(r => ids.includes(r.connectionId))); }
  async close() { this.#closing = true; await this.stop([...this.#active.values()]); }
}
