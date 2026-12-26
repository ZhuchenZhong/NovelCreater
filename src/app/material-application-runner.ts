import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import type { CreateMaterialUpdateTask, MaterialUpdateExpectation, MaterialUpdateTask } from '../creation/material-update-task-types.js';
import type { MaterialApplication, MaterialApplicationExpectation, MaterialApplicationVerificationRetry } from '../creation/material-application-types.js';
import type { MaterialApplicationPlanCheckpoint } from '../creation/material-application-plan-workflow-types.js';
import { createApiMaterialApplicationPlanSession, type MaterialApplicationPlanSession } from '../agent/material-application-plan-session.js';
import type { ConnectionStore, PublicConnection } from './connection-store.js';
import { isChatGptConnection, type PublicChatGptConnection } from './chatgpt-connections.js';
import { isCopilotConnection, type PublicCopilotConnection } from './copilot-connections.js';
import type { MaterialUpdateRunner } from './material-update-runner.js';
import type { BookReviewRunner } from './book-review-runner.js';
import type { JobRunner } from './job-runner.js';

export interface MaterialPlanningSubscriptionRunner<C> {
  get(id: string): C;
  createSession(expected: C, signal: AbortSignal): Promise<MaterialApplicationPlanSession>;
}
export interface MaterialWorkflowExpectation {
  task: MaterialUpdateExpectation;
  application: ({ id: string } & MaterialApplicationExpectation) | null;
}
type Connection = { kind: 'api'; value: PublicConnection }
  | { kind: 'chatgpt'; value: PublicChatGptConnection } | { kind: 'copilot'; value: PublicCopilotConnection };
interface Run {
  projectId: string; taskId: string; connection: Connection; expected: MaterialWorkflowExpectation;
  stop: AbortController; done: Promise<void>; drainFailure: boolean; pendingStops: number;
  candidateStarted: boolean; reviewId?: string; writerId?: string;
}
function fail(code: string): never { throw new DomainError(code, code); }
const owner = (value: MaterialUpdateExpectation): MaterialUpdateExpectation =>
  ({ fence: value.fence, restorationGeneration: value.restorationGeneration });
const sameOwner = (a: MaterialUpdateExpectation, b: MaterialUpdateExpectation) => a.fence === b.fence && a.restorationGeneration === b.restorationGeneration;
const ownershipErrors = new Set(['MATERIAL_WORKFLOW_OWNER_CHANGED', 'MATERIAL_UPDATE_LEASE_LOST', 'MATERIAL_UPDATE_RESTORED',
  'MATERIAL_APPLICATION_OWNER_CHANGED', 'MATERIAL_APPLICATION_RESTORED', 'MATERIAL_APPLICATION_PLAN_LEASE_LOST', 'PROJECT_ARCHIVED']);

/** A local scheduler over the persisted candidate, impact review, plan and
 * writer. Only the store's atomic publication can make the workflow applied. */
