import { DomainError } from '../core/domain.js';
import type { NovelStoreApi } from '../core/store-api.js';
import { createApiConnection } from '../agent/api-connection.js';
import { PiImageDirector } from '../agent/pi-image-director.js';
import type { ImageDirectorHooks, ImageDirectorSession } from '../agent/image-director-session.js';
import { imageInvocationAccounting } from '../agent/model-invocation-observer.js';
import { runImageGeneration } from '../images/generation.js';
import { IMAGE_PROVIDER_LIMITS, validateImageParameters, type ImageParameters } from '../agent/image-provider.js';
import { imageTaskStable, validateImageTaskInput } from '../images/domain.js';
import { imageTaskRepairState } from '../images/repair.js';
import type { ImageTask, ImageTaskInput, ImageTaskLease, ImageRequestTicket, ImageRequestMetadata, StoredImageBrief, ReceivedImageOutput, ImageRunSettings } from '../images/types.js';
import type { ConnectionStore, PublicConnection } from './connection-store.js';
import type { ImageConnectionStore, PublicImageConnection } from './image-connection-store.js';
import { isChatGptConnection, type PublicChatGptConnection } from './chatgpt-connections.js';
import { isCopilotConnection, type PublicCopilotConnection } from './copilot-connections.js';

export type { ImageRunSettings } from '../images/types.js';
export interface StartImageRun extends ImageTaskInput, ImageRunSettings {}
export interface ImageSubscriptionDirector<Connection> {
  get(id: string): Connection;
  createDirector(connection: Connection, hooks: ImageDirectorHooks, signal: AbortSignal): Promise<ImageDirectorSession>;
}
type Director = { kind: 'api'; connection: PublicConnection }
  | { kind: 'chatgpt'; connection: PublicChatGptConnection }
  | { kind: 'copilot'; connection: PublicCopilotConnection };
interface Run {
  projectId: string; taskId: string; lease: ImageTaskLease;
  task: ImageTask;
  director: Director; image: PublicImageConnection;
  settings: ImageRunSettings; stop: AbortController; done: Promise<void>;
  drainFailure?: Error;
}
interface Configuration { director: Director; image: PublicImageConnection; settings: ImageRunSettings }
function directorMetadata(director: Director): ImageRequestMetadata {
  const { connection } = director;
  if (director.kind === 'api') {
    const { profile, revision } = director.connection;
    return { connectionId: connection.id, modelId: profile.modelId, protocol: profile.protocol,
      billing: { source: profile.preset === 'openrouter' ? 'openrouter' : 'custom-api', mode: 'api',
        displayName: connection.displayName, revision, ...(profile.pricing ? { pricing: profile.pricing } : {}) } };
  }
  return { connectionId: connection.id, modelId: connection.profile.modelId,
    protocol: director.kind === 'chatgpt' ? 'openai-responses' : 'copilot-sdk',
    billing: { source: director.kind, mode: 'subscription', displayName: connection.displayName, revision: connection.updatedAt } };
}
function aspectRatio(value: unknown, separator = ':'): string | null {
  if (typeof value !== 'string') return null;
  const parts = value.split(separator).map(Number);
  if (parts.length !== 2 || parts.some(n => !Number.isSafeInteger(n) || n < 1 || n > 100_000)) return null;
  let a = parts[0]!, b = parts[1]!;
  while (b) { const next = a % b; a = b; b = next; }
  return `${parts[0]! / a}:${parts[1]! / a}`;
}
function outputRatios(image: PublicImageConnection, settings: ImageRunSettings): string[] {
  const parameters = image.profile.endpoint.parameters;
  const known = new Set<string>();
  for (const [name, separator] of [['aspect_ratio', ':'], ['size', 'x']] as const) {
    const capability = parameters[name];
    if (capability?.type === 'enum') for (const value of capability.values) { const ratio = aspectRatio(value, separator); if (ratio) known.add(ratio); }
  }
  const selected: string[] = [];
  for (const [name, separator] of [['aspect_ratio', ':'], ['size', 'x']] as const) {
    const value = settings.parameters?.[name];
    if (value !== undefined) {
      const capability = parameters[name], ratio = aspectRatio(value, separator);
      if (!ratio || !(capability?.type === 'enum' && capability.values.includes(String(value)) || name === 'size' && capability?.type === 'boolean')) fail('IMAGE_GENERATION_ASPECT_RATIO');
      selected.push(ratio);
    }
  }
  if (new Set(selected).size > 1) fail('IMAGE_GENERATION_ASPECT_RATIO');
  const result = selected.length ? [selected[0]!] : [...known];
  if (!result.length || result.some(value => !/^[1-9]\d?:[1-9]\d?$/u.test(value))) fail('IMAGE_GENERATION_ASPECT_RATIO');
  return result;
}
function fail(code: string): never { throw new DomainError(code, code); }
function reason(error: unknown): string {
  const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
  return /^[A-Z][A-Z0-9_]{0,100}$/u.test(code) ? code : 'IMAGE_RUNTIME_FAILED';
}

