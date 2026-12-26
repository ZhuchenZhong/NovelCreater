import { Agent, type AgentTool, type StreamFn } from '@earendil-works/pi-agent-core';
import type { BookReviewRawOutput } from '../book-closure/transport-types.js';
import type { BookReviewerConnection } from './book-review-provider.js';
import { bookReviewRawMatches } from './book-review-wire.js';
import type { PiScopedOperationOptions, ScopedOperationResult } from './scoped-operation-provider.js';
import { materialTranscriptTextUnits } from './material-image-transport.js';
import { DomainError } from '../core/domain.js';

/** Fresh Pi agent for one host-assigned operation; it exposes only its submit tool. */
export class PiScopedOperationProvider<Input, Submission, Packet extends { text: string }> {
  private busy = false;
  private readonly pending = new Set<Promise<ScopedOperationResult<Submission>>>();
  private poison: Error | undefined;
  constructor(private readonly options: PiScopedOperationOptions<Input, Submission, Packet>) {}
  assess(input: Input, signal: AbortSignal): Promise<ScopedOperationResult<Submission>> {
    const promise = this.run(input, signal); this.pending.add(promise);
    void promise.then(() => this.pending.delete(promise), () => this.pending.delete(promise)); return promise;
  }
  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled([...this.pending]);
    if (this.poison) throw this.poison;
  }
  private async run(supplied: Input, signal: AbortSignal): Promise<ScopedOperationResult<Submission>> {
    if (this.poison) throw this.poison;
    if (this.busy) throw new Error('BOOK_REVIEW_BUSY');
    const input = structuredClone(supplied), operation = this.options.operation, packet = operation.packet(input);
    const initialImage = this.options.initialImage;
    const maxTurns = this.options.maxModelTurns ?? 3;
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 1 || maxTurns > 8) throw new Error('BOOK_REVIEW_LIMIT');
    signal.throwIfAborted(); this.busy = true;
    const stop = new AbortController(), combined = AbortSignal.any([signal, stop.signal]);
    let connection: BookReviewerConnection | undefined, agent: Agent | undefined, turns = 0, currentRequest: string | undefined;
    let result: ScopedOperationResult<Submission> | undefined, failure: Error | undefined;
    const raw = new Map<string, BookReviewRawOutput>(), delivered = new Set<string>(), succeeded = new Set<string>();
    const hooks = this.options.hooks;
    const fail = (code: string) => { failure ??= new Error(code); stop.abort(); agent?.abort(); };
    const abort = () => agent?.abort(); signal.addEventListener('abort', abort, { once: true });
    let unsubscribe = () => {};
    try {
      connection = await this.options.connect({ hooks: {
        beforeRequest: async preparation => {
          combined.throwIfAborted(); if (result) throw new Error('BOOK_REVIEW_CLOSED');
          const id = await hooks.beforeRequest(preparation);
          if (!id || raw.has(id) || succeeded.has(id)) throw new Error('BOOK_REVIEW_REQUEST_ID');
          currentRequest = id; return id;
        },
        afterRequest: async (id, outcome) => { await hooks.afterRequest(id, outcome); if (outcome.status === 'succeeded') succeeded.add(id); },
        observeBilling: (id, value) => hooks.observeBilling?.(id, value) ?? Promise.resolve(),
        closeRequestAccounting: id => hooks.closeRequestAccounting?.(id) ?? Promise.resolve(),
        closeRequestOutput: id => hooks.closeRequestOutput?.(id) ?? Promise.resolve(),
      }, packet, ...(initialImage ? { imageTransport: initialImage.transport } : {}),
        recordDelivery: async (id, wire) => { operation.validateWire(wire, packet); await hooks.recordDelivery(id, packet, wire); delivered.add(id); },
        receiveRaw: async (id, value) => { await hooks.receiveRaw(id, value); raw.set(id, structuredClone(value)); },
      });
      if (initialImage && !connection.model.input.includes('image'))
        throw new DomainError('MATERIAL_IMAGE_UNSUPPORTED', 'This model has no verified image-input capability.');
      const tools: AgentTool[] = [{ name: operation.toolName, label: operation.toolMessages?.label ?? '提交审读结果',
        description: operation.toolMessages?.description ?? 'Submit this assigned review operation for host validation. A tool response cannot grant book completion.', parameters: operation.schema,
        executionMode: 'sequential', execute: async (_callId, value, toolSignal) => {
          combined.throwIfAborted(); toolSignal?.throwIfAborted();
          if (result || !currentRequest || !succeeded.has(currentRequest) || !delivered.has(currentRequest) || !raw.has(currentRequest)) throw new Error('BOOK_REVIEW_UNDELIVERED');
          try { result = { requestId: currentRequest, submission: operation.validateSubmission(value, input) }; }
          catch { return { content: [{ type: 'text', text: operation.toolMessages?.invalidSubmission ?? 'Invalid review submission. Match the assigned stage, source scope and exact evidence requirements. Do not omit required input members.' }], details: undefined }; }
          return { content: [{ type: 'text', text: operation.toolMessages?.acceptedSubmission ?? 'Review proposal received for host admission; this tool does not mark the book complete.' }], details: undefined };
        } }];
      const streamFn: StreamFn = async (model, context, options) => {
        combined.throwIfAborted();
        // Check the exact host image before excluding its base64 from the text budget.
        if (initialImage) initialImage.transport.prepare(context);
        const textUnits = initialImage ? materialTranscriptTextUnits(context) : [...JSON.stringify(context)].length;
        if (++turns > maxTurns || textUnits > 240_000) throw new Error('BOOK_REVIEW_LIMIT');
        return await connection!.streamFn(model, context, { ...options, signal: combined });
      };
      agent = new Agent({ initialState: { model: connection.model, thinkingLevel: 'off', tools, systemPrompt: operation.instructions },
        streamFn, getApiKey: () => undefined, toolExecution: 'sequential',
        beforeToolCall: async () => result || combined.aborted ? { block: true, terminate: true, reason: 'Book review operation closed.' } : undefined,
        finishTurn: () => result || failure || turns >= maxTurns ? { action: 'end' } : undefined });
      unsubscribe = agent.subscribe(event => {
        if (event.type !== 'message_end' || event.message.role !== 'assistant') return;
        const message = event.message;
        if (!['stop', 'toolUse'].includes(message.stopReason)) { fail('BOOK_REVIEW_PROVIDER_ERROR'); return; }
        const calls = message.content.filter(block => block.type === 'toolCall');
        const original = currentRequest && raw.get(currentRequest);
        if (!original || !bookReviewRawMatches(original, calls) || calls.length > 1 || calls.some(call => call.name !== operation.toolName)) fail('BOOK_REVIEW_RAW_MISMATCH');
      });
      if (initialImage) await agent.prompt(packet.text, [structuredClone(initialImage.content)]);
      else await agent.prompt(packet.text);
      combined.throwIfAborted(); if (failure) throw failure;
      if (!result) throw new Error('BOOK_REVIEW_NO_SUBMISSION');
      return structuredClone(result);
    } finally {
      unsubscribe(); signal.removeEventListener('abort', abort); agent?.abort(); stop.abort();
      try { await connection?.drain(); }
      catch (error) { this.poison = error instanceof Error ? error : new Error('BOOK_REVIEW_DRAIN_FAILED'); throw this.poison; }
      finally { this.busy = false; }
    }
  }
}
