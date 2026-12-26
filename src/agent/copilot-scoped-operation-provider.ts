import { CopilotClient, RuntimeConnection, type CopilotSession, type ProviderConfig, type Tool } from '@github/copilot-sdk';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import type { CopilotAuthorization } from '../auth/copilot-types.js';
import type { BookReviewRawOutput } from '../book-closure/transport-types.js';
import { bookReviewRawMatches } from './book-review-wire.js';
import { CopilotHttpHandler, CopilotProviderError, copilotRace } from './copilot-request-handler.js';
import { CopilotCleanupError, copilotBundledRuntimePath, discardCopilotStderr, retainCopilotProcess, stopCopilotRuntime } from './copilot-runtime-compat.js';
import { COPILOT_TOKEN_MINIMUM_MS, createCopilotTokenProvider } from './copilot-token-provider.js';

import type { CopilotHttpOptions } from './copilot-request-handler.js';
import type { ScopedOperation, ScopedOperationHooks, ScopedOperationResult, ScopedOperationTransport, ScopedOperationImageInput } from './scoped-operation-provider.js';

export interface CopilotScopedOperationOptions<Input, Submission, Packet extends { text: string }> {
  accountId: string; modelId: string; authorization: CopilotAuthorization; hooks: ScopedOperationHooks<Packet>; experimental: true;
  timeoutMs?: number; maxModelRequests?: number;
  testOnly?: { runtimePath?: string; provider?: ProviderConfig; fetch?: typeof globalThis.fetch; stopRuntime?: typeof stopCopilotRuntime };
  operation: ScopedOperation<Input, Submission, Packet>;
  initialImage?: ScopedOperationImageInput;
  transport(value: ScopedOperationTransport<Packet>): Pick<CopilotHttpOptions, 'bookReview' | 'bookRepairWork' | 'materialUpdate' | 'materialApplicationPlan' | 'structurePlan'>;
}

