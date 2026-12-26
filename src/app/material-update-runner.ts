import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import { hashNarrativeValue } from '../narrative/planning.js';
import type { MaterialUpdateStoreApi } from '../creation/material-update-store-api.js';
import type { CreateMaterialUpdateTask, MaterialUpdateExpectation, MaterialUpdateTask } from '../creation/material-update-task-types.js';
import { createApiMaterialUpdateSession, type MaterialUpdateSession } from '../agent/material-update-session.js';
import { materialUpdateCleanupFailed, type MaterialUpdateWorkerResult } from '../agent/material-update-worker.js';
import type { ConnectionStore, PublicConnection } from './connection-store.js';
import { isChatGptConnection, type PublicChatGptConnection } from './chatgpt-connections.js';
import { isCopilotConnection, type PublicCopilotConnection } from './copilot-connections.js';

type Store = MaterialUpdateStoreApi & Pick<NovelStoreApi, 'getMaterialImageBytes'>;
export interface MaterialUpdateSubscriptionRunner<Connection> {
  get(id: string): Connection;
  /** Capture locally; authorize new requests only after recovery and budget checks. */
  createSession(expected: Connection, signal: AbortSignal): Promise<MaterialUpdateSession>;
}
type Connection = { kind: 'api'; value: PublicConnection }
  | { kind: 'chatgpt'; value: PublicChatGptConnection }
  | { kind: 'copilot'; value: PublicCopilotConnection };
interface Run {
  projectId: string; taskId: string; expected: MaterialUpdateExpectation;
  connection: Connection; stop: AbortController; done: Promise<MaterialUpdateWorkerResult | undefined>; drainFailure?: Error;
}
const fail = (code: string): never => { throw new DomainError(code, code); };

