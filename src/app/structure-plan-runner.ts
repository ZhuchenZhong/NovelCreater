import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import { hashNarrativeValue as hash } from '../narrative/planning.js';
import type { CreateStructurePlan, StructurePlanExpectation, StructurePlanTask } from '../narrative/structure-plan-types.js';
import { createApiStructurePlanSession, type StructurePlanSession } from '../agent/structure-plan-session.js';
import type { ConnectionStore, PublicConnection } from './connection-store.js';
import { isChatGptConnection, type PublicChatGptConnection } from './chatgpt-connections.js';
import { isCopilotConnection, type PublicCopilotConnection } from './copilot-connections.js';
import type { JobRunner } from './job-runner.js';

export interface StructurePlanningSubscriptionRunner<C> {
  get(id: string): C;
  createSession(expected: C, signal: AbortSignal): Promise<StructurePlanSession>;
}
type Connection = { kind: 'api'; value: PublicConnection }
  | { kind: 'chatgpt'; value: PublicChatGptConnection } | { kind: 'copilot'; value: PublicCopilotConnection };
interface Run {
  projectId: string; taskId: string; connection: Connection; expected: StructurePlanExpectation;
  stop: AbortController; done: Promise<void>; drainFailure: boolean; pendingStops: number; writerId?: string;
}
const owner = (value: StructurePlanExpectation): StructurePlanExpectation => ({ fence: value.fence, restorationGeneration: value.restorationGeneration });
const sameOwner = (a: StructurePlanExpectation, b: StructurePlanExpectation) => hash(owner(a)) === hash(owner(b));
function fail(code: string): never { throw new DomainError(code, code); }
const ownershipErrors = new Set(['STRUCTURE_PLAN_OWNER_CHANGED', 'STRUCTURE_PLAN_LEASE_LOST', 'STRUCTURE_PLAN_RESTORED', 'PROJECT_ARCHIVED']);

/** A scheduler over the durable planner and existing private structural writer.
 * A finished model reply never by itself means the manuscript was published. */
