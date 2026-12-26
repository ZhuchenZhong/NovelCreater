import assert from 'node:assert/strict';
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai';

// This is a deterministic message source, not an LLM or a literary-quality test.
// The installed Pi Agent still owns the real tool loop, schema checks and dispatch.
export const fixtureModel = {
  id: 'novel-offline-fixture', name: 'Novel offline fixture (no inference)',
  api: 'fixture', provider: 'offline-fixture', baseUrl: 'https://invalid.invalid',
  reasoning: false, input: ['text'], contextWindow: 32768, maxTokens: 4096,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

export function assistant(content = [], stopReason = 'stop', errorMessage) {
  return {
    role: 'assistant', content, api: fixtureModel.api,
    provider: fixtureModel.provider, model: fixtureModel.id,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason, timestamp: 1,
    ...(errorMessage === undefined ? {} : { errorMessage }),
  };
}

export const call = (id, name, args) => ({ type: 'toolCall', id, name, arguments: args });
export const calls = (...toolCalls) => assistant(toolCalls, 'toolUse');
export const done = (text = '确定性夹具完成，不代表实际模型推理。') => assistant([{ type: 'text', text }]);
export const results = context => context.messages.filter(message => message.role === 'toolResult');

export function deferred() {
  let resolve;
  const promise = new Promise(fulfill => { resolve = fulfill; });
  return { promise, resolve };
}

export function scriptedStream(steps) {
  const requests = [];
  const failures = [];
  const streamFn = (_model, context, options) => {
    const index = requests.length;
    requests.push(structuredClone(context));
    const stream = createAssistantMessageEventStream();
    queueMicrotask(async () => {
      try {
        assert.ok(index < steps.length, `Unexpected extra fixture stream request ${index + 1}`);
        const step = steps[index];
        const message = typeof step === 'function' ? await step(context, options) : step;
        stream.push({ type: 'start', partial: message });
        if (message.content[0]?.type === 'text') {
          stream.push({ type: 'text_delta', contentIndex: 0, delta: message.content[0].text, partial: message });
        }
        if (message.stopReason === 'error' || message.stopReason === 'aborted') {
          stream.push({ type: 'error', reason: message.stopReason, error: message });
        } else {
          stream.push({ type: 'done', reason: message.stopReason, message });
        }
        stream.end();
      } catch (error) {
        failures.push(error);
        const message = assistant([], 'error', error.message);
        stream.push({ type: 'error', reason: 'error', error: message });
        stream.end();
      }
    });
    return stream;
  };
  return {
    streamFn, requests,
    verify() {
      if (failures.length) throw failures[0];
      assert.equal(requests.length, steps.length, 'All scripted stream requests must be consumed');
    },
  };
}