/** Owns local execution only. Candidate readiness never activates a design or rewrites prose. */
export class MaterialUpdateRunner {
  readonly #active = new Map<string, Run>();
  #closing = false;
  constructor(readonly store: Store, readonly connections: ConnectionStore,
    readonly chatgpt?: MaterialUpdateSubscriptionRunner<PublicChatGptConnection>,
    readonly copilot?: MaterialUpdateSubscriptionRunner<PublicCopilotConnection>) {}
  isActive(taskId: string): boolean { return this.#active.has(taskId); }
  connectionInUse(id: string): boolean { return [...this.#active.values()].some(run => run.connection.value.id === id); }
  assertProjectIdle(projectId: string): void {
    if ([...this.#active.values()].some(run => run.projectId === projectId)) fail('MATERIAL_UPDATE_BUSY');
  }
  private connection(id: string): Connection {
    if (this.#closing) fail('APP_CLOSING');
    if (isChatGptConnection(id)) {
      if (!this.chatgpt) fail('MATERIAL_UPDATE_CONNECTION_REQUIRED');
      return { kind: 'chatgpt', value: structuredClone(this.chatgpt!.get(id)) };
    }
    if (isCopilotConnection(id)) {
      if (!this.copilot) fail('MATERIAL_UPDATE_CONNECTION_REQUIRED');
      return { kind: 'copilot', value: structuredClone(this.copilot!.get(id)) };
    }
    return { kind: 'api', value: structuredClone(this.connections.get(id)) };
  }
  private assertConnection(run: Run): void {
    // Includes model/capabilities, name, endpoint/price where present, and revision.
    const value = run.connection.kind === 'api' ? this.connections.get(run.connection.value.id)
      : run.connection.kind === 'chatgpt' ? this.chatgpt!.get(run.connection.value.id) : this.copilot!.get(run.connection.value.id);
    if (hashNarrativeValue(value) !== hashNarrativeValue(run.connection.value)) fail('MATERIAL_UPDATE_CONNECTION_CHANGED');
  }
  start(projectId: string, input: CreateMaterialUpdateTask): MaterialUpdateTask {
    const connection = this.connection(input.connectionId), task = this.store.createMaterialUpdateTask(projectId, input);
    if (this.isActive(task.id) || !['queued', 'running'].includes(task.status)) return task;
    return this.launchTask(task, connection);
  }
  resume(projectId: string, taskId: string,
    options: { connectionId?: string; expected?: MaterialUpdateExpectation } = {}): MaterialUpdateTask {
    if (this.isActive(taskId)) fail('MATERIAL_UPDATE_BUSY');
    let task = this.store.getMaterialUpdateTask(projectId, taskId);
    if (task.status === 'ready' || task.status === 'activated') return task;
    const connection = this.connection(options.connectionId ?? task.connectionId);
    // A surviving live lease is never reset merely because this process lacks a local Run.
    if (task.status !== 'running') task = this.store.resumeMaterialUpdateTask(projectId, taskId, options);
    else {
      if (options.connectionId !== undefined && options.connectionId !== task.connectionId) fail('MATERIAL_UPDATE_BUSY');
      if (options.expected && (options.expected.fence !== task.fence || options.expected.restorationGeneration !== task.restorationGeneration))
        fail('MATERIAL_UPDATE_LEASE_LOST');
    }
    return this.launchTask(task, connection);
  }
  private launchTask(task: MaterialUpdateTask, connection: Connection): MaterialUpdateTask {
    if (this.#closing) fail('APP_CLOSING');
    if (!['queued', 'running'].includes(task.status) || this.isActive(task.id)) fail('MATERIAL_UPDATE_BUSY');
    const run: Run = { projectId: task.projectId, taskId: task.id,
      expected: { fence: task.fence, restorationGeneration: task.restorationGeneration }, connection,
      stop: new AbortController(), done: Promise.resolve(undefined) };
    this.#active.set(task.id, run);
    run.done = this.launch(run).finally(() => {
      if (!run.drainFailure && this.#active.get(task.id) === run) this.#active.delete(task.id);
    });
    void run.done.catch(() => {});
    return this.store.getMaterialUpdateTask(task.projectId, task.id);
  }
  private async launch(run: Run): Promise<MaterialUpdateWorkerResult | undefined> {
    let session: MaterialUpdateSession | undefined;
    try {
      run.stop.signal.throwIfAborted(); this.assertConnection(run);
      if (run.connection.kind === 'chatgpt') session = await this.chatgpt!.createSession(structuredClone(run.connection.value), run.stop.signal);
      else if (run.connection.kind === 'copilot') session = await this.copilot!.createSession(structuredClone(run.connection.value), run.stop.signal);
      else {
        const connection = run.connection.value;
        session = createApiMaterialUpdateSession(this.store, connection.profile, async () => {
          run.stop.signal.throwIfAborted(); this.assertConnection(run);
          const resolved = await this.connections.getResolved(connection.id);
          run.stop.signal.throwIfAborted(); this.assertConnection(run);
          if (hashNarrativeValue(resolved.connection) !== hashNarrativeValue(connection)) fail('MATERIAL_UPDATE_CONNECTION_CHANGED');
          return resolved.apiKey;
        }, { displayName: connection.displayName, connectionRevision: connection.revision });
      }
      run.stop.signal.throwIfAborted(); this.assertConnection(run);
      const result = await session.worker.run(run.projectId, run.taskId, run.stop.signal, run.expected, () => this.assertConnection(run));
      // One claim and one readiness transition belong to this execution. A
      // worker's catch snapshot may instead describe a newer owner's work.
      if (result.task.status === 'ready' && (result.task.fence !== run.expected.fence + 2
        || result.task.restorationGeneration !== run.expected.restorationGeneration)) fail('MATERIAL_UPDATE_LEASE_LOST');
      return result;
    } catch (error) {
      if (materialUpdateCleanupFailed(error)) run.drainFailure = error as Error;
      try {
        this.store.pauseQueuedMaterialUpdateTask(run.projectId, run.taskId, run.expected.fence,
          run.expected.restorationGeneration, run.drainFailure ? 'material-update-accounting-unavailable' : 'material-update-connection-unavailable');
      } catch {
        run.drainFailure ??= new DomainError('PERSISTENCE_ERROR', 'Material-update stop could not be confirmed.');
      }
    } finally {
      try { await session?.drain(); }
      catch { run.drainFailure ??= new DomainError('SESSION_DRAIN_FAILED', 'Material-update cleanup or accounting is unconfirmed.'); }
      if (run.drainFailure) throw run.drainFailure;
    }
  }
  pause(projectId: string, taskId: string): MaterialUpdateTask {
    const task = this.store.pauseMaterialUpdateTask(projectId, taskId);
    const run = this.#active.get(taskId); if (run?.projectId === projectId) run.stop.abort(); return task;
  }
  cancel(projectId: string, taskId: string): MaterialUpdateTask {
    const task = this.store.cancelMaterialUpdateTask(projectId, taskId);
    const run = this.#active.get(taskId); if (run?.projectId === projectId) run.stop.abort(); return task;
  }
  async wait(taskId: string): Promise<MaterialUpdateWorkerResult | undefined> { return await this.#active.get(taskId)?.done; }
  private async stop(runs: Run[], reason: string): Promise<void> {
    for (const run of runs) {
      run.stop.abort();
      try { this.store.pauseQueuedMaterialUpdateTask(run.projectId, run.taskId, run.expected.fence, run.expected.restorationGeneration, reason); }
      catch { run.drainFailure ??= new DomainError('PERSISTENCE_ERROR', 'Material-update stop could not be confirmed.'); }
    }
    const results = await Promise.allSettled(runs.map(run => run.done));
    if (runs.some(run => run.drainFailure) || results.some(result => result.status === 'rejected')) fail('SESSION_DRAIN_FAILED');
  }
  async stopProjectRuns(projectId: string): Promise<void> {
    await this.stop([...this.#active.values()].filter(run => run.projectId === projectId), 'material-update-interrupted');
  }
  async pauseConnections(ids: string[]): Promise<void> {
    const selected = new Set(ids);
    await this.stop([...this.#active.values()].filter(run => selected.has(run.connection.value.id)), 'material-update-connection-paused');
  }
  async close(): Promise<void> { this.#closing = true; await this.stop([...this.#active.values()], 'application-closed'); }
}
