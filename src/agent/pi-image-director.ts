import { Agent, type StreamFn } from '@earendil-works/pi-agent-core';
import { createAssistantMessageEventStream, type Api, type AssistantMessage, type Model } from '@earendil-works/pi-ai';
import { createImageDirectorOperation, imageDirectorLimits, validateImageDirectorHooks } from './image-director-operation.js';
import { PiImageDirectorError, type PiImageDirectorErrorCode, type PiImageDirectorOptions, type ImageDirectorConnection, type ImageDirectorStage, type ImageBriefInput, type ImageReviewInput, type ImageDirectorSession } from './image-director-session.js';
import type { StoredImageBrief, StoredImageReview } from '../images/types.js';
export * from './image-director-session.js';

function protocolError(model: Model<Api>, code: PiImageDirectorErrorCode) {
  const stream = createAssistantMessageEventStream();
  const message: AssistantMessage = { role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: code === 'ABORTED' ? 'aborted' : 'error', errorMessage: code, timestamp: Date.now() };
  stream.push({ type: 'error', reason: message.stopReason as 'error' | 'aborted', error: message }); stream.end(); return stream;
}

/** Pi drives its own loop; authority, tools and delivery are shared with native sessions. */
export class PiImageDirector implements ImageDirectorSession {
  private busy = false;
  private readonly limits;
  constructor(private readonly options: PiImageDirectorOptions) {
    if (!options || typeof options.connect !== 'function') throw new PiImageDirectorError('INVALID_INPUT');
    validateImageDirectorHooks(options.hooks); this.limits = imageDirectorLimits(options);
  }
  async brief(input: ImageBriefInput, signal = new AbortController().signal): Promise<StoredImageBrief> { return await this.run('brief', input, signal) as StoredImageBrief; }
  async review(input: ImageReviewInput, signal = new AbortController().signal): Promise<StoredImageReview> { return await this.run('review', input, signal) as StoredImageReview; }
  private async run(stage: ImageDirectorStage, input: ImageBriefInput | ImageReviewInput, signal: AbortSignal) {
    if (this.busy) throw new PiImageDirectorError('INVALID_INPUT');
    const operation = createImageDirectorOperation(stage, input, this.options.hooks, this.limits, signal);
    this.busy = true;
    let connection: ImageDirectorConnection | undefined, agent: Agent | undefined, unsubscribe = () => {};
    const abort = () => agent?.abort(); operation.signal.addEventListener('abort', abort, { once: true });
    try {
      connection = await this.options.connect({ stage, imageTransport: operation.transport.adapter, hooks: operation.hooks });
      if (!connection || typeof connection.streamFn !== 'function' || typeof connection.drain !== 'function' || !connection.model) throw new PiImageDirectorError('INVALID_INPUT');
      const { tools, prompt, initialImage, instructions } = operation.initialize(connection.model.input.includes('image'));
      let currentOutput = 0;
      const wrapped: StreamFn = async (model, transcript, requestOptions) => {
        if (!operation.accepting() || requestOptions?.signal?.aborted) return protocolError(model, operation.error?.code ?? 'ABORTED');
        try {
          operation.beforeModel();
          const projected = operation.transport.project(transcript);
          if (operation.transport.textUnits(projected) > this.limits.input) { operation.fail('INPUT_LIMIT'); return protocolError(model, 'INPUT_LIMIT'); }
          currentOutput = 0;
          return await connection!.streamFn(model, projected, { ...requestOptions, signal: operation.signal });
        } catch { operation.fail('PROVIDER_ERROR'); return protocolError(model, operation.error!.code); }
      };
      agent = new Agent({ initialState: { model: structuredClone(connection.model), thinkingLevel: 'off', tools, systemPrompt: instructions },
        streamFn: wrapped, getApiKey: () => undefined, toolExecution: 'sequential',
        beforeToolCall: async (_context, toolSignal) => operation.accepting() && !toolSignal?.aborted ? undefined : { block: true, terminate: true, reason: 'Image operation closed.' },
        finishTurn: () => {
          if (!operation.accepting()) return { action: 'end' };
          if (operation.turns >= this.limits.turns) { operation.fail('MODEL_TURN_LIMIT'); return { action: 'end' }; }
          return undefined;
        },
      });
      unsubscribe = agent.subscribe(event => {
        if (!operation.accepting() || !['message_start','message_update','message_end'].includes(event.type) || !('message' in event) || event.message.role !== 'assistant') return;
        const message = event.message;
        try {
          currentOutput = Math.max(currentOutput, message.content.reduce((n, block) => n + [...(block.type === 'text' ? block.text : block.type === 'thinking' ? block.thinking : JSON.stringify(block.arguments))].length, 0));
          operation.inspectOutput(currentOutput);
          if (event.type !== 'message_end') return;
          if (!['stop','toolUse'].includes(message.stopReason)) { operation.fail(message.stopReason === 'aborted' ? 'ABORTED' : 'PROVIDER_ERROR'); return; }
          operation.inspectReply(message.content.filter(block => block.type === 'toolCall'), currentOutput);
        } catch { operation.fail('INVALID_INPUT'); }
      });
      await agent.prompt(prompt, initialImage ? [initialImage] : undefined).catch(() => { throw operation.error ?? new PiImageDirectorError('PROVIDER_ERROR'); });
      return operation.finish();
    } finally {
      operation.deactivate(); agent?.abort(); unsubscribe(); operation.signal.removeEventListener('abort', abort);
      try { await connection?.drain(); await operation.close(); }
      finally { this.busy = false; }
    }
  }
}
