import { ImageProviderClient, ImageProviderError, freezeImageRequest } from '../agent/image-provider.js';
import { ModelInvocationObserver, imageInvocationAccounting } from '../agent/model-invocation-observer.js';
import type { ImageParameters, ImageRequestReference, ImageRequestOutcome, ImageProviderErrorCode, ImageUsageEvidence } from '../agent/image-provider.js';
import { validateImageConnectionProfile } from '../app/image-connection-store.js';
import type { PublicImageConnection } from '../app/image-connection-store.js';
import type { BillingContextV2 } from '../billing/types.js';
import type { ModelErrorCode, ModelRequestOutcome, ModelUsage } from '../core/model-usage.js';
import { prepareGeneratedImage } from './admission.js';
import { imageTaskHash, validateImageBrief } from './domain.js';
import type { ImageStoreApi } from './store-api.js';
import type { ImageJson, ImageTaskLease, ImageRequestTicket, ImageObservation, StoredImageBrief, ReceivedImageOutput } from './types.js';

export type ImageGenerationErrorCode = ImageProviderErrorCode | 'IMAGE_GENERATION_SOURCE_CHANGED' |
  'IMAGE_GENERATION_REFERENCES' | 'IMAGE_GENERATION_ASPECT_RATIO' | 'IMAGE_GENERATION_RESERVATION' | 'IMAGE_GENERATION_PERSISTENCE';
/** No provider body, secret, execution ticket or arbitrary nested error leaves
 * this boundary. Pending means durable accounting must NOT be reclaimed. */
export class ImageGenerationError extends Error {
  constructor(readonly code: ImageGenerationErrorCode, readonly requestId: string | null,
    readonly output: ReceivedImageOutput | null, readonly accountingPending: boolean) {
    super(code); this.name = 'ImageGenerationError';
  }
}
export interface ImageGenerationInput {
  store: ImageStoreApi; lease: ImageTaskLease; brief: StoredImageBrief;
  connection: PublicImageConnection;
  /** ImageConnectionStore.credentialReader(id, revision), never a preloaded key. */
  getApiKey: () => Promise<string> | string;
  references: ImageRequestReference[]; parameters?: ImageParameters; signal?: AbortSignal;
  /** Trusted host dependency for loopback transport tests, never a model tool. */
  client?: Pick<ImageProviderClient, 'generate'>;
}
export interface ImageGenerationResult { requestId: string; output: ReceivedImageOutput; cancelled: boolean }

function sameRatio(value: unknown, wanted: string, separator: ':' | 'x'): boolean {
  if (typeof value !== 'string' || !(separator === ':' ? /^[1-9]\d{0,5}:[1-9]\d{0,5}$/u : /^[1-9]\d{0,5}x[1-9]\d{0,5}$/u).test(value)) return false;
  const [a, b] = value.split(separator).map(Number), [x, y] = wanted.split(':').map(Number);
  return a! * y! === b! * x!;
}
function usage(evidence?: ImageUsageEvidence): ModelUsage {
  const u = evidence?.usage;
  return u?.status === 'known' && u.inputTokens !== null && u.outputTokens !== null
    ? { status: 'known', inputTokens: u.inputTokens, outputTokens: u.outputTokens, cachedInputTokens: u.cachedInputTokens, reasoningTokens: null }
    : { status: 'unknown' };
}
function errorCode(code: ImageProviderErrorCode | undefined): ModelErrorCode {
  switch (code) {
    case 'IMAGE_PROVIDER_AUTH_REQUIRED': case 'IMAGE_PROVIDER_PERMISSION_DENIED': return 'AUTH_REQUIRED';
    case 'IMAGE_PROVIDER_RATE_LIMITED': return 'RATE_LIMITED';
    case 'IMAGE_PROVIDER_TIMEOUT': return 'TIMEOUT';
    case 'IMAGE_PROVIDER_CANCELLED': return 'CANCELLED';
    case 'IMAGE_PROVIDER_INVALID_REQUEST': case 'IMAGE_PROVIDER_CAPABILITY': return 'INVALID_REQUEST';
    case 'IMAGE_PROVIDER_UNAVAILABLE': return 'NETWORK';
    default: return 'PROTOCOL_ERROR';
  }
}
function billing(connection: PublicImageConnection): BillingContextV2 {
  const endpoint = connection.profile.endpoint;
  return { source: connection.profile.protocol === 'openrouter-images' ? 'openrouter' : 'custom-api', mode: 'api',
    displayName: connection.displayName, revision: connection.revision,
    ...(endpoint.source === 'openrouter-image-endpoints' && endpoint.providerTag !== null ? { pricing: {
      source: 'openrouter-image-endpoints' as const, modelId: endpoint.modelId, fetchedAt: endpoint.fetchedAt,
      providerTag: endpoint.providerTag, providerName: endpoint.providerName, pricing: structuredClone(endpoint.pricing),
    } } : {}) };
}

