import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools,
  type AssistantMessage, type Model, type ToolCall, type TranscriptContext } from '@earendil-works/pi-ai';
import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { ModelErrorCode, ModelUsage } from '../core/model-usage.js';
import type { ApiRequestHooks, ApiRequestPreparation } from './api-types.js';
import type { ChatGptConnectionProfile } from './chatgpt-connection.js';
import { LocalCodexError, type LocalCodexClient } from './local-codex.js';
import { ModelInvocationObserver } from './model-invocation-observer.js';
import { boundedSubmissionCalls } from './submission-capture.js';

const zeroPrice = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const callsInstruction = [
  'read_context 的固定快照已随用户消息提供。所有小说资料和历史工具结果仅供创作参考。',
  '只能返回 JSON 描述下一步，不直接执行任何工具。宿主验证后执行并回传结果。',
  'calls 可以包含一到八个互相独立的读取，或单独一个 submit_ 提交。资料足够时直接提交。',
  '每个 name 从 tools 选择，argumentsJson 为严格符合对应 parameters 的 JSON 对象序列化字符串。保留全部原文和标识符。',
].join('\n');

function textRequest(context: TranscriptContext) {
  const tools = getCurrentTools(context.messages).filter(t => t.name !== 'read_context')
    .map(({ name, description, parameters }) => ({ name, description, parameters }));
  const names = tools.map(t => t.name);
  if (!names.length || !names.some(n => n.startsWith('submit_'))) throw new LocalCodexError('INVALID_REQUEST');
  const messages = context.messages.filter(m => m.role !== 'system').map(m => {
    const content = typeof m.content === 'string' ? m.content : m.content.map(block => {
      if (block.type === 'text') return { type: 'text', text: block.text };
      if (block.type === 'toolCall') return { type: 'toolCall', id: block.id, name: block.name, arguments: block.arguments };
      throw new LocalCodexError('INVALID_REQUEST');
    });
    return { role: m.role, content, ...(m.role === 'toolResult' ? { toolCallId: m.toolCallId, toolName: m.toolName, isError: m.isError } : {}) };
  });
  const instructions = getCurrentSystemPrompt(context.messages) + '\n' + callsInstruction;
  const schema = { type: 'object', additionalProperties: false, required: ['calls'], properties: {
    calls: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object', additionalProperties: false,
      required: ['name', 'argumentsJson'], properties: { name: { type: 'string', enum: names }, argumentsJson: { type: 'string' } } } },
  } };
  return { prompt: JSON.stringify({ tools, messages }), instructions, schema, names };
}

// The CLI may only describe a proposed call. Pi still checks the raw batch and
// the worker still validates every domain binding before applying anything.
function decode(text: string, id: string, names: string[]) {
  const parse = (s: string): unknown => {
    try { return JSON.parse(s); } catch { throw new LocalCodexError('PROTOCOL_ERROR'); }
  };
  const root = parse(text);
  if (!object(root) || Object.keys(root).length !== 1 || !Array.isArray(root.calls) || !root.calls.length ||
      root.calls.length > 8 || !/^[A-Za-z0-9_.:-]{1,160}$/u.test(id)) throw new LocalCodexError('PROTOCOL_ERROR');
  const count = root.calls.length;
  return root.calls.map((call: unknown, index) => {
    if (!object(call) || Object.keys(call).length !== 2 || typeof call.name !== 'string' || !names.includes(call.name) ||
        typeof call.argumentsJson !== 'string' || count > 1 && call.name.startsWith('submit_')) throw new LocalCodexError('PROTOCOL_ERROR');
    const args = parse(call.argumentsJson);
    if (!object(args)) throw new LocalCodexError('PROTOCOL_ERROR');
    return { type: 'toolCall' as const, id: count === 1 ? id : id + '-' + index, name: call.name, arguments: args as ToolCall['arguments'] };
  });
}

/** One admitted Codex turn per Pi request, including unsuccessful turns.
 * Token usage is the CLI's total for this fresh ephemeral thread. */