/** A local owner of image runs. Model tools never receive this host, leases or secrets. */
export class ImageRunner {
  readonly #active = new Map<string, Run>();
  #closing = false;
  constructor(readonly store: NovelStoreApi, readonly connections: ConnectionStore, readonly images: ImageConnectionStore,
    readonly chatgpt?: ImageSubscriptionDirector<PublicChatGptConnection>, readonly copilot?: ImageSubscriptionDirector<PublicCopilotConnection>) {}
  isActive(taskId: string): boolean { return this.#active.has(taskId); }
  assertProjectIdle(projectId: string): void {
    if ([...this.#active.values()].some(run => run.projectId === projectId)) fail('IMAGE_TASK_BUSY');
  }
  connectionInUse(id: string): boolean {
    return [...this.#active.values()].some(run => run.director.connection.id === id || run.image.id === id);
  }
  #configuration(input: ImageRunSettings, referenceCount: number) {
    if (this.#closing) fail('APP_CLOSING');
    if (!input || typeof input.directorConnectionId !== 'string' || typeof input.imageConnectionId !== 'string') fail('IMAGE_CONNECTION_REQUIRED');
    let director: Director;
    if (isChatGptConnection(input.directorConnectionId)) {
      if (!this.chatgpt) fail('IMAGE_DIRECTOR_CONNECTION_UNSUPPORTED');
      const connection = this.chatgpt.get(input.directorConnectionId);
      if (connection.profile.imageInput !== true) fail('IMAGE_DIRECTOR_VISION_REQUIRED');
      director = { kind: 'chatgpt', connection };
    } else if (isCopilotConnection(input.directorConnectionId)) {
      if (!this.copilot) fail('IMAGE_DIRECTOR_CONNECTION_UNSUPPORTED');
      director = { kind: 'copilot', connection: this.copilot.get(input.directorConnectionId) };
    } else {
      const connection = this.connections.get(input.directorConnectionId);
      if (connection.profile.imageInput !== true) fail('IMAGE_DIRECTOR_VISION_REQUIRED');
      director = { kind: 'api', connection };
    }
    const image = this.images.get(input.imageConnectionId);
    validateImageParameters(image.profile.endpoint, input.parameters ?? {}, referenceCount);
    outputRatios(image, input);
    return { director: structuredClone(director), image, settings: structuredClone(input) };
  }
  start(projectId: string, input: StartImageRun): ImageTask {
    validateImageTaskInput({ target: input.target, policy: input.policy, intent: input.intent, references: input.references });
    if (input.policy.maxBriefRequests < input.references.length + (input.target.kind === 'chapter' ? 2 : 1)) fail('IMAGE_BRIEF_BUDGET_TOO_SMALL');
    const config = this.#configuration({ directorConnectionId: input.directorConnectionId, imageConnectionId: input.imageConnectionId,
      ...(input.parameters !== undefined ? { parameters: input.parameters } : {}) }, input.references?.length ?? 0);
    const task = this.store.createImageTask(projectId, { target: input.target, policy: input.policy, intent: input.intent, references: input.references });
    this.#launch(task, config);
    return this.store.getImageTask(projectId, task.id);
  }
  resume(projectId: string, taskId: string, settings: ImageRunSettings): ImageTask {
    if (this.isActive(taskId)) fail('IMAGE_TASK_BUSY');
    let task = this.store.getImageTask(projectId, taskId);
    const config = this.#configuration(settings, task.context.references.length);
    if (['paused', 'blocked'].includes(task.status)) task = this.store.resumeImageTask(projectId, taskId);
    this.#launch(task, config);
    return this.store.getImageTask(projectId, taskId);
  }
  pause(projectId: string, taskId: string): ImageTask {
    const task = this.store.pauseImageTask(projectId, taskId);
    this.#active.get(taskId)?.stop.abort();
    return task;
  }
  cancel(projectId: string, taskId: string): ImageTask {
    const task = this.store.cancelImageTask(projectId, taskId);
    this.#active.get(taskId)?.stop.abort();
    return task;
  }
  /** Explicit human selection has no provider request and still verifies target CAS. */
  adopt(projectId: string, taskId: string, input: { outputId: string; reviewId: string; expectedBindingRevision: number }) {
    if (this.#closing) fail('APP_CLOSING');
    if (this.isActive(taskId)) fail('IMAGE_TASK_BUSY');
    const task = this.store.getImageTask(projectId, taskId);
    if (task.status === 'completed') {
      const binding = this.store.getImageBinding(projectId, task.targetKey);
      if (binding?.outputId === input.outputId && binding.reviewId === input.reviewId && binding.revision === input.expectedBindingRevision + 1) return binding;
      fail('IMAGE_TASK_TERMINAL');
    }
    if (['paused', 'blocked'].includes(task.status)) this.store.resumeImageTask(projectId, taskId);
    const lease = this.store.claimImageTask(projectId, taskId);
    try { return this.store.adoptImage(lease, { ...input, mode: 'manual' }); }
    catch (error) { try { this.store.blockImageTask(lease, reason(error)); } catch {} throw error; }
  }
  async wait(taskId: string): Promise<void> { await this.#active.get(taskId)?.done; }
  async stopProjectRuns(projectId: string): Promise<void> {
    const active = [...this.#active.values()].filter(run => run.projectId === projectId);
    for (const run of active) run.stop.abort();
    await Promise.all(active.map(run => run.done));
  }
  async pauseConnections(ids: string[]): Promise<void> {
    const selected = new Set(ids), active = [...this.#active.values()].filter(run => selected.has(run.director.connection.id) || selected.has(run.image.id));
    for (const run of active) {
      try { this.store.pauseOwnedImageTask(run.lease, 'connection-disconnected'); } catch {}
      run.stop.abort();
    }
    await Promise.all(active.map(run => run.done));
  }
  #launch(task: ImageTask, config: Configuration): void {
    const lease = this.store.claimImageTask(task.projectId, task.id);
    const run: Run = { projectId: task.projectId, taskId: task.id, task: structuredClone(task), lease, ...config, stop: new AbortController(), done: Promise.resolve() };
    this.#active.set(task.id, run);
    run.done = Promise.resolve().then(() => this.#execute(run)).finally(() => { if (!run.drainFailure) this.#active.delete(task.id); });
    void run.done.catch(() => {});
  }
  #assertDirector(run: Run): void {
    if (run.stop.signal.aborted) fail('CANCELLED');
    const { director } = run;
    const current = director.kind === 'api' ? this.connections.get(director.connection.id)
      : director.kind === 'chatgpt' ? this.chatgpt!.get(director.connection.id) : this.copilot!.get(director.connection.id);
    if (imageTaskStable(current) !== imageTaskStable(director.connection)) fail('CONNECTION_CONFLICT');
  }
  async #createDirector(run: Run, hooks: ImageDirectorHooks): Promise<ImageDirectorSession> {
    this.#assertDirector(run);
    if (run.director.kind === 'chatgpt') return this.chatgpt!.createDirector(run.director.connection, hooks, run.stop.signal);
    if (run.director.kind === 'copilot') return this.copilot!.createDirector(run.director.connection, hooks, run.stop.signal);
    const connection = run.director.connection;
    return new PiImageDirector({ connect: ({ hooks: requestHooks, imageTransport }) => createApiConnection(connection.profile, async () => {
      this.#assertDirector(run);
      const resolved = await this.connections.getResolved(connection.id);
      this.#assertDirector(run);
      if (resolved.connection.revision !== connection.revision) fail('CONNECTION_CONFLICT');
      return resolved.apiKey;
    }, { hooks: requestHooks, imageTransport }), hooks, maxModelTurns: 100 });
  }
  async #execute(run: Run): Promise<void> {
    const { projectId, taskId, lease, stop } = run;
    const heartbeat = setInterval(() => {
      try { this.store.heartbeatImageTask(lease); } catch { stop.abort(); }
    }, 10_000);
    heartbeat.unref();
    const task = run.task;
    let expectedBindingRevision = 0;
    let brief: StoredImageBrief | undefined, output: ReceivedImageOutput | undefined;
    let repairReviewId: string | undefined;
    let admissionFailure: unknown;
    const tickets = new Map<string, ImageRequestTicket>();
    const ticket = (id: string) => tickets.get(id) ?? fail('IMAGE_REQUEST_OWNER');
    const hooks: ImageDirectorHooks = {
      beforeRequest: async stage => {
        let state;
        try {
          this.#assertDirector(run);
          state = this.store.beginImageRequest(lease, { stage, metadata: directorMetadata(run.director),
            ...(stage === 'review' ? { briefId: brief!.id, outputId: output!.id } : {}),
            ...(stage === 'brief' && repairReviewId ? { repairReviewId } : {}) });
        } catch (error) { admissionFailure = error; throw error; }
        tickets.set(state.ticket.requestId, state.ticket);
        return state.ticket.requestId;
      },
      ...imageInvocationAccounting(this.store, ticket),
      recordReviewDelivery: async (id, capability) => { this.store.recordImageReviewDelivery(ticket(id), capability); },
      recordRepairDelivery: async (id, capability) => { this.store.recordImageReviewDelivery(ticket(id), capability); },
      saveBrief: async (id, payload) => this.store.saveImageBrief(lease, id, payload),
      saveReview: async (id, payload) => this.store.saveImageReview(lease, id, payload),
      closeRequest: async id => { this.store.closeImageRequest(ticket(id)); tickets.delete(id); },
    };
    try {
      // A locally complete review can be adopted without starting a provider or
      // reading its model catalog. Resolve only the first missing director stage.
      let director: ImageDirectorSession | undefined;
      const resolveDirector = async () => director ??= await this.#createDirector(run, hooks);
      expectedBindingRevision = this.store.getImageBinding(projectId, task.targetKey)?.revision ?? 0;
      const references = this.store.getImageTaskReferences(projectId, taskId);
      if (references.some(item => item.bytes.byteLength > IMAGE_PROVIDER_LIMITS.referenceBytes)
        || references.reduce((n, item) => n + item.bytes.byteLength, 0) > IMAGE_PROVIDER_LIMITS.referenceTotalBytes) fail('IMAGE_GENERATION_REFERENCES');
      for (;;) {
        if (stop.signal.aborted) fail('CANCELLED');
        // Derive the immutable predecessor chain on every boundary. Restored
        // orphan fees, open requests or a partial paid stage cannot be guessed
        // away by choosing the latest timestamp or beginning another round.
        const state = imageTaskRepairState(task, this.store.getImageTaskHistory(projectId, taskId));
        brief = state.brief ?? undefined; output = state.output ?? undefined;
        if (state.next === 'stopped') fail(state.reason ?? 'IMAGE_PREVIOUS_ATTEMPT_UNRESOLVED');
        if (state.next === 'brief' || state.next === 'repair') {
          if (state.next === 'repair' && !state.repair) fail('IMAGE_PREVIOUS_ATTEMPT_UNRESOLVED');
          const repair = state.repair ? this.store.getImageRepairContext(projectId, taskId, state.repair.review.id) : null;
          repairReviewId = repair?.review.id;
          try {
            await (await resolveDirector()).brief({ taskId, context: task.context, references,
              ...(repair ? { repair: { context: repair, view: this.store.getImageOutputBytes(projectId, repair.output.id, 'view') } } : {}),
              outputOptions: { aspectRatios: outputRatios(run.image, run.settings) } }, stop.signal);
          } finally { repairReviewId = undefined; }
          continue;
        }
        if (!brief) fail('IMAGE_PREVIOUS_ATTEMPT_UNRESOLVED');
        if (state.next === 'generate') {
          // A resumed brief must still have an available visual reviewer before
          // a newly selected drawing service spends another generation.
          await resolveDirector();
          const parameters: ImageParameters = { ...run.settings.parameters };
          const ratio = run.image.profile.endpoint.parameters.aspect_ratio;
          if (parameters.size === undefined && parameters.aspect_ratio === undefined && ratio?.type === 'enum') parameters.aspect_ratio = ratio.values.find(value => aspectRatio(value) === aspectRatio(brief!.payload.output.aspectRatio));
          if (parameters.aspect_ratio === undefined) delete parameters.aspect_ratio;
          if (parameters.aspect_ratio === undefined && parameters.size === undefined) {
            const sizes = run.image.profile.endpoint.parameters.size;
            const [rw, rh] = brief.payload.output.aspectRatio.split(':').map(Number);
            if (sizes?.type === 'enum') parameters.size = sizes.values.find(size => {
              const match = /^(\d+)x(\d+)$/u.exec(size);
              return !!match && Number(match[1]) * rh! === Number(match[2]) * rw!;
            });
            if (parameters.size === undefined) delete parameters.size;
          }
          const chosen = brief.payload.references.map(ref => {
            const source = references.find(item => item.source.id === ref.id && item.source.hash === ref.hash) ?? fail('IMAGE_SOURCE_SCOPE');
            return { id: source.source.id, bytes: source.bytes, mimeType: source.mimeType, expectedHash: source.source.hash };
          });
          await runImageGeneration({ store: this.store, lease, brief, connection: run.image,
            getApiKey: this.images.credentialReader(run.image.id, run.image.revision), references: chosen, parameters, signal: stop.signal });
          continue;
        }
        if (!output) fail('IMAGE_PREVIOUS_ATTEMPT_UNRESOLVED');
        if (state.next === 'review') {
          await (await resolveDirector()).review({ taskId, context: task.context, brief, output,
            view: this.store.getImageOutputBytes(projectId, output.id, 'view') }, stop.signal);
          continue;
        }
        if (state.next !== 'adopt' || state.review?.payload.status !== 'pass') fail('IMAGE_REVIEW_REQUIRED');
        if (stop.signal.aborted) fail('CANCELLED');
        if (!task.policy.autoAdopt) { this.store.pauseOwnedImageTask(lease, 'awaiting-image-adoption'); return; }
        this.store.adoptImage(lease, { outputId: output.id, reviewId: state.review.id, expectedBindingRevision, mode: 'automatic' });
        return;
      }
    } catch (error) {
      // A replacement owner, cancellation or restore invalidates this lease.
      // Only a still-current owner may change its own final task state.
      try {
        if (stop.signal.aborted) this.store.pauseOwnedImageTask(lease, 'image-run-stopped');
        else this.store.blockImageTask(lease, reason(admissionFailure ?? error));
      } catch {}
      if (['PERSISTENCE_ERROR', 'SESSION_DRAIN_FAILED', 'IMAGE_GENERATION_PERSISTENCE'].includes(reason(error))) {
        run.drainFailure = new DomainError('SESSION_DRAIN_FAILED', 'Image transport cleanup or accounting is unconfirmed.');
        throw run.drainFailure;
      }
    } finally { clearInterval(heartbeat); }
  }
  async close(): Promise<void> {
    this.#closing = true;
    const active = [...this.#active.values()];
    for (const run of active) {
      try { this.store.pauseOwnedImageTask(run.lease, 'application-closed'); } catch {}
      run.stop.abort();
    }
    await Promise.all(active.map(run => run.done));
  }
}