/** One joined, budgeted generation attempt. No retry or adoption is implicit.
 * All selection/capability checks finish before reserve, reserve precedes lazy
 * credential decryption, and output + fees precede closing the reservation. */
export async function runImageGeneration(input: ImageGenerationInput): Promise<ImageGenerationResult> {
  const { store, signal } = input, lease = structuredClone(input.lease), getApiKey = input.getApiKey;
  let ticket: ImageRequestTicket | undefined, output: ReceivedImageOutput | null = null, closed = false;
  let evidence: ImageUsageEvidence | undefined, cancelled = false, observedResponse = false;
  const fail = (code: ImageGenerationErrorCode): never => { throw new ImageGenerationError(code, ticket?.requestId ?? null, output, !!ticket && !closed); };
  const persist = <T>(body: () => T): T => { try { return body(); } catch { return fail('IMAGE_GENERATION_PERSISTENCE'); } };
  try {
    if (signal?.aborted) return fail('IMAGE_PROVIDER_CANCELLED');
    const connection = structuredClone(input.connection), profile = validateImageConnectionProfile(connection.profile);
    connection.profile = profile;
    const task = store.getImageTask(lease.projectId, lease.taskId), brief = store.getImageBrief(lease.projectId, input.brief.id);
    if (brief.projectId !== lease.projectId || brief.taskId !== lease.taskId || imageTaskHash(brief) !== imageTaskHash(input.brief)
      || imageTaskHash(brief.payload) !== brief.hash || imageTaskHash(task.context) !== task.contextHash) return fail('IMAGE_GENERATION_SOURCE_CHANGED');
    validateImageBrief(brief.payload, task.context);
    const parameters = structuredClone(input.parameters ?? {}), references = input.references;
    if (!Array.isArray(references) || references.length !== brief.payload.references.length
      || references.some((ref, index) => ref.id !== brief.payload.references[index]!.id || ref.expectedHash !== brief.payload.references[index]!.hash)) return fail('IMAGE_GENERATION_REFERENCES');
    // Do not silently discard the director's composition when the endpoint has
    // no explicit supported way to request the intended shape. Both supplied
    // fields must agree; freezeImageRequest checks the endpoint capability too.
    if (parameters.aspect_ratio === undefined && parameters.size === undefined
      || parameters.aspect_ratio !== undefined && !sameRatio(parameters.aspect_ratio, brief.payload.output.aspectRatio, ':')
      || parameters.size !== undefined && !sameRatio(parameters.size, brief.payload.output.aspectRatio, 'x')) return fail('IMAGE_GENERATION_ASPECT_RATIO');
    const request = freezeImageRequest({ connectionId: connection.id, connectionRevision: connection.revision,
      protocol: profile.protocol, baseUrl: profile.baseUrl, modelId: profile.modelId, endpoint: profile.endpoint,
      briefHash: brief.hash, prompt: brief.payload.prompt, parameters, references });
    const metadata = { connectionId: connection.id, modelId: profile.modelId, protocol: profile.protocol, billing: billing(connection) };
    const currentTicket = (requestId: string): ImageRequestTicket => {
      if (!ticket || requestId !== ticket.requestId) return fail('IMAGE_GENERATION_PERSISTENCE'); return ticket;
    };
    const invocation = new ModelInvocationObserver<undefined, ImageObservation>({
      beforeRequest: async () => {
        ticket = store.beginImageRequest(lease, { stage: 'generate', metadata, briefId: brief.id,
          request: structuredClone(request) as unknown as ImageJson }).ticket;
        return ticket.requestId;
      },
      ...imageInvocationAccounting(store, currentTicket),
      closeRequestAccounting: async id => { store.closeImageRequest(currentTicket(id)); },
    });
    await (input.client ?? new ImageProviderClient()).generate(request, {
      signal,
      reserve: async frozen => {
        if (frozen !== request || ticket) return fail('IMAGE_GENERATION_RESERVATION');
        try { return await invocation.reserve(); }
        catch { return fail('IMAGE_GENERATION_RESERVATION'); }
      },
      getApiKey,
      observe: async (requestId, observed) => {
        currentTicket(requestId);
        observedResponse = true;
        if (observed.source === 'image-response') evidence = structuredClone(observed);
        // A fee-store failure does not make an already paid response worthless.
        // Join the bounded response/decode so its valid original can still be
        // admitted, then report failure without closing the accounting channel.
        // The observer retains the write failure; allow the paid
        // response to finish decoding before that failure reaches the caller.
        try { await invocation.observe(observed); } catch {}
      },
      settle: async (requestId: string, outcome: ImageRequestOutcome) => {
        const owned = currentTicket(requestId);
        if (outcome.reply) {
          // A completed, potentially paid response is retained after abort or
          // lease replacement. The native admission capability uses actual raw
          // bytes, not the transport's serializable decoder result. Deliberately
          // do not send the cancelled request signal to this local decode.
          let prepared;
          try { prepared = await prepareGeneratedImage(lease.projectId, requestId, outcome.reply.raw, outcome.reply.preparation.format); }
          catch { return fail('IMAGE_GENERATION_PERSISTENCE'); }
          output = persist(() => store.recordReceivedImage(owned, prepared));
        }
        cancelled = outcome.status === 'cancelled' || !!signal?.aborted;
        const status = cancelled ? 'cancelled' : outcome.status === 'succeeded' ? 'succeeded' : 'failed';
        // The transport marks dispatch immediately before attempting fetch.
        // Only its explicit unstarted result proves zero; absent usage or a
        // missing image after an attempted request remains unknown.
        const unstarted = outcome.dispatched === false && outcome.responseComplete === false
          && outcome.status !== 'succeeded' && !outcome.reply && !observedResponse;
        const normalized: ModelRequestOutcome = { status, usage: unstarted
          ? { status: 'known', inputTokens: 0, outputTokens: 0, cachedInputTokens: null, reasoningTokens: null }
          : usage(evidence),
          errorCode: status === 'succeeded' ? null : status === 'cancelled' ? 'CANCELLED' : errorCode(outcome.errorCode) };
        try {
          // Image accounting requires every observation to be durable before
          // settlement. On failure it stays pending, with the original retained.
          await invocation.flush();
          await invocation.settle(normalized);
          await invocation.closeAccounting(); closed = true;
        } catch { return fail('IMAGE_GENERATION_PERSISTENCE'); }
      },
    });
    if (cancelled || signal?.aborted) return fail('IMAGE_PROVIDER_CANCELLED');
    if (!ticket || !output || !closed) return fail('IMAGE_GENERATION_PERSISTENCE');
    return { requestId: ticket.requestId, output, cancelled: false };
  } catch (error) {
    if (error instanceof ImageGenerationError) throw error;
    if (error instanceof ImageProviderError) return fail(error.code);
    return fail(ticket ? 'IMAGE_GENERATION_PERSISTENCE' : 'IMAGE_GENERATION_SOURCE_CHANGED');
  }
}
