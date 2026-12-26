import { CopilotClient, RuntimeConnection, type CopilotSession, type ProviderConfig, type Tool } from '@github/copilot-sdk';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import type { CopilotAuthorization } from '../auth/copilot-types.js';
import { validatePreparedPng } from '../materials/image-contract.js';
import { imageTaskStable } from '../images/domain.js';
import type { StoredImageBrief, StoredImageReview } from '../images/types.js';
import { createImageDirectorOperation, imageDirectorLimits, validateImageDirectorHooks } from './image-director-operation.js';
import { PiImageDirectorError, type ImageDirectorHooks, type ImageDirectorSession, type ImageDirectorStage, type ImageBriefInput, type ImageReviewInput } from './image-director-session.js';
import { CopilotHttpHandler, CopilotProviderError, copilotErrorCode, copilotRace } from './copilot-request-handler.js';
import { copilotBundledRuntimePath, discardCopilotStderr, retainCopilotProcess, stopCopilotRuntime } from './copilot-runtime-compat.js';
import { COPILOT_TOKEN_MINIMUM_MS, createCopilotTokenProvider } from './copilot-token-provider.js';

export interface CopilotImageDirectorOptions {
  accountId: string; modelId: string; authorization: CopilotAuthorization; hooks: ImageDirectorHooks;
  experimental: true; supportsVision: true;
  maxModelTurns?: number; maxToolCalls?: number; maxInputChars?: number; maxOutputChars?: number; timeoutMs?: number;
  /** Trusted offline dependencies, never accepted from saved profiles or HTTP. */
  testOnly?: { runtimePath?: string; provider?: ProviderConfig; fetch?: typeof globalThis.fetch; stopRuntime?: typeof stopCopilotRuntime };
}
function drainFailure(): Error & { code: 'SESSION_DRAIN_FAILED' } {
  return Object.assign(new Error('Native image session cleanup could not be confirmed.'), { code: 'SESSION_DRAIN_FAILED' as const });
}
/** Conservative application envelope below the pinned runtime's observed
 * compression boundary; not a claim about subscription entitlements or every
 * provider's limit. Final serialized pixels must still match exactly. */
export const COPILOT_IMAGE_DIRECTOR_MAX_BYTES = 3_000_000;
function nativePixels(data: Uint8Array): void {
  const bytes = Buffer.from(data);
  if (bytes.length < 24) throw new PiImageDirectorError('INVALID_INPUT');
  const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20);
  try { validatePreparedPng(bytes, width, height); } catch { throw new PiImageDirectorError('INVALID_INPUT'); }
  // The pinned runtime resizes larger inputs. Do not claim delivery of the
  // stored view when a provider would actually see different pixels.
  if (width > 2000 || height > 2000 || bytes.length > COPILOT_IMAGE_DIRECTOR_MAX_BYTES) throw Object.assign(new Error('This image exceeds the native director exact-pixel envelope.'), { code: 'IMAGE_DIRECTOR_IMAGE_SIZE_UNSUPPORTED' });
}