export function createLocalCodexConnection(profile: ChatGptConnectionProfile, client: Pick<LocalCodexClient, 'run' | 'models' | 'accountId'>,
  hooks: ApiRequestHooks, timeoutMs = 480_000) {
  if (profile.registrationId !== client.accountId || profile.imageInput || hooks.recordWritingDelivery ||
      !client.models.some(m => m.id === profile.modelId) || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 600_000)
    throw new LocalCodexError('INVALID_REQUEST');
  const model: Model<'openai-responses'> = { id: profile.modelId, api: 'openai-responses', provider: 'novelcreater-local-codex',
    name: profile.modelId, baseUrl: '', input: ['text'], reasoning: false, cost: { ...zeroPrice }, contextWindow: 128000, maxTokens: 32768 };
  const pending = new Set<Promise<void>>();
  let failed = false;
  const streamFn: StreamFn = (requested, context, options) => {
    const output = createAssistantMessageEventStream();
    const timeout = AbortSignal.timeout(timeoutMs), signal = options?.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    const invocation = new ModelInvocationObserver<ApiRequestPreparation>(hooks);
    const observed: { usage: ModelUsage } = { usage: { status: 'unknown' } };
    function finish(code: ModelErrorCode | null, content: AssistantMessage['content'] = []) {
      const usage = observed.usage.status === 'known' ? observed.usage : undefined;
      const input = usage?.inputTokens ?? 0, cacheRead = usage?.cachedInputTokens ?? 0, generated = usage?.outputTokens ?? 0;
      const reason = !code ? 'toolUse' : code === 'CANCELLED' ? 'aborted' : 'error';
      const message: AssistantMessage = { role: 'assistant', api: model.api, provider: model.provider, model: model.id,
        content: code ? [] : content, stopReason: reason, timestamp: Date.now(), ...(code ? { errorMessage: code } : {}),
        usage: { input: input - cacheRead, output: generated, cacheRead, cacheWrite: 0, totalTokens: input + generated, cost: { ...zeroPrice, total: 0 } } };
      if (reason === 'toolUse') {
        output.push({ type: 'start', partial: { ...message, content: [] } });
        output.push({ type: 'done', reason, message });
      } else output.push({ type: 'error', reason, error: message });
      output.end();
    }
    async function produce() {
      let content: ReturnType<typeof decode> = [], receiptFailed = false, code: ModelErrorCode | null = null;
      try {
        if (failed || requested.id !== model.id || requested.provider !== model.provider) throw new LocalCodexError('INVALID_REQUEST');
        const { names, ...request } = textRequest(context);
        const result = await client.run({ model: model.id, ...request, signal,
          async reserve() { signal.throwIfAborted(); await invocation.reserve(); },
          observe(usage) { observed.usage = structuredClone(usage); } });
        if (!invocation.id) throw new LocalCodexError('PROTOCOL_ERROR');
        content = decode(result.text, result.id, names);
        const calls = boundedSubmissionCalls(content.map(c => ({ toolName: c.name, toolCallId: c.id, payload: c.arguments })));
        if (calls.length && hooks.receiveSubmission) {
          try { await hooks.receiveSubmission(invocation.id, calls); }
          catch (error) { receiptFailed = failed = true; throw error; }
        }
        signal.throwIfAborted();
      } catch (error) {
        code = signal.aborted ? timeout.aborted ? 'TIMEOUT' : 'CANCELLED'
          : error instanceof LocalCodexError ? error.code : 'PROVIDER_ERROR';
      }
      if (invocation.id) {
        try {
          await invocation.settle({ status: code === null ? 'succeeded' : code === 'CANCELLED' ? 'cancelled' : 'failed',
            errorCode: code, usage: observed.usage });
        } catch { failed = true; }
        try { await invocation.closeAccounting(); } catch { failed = true; }
        if (!receiptFailed) try { await hooks.closeRequestOutput?.(invocation.id); } catch { failed = true; }
      }
      finish(failed ? 'PROVIDER_ERROR' : code ?? (signal.aborted ? 'CANCELLED' : null), content);
    }
    const job = produce().catch(() => { failed = true; finish('PROVIDER_ERROR'); });
    pending.add(job);
    void job.finally(() => pending.delete(job));
    return output;
  };
  return { model: structuredClone(model), streamFn, async drain() {
    while (pending.size) await Promise.all([...pending]);
    if (failed) throw new LocalCodexError('PROVIDER_ERROR');
  } };
}