/** A fresh native empty-mode runtime per host-assigned operation; no other tools are shared. */
export class CopilotScopedOperationProvider<Input, Submission, Packet extends { text: string }> {
  private busy = false;
  private readonly pending = new Set<Promise<ScopedOperationResult<Submission>>>();
  private poison: Error | undefined;
  constructor(private readonly options: CopilotScopedOperationOptions<Input, Submission, Packet>) {
    if (options.experimental !== true) throw new CopilotProviderError('EXPERIMENTAL_REQUIRED');
  }
  assess(input: Input, signal: AbortSignal): Promise<ScopedOperationResult<Submission>> {
    const promise = this.run(input, signal); this.pending.add(promise);
    void promise.then(() => this.pending.delete(promise), () => this.pending.delete(promise)); return promise;
  }
  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
    if (this.poison) throw this.poison;
  }
  private async run(supplied: Input, caller: AbortSignal): Promise<ScopedOperationResult<Submission>> {
    if (this.poison) throw this.poison;
    if (this.busy) throw new CopilotProviderError('PROTOCOL_ERROR');
    const input = structuredClone(supplied), operation = this.options.operation, packet = operation.packet(input);
    const initialImage = this.options.initialImage;
    const timeout = this.options.timeoutMs ?? 120_000, maxRequests = this.options.maxModelRequests ?? 3;
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 3_600_000 || !Number.isSafeInteger(maxRequests) || maxRequests < 1 || maxRequests > 8) throw new CopilotProviderError('INVALID_REQUEST');
    caller.throwIfAborted(); this.busy = true;
    const stop = new AbortController(), deadline = new AbortController(), signal = AbortSignal.any([caller, stop.signal, deadline.signal]);
    const timer = setTimeout(() => deadline.abort(new CopilotProviderError('TIMEOUT')), timeout);
    let client: CopilotClient | undefined, child: ChildProcess | undefined, session: CopilotSession | undefined, handler: CopilotHttpHandler | undefined, directory: string | undefined;
    let result: ScopedOperationResult<Submission> | undefined, currentRequest: string | undefined, failure: CopilotProviderError | undefined;
    const received = new Map<string, BookReviewRawOutput>(), delivered = new Set<string>(), succeeded = new Set<string>();
    const hooks = this.options.hooks, fixture = this.options.testOnly?.provider;
    const durable = async (operation: () => Promise<void>) => {
      try { await operation(); } catch (error) { this.poison ??= new CopilotProviderError('PROVIDER_ERROR'); throw error; }
    };
    const fail = (error: CopilotProviderError) => { failure ??= error; stop.abort(error); void session?.abort().catch(() => {}); };
    const abort = () => { void session?.abort().catch(() => {}); }; signal.addEventListener('abort', abort, { once: true });
    try {
      await this.options.authorization.useAccessToken(this.options.accountId, async (token, accountSignal, metadata) => {
        const running = AbortSignal.any([signal, accountSignal]);
        if (!fixture && (!metadata || metadata.expiresAt !== null && (!Number.isSafeInteger(metadata.expiresAt) || metadata.expiresAt - Date.now() <= COPILOT_TOKEN_MINIMUM_MS))) throw new CopilotProviderError('AUTH_REQUIRED');
        running.throwIfAborted(); directory = await mkdtemp(join(tmpdir(), 'novelcreater-copilot-book-'));
        const sessionId = randomUUID();
        handler = new CopilotHttpHandler({ sessionId, modelId: this.options.modelId, signal: running, timeoutMs: timeout,
          maxRequests, maxInputChars: 240_000, ...(initialImage ? { imageTransport: initialImage.transport } : {}),
          hooks: {
            beforeRequest: async preparation => { running.throwIfAborted(); if (result) throw new CopilotProviderError('PROTOCOL_ERROR'); currentRequest = await hooks.beforeRequest(preparation); return currentRequest; },
            afterRequest: async (id, outcome) => { await durable(() => hooks.afterRequest(id, outcome)); if (outcome.status === 'succeeded') succeeded.add(id); },
            closeRequestAccounting: id => durable(() => hooks.closeRequestAccounting?.(id) ?? Promise.resolve()),
            closeRequestOutput: id => durable(() => hooks.closeRequestOutput?.(id) ?? Promise.resolve()),
          },
          ...this.options.transport({ packet,
            recordDelivery: async (id, wire) => { operation.validateWire(wire, packet); await durable(() => hooks.recordDelivery(id, packet, wire)); delivered.add(id); },
            receiveRaw: async (id, raw) => { await durable(() => hooks.receiveRaw(id, raw)); received.set(id, structuredClone(raw)); },
          }),
          beforeForward: async () => { if (result) throw new CopilotProviderError('PROTOCOL_ERROR'); await this.options.authorization.useAccessToken(this.options.accountId, async (_token, authSignal) => { authSignal.throwIfAborted(); }, running); },
          inspectReply: reply => {
            const raw = currentRequest && received.get(currentRequest);
            if (!raw || !bookReviewRawMatches(raw, reply.calls) || reply.calls.length !== 1 || reply.calls[0]!.name !== operation.toolName) throw new CopilotProviderError('PROTOCOL_ERROR');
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
        const tools: Tool[] = [{ name: operation.toolName, parameters: operation.schema as unknown as Record<string, unknown>,
          description: operation.toolMessages?.description ?? 'Submit this assigned review operation for host validation. A tool response cannot grant book completion.',
          skipPermission: true, defer: 'never', isTerminal: true, handler: args => {
            running.throwIfAborted();
            if (result || !currentRequest || !delivered.has(currentRequest) || !succeeded.has(currentRequest) || !received.has(currentRequest)) throw new CopilotProviderError('PROTOCOL_ERROR');
            try { result = { requestId: currentRequest, submission: operation.validateSubmission(args, input) }; }
            catch { return { resultType: 'failure', textResultForLlm: operation.toolMessages?.invalidSubmission ?? 'Invalid review submission. Match the assigned stage, source scope and exact evidence requirements; do not omit input members.' }; }
            return operation.toolMessages?.acceptedSubmission ?? 'Review proposal received for host admission. This tool does not mark the book complete.';
          } }];
        const tokenProvider = createCopilotTokenProvider(this.options.accountId, sessionId, this.options.authorization, running);
        session = await copilotRace(client.createSession({ sessionId, model: this.options.modelId, tools, availableTools: [`custom:${operation.toolName}`],
          ...(!fixture ? metadata.expiresAt === null ? { gitHubToken: token } : { gitHubTokenProvider: tokenProvider } : {}),
          ...(fixture ? { provider: fixture } : {}), infiniteSessions: { enabled: false }, streaming: false,
          ...(initialImage ? { modelCapabilities: { supports: { vision: true }, limits: { vision: {
            supported_media_types: ['image/png'], max_prompt_images: 1, max_prompt_image_size: 1_048_576,
          } } } } : {}),
          capi: { enableWebSocketResponses: false }, largeOutput: { enabled: false },
          onPermissionRequest: () => ({ kind: 'denied-no-approval-rule-and-could-not-request-from-user' }),
          onUserInputRequest: () => { fail(new CopilotProviderError('PROTOCOL_ERROR')); return { answer: 'No interactive capability.', wasFreeform: true }; },
          onExitPlanModeRequest: () => ({ approved: false }), onAutoModeSwitchRequest: () => 'no',
          hooks: { ...(initialImage ? { onUserPromptTransformed: (request: { prompt: string; transformedPrompt: string }) => {
            // The pinned native runtime appends this reminder to image prompts.
            // Use its public pre-send hook rather than weakening final wire proof.
            const reminder = '\n\n<system_reminder>\nThe user mentioned images and they have been attached to this message in the order they were mentioned.\n</system_reminder>';
            const transformed = typeof request.transformedPrompt === 'string' ? request.transformedPrompt.replace(
              /^<current_datetime>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})<\/current_datetime>\n\n/u, '',
            ) : undefined;
            if (running.aborted || request.prompt !== packet.text || transformed !== packet.text + reminder) {
              // The SDK swallows hook exceptions; abort explicitly on drift.
              fail(new CopilotProviderError('PROTOCOL_ERROR')); return;
            }
            return { modifiedTransformedPrompt: packet.text };
          } } : {}), onPreToolUse: request => {
            if (![operation.toolName, `custom:${operation.toolName}`].includes(request.toolName) || result || running.aborted) {
              fail(new CopilotProviderError('PROTOCOL_ERROR')); return { permissionDecision: 'deny' };
            } return { permissionDecision: 'allow' };
          } }, systemMessage: { mode: 'replace', content: operation.instructions },
        }), running);
        session.on(event => { if (event.type === 'session.error' || event.type === 'subagent.started' || event.type === 'skill.invoked') fail(new CopilotProviderError('PROVIDER_ERROR')); });
        const sending = initialImage ? session.sendAndWait({ prompt: packet.text,
          attachments: [{ type: 'blob', data: initialImage.content.data, mimeType: initialImage.content.mimeType, displayName: 'Frozen book source image' }],
        }, timeout) : session.sendAndWait(packet.text, timeout);
        await copilotRace(sending, running); running.throwIfAborted();
      }, signal, { minimumValidityMs: fixture ? 1000 : COPILOT_TOKEN_MINIMUM_MS });
      if (failure) throw failure;
      if (!result) throw new CopilotProviderError('NO_SUBMISSION');
      return structuredClone(result);
    } finally {
      clearTimeout(timer); signal.removeEventListener('abort', abort); stop.abort(); void session?.abort().catch(() => {});
      let stopped = client === undefined;
      try { if (client) { child ??= retainCopilotProcess(client); await (this.options.testOnly?.stopRuntime ?? stopCopilotRuntime)(client, child); stopped = true; } }
      catch { this.poison = new CopilotCleanupError(); throw this.poison; }
      finally {
        try {
          await handler?.drain();
          if (directory && stopped) {
            const rel = relative(tmpdir(), directory);
            if (!rel || rel.startsWith('..') || isAbsolute(rel) || !rel.startsWith('novelcreater-copilot-book-')) throw new CopilotProviderError('PROVIDER_ERROR');
            await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
          }
        } catch { this.poison = new CopilotCleanupError(); throw this.poison; }
        finally { this.busy = false; }
      }
    }
  }
}