/** Native empty-mode Copilot loop, sharing image authority/tools with Pi. */
export class CopilotImageDirector implements ImageDirectorSession {
  private busy = false;
  private poison: Error | undefined;
  private readonly limits;
  private readonly timeout: number;
  constructor(private readonly options: CopilotImageDirectorOptions) {
    if (options?.experimental !== true) throw new CopilotProviderError('EXPERIMENTAL_REQUIRED');
    if (options.supportsVision !== true) throw new PiImageDirectorError('IMAGE_INPUT_UNAVAILABLE');
    if (![options.accountId, options.modelId].every(value => typeof value === 'string' && !!value.trim() && value.length <= 256 && !/[\u0000-\u001f\u007f]/u.test(value))
      || typeof options.authorization?.useAccessToken !== 'function') throw new PiImageDirectorError('INVALID_INPUT');
    validateImageDirectorHooks(options.hooks); this.limits = imageDirectorLimits(options);
    this.timeout = options.timeoutMs ?? 120_000;
    if (!Number.isSafeInteger(this.timeout) || this.timeout < 1 || this.timeout > 600_000) throw new PiImageDirectorError('INVALID_INPUT');
  }
  async brief(input: ImageBriefInput, signal = new AbortController().signal): Promise<StoredImageBrief> { return await this.run('brief', input, signal) as StoredImageBrief; }
  async review(input: ImageReviewInput, signal = new AbortController().signal): Promise<StoredImageReview> { return await this.run('review', input, signal) as StoredImageReview; }
  private async run(stage: ImageDirectorStage, input: ImageBriefInput | ImageReviewInput, caller: AbortSignal) {
    if (this.poison) throw this.poison;
    if (this.busy) throw new PiImageDirectorError('INVALID_INPUT');
    const operation = createImageDirectorOperation(stage, input, this.options.hooks, this.limits, caller);
    const stop = new AbortController(), deadline = new AbortController();
    const signal = AbortSignal.any([operation.signal, stop.signal, deadline.signal]);
    let client: CopilotClient | undefined, child: ChildProcess | undefined, session: CopilotSession | undefined,
      handler: CopilotHttpHandler | undefined, directory: string | undefined, timer: ReturnType<typeof setTimeout> | undefined;
    let failure: Error | undefined;
    let expected: { id: string; name: string; arguments: unknown } | undefined;
    const fail = (error: Error) => { failure ??= error; stop.abort(error); void session?.abort().catch(() => {}); };
    const abort = () => { void session?.abort().catch(() => {}); };
    signal.addEventListener('abort', abort, { once: true }); this.busy = true;
    try {
      // Validate every frozen image before credentials, runtime or reservation.
      const supplied = operation.input;
      if (stage === 'review') nativePixels((supplied as ImageReviewInput).view.data);
      else {
        for (const reference of (supplied as ImageBriefInput).references) nativePixels(reference.bytes);
        if ((supplied as ImageBriefInput).repair) nativePixels((supplied as ImageBriefInput).repair!.view.data);
      }
      const prepared = operation.initialize(true), fixture = this.options.testOnly?.provider;
      timer = setTimeout(() => deadline.abort(new CopilotProviderError('TIMEOUT')), this.timeout);
      await this.options.authorization.useAccessToken(this.options.accountId, async (token, accountSignal, metadata) => {
        const running = AbortSignal.any([signal, accountSignal]);
        const accountAbort = () => fail(new CopilotProviderError('CANCELLED'));
        accountSignal.addEventListener('abort', accountAbort, { once: true });
        try {
          running.throwIfAborted();
          if (!fixture && (!metadata || metadata.expiresAt !== null && (!Number.isSafeInteger(metadata.expiresAt) || metadata.expiresAt - Date.now() <= COPILOT_TOKEN_MINIMUM_MS))) throw new CopilotProviderError('AUTH_REQUIRED');
          directory = await mkdtemp(join(tmpdir(), 'novelcreater-copilot-image-'));
          const sessionId = randomUUID();
          handler = new CopilotHttpHandler({ sessionId, modelId: this.options.modelId, signal: running, timeoutMs: this.timeout,
            maxRequests: this.limits.turns, maxInputChars: this.limits.input, imageTransport: operation.transport.adapter,
            imageDirectorProjection: operation.transport.nativeWire,
            hooks: { ...operation.hooks, beforeRequest: async preparation => {
              operation.beforeModel(); expected = undefined; return operation.hooks.beforeRequest(preparation);
            } },
            beforeForward: async () => {
              if (!operation.accepting()) throw new CopilotProviderError('PROTOCOL_ERROR');
              await this.options.authorization.useAccessToken(this.options.accountId, async (_token, authSignal) => { authSignal.throwIfAborted(); }, running);
            },
            inspectReply: reply => {
              const calls = reply.calls.map(call => ({ ...call, name: call.name.replace(/^custom:/u, '') }));
              operation.inspectReply(calls, reply.outputChars);
              const call = calls[0];
              if (call) {
                if (!call.id) throw new CopilotProviderError('PROTOCOL_ERROR');
                expected = { ...call, id: call.id };
              }
            }, fail,
            ...(fixture ? { fixtureOrigin: new URL(fixture.baseUrl).origin, fetch: this.options.testOnly?.fetch } : {}),
          });
          const env = { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', USERPROFILE: directory, HOME: directory, TEMP: directory, TMP: directory,
            APPDATA: directory, LOCALAPPDATA: directory, XDG_CONFIG_HOME: directory, XDG_CACHE_HOME: directory,
            COPILOT_CLI_DISABLE_WEBSOCKET_RESPONSES: 'true', DO_NOT_TRACK: '1' };
          client = new CopilotClient({ mode: 'empty', baseDirectory: directory, workingDirectory: directory,
            connection: RuntimeConnection.forStdio({ env, path: this.options.testOnly?.runtimePath ?? copilotBundledRuntimePath() }),
            gitHubToken: fixture ? undefined : token, useLoggedInUser: false, requestHandler: handler, logLevel: 'none' });
          const starting = client.start(); void starting.catch(() => {}); child = retainCopilotProcess(client); discardCopilotStderr(child);
          await copilotRace(starting, running);
          const tools: Tool[] = prepared.tools.map(tool => ({ name: tool.name, description: tool.description,
            parameters: tool.parameters as unknown as Record<string, unknown>, skipPermission: true, defer: 'never', isTerminal: tool.name.startsWith('submit_'),
            handler: async (args, invocation) => {
              try {
                running.throwIfAborted();
                if (!expected || expected.id !== invocation.toolCallId || expected.name !== tool.name || invocation.sessionId !== sessionId
                  || invocation.agentId && invocation.agentId !== sessionId || imageTaskStable(args) !== imageTaskStable(expected.arguments)) throw new CopilotProviderError('PROTOCOL_ERROR');
                expected = undefined;
                const result = await tool.execute(invocation.toolCallId, args, running);
                return { resultType: 'success' as const, textResultForLlm: result.content.filter(block => block.type === 'text').map(block => block.text).join('\n'),
                  ...(result.content.some(block => block.type === 'image') ? { binaryResultsForLlm: result.content.filter(block => block.type === 'image').map(block => ({ type: 'image' as const, mimeType: block.mimeType, data: block.data })) } : {}) };
              } catch (error) { fail(error instanceof Error ? error : new CopilotProviderError('PROVIDER_ERROR')); throw error; }
            } }));
          const tokenProvider = createCopilotTokenProvider(this.options.accountId, sessionId, this.options.authorization, running);
          session = await copilotRace(client.createSession({ sessionId, model: this.options.modelId, tools, availableTools: tools.map(tool => `custom:${tool.name}`),
            ...(!fixture ? metadata.expiresAt === null ? { gitHubToken: token } : { gitHubTokenProvider: tokenProvider } : {}),
            ...(fixture ? { provider: fixture } : {}), infiniteSessions: { enabled: false }, streaming: false,
            // Native history contains at most 16 references plus the failed image.
            // The final transport projects all earlier acknowledged views away;
            // exactly one frozen image is ever forwarded to the actual model.
            modelCapabilities: { supports: { vision: true }, limits: { vision: { supported_media_types: ['image/png'], max_prompt_images: 17, max_prompt_image_size: COPILOT_IMAGE_DIRECTOR_MAX_BYTES } } },
            capi: { enableWebSocketResponses: false }, largeOutput: { enabled: false },
            onPermissionRequest: () => ({ kind: 'denied-no-approval-rule-and-could-not-request-from-user' }),
            onUserInputRequest: () => { fail(new CopilotProviderError('PROTOCOL_ERROR')); return { answer: 'No interactive capability.', wasFreeform: true }; },
            onExitPlanModeRequest: () => ({ approved: false }), onAutoModeSwitchRequest: () => 'no',
            hooks: { ...(prepared.initialImage ? { onUserPromptTransformed: request => {
              const reminder = '\n\n<system_reminder>\nThe user mentioned images and they have been attached to this message in the order they were mentioned.\n</system_reminder>';
              const transformed = request.transformedPrompt.replace(/^<current_datetime>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})<\/current_datetime>\n\n/u, '');
              if (running.aborted || request.prompt !== prepared.prompt || transformed !== prepared.prompt + reminder) { fail(new CopilotProviderError('PROTOCOL_ERROR')); return; }
              return { modifiedTransformedPrompt: prepared.prompt };
            } } : {}), onPreToolUse: request => {
              const name = request.toolName.replace(/^custom:/u, '');
              if (!tools.some(tool => tool.name === name) || !operation.accepting() || running.aborted) { fail(new CopilotProviderError('PROTOCOL_ERROR')); return { permissionDecision: 'deny' }; }
              return { permissionDecision: 'allow' };
            } }, systemMessage: { mode: 'replace', content: prepared.instructions },
          }), running);
          session.on(event => { if (operation.accepting() && ['session.error', 'subagent.started', 'skill.invoked'].includes(event.type)) fail(new CopilotProviderError('PROVIDER_ERROR')); });
          await copilotRace(prepared.initialImage ? session.sendAndWait({ prompt: prepared.prompt,
            attachments: [{ type: 'blob', data: prepared.initialImage.data, mimeType: prepared.initialImage.mimeType, displayName: 'Frozen image task preview' }],
          }, this.timeout) : session.sendAndWait(prepared.prompt, this.timeout), running);
          running.throwIfAborted();
        } finally { accountSignal.removeEventListener('abort', accountAbort); }
      }, signal, { minimumValidityMs: fixture ? 1000 : COPILOT_TOKEN_MINIMUM_MS });
      if (failure) throw failure;
      return operation.finish();
    } catch (error) {
      const actual = operation.error ?? failure ?? (deadline.signal.aborted ? new CopilotProviderError('TIMEOUT') : caller.aborted ? new PiImageDirectorError('ABORTED') : error instanceof Error ? error : new CopilotProviderError(copilotErrorCode(error)));
      if ('code' in actual && actual.code === 'PERSISTENCE_ERROR') this.poison = actual;
      throw actual;
    } finally {
      clearTimeout(timer); operation.deactivate(); stop.abort(); signal.removeEventListener('abort', abort); void session?.abort().catch(() => {});
      try {
        if (client) { child ??= retainCopilotProcess(client); await (this.options.testOnly?.stopRuntime ?? stopCopilotRuntime)(client, child); }
        await handler?.drain();
        await operation.close();
        if (directory) {
          const rel = relative(tmpdir(), directory);
          if (!rel || rel.startsWith('..') || isAbsolute(rel) || !rel.startsWith('novelcreater-copilot-image-')) throw drainFailure();
          await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
        }
      } catch (error) {
        this.poison = error instanceof Error && 'code' in error && error.code === 'PERSISTENCE_ERROR' ? error : drainFailure();
        throw this.poison;
      } finally { this.busy = false; }
    }
  }
}