export class StructurePlanRunner {
  readonly #active = new Map<string, Run>();
  #closing = false;
  constructor(readonly store: NovelStoreApi, readonly connections: ConnectionStore, readonly writing: JobRunner,
    readonly chatgpt?: StructurePlanningSubscriptionRunner<PublicChatGptConnection>,
    readonly copilot?: StructurePlanningSubscriptionRunner<PublicCopilotConnection>) {}
  isActive(id: string) { return this.#active.has(id); }
  assertProjectIdle(projectId: string) {
    if ([...this.#active.values()].some(run => run.projectId === projectId)) fail('STRUCTURE_PLAN_BUSY');
  }
  connectionInUse(id: string) { return [...this.#active.values()].some(run => run.connection.value.id === id); }
  private idle(projectId: string) {
    if (this.#closing) fail('APP_CLOSING');
    this.assertProjectIdle(projectId); this.writing.assertProjectIdle(projectId);
  }
  private connection(id: string): Connection {
    if (isChatGptConnection(id)) {
      if (!this.chatgpt) fail('STRUCTURE_PLAN_CONNECTION_REQUIRED');
      return { kind: 'chatgpt', value: structuredClone(this.chatgpt.get(id)) };
    }
    if (isCopilotConnection(id)) {
      if (!this.copilot) fail('STRUCTURE_PLAN_CONNECTION_REQUIRED');
      return { kind: 'copilot', value: structuredClone(this.copilot.get(id)) };
    }
    return { kind: 'api', value: structuredClone(this.connections.get(id)) };
  }
  private assertConnection(run: Run) {
    run.stop.signal.throwIfAborted();
    if (hash(this.connection(run.connection.value.id)) !== hash(run.connection)) fail('STRUCTURE_PLAN_CONNECTION_CHANGED');
  }
  view(projectId: string, taskId: string) {
    const task = this.store.getStructurePlan(projectId, taskId);
    return { task, adoption: this.store.getStructurePlanAdoption(projectId, taskId),
      usage: this.store.getStructurePlanUsage(projectId, taskId), active: this.isActive(taskId), expectation: owner(task) };
  }
  private expected(projectId: string, taskId: string, expected: StructurePlanExpectation) {
    const value = this.view(projectId, taskId);
    if (!sameOwner(value.task, expected)) fail('STRUCTURE_PLAN_OWNER_CHANGED');
    return value;
  }
  start(projectId: string, input: CreateStructurePlan) {
    if (this.#closing) fail('APP_CLOSING');
    const prior = this.store.getStructurePlanByRequestId(projectId, input.requestId);
    if (prior) {
      if (hash({ instruction: input.instruction, startChapter: input.startChapter ?? 1, connectionId: input.connectionId, budget: input.budget })
        !== hash({ instruction: prior.input.instruction, startChapter: prior.input.minimumStartChapter,
          connectionId: prior.input.connectionId, budget: prior.input.budget })) fail('STRUCTURE_PLAN_REQUEST_CONFLICT');
      return this.view(projectId, prior.id);
    }
    this.idle(projectId); const connection = this.connection(input.connectionId);
    const task = this.store.createStructurePlan(projectId, input); this.launch(task, connection);
    return this.view(projectId, task.id);
  }
  resume(projectId: string, taskId: string, expected: StructurePlanExpectation) {
    this.idle(projectId); const { task } = this.expected(projectId, taskId, expected);
    if (task.status === 'completed') return this.view(projectId, taskId);
    const connection = this.connection(task.input.connectionId);
    const resumed = this.store.resumeStructurePlan(projectId, taskId, expected);
    this.launch(resumed, connection); return this.view(projectId, taskId);
  }
  private launch(task: StructurePlanTask, connection: Connection) {
    const run: Run = { projectId: task.projectId, taskId: task.id, connection, expected: owner(task),
      stop: new AbortController(), done: Promise.resolve(), drainFailure: false, pendingStops: 0 };
    this.#active.set(task.id, run);
    run.done = this.drive(run).catch(error => {
      const code = error instanceof DomainError ? error.code : 'STRUCTURE_PLAN_EXECUTION_FAILED';
      if (code === 'SESSION_DRAIN_FAILED' || code === 'PERSISTENCE_ERROR') run.drainFailure = true;
      if (!run.stop.signal.aborted && !ownershipErrors.has(code) && !['STRUCTURE_PLAN_BUSY', 'JOB_BUSY'].includes(code)) {
        try { this.store.pauseStructurePlan(run.projectId, run.taskId, code, run.expected); }
        catch (pauseError) {
          if (!(pauseError instanceof DomainError) || !ownershipErrors.has(pauseError.code)) { run.drainFailure = true; throw pauseError; }
        }
      }
      if (run.drainFailure) throw error;
    }).finally(() => {
      if (!run.drainFailure && run.pendingStops === 0 && this.#active.get(task.id) === run) this.#active.delete(task.id);
    });
    void run.done.catch(() => {});
  }
  private async drive(run: Run) {
    this.assertConnection(run);
    let task = this.expected(run.projectId, run.taskId, run.expected).task;
    if (task.status === 'running') {
      let session: StructurePlanSession | undefined;
      try {
        if (run.connection.kind === 'api') {
          const connection = run.connection.value;
          session = createApiStructurePlanSession(this.store, connection.profile, async () => {
            this.assertConnection(run); const resolved = await this.connections.getResolved(connection.id);
            this.assertConnection(run);
            if (hash(resolved.connection) !== hash(connection)) fail('STRUCTURE_PLAN_CONNECTION_CHANGED');
            return resolved.apiKey;
          }, { displayName: connection.displayName, connectionRevision: connection.revision, assertConnectionCurrent: () => this.assertConnection(run) });
        } else session = run.connection.kind === 'chatgpt'
          ? await this.chatgpt!.createSession(run.connection.value, run.stop.signal)
          : await this.copilot!.createSession(run.connection.value, run.stop.signal);
        const result = await session.worker.run(run.projectId, run.taskId, { signal: run.stop.signal, expected: run.expected,
          onClaim: value => { run.expected = owner(value); } });
        this.assertConnection(run);
        if (!sameOwner(result.task, run.expected)) fail('STRUCTURE_PLAN_OWNER_CHANGED');
        task = result.task;
      } finally {
        try { await session?.drain(); } catch { fail('SESSION_DRAIN_FAILED'); }
      }
    }
    if (task.status !== 'ready' && task.status !== 'writing') return;
    this.assertConnection(run); this.expected(run.projectId, run.taskId, run.expected);
    if (task.status === 'ready') {
      this.store.applyStructurePlan(run.projectId, run.taskId, run.expected);
      task = this.store.getStructurePlan(run.projectId, run.taskId); run.expected = owner(task);
    }
    if (task.status === 'completed') return;
    if (task.status !== 'writing') return;
    const adoption = this.store.getStructurePlanAdoption(run.projectId, run.taskId);
    if (!adoption?.writerJobId) fail('STRUCTURE_PLAN_HISTORY_MISSING');
    const writerId = adoption.writerJobId; run.writerId = writerId;
    const job = this.store.getJob(run.projectId, writerId);
    if (job.status !== 'completed') {
      this.writing.resume(run.projectId, writerId);
      await this.writing.wait(writerId);
    }
    this.assertConnection(run); this.expected(run.projectId, run.taskId, run.expected);
    this.store.syncStructurePlan(run.projectId, run.taskId, run.expected);
  }
  private async interrupt(projectId: string, taskId: string, cancel: boolean, expected?: StructurePlanExpectation) {
    if (expected) this.expected(projectId, taskId, expected);
    const run = this.#active.get(taskId), selected = expected ?? run?.expected;
    if (run) { run.pendingStops++; run.stop.abort(); }
    let failure: unknown;
    try {
      if (selected) {
        if (cancel) this.store.cancelStructurePlan(projectId, taskId, selected);
        else this.store.pauseStructurePlan(projectId, taskId, 'user-paused', selected);
      }
    } catch (error) { if (expected || !(error instanceof DomainError) || !ownershipErrors.has(error.code)) failure = error; }
    const results = await Promise.allSettled([...(run?.writerId ? [this.writing.stopRun(run.writerId)] : []), ...(run ? [run.done] : [])]);
    const drainFailed = results.some(result => result.status === 'rejected');
    if (run) {
      run.drainFailure ||= drainFailed; run.pendingStops--;
      if (!run.drainFailure && run.pendingStops === 0 && this.#active.get(taskId) === run) this.#active.delete(taskId);
    }
    if (drainFailed) fail('SESSION_DRAIN_FAILED');
    if (failure) throw failure;
    return this.view(projectId, taskId);
  }
  pause(projectId: string, taskId: string, expected: StructurePlanExpectation) { return this.interrupt(projectId, taskId, false, expected); }
  cancel(projectId: string, taskId: string, expected: StructurePlanExpectation) { return this.interrupt(projectId, taskId, true, expected); }
  async wait(taskId: string) { await this.#active.get(taskId)?.done; }
  private async stop(runs: Run[]) {
    const results = await Promise.allSettled(runs.map(run => this.interrupt(run.projectId, run.taskId, false)));
    if (results.some(result => result.status === 'rejected')) fail('SESSION_DRAIN_FAILED');
  }
  async stopProjectRuns(projectId: string) { await this.stop([...this.#active.values()].filter(run => run.projectId === projectId)); }
  async pauseConnections(ids: string[]) { await this.stop([...this.#active.values()].filter(run => ids.includes(run.connection.value.id))); }
  async close() { this.#closing = true; await this.stop([...this.#active.values()]); }
}