export class MaterialApplicationRunner {
  readonly #active = new Map<string, Run>();
  #closing = false;
  constructor(readonly store: NovelStoreApi, readonly connections: ConnectionStore,
    readonly candidates: MaterialUpdateRunner, readonly writing: JobRunner, readonly reviews: BookReviewRunner,
    readonly chatgpt?: MaterialPlanningSubscriptionRunner<PublicChatGptConnection>,
    readonly copilot?: MaterialPlanningSubscriptionRunner<PublicCopilotConnection>) {}
  isActive(taskId: string) { return this.#active.has(taskId); }
  connectionInUse(id: string) { return [...this.#active.values()].some(run => run.connection.value.id === id); }
  assertProjectIdle(projectId: string) {
    if ([...this.#active.values()].some(run => run.projectId === projectId)) fail('MATERIAL_WORKFLOW_BUSY');
  }
  private idle(projectId: string) {
    if (this.#closing) fail('APP_CLOSING');
    this.assertProjectIdle(projectId); this.candidates.assertProjectIdle(projectId);
    this.writing.assertProjectIdle(projectId); this.reviews.assertProjectIdle(projectId);
  }
  private connection(id: string): Connection {
    if (this.#closing) fail('APP_CLOSING');
    if (isChatGptConnection(id)) {
      if (!this.chatgpt || !this.candidates.chatgpt || !this.reviews.chatgpt) fail('MATERIAL_UPDATE_CONNECTION_REQUIRED');
      return { kind: 'chatgpt', value: structuredClone(this.chatgpt.get(id)) };
    }
    if (isCopilotConnection(id)) {
      if (!this.copilot || !this.candidates.copilot || !this.reviews.copilot) fail('MATERIAL_UPDATE_CONNECTION_REQUIRED');
      return { kind: 'copilot', value: structuredClone(this.copilot.get(id)) };
    }
    return { kind: 'api', value: structuredClone(this.connections.get(id)) };
  }
  private assertConnection(run: Run) {
    run.stop.signal.throwIfAborted();
    const actual = run.connection.kind === 'api' ? this.connections.get(run.connection.value.id)
      : run.connection.kind === 'chatgpt' ? this.chatgpt!.get(run.connection.value.id) : this.copilot!.get(run.connection.value.id);
    if (hash(actual) !== hash(run.connection.value)) fail('MATERIAL_UPDATE_CONNECTION_CHANGED');
  }
  view(projectId: string, taskId: string) {
    const task = this.store.getMaterialUpdateTask(projectId, taskId), application = this.store.findMaterialApplication(projectId, taskId);
    const verificationRetry = application?.status === 'paused' && application.phase === 'writing' && application.historyComplete !== false
      ? this.store.getMaterialApplicationVerificationRetry(projectId, taskId) : null;
    return { task, application, verificationRetry, active: this.isActive(taskId), expectation: {
      task: owner(task), application: application ? { id: application.id, ...owner(application) } : null,
    } satisfies MaterialWorkflowExpectation };
  }
  private assertExpected(projectId: string, taskId: string, expected: MaterialWorkflowExpectation) {
    const view = this.view(projectId, taskId);
    if (hash(view.expectation) !== hash(expected)) fail('MATERIAL_WORKFLOW_OWNER_CHANGED');
    return view;
  }
  start(projectId: string, input: CreateMaterialUpdateTask) {
    if (this.#closing) fail('APP_CLOSING');
    // HTTP retries never restart a paused historical task or silently adopt an
    // old candidate-only task. Continuing is a separate explicit operation.
    const old = this.store.findMaterialUpdateTask(projectId, input);
    if (old) return this.view(projectId, old.id);
    this.idle(projectId); const connection = this.connection(input.connectionId);
    const task = this.store.createMaterialUpdateTask(projectId, input);
    this.launch(task, null, connection); return this.view(projectId, task.id);
  }
  resume(projectId: string, taskId: string, expected: MaterialWorkflowExpectation) {
    this.idle(projectId);
    let { task, application } = this.assertExpected(projectId, taskId, expected);
    if (application?.status === 'applied') return this.view(projectId, taskId);
    if (application?.status === 'cancelled' || task.status === 'cancelled') fail('MATERIAL_WORKFLOW_NOT_RESUMABLE');
    const connection = this.connection(application?.header.parent.connectionId ?? task.connectionId);
    if (application) {
      if (application.step?.kind === 'write') {
        const recovery = this.store.getJobRecovery(projectId, application.step.childId);
        if (recovery?.needsConfiguration) {
          // Explicit workflow continuation rebinds only its original model.
          // Restored MCP servers still require the existing explicit approval UI.
          if (recovery.mcp.length) fail('RESTORATION_REQUIRED');
          this.writing.reconnect(projectId, application.step.childId, { expectedFence: recovery.expectedFence,
            connectionId: application.header.parent.connectionId, mcpBindings: [] });
        }
      }
      application = this.store.resumeMaterialApplication(projectId, application.id, owner(expected.application!));
      task = this.store.getMaterialUpdateTask(projectId, taskId); // Own synchronous restore transition can reopen its parent.
    }
    this.launch(task, application, connection); return this.view(projectId, taskId);
  }
  retryVerification(projectId: string, taskId: string, expected: MaterialApplicationVerificationRetry) {
    if (this.#closing) fail('APP_CLOSING');
    const old = this.store.findMaterialApplicationVerificationRetry(projectId, taskId, expected);
    if (old) {
      // Replayed HTTP authorization selects one direct retry. It never upgrades
      // to another attempt or adopts a newer workflow owner. If the process
      // stopped after preparation, ordinary explicit continuation dispatches it.
      return this.view(projectId, taskId);
    }
    this.idle(projectId);
    const { task, application } = this.assertExpected(projectId, taskId, { task: expected.task, application: expected.application });
    if (!application) fail('MATERIAL_APPLICATION_HISTORY_MISSING');
    const connection = this.connection(application.header.parent.connectionId);
    const prepared = this.store.retryMaterialApplicationVerification(projectId, taskId, expected);
    this.launch(task, prepared, connection); return this.view(projectId, taskId);
  }
  private launch(task: MaterialUpdateTask, application: MaterialApplication | null, connection: Connection) {
    const run: Run = { projectId: task.projectId, taskId: task.id, connection,
      expected: { task: owner(task), application: application ? { id: application.id, ...owner(application) } : null },
      stop: new AbortController(), done: Promise.resolve(), drainFailure: false, pendingStops: 0, candidateStarted: false };
    this.#active.set(task.id, run);
    run.done = this.drive(run).catch(error => {
      const code = error instanceof DomainError ? error.code : 'MATERIAL_WORKFLOW_EXECUTION_FAILED';
      if (code === 'SESSION_DRAIN_FAILED' || code === 'PERSISTENCE_ERROR') run.drainFailure = true;
      if (!run.stop.signal.aborted && !ownershipErrors.has(code) && !['MATERIAL_APPLICATION_PLAN_BUSY', 'MATERIAL_APPLICATION_CHILD_BUSY', 'BOOK_REVIEW_BUSY', 'JOB_BUSY'].includes(code)) {
        try {
          if (run.expected.application) this.store.pauseMaterialApplication(run.projectId, run.expected.application.id, code, owner(run.expected.application));
          // The candidate worker owns its own pause. Pausing a ready parent
          // here could cascade into an application started by another owner.
        } catch (pauseError) {
          if (!(pauseError instanceof DomainError) || !ownershipErrors.has(pauseError.code)) {
            run.drainFailure = true; throw pauseError;
          }
        }
      }
      if (run.drainFailure) throw error;
    }).finally(() => { if (!run.drainFailure && run.pendingStops === 0 && this.#active.get(task.id) === run) this.#active.delete(task.id); });
    void run.done.catch(() => {});
  }
  private current(run: Run): MaterialApplication {
    this.assertConnection(run);
    const expected = run.expected.application;
    if (!expected) fail('MATERIAL_APPLICATION_NOT_FOUND');
    const app = this.store.getMaterialApplication(run.projectId, expected.id);
    if (!sameOwner(app, expected)) fail('MATERIAL_WORKFLOW_OWNER_CHANGED');
    if (app.status !== 'running') fail('MATERIAL_APPLICATION_NOT_RUNNING');
    return app;
  }
  private async drive(run: Run) {
    this.assertConnection(run);
    if (!run.expected.application) {
      let task = this.store.getMaterialUpdateTask(run.projectId, run.taskId);
      if (!sameOwner(task, run.expected.task)) fail('MATERIAL_WORKFLOW_OWNER_CHANGED');
      if (task.status !== 'ready') {
        this.candidates.resume(run.projectId, run.taskId, { expected: run.expected.task });
        run.candidateStarted = true;
        const result = await this.candidates.wait(run.taskId);
        this.assertConnection(run);
        if (!result || result.task.status !== 'ready') return;
        task = result.task; run.expected.task = owner(task);
      }
      const actual = this.store.getMaterialUpdateTask(run.projectId, run.taskId);
      if (!sameOwner(actual, run.expected.task) || actual.status !== 'ready') fail('MATERIAL_WORKFLOW_OWNER_CHANGED');
      const candidate = this.store.getMaterialUpdateCandidate(run.projectId, run.taskId);
      if (!candidate) fail('MATERIAL_APPLICATION_PARENT_NOT_READY');
      const app = this.store.createMaterialApplication(run.projectId, { requestId: `material-apply:${task.id}`,
        candidateRef: { version: 'creation-updated-design-ref-v1', taskId: task.id, hash: candidate.hash, inputHash: candidate.inputHash } });
      run.expected.application = { id: app.id, ...owner(app) };
    }
    let app = this.current(run);
    if (app.phase === 'impact-review') {
      if (app.step?.kind !== 'review') fail('MATERIAL_APPLICATION_HISTORY_MISSING');
      const review = this.store.getBookReviewTask(run.projectId, app.step.childId);
      // A completed impact child intentionally pauses at its evidence boundary.
      if (review.status !== 'paused' || review.reason !== 'material-impact-evidence-ready') {
        run.reviewId = app.step.childId;
        this.reviews.resume(run.projectId, app.step.childId, { connectionId: app.header.parent.connectionId, budget: app.header.parent.policy.budget });
        await this.reviews.wait(app.step.childId);
        this.current(run);
        const finished = this.store.getBookReviewTask(run.projectId, app.step.childId);
        if (finished.status !== 'paused' || finished.reason !== 'material-impact-evidence-ready') {
          if (finished.status === 'running') fail('BOOK_REVIEW_BUSY');
          this.store.pauseMaterialApplication(run.projectId, app.id, finished.reason ?? 'material-impact-review-incomplete', owner(run.expected.application!)); return;
        }
      }
      app = this.store.sealMaterialApplicationImpact(run.projectId, app.id, owner(run.expected.application!));
      run.expected.application = { id: app.id, ...owner(app) };
    }
    if (app.phase === 'planning') {
      let session: MaterialApplicationPlanSession | undefined;
      try {
        this.current(run);
        if (run.connection.kind === 'chatgpt') session = await this.chatgpt!.createSession(structuredClone(run.connection.value), run.stop.signal);
        else if (run.connection.kind === 'copilot') session = await this.copilot!.createSession(structuredClone(run.connection.value), run.stop.signal);
        else {
          const connection = run.connection.value;
          session = createApiMaterialApplicationPlanSession(this.store, connection.profile, async () => {
            this.current(run);
            const resolved = await this.connections.getResolved(connection.id); this.current(run);
            if (hash(resolved.connection) !== hash(connection)) fail('MATERIAL_UPDATE_CONNECTION_CHANGED');
            return resolved.apiKey;
          }, { displayName: connection.displayName, connectionRevision: connection.revision });
        }
        this.current(run);
        const result = await session.worker.run(run.projectId, app.id, run.stop.signal, () => this.assertConnection(run), {
          expected: owner(run.expected.application!), onClaim: value => { run.expected.application = { id: app.id, ...value }; },
        });
        this.assertConnection(run);
        // A catch snapshot is not a handoff from another owner.
        if (!sameOwner(result.application, run.expected.application!) || result.application.status !== 'running') return;
        const checkpoint = result.progress.checkpoint as MaterialApplicationPlanCheckpoint | null;
        if (checkpoint?.status !== 'prepared') {
          this.store.pauseMaterialApplication(run.projectId, app.id, checkpoint?.reason ?? 'material-plan-incomplete', owner(run.expected.application!)); return;
        }
      } finally {
        try { await session?.drain(); }
        catch { fail('SESSION_DRAIN_FAILED'); }
      }
      this.current(run);
      this.store.applyMaterialApplication(run.projectId, app.id, owner(run.expected.application!));
      app = this.store.getMaterialApplication(run.projectId, app.id);
      if (app.status === 'applied' && app.publication) return;
      if (!sameOwner(app, run.expected.application!)) fail('MATERIAL_WORKFLOW_OWNER_CHANGED');
    }
    app = this.current(run);
    if (app.phase !== 'writing' || app.step?.kind !== 'write') fail('MATERIAL_APPLICATION_HISTORY_MISSING');
    run.writerId = app.step.childId;
    this.writing.resume(run.projectId, app.step.childId); // Never reset the fixed shared budget.
    await this.writing.wait(app.step.childId); this.assertConnection(run);
    const finished = this.store.getMaterialApplication(run.projectId, app.id);
    if (finished.status === 'applied' && finished.publication
      && finished.restorationGeneration === run.expected.application!.restorationGeneration
      && finished.fence === run.expected.application!.fence + 1) return;
    this.current(run);
    const job = this.store.getJob(run.projectId, app.step.childId);
    if (job.status === 'running') fail('JOB_BUSY');
    this.store.pauseMaterialApplication(run.projectId, app.id, 'material-revision-incomplete', owner(run.expected.application!));
  }
  private async interrupt(projectId: string, taskId: string, cancel: boolean, expected?: MaterialWorkflowExpectation) {
    const view = expected ? this.assertExpected(projectId, taskId, expected) : this.view(projectId, taskId);
    const run = this.#active.get(taskId);
    // Expected UI state is checked before aborting. A stale tab cannot stop a
    // different restored run. Host shutdown also joins already-fenced transports.
    if (run) { run.pendingStops++; run.stop.abort(); }
    let failure: unknown;
    try {
      if (view.application && (expected?.application || run?.expected.application?.id === view.application.id)) {
        const expectation = expected?.application ?? run!.expected.application!;
        if (cancel) {
          const stopped = this.store.cancelMaterialApplication(projectId, view.application.id, owner(expectation!));
          // The ready candidate is otherwise still an unfinished material
          // task and would prevent a new update after application cancellation.
          if (stopped.status === 'cancelled' && view.task.status !== 'cancelled')
            this.store.cancelMaterialUpdateTask(projectId, taskId, expected?.task ?? run!.expected.task);
        }
        else if (view.application.status === 'running') this.store.pauseMaterialApplication(projectId, view.application.id, 'user-paused', owner(expectation!));
      } else if (!view.application && expected) {
        if (cancel) this.store.cancelMaterialUpdateTask(projectId, taskId, expected.task);
        else if (['queued', 'running'].includes(view.task.status)) this.store.pauseMaterialUpdateTask(projectId, taskId, 'user-paused', expected.task);
      }
      // Host shutdown has no fresh user expectation. Candidate execution owns
      // its exact lease and will pause it on abort; never borrow a newer owner
      // (or an application created by that owner) from this read snapshot.
    } catch (error) {
      if (expected || !(error instanceof DomainError) || !ownershipErrors.has(error.code)) failure = error;
    }
    const joins: Promise<unknown>[] = [];
    if (run?.candidateStarted) joins.push(this.candidates.stopProjectRuns(projectId));
    if (run?.reviewId) joins.push(this.reviews.stopProjectRuns(projectId));
    if (run?.writerId) joins.push(this.writing.stopProjectRuns(projectId));
    if (run) joins.push(run.done);
    const results = await Promise.allSettled(joins);
    const drainFailed = results.some(result => result.status === 'rejected');
    if (run) {
      run.drainFailure ||= drainFailed; run.pendingStops--;
      if (!run.drainFailure && run.pendingStops === 0 && this.#active.get(taskId) === run) this.#active.delete(taskId);
    }
    if (drainFailed) fail('SESSION_DRAIN_FAILED');
    if (failure) throw failure;
    return this.view(projectId, taskId);
  }
  pause(projectId: string, taskId: string, expected: MaterialWorkflowExpectation) { return this.interrupt(projectId, taskId, false, expected); }
  cancel(projectId: string, taskId: string, expected: MaterialWorkflowExpectation) { return this.interrupt(projectId, taskId, true, expected); }
  async wait(taskId: string) { await this.#active.get(taskId)?.done; }
  private async stop(runs: Run[]) {
    const results = await Promise.allSettled(runs.map(run => this.interrupt(run.projectId, run.taskId, false)));
    if (results.some(result => result.status === 'rejected')) fail('SESSION_DRAIN_FAILED');
  }
  async stopProjectRuns(projectId: string) { await this.stop([...this.#active.values()].filter(run => run.projectId === projectId)); }
  async pauseConnections(ids: string[]) { await this.stop([...this.#active.values()].filter(run => ids.includes(run.connection.value.id))); }
  async close() { this.#closing = true; await this.stop([...this.#active.values()]); }
}
