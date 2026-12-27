import { isLocalConnection } from './local-models.js';
import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import type { NovelJob } from '../core/types.js';
import type { ModelBudget } from '../core/model-usage.js';
import { createApiWritingSession } from '../agent/api-writing-session.js';
import { ChapterWorker } from '../agent/chapter-worker.js';
import { routedSession } from '../agent/writing-router.js';
import type { AuthorDesk, WritingPreferences } from './author-desk.js';
import { FixtureProvider } from '../agent/fixture-provider.js';
import type { ConnectionStore } from './connection-store.js';
import { isChatGptConnection } from './chatgpt-connections.js';
import { isCopilotConnection } from './copilot-connections.js';
import type { LiteraryExtensionFactory } from '../agent/extension-tools.js';
import type { ConfigureRestoredJob } from '../backup/types.js';
import type { ConfigureImportJob } from '../manuscript/types.js';

export type WritingSession = ReturnType<typeof createApiWritingSession>;
export interface SubscriptionRunner {
  get(id: string): unknown;
  createSession(id: string, signal: AbortSignal): Promise<WritingSession>;
}

type StageOptions = Partial<Pick<WritingPreferences, 'planningId' | 'reviewId' | 'pauseAfterDesign'>>;
function connectionsFor(id: string, route?: StageOptions) {
  return [...new Set([id, route?.planningId ?? id, route?.reviewId ?? id])];
}
interface ActiveRun { projectId: string; jobId: string; connectionIds: string[]; queuedFence: number; stop: AbortController; done: Promise<void>; drainFailure?: DomainError }
export class JobRunner {
  readonly #active = new Map<string, ActiveRun>();
  #closing = false;
  constructor(readonly store: NovelStoreApi, readonly connections: ConnectionStore, readonly allowFixture = false,
    readonly subscription?: SubscriptionRunner, readonly copilot?: SubscriptionRunner, readonly extensions?: LiteraryExtensionFactory,
    readonly localModels?: SubscriptionRunner, readonly desk?: AuthorDesk) {}
  isActive(jobId: string): boolean { return this.#active.has(jobId); }
  /** Completion includes transport/tool/accounting settlement, not merely the last chapter commit. */
  async wait(jobId: string): Promise<void> { await this.#active.get(jobId)?.done; }
  /** Stop only the selected runtime after its durable owner has been fenced. */
  async stopRun(jobId: string): Promise<void> {
    const run = this.#active.get(jobId); if (!run) return;
    run.stop.abort(); await this.join([run]);
  }
  private async join(runs: ActiveRun[]): Promise<void> {
    const results = await Promise.allSettled(runs.map(run => run.done));
    if (results.some(result => result.status === 'rejected')) throw new DomainError('SESSION_DRAIN_FAILED', 'Writing transport cleanup or accounting is unconfirmed.');
  }
  assertProjectIdle(projectId: string): void {
    if ([...this.#active.values()].some(run => run.projectId === projectId)) throw new DomainError('JOB_BUSY', 'Pause and wait for this project to stop before restoring.');
  }
  reconnect(projectId: string, jobId: string, input: ConfigureRestoredJob): NovelJob {
    this.#assertOpen(); this.assertProjectIdle(projectId); this.#getConnection(input.connectionId);
    if (isLocalConnection(input.connectionId)) {
      const job = this.store.getJob(projectId, jobId);
      if (job.kind === 'append') {
        const creation = this.store.getJobCreation(projectId, jobId);
        const state = creation.state;
        if (!creation.design && state?.input.version === 'creation-input-v4' && state.intake
            && state.intake.completed.length < state.intake.workItems.length && state.input.sources.some(item => item.kind === 'image'))
          throw new DomainError('LOCAL_TEXT_ONLY', 'Unfinished image intake requires a vision connection.');
      }
      if (job.revision?.structure || job.bookCompletionTaskId || this.store.getMaterialUpdateTaskIdForChild(projectId, 'write', jobId)
          || this.store.getStructurePlanTaskIdForWriter(projectId, jobId))
        throw new DomainError('LOCAL_TEXT_ONLY', 'Managed book tasks require a full connection.');
    }
    return this.store.configureRestoredJob(projectId, jobId, input);
  }
  configureImport(projectId: string, jobId: string, input: ConfigureImportJob): NovelJob {
    this.#assertOpen(); this.assertProjectIdle(projectId); this.#getConnection(input.connectionId);
    return this.store.configureImportJob(projectId, jobId, input);
  }
  /** The archive transaction has already fenced all writers before transports are stopped. */
  async stopProjectRuns(projectId: string): Promise<void> {
    const active = [...this.#active.values()].filter(run => run.projectId === projectId);
    for (const run of active) run.stop.abort();
    await this.join(active);
  }
  #jobConnections(projectId: string, jobId: string) {
    const id = this.store.getJobConnectionId(projectId, jobId);
    return id ? connectionsFor(id, this.desk?.writing(this.store, projectId, jobId)) : [];
  }
  connectionInUse(connectionId: string): boolean {
    return [...this.#active.values()].some(run => run.connectionIds.includes(connectionId)) || this.store.listProjects().some(p => this.store.listJobs(p.id).some(j =>
      ['queued', 'running'].includes(j.status) && this.#jobConnections(p.id, j.id).includes(connectionId)));
  }
  #assertOpen(): void { if (this.#closing) throw new DomainError('APP_CLOSING', 'Application is closing.'); }
  #subscriptionFor(id: string): SubscriptionRunner | undefined {
    if (isLocalConnection(id)) return this.localModels;
    if (isChatGptConnection(id)) return this.subscription;
    if (isCopilotConnection(id)) return this.copilot;
  }
  #getConnection(id: string): void {
    if (this.allowFixture && id === 'fixture') return;
    (this.#subscriptionFor(id) ?? this.connections).get(id);
  }
  start(projectId: string, connectionId: string, targetChapters: number, budget: ModelBudget, pauseAfterChapter = false, stages: StageOptions = {}): NovelJob {
    this.#assertOpen();
    this.assertProjectIdle(projectId);
    const { planningId = connectionId, reviewId = connectionId, pauseAfterDesign = false } = stages;
    const route = { connectionId, planningId, reviewId, pauseAfterDesign, targetChapters, budget, pauseAfterChapter };
    const ids = connectionsFor(connectionId, route);
    const stageModels = ids.length > 1 || pauseAfterDesign;
    if (stageModels && !this.desk) throw new DomainError('STAGES_UNAVAILABLE', 'A local writing profile is required.');
    for (const id of ids) this.#getConnection(id);
    if (isLocalConnection(planningId) && !this.store.getProject(projectId).acceptedChapterCount && !this.store.getCurrentCreationDesignRef(projectId) &&
        this.store.getSelectedMaterials(projectId).some(m => ['png', 'jpeg', 'webp'].includes(m.format)))
      throw new DomainError('LOCAL_TEXT_ONLY', 'Opening with reference images requires a vision connection.');
    const job = this.store.createJob(projectId, targetChapters, { connectionId, budget, stageModels });
    try { this.desk?.remember(this.store, projectId, job.id, route); }
    catch {
      this.store.cancelJob(projectId, job.id);
      throw new DomainError('STAGES_UNAVAILABLE', 'Could not save the model choices. No writing was started.');
    }
    this.#launch(job, connectionId, pauseAfterChapter, route);
    return this.store.getJob(projectId, job.id);
  }
  revise(projectId: string, input: Parameters<NovelStoreApi['createRevisionJob']>[1] & { connectionId: string }): NovelJob {
    this.#assertOpen();
    this.assertProjectIdle(projectId);
    this.#getConnection(input.connectionId);
    const job = this.store.createRevisionJob(projectId, input);
    this.#launch(job, input.connectionId);
    return this.store.getJob(projectId, job.id);
  }
  reviseNetwork(projectId: string, input: Parameters<NovelStoreApi['createNetworkRevision']>[1]) {
    this.#assertOpen();
    // Replaying the same user action must work during execution or after cancel,
    // publication and restore. It never implicitly restarts the old task.
    const existing = this.store.findNetworkRevision(projectId, input);
    if (existing) return existing;
    this.assertProjectIdle(projectId); this.#getConnection(input.connectionId);
    const result = this.store.createNetworkRevision(projectId, input);
    if (!result.replayed) this.#launch(result.job, input.connectionId);
    return { ...result, job: this.store.getJob(projectId, result.job.id) };
  }
  resume(projectId: string, jobId: string, budget?: ModelBudget, pauseAfterChapter = false): NovelJob {
    this.#assertOpen();
    this.assertProjectIdle(projectId);
    if (this.isActive(jobId)) throw new DomainError('JOB_BUSY', 'Writing is still stopping or running.');
    const connectionId = this.store.getJobConnectionId(projectId, jobId);
    if (!connectionId) throw new DomainError('CONNECTION_REQUIRED', 'This job has no saved model connection.');
    const route = this.desk?.writing(this.store, projectId, jobId);
    if ((route && route.connectionId !== connectionId) ||
        (!route && this.store.hasWritingRoute(projectId, jobId) && !this.store.getJobRecovery(projectId, jobId)))
      throw new DomainError('STAGES_UNAVAILABLE', 'The original model choices are unavailable. Cancel this task before starting a new one.');
    for (const id of connectionsFor(connectionId, route)) this.#getConnection(id);
    if (pauseAfterChapter && this.store.getJob(projectId, jobId).kind !== 'append')
      throw new DomainError('INVALID_INPUT', 'Only ordinary writing supports chapter checkpoints.');
    const job = this.store.prepareJobResume(projectId, jobId, budget);
    this.#launch(job, connectionId, pauseAfterChapter, route);
    return this.store.getJob(projectId, jobId);
  }
  pause(projectId: string, jobId: string): NovelJob {
    const job = this.store.pauseJob(projectId, jobId, 'user-paused');
    this.#active.get(jobId)?.stop.abort();
    return job;
  }
  cancel(projectId: string, jobId: string): NovelJob {
    const job = this.store.cancelJob(projectId, jobId);
    this.#active.get(jobId)?.stop.abort();
    return job;
  }
  async pauseConnections(ids: string[]): Promise<void> {
    const selected = new Set(ids);
    for (const project of this.store.listProjects()) for (const job of this.store.listJobs(project.id)) {
      if (['queued', 'running'].includes(job.status) && this.#jobConnections(project.id, job.id).some(id => selected.has(id))) this.pause(project.id, job.id);
    }
    const active = [...this.#active.values()].filter(run => run.connectionIds.some(id => selected.has(id)));
    for (const run of active) run.stop.abort();
    await this.join(active);
  }
  async #open(id: string, signal: AbortSignal): Promise<WritingSession> {
    if (this.allowFixture && id === 'fixture') return { worker: new ChapterWorker(this.store, new FixtureProvider()), async drain() {} };
    const provider = this.#subscriptionFor(id);
    if (provider) return provider.createSession(id, signal);
    const resolved = await this.connections.getResolved(id);
    signal.throwIfAborted();
    return createApiWritingSession(this.store, resolved.profile, resolved.apiKey, { extensions: this.extensions,
      displayName: resolved.connection.displayName, connectionRevision: resolved.connection.revision });
  }
  #launch(job: NovelJob, connectionId: string, pauseAfterChapter = false, route?: WritingPreferences): void {
    const { projectId, id: jobId } = job;
    const stop = new AbortController();
    const run: ActiveRun = { projectId, jobId, connectionIds: connectionsFor(connectionId, route), queuedFence: job.fence, stop, done: Promise.resolve() };
    this.#active.set(jobId, run);
    run.done = Promise.resolve().then(async () => {
      let session: WritingSession | undefined;
      try {
        session = route && run.connectionIds.length > 1
          ? routedSession(this.store, route, id => this.#open(id, stop.signal), stop.signal)
          : await this.#open(connectionId, stop.signal);
        if (stop.signal.aborted) return;
        await session.worker.run(projectId, jobId, { signal: stop.signal, pauseAfterChapter, pauseAfterDesign: route?.pauseAfterDesign, providerTimeoutMs: 600_000 });
      } catch (error) {
        // Never log decrypted secrets or provider bodies. Preserve the job for recovery.
        this.store.pauseQueuedJob(projectId, jobId, run.queuedFence, error instanceof DomainError && error.code === 'LOCAL_ACCOUNT_CHANGED'
          ? 'local-account-changed' : isLocalConnection(connectionId) ? 'local-login-unavailable' : 'connection-unavailable');
      } finally {
        try { await session?.drain(); }
        catch {
          run.drainFailure = new DomainError('SESSION_DRAIN_FAILED', 'Writing transport cleanup or accounting is unconfirmed.');
          // The worker already fences its own running-job writes. Late accounting
          // failure must never pause a replacement owner in another process.
          this.store.pauseQueuedJob(projectId, jobId, run.queuedFence, 'accounting-unavailable');
          throw run.drainFailure;
        }
      }
    }).finally(() => { if (!run.drainFailure && this.#active.get(jobId) === run) this.#active.delete(jobId); });
    // UI starts are asynchronous; explicit wait/stop still observe a failed join.
    void run.done.catch(() => {});
  }
  async close(): Promise<void> {
    this.#closing = true;
    for (const run of this.#active.values()) {
      run.stop.abort();
      // Preflight has no lease; only its unchanged queue generation is ours to stop.
      // Claimed work is paused by ChapterWorker's atomic pauseOwnedJob on abort.
      this.store.pauseQueuedJob(run.projectId, run.jobId, run.queuedFence, 'application-closed');
    }
    await this.join([...this.#active.values()]);
  }
}
